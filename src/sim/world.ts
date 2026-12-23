import {
  clampMoodValue,
  createInitialAgents,
  createInitialRelationships,
  DEFAULT_MOOD,
  normalizeGender,
  normalizeGoal,
} from './agents.js';
import {
  buildScheduleFromPreset,
  FALLBACK_APPEARANCE,
  MAX_RESIDENTS,
  normalizeAppearance,
} from './appearance.js';
import {
  createInitialInventory,
  createInventoryItem,
  DEFAULT_COINS,
  findCatalogItem,
  MAX_INVENTORY_SIZE,
  normalizeCoins,
  normalizeInventory,
  pickShopItemAtPlace,
  VISITOR_DEFAULT_COINS,
} from './economy.js';
import {
  buildPlanAdjustmentAction,
  buildPromiseMessageActions,
  chooseEncounterGossip,
  createTownMessage,
  getKnownActiveMessages,
  MESSAGE_KIND_LABEL,
  recordGossip,
  recordMessageKnowledge,
} from './gossip.js';
import { DialogueActionDraft, DialogueResult, SerialLLMQueue } from './llmQueue.js';
import { buildTownMap, findPath, findPlaceAt, isWalkable, TownMap } from './map.js';
import {
  createWeatherState,
  generateDailyNewspaper,
  normalizeWeatherState,
  pickNextWeather,
} from './newspaper.js';
import {
  applyMessageToPlan,
  applyPromiseToPlan,
  buildDailyPlan,
  createRoutinePlanItems,
  formatMinuteOfDay,
  getCurrentPlanItemForDay,
  getDuePromiseForAgent,
  hasPromiseAround,
  PromiseDraft,
  PROMISE_TODAY_LEAD_MINUTES,
  repairHistoricalPlan,
  truncateText,
} from './planning.js';
import { TownStorage } from './storage.js';
import {
  AgentState,
  ClientCommand,
  ConversationRecord,
  CreateResidentPayload,
  DailyNewspaper,
  DialogueTone,
  GiftEventRecord,
  MemoryEntry,
  MemoryType,
  MessageVia,
  Place,
  Point,
  PromiseRecord,
  RelationshipEdge,
  ScheduleItem,
  TownMessage,
  VisitorState,
  WeatherState,
  WorldSnapshot,
} from './types.js';

interface ActiveDialoguePlayback {
  record: ConversationRecord;
  pendingTurns: Array<{ speakerId: string; speakerName: string; text: string }>;
  nextTurnAtTick: number;
  summaryForA: string;
  summaryForB: string;
  affinityDelta: number;
  impressionAToB: string;
  impressionBToA: string;
  /** Optional `行动:` records emitted by the LLM (already validated). */
  actions: DialogueActionDraft[];
  /** Optional appointment agreed during this conversation (already validated). */
  promise: PromiseDraft | null;
  /** Clock at the start of the encounter: today-promises are validated against this. */
  requestDay: number;
  requestMinute: number;
}

interface HungerGoal {
  placeId: string;
  activity: string;
  emoji: string;
  expiresAtAbsMinute: number;
}

interface SpreadResult {
  message: TownMessage;
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
}

const FOOD_PLACE_IDS: string[] = ['cafe', 'bakery', 'bistro'];
const HUNGER_THRESHOLD = 25;
const HUNGER_RECOVERY = 46;
const HUNGER_GOAL_MINUTES = 50;
/** Start heading to a promised place this many minutes before the agreed time. */
const PROMISE_LEAD_MINUTES = 10;
/** Don't let a spontaneous chat / reflection pull someone away right before a promise. */
const PROMISE_AVOID_MINUTES = 12;
/** After two in-game days a message is considered cold and stops spreading. */
const MESSAGE_COLD_AFTER_MINUTES = 2 * 1440;
const MAX_MESSAGES_IN_MEMORY = 84;
const MAX_PROMISES_IN_MEMORY = 60;
const MAX_MESSAGES_IN_SNAPSHOT = 30;

export class TownWorld {
  private map: TownMap;
  private agents: AgentState[] = [];
  private relationships: RelationshipEdge[] = [];
  private conversations: ConversationRecord[] = [];
  private promises: PromiseRecord[] = [];
  private messages: TownMessage[] = [];
  private weather: WeatherState = createWeatherState('sunny', 1);
  private visitor: VisitorState = this.createDefaultVisitor();
  private newspapers: DailyNewspaper[] = [];
  private recentGifts: GiftEventRecord[] = [];
  private activePlaybacks = new Map<string, ActiveDialoguePlayback>();
  private reflectingAgentIds = new Set<string>();
  private planningAgentIds = new Set<string>();
  private hungerGoals = new Map<string, HungerGoal>();
  /** Which agents were physically at the promised place during the promise window. */
  private promisePresence = new Map<string, Set<string>>();
  /**
   * Incremented on every reset / fresh seed. Every async continuation captures
   * this value and bails out when it no longer matches, so an in-flight LLM call
   * from the old world can never mutate the newly reset world.
   */
  private worldEpoch = 0;

  public readonly llmQueue = new SerialLLMQueue();
  public readonly storage: TownStorage;
  public readonly restoredFromDisk: boolean;

  private tickCount = 0;
  private day = 1;
  private minuteOfDay = 8 * 60;
  private speed = 1;
  private paused = false;
  private embeddingBackfillRunning = false;

  private timer: NodeJS.Timeout | null = null;
  private onUpdate: (snapshot: WorldSnapshot) => void;

  constructor(onUpdate: (snapshot: WorldSnapshot) => void, options?: { dbPath?: string }) {
    this.onUpdate = onUpdate;
    this.map = buildTownMap();
    this.storage = new TownStorage(options?.dbPath);
    const defaultAgents = createInitialAgents(this.map.places);

    const loaded = this.storage.loadWorld(defaultAgents);
    if (loaded) {
      this.restoredFromDisk = true;
      this.tickCount = loaded.tick;
      this.day = loaded.day;
      this.minuteOfDay = loaded.minuteOfDay;
      this.speed = loaded.speed;
      this.paused = loaded.paused;
      this.agents = loaded.agents;
      this.conversations = loaded.conversations;
      this.promises = loaded.promises ?? [];
      this.messages = loaded.messages ?? [];
      this.weather = normalizeWeatherState(loaded.extras?.weather, this.day);
      this.visitor = this.normalizeVisitorState(loaded.extras?.visitor);
      this.newspapers = Array.isArray(loaded.extras?.newspapers)
        ? loaded.extras.newspapers.slice(0, 14)
        : [];
      this.recentGifts = Array.isArray(loaded.extras?.recentGifts)
        ? loaded.extras.recentGifts.slice(0, 40)
        : [];
      this.initPromisePresenceFromLoadedState();

      if (loaded.relationships.length > 0) {
        this.relationships = loaded.relationships;
      } else {
        this.relationships = createInitialRelationships(this.agents);
        this.storage.saveRelationships(this.relationships);
      }

      if (loaded.llmConfig) {
        void this.llmQueue.updateConfig(loaded.llmConfig);
      }

      // Heal historical plans written by old code (duplicate / mismatched
      // promiseId items next to the canonical promise item). Idempotent; a plan
      // with no bad promise items is left untouched. Persisted immediately so the
      // cleanup survives even if the process exits before the next checkpoint.
      let repairedPlanCount = 0;
      for (const agent of this.agents) {
        if (!agent.dailyPlan) continue;
        const repaired = repairHistoricalPlan(
          agent.dailyPlan,
          agent,
          this.promises,
          this.map.places
        );
        if (repaired && repaired !== agent.dailyPlan) {
          agent.dailyPlan = repaired;
          repairedPlanCount += 1;
        }
      }
      if (repairedPlanCount > 0) {
        this.saveCheckpoint();
      }

      // Heal saves written before the rule-based action chain existed: derive
      // actions only from state that is already persisted (today's 「留意…」
      // plan items and pending promises whose activity names a known message).
      this.backfillRuleActionsFromLoadedState();
    } else {
      this.restoredFromDisk = false;
      this.seedFreshWorld();
    }
  }

  private seedFreshWorld(): void {
    // Bump the epoch first: every still-pending async task from the previous
    // world becomes a no-op from this point on.
    this.worldEpoch += 1;
    this.activePlaybacks.clear();
    this.reflectingAgentIds.clear();
    this.planningAgentIds.clear();
    this.hungerGoals.clear();
    this.promisePresence.clear();
    this.tickCount = 0;
    this.day = 1;
    this.minuteOfDay = 8 * 60;
    this.speed = 1;
    this.paused = false;
    this.conversations = [];
    this.promises = [];
    this.messages = [];
    this.weather = createWeatherState('sunny', 1);
    this.visitor = this.createDefaultVisitor();
    this.newspapers = [];
    this.recentGifts = [];
    this.agents = createInitialAgents(this.map.places);
    this.relationships = createInitialRelationships(this.agents);
    for (const agent of this.agents) {
      this.assignRoutineGoal(agent, true);
    }
    this.saveCheckpoint();
    this.storage.saveRelationships(this.relationships);
  }

  private initPromisePresenceFromLoadedState(): void {
    for (const promise of this.promises) {
      if (promise.status !== 'pending' || promise.day !== this.day) continue;
      if (this.minuteOfDay < promise.startMinute || this.minuteOfDay > promise.endMinute) continue;
      const present = new Set<string>();
      for (const id of [promise.makerId, promise.partnerId]) {
        const agent = this.agents.find((a) => a.id === id);
        if (agent && agent.currentPlaceId === promise.placeId) present.add(id);
      }
      if (present.size > 0) this.promisePresence.set(promise.id, present);
    }
  }

  public saveCheckpoint(): void {
    this.storage.saveCheckpoint({
      tick: this.tickCount,
      day: this.day,
      minuteOfDay: this.minuteOfDay,
      speed: this.speed,
      paused: this.paused,
      llmConfig: this.llmQueue.getConfig(),
      agents: this.agents,
      extras: {
        weather: this.weather,
        visitor: {
          ...this.visitor,
          chattingWithId: null,
          bubbleText: null,
          bubbleExpiresAtTick: 0,
        },
        newspapers: this.newspapers.slice(0, 14),
        recentGifts: this.recentGifts.slice(0, 40),
      },
    });
  }

  public async start(): Promise<void> {
    await this.llmQueue.probe(true);
    // Fire-and-forget: HTTP boot must not wait for six plan generations. When
    // the model is unreachable the rule fallback resolves within a microtask;
    // when it is connected plans fill in over the following seconds.
    this.ensureTodayPlans();
    void this.backfillEmbeddings();
    this.scheduleNextTick();
  }

