import { createInitialAgents, createInitialRelationships } from './agents.js';
import { DialogueResult, SerialLLMQueue } from './llmQueue.js';
import { buildTownMap, findPath, findPlaceAt, TownMap } from './map.js';
import { TownStorage } from './storage.js';
import {
  AgentState,
  ClientCommand,
  ConversationRecord,
  MemoryEntry,
  MemoryType,
  Place,
  Point,
  RelationshipEdge,
  ScheduleItem,
  DialogueTone,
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
}

export class TownWorld {
  private map: TownMap;
  private agents: AgentState[] = [];
  private relationships: RelationshipEdge[] = [];
  private conversations: ConversationRecord[] = [];
  private activePlaybacks = new Map<string, ActiveDialoguePlayback>();
  private reflectingAgentIds = new Set<string>();

  public readonly llmQueue = new SerialLLMQueue();
  public readonly storage = new TownStorage();
  public readonly restoredFromDisk: boolean;

  private tickCount = 0;
  private day = 1;
  private minuteOfDay = 8 * 60;
  private speed = 1;
  private paused = false;
  private embeddingBackfillRunning = false;

  private timer: NodeJS.Timeout | null = null;
  private onUpdate: (snapshot: WorldSnapshot) => void;

  constructor(onUpdate: (snapshot: WorldSnapshot) => void) {
    this.onUpdate = onUpdate;
    this.map = buildTownMap();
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

      if (loaded.relationships.length > 0) {
        this.relationships = loaded.relationships;
      } else {
        this.relationships = createInitialRelationships(this.agents);
        this.storage.saveRelationships(this.relationships);
      }

      if (loaded.llmConfig) {
        void this.llmQueue.updateConfig(loaded.llmConfig);
      }
    } else {
      this.restoredFromDisk = false;
      this.seedFreshWorld();
    }
  }

  private seedFreshWorld(): void {
    this.activePlaybacks.clear();
    this.reflectingAgentIds.clear();
    this.tickCount = 0;
    this.day = 1;
    this.minuteOfDay = 8 * 60;
    this.speed = 1;
    this.paused = false;
    this.conversations = [];
    this.agents = createInitialAgents(this.map.places);
    this.relationships = createInitialRelationships(this.agents);
    for (const agent of this.agents) {
      this.assignRoutineGoal(agent, true);
    }
    this.saveCheckpoint();
    this.storage.saveRelationships(this.relationships);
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
    });
  }

  public async start(): Promise<void> {
    await this.llmQueue.probe(true);
    void this.backfillEmbeddings();
    this.scheduleNextTick();
  }

  public shutdown(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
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
      case 'update_llm_config': {
        await this.llmQueue.updateConfig(cmd.config);
        void this.backfillEmbeddings();
        this.saveCheckpoint();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'probe_llm': {
        await this.llmQueue.probe(true);
        void this.backfillEmbeddings();
        this.onUpdate(this.getSnapshot());
        break;
      }
      case 'reset_world': {
        this.storage.clearAll();
        this.seedFreshWorld();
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
    }

    for (const agent of this.agents) {
      if (agent.bubbleText && this.tickCount >= agent.bubbleExpiresAtTick) {
        agent.bubbleText = null;
      }
    }

    this.stepConversations();
    for (const agent of this.agents) this.updateMood(agent);

    for (const agent of this.agents) {
      if (agent.status === 'conversing' || agent.status === 'reflecting') continue;
      this.assignRoutineGoal(agent, false);
      this.stepAgentMovement(agent);
    }

    this.detectEncounters();
    this.checkNightlyReflections();

    if (this.tickCount % 8 === 0) {
      this.saveCheckpoint();
    }
    if (this.tickCount % 12 === 0 && this.llmQueue.isIdle()) {
      void this.backfillEmbeddings();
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
      });
  }

  private async backfillEmbeddings(): Promise<void> {
    if (this.embeddingBackfillRunning) return;
    if (!this.llmQueue.getStatus().embeddingReady) return;

    this.embeddingBackfillRunning = true;
    try {
      const pending = this.storage.getUnembeddedMemories(5);
      for (const item of pending) {
        const vec = await this.llmQueue.embedText(item.content, 'document');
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

  private assignRoutineGoal(agent: AgentState, initial: boolean): void {
    const absMinute = (this.day - 1) * 1440 + this.minuteOfDay;
    if (agent.overrideGoal && absMinute >= agent.overrideGoal.expiresAtMinute) {
      agent.overrideGoal = null;
    }

    let desiredPlaceId: string;
    let desiredActivity: string;
    let desiredEmoji: string;

    if (agent.overrideGoal) {
      desiredPlaceId = agent.overrideGoal.placeId;
      desiredActivity = agent.overrideGoal.activity;
      desiredEmoji = agent.overrideGoal.emoji;
    } else {
      const hour = Math.floor(this.minuteOfDay / 60);
      const item: ScheduleItem =
        agent.schedule.find((s) => hour >= s.startHour && hour < s.endHour) ?? agent.schedule[0];
      desiredPlaceId = item.placeId;
      desiredActivity = item.activity;
      desiredEmoji = item.emoji;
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

  private detectEncounters(): void {
    const hour = Math.floor(this.minuteOfDay / 60);
    if (hour < 6 || hour >= 23) return;
    if (!this.llmQueue.canEnqueueEncounter()) return;

    for (let i = 0; i < this.agents.length; i++) {
      const a = this.agents[i];
      if (a.status === 'conversing' || a.status === 'resting' || a.status === 'reflecting') continue;
      if (this.tickCount < a.socialCooldownUntilTick) continue;

      for (let j = i + 1; j < this.agents.length; j++) {
        const b = this.agents[j];
        if (b.status === 'conversing' || b.status === 'resting' || b.status === 'reflecting') continue;
        if (this.tickCount < b.socialCooldownUntilTick) continue;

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

    const convId = `conv-${this.day}-${this.tickCount}-${a.id}-${b.id}-${Math.random()
      .toString(36)
      .slice(2, 5)}`;
    const place =
      findPlaceAt(this.map.places, a.x, a.y) ?? findPlaceAt(this.map.places, b.x, b.y);
    const placeName = place ? place.name : '小镇街道';
    const timeStr = this.formatTime(this.minuteOfDay);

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
      day: this.day,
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

    const expectedResetGuard = this.tickCount;

    // 1. Retrieve semantically relevant long-term memories via local vector embeddings
    const queryText = `${a.name}与${b.name}在${placeName}交流：${a.currentActivity}，${b.currentActivity}`;
    const queryVec = await this.llmQueue.embedText(queryText, 'query');

    const memoriesA = this.storage.retrieveRelevantMemories({
      agentId: a.id,
      queryVector: queryVec,
      queryText,
      partnerName: b.name,
      currentDay: this.day,
      currentMinute: this.minuteOfDay,
      topK: 4,
    });
    const memoriesB = this.storage.retrieveRelevantMemories({
      agentId: b.id,
      queryVector: queryVec,
      queryText,
      partnerName: a.name,
      currentDay: this.day,
      currentMinute: this.minuteOfDay,
      topK: 4,
    });

    record.retrievedCount = memoriesA.length + memoriesB.length;
    record.tone = toneInfo.tone;
    record.toneReasons = toneInfo.reasons;
    const relAToB = this.getOrInitRelationship(a, b);
    const relBToA = this.getOrInitRelationship(b, a);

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
      day: this.day,
    });

    if (this.tickCount < expectedResetGuard) return;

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
    });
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

          // Conversation outcome feeds back into each person's stress
          for (const ag of [agentA, agentB]) {
            const d = playback.affinityDelta;
            ag.mood.stress = Math.max(0, Math.min(100, ag.mood.stress + (d > 0 ? -1 * d : 6 * -d)));
          }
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
   * Mood dynamics: energy and stress evolve from what each resident is actually doing.
   */
  private updateMood(agent: AgentState): void {
    const m = agent.mood;
    const atWork =
      agent.status === 'working' &&
      !!agent.currentPlaceId &&
      agent.workPlaceIds.includes(agent.currentPlaceId);

    if (agent.status === 'resting') {
      m.energy += 0.25;
      m.stress -= 0.2;
    } else if (agent.status === 'conversing' || agent.status === 'reflecting') {
      // no passive drift while talking or reflecting
    } else if (atWork) {
      m.energy -= 0.1;
      m.stress += 0.2;
    } else if (agent.status === 'walking') {
      m.energy -= 0.04;
      m.stress -= 0.01;
    } else {
      m.energy -= 0.03;
      m.stress -= 0.05;
    }
    m.energy = Math.max(0, Math.min(100, m.energy));
    m.stress = Math.max(0, Math.min(100, m.stress));
  }

  /**
   * Derives the dialogue tone from real state: stress, fatigue, being interrupted at work,
   * how the last conversation with this person went, and the affinity buffer.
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

  private formatTime(minuteOfDay: number): string {
    const h = Math.floor(minuteOfDay / 60) % 24;
    const m = minuteOfDay % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
}
