import {
  clampMoodValue,
  createInitialAgents,
  createInitialRelationships,
  DEFAULT_MOOD,
  normalizeGender,
  normalizeGoal,
  pickNextGoalForAgent,
} from './agents.js';
import {
  buildScheduleFromPreset,
  FALLBACK_APPEARANCE,
  MAX_RESIDENTS,
  normalizeAppearance,
} from './appearance.js';
import {
  CRAFTSMAN_ID,
  createCraftsmanAgent,
  createStarterBulletinPosts,
  evaluateResidentVote,
  synthesizeResidentBulletinPost,
} from './builder.js';
import {
  createInitialInventory,
  createInventoryItem,
  DEFAULT_COINS,
  findCatalogItem,
  isAgentNearVisitor,
  MAX_INVENTORY_SIZE,
  normalizeCoins,
  normalizeInventory,
  pickShopItemAtPlace,
  VISITOR_DEFAULT_COINS,
} from './economy.js';
import {
  clampObjectPosition,
  createStarterObjectsForCustomPlace,
  findOpenSpotInRoom,
  getObjectCatalogEntry,
  isIndoorPlace,
  normalizeRoomObjects,
  objectBlocksDoorway,
  seedInitialRoomObjects,
} from './furniture.js';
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
import {
  applyCompletedBuildingToMap,
  buildTownMap,
  expandMapEast,
  expandMapNorth,
  expandMapSouth,
  findPath,
  findPlaceAt,
  isWalkable,
  listBuildingPlotCandidates,
  markConstructionSiteOnMap,
  MAX_CUSTOM_BUILDINGS,
  TownMap,
  VERTICAL_BLOCK_ROWS,
} from './map.js';
import {
  computeSeasonState,
  createWeatherState,
  generateDailyNewspaper,
  normalizeWeatherState,
  pickNextWeather,
  SEASON_ORDER,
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
  BulletinPost,
  ClientCommand,
  ConstructionProject,
  ConstructionVoteVia,
  ConversationRecord,
  CreateResidentPayload,
  CustomShopItem,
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
  RoomObject,
  RoomObjectKind,
  ScheduleItem,
  TownMessage,
  VisitorState,
  WeatherState,
  WorldEffect,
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
  private effects: WorldEffect[] = [];
  private projects: ConstructionProject[] = [];
  private customItems: CustomShopItem[] = [];
  private bulletinPosts: BulletinPost[] = [];
  private objects: RoomObject[] = [];
  private objectBlockCooldowns = new Map<string, number>();
  private seasonOffset = 0;
  private proposingBlueprint = false;
  private lastOutreachPitchTick = -100;
  private discussedTopicPairs = new Set<string>();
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
      this.seasonOffset = Number.isFinite(Number(loaded.extras?.seasonOffset))
        ? Number(loaded.extras!.seasonOffset)
        : 0;
      const loadedSeason = computeSeasonState(this.day, this.seasonOffset);
      this.weather = normalizeWeatherState(loaded.extras?.weather, this.day, loadedSeason.type);
      // Re-create north blocks that were prepended before this save BEFORE validating the
      // visitor's saved position: its y coordinate is already in the shifted coordinate system.
      const savedNorthShift = Math.max(
        0,
        Math.floor((Number(loaded.extras?.mapNorthShift) || 0) / VERTICAL_BLOCK_ROWS) *
          VERTICAL_BLOCK_ROWS
      );
      for (let i = 0; i < savedNorthShift; i += VERTICAL_BLOCK_ROWS) {
        expandMapNorth(this.map, VERTICAL_BLOCK_ROWS);
      }
      this.visitor = this.normalizeVisitorState(loaded.extras?.visitor);
      this.newspapers = Array.isArray(loaded.extras?.newspapers)
        ? loaded.extras.newspapers.slice(0, 14)
        : [];
      this.recentGifts = Array.isArray(loaded.extras?.recentGifts)
        ? loaded.extras.recentGifts.slice(0, 40)
        : [];
      this.projects = Array.isArray(loaded.extras?.projects)
        ? loaded.extras.projects.slice(0, 24)
        : [];
      this.customItems = Array.isArray(loaded.extras?.customItems)
        ? loaded.extras.customItems.slice(0, 24)
        : [];
      this.bulletinPosts =
        Array.isArray(loaded.extras?.bulletinPosts) && loaded.extras.bulletinPosts.length > 0
          ? loaded.extras.bulletinPosts.slice(0, 36)
          : createStarterBulletinPosts(this.day, this.formatTime(this.minuteOfDay));
      this.syncNewspapersToBulletin();
      this.replayDynamicBuildingsOnMap();
      this.objects = normalizeRoomObjects(loaded.extras?.objects, this.map.places);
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
    this.seasonOffset = 0;
    this.weather = createWeatherState('sunny', 1, computeSeasonState(1, 0).type);
    this.visitor = this.createDefaultVisitor();
    this.newspapers = [];
    this.recentGifts = [];
    this.effects = [];
    this.projects = [];
    this.customItems = [];
    this.bulletinPosts = createStarterBulletinPosts(1, '08:00');
    this.objectBlockCooldowns.clear();
    this.proposingBlueprint = false;
    this.lastOutreachPitchTick = -100;
    this.discussedTopicPairs.clear();
    this.map = buildTownMap();
    this.objects = seedInitialRoomObjects(this.map.places);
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
        seasonOffset: this.seasonOffset,
        weather: this.weather,
        visitor: {
          ...this.visitor,
          chattingWithId: null,
          bubbleText: null,
          bubbleExpiresAtTick: 0,
        },
        newspapers: this.newspapers.slice(0, 14),
        recentGifts: this.recentGifts.slice(0, 40),
        projects: this.projects.slice(0, 24),
        customItems: this.customItems.slice(0, 24),
        bulletinPosts: this.bulletinPosts.slice(0, 36),
        objects: this.objects.slice(0, 160),
        mapNorthShift: this.map.northShift,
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
        const curSeason = computeSeasonState(this.day, this.seasonOffset);
        this.weather = createWeatherState(cmd.weather, this.day, curSeason.type);
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'set_season': {
        const targetIdx = SEASON_ORDER.indexOf(cmd.season);
        if (targetIdx < 0) break;
        const baseIdx = Math.floor(Math.max(0, this.day - 1) / 7) % 4;
        this.seasonOffset = ((targetIdx - baseIdx) % 4 + 4) % 4;
        const nextSeason = computeSeasonState(this.day, this.seasonOffset);
        // Re-align weather flavor (and avoid snow in spring/summer when switching manually)
        const nextWeatherType =
          (nextSeason.type === 'spring' || nextSeason.type === 'summer') && this.weather.type === 'snowy'
            ? 'sunny'
            : this.weather.type;
        this.weather = createWeatherState(nextWeatherType, this.day, nextSeason.type);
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
          const park = this.map.places.find((p) => p.id === 'park');
          const fallback = park?.spots?.[0] ?? { x: 12, y: 9 };
          this.visitor.x = fallback.x;
          this.visitor.y = fallback.y;
          this.visitor.targetX = fallback.x;
          this.visitor.targetY = fallback.y;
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
        const custom = !cat ? this.customItems.find((i) => i.itemId === cmd.itemId) : undefined;
        const itemDef = cat
          ? cat
          : custom
          ? { itemId: custom.itemId, name: custom.name, emoji: custom.emoji, price: custom.price, placeId: custom.placeId, tags: ['custom'] }
          : null;
        if (!itemDef) break;
        // Must physically be inside the shop/place that sells this item!
        if (!this.visitor.currentPlaceId || this.visitor.currentPlaceId !== itemDef.placeId) break;
        if (this.visitor.coins < itemDef.price || this.visitor.inventory.length >= MAX_INVENTORY_SIZE) break;
        this.visitor.coins -= itemDef.price;
        this.visitor.inventory.push(createInventoryItem(itemDef, 'shop'));
        this.visitor.bubbleText = `买了一件 ${itemDef.emoji}${itemDef.name}`;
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
      case 'recruit_craftsman': {
        this.ensureCraftsmanResident();
        break;
      }
      case 'trigger_blueprint_proposal': {
        this.ensureCraftsmanResident();
        void this.startBlueprintProposal(cmd.hint);
        break;
      }
      case 'vote_construction': {
        this.handlePlayerConstructionVote(cmd.projectId, cmd.choice, cmd.reason);
        break;
      }
      case 'post_bulletin': {
        this.handlePostBulletin(cmd.kind, cmd.title, cmd.content);
        break;
      }
      case 'support_bulletin': {
        this.handleSupportBulletin(cmd.postId);
        break;
      }
      case 'move_room_object': {
        this.handleMoveRoomObject(cmd.objectId, cmd.targetPlaceId, cmd.x, cmd.y);
        break;
      }
      case 'add_room_object': {
        this.handleAddRoomObject(cmd.placeId, cmd.kind, cmd.x, cmd.y, cmd.name, cmd.color);
        break;
      }
      case 'trash_room_object': {
        this.handleTrashRoomObject(cmd.objectId, cmd.trashCanId);
        break;
      }
      case 'trash_inventory_item': {
        this.handleTrashInventoryItem(cmd.ownerType, cmd.itemId, cmd.agentId, cmd.trashCanId);
        break;
      }
      case 'empty_trash_can': {
        this.handleEmptyTrashCan(cmd.trashCanId);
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
      season: computeSeasonState(this.day, this.seasonOffset),
      weather: this.weather,
      visitor: this.visitor,
      newspapers: this.newspapers.slice(0, 14),
      recentGifts: this.recentGifts.slice(0, 20),
      effects: this.effects.slice(-16),
      projects: this.projects.slice(0, 16),
      customItems: this.customItems.slice(0, 24),
      bulletinPosts: this.bulletinPosts.slice(0, 36),
      objects: this.objects,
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
      const newSeason = computeSeasonState(this.day, this.seasonOffset);
      this.weather = createWeatherState(
        pickNextWeather(this.weather.type, newSeason.type),
        this.day,
        newSeason.type
      );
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
    this.effects = this.effects.filter((e) => this.tickCount - e.createdTick <= 6);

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
    this.stepConstructionSystem();
    this.stepBulletinBoard();
    this.stepRoomObjects();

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

  private handleInjectMessage(
    cmd: Extract<ClientCommand, { type: 'inject_message' }>,
    createdBy: 'player' | 'system' = 'player'
  ): TownMessage | null {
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
      createdBy,
    });
    if (!message) return null;

    this.messages.unshift(message);
    if (this.messages.length > MAX_MESSAGES_IN_MEMORY) {
      this.messages.length = MAX_MESSAGES_IN_MEMORY;
    }
    this.deliverInitialMessageKnowledge(message, timeStr);
    this.storage.saveMessage(message);
    this.onUpdate(this.getSnapshot());
    return message;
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
        this.advanceAgentGoal(self, 12, `兑现了和${other.name}的约定`);
      } else if (selfThere && !otherThere) {
        rel.impression = `约好${timeLabel}在${promise.placeName}见面却没来，有点失望`;
      } else if (!selfThere && otherThere) {
        rel.impression = `我失约了，对${other.name}有些过意不去`;
      }
      this.syncRelationshipStage(rel, self, other);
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
    this.emitEffect(agent, '🥐 饿了', '#fb923c');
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

    // Craftsman outreach during active voting: first pin poster at Plaza Bulletin Board,
    // then physically walk across town to pitch the proposal face-to-face to unvoted residents!
    const activeVoting = this.projects.find((p) => p.status === 'voting');
    if (
      (agent.id === CRAFTSMAN_ID || agent.isCraftsman) &&
      activeVoting &&
      !agent.overrideGoal &&
      !duePromise &&
      this.minuteOfDay >= 7 * 60 &&
      this.minuteOfDay < 22 * 60
    ) {
      if (!activeVoting.postedAtPlaza) {
        agent.currentActivity = `去广场报刊栏张贴「${activeVoting.blueprint.name}」提案海报`;
        agent.activityEmoji = '📌';
    // Derive the plaza board spot from the park's current bounds so it moves with north growth.
    const parkPlace = this.map.places.find((p) => p.id === 'park');
    const boardPt = parkPlace
      ? { x: parkPlace.bounds.x + 2, y: parkPlace.bounds.y + parkPlace.bounds.h - 1 }
      : { x: 12, y: 10 };
        if (
          agent.currentPlaceId !== 'park' &&
          (agent.targetX !== boardPt.x || agent.targetY !== boardPt.y)
        ) {
          agent.targetPlaceId = 'park';
          agent.targetX = boardPt.x;
          agent.targetY = boardPt.y;
          agent.path = findPath(this.map.tiles, { x: agent.x, y: agent.y }, boardPt);
          if (agent.path.length > 0) agent.status = 'walking';
        }
        return;
      }

      const nextTarget = this.findNearestUnvotedResident(agent, activeVoting);
      if (nextTarget) {
        agent.currentActivity = `去找${nextTarget.name}沟通「${activeVoting.blueprint.name}」提案`;
        agent.activityEmoji = '🗣️';
        const dist = Math.hypot(nextTarget.x - agent.x, nextTarget.y - agent.y);
        const sameIndoor =
          agent.currentPlaceId &&
          agent.currentPlaceId !== 'park' &&
          agent.currentPlaceId === nextTarget.currentPlaceId;
        if (!sameIndoor && dist > 2.2) {
          const dest = { x: nextTarget.x, y: nextTarget.y };
          if (
            agent.path.length === 0 ||
            Math.abs(agent.targetX - dest.x) + Math.abs(agent.targetY - dest.y) > 2
          ) {
            agent.targetPlaceId = nextTarget.currentPlaceId;
            agent.targetX = dest.x;
            agent.targetY = dest.y;
            agent.path = findPath(this.map.tiles, { x: agent.x, y: agent.y }, dest);
            if (agent.path.length > 0) agent.status = 'walking';
          }
        }
        return;
      }
    }

    // Craftsman heads to the active construction site during daytime hours!
    const activeBuild = this.projects.find((p) => p.status === 'building' && p.plotBounds && p.door);
    if (
      (agent.id === CRAFTSMAN_ID || agent.isCraftsman) &&
      activeBuild &&
      !agent.overrideGoal &&
      !duePromise &&
      this.minuteOfDay >= 8 * 60 &&
      this.minuteOfDay < 19 * 60
    ) {
      agent.currentActivity = `施工建造「${activeBuild.blueprint.name}」(${activeBuild.progress}%)`;
      agent.activityEmoji = '🔨';
      const sitePt = activeBuild.door!;
      if (
        (agent.targetX !== sitePt.x || agent.targetY !== sitePt.y) &&
        Math.abs(agent.x - sitePt.x) + Math.abs(agent.y - sitePt.y) > 1
      ) {
        agent.targetPlaceId = null;
        agent.targetX = sitePt.x;
        agent.targetY = sitePt.y;
        agent.path = findPath(this.map.tiles, { x: agent.x, y: agent.y }, sitePt);
        if (agent.path.length > 0) agent.status = 'walking';
      }
      return;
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

    const available = this.agents.filter(
      (a) =>
        a.status !== 'conversing' &&
        a.status !== 'resting' &&
        a.status !== 'reflecting' &&
        this.tickCount >= a.socialCooldownUntilTick &&
        !hasPromiseAround(a.id, this.promises, this.day, this.minuteOfDay, PROMISE_AVOID_MINUTES)
    );

    // 1. Multi-agent roundtable gathering (3-4 residents at a social place)
    const socialPlaces = ['cafe', 'bistro', 'park', 'bakery'];
    for (const placeId of socialPlaces) {
      const group = available.filter((a) => a.currentPlaceId === placeId);
      if (group.length >= 3 && Math.random() < 0.36) {
        const place = this.map.places.find((p) => p.id === placeId);
        if (place) {
          void this.startGroupGathering(group.slice(0, 4), place);
          return;
        }
      }
    }

    // 2. Standard 1v1 encounters (with cold-war avoidance + third-party mediation)
    for (let i = 0; i < available.length; i++) {
      const a = available[i];
      for (let j = i + 1; j < available.length; j++) {
        const b = available[j];

        const dist = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
        const sameNonHomePlace =
          a.currentPlaceId &&
          a.currentPlaceId === b.currentPlaceId &&
          !a.currentPlaceId.startsWith('home_') &&
          dist <= 4;

        if (dist <= 2 || sameNonHomePlace) {
          const relAB = this.getOrInitRelationship(a, b);
          const relBA = this.getOrInitRelationship(b, a);

          // Cold-war pairs deliberately avoid spontaneous 1v1 small talk
          if (relAB.stage === 'cold_war' || relBA.stage === 'cold_war') {
            continue;
          }

          // Chance for a friendly third-party resident to mediate an active cold war
          if (this.tryMediateColdWar(a, b) || this.tryMediateColdWar(b, a)) {
            return;
          }

          const chatProb = 0.24 + (relAB.affinity / 100) * 0.18;
          if (Math.random() < chatProb) {
            void this.startEncounter(a, b, false);
            return;
          }
        }
      }
    }
  }

  private async startGroupGathering(participants: AgentState[], place: Place): Promise<void> {
    if (participants.length < 3) return;
    const epoch = this.worldEpoch;
    const requestDay = this.day;
    const requestMinute = this.minuteOfDay;
    const timeStr = this.formatTime(requestMinute);
    const convId = `group-${requestDay}-${this.tickCount}-${Math.random().toString(36).slice(2, 6)}`;

    for (const ag of participants) {
      ag.status = 'conversing';
      ag.conversationId = convId;
      ag.bubbleText = null;
    }
    participants[0].bubbleText = '🎉 大家凑一块聊聊…';
    participants[0].bubbleExpiresAtTick = this.tickCount + 30;

    const record: ConversationRecord = {
      id: convId,
      day: requestDay,
      participantIds: [participants[0].id, participants[1].id],
      participantNames: [participants[0].name, participants[1].name],
      allParticipantIds: participants.map((p) => p.id),
      allParticipantNames: participants.map((p) => p.name),
      isGroup: true,
      placeName: place.name,
      startTimeStr: timeStr,
      status: 'generating',
      source: this.llmQueue.getStatus().connected ? 'llm' : 'fallback',
      tone: 'warm',
      turns: [],
    };
    this.conversations.unshift(record);
    if (this.conversations.length > 40) this.conversations.length = 40;
    this.onUpdate(this.getSnapshot());

    const activeTopic = this.messages
      .filter(
        (m) =>
          m.status === 'active' &&
          m.knownBy.some((k) => participants.some((p) => p.id === k.agentId))
      )
      .sort(
        (x, y) =>
          (this.isSystemRoutineMessage(x) ? 0 : 1) - (this.isSystemRoutineMessage(y) ? 0 : 1) ||
          y.importance - x.importance ||
          y.createdAtDay - x.createdAtDay ||
          y.createdAtMinute - x.createdAtMinute
      )[0];

    const curSeason = computeSeasonState(this.day, this.seasonOffset);
    const res = await this.llmQueue.enqueueGroupDialogue({
      participants,
      placeName: place.name,
      timeStr,
      weatherLabel: `${curSeason.label}季·${this.weather.label}`,
      topicHint: activeTopic
        ? `「${activeTopic.title}」：${activeTopic.content}`
        : undefined,
    });
    if (epoch !== this.worldEpoch) return;

    record.source = res.source;
    record.status = 'playing';
    record.affinityDelta = res.affinityDelta;
    record.impressionAToB = res.summary;
    this.storage.upsertConversation(record);

    this.activePlaybacks.set(convId, {
      record,
      pendingTurns: [...res.turns],
      nextTurnAtTick: this.tickCount + 1,
      summaryForA: res.summary,
      summaryForB: res.summary,
      affinityDelta: res.affinityDelta,
      impressionAToB: '',
      impressionBToA: '',
      actions: [],
      promise: null,
      requestDay,
      requestMinute,
    });
    this.onUpdate(this.getSnapshot());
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
    const messagesA = this.pickKnownMessagesForEncounter(a.id, 3);
    const messagesB = this.pickKnownMessagesForEncounter(b.id, 3);
    const gossipHint = spread
      ? {
          message: spread.message,
          fromId: spread.fromId,
          fromName: spread.fromName,
          toId: spread.toId,
          toName: spread.toName,
        }
      : null;
    // When both residents already know a fresh player-injected stone (via post/broadcast),
    // promote it as an active shared hot topic so they genuinely debate it instead of small talk!
    const sharedTopic = !gossipHint ? this.pickSharedHotTopic(a, b) : null;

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
      sharedTopic,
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

  private isSystemRoutineMessage(m: TownMessage): boolean {
    if (m.createdBy === 'system') return true;
    return /^(?:🎉 .+达成目标|🔨 动工：|🎊 新地标：)/.test(m.title);
  }

  private pickKnownMessagesForEncounter(agentId: string, limit = 3): TownMessage[] {
    const known = getKnownActiveMessages(this.messages, agentId, 12);
    return known
      .sort(
        (x, y) =>
          (this.isSystemRoutineMessage(y) ? 0 : 1) - (this.isSystemRoutineMessage(x) ? 0 : 1) ||
          y.importance - x.importance ||
          y.createdAtDay - x.createdAtDay ||
          y.createdAtMinute - x.createdAtMinute
      )
      .slice(0, limit);
  }

  private pickSharedHotTopic(a: AgentState, b: AgentState): TownMessage | null {
    const pairKey = [a.id, b.id].sort().join('--');
    const candidates = this.messages
      .filter(
        (m) =>
          m.status === 'active' &&
          !this.isSystemRoutineMessage(m) &&
          m.knownBy.some((k) => k.agentId === a.id) &&
          m.knownBy.some((k) => k.agentId === b.id) &&
          !this.discussedTopicPairs.has(`${m.id}::${pairKey}`)
      )
      .sort(
        (x, y) =>
          y.importance - x.importance ||
          y.createdAtDay - x.createdAtDay ||
          y.createdAtMinute - x.createdAtMinute
      );
    const picked = candidates[0] ?? null;
    if (picked) {
      this.discussedTopicPairs.add(`${picked.id}::${pairKey}`);
      if (this.discussedTopicPairs.size > 200) {
        const first = this.discussedTopicPairs.values().next().value;
        if (first) this.discussedTopicPairs.delete(first);
      }
    }
    return picked;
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

      const allIds =
        playback.record.allParticipantIds && playback.record.allParticipantIds.length >= 3
          ? playback.record.allParticipantIds
          : [...playback.record.participantIds];
      const participants = allIds
        .map((id) => this.agents.find((x) => x.id === id))
        .filter((x): x is AgentState => Boolean(x));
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

        const speaker = participants.find((p) => p.id === nextTurn.speakerId) ?? agentA;
        if (speaker) {
          speaker.bubbleText = nextTurn.text;
          speaker.bubbleExpiresAtTick = this.tickCount + 5;
        }
        for (const p of participants) {
          if (p.id !== speaker?.id && (p.bubbleText === '💬 ...' || p.bubbleText === '🎉 大家凑一块聊聊…')) {
            p.bubbleText = null;
          }
        }

        playback.nextTurnAtTick = this.tickCount + 4;
      } else {
        playback.record.status = 'finished';
        this.storage.upsertConversation(playback.record);
        this.activePlaybacks.delete(convId);

        const nowStr = this.formatTime(this.minuteOfDay);
        if (playback.record.isGroup && participants.length >= 3) {
          // Pairwise affinity boost & goal progress for roundtable gathering
          const touched: RelationshipEdge[] = [];
          for (let i = 0; i < participants.length; i++) {
            for (let j = i + 1; j < participants.length; j++) {
              const p1 = participants[i];
              const p2 = participants[j];
              const r12 = this.getOrInitRelationship(p1, p2);
              const r21 = this.getOrInitRelationship(p2, p1);
              r12.affinity = Math.max(0, Math.min(100, r12.affinity + playback.affinityDelta));
              r21.affinity = Math.max(0, Math.min(100, r21.affinity + playback.affinityDelta));
              r12.interactionCount += 1;
              r21.interactionCount += 1;
              r12.lastDelta = playback.affinityDelta;
              r21.lastDelta = playback.affinityDelta;
              r12.updatedTimeStr = nowStr;
              r21.updatedTimeStr = nowStr;
              this.syncRelationshipStage(r12, p1, p2);
              this.syncRelationshipStage(r21, p2, p1);
              touched.push(r12, r21);
            }
          }
          if (touched.length > 0) this.storage.saveRelationships(touched);
          for (const ag of participants) {
            ag.mood.happiness = clampMoodValue(ag.mood.happiness + 5);
            ag.mood.social = clampMoodValue(ag.mood.social + 10);
            ag.conversationId = null;
            ag.socialCooldownUntilTick = this.tickCount + 45;
            this.updateStationaryStatus(ag);
            if (ag.path.length > 0) ag.status = 'walking';
            this.addMemory(ag, 'conversation', 7, playback.summaryForA);
            this.emitEffect(ag, '🎉 聚会愉快', '#4ade80');
            this.advanceAgentGoal(ag, 5, '在圆桌小聚中获得启发');
          }
          this.saveCheckpoint();
          void this.backfillEmbeddings();
          continue;
        }

        if (agentA && agentB) {
          const relAB = this.getOrInitRelationship(agentA, agentB);
          const relBA = this.getOrInitRelationship(agentB, agentA);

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

          this.syncRelationshipStage(relAB, agentA, agentB);
          this.syncRelationshipStage(relBA, agentB, agentA);
          this.storage.saveRelationships([relAB, relBA]);

          const d = playback.affinityDelta;
          if (d >= 2) {
            this.emitEffect(agentA, `❤️ +${d}`, '#f472b6');
            this.emitEffect(agentB, `❤️ +${d}`, '#f472b6');
          } else if (d <= -2 || playback.record.tone === 'clash') {
            this.emitEffect(agentA, '💢', '#f87171');
            this.emitEffect(agentB, '💢', '#f87171');
          }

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

        this.applyDialogueActions(playback.actions);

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

      // 1. Working at workplace earns a small amount of coins + advances personal goal
      if (
        agent.status === 'working' &&
        agent.currentPlaceId &&
        agent.workPlaceIds.includes(agent.currentPlaceId)
      ) {
        agent.coins = normalizeCoins(agent.coins + 4);
        this.emitEffect(agent, '+4🪙', '#fbbf24');
        this.advanceAgentGoal(agent, 3, `专注推进「${agent.goal?.title || '日常工作'}」`);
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
        this.syncRelationshipStage(relGR, giver, receiver);
        this.syncRelationshipStage(relRG, receiver, giver);
        this.storage.saveRelationships([relGR, relRG]);
        this.emitEffect(giver, `🎁 送礼`, '#f472b6');
        this.emitEffect(receiver, `❤️ +${affinityBonus}`, '#f472b6');
        this.advanceAgentGoal(receiver, 8, `收到了${giver.name}的暖心礼物`);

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
    // Must be physically near the resident or in the same indoor room!
    if (!isAgentNearVisitor(this.visitor, agent)) return;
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

    const curSeasonForVisitor = computeSeasonState(this.day, this.seasonOffset);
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
        weatherLabel: `${curSeasonForVisitor.label}季·${this.weather.label}`,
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

        target.bubbleText = truncateText(res.reply, 32);
        target.bubbleExpiresAtTick = this.tickCount + 10;

        if (res.affinityDelta < 0) {
          target.mood.happiness = clampMoodValue(
            target.mood.happiness + Math.max(-14, Math.round(res.affinityDelta * 1.4))
          );
          target.mood.stress = clampMoodValue(
            target.mood.stress + Math.min(14, Math.round(Math.abs(res.affinityDelta) * 1.3))
          );
          this.emitEffect(target, `💢 好感 ${res.affinityDelta}`, '#f87171');
        } else if (res.affinityDelta === 0) {
          target.mood.social = clampMoodValue(target.mood.social + 2);
          this.emitEffect(target, '😐 冷淡', '#94a3b8');
        } else {
          target.mood.social = clampMoodValue(target.mood.social + 10);
          target.mood.happiness = clampMoodValue(target.mood.happiness + (giftItemName ? 6 : 3));
          if (giftItemName) {
            this.emitEffect(target, `🎁 ❤️+${res.affinityDelta}`, '#f472b6');
            this.advanceAgentGoal(target, 8, `收到访客${visitorName}的礼物`);
          } else {
            this.emitEffect(target, `❤️ +${res.affinityDelta}`, '#38bdf8');
          }
          if (target.id === CRAFTSMAN_ID || target.isCraftsman) {
            const buildingProj = this.projects.find((p) => p.status === 'building');
            if (buildingProj) {
              this.boostConstructionProgress(buildingProj, giftItemName ? 12 : 6, `访客${visitorName}来工地搭把手`);
            }
          }
        }

        const memImp = res.affinityDelta <= -5 ? 8 : giftItemName ? 8 : 7;
        this.addMemory(target, 'conversation', memImp, res.memorySummary, visitorName);
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
      });
  }

  private publishNewspaper(reportDay: number): DailyNewspaper {
    const issue = generateDailyNewspaper({
      reportDay,
      publishedDay: this.day,
      publishedTimeStr: this.formatTime(this.minuteOfDay),
      season: computeSeasonState(reportDay, this.seasonOffset),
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
    this.upsertNewspaperBulletin(issue);
    return issue;
  }

  private emitEffect(agent: AgentState, text: string, color: string): void {
    this.effects.push({
      id: `fx_${this.tickCount}_${agent.id}_${Math.random().toString(36).slice(2, 5)}`,
      agentId: agent.id,
      x: agent.x,
      y: agent.y,
      text,
      color,
      createdTick: this.tickCount,
    });
    if (this.effects.length > 24) this.effects.splice(0, this.effects.length - 24);
  }

  /** Advance a resident's goal progress (0..100), trigger milestones, and celebrate on 100%. */
  public advanceAgentGoal(agent: AgentState, delta: number, reason: string): void {
    if (!agent.goal || delta <= 0) return;
    const prev = agent.goal.progress ?? 0;
    const next = Math.min(100, Math.round(prev + delta));
    agent.goal.progress = next;

    const milestones = agent.goal.milestones ?? ['筹备构思', '中期打磨', '落地分享'];
    const prevStage = prev >= 67 ? 2 : prev >= 34 ? 1 : 0;
    const nextStage = next >= 67 ? 2 : next >= 34 ? 1 : 0;

    if (next >= 100) {
      const doneTitle = agent.goal.title;
      const doneCount = (agent.goal.completedCount ?? 0) + 1;
      const nextGoal = pickNextGoalForAgent(agent.id, doneTitle, doneCount);
      agent.goal = nextGoal;

      this.emitEffect(agent, '🎉 目标达成!', '#fbbf24');
      agent.bubbleText = `🎉 我的梦想「${doneTitle}」终于达成了！`;
      agent.bubbleExpiresAtTick = this.tickCount + 12;

      for (const ag of this.agents) {
        ag.mood.happiness = clampMoodValue(ag.mood.happiness + 8);
        this.addMemory(
          ag,
          'schedule',
          8,
          ag.id === agent.id
            ? `太开心了！终于实现了个人目标「${doneTitle}」，接下来想挑战新目标「${nextGoal.title}」！`
            : `全镇一起庆祝${agent.name}实现了梦想「${doneTitle}」，大家都替 TA 感到高兴！`
        );
      }

      this.handleInjectMessage(
        {
          type: 'inject_message',
          title: `🎉 ${agent.name}达成目标`,
          content: `${agent.name}圆满实现了「${doneTitle}」，全镇街坊一起送上祝福！`,
          kind: 'event',
          mode: 'broadcast',
          importance: 6,
        },
        'system'
      );
      return;
    }

    if (nextStage > prevStage && milestones[nextStage]) {
      const stageLabel = milestones[nextStage];
      this.emitEffect(agent, `🎯 ${stageLabel}`, '#38bdf8');
      this.addMemory(
        agent,
        'schedule',
        6,
        `目标「${agent.goal.title}」进入新阶段「${stageLabel}」（${next}%）：${reason}。`
      );
    }
  }

  /** Sync relationship stage transitions (close_friend >= 84, cold_war <= 32). */
  private syncRelationshipStage(edge: RelationshipEdge, from: AgentState, to: AgentState): void {
    const prevStage = edge.stage ?? 'normal';
    if (edge.affinity <= 32 && prevStage !== 'cold_war') {
      edge.stage = 'cold_war';
      edge.relationLabel = '冷战中';
      this.emitEffect(from, '💢 冷战', '#f87171');
      this.addMemory(from, 'conversation', 8, `和${to.name}闹僵了，暂时进入冷战状态，见面都有点尴尬。`, to.name);
    } else if (edge.affinity >= 84 && prevStage !== 'close_friend') {
      edge.stage = 'close_friend';
      edge.relationLabel = '灵魂挚友';
      this.emitEffect(from, '💖 灵魂挚友', '#f472b6');
      this.addMemory(from, 'conversation', 8, `和${to.name}越来越投缘，已经是无话不谈的灵魂挚友了！`, to.name);
    } else if (edge.affinity > 38 && prevStage === 'cold_war') {
      edge.stage = 'normal';
      edge.relationLabel = '破冰和解';
    }
  }

  /**
   * When a friendly mediator meets someone currently in a cold war with a third resident
   * whom the mediator also likes, trigger a warm reconciliation event.
   */
  private tryMediateColdWar(mediator: AgentState, personA: AgentState): boolean {
    const medToA = this.getOrInitRelationship(mediator, personA);
    if (medToA.affinity < 60) return false;

    const coldEdge = this.relationships.find(
      (r) =>
        r.fromId === personA.id &&
        r.stage === 'cold_war' &&
        r.toId !== mediator.id
    );
    if (!coldEdge) return false;
    const personB = this.agents.find((a) => a.id === coldEdge.toId);
    if (!personB) return false;
    const medToB = this.getOrInitRelationship(mediator, personB);
    if (medToB.affinity < 58) return false;
    if (Math.random() > 0.35) return false;

    const nowStr = this.formatTime(this.minuteOfDay);
    const ab = this.getOrInitRelationship(personA, personB);
    const ba = this.getOrInitRelationship(personB, personA);
    ab.affinity = Math.min(100, ab.affinity + 15);
    ba.affinity = Math.min(100, ba.affinity + 15);
    ab.stage = 'normal';
    ba.stage = 'normal';
    ab.relationLabel = '破冰和解';
    ba.relationLabel = '破冰和解';
    ab.lastDelta = 15;
    ba.lastDelta = 15;
    ab.impression = `经${mediator.name}从中说和，已经解开心结`;
    ba.impression = `经${mediator.name}从中说和，决定和好如初`;
    ab.updatedTimeStr = nowStr;
    ba.updatedTimeStr = nowStr;
    this.storage.saveRelationships([ab, ba]);

    mediator.socialCooldownUntilTick = this.tickCount + 30;
    personA.socialCooldownUntilTick = this.tickCount + 30;
    mediator.bubbleText = `🕊️ 劝好了${personA.name}和${personB.name}！`;
    mediator.bubbleExpiresAtTick = this.tickCount + 9;
    personA.bubbleText = `谢谢${mediator.name}帮忙说和，我去和${personB.name}和好吧。`;
    personA.bubbleExpiresAtTick = this.tickCount + 9;

    this.emitEffect(mediator, '🕊️ 调解成功', '#10b981');
    this.emitEffect(personA, '🕊️ 破冰和解', '#10b981');
    this.addMemory(mediator, 'conversation', 8, `帮忙调解了${personA.name}和${personB.name}之间的冷战，两人终于破冰和解！`, personA.name);
    this.addMemory(personA, 'conversation', 8, `听完${mediator.name}的劝解，决定和${personB.name}破冰和解。`, personB.name);
    this.addMemory(personB, 'conversation', 8, `在${mediator.name}的牵线下，和${personA.name}解开了心结、破冰和解。`, personA.name);
    this.saveCheckpoint();
    return true;
  }

  /* ---------------------------------------------------------------------- */
  /* Craftsman resident & resident-driven dynamic town construction         */
  /* ---------------------------------------------------------------------- */

  public ensureCraftsmanResident(): AgentState {
    const existing = this.agents.find((a) => a.id === CRAFTSMAN_ID || a.isCraftsman);
    if (existing) return existing;

    const nowStr = this.formatTime(this.minuteOfDay);
    const craftsman = createCraftsmanAgent(this.map.places, this.day, nowStr);
    const others = [...this.agents];
    this.agents.push(craftsman);

    const newEdges: RelationshipEdge[] = [];
    for (const other of others) {
      const e1: RelationshipEdge = {
        fromId: craftsman.id,
        toId: other.id,
        fromName: craftsman.name,
        toName: other.name,
        affinity: 58,
        relationLabel: '热心街坊',
        impression: `小镇里的${other.role}，想听听 TA 对新空间的想法`,
        interactionCount: 0,
        lastDelta: 0,
        updatedTimeStr: nowStr,
      };
      const e2: RelationshipEdge = {
        fromId: other.id,
        toId: craftsman.id,
        fromName: other.name,
        toName: craftsman.name,
        affinity: 58,
        relationLabel: '小镇木工',
        impression: '新来的建筑木工，手艺扎实又爱听大家聊心愿',
        interactionCount: 0,
        lastDelta: 0,
        updatedTimeStr: nowStr,
      };
      this.relationships.push(e1, e2);
      newEdges.push(e1, e2);
    }

    this.assignRoutineGoal(craftsman, true);
    this.saveCheckpoint();
    if (newEdges.length > 0) this.storage.saveRelationships(newEdges);
    this.ensureTodayPlans();
    this.onUpdate(this.getSnapshot());
    return craftsman;
  }

  /** Prepends one 8-row block north; all world entities move down with the map. */
  private expandTownNorth(): void {
    const rows = VERTICAL_BLOCK_ROWS;
    expandMapNorth(this.map, rows);
    for (const agent of this.agents) {
      agent.y += rows;
      agent.targetY += rows;
      for (const p of agent.path) p.y += rows;
    }
    this.visitor.y += rows;
    this.visitor.targetY += rows;
    for (const p of this.visitor.path) p.y += rows;
    for (const project of this.projects) {
      if (project.plotBounds) project.plotBounds.y += rows;
      if (project.door) project.door.y += rows;
    }
    for (const effect of this.effects) effect.y += rows;
  }

  /**
   * Chooses the next buildable plot. The very next building after this feature lands expands
   * the town NORTH (so vertical growth is immediately visible); free vertical plots are used
   * first, then any legacy east plots, then new north/south blocks alternate.
   */
  private allocateNextBuildingPlot() {
    const occupied = () =>
      this.projects
        .filter((p) => (p.status === 'building' || p.status === 'completed') && p.plotBounds)
        .map((p) => p.plotBounds!);
    const freeCandidates = () => {
      const used = occupied();
      return listBuildingPlotCandidates(this.map).filter(
        (c) => !used.some((o) => o.x === c.bounds.x && o.y === c.bounds.y)
      );
    };

    let candidates = freeCandidates();
    const hasVertical = this.map.northShift > 0 || this.map.southRows > 0;
    let chosen =
      candidates.find((c) => c.kind === 'north') ??
      candidates.find((c) => c.kind === 'south') ??
      null;

    // Introduce vertical growth right away, even while legacy east plots are still empty.
    if (!chosen && !hasVertical) {
      this.expandTownNorth();
      candidates = freeCandidates();
      chosen = candidates.find((c) => c.kind === 'north') ?? null;
    }
    // Before paying for another block, use any plot that already exists (e.g. free east ones).
    if (!chosen) chosen = candidates.find((c) => c.kind === 'east') ?? null;
    if (!chosen) {
      const northBlocks = Math.floor(this.map.northShift / VERTICAL_BLOCK_ROWS);
      const southBlocks = Math.floor(this.map.southRows / VERTICAL_BLOCK_ROWS);
      if (northBlocks <= southBlocks) {
        this.expandTownNorth();
      } else {
        expandMapSouth(this.map, VERTICAL_BLOCK_ROWS);
      }
      candidates = freeCandidates();
      chosen =
        candidates.find((c) => c.kind === 'north') ??
        candidates.find((c) => c.kind === 'south') ??
        null;
    }
    if (!chosen) {
      // Defensive fallback: never fail a construction because of an unexpected map layout.
      expandMapEast(this.map);
      candidates = freeCandidates();
      chosen = candidates.find((c) => c.kind === 'east') ?? null;
    }
    if (!chosen) throw new Error('没有可用的建筑地块');
    markConstructionSiteOnMap(this.map, chosen.bounds);
    return chosen;
  }

  private replayDynamicBuildingsOnMap(): void {
    // Sort oldest to newest so east expansions occur deterministically
    const ordered = [...this.projects].reverse();
    for (const proj of ordered) {
      if (proj.status === 'building' && proj.plotBounds) {
        markConstructionSiteOnMap(this.map, proj.plotBounds);
      } else if (proj.status === 'completed' && proj.plotBounds && proj.door) {
        applyCompletedBuildingToMap(this.map, proj);
      }
    }
  }

  public async startBlueprintProposal(playerHint?: string): Promise<ConstructionProject | null> {
    if (this.proposingBlueprint) return null;
    const craftsman = this.agents.find((a) => a.id === CRAFTSMAN_ID || a.isCraftsman);
    if (!craftsman) return null;
    if (this.projects.some((p) => p.status === 'voting' || p.status === 'building')) return null;

    const completedCount = this.projects.filter((p) => p.status === 'completed').length;
    if (completedCount >= MAX_CUSTOM_BUILDINGS) return null;

    this.proposingBlueprint = true;
    const epoch = this.worldEpoch;
    const visitorChatHints = (this.visitor.chats[craftsman.id] ?? [])
      .filter((m) => m.sender === 'visitor')
      .map((m) => m.text);
    const boardWishHints = this.bulletinPosts
      .filter((p) => p.kind === 'wish' || p.kind === 'appeal')
      .slice(0, 4)
      .map((p) => `[广场报刊栏·${p.authorName}] ${p.title}：${p.content.slice(0, 48)}`);
    const visitorHints = [...boardWishHints, ...visitorChatHints];

    craftsman.bubbleText = '📐 正在整理大家的心愿，画新蓝图…';
    craftsman.bubbleExpiresAtTick = this.tickCount + 16;
    this.onUpdate(this.getSnapshot());

    try {
      const curSeason = computeSeasonState(this.day, this.seasonOffset);
      const res = await this.llmQueue.enqueueBlueprintProposal({
        craftsman,
        agents: this.agents,
        existingPlaces: this.map.places,
        activeMessages: this.messages.filter((m) => m.status === 'active'),
        visitorHints,
        playerHint,
        seasonWeatherHint: `${curSeason.icon}${curSeason.label}季 · ${this.weather.icon}${this.weather.label}`,
      });
      if (epoch !== this.worldEpoch) return null;

      const timeStr = this.formatTime(this.minuteOfDay);
      const bp = res.blueprint;
      const project: ConstructionProject = {
        id: `proj_${this.day}_${this.tickCount}_${Math.random().toString(36).slice(2, 5)}`,
        blueprint: bp,
        status: 'voting',
        createdDay: this.day,
        createdMinute: this.minuteOfDay,
        createdTimeStr: timeStr,
        postedAtPlaza: false,
        votes: [
          evaluateResidentVote(
            craftsman,
            {
              id: 'tmp',
              blueprint: bp,
              status: 'voting',
              createdDay: this.day,
              createdMinute: this.minuteOfDay,
              createdTimeStr: timeStr,
              votes: [],
              progress: 0,
            },
            completedCount,
            timeStr,
            Math.random,
            'proposer'
          ),
        ],
        progress: 0,
      };

      this.projects.unshift(project);
      if (this.projects.length > 24) this.projects.length = 24;

      // Seed the proposal message ONLY on 陆匠 (no telepathic broadcast!).
      // It spreads authentically when 陆匠 pins it on the Plaza Bulletin Board,
      // walks over to pitch residents face-to-face, or residents gossip about it.
      const proposalMsg = this.handleInjectMessage(
        {
          type: 'inject_message',
          title: `📐 建造提案：${bp.name}`,
          content: `陆匠受${bp.proposerName}启发提议新建「${bp.icon}${bp.name}」：${bp.description} 详情见广场报刊栏海报！`,
          kind: 'notice',
          mode: 'whisper',
          targetAgentId: craftsman.id,
          importance: 7,
        },
        'system'
      );
      if (proposalMsg) {
        project.proposalMessageId = proposalMsg.id;
      }

      this.emitEffect(craftsman, `📐 新蓝图提案`, '#38bdf8');
      if (craftsman.currentPlaceId === 'park') {
        this.pinProposalAtPlaza(project, craftsman);
      } else {
        craftsman.bubbleText = `📐 画好「${bp.icon}${bp.name}」蓝图了！这就去广场报刊栏张贴并找大家聊聊！`;
        craftsman.bubbleExpiresAtTick = this.tickCount + 12;
      }
      this.saveCheckpoint();
      this.onUpdate(this.getSnapshot());
      return project;
    } finally {
      this.proposingBlueprint = false;
    }
  }

  private findNearestUnvotedResident(
    craftsman: AgentState,
    project: ConstructionProject
  ): AgentState | null {
    const candidates = this.agents.filter(
      (a) =>
        a.id !== craftsman.id &&
        a.status !== 'resting' &&
        !project.votes.some((v) => v.voterId === a.id)
    );
    if (candidates.length === 0) return null;
    candidates.sort(
      (a, b) =>
        Math.abs(a.x - craftsman.x) +
        Math.abs(a.y - craftsman.y) -
        (Math.abs(b.x - craftsman.x) + Math.abs(b.y - craftsman.y))
    );
    return candidates[0];
  }

  private pinProposalAtPlaza(project: ConstructionProject, craftsman: AgentState): void {
    if (project.postedAtPlaza) return;
    const bp = project.blueprint;
    const timeStr = this.formatTime(this.minuteOfDay);
    project.postedAtPlaza = true;

    // Pin the proposal poster onto the Plaza Bulletin Board
    const postId = `bul_proj_${project.id}`;
    const existing = this.bulletinPosts.find((p) => p.id === postId);
    if (!existing) {
      this.bulletinPosts.unshift({
        id: postId,
        kind: 'proposal',
        title: `建造提案：${bp.icon} ${bp.name}`,
        content: `${bp.description}\n灵感源自：${bp.proposerName}${
          bp.specialtyItem
            ? ` · 拟上架特产：${bp.specialtyItem.emoji}${bp.specialtyItem.name}（🪙${bp.specialtyItem.price}）`
            : ''
        }`,
        authorId: craftsman.id,
        authorName: craftsman.name,
        authorRole: craftsman.role,
        day: this.day,
        timeStr,
        projectId: project.id,
        readByIds: [craftsman.id],
        supporters: [{ id: craftsman.id, name: craftsman.name }],
        paperColor: 'sky',
      });
      if (this.bulletinPosts.length > 36) this.bulletinPosts.length = 36;
    }

    // Upgrade linked TownMessage to a real Plaza poster so passersby learn it organically
    const msg = project.proposalMessageId
      ? this.messages.find((m) => m.id === project.proposalMessageId)
      : undefined;
    if (msg) {
      msg.source = 'post';
      msg.targetPlaceId = 'park';
      msg.targetPlaceName = '中心银杏广场';
      this.deliverPostMessage(msg, timeStr);
      this.storage.saveMessage(msg);
    }

    craftsman.bubbleText = `📌 已把「${bp.name}」提案海报贴在广场报刊栏，这就去找大家聊聊！`;
    craftsman.bubbleExpiresAtTick = this.tickCount + 10;
    this.emitEffect(craftsman, '📌 贴上提案海报', '#38bdf8');
    this.addMemory(
      craftsman,
      'schedule',
      6,
      `把「${bp.icon}${bp.name}」的建造提案海报张贴到了中心银杏广场的报刊栏，方便路过的居民查阅表态。`
    );
  }

  private castResidentProposalVote(
    agent: AgentState,
    project: ConstructionProject,
    via: ConstructionVoteVia,
    fromName?: string
  ): void {
    if (project.votes.some((v) => v.voterId === agent.id)) return;
    const completedCount = this.projects.filter((p) => p.status === 'completed').length;
    const timeStr = this.formatTime(this.minuteOfDay);
    const vote = evaluateResidentVote(agent, project, completedCount, timeStr, Math.random, via);
    project.votes.push(vote);

    const bp = project.blueprint;
    const proposalPost = this.bulletinPosts.find((p) => p.projectId === project.id);
    if (proposalPost) {
      if (!proposalPost.readByIds.includes(agent.id)) proposalPost.readByIds.push(agent.id);
      if (vote.choice === 'approve' && !proposalPost.supporters.some((s) => s.id === agent.id)) {
        proposalPost.supporters.push({ id: agent.id, name: agent.name });
      }
    }

    if (agent.status !== 'conversing') {
      if (via === 'plaza_board') {
        agent.bubbleText =
          vote.choice === 'approve'
            ? `📰 看完广场报刊栏，赞成建「${bp.name}」！`
            : `📰 看了报刊栏，「${bp.name}」先缓一缓吧`;
      } else if (via === 'craftsman_chat') {
        agent.bubbleText =
          vote.choice === 'approve'
            ? `👍 听陆匠聊完，支持建「${bp.name}」！`
            : `🤔 谢陆匠来聊，但我觉得「${bp.name}」先缓一缓`;
      } else {
        agent.bubbleText =
          vote.choice === 'approve'
            ? `💬 听大伙儿说起，赞成建「${bp.name}」！`
            : `💬 听说要建「${bp.name}」，我先观望`;
      }
      agent.bubbleExpiresAtTick = this.tickCount + 8;
    }

    this.emitEffect(
      agent,
      vote.choice === 'approve' ? '👍 表态赞成' : '🤔 表态暂缓',
      vote.choice === 'approve' ? '#4ade80' : '#fb923c'
    );

    const viaDesc =
      via === 'plaza_board'
        ? '在中心银杏广场报刊栏看到了陆匠张贴的提案海报'
        : via === 'craftsman_chat'
        ? '和亲自找上门沟通的陆匠当面聊了新蓝图方案'
        : `听${fromName || '街坊'}聊起陆匠的新建造提案`;

    this.addMemory(
      agent,
      via === 'craftsman_chat' || via === 'gossip' ? 'conversation' : 'schedule',
      6,
      `${viaDesc}，对新建「${bp.name}」投了${vote.choice === 'approve' ? '赞成' : '暂缓'}票：${vote.reason}`,
      via === 'craftsman_chat' ? '陆匠' : fromName
    );
  }

  private handlePlayerConstructionVote(
    projectId: string,
    choice: 'approve' | 'reject',
    reason?: string
  ): void {
    const project = this.projects.find((p) => p.id === projectId && p.status === 'voting');
    if (!project) return;
    const nowStr = this.formatTime(this.minuteOfDay);
    const voterName = this.visitor.active ? this.visitor.name : '小镇观察者';
    const cleanReason =
      String(reason ?? '').trim().slice(0, 60) ||
      (choice === 'approve'
        ? `赞成新建「${project.blueprint.name}」，很期待！`
        : `暂时先缓一缓，保持现在的小镇节奏也不错。`);

    const existingIdx = project.votes.findIndex((v) => v.voterId === 'player');
    const vote = {
      voterId: 'player',
      voterName,
      choice,
      reason: cleanReason,
      timeStr: nowStr,
      via: 'player' as const,
    };
    if (existingIdx >= 0) project.votes[existingIdx] = vote;
    else project.votes.push(vote);

    const proposalPost = this.bulletinPosts.find((p) => p.projectId === project.id);
    if (proposalPost) {
      if (choice === 'approve' && !proposalPost.supporters.some((s) => s.id === 'player')) {
        proposalPost.supporters.push({ id: 'player', name: voterName });
      } else if (choice === 'reject') {
        proposalPost.supporters = proposalPost.supporters.filter((s) => s.id !== 'player');
      }
    }

    // If every resident has already voted, resolve immediately
    const allResidentsVoted = this.agents.every((a) =>
      project.votes.some((v) => v.voterId === a.id)
    );
    if (allResidentsVoted) {
      this.resolveVotingProject(project);
    }
    this.saveCheckpoint();
    this.onUpdate(this.getSnapshot());
  }

  private stepConstructionSystem(): void {
    const craftsman = this.agents.find((a) => a.id === CRAFTSMAN_ID || a.isCraftsman);
    if (!craftsman) return;

    // 1. Active voting project: NO telepathic voting!
    // Residents learn & vote ONLY via:
    //   (a) reading the poster 陆匠 pinned on the Plaza Bulletin Board when walking through park
    //   (b) 陆匠 physically walking up to them to communicate face-to-face
    //   (c) hearing about the proposal through neighbor-to-neighbor gossip
    const voting = this.projects.find((p) => p.status === 'voting');
    if (voting) {
      const timeStr = this.formatTime(this.minuteOfDay);

      // (a-0) 陆匠 arrives at the plaza and pins the proposal poster on the bulletin board
      if (!voting.postedAtPlaza && craftsman.currentPlaceId === 'park') {
        this.pinProposalAtPlaza(voting, craftsman);
        this.saveCheckpoint();
      }

      const proposalMsg = voting.proposalMessageId
        ? this.messages.find((m) => m.id === voting.proposalMessageId)
        : undefined;

      // (a) Passersby at the plaza read the pinned proposal poster and cast their vote
      if (voting.postedAtPlaza) {
        for (const agent of this.agents) {
          if (agent.id === craftsman.id || agent.status === 'resting') continue;
          if (agent.currentPlaceId !== 'park') continue;
          if (voting.votes.some((v) => v.voterId === agent.id)) continue;

          if (proposalMsg) {
            recordMessageKnowledge(proposalMsg, agent, this.day, timeStr, 'poster');
            this.storage.saveMessage(proposalMsg);
          }
          this.castResidentProposalVote(agent, voting, 'plaza_board');
          break; // 1 resident reacts per tick so bubbles stay readable
        }
      }

      // (b) 陆匠 physically meets an unvoted resident and communicates face-to-face
      if (
        craftsman.status !== 'resting' &&
        craftsman.status !== 'conversing' &&
        this.tickCount - this.lastOutreachPitchTick >= 5
      ) {
        const nearbyUnvoted = this.agents.find((a) => {
          if (a.id === craftsman.id || a.status === 'resting') return false;
          if (voting.votes.some((v) => v.voterId === a.id)) return false;
          const sameIndoor =
            craftsman.currentPlaceId &&
            craftsman.currentPlaceId !== 'park' &&
            a.currentPlaceId === craftsman.currentPlaceId;
          if (sameIndoor) return true;
          return Math.hypot(a.x - craftsman.x, a.y - craftsman.y) <= 3.0;
        });

        if (nearbyUnvoted) {
          this.lastOutreachPitchTick = this.tickCount;
          if (proposalMsg) {
            recordGossip(
              proposalMsg,
              { id: craftsman.id, name: craftsman.name },
              { id: nearbyUnvoted.id, name: nearbyUnvoted.name },
              this.day,
              timeStr
            );
            this.storage.saveMessage(proposalMsg);
          }
          craftsman.bubbleText = `🗣️ ${nearbyUnvoted.name}，你看建一间「${voting.blueprint.name}」怎么样？`;
          craftsman.bubbleExpiresAtTick = this.tickCount + 8;
          this.emitEffect(craftsman, `🗣️ 当面沟通`, '#38bdf8');
          this.castResidentProposalVote(nearbyUnvoted, voting, 'craftsman_chat', craftsman.name);
          this.addMemory(
            craftsman,
            'conversation',
            5,
            `专门找到${nearbyUnvoted.name}面对面聊了「${voting.blueprint.name}」的蓝图构想，听取了对方意见。`,
            nearbyUnvoted.name
          );
          const relAB = this.getOrInitRelationship(craftsman, nearbyUnvoted);
          const relBA = this.getOrInitRelationship(nearbyUnvoted, craftsman);
          relAB.affinity = Math.min(100, relAB.affinity + 2);
          relBA.affinity = Math.min(100, relBA.affinity + 2);
          relAB.updatedTimeStr = timeStr;
          relBA.updatedTimeStr = timeStr;
          this.storage.saveRelationships([relAB, relBA]);
        }
      }

      // (c) Residents who learned about the proposal via neighbor gossip cast their vote
      if (proposalMsg && this.tickCount % 8 === 0) {
        const gossipVoter = this.agents.find((a) => {
          if (a.id === craftsman.id || a.status === 'resting') return false;
          if (voting.votes.some((v) => v.voterId === a.id)) return false;
          return proposalMsg.knownBy.some((k) => k.agentId === a.id && k.via === 'gossip');
        });
        if (gossipVoter) {
          const kb = proposalMsg.knownBy.find((k) => k.agentId === gossipVoter.id);
          this.castResidentProposalVote(gossipVoter, voting, 'gossip', kb?.fromAgentName);
        }
      }

      const elapsedMin =
        (this.day - voting.createdDay) * 1440 + (this.minuteOfDay - voting.createdMinute);
      const allResidentsVoted = this.agents.every((a) =>
        voting.votes.some((v) => v.voterId === a.id)
      );
      if ((allResidentsVoted && elapsedMin >= 30) || elapsedMin >= 480) {
        this.resolveVotingProject(voting);
        this.saveCheckpoint();
      }
      return;
    }

    // 2. Active construction project: Craftsman hammers away on site during daytime
    const building = this.projects.find((p) => p.status === 'building');
    if (building && building.plotBounds && building.door) {
      if (this.tickCount % 15 === 0 && craftsman.status !== 'resting') {
        const nearSite =
          Math.abs(craftsman.x - building.door.x) + Math.abs(craftsman.y - building.door.y) <= 4;
        if (nearSite) {
          const helpers = this.agents.filter(
            (a) =>
              a.id !== craftsman.id &&
              a.status !== 'resting' &&
              Math.abs(a.x - building.door!.x) + Math.abs(a.y - building.door!.y) <= 5
          );
          const gain = 8 + Math.min(8, helpers.length * 4);
          this.boostConstructionProgress(
            building,
            gain,
            helpers.length > 0 ? `和${helpers[0].name}一起施工` : '在工地敲打木料'
          );
        }
      }
      return;
    }

    // 3. Idle: autonomously draft a new free-form blueprint after natural cooldown
    if (
      !this.proposingBlueprint &&
      this.tickCount > 0 &&
      this.tickCount % 60 === 0 &&
      this.minuteOfDay >= 9 * 60 &&
      this.minuteOfDay < 19 * 60
    ) {
      const completedCount = this.projects.filter((p) => p.status === 'completed').length;
      if (completedCount >= MAX_CUSTOM_BUILDINGS) return;

      const latest = this.projects[0];
      const daysSinceLast = latest ? this.day - (latest.completedDay ?? latest.createdDay) : 99;
      if (!latest || daysSinceLast >= 2) {
        void this.startBlueprintProposal();
      }
    }
  }

  private resolveVotingProject(project: ConstructionProject): void {
    if (project.status !== 'voting') return;

    // Player vote carries 2 civic weight, each resident carries 1
    let approveWeight = 0;
    let rejectWeight = 0;
    for (const v of project.votes) {
      const w = v.voterId === 'player' ? 2 : 1;
      if (v.choice === 'approve') approveWeight += w;
      else rejectWeight += w;
    }

    const craftsman = this.agents.find((a) => a.id === CRAFTSMAN_ID || a.isCraftsman);
    if (approveWeight >= rejectWeight && approveWeight > 0) {
      const plot = this.allocateNextBuildingPlot();
      const shortLabel = plot.kind === 'north' ? '北侧' : plot.kind === 'south' ? '南侧' : '东街';
      const plotLabel = plot.kind === 'east' ? '东街新地块' : `${shortLabel}新地块`;
      project.status = 'building';
      project.plotBounds = plot.bounds;
      project.door = plot.door;
      project.progress = 8;

      if (craftsman) {
        craftsman.bubbleText = `🔨 提案通过！${shortLabel}动工建「${project.blueprint.name}」！`;
        craftsman.bubbleExpiresAtTick = this.tickCount + 12;
        this.emitEffect(craftsman, '🔨 正式动工!', '#f59e0b');
        this.advanceAgentGoal(craftsman, 20, `「${project.blueprint.name}」获全镇通过并动工`);
      }
      this.handleInjectMessage(
        {
          type: 'inject_message',
          title: `🔨 动工：${project.blueprint.name}`,
          content: `投票通过（赞成 ${approveWeight} : 暂缓 ${rejectWeight}）！陆匠已在${plotLabel}搭起脚手架，开建「${project.blueprint.icon}${project.blueprint.name}」！`,
          kind: 'event',
          mode: 'broadcast',
          importance: 6,
        },
        'system'
      );
    } else {
      project.status = 'rejected';
      if (craftsman) {
        craftsman.bubbleText = `📝 好吧，「${project.blueprint.name}」先收进草图本，过阵子再听大家意见。`;
        craftsman.bubbleExpiresAtTick = this.tickCount + 10;
      }
    }
  }

  private boostConstructionProgress(
    project: ConstructionProject,
    delta: number,
    note: string
  ): void {
    if (project.status !== 'building') return;
    project.progress = Math.min(100, Math.round(project.progress + delta));
    const craftsman = this.agents.find((a) => a.id === CRAFTSMAN_ID || a.isCraftsman);
    if (craftsman) {
      this.emitEffect(craftsman, `🔨 +${delta}%`, '#f59e0b');
      craftsman.coins = normalizeCoins(craftsman.coins + 3);
      if (project.progress < 100) {
        craftsman.bubbleText = `🔨 ${note}（${project.blueprint.name} ${project.progress}%）`;
        craftsman.bubbleExpiresAtTick = this.tickCount + 6;
      }
    }
    if (project.progress >= 100) {
      this.completeConstructionProject(project);
    }
  }

  private completeConstructionProject(project: ConstructionProject): void {
    project.status = 'completed';
    project.progress = 100;
    project.completedDay = this.day;
    project.completedTimeStr = this.formatTime(this.minuteOfDay);

    const newPlace = applyCompletedBuildingToMap(this.map, project);
    const bp = project.blueprint;

    if (newPlace && isIndoorPlace(newPlace) && !this.objects.some((o) => o.placeId === newPlace.id)) {
      const omitBed =
        bp.category === 'home' &&
        this.objects.some((o) => o.ownerId === CRAFTSMAN_ID && o.kind === 'bed');
      this.objects.push(...createStarterObjectsForCustomPlace(newPlace, { omitBed }));
    }

    if (bp.specialtyItem && newPlace) {
      const exists = this.customItems.some((i) => i.itemId === bp.specialtyItem!.itemId);
      if (!exists) {
        this.customItems.push({
          itemId: bp.specialtyItem.itemId,
          name: bp.specialtyItem.name,
          emoji: bp.specialtyItem.emoji,
          price: bp.specialtyItem.price,
          placeId: newPlace.id,
        });
      }
    }

    const craftsman = this.agents.find((a) => a.id === CRAFTSMAN_ID || a.isCraftsman);
    const isCraftsmanHome =
      Boolean(newPlace && craftsman) &&
      bp.category === 'home' &&
      (bp.proposerName === craftsman!.name ||
        bp.name.includes('陆匠') ||
        bp.name.includes('匠心') ||
        bp.name.includes('刨花') ||
        bp.description.includes('陆匠') ||
        bp.description.includes('为自己'));

    if (craftsman) {
      if (isCraftsmanHome && newPlace) {
        const prevHomeId = craftsman.homeId;
        craftsman.homeId = newPlace.id;
        for (const slot of craftsman.schedule) {
          if (slot.placeId === prevHomeId) {
            slot.placeId = newPlace.id;
            slot.activity =
              slot.startHour >= 21
                ? `回${newPlace.name}整理工具箱准备休息`
                : `在${newPlace.name}安心休憩`;
          }
        }
        if (craftsman.dailyPlan) {
          for (const item of craftsman.dailyPlan.items) {
            if (item.placeId === prevHomeId) {
              item.placeId = newPlace.id;
              item.activity = item.activity.replace(/松果屋|松果极客屋/g, newPlace.name);
            }
          }
        }
        if (craftsman.targetPlaceId === prevHomeId) {
          this.routeAgentToPlace(craftsman, newPlace);
        }
        this.addMemory(
          craftsman,
          'schedule',
          9,
          `搬进了亲手打造的「${bp.icon}${bp.name}」，从此在小镇有了真正属于自己的房间！`
        );
      }
      this.emitEffect(craftsman, '🎊 竣工开业!', '#fbbf24');
      craftsman.bubbleText = isCraftsmanHome
        ? `🎊 「${bp.icon}${bp.name}」落成啦，今晚终于能睡在自己的小屋里！`
        : `🎊 「${bp.icon}${bp.name}」正式竣工开业啦！`;
      craftsman.bubbleExpiresAtTick = this.tickCount + 14;
      this.advanceAgentGoal(craftsman, 55, `亲手建成了新地标「${bp.name}」`);
    }

    for (const ag of this.agents) {
      ag.mood.happiness = clampMoodValue(ag.mood.happiness + 7);
      this.addMemory(
        ag,
        'schedule',
        8,
        `小镇新地标「${bp.icon}${bp.name}」正式落成开业了！${bp.description}`
      );
    }

    this.handleInjectMessage(
      {
        type: 'inject_message',
        title: `🎊 新地标：${bp.name}`,
        content: `陆匠亲手建造的「${bp.icon}${bp.name}」正式竣工开业！${bp.description} 大家随时可以去逛逛！`,
        kind: 'event',
        mode: 'broadcast',
        importance: 6,
      },
      'system'
    );
    this.saveCheckpoint();
    this.onUpdate(this.getSnapshot());
  }

  private formatTime(minuteOfDay: number): string {
    const h = Math.floor(minuteOfDay / 60) % 24;
    const m = minuteOfDay % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  /* ---------------------------------------------------------------------- */
  /* Plaza Bulletin & Newsstand Board (广场报刊栏)                           */
  /* ---------------------------------------------------------------------- */

  private upsertNewspaperBulletin(issue: DailyNewspaper): void {
    const id = `bul_news_day_${issue.day}`;
    const body = [
      issue.subhead,
      ...issue.highlights.map((h) => `${h.icon} ${h.title}：${h.detail}`),
    ].join('\n');
    const post: BulletinPost = {
      id,
      kind: 'newspaper',
      title: `《小镇日报》第${issue.day}天刊 · ${issue.headline}`,
      content: body,
      authorId: 'system',
      authorName: '小镇日报编辑部',
      authorRole: `${issue.weatherIcon} ${issue.weatherLabel}`,
      day: issue.day,
      timeStr: issue.publishedTimeStr,
      newspaperDay: issue.day,
      readByIds: [],
      supporters: [],
      paperColor: 'cream',
    };
    const idx = this.bulletinPosts.findIndex((p) => p.id === id);
    if (idx >= 0) {
      post.readByIds = this.bulletinPosts[idx].readByIds;
      post.supporters = this.bulletinPosts[idx].supporters;
      this.bulletinPosts[idx] = post;
    } else {
      this.bulletinPosts.unshift(post);
      if (this.bulletinPosts.length > 36) this.bulletinPosts.length = 36;
    }
  }

  private syncNewspapersToBulletin(): void {
    // Sync up to 5 latest saved newspapers onto the Plaza Newsstand
    for (const issue of this.newspapers.slice(0, 5).reverse()) {
      this.upsertNewspaperBulletin(issue);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Interior Room Objects, Moving, Trash Can & Soft Collision (房间物件)     */
  /* ---------------------------------------------------------------------- */

  private handleMoveRoomObject(
    objectId: string,
    targetPlaceId: string,
    rawX: number,
    rawY: number,
    actor?: { id: string; name: string }
  ): RoomObject | null {
    const obj = this.objects.find((o) => o.id === objectId);
    if (!obj || !obj.movable) return null;
    const targetPlace = this.map.places.find((p) => p.id === targetPlaceId);
    if (!isIndoorPlace(targetPlace)) return null;

    const prevPlaceId = obj.placeId;
    const prevPlaceName = this.map.places.find((p) => p.id === prevPlaceId)?.name ?? prevPlaceId;
    const pos = clampObjectPosition(rawX, rawY, obj.w, obj.h);
    const movedById = actor?.id ?? 'visitor';
    const movedByName = actor?.name ?? (this.visitor.active ? this.visitor.name : '访客');

    obj.placeId = targetPlaceId;
    obj.x = pos.x;
    obj.y = pos.y;
    obj.lastMovedById = movedById;
    obj.lastMovedByName = movedByName;

    // Cross-room move feedback
    if (prevPlaceId !== targetPlaceId) {
      const mover = actor ? this.agents.find((a) => a.id === actor.id) : null;
      if (mover) {
        this.emitEffect(mover, `📦 搬走${obj.name}`, '#38bdf8');
        mover.bubbleText = `📦 把「${obj.name}」从${prevPlaceName}搬到${targetPlace!.name}啦！`;
        mover.bubbleExpiresAtTick = this.tickCount + 10;
        this.addMemory(mover, 'schedule', 7, `把「${obj.name}」从${prevPlaceName}搬到了${targetPlace!.name}。`);
      }
      for (const ag of this.agents) {
        if (ag.id === movedById) continue;
        if (obj.ownerId === ag.id || ag.currentPlaceId === prevPlaceId) {
          this.addMemory(
            ag,
            'schedule',
            5,
            `${movedByName}把「${obj.name}」从${prevPlaceName}搬去了${targetPlace!.name}。`
          );
        }
      }
    }

    // Immediate soft-collision annoyance check if placed on the doorway!
    this.checkDoorwayBlockReaction(targetPlaceId, obj);
    this.saveCheckpoint();
    this.onUpdate(this.getSnapshot());
    return obj;
  }

  private handleAddRoomObject(
    placeId: string,
    kind: RoomObjectKind,
    rawX: number,
    rawY: number,
    customName?: string,
    customColor?: string,
    actor?: { id: string; name: string }
  ): RoomObject | null {
    const place = this.map.places.find((p) => p.id === placeId);
    if (!isIndoorPlace(place)) return null;
    if (this.objects.length >= 160) return null;

    const entry = getObjectCatalogEntry(kind);
    const pos = clampObjectPosition(rawX, rawY, entry.w, entry.h);
    const movedById = actor?.id ?? 'visitor';
    const movedByName = actor?.name ?? (this.visitor.active ? this.visitor.name : '访客');

    const obj: RoomObject = {
      id: `obj_${placeId}_${kind}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      kind,
      name: (customName ?? '').trim().slice(0, 14) || entry.name,
      icon: entry.icon,
      placeId,
      x: pos.x,
      y: pos.y,
      w: entry.w,
      h: entry.h,
      color: customColor || entry.defaultColor,
      solid: entry.solid,
      movable: true,
      lastMovedById: movedById,
      lastMovedByName: movedByName,
      ...(kind === 'trash_can' ? { trashedItems: [] } : {}),
    };
    this.objects.push(obj);

    this.checkDoorwayBlockReaction(placeId, obj);
    this.saveCheckpoint();
    this.onUpdate(this.getSnapshot());
    return obj;
  }

  private findTrashCan(preferredId?: string, preferredPlaceId?: string): RoomObject | undefined {
    if (preferredId) {
      const exact = this.objects.find((o) => o.id === preferredId && o.kind === 'trash_can');
      if (exact) return exact;
    }
    if (preferredPlaceId) {
      const local = this.objects.find((o) => o.placeId === preferredPlaceId && o.kind === 'trash_can');
      if (local) return local;
    }
    return this.objects.find((o) => o.kind === 'trash_can');
  }

  private handleTrashRoomObject(
    objectId: string,
    trashCanId?: string,
    actor?: { id: string; name: string }
  ): boolean {
    const idx = this.objects.findIndex((o) => o.id === objectId);
    if (idx < 0) return false;
    const obj = this.objects[idx];
    if (!obj.movable || obj.kind === 'trash_can') return false;

    const byName = actor?.name ?? (this.visitor.active ? this.visitor.name : '访客');
    const trashCan = this.findTrashCan(trashCanId, obj.placeId);
    if (trashCan) {
      const list = (trashCan.trashedItems ??= []);
      list.unshift({
        name: obj.name,
        emoji: obj.icon,
        fromName: obj.ownerName,
        byName,
        timeStr: this.formatTime(this.minuteOfDay),
      });
      if (list.length > 12) list.length = 12;
    }

    this.objects.splice(idx, 1);

    if (obj.ownerId && obj.ownerId !== (actor?.id ?? 'visitor')) {
      const owner = this.agents.find((a) => a.id === obj.ownerId);
      if (owner) {
        owner.mood.happiness = clampMoodValue(owner.mood.happiness - 10);
        owner.mood.stress = clampMoodValue(owner.mood.stress + 12);
        owner.bubbleText = `😠 谁把我的「${obj.name}」丢垃圾桶了？！`;
        owner.bubbleExpiresAtTick = this.tickCount + 12;
        this.emitEffect(owner, '💢 东西被丢!', '#f87171');
        this.addMemory(owner, 'schedule', 8, `${byName}居然把我的「${obj.name}」丢进了垃圾桶，真生气！`);
      }
    }

    this.saveCheckpoint();
    this.onUpdate(this.getSnapshot());
    return true;
  }

  private handleTrashInventoryItem(
    ownerType: 'visitor' | 'agent',
    itemId: string,
    agentId?: string,
    trashCanId?: string
  ): boolean {
    const targetPlace = agentId
      ? this.agents.find((a) => a.id === agentId)?.currentPlaceId ?? undefined
      : this.visitor.currentPlaceId ?? undefined;
    const trashCan = this.findTrashCan(trashCanId, targetPlace);
    if (!trashCan) return false;

    const inv =
      ownerType === 'visitor'
        ? this.visitor.inventory
        : this.agents.find((a) => a.id === agentId)?.inventory;
    if (!inv) return false;
    const idx = inv.findIndex((i) => i.id === itemId);
    if (idx < 0) return false;

    const [item] = inv.splice(idx, 1);
    const byName =
      ownerType === 'visitor'
        ? this.visitor.name
        : this.agents.find((a) => a.id === agentId)?.name ?? '居民';
    const list = (trashCan.trashedItems ??= []);
    list.unshift({
      name: item.name,
      emoji: item.emoji,
      fromName: item.fromName,
      byName,
      timeStr: this.formatTime(this.minuteOfDay),
    });
    if (list.length > 12) list.length = 12;

    if (item.fromName && ownerType === 'agent') {
      const owner = this.agents.find((a) => a.id === agentId);
      const giver = this.agents.find((a) => a.name === item.fromName);
      if (giver && owner && giver.id !== owner.id) {
        const rel = this.getOrInitRelationship(giver, owner);
        rel.affinity = Math.max(0, rel.affinity - 6);
        rel.updatedTimeStr = this.formatTime(this.minuteOfDay);
        this.storage.saveRelationships([rel]);
        this.addMemory(giver, 'schedule', 7, `听说${byName}把自己送的「${item.name}」丢进了垃圾桶，心里有点失落。`);
      }
    }

    this.saveCheckpoint();
    this.onUpdate(this.getSnapshot());
    return true;
  }

  private handleEmptyTrashCan(trashCanId: string): boolean {
    const can = this.objects.find((o) => o.id === trashCanId && o.kind === 'trash_can');
    if (!can) return false;
    can.trashedItems = [];
    this.saveCheckpoint();
    this.onUpdate(this.getSnapshot());
    return true;
  }

  /**
   * Soft-collision annoyance: when a solid object blocks a room's doorway,
   * residents inside or entering that room get annoyed, take a mood hit,
   * remember who placed it, and lose affinity with that resident (if applicable).
   */
  private checkDoorwayBlockReaction(placeId: string, obj: RoomObject): void {
    if (!objectBlocksDoorway(obj)) return;
    const place = this.map.places.find((p) => p.id === placeId);
    if (!place) return;
    const timeStr = this.formatTime(this.minuteOfDay);

    for (const agent of this.agents) {
      const relevant = agent.currentPlaceId === placeId || agent.targetPlaceId === placeId;
      if (!relevant) continue;
      if (agent.id === obj.lastMovedById) continue;
      const cdKey = `${agent.id}:${obj.id}`;
      const lastTick = this.objectBlockCooldowns.get(cdKey) ?? -999;
      if (this.tickCount - lastTick < 25) continue;
      this.objectBlockCooldowns.set(cdKey, this.tickCount);

      agent.mood.happiness = clampMoodValue(agent.mood.happiness - 4);
      agent.mood.stress = clampMoodValue(agent.mood.stress + 5);
      const blame = obj.lastMovedByName ? `${obj.lastMovedByName}放的` : '有人把';
      agent.bubbleText = `😤 ${blame}「${obj.name}」堵门口了！`;
      agent.bubbleExpiresAtTick = this.tickCount + 10;
      this.emitEffect(agent, '💢 挡路 -4', '#f87171');
      this.addMemory(
        agent,
        'schedule',
        5,
        `在${place.name}门口被「${obj.name}」挡了路（${obj.lastMovedByName ? `貌似是${obj.lastMovedByName}搬的` : '不知道谁放的'}），觉得有点烦躁。`
      );

      if (obj.lastMovedById && obj.lastMovedById !== 'visitor') {
        const offender = this.agents.find((a) => a.id === obj.lastMovedById);
        if (offender) {
          const rel = this.getOrInitRelationship(agent, offender);
          rel.affinity = Math.max(0, rel.affinity - 2);
          rel.updatedTimeStr = timeStr;
          this.storage.saveRelationships([rel]);
        }
      }
    }
  }

  private stepRoomObjects(): void {
    // 1. Periodic soft-collision check for any doorways still blocked
    if (this.tickCount % 12 === 0) {
      for (const obj of this.objects) {
        if (objectBlocksDoorway(obj)) {
          this.checkDoorwayBlockReaction(obj.placeId, obj);
        }
      }
    }

    // 2. Authentic Craftsman moment: once 陆匠 has his own home room outside home_pine,
    //    if his old amber wooden bed is still sitting in 松果极客屋, he moves it home!
    if (this.tickCount % 20 === 0 && this.minuteOfDay >= 8 * 60 && this.minuteOfDay < 21 * 60) {
      const craftsman = this.agents.find((a) => a.id === CRAFTSMAN_ID || a.isCraftsman);
      if (craftsman && craftsman.homeId && craftsman.homeId !== 'home_pine') {
        const oldBed = this.objects.find(
          (o) => o.ownerId === craftsman.id && o.kind === 'bed' && o.placeId === 'home_pine'
        );
        const alreadyHasBedHome = this.objects.some(
          (o) => o.ownerId === craftsman.id && o.kind === 'bed' && o.placeId === craftsman.homeId
        );
        if (oldBed && !alreadyHasBedHome) {
          const targetHome = this.map.places.find((p) => p.id === craftsman.homeId);
          if (targetHome && isIndoorPlace(targetHome)) {
            const spot = findOpenSpotInRoom(this.objects, targetHome.id, oldBed.w, oldBed.h);
            if (spot) {
              this.handleMoveRoomObject(oldBed.id, targetHome.id, spot.x, spot.y, {
                id: craftsman.id,
                name: craftsman.name,
              });
            }
          }
        }
      }
    }
  }

  private handlePostBulletin(kind: 'wish' | 'appeal', rawTitle: string, rawContent: string): void {
    const title = String(rawTitle ?? '').trim().slice(0, 28);
    const content = String(rawContent ?? '').trim().slice(0, 240);
    if (!title || !content) return;

    const timeStr = this.formatTime(this.minuteOfDay);
    const authorName = this.visitor.active ? this.visitor.name : '小镇观察者';
    const authorId = this.visitor.active ? 'visitor' : 'player';

    const post: BulletinPost = {
      id: `bul_u_${this.day}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      kind,
      title,
      content,
      authorId,
      authorName,
      authorRole: this.visitor.active ? '小镇访客' : '小镇观察者',
      day: this.day,
      timeStr,
      readByIds: [],
      supporters: [{ id: 'player', name: authorName }],
      paperColor: kind === 'wish' ? 'amber' : 'rose',
    };
    this.bulletinPosts.unshift(post);
    if (this.bulletinPosts.length > 36) this.bulletinPosts.length = 36;

    // Also post as a real Plaza poster TownMessage so residents walking through park read & gossip!
    this.handleInjectMessage({
      type: 'inject_message',
      title: `${kind === 'wish' ? '🌟 需求' : '📢 伸张'}：${title}`,
      content: `${authorName}在广场报刊栏贴了一张${kind === 'wish' ? '心愿需求' : '公开伸张'}：${content}`,
      kind: kind === 'wish' ? 'notice' : 'rumor',
      mode: 'post',
      targetPlaceId: 'park',
      importance: 8,
    });

    if (this.visitor.active) {
      this.visitor.bubbleText = `📌 在广场报刊栏贴了「${title}」`;
      this.visitor.bubbleExpiresAtTick = this.tickCount + 8;
    }
    this.saveCheckpoint();
    this.onUpdate(this.getSnapshot());
  }

  private handleSupportBulletin(postId: string): void {
    const post = this.bulletinPosts.find((p) => p.id === postId);
    if (!post) return;
    const supporterName = this.visitor.active ? this.visitor.name : '小镇观察者';
    const idx = post.supporters.findIndex((s) => s.id === 'player');
    if (idx >= 0) {
      post.supporters.splice(idx, 1);
    } else {
      post.supporters.push({ id: 'player', name: supporterName });
      const author = this.agents.find((a) => a.id === post.authorId);
      if (author) {
        author.mood.happiness = clampMoodValue(author.mood.happiness + 3);
        this.emitEffect(author, '👍 报刊栏获赞', '#fbbf24');
      }
    }
    this.saveCheckpoint();
    this.onUpdate(this.getSnapshot());
  }

  private stepBulletinBoard(): void {
    if (this.tickCount % 10 !== 0) return;
    const timeStr = this.formatTime(this.minuteOfDay);

    const parkAgents = this.agents.filter(
      (a) => a.currentPlaceId === 'park' && a.status !== 'resting' && a.status !== 'conversing'
    );
    if (parkAgents.length === 0) return;

    // 1. Passersby stop at the Plaza Bulletin Board to read & occasionally endorse wishes/appeals
    for (const agent of parkAgents) {
      const unread = this.bulletinPosts.find((p) => !p.readByIds.includes(agent.id));
      if (!unread) continue;
      unread.readByIds.push(agent.id);
      if (
        (unread.kind === 'wish' || unread.kind === 'appeal') &&
        unread.authorId !== agent.id &&
        !unread.supporters.some((s) => s.id === agent.id) &&
        Math.random() < 0.42
      ) {
        unread.supporters.push({ id: agent.id, name: agent.name });
        agent.bubbleText = `📰 看了报刊栏，附议「${truncateText(unread.title, 12)}」！`;
        agent.bubbleExpiresAtTick = this.tickCount + 7;
        this.addMemory(
          agent,
          'schedule',
          4,
          `路过广场报刊栏看到了${unread.authorName}贴的「${unread.title}」，顺手签了名表示支持。`
        );
      }
      break;
    }

    // 2. Residents autonomously pin a wish or appeal onto the Plaza Bulletin Board (~1 per day)
    if (this.minuteOfDay >= 8 * 60 && this.minuteOfDay < 20 * 60) {
      const residentPostsToday = this.bulletinPosts.filter(
        (p) =>
          p.day === this.day &&
          (p.kind === 'wish' || p.kind === 'appeal') &&
          p.authorId !== 'player' &&
          p.authorId !== 'visitor' &&
          p.authorId !== 'system'
      ).length;
      if (residentPostsToday < 1 && Math.random() < 0.08) {
        const writer = parkAgents[this.tickCount % parkAgents.length];
        const existingTitles = new Set(this.bulletinPosts.map((p) => p.title));
        const newPost = synthesizeResidentBulletinPost(
          writer,
          this.day,
          timeStr,
          existingTitles,
          this.relationships
        );
        if (newPost) {
          this.bulletinPosts.unshift(newPost);
          if (this.bulletinPosts.length > 36) this.bulletinPosts.length = 36;
          writer.bubbleText = `📝 在广场报刊栏贴了张「${truncateText(newPost.title, 14)}」`;
          writer.bubbleExpiresAtTick = this.tickCount + 9;
          this.emitEffect(writer, '📝 广场贴报', '#fbbf24');
          this.addMemory(
            writer,
            'schedule',
            6,
            `在中心银杏广场的报刊栏张贴了一张${newPost.kind === 'wish' ? '需求心愿' : '公开伸张'}：「${newPost.title}」。`
          );
          this.handleInjectMessage(
            {
              type: 'inject_message',
              title: `${newPost.kind === 'wish' ? '🌟' : '📢'} ${newPost.title}`,
              content: `${writer.name}在广场报刊栏写下：${newPost.content}`,
              kind: newPost.kind === 'wish' ? 'notice' : 'rumor',
              mode: 'post',
              targetPlaceId: 'park',
              importance: 6,
            },
            'system'
          );
          this.saveCheckpoint();
        }
      }
    }
  }
}