  public shutdown(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // Invalidate in-flight async work (LLM dialogue/reflection/plan/embedding)
    // before the SQLite handle is closed, so a late continuation never writes
    // to a closed database during process shutdown.
    this.worldEpoch += 1;
    this.activePlaybacks.clear();
    this.reflectingAgentIds.clear();
    this.planningAgentIds.clear();
    try {
      this.saveCheckpoint();
      this.storage.saveRelationships(this.relationships);
      this.storage.close();
    } catch {
      // Ignore shutdown flush errors
    }
  }

  private scheduleNextTick(): void {
    if (this.timer) clearTimeout(this.timer);
    const baseIntervalMs = 650;
    const interval = this.paused ? 500 : Math.max(75, Math.round(baseIntervalMs / this.speed));
    this.timer = setTimeout(() => {
      if (!this.paused) {
        this.step();
        this.onUpdate(this.getSnapshot());
      }
      this.scheduleNextTick();
    }, interval);
  }

  public async handleCommand(cmd: ClientCommand): Promise<void> {
    switch (cmd.type) {
      case 'set_speed': {
        this.speed = Math.min(12, Math.max(1, cmd.speed));
        this.paused = typeof cmd.paused === 'boolean' ? cmd.paused : false;
        this.saveCheckpoint();
        this.scheduleNextTick();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'toggle_pause': {
        this.paused = !this.paused;
        this.saveCheckpoint();
        this.scheduleNextTick();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'direct_agent': {
        const agent = this.agents.find((a) => a.id === cmd.agentId);
        const place = this.map.places.find((p) => p.id === cmd.placeId);
        if (!agent || !place) break;
        const duration = cmd.durationMinutes ?? 90;
        agent.overrideGoal = {
          placeId: place.id,
          activity: cmd.activity.trim() || `前往${place.name}看看`,
          emoji: '🎯',
          expiresAtMinute: (this.day - 1) * 1440 + this.minuteOfDay + duration,
        };
        this.addMemory(
          agent,
          'intervention',
          7,
          `收到灵感指引：去${place.name}（${agent.overrideGoal.activity}）`
        );
        if (agent.status !== 'conversing' && agent.status !== 'reflecting') {
          this.routeAgentToPlace(agent, place);
        }
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'trigger_chat': {
        const a = this.agents.find((x) => x.id === cmd.agentAId);
        const b = this.agents.find((x) => x.id === cmd.agentBId);
        if (
          a &&
          b &&
          a.id !== b.id &&
          a.status !== 'conversing' &&
          b.status !== 'conversing' &&
          a.status !== 'reflecting' &&
          b.status !== 'reflecting'
        ) {
          void this.startEncounter(a, b, true);
          this.onUpdate(this.getSnapshot());
        }
        break;
      }
      case 'trigger_reflection': {
        const agent = this.agents.find((a) => a.id === cmd.agentId);
        if (agent && agent.status !== 'conversing' && !this.reflectingAgentIds.has(agent.id)) {
          this.startAgentReflection(agent);
          this.onUpdate(this.getSnapshot());
        }
        break;
      }
      case 'inject_message': {
        this.handleInjectMessage(cmd);
        break;
      }
      case 'create_resident': {
        this.handleCreateResident(cmd.resident);
        break;
      }
      case 'update_agent_appearance': {
        const agent = this.agents.find((a) => a.id === cmd.agentId);
        if (!agent) break;
        agent.appearance = normalizeAppearance(cmd.appearance, agent.appearance);
        if (typeof cmd.avatarColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(cmd.avatarColor.trim())) {
          agent.avatarColor = cmd.avatarColor.trim();
        } else {
          agent.avatarColor = agent.appearance.outfitColor;
        }
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'set_weather': {
        this.weather = createWeatherState(cmd.weather, this.day);
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'spawn_visitor': {
        const name = String(cmd.name ?? '').trim().slice(0, 16) || '旅人访客';
        this.visitor.active = true;
        this.visitor.name = name;
        this.visitor.appearance = normalizeAppearance(cmd.appearance, this.visitor.appearance);
        if (!isWalkable(this.map.tiles, this.visitor.x, this.visitor.y)) {
          this.visitor.x = 12;
          this.visitor.y = 9;
          this.visitor.targetX = 12;
          this.visitor.targetY = 9;
        }
        this.visitor.currentPlaceId = findPlaceAt(this.map.places, this.visitor.x, this.visitor.y)?.id ?? null;
        this.visitor.bubbleText = `大家好，我是来小镇逛逛的${name}！`;
        this.visitor.bubbleExpiresAtTick = this.tickCount + 8;
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'update_visitor_profile': {
        if (typeof cmd.name === 'string' && cmd.name.trim()) {
          this.visitor.name = cmd.name.trim().slice(0, 16);
        }
        if (cmd.appearance) {
          this.visitor.appearance = normalizeAppearance(cmd.appearance, this.visitor.appearance);
        }
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'despawn_visitor': {
        this.visitor.active = false;
        this.visitor.path = [];
        this.visitor.chattingWithId = null;
        this.visitor.bubbleText = null;
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'move_visitor': {
        if (!this.visitor.active) break;
        const gx = Math.round(cmd.x);
        const gy = Math.round(cmd.y);
        if (!isWalkable(this.map.tiles, gx, gy)) break;
        this.visitor.targetX = gx;
        this.visitor.targetY = gy;
        this.visitor.path = findPath(this.map.tiles, { x: this.visitor.x, y: this.visitor.y }, { x: gx, y: gy });
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'step_visitor': {
        if (!this.visitor.active) break;
        const nx = this.visitor.x + Math.sign(cmd.dx);
        const ny = this.visitor.y + Math.sign(cmd.dy);
        if (!isWalkable(this.map.tiles, nx, ny)) break;
        this.visitor.x = nx;
        this.visitor.y = ny;
        this.visitor.targetX = nx;
        this.visitor.targetY = ny;
        this.visitor.path = [];
        this.visitor.currentPlaceId = findPlaceAt(this.map.places, nx, ny)?.id ?? null;
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'visitor_buy_item': {
        if (!this.visitor.active) break;
        const cat = findCatalogItem(cmd.itemId);
        if (!cat) break;
        if (this.visitor.coins < cat.price || this.visitor.inventory.length >= MAX_INVENTORY_SIZE) break;
        this.visitor.coins -= cat.price;
        this.visitor.inventory.push(createInventoryItem(cat, 'shop'));
        this.visitor.bubbleText = `买了一件 ${cat.emoji}${cat.name}`;
        this.visitor.bubbleExpiresAtTick = this.tickCount + 6;
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'visitor_chat': {
        this.handleVisitorChat(cmd);
        break;
      }
      case 'generate_newspaper': {
        this.publishNewspaper(this.day);
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'update_llm_config': {
        await this.llmQueue.updateConfig(cmd.config);
        this.ensureTodayPlans();
        void this.backfillEmbeddings();
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'probe_llm': {
        await this.llmQueue.probe(true);
        this.ensureTodayPlans();
        void this.backfillEmbeddings();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'reset_world': {
        this.storage.clearAll();
        this.seedFreshWorld();
        this.ensureTodayPlans();
        void this.backfillEmbeddings();
        this.scheduleNextTick();
        this.onUpdate(this.getSnapshot());
        break;
      }
    }
  }

  public getSnapshot(): WorldSnapshot {
    return {
      tick: this.tickCount,
      day: this.day,
      minuteOfDay: this.minuteOfDay,
      timeStr: this.formatTime(this.minuteOfDay),
      speed: this.speed,
      paused: this.paused,
      mapWidth: this.map.width,
      mapHeight: this.map.height,
      tiles: this.map.tiles,
      places: this.map.places,
      agents: this.agents,
      relationships: this.relationships,
      conversations: this.conversations.slice(0, 30),
      promises: this.promises.slice(0, MAX_PROMISES_IN_MEMORY),
      messages: this.messages.slice(0, MAX_MESSAGES_IN_SNAPSHOT),
      planningAgentIds: [...this.planningAgentIds],
      weather: this.weather,
      visitor: this.visitor,
      newspapers: this.newspapers.slice(0, 14),
      recentGifts: this.recentGifts.slice(0, 20),
      llmStatus: this.llmQueue.getStatus(),
      llmConfig: this.llmQueue.getConfig(),
      persistence: this.storage.getStats(),
    };
  }

  private step(): void {
    this.tickCount += 1;
    this.minuteOfDay += 1;
    if (this.minuteOfDay >= 1440) {
      this.minuteOfDay = 0;
      this.day += 1;
      this.weather = createWeatherState(pickNextWeather(this.weather.type), this.day);
    }

    if (this.minuteOfDay === 6 * 60 && this.day > 1) {
      this.publishNewspaper(this.day - 1);
    }

    for (const agent of this.agents) {
      if (agent.bubbleText && this.tickCount >= agent.bubbleExpiresAtTick) {
        agent.bubbleText = null;
      }
    }
    if (this.visitor.bubbleText && this.tickCount >= this.visitor.bubbleExpiresAtTick) {
      this.visitor.bubbleText = null;
    }

    this.stepVisitorMovement();
    this.stepConversations();
    for (const agent of this.agents) this.updateMood(agent);

    for (const agent of this.agents) {
      if (agent.status === 'conversing' || agent.status === 'reflecting') continue;
      this.assignRoutineGoal(agent, false);
      this.stepAgentMovement(agent);
    }

    if (this.tickCount % 18 === 0) {
      this.stepEconomyAndGifts();
    }

    this.deliverPostMessages();
    this.trackPromisePresence();
    this.resolveDuePromises();
    this.detectEncounters();
    this.checkNightlyReflections();
    this.updateMessageLifecycle();
    // At midnight (and every tick as a cheap safety net) queue today's plans.
    this.ensureTodayPlans();

    if (this.tickCount % 8 === 0) {
      this.saveCheckpoint();
    }
    if (this.tickCount % 12 === 0 && this.llmQueue.isIdle()) {
      void this.backfillEmbeddings();
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Daily plan generation                                                  */
  /* ---------------------------------------------------------------------- */

  /**
   * Queue one plan LLM call per resident whose plan for the current day is
   * missing. Runs at startup, at every midnight rollover, after a reset and on
   * reconnect. Async completions are guarded by `worldEpoch` + target day.
   */
  private ensureTodayPlans(): void {
    const requestDay = this.day;
    for (const agent of this.agents) {
      if (agent.dailyPlan && agent.dailyPlan.day === requestDay) continue;
      if (this.planningAgentIds.has(agent.id)) continue;

      this.planningAgentIds.add(agent.id);
      const epoch = this.worldEpoch;
      const timeStr = this.formatTime(this.minuteOfDay);
      const todayPromises = this.promises.filter(
        (p) =>
          p.status === 'pending' &&
          p.day === requestDay &&
          (p.makerId === agent.id || p.partnerId === agent.id)
      );
      const knownMessages = this.messages
        .filter(
          (m) => m.status === 'active' && m.knownBy.some((k) => k.agentId === agent.id)
        )
        .sort(
          (a, b) =>
            b.importance - a.importance ||
            b.createdAtDay - a.createdAtDay ||
            b.createdAtMinute - a.createdAtMinute
        )
        .slice(0, 3);
      const reflections = agent.memories.filter((m) => m.type === 'reflection').slice(0, 3);
      const others = agent.memories.filter((m) => m.type !== 'reflection').slice(0, 7);
      const recentMemories = [...reflections, ...others].slice(0, 10);
      const routine = createRoutinePlanItems(agent);

      void this.llmQueue
        .enqueuePlan({
          agent,
          day: requestDay,
          timeStr,
          places: this.map.places.map((p) => ({
            id: p.id,
            name: p.name,
            icon: p.icon,
            category: p.category,
          })),
          todayPromises,
          knownMessages,
          recentMemories,
          routine,
        })
        .then((res) => {
          if (epoch !== this.worldEpoch) return;
          this.planningAgentIds.delete(agent.id);
          if (requestDay !== this.day) {
            // The call straddled midnight: drop it and queue the new day's plan.
            this.ensureTodayPlans();
            return;
          }
          const current = this.agents.find((a) => a.id === agent.id);
          if (!current) return;
          if (current.dailyPlan && current.dailyPlan.day === this.day) return;
          current.dailyPlan = buildDailyPlan({
            agent: current,
            day: this.day,
            source: res.source,
            summary: res.summary,
            proposed: res.items,
            promises: this.promises,
            messages: this.messages,
            nowTimeStr: this.formatTime(this.minuteOfDay),
            places: this.map.places,
          });
          this.saveCheckpoint();
          this.onUpdate(this.getSnapshot());
        })
        .catch(() => {
          if (epoch !== this.worldEpoch) return;
          this.planningAgentIds.delete(agent.id);
          if (requestDay !== this.day) {
            this.ensureTodayPlans();
            return;
          }
          const current = this.agents.find((a) => a.id === agent.id);
          if (!current) return;
          if (!(current.dailyPlan && current.dailyPlan.day === this.day)) {
            current.dailyPlan = buildDailyPlan({
              agent: current,
              day: this.day,
              source: 'fallback',
              summary: '',
              proposed: [],
              promises: this.promises,
              messages: this.messages,
              nowTimeStr: this.formatTime(this.minuteOfDay),
              places: this.map.places,
            });
            this.saveCheckpoint();
            this.onUpdate(this.getSnapshot());
          }
          this.ensureTodayPlans();
        });
    }
  }

  /**
   * Nightly reflection at 22:20 ~ 23:50: each resident reflects once per day on their experiences.
   */
  private checkNightlyReflections(): void {
    if (this.minuteOfDay < 22 * 60 + 20) return;
    if (!this.llmQueue.canEnqueueEncounter()) return;

    for (const agent of this.agents) {
      if (
        agent.lastReflectionDay < this.day &&
        agent.status !== 'conversing' &&
        !this.reflectingAgentIds.has(agent.id)
      ) {
        // Do not pull someone into reflection while they are due to meet a
        // friend (keeps promises from being broken by the nightly routine).
        if (hasPromiseAround(agent.id, this.promises, this.day, this.minuteOfDay, 15)) continue;
        this.startAgentReflection(agent);
        return; // Enqueue one resident per tick cleanly
      }
    }
  }

  private startAgentReflection(agent: AgentState): void {
    this.reflectingAgentIds.add(agent.id);
    agent.lastReflectionDay = this.day;
    agent.status = 'reflecting';
    agent.bubbleText = '🌙 正在回顾反思今日经历...';
    agent.bubbleExpiresAtTick = this.tickCount + 35;

    const epoch = this.worldEpoch;
    const recentMemories = this.storage.getDayMemoriesForReflection(agent.id, this.day);
    const agentRels = this.relationships.filter((r) => r.fromId === agent.id);
    const guardTick = this.tickCount;

    void this.llmQueue
      .enqueueReflection({
        agent,
        day: this.day,
        timeStr: this.formatTime(this.minuteOfDay),
        recentMemories,
        relationships: agentRels,
      })
      .then((res) => {
        // Stale continuation from a reset world: never touch the new world.
        if (epoch !== this.worldEpoch) return;
        this.reflectingAgentIds.delete(agent.id);
        if (this.tickCount < guardTick) return;

        for (const insight of res.insights) {
          this.addMemory(agent, 'reflection', 9, insight);
        }

        agent.bubbleText = `💡 ${res.insights[0].slice(0, 32)}...`;
        agent.bubbleExpiresAtTick = this.tickCount + 9;
        this.updateStationaryStatus(agent);
        if (agent.path.length > 0) agent.status = 'walking';

        this.saveCheckpoint();
        void this.backfillEmbeddings();
        this.onUpdate(this.getSnapshot());
      })
      .catch(() => {
        if (epoch !== this.worldEpoch) return;
        // Never leave the resident stuck in "reflecting" if a task fails.
        this.reflectingAgentIds.delete(agent.id);
        this.updateStationaryStatus(agent);
        if (agent.path.length > 0) agent.status = 'walking';
      });
  }

  private async backfillEmbeddings(): Promise<void> {
    if (this.embeddingBackfillRunning) return;
    if (!this.llmQueue.getStatus().embeddingReady) return;

    const epoch = this.worldEpoch;
    this.embeddingBackfillRunning = true;
    try {
      const pending = this.storage.getUnembeddedMemories(5);
      for (const item of pending) {
        if (epoch !== this.worldEpoch) break;
        const vec = await this.llmQueue.embedText(item.content, 'document');
        if (epoch !== this.worldEpoch) break;
        if (!vec) break;
        this.storage.saveMemoryEmbedding(item.id, vec);
        const owner = this.agents.find((a) => a.id === item.agentId);
        const mem = owner?.memories.find((m) => m.id === item.id);
        if (mem) mem.embedded = true;
      }
    } finally {
      this.embeddingBackfillRunning = false;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Town messages (投石) + gossip                                          */
  /* ---------------------------------------------------------------------- */

  private handleInjectMessage(cmd: Extract<ClientCommand, { type: 'inject_message' }>): void {
    const timeStr = this.formatTime(this.minuteOfDay);
    const message = createTownMessage({
      title: cmd.title,
      content: cmd.content,
      kind: cmd.kind,
      mode: cmd.mode,
      importance: cmd.importance,
      targetAgentId: cmd.targetAgentId,
      targetPlaceId: cmd.targetPlaceId,
      day: this.day,
      minute: this.minuteOfDay,
      timeStr,
      agents: this.agents.map((a) => ({ id: a.id, name: a.name })),
      places: this.map.places.map((p) => ({ id: p.id, name: p.name })),
    });
    if (!message) return;

    this.messages.unshift(message);
    if (this.messages.length > MAX_MESSAGES_IN_MEMORY) {
      this.messages.length = MAX_MESSAGES_IN_MEMORY;
    }
    this.deliverInitialMessageKnowledge(message, timeStr);
    this.storage.saveMessage(message);
    this.onUpdate(this.getSnapshot());
  }

  /**
   * Record one action on a message (deduped by actor + description) and persist
   * it. Callers only pass residents who already know the message; this helper
   * re-checks knowledge to guarantee no action ever reaches an uninformed agent.
   */
  private recordMessageAction(
    message: TownMessage,
    actor: AgentState,
    description: string,
    memoryText?: string | null,
    adjustMood = true
  ): boolean {
    const text = truncateText(description, 32);
    if (Array.from(text).length < 2) return false;
    if (!message.knownBy.some((k) => k.agentId === actor.id)) return false;
    if (message.actions.some((a) => a.agentId === actor.id && a.description === text)) {
      return false;
    }
    message.actions.push({
      agentId: actor.id,
      agentName: actor.name,
      description: text,
      day: this.day,
      timeStr: this.formatTime(this.minuteOfDay),
    });
    this.storage.saveMessage(message);
    if (memoryText !== null) {
      this.addMemory(
        actor,
        'conversation',
        6,
        memoryText || `关于「${message.title}」，我打算${text}。`
      );
    }
    if (adjustMood) actor.mood.happiness = clampMoodValue(actor.mood.happiness + 1);
    return true;
  }

  /**
   * One-time, idempotent backfill on load (see constructor): for residents whose
   * today plan already contains a 「留意…」message item, and for pending promises
   * whose activity names a known message title, record the corresponding rule
   * action if it is missing. No new information is invented — it only mirrors
   * persisted plan/promise/knownBy state into message.actions so old saves show
   * the same action chain as freshly generated ones. Dedupe in
   * recordMessageAction makes repeated restarts a no-op.
   */
  private backfillRuleActionsFromLoadedState(): void {
    for (const agent of this.agents) {
      if (!agent.dailyPlan || agent.dailyPlan.day !== this.day) continue;
      for (const item of agent.dailyPlan.items) {
        if (item.source !== 'message' || !item.messageId) continue;
        const message = this.messages.find((m) => m.id === item.messageId);
        if (!message || message.status !== 'active') continue;
        if (!message.knownBy.some((k) => k.agentId === agent.id)) continue;
        this.recordMessageAction(
          message,
          agent,
          buildPlanAdjustmentAction(message, agent).description,
          null,
          false
        );
      }
    }
    for (const promise of this.promises) {
      if (promise.status !== 'pending') continue;
      for (const action of buildPromiseMessageActions(promise, this.messages)) {
        const message = this.messages.find((m) => m.id === action.messageId);
        const actor = this.agents.find((a) => a.id === action.agentId);
        if (!message || !actor) continue;
        if (!message.knownBy.some((k) => k.agentId === actor.id)) continue;
        this.recordMessageAction(message, actor, action.description, null, false);
      }
    }
  }

  private rememberMessage(agent: AgentState, message: TownMessage, via: MessageVia, fromName?: string): void {
    const importance = Math.max(4, Math.min(9, message.importance));
    const content =
      via === 'gossip' && fromName
        ? `听${fromName}说起${MESSAGE_KIND_LABEL[message.kind]}「${message.title}」：${message.content.slice(0, 80)}`
        : `听说了${MESSAGE_KIND_LABEL[message.kind]}「${message.title}」：${message.content.slice(0, 80)}`;
    this.addMemory(
      agent,
      via === 'gossip' ? 'conversation' : 'intervention',
      importance,
      content,
      via === 'gossip' ? fromName : undefined
    );
    // Keep today's plan in sync when a message reaches a resident after the
    // plan was generated: add a short "留意…" item for the news (max 2).
    if (agent.dailyPlan && agent.dailyPlan.day === this.day) {
      const patched = applyMessageToPlan(agent.dailyPlan, agent, message, this.map.places);
      if (patched && patched !== agent.dailyPlan) {
        agent.dailyPlan = patched;
        // Rule fallback for the action chain: the today plan gained a
        // 「留意…」item, so record one concrete action for this resident.
        this.recordMessageAction(
          message,
          agent,
          buildPlanAdjustmentAction(message, agent).description,
          `听说「${message.title}」后，我调整了今天的安排，打算多留意这件事。`
        );
        this.saveCheckpoint();
      }
    }
  }

  private deliverInitialMessageKnowledge(message: TownMessage, timeStr: string): void {
    if (message.source === 'whisper') {
      const target = this.agents.find((a) => a.id === message.targetAgentId);
      if (target && recordMessageKnowledge(message, target, this.day, timeStr, 'seed')) {
        this.rememberMessage(target, message, 'seed');
      }
    } else if (message.source === 'broadcast') {
      for (const agent of this.agents) {
        if (recordMessageKnowledge(message, agent, this.day, timeStr, 'broadcast')) {
          this.rememberMessage(agent, message, 'broadcast');
        }
      }
    } else if (message.source === 'post') {
      this.deliverPostMessage(message, timeStr);
    }
  }

  /** Deliver a posted message to every resident currently at its place. */
  private deliverPostMessage(message: TownMessage, timeStr: string): boolean {
    if (message.status !== 'active' || message.source !== 'post' || !message.targetPlaceId) {
      return false;
    }
    let delivered = false;
    for (const agent of this.agents) {
      if (agent.currentPlaceId !== message.targetPlaceId) continue;
      if (recordMessageKnowledge(message, agent, this.day, timeStr, 'poster')) {
        this.rememberMessage(agent, message, 'poster');
        delivered = true;
      }
    }
    return delivered;
  }

  /** Every tick, residents standing in a post's target place read the notice. */
  private deliverPostMessages(): void {
    const timeStr = this.formatTime(this.minuteOfDay);
    for (const message of this.messages) {
      if (this.deliverPostMessage(message, timeStr)) {
        this.storage.saveMessage(message);
      }
    }
  }

  /**
   * Rule-based gossip at the start of an encounter: at most one message, one
   * direction. The spread is persisted BEFORE the dialogue LLM call, so a
   * failed / disconnected / forgetful model can never break the chain.
   */
  private maybeSpreadGossip(
    a: AgentState,
    b: AgentState,
    relAB: RelationshipEdge,
    relBA: RelationshipEdge,
    timeStr: string
  ): SpreadResult | null {
    if (this.messages.length === 0) return null;
    const avgAffinity = (relAB.affinity + relBA.affinity) / 2;
    const outcome = chooseEncounterGossip({
      messages: this.messages,
      agentA: { id: a.id, name: a.name, traits: a.traits },
      agentB: { id: b.id, name: b.name, traits: b.traits },
      affinity: avgAffinity,
    });
    if (!outcome || !outcome.spreads) return null;

    const applied = recordGossip(outcome.message, outcome.from, outcome.to, this.day, timeStr);
    if (!applied) return null;
    this.storage.saveMessage(outcome.message);

    const listener = this.agents.find((x) => x.id === outcome.to.id);
    if (listener) {
      this.rememberMessage(listener, outcome.message, 'gossip', outcome.from.name);
    }
    return {
      message: outcome.message,
      fromId: outcome.from.id,
      fromName: outcome.from.name,
      toId: outcome.to.id,
      toName: outcome.to.name,
    };
  }

  private updateMessageLifecycle(): void {
    const absNow = (this.day - 1) * 1440 + this.minuteOfDay;
    for (const message of this.messages) {
      if (message.status !== 'active') continue;
      const createdAbs = (message.createdAtDay - 1) * 1440 + message.createdAtMinute;
      if (absNow - createdAbs >= MESSAGE_COLD_AFTER_MINUTES) {
        message.status = 'cold';
        this.storage.saveMessage(message);
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Promises (约定) — creation, presence tracking, kept/broken resolution  */
  /* ---------------------------------------------------------------------- */

  /**
   * Turn a validated `约定:` draft into a persisted PromiseRecord. Dedupes
   * against pending promises between the same pair at the same time and adds
   * the appointment to both residents' plans (today's plan is patched in place;
   * tomorrow's plan will include it when generated).
   */
  private materializePromise(
    draft: PromiseDraft,
    sourceConversationId?: string,
    requestDay?: number,
    requestMinute?: number
  ): void {
    const maker = this.agents.find((a) => a.id === draft.makerId);
    const partner = this.agents.find((a) => a.id === draft.partnerId);
    if (!maker || !partner || maker.id === partner.id) return;
    const place = this.map.places.find((p) => p.id === draft.placeId);
    if (!place) return;
    if (draft.day < this.day) return;
    // Validate "is this still a future appointment?" against the clock at the
    // START of the conversation, not at the end of playback. A 08:00 chat that
    // agrees on a 08:20 meeting must not be silently dropped just because the
    // LLM took a while or the 4 lines needed 17 ticks to play. If playback ran
    // into/over the promise window, the promise is still created and the normal
    // presence tracking decides kept/broken on the following ticks.
    const refDay = requestDay ?? this.day;
    const refMinute = requestMinute ?? this.minuteOfDay;
    const refAbs = (refDay - 1) * 1440 + refMinute;
    const draftStartAbs = (draft.day - 1) * 1440 + draft.startMinute;
    if (draftStartAbs < refAbs + PROMISE_TODAY_LEAD_MINUTES) return;

    const duplicate = this.promises.some(
      (p) =>
        p.status === 'pending' &&
        p.day === draft.day &&
        p.startMinute === draft.startMinute &&
        ((p.makerId === draft.makerId && p.partnerId === draft.partnerId) ||
          (p.makerId === draft.partnerId && p.partnerId === draft.makerId))
    );
    if (duplicate) return;

    const timeStr = this.formatTime(this.minuteOfDay);
    const record: PromiseRecord = {
      id: `promise-${this.day}-${this.tickCount}-${Math.random().toString(36).slice(2, 6)}`,
      makerId: maker.id,
      makerName: maker.name,
      partnerId: partner.id,
      partnerName: partner.name,
      day: draft.day,
      startMinute: draft.startMinute,
      endMinute: draft.endMinute,
      placeId: place.id,
      placeName: place.name,
      activity: draft.activity,
      status: 'pending',
      createdDay: this.day,
      createdTimeStr: timeStr,
      sourceConversationId,
    };
    this.promises.unshift(record);
    if (this.promises.length > MAX_PROMISES_IN_MEMORY) {
      this.promises.length = MAX_PROMISES_IN_MEMORY;
    }
    this.storage.savePromise(record);

    const whenLabel =
      record.day === this.day ? '今天' : record.day === this.day + 1 ? '明天' : `第${record.day}天`;
    for (const [self, other] of [
      [maker, partner],
      [partner, maker],
    ] as Array<[AgentState, AgentState]>) {
      this.addMemory(
        self,
        'conversation',
        8,
        `和${other.name}约好了：${whenLabel} ${formatMinuteOfDay(record.startMinute)} 在${record.placeName}${record.activity}。`,
        other.name
      );
      if (self.dailyPlan && self.dailyPlan.day === record.day) {
        self.dailyPlan = applyPromiseToPlan(self.dailyPlan, record, self.id, this.map.places) ?? self.dailyPlan;
      }
    }

    // Rule fallback for the action chain: a promise whose activity mentions a
    // known message title (e.g. 「去秋季市集摆摊」 for message 「秋季市集」) gives
    // both informed participants an action. Uninformed residents never get one.
    for (const action of buildPromiseMessageActions(record, this.messages)) {
      const message = this.messages.find((m) => m.id === action.messageId);
      const actor = this.agents.find((a) => a.id === action.agentId);
      if (!message || !actor) continue;
      this.recordMessageAction(message, actor, action.description, null);
    }
    this.saveCheckpoint();
  }

  private trackPromisePresence(): void {
    for (const promise of this.promises) {
      if (promise.status !== 'pending' || promise.day !== this.day) continue;
      if (this.minuteOfDay < promise.startMinute || this.minuteOfDay > promise.endMinute) continue;
      for (const id of [promise.makerId, promise.partnerId]) {
        const agent = this.agents.find((a) => a.id === id);
        if (!agent || agent.currentPlaceId !== promise.placeId) continue;
        let present = this.promisePresence.get(promise.id);
        if (!present) {
          present = new Set<string>();
          this.promisePresence.set(promise.id, present);
        }
        present.add(id);
      }
    }
  }

  private resolveDuePromises(): void {
    const absNow = (this.day - 1) * 1440 + this.minuteOfDay;
    for (const promise of this.promises) {
      if (promise.status !== 'pending') continue;
      const absEnd = (promise.day - 1) * 1440 + promise.endMinute;
      if (absNow <= absEnd) continue;
      this.resolvePromise(promise);
    }
  }

  private resolvePromise(promise: PromiseRecord): void {
    const present = this.promisePresence.get(promise.id) ?? new Set<string>();
    const makerThere = present.has(promise.makerId);
    const partnerThere = present.has(promise.partnerId);
    const kept = makerThere && partnerThere;
    const nowStr = this.formatTime(this.minuteOfDay);

    promise.status = kept ? 'kept' : 'broken';
    promise.resolvedTimeStr = nowStr;
    this.promisePresence.delete(promise.id);
    this.storage.savePromise(promise);

    const maker = this.agents.find((a) => a.id === promise.makerId) ?? null;
    const partner = this.agents.find((a) => a.id === promise.partnerId) ?? null;
    const timeLabel = formatMinuteOfDay(promise.startMinute);
    const touched: RelationshipEdge[] = [];

    const applyOutcome = (
      self: AgentState | null,
      other: AgentState | null,
      selfThere: boolean,
      otherThere: boolean
    ): void => {
      if (!self || !other) return;
      let memoryText: string;
      if (kept) {
        memoryText = `如约在${promise.placeName}和${other.name}${promise.activity}，约定没有落空。`;
      } else if (selfThere && !otherThere) {
        memoryText = `按约定在${promise.placeName}等了${other.name}，却没能等到，心里有点失落。`;
      } else if (!selfThere && otherThere) {
        memoryText = `错过了和${other.name}在${promise.placeName}的约定（${timeLabel} ${promise.activity}），心里有些过意不去。`;
      } else {
        memoryText = `和${other.name}约好${timeLabel}在${promise.placeName}${promise.activity}，最后谁都没能赴约。`;
      }
      this.addMemory(self, 'conversation', kept ? 8 : 7, memoryText, other.name);

      self.mood.happiness = clampMoodValue(self.mood.happiness + (kept ? 5 : -4));
      self.mood.stress = clampMoodValue(self.mood.stress + (kept ? -3 : 3));
      if (kept) self.mood.social = clampMoodValue(self.mood.social + 8);

      const delta = kept ? 3 : -4;
      const rel = this.getOrInitRelationship(self, other);
      rel.affinity = Math.max(0, Math.min(100, rel.affinity + delta));
      rel.lastDelta = delta;
      rel.updatedTimeStr = nowStr;
      if (kept) {
        rel.impression = `守约可靠，${timeLabel}在${promise.placeName}如约出现`;
      } else if (selfThere && !otherThere) {
        rel.impression = `约好${timeLabel}在${promise.placeName}见面却没来，有点失望`;
      } else if (!selfThere && otherThere) {
        rel.impression = `我失约了，对${other.name}有些过意不去`;
      }
      touched.push(rel);

      // Never overwrite a live conversation bubble or break conversation state.
      if (self.status !== 'conversing' && self.status !== 'reflecting') {
        self.bubbleText = kept ? `🤝 如约见到了${other.name}` : '😔 约定没能兑现';
        self.bubbleExpiresAtTick = this.tickCount + 8;
      }
    };

    applyOutcome(maker, partner, makerThere, partnerThere);
    applyOutcome(partner, maker, partnerThere, makerThere);
    if (touched.length > 0) this.storage.saveRelationships(touched);
  }

  /* ---------------------------------------------------------------------- */
  /* Relationships / goals / movement                                       */
  /* ---------------------------------------------------------------------- */

  private getOrInitRelationship(from: AgentState, to: AgentState): RelationshipEdge {
    let edge = this.relationships.find((r) => r.fromId === from.id && r.toId === to.id);
    if (!edge) {
      edge = {
        fromId: from.id,
        toId: to.id,
        fromName: from.name,
        toName: to.name,
        affinity: 52,
        relationLabel: '小镇街坊',
        impression: `经常见面的${to.role}，印象友善`,
        interactionCount: 0,
        lastDelta: 0,
        updatedTimeStr: this.formatTime(this.minuteOfDay),
      };
      this.relationships.push(edge);
    }
    return edge;
  }

  /** Hunger override: when satiety is critically low, head to the nearest food place. */
  private updateHungerGoal(agent: AgentState, absMinute: number): void {
    const existing = this.hungerGoals.get(agent.id);
    if (existing) {
      if (absMinute >= existing.expiresAtAbsMinute || agent.mood.satiety >= HUNGER_RECOVERY) {
        this.hungerGoals.delete(agent.id);
      }
    }
    if (this.hungerGoals.has(agent.id)) return;
    if (agent.mood.satiety >= HUNGER_THRESHOLD) return;
    if (this.minuteOfDay < 6 * 60 || this.minuteOfDay >= 23 * 60) return;
    const place = this.pickFoodPlace(agent);
    if (!place) return;
    this.hungerGoals.set(agent.id, {
      placeId: place.id,
      activity: `去${place.name}吃点东西`,
      emoji: '🍽️',
      expiresAtAbsMinute: absMinute + HUNGER_GOAL_MINUTES,
    });
  }

  private pickFoodPlace(agent: AgentState): Place | null {
    const foods = this.map.places.filter((p) => FOOD_PLACE_IDS.includes(p.id));
    if (foods.length === 0) return null;
    const here = foods.find((p) => p.id === agent.currentPlaceId);
    if (here) return here;
    const distTo = (place: Place) =>
      Math.min(
        ...place.spots.map((spot) => Math.abs(spot.x - agent.x) + Math.abs(spot.y - agent.y)),
        999
      );
    return [...foods].sort((a, b) => distTo(a) - distTo(b))[0];
  }

  /**
   * Decide where the resident should be right now. Priority:
   *   player override > due promise > hunger > today's plan item > base routine.
   * The promise override only routes the agent; it never freezes movement or
   * blocks conversations. When it ends the plan item takes over again.
   */
  private assignRoutineGoal(agent: AgentState, initial: boolean): void {
    const absMinute = (this.day - 1) * 1440 + this.minuteOfDay;
    if (agent.overrideGoal && absMinute >= agent.overrideGoal.expiresAtMinute) {
      agent.overrideGoal = null;
    }

    this.updateHungerGoal(agent, absMinute);

    const duePromise = getDuePromiseForAgent(
      agent.id,
      this.promises,
      this.day,
      this.minuteOfDay,
      PROMISE_LEAD_MINUTES
    );
    const duePlace = duePromise
      ? (this.map.places.find((p) => p.id === duePromise.placeId) ?? null)
      : null;
    const hunger = this.hungerGoals.get(agent.id);
    const hungerPlace = hunger ? (this.map.places.find((p) => p.id === hunger.placeId) ?? null) : null;

    let desiredPlaceId: string;
    let desiredActivity: string;
    let desiredEmoji: string;

    if (agent.overrideGoal) {
      desiredPlaceId = agent.overrideGoal.placeId;
      desiredActivity = agent.overrideGoal.activity;
      desiredEmoji = agent.overrideGoal.emoji;
    } else if (duePromise && duePlace) {
      desiredPlaceId = duePlace.id;
      desiredActivity = duePromise.activity || `去${duePlace.name}赴约`;
      desiredEmoji = '🤝';
    } else if (hunger && hungerPlace) {
      desiredPlaceId = hungerPlace.id;
      desiredActivity =
        agent.currentPlaceId === hungerPlace.id && agent.targetPlaceId === hungerPlace.id
          ? `在${hungerPlace.name}吃点东西`
          : hunger.activity;
      desiredEmoji = hunger.emoji;
    } else {
      const planItem = getCurrentPlanItemForDay(agent.dailyPlan, this.day, this.minuteOfDay);
      if (planItem) {
        desiredPlaceId = planItem.placeId;
        desiredActivity = planItem.activity;
        desiredEmoji = planItem.emoji;
      } else {
        const hour = Math.floor(this.minuteOfDay / 60);
        const item: ScheduleItem =
          agent.schedule.find((s) => hour >= s.startHour && hour < s.endHour) ?? agent.schedule[0];
        desiredPlaceId = item.placeId;
        desiredActivity = item.activity;
        desiredEmoji = item.emoji;
      }
    }

    // Rain shelter: redirect outdoor park routines indoors to cafe or library
    if (
      this.weather.type === 'rainy' &&
      desiredPlaceId === 'park' &&
      !agent.overrideGoal &&
      !duePromise
    ) {
      desiredPlaceId = agent.id.charCodeAt(0) % 2 === 0 ? 'cafe' : 'library';
      desiredActivity = desiredPlaceId === 'cafe' ? '外面下着雨，改去咖啡馆避雨小憩' : '外面下着雨，改去图书馆躲雨看书';
      desiredEmoji = '☔';
    }

    agent.currentActivity = desiredActivity;
    agent.activityEmoji = desiredEmoji;

    if (agent.targetPlaceId !== desiredPlaceId || (initial && agent.path.length === 0)) {
      const targetPlace = this.map.places.find((p) => p.id === desiredPlaceId);
      if (targetPlace) {
        this.routeAgentToPlace(agent, targetPlace);
      }
    }
  }

  private routeAgentToPlace(agent: AgentState, place: Place): void {
    agent.targetPlaceId = place.id;
    const taken = new Set(
      this.agents
        .filter((other) => other.id !== agent.id)
        .map((other) => `${other.targetX},${other.targetY}`)
    );

    const candidateSpots = [...place.spots];
    const offset = (agent.id.charCodeAt(0) + this.tickCount) % candidateSpots.length;
    const ordered = [...candidateSpots.slice(offset), ...candidateSpots.slice(0, offset)];
    const chosen: Point = ordered.find((pt) => !taken.has(`${pt.x},${pt.y}`)) ?? ordered[0];

    agent.targetX = chosen.x;
    agent.targetY = chosen.y;
    agent.path = findPath(this.map.tiles, { x: agent.x, y: agent.y }, chosen);
    if (agent.path.length > 0) {
      agent.status = 'walking';
    } else {
      this.updateStationaryStatus(agent);
    }
  }

  private stepAgentMovement(agent: AgentState): void {
    if (agent.path.length > 0) {
      const next = agent.path.shift()!;
      agent.x = next.x;
      agent.y = next.y;
      const here = findPlaceAt(this.map.places, agent.x, agent.y);
      agent.currentPlaceId = here ? here.id : null;

      if (agent.path.length === 0) {
        this.updateStationaryStatus(agent);
        if (here) {
          this.addMemory(agent, 'schedule', 3, `抵达${here.name}，开始${agent.currentActivity}。`);
        }
      } else {
        agent.status = 'walking';
      }
    } else {
      if (this.tickCount % 19 === agent.id.charCodeAt(0) % 19 && agent.targetPlaceId) {
        const place = this.map.places.find((p) => p.id === agent.targetPlaceId);
        if (place && place.id === 'park') {
          this.routeAgentToPlace(agent, place);
          return;
        }
      }
      this.updateStationaryStatus(agent);
    }
  }

  private updateStationaryStatus(agent: AgentState): void {
    const hour = Math.floor(this.minuteOfDay / 60);
    const isSleeping =
      agent.currentActivity.includes('睡') ||
      agent.currentActivity.includes('补觉') ||
      hour >= 23 ||
      hour < 6;
    if (isSleeping && agent.currentPlaceId === agent.homeId) {
      agent.status = 'resting';
    } else {
      agent.status = 'working';
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Encounters + dialogue playback                                         */
  /* ---------------------------------------------------------------------- */

  private detectEncounters(): void {
    const hour = Math.floor(this.minuteOfDay / 60);
    if (hour < 6 || hour >= 23) return;
    if (!this.llmQueue.canEnqueueEncounter()) return;

    for (let i = 0; i < this.agents.length; i++) {
      const a = this.agents[i];
      if (a.status === 'conversing' || a.status === 'resting' || a.status === 'reflecting') continue;
      if (this.tickCount < a.socialCooldownUntilTick) continue;
      if (hasPromiseAround(a.id, this.promises, this.day, this.minuteOfDay, PROMISE_AVOID_MINUTES)) {
        continue;
      }

      for (let j = i + 1; j < this.agents.length; j++) {
        const b = this.agents[j];
        if (b.status === 'conversing' || b.status === 'resting' || b.status === 'reflecting') continue;
        if (this.tickCount < b.socialCooldownUntilTick) continue;
        if (hasPromiseAround(b.id, this.promises, this.day, this.minuteOfDay, PROMISE_AVOID_MINUTES)) {
          continue;
        }

        const dist = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
        const sameNonHomePlace =
          a.currentPlaceId &&
          a.currentPlaceId === b.currentPlaceId &&
          !a.currentPlaceId.startsWith('home_') &&
          dist <= 4;

        if (dist <= 2 || sameNonHomePlace) {
          // Higher affinity slightly increases spontaneous chat probability!
          const rel = this.getOrInitRelationship(a, b);
          const chatProb = 0.24 + (rel.affinity / 100) * 0.18;
          if (Math.random() < chatProb) {
            void this.startEncounter(a, b, false);
            return;
          }
        }
      }
    }
  }

  private async startEncounter(a: AgentState, b: AgentState, forced: boolean): Promise<void> {
    if (!forced && !this.llmQueue.canEnqueueEncounter()) return;

    const epoch = this.worldEpoch;
    const requestDay = this.day;
    const requestMinute = this.minuteOfDay;
    const timeStr = this.formatTime(requestMinute);
    const convId = `conv-${requestDay}-${this.tickCount}-${a.id}-${b.id}-${Math.random()
      .toString(36)
      .slice(2, 5)}`;
    const place =
      findPlaceAt(this.map.places, a.x, a.y) ?? findPlaceAt(this.map.places, b.x, b.y);
    const placeName = place ? place.name : '小镇街道';

    const toneInfo = this.assessTone(a, b);
    a.status = 'conversing';
    b.status = 'conversing';
    a.conversationId = convId;
    b.conversationId = convId;
    a.bubbleText = '💬 ...';
    b.bubbleText = null;
    a.bubbleExpiresAtTick = this.tickCount + 35;

    const record: ConversationRecord = {
      id: convId,
      day: requestDay,
      participantIds: [a.id, b.id],
      participantNames: [a.name, b.name],
      placeName,
      startTimeStr: timeStr,
      status: 'generating',
      source: this.llmQueue.getStatus().connected ? 'llm' : 'fallback',
      turns: [],
    };
    this.conversations.unshift(record);
    if (this.conversations.length > 40) {
      this.conversations.length = 40;
    }

    const relAToB = this.getOrInitRelationship(a, b);
    const relBToA = this.getOrInitRelationship(b, a);

    // 0. Rule-based gossip BEFORE any awaits: the spread chain is recorded even
    //    if the local model is slow, disconnected or ignores the prompt.
    const spread = this.maybeSpreadGossip(a, b, relAToB, relBToA, timeStr);
    const messagesA = getKnownActiveMessages(this.messages, a.id, 2);
    const messagesB = getKnownActiveMessages(this.messages, b.id, 2);
    const gossipHint = spread
      ? {
          message: spread.message,
          fromId: spread.fromId,
          fromName: spread.fromName,
          toId: spread.toId,
          toName: spread.toName,
        }
      : null;

    // 1. Retrieve semantically relevant long-term memories via local vector embeddings
    const queryText = `${a.name}与${b.name}在${placeName}交流：${a.currentActivity}，${b.currentActivity}`;
    const queryVec = await this.llmQueue.embedText(queryText, 'query');
    if (epoch !== this.worldEpoch) return;

    const memoriesA = this.storage.retrieveRelevantMemories({
      agentId: a.id,
      queryVector: queryVec,
      queryText,
      partnerName: b.name,
      currentDay: requestDay,
      currentMinute: requestMinute,
      topK: 4,
    });
    const memoriesB = this.storage.retrieveRelevantMemories({
      agentId: b.id,
      queryVector: queryVec,
      queryText,
      partnerName: a.name,
      currentDay: requestDay,
      currentMinute: requestMinute,
      topK: 4,
    });
    if (epoch !== this.worldEpoch) return;

    record.retrievedCount = memoriesA.length + memoriesB.length;
    record.tone = toneInfo.tone;
    record.toneReasons = toneInfo.reasons;

    // 2. Enqueue single-concurrency GPU dialogue + relationship evolution task
    const res: DialogueResult = await this.llmQueue.enqueueDialogue({
      agentA: a,
      agentB: b,
      relAToB,
      relBToA,
      memoriesA,
      memoriesB,
      tone: toneInfo.tone,
      toneReasons: toneInfo.reasons,
      placeName,
      timeStr,
      day: requestDay,
      messagesA,
      messagesB,
      gossip: gossipHint,
      promiseContext: {
        currentDay: requestDay,
        currentMinute: requestMinute,
        agents: [
          { id: a.id, name: a.name },
          { id: b.id, name: b.name },
        ],
        places: this.map.places.map((p) => ({ id: p.id, name: p.name })),
      },
    });

    // A reset while the LLM call was in flight: drop the result completely.
    if (epoch !== this.worldEpoch) return;

    record.source = res.source;
    record.status = 'playing';
    record.affinityDelta = res.affinityDelta;
    record.impressionAToB = res.impressionAToB;
    record.impressionBToA = res.impressionBToA;
    this.storage.upsertConversation(record);

    this.activePlaybacks.set(convId, {
      record,
      pendingTurns: [...res.turns],
      nextTurnAtTick: this.tickCount + 1,
      summaryForA: res.summaryForA,
      summaryForB: res.summaryForB,
      affinityDelta: res.affinityDelta,
      impressionAToB: res.impressionAToB,
      impressionBToA: res.impressionBToA,
      actions: res.actions ?? [],
      promise: res.promise ?? null,
      requestDay,
      requestMinute,
    });
  }

  private applyDialogueActions(actions: DialogueActionDraft[]): void {
    if (!actions || actions.length === 0) return;
    for (const action of actions) {
      const message = this.messages.find((m) => m.id === action.messageId);
      if (!message) continue;
      const actor = this.agents.find((a) => a.name === action.agentName || a.id === action.agentName);
      if (!actor) continue;
      // Never record an LLM action for someone who has no way of knowing the
      // message (defence in depth on top of the prompt's known-message pool).
      if (!message.knownBy.some((k) => k.agentId === actor.id)) continue;
      this.recordMessageAction(message, actor, action.description);
    }
  }

  private stepConversations(): void {
    for (const [convId, playback] of this.activePlaybacks.entries()) {
      if (this.tickCount < playback.nextTurnAtTick) continue;

      const [idA, idB] = playback.record.participantIds;
      const agentA = this.agents.find((x) => x.id === idA);
      const agentB = this.agents.find((x) => x.id === idB);

      const nextTurn = playback.pendingTurns.shift();
      if (nextTurn) {
        const timeStr = this.formatTime(this.minuteOfDay);
        playback.record.turns.push({
          ...nextTurn,
          timeStr,
        });
        this.storage.upsertConversation(playback.record);

        const speaker = nextTurn.speakerId === idA ? agentA : agentB;
        const listener = nextTurn.speakerId === idA ? agentB : agentA;
        if (speaker) {
          speaker.bubbleText = nextTurn.text;
          speaker.bubbleExpiresAtTick = this.tickCount + 5;
        }
        if (listener && listener.bubbleText === '💬 ...') {
          listener.bubbleText = null;
        }

        playback.nextTurnAtTick = this.tickCount + 4;
      } else {
        playback.record.status = 'finished';
        this.storage.upsertConversation(playback.record);
        this.activePlaybacks.delete(convId);

        if (agentA && agentB) {
          const relAB = this.getOrInitRelationship(agentA, agentB);
          const relBA = this.getOrInitRelationship(agentB, agentA);
          const nowStr = this.formatTime(this.minuteOfDay);

          relAB.affinity = Math.max(0, Math.min(100, relAB.affinity + playback.affinityDelta));
          relAB.impression = playback.impressionAToB || relAB.impression;
          relAB.interactionCount += 1;
          relAB.lastDelta = playback.affinityDelta;
          relAB.updatedTimeStr = nowStr;

          relBA.affinity = Math.max(0, Math.min(100, relBA.affinity + playback.affinityDelta));
          relBA.impression = playback.impressionBToA || relBA.impression;
          relBA.interactionCount += 1;
          relBA.lastDelta = playback.affinityDelta;
          relBA.updatedTimeStr = nowStr;

          this.storage.saveRelationships([relAB, relBA]);

          // Conversation outcome feeds back into each person's stress, happiness
          // and social battery (smooth values, never zeroed out).
          const d = playback.affinityDelta;
          const toneBonus =
            playback.record.tone === 'warm' ? 2 : playback.record.tone === 'clash' ? -3 : 0;
          for (const ag of [agentA, agentB]) {
            ag.mood.stress = clampMoodValue(
              ag.mood.stress + (d > 0 ? -Math.min(6, 1.2 * d) : Math.min(10, 2.5 * -d))
            );
            ag.mood.happiness = clampMoodValue(
              ag.mood.happiness + Math.max(-8, Math.min(8, d * 2.2 + toneBonus))
            );
            ag.mood.social = clampMoodValue(ag.mood.social + Math.min(10, 5 + Math.max(0, d) * 1.5));
          }
        }

        // Optional `行动:` lines: recorded on the message + as a memory. Missing
        // ones are harmless because knownBy/edges were already applied above.
        this.applyDialogueActions(playback.actions);

        // Optional appointment: re-validated against the clock at the START of
        // the conversation, so a slow model / playback never silently drops an
        // appointment that was already accepted when the dialogue began (P1).
        if (playback.promise) {
          this.materializePromise(
            playback.promise,
            playback.record.id,
            playback.requestDay,
            playback.requestMinute
          );
        }

        if (agentA) {
          agentA.conversationId = null;
          agentA.socialCooldownUntilTick = this.tickCount + 38;
          this.updateStationaryStatus(agentA);
          if (agentA.path.length > 0) agentA.status = 'walking';
          this.addMemory(agentA, 'conversation', 6, playback.summaryForA, agentB?.name);
        }
        if (agentB) {
          agentB.conversationId = null;
          agentB.socialCooldownUntilTick = this.tickCount + 38;
          this.updateStationaryStatus(agentB);
          if (agentB.path.length > 0) agentB.status = 'walking';
          this.addMemory(agentB, 'conversation', 6, playback.summaryForB, agentA?.name);
        }
        this.saveCheckpoint();
        void this.backfillEmbeddings();
      }
    }
  }

  private addMemory(
    agent: AgentState,
    type: MemoryType,
    importance: number,
    content: string,
    partnerName?: string
  ): void {
    if (type === 'schedule' && agent.memories[0]?.content === content) {
      return;
    }
    const entry: MemoryEntry = {
      id: `mem-${this.day}-${this.tickCount}-${Math.random().toString(36).slice(2, 7)}`,
      day: this.day,
      timeStr: this.formatTime(this.minuteOfDay),
      type,
      importance,
      content,
      partnerName,
      embedded: false,
    };
    agent.memories.unshift(entry);
    if (agent.memories.length > 40) {
      agent.memories.length = 40;
    }
    this.storage.insertMemory(agent.id, entry);
  }

  /**
   * Five-state mood dynamics. Every value evolves smoothly per tick:
   *  - energy recovers while sleeping, drains while working/walking;
   *  - satiety and social drain slowly, and recover by eating at food places /
   *    chatting with neighbours;
   *  - stress rises at work / when hungry / lonely, falls with rest and good talks;
   *  - happiness gradually tracks the other states and gets nudged by events.
   * All values are clamped to [4, 100] so nothing ever collapses to zero.
   */
  private updateMood(agent: AgentState): void {
    const m = agent.mood;
    if (!m) return;
    const atFood = !!agent.currentPlaceId && FOOD_PLACE_IDS.includes(agent.currentPlaceId);
    const atWork =
      agent.status === 'working' &&
      !!agent.currentPlaceId &&
      agent.workPlaceIds.includes(agent.currentPlaceId);
    const sleeping = agent.status === 'resting';
    const conversing = agent.status === 'conversing' || agent.status === 'reflecting';

    if (sleeping) {
      m.energy += 0.3;
      m.stress -= 0.18;
    } else if (conversing) {
      m.energy -= 0.01;
      m.stress -= 0.012;
    } else if (atWork) {
      m.energy -= 0.065;
      m.stress += 0.085;
    } else if (agent.status === 'walking') {
      m.energy -= 0.032;
      m.stress -= 0.012;
    } else {
      m.energy -= 0.022;
      m.stress -= 0.032;
    }

    // Satiety: slow drain; an actual meal at a food place restores it up to 90.
    if (sleeping) {
      m.satiety -= 0.015;
    } else if (atFood && m.satiety < 90) {
      m.satiety += 0.27;
    } else {
      m.satiety -= 0.06;
    }

    // Social battery: drains slowly; food places and conversations restore it.
    if (sleeping) {
      m.social -= 0.006;
    } else {
      m.social -= 0.024;
      if (atFood) m.social += 0.035;
      if (conversing) m.social += 0.02;
    }

    if (m.satiety < HUNGER_THRESHOLD) m.stress += 0.03;
    if (m.social < 25 && !conversing) m.stress += 0.015;
    if (m.energy < 20) m.stress += 0.02;

    const target =
      52 +
      (m.energy - 55) * 0.16 +
      (m.satiety - 55) * 0.14 +
      (m.social - 55) * 0.16 -
      (m.stress - 30) * 0.32;
    m.happiness += (Math.max(8, Math.min(94, target)) - m.happiness) * 0.008;
    if (atFood && !sleeping) m.happiness += 0.012;
    if (sleeping) m.happiness += 0.006;

    m.energy = clampMoodValue(m.energy);
    m.stress = clampMoodValue(m.stress);
    m.satiety = clampMoodValue(m.satiety);
    m.social = clampMoodValue(m.social);
    m.happiness = clampMoodValue(m.happiness);
  }

  /**
   * Derives the dialogue tone from real state: stress, fatigue, hunger, being
   * interrupted at work, how the last conversation with this person went, and
   * the affinity buffer.
   */
  private assessTone(a: AgentState, b: AgentState): { tone: DialogueTone; reasons: string[]; tension: number } {
    const reasons: string[] = [];
    let tension = 0;

    for (const self of [a, b]) {
      if (self.mood.stress > 40) {
        const v = ((self.mood.stress - 40) / 100) * 0.9;
        tension += v;
        if (self.mood.stress >= 55) {
          reasons.push(`${self.name}压力偏高(${Math.round(self.mood.stress)})`);
        }
      }
      if (self.mood.energy < 35) {
        tension += ((35 - self.mood.energy) / 35) * 0.35;
        reasons.push(`${self.name}精力不足(${Math.round(self.mood.energy)})`);
      }
      if (self.mood.satiety < HUNGER_THRESHOLD) {
        tension += 0.14;
        reasons.push(`${self.name}饿着肚子(${Math.round(self.mood.satiety)})`);
      }
      if (self.mood.happiness < 28) {
        tension += 0.1;
        reasons.push(`${self.name}心情低落(${Math.round(self.mood.happiness)})`);
      }
      const interrupted =
        self.status === 'working' &&
        !!self.currentPlaceId &&
        self.workPlaceIds.includes(self.currentPlaceId);
      if (interrupted) {
        tension += 0.22 * self.interruptSensitivity;
        if (self.interruptSensitivity >= 0.6) {
          reasons.push(`${self.name}正在${self.currentActivity}，被打断很烦`);
        }
      }
    }

    const relAB = this.getOrInitRelationship(a, b);
    const relBA = this.getOrInitRelationship(b, a);
    if (relAB.lastDelta < 0 || relBA.lastDelta < 0) {
      tension += 0.18;
      reasons.push('上次交谈不欢而散，心里还有嫉隙');
    }
    const avgAffinity = (relAB.affinity + relBA.affinity) / 2;
    tension -= ((avgAffinity - 50) / 100) * 0.5;
    tension += Math.random() * 0.1 - 0.05; // tiny jitter only to break ties

    let tone: DialogueTone;
    if (tension < 0.15) tone = 'warm';
    else if (tension < 0.32) tone = 'neutral';
    else if (tension < 0.5) tone = 'tense';
    else tone = 'clash';

    return { tone, reasons, tension };
  }

  private handleCreateResident(payload: CreateResidentPayload): void {
    if (!payload || typeof payload !== 'object') return;
    if (this.agents.length >= MAX_RESIDENTS) return;

    const name = String(payload.name ?? '').trim().slice(0, 16);
    if (!name) return;

    const role = String(payload.role ?? '').trim().slice(0, 24) || '小镇新居民';
    const bio =
      String(payload.bio ?? '').trim().slice(0, 160) ||
      `刚搬进小镇的${role}，对这里的街道和邻居充满好奇。`;
    const speechStyle =
      String(payload.speechStyle ?? '').trim().slice(0, 80) || '自然随和，带着一点初来乍到的新鲜感';
    const flaw =
      String(payload.flaw ?? '').trim().slice(0, 80) || '刚搬来还不熟悉门道，偶尔有点小迷糊';

    const rawTraits = Array.isArray(payload.traits)
      ? payload.traits.map((t) => String(t).trim()).filter(Boolean).slice(0, 5)
      : [];
    const traits = rawTraits.length > 0 ? rawTraits : ['好奇心强', '友善随和'];

    const homes = this.map.places.filter((p) => p.category === 'home');
    const home =
      homes.find((p) => p.id === payload.homeId) ?? homes[0] ?? this.map.places[0];

    const appearance = normalizeAppearance(payload.appearance, FALLBACK_APPEARANCE);
    const gender = normalizeGender(payload.gender, 'unspecified');
    const { schedule, workPlaceIds, defaultEmoji } = buildScheduleFromPreset(
      payload.schedulePresetId,
      home.id,
      role
    );
    const emoji = String(payload.emoji ?? '').trim().slice(0, 4) || defaultEmoji;

    const id = `custom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const spot = home.spots[this.agents.length % home.spots.length] ?? { x: home.bounds.x + 1, y: home.bounds.y + 1 };
    const nowTime = this.formatTime(this.minuteOfDay);

    const goal = normalizeGoal(
      id,
      {
        id: `goal-${id}`,
        title: String(payload.goalTitle ?? '').trim().slice(0, 48),
        detail: String(payload.goalDetail ?? '').trim().slice(0, 160),
      },
      null
    );

    const newAgent: AgentState = {
      id,
      name,
      role,
      gender,
      avatarColor: appearance.outfitColor,
      emoji,
      appearance,
      bio,
      traits,
      speechStyle,
      flaw,
      workPlaceIds,
      interruptSensitivity: 0.5,
      mood: { ...DEFAULT_MOOD },
      homeId: home.id,
      x: spot.x,
      y: spot.y,
      targetX: spot.x,
      targetY: spot.y,
      path: [],
      currentPlaceId: home.id,
      targetPlaceId: home.id,
      status: 'idle',
      currentActivity: `刚搬进${home.name}，正在收拾行李`,
      activityEmoji: emoji,
      bubbleText: `大家好，我是新搬来的${name}！`,
      bubbleExpiresAtTick: this.tickCount + 8,
      conversationId: null,
      socialCooldownUntilTick: 0,
      lastReflectionDay: 0,
      overrideGoal: null,
      goal,
      dailyPlan: null,
      coins: DEFAULT_COINS,
      inventory: createInitialInventory(id),
      schedule,
      memories: [
        {
          id: `m-join-${id}`,
          day: this.day,
          timeStr: nowTime,
          type: 'schedule',
          importance: 7,
          content: `今天搬进了${home.name}，成为小镇的新居民。想早点认识大家，实现“${goal.title}”。`,
        },
      ],
    };

    const existingAgents = [...this.agents];
    this.agents.push(newAgent);

    const newEdges: RelationshipEdge[] = [];
    for (const other of existingAgents) {
      const e1: RelationshipEdge = {
        fromId: newAgent.id,
        toId: other.id,
        fromName: newAgent.name,
        toName: other.name,
        affinity: 52,
        relationLabel: '新邻居',
        impression: `小镇里的${other.role}，期待早点熟络起来`,
        interactionCount: 0,
        lastDelta: 0,
        updatedTimeStr: nowTime,
      };
      const e2: RelationshipEdge = {
        fromId: other.id,
        toId: newAgent.id,
        fromName: other.name,
        toName: newAgent.name,
        affinity: 52,
        relationLabel: '新搬来的邻居',
        impression: `刚搬进${home.name}的${newAgent.role}，看着挺好相处`,
        interactionCount: 0,
        lastDelta: 0,
        updatedTimeStr: nowTime,
      };
      this.relationships.push(e1, e2);
      newEdges.push(e1, e2);
    }

    this.assignRoutineGoal(newAgent, true);
    this.saveCheckpoint();
    if (newEdges.length > 0) {
      this.storage.saveRelationships(newEdges);
    }
    this.ensureTodayPlans();
    this.onUpdate(this.getSnapshot());
  }

  private createDefaultVisitor(): VisitorState {
    return {
      active: false,
      name: '旅人访客',
      appearance: {
        skinTone: '#f6d0b1',
        hairStyle: 'short',
        hairColor: '#4a2e1f',
        eyeStyle: 'round',
        outfitStyle: 'jacket',
        outfitColor: '#0ea5e9',
        accessory: 'scarf',
      },
      x: 12,
      y: 9,
      targetX: 12,
      targetY: 9,
      path: [],
      currentPlaceId: 'park',
      coins: VISITOR_DEFAULT_COINS,
      inventory: [
        createInventoryItem(findCatalogItem('cinnamon_roll')!, 'initial'),
        createInventoryItem(findCatalogItem('ginkgo_bouquet')!, 'initial'),
      ],
      bubbleText: null,
      bubbleExpiresAtTick: 0,
      affinities: {},
      chats: {},
      chattingWithId: null,
    };
  }

  private normalizeVisitorState(raw?: Partial<VisitorState> | null): VisitorState {
    const base = this.createDefaultVisitor();
    if (!raw || typeof raw !== 'object') return base;
    const x = Number.isFinite(Number(raw.x)) && isWalkable(this.map.tiles, Number(raw.x), Number(raw.y)) ? Number(raw.x) : base.x;
    const y = Number.isFinite(Number(raw.y)) && isWalkable(this.map.tiles, x, Number(raw.y)) ? Number(raw.y) : base.y;
    const affinities: Record<string, number> = {};
    if (raw.affinities && typeof raw.affinities === 'object') {
      for (const [k, v] of Object.entries(raw.affinities)) {
        if (Number.isFinite(Number(v))) affinities[k] = Math.max(0, Math.min(100, Math.round(Number(v))));
      }
    }
    const chats: VisitorState['chats'] = {};
    if (raw.chats && typeof raw.chats === 'object') {
      for (const [k, list] of Object.entries(raw.chats)) {
        if (Array.isArray(list)) chats[k] = list.slice(-24);
      }
    }
    return {
      ...base,
      active: Boolean(raw.active),
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 16) : base.name,
      appearance: normalizeAppearance(raw.appearance, base.appearance),
      x,
      y,
      targetX: x,
      targetY: y,
      path: [],
      currentPlaceId: findPlaceAt(this.map.places, x, y)?.id ?? null,
      coins: normalizeCoins(raw.coins, VISITOR_DEFAULT_COINS),
      inventory: Array.isArray(raw.inventory) ? normalizeInventory(raw.inventory) : base.inventory,
      affinities,
      chats,
      chattingWithId: null,
    };
  }

  private stepVisitorMovement(): void {
    if (!this.visitor.active || this.visitor.path.length === 0) return;
    const next = this.visitor.path.shift()!;
    this.visitor.x = next.x;
    this.visitor.y = next.y;
    this.visitor.currentPlaceId = findPlaceAt(this.map.places, next.x, next.y)?.id ?? null;
  }

  private stepEconomyAndGifts(): void {
    const timeStr = this.formatTime(this.minuteOfDay);

    for (const agent of this.agents) {
      if (agent.status === 'resting') continue;

      // 1. Working at workplace earns a small amount of coins
      if (
        agent.status === 'working' &&
        agent.currentPlaceId &&
        agent.workPlaceIds.includes(agent.currentPlaceId)
      ) {
        agent.coins = normalizeCoins(agent.coins + 4);
      }

      // 2. Visiting a shop/cafe/bistro/library/studio may buy a specialty item
      if (
        agent.status === 'working' &&
        agent.currentPlaceId &&
        agent.inventory.length < MAX_INVENTORY_SIZE &&
        Math.random() < 0.16
      ) {
        const shopItem = pickShopItemAtPlace(agent.currentPlaceId);
        if (shopItem && agent.coins >= shopItem.price) {
          agent.coins -= shopItem.price;
          agent.inventory.push(createInventoryItem(shopItem, 'shop'));
          const place = this.map.places.find((p) => p.id === agent.currentPlaceId);
          this.addMemory(
            agent,
            'schedule',
            4,
            `在${place?.name || '小镇'}花了 ${shopItem.price} 🪙 买了一件${shopItem.emoji}${shopItem.name}。`
          );
        }
      }
    }

    // 3. Occasional resident-to-resident gifting when two friends share a place
    if (Math.random() < 0.22) {
      const candidates = this.agents.filter(
        (a) =>
          a.status !== 'resting' &&
          a.status !== 'conversing' &&
          a.status !== 'reflecting' &&
          a.currentPlaceId &&
          a.inventory.length > 0
      );
      for (const giver of candidates) {
        const receiver = this.agents.find(
          (b) =>
            b.id !== giver.id &&
            b.currentPlaceId === giver.currentPlaceId &&
            b.status !== 'resting' &&
            b.status !== 'reflecting' &&
            b.inventory.length < MAX_INVENTORY_SIZE
        );
        if (!receiver) continue;

        const item = giver.inventory.pop()!;
        const gifted = { ...item, source: 'gift' as const, fromName: giver.name };
        receiver.inventory.push(gifted);

        const affinityBonus = 4;
        const relGR = this.getOrInitRelationship(giver, receiver);
        const relRG = this.getOrInitRelationship(receiver, giver);
        relGR.affinity = Math.min(100, relGR.affinity + affinityBonus);
        relRG.affinity = Math.min(100, relRG.affinity + affinityBonus);
        relGR.lastDelta = affinityBonus;
        relRG.lastDelta = affinityBonus;
        relGR.updatedTimeStr = timeStr;
        relRG.updatedTimeStr = timeStr;
        relRG.impression = `送了我${item.emoji}${item.name}，特别贴心`;
        this.storage.saveRelationships([relGR, relRG]);

        giver.mood.happiness = clampMoodValue(giver.mood.happiness + 4);
        receiver.mood.happiness = clampMoodValue(receiver.mood.happiness + 6);
        giver.bubbleText = `🎁 送给${receiver.name}一份${item.emoji}${item.name}`;
        giver.bubbleExpiresAtTick = this.tickCount + 8;
        receiver.bubbleText = `谢谢${giver.name}的${item.emoji}${item.name}！`;
        receiver.bubbleExpiresAtTick = this.tickCount + 8;

        this.addMemory(
          giver,
          'conversation',
          6,
          `把随身带着的${item.emoji}${item.name}送给了${receiver.name}，对方很开心。`,
          receiver.name
        );
        this.addMemory(
          receiver,
          'conversation',
          7,
          `收到了${giver.name}送的${item.emoji}${item.name}，觉得心里暖暖的。`,
          giver.name
        );

        this.recentGifts.unshift({
          id: `gift_${this.day}_${this.tickCount}_${Math.random().toString(36).slice(2, 5)}`,
          day: this.day,
          timeStr,
          fromId: giver.id,
          fromName: giver.name,
          toId: receiver.id,
          toName: receiver.name,
          itemName: item.name,
          itemEmoji: item.emoji,
          affinityBonus,
        });
        if (this.recentGifts.length > 40) this.recentGifts.length = 40;
        break;
      }
    }
  }

  private handleVisitorChat(cmd: Extract<ClientCommand, { type: 'visitor_chat' }>): void {
    if (!this.visitor.active) return;
    const agent = this.agents.find((a) => a.id === cmd.agentId);
    if (!agent) return;
    const text = String(cmd.text ?? '').trim().slice(0, 180);
    if (!text) return;

    const timeStr = this.formatTime(this.minuteOfDay);
    const place = this.map.places.find((p) => p.id === agent.currentPlaceId);
    const placeName = place?.name ?? '小镇街道';

    // Handle optional gift from visitor inventory
    let giftItemName: string | undefined;
    if (cmd.giftItemId) {
      const idx = this.visitor.inventory.findIndex((i) => i.id === cmd.giftItemId);
      if (idx >= 0) {
        const [item] = this.visitor.inventory.splice(idx, 1);
        giftItemName = `${item.emoji}${item.name}`;
        if (agent.inventory.length < MAX_INVENTORY_SIZE) {
          agent.inventory.push({ ...item, source: 'gift', fromName: this.visitor.name });
        }
        this.recentGifts.unshift({
          id: `gift_v_${this.day}_${this.tickCount}_${Math.random().toString(36).slice(2, 5)}`,
          day: this.day,
          timeStr,
          fromId: 'visitor',
          fromName: this.visitor.name,
          toId: agent.id,
          toName: agent.name,
          itemName: item.name,
          itemEmoji: item.emoji,
          affinityBonus: 6,
        });
        if (this.recentGifts.length > 40) this.recentGifts.length = 40;
      }
    }

    // Optionally seed the visitor's message as a whisper rumor so the resident can spread it!
    if (cmd.spreadAsRumor) {
      this.handleInjectMessage({
        type: 'inject_message',
        title: truncateText(text, 16),
        content: `访客${this.visitor.name}悄悄说：${text}`,
        kind: 'rumor',
        mode: 'whisper',
        targetAgentId: agent.id,
        importance: 7,
      });
    }

    const history = (this.visitor.chats[agent.id] ??= []);
    history.push({
      id: `vmsg_${Date.now().toString(36)}_u`,
      day: this.day,
      timeStr,
      sender: 'visitor',
      senderName: this.visitor.name,
      text,
      giftItemName,
    });
    if (history.length > 24) history.splice(0, history.length - 24);

    this.visitor.chattingWithId = agent.id;
    this.visitor.bubbleText = truncateText(text, 28);
    this.visitor.bubbleExpiresAtTick = this.tickCount + 8;
    this.onUpdate(this.getSnapshot());

    const epoch = this.worldEpoch;
    const currentAffinity = this.visitor.affinities[agent.id] ?? 55;
    const visitorName = this.visitor.name;

    void this.llmQueue
      .enqueueVisitorReply({
        agent,
        visitorName,
        visitorText: text,
        affinity: currentAffinity,
        recentMemories: agent.memories.slice(0, 6),
        recentChatHistory: history.slice(-6).map((m) => ({ sender: m.sender, text: m.text })),
        placeName,
        timeStr,
        weatherLabel: this.weather.label,
        giftItemName,
      })
      .then((res) => {
        if (epoch !== this.worldEpoch) return;
        const target = this.agents.find((a) => a.id === agent.id);
        if (!target) return;

        const replyTime = this.formatTime(this.minuteOfDay);
        const list = (this.visitor.chats[target.id] ??= []);
        list.push({
          id: `vmsg_${Date.now().toString(36)}_a`,
          day: this.day,
          timeStr: replyTime,
          sender: 'agent',
          senderName: target.name,
          text: res.reply,
        });
        if (list.length > 24) list.splice(0, list.length - 24);

        const nextAffinity = Math.max(0, Math.min(100, currentAffinity + res.affinityDelta));
        this.visitor.affinities[target.id] = nextAffinity;
        if (this.visitor.chattingWithId === target.id) {
          this.visitor.chattingWithId = null;
        }

        target.mood.social = clampMoodValue(target.mood.social + 10);
        target.mood.happiness = clampMoodValue(target.mood.happiness + (giftItemName ? 6 : 3));
        target.bubbleText = truncateText(res.reply, 32);
        target.bubbleExpiresAtTick = this.tickCount + 10;

        this.addMemory(target, 'conversation', giftItemName ? 8 : 7, res.memorySummary, visitorName);
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
      });
  }

  private publishNewspaper(reportDay: number): DailyNewspaper {
    const issue = generateDailyNewspaper({
      reportDay,
      publishedDay: this.day,
      publishedTimeStr: this.formatTime(this.minuteOfDay),
      weather: this.weather,
      agents: this.agents,
      conversations: this.conversations,
      relationships: this.relationships,
      promises: this.promises,
      messages: this.messages,
      gifts: this.recentGifts,
    });
    // Replace existing issue for the same reportDay if refreshed
    this.newspapers = [issue, ...this.newspapers.filter((n) => n.day !== reportDay)].slice(0, 14);
    return issue;
  }

  private formatTime(minuteOfDay: number): string {
    const h = Math.floor(minuteOfDay / 60) % 24;
    const m = minuteOfDay % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
}
