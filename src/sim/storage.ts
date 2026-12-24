import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeGender, normalizeGoal, normalizeMood } from './agents.js';
import { FALLBACK_APPEARANCE, normalizeAppearance } from './appearance.js';
import { DEFAULT_COINS, normalizeCoins, normalizeInventory } from './economy.js';
import { normalizeWeatherState } from './newspaper.js';
import { normalizeDailyPlan } from './planning.js';
import {
  AgentAppearance,
  AgentGender,
  AgentGoal,
  AgentState,
  BulletinPost,
  ConstructionProject,
  ConversationRecord,
  ConversationTurn,
  CustomShopItem,
  DailyNewspaper,
  DailyPlan,
  DialogueTone,
  GiftEventRecord,
  InventoryItem,
  MoodState,
  LLMConfig,
  MemoryEntry,
  PersistenceInfo,
  Point,
  PromiseRecord,
  RelationshipEdge,
  RelationshipStage,
  RoomObject,
  ScheduleItem,
  TownMessage,
  VisitorState,
  WeatherState,
} from './types.js';

export interface WorldExtras {
  seasonOffset?: number;
  weather?: WeatherState;
  visitor?: Partial<VisitorState>;
  newspapers?: DailyNewspaper[];
  recentGifts?: GiftEventRecord[];
  projects?: ConstructionProject[];
  customItems?: CustomShopItem[];
  bulletinPosts?: BulletinPost[];
  objects?: RoomObject[];
  /** Rows ever prepended north by vertical town growth (multiple of 8). */
  mapNorthShift?: number;
}

export interface LoadedWorldState {
  tick: number;
  day: number;
  minuteOfDay: number;
  speed: number;
  paused: boolean;
  llmConfig: Partial<LLMConfig> | null;
  agents: AgentState[];
  relationships: RelationshipEdge[];
  conversations: ConversationRecord[];
  promises: PromiseRecord[];
  messages: TownMessage[];
  extras: WorldExtras;
}

interface StoredProfile {
  avatarColor: string;
  emoji: string;
  gender?: AgentGender;
  isCraftsman?: boolean;
  appearance?: AgentAppearance;
  bio: string;
  traits: string[];
  speechStyle?: string;
  flaw?: string;
  workPlaceIds?: string[];
  interruptSensitivity?: number;
  mood?: MoodState;
  goal?: AgentGoal;
  dailyPlan?: DailyPlan | null;
  coins?: number;
  inventory?: InventoryItem[];
  homeId: string;
  schedule: ScheduleItem[];
}

export class TownStorage {
  private db: DatabaseSync;
  public readonly dbPath: string;
  private lastSavedTimeStr = '--:--:--';

  constructor(dbPath?: string) {
    this.dbPath = dbPath ?? path.resolve(process.cwd(), 'data', 'town.sqlite');
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS world_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        tick INTEGER NOT NULL,
        day INTEGER NOT NULL,
        minute_of_day INTEGER NOT NULL,
        speed INTEGER NOT NULL,
        paused INTEGER NOT NULL,
        llm_config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        sort_order INTEGER NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        target_x INTEGER NOT NULL,
        target_y INTEGER NOT NULL,
        path_json TEXT NOT NULL,
        current_place_id TEXT,
        target_place_id TEXT,
        status TEXT NOT NULL,
        current_activity TEXT NOT NULL,
        activity_emoji TEXT NOT NULL,
        social_cooldown_until_tick INTEGER NOT NULL,
        last_reflection_day INTEGER NOT NULL DEFAULT 0,
        override_goal_json TEXT,
        profile_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        agent_id TEXT NOT NULL,
        day INTEGER NOT NULL,
        time_str TEXT NOT NULL,
        type TEXT NOT NULL,
        importance INTEGER NOT NULL DEFAULT 5,
        partner_name TEXT,
        content TEXT NOT NULL,
        embedding BLOB,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_agent_seq
        ON memories(agent_id, seq DESC);

      CREATE TABLE IF NOT EXISTS relationships (
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        from_name TEXT NOT NULL,
        to_name TEXT NOT NULL,
        affinity INTEGER NOT NULL,
        relation_label TEXT NOT NULL,
        impression TEXT NOT NULL,
        interaction_count INTEGER NOT NULL DEFAULT 0,
        last_delta INTEGER NOT NULL DEFAULT 0,
        updated_time_str TEXT NOT NULL,
        PRIMARY KEY (from_id, to_id)
      );

      CREATE TABLE IF NOT EXISTS conversations (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        day INTEGER NOT NULL,
        start_time_str TEXT NOT NULL,
        place_name TEXT NOT NULL,
        agent_a_id TEXT NOT NULL,
        agent_b_id TEXT NOT NULL,
        agent_a_name TEXT NOT NULL,
        agent_b_name TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        affinity_delta INTEGER,
        impression_a_to_b TEXT,
        impression_b_to_a TEXT,
        retrieved_count INTEGER,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversation_turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL,
        speaker_id TEXT NOT NULL,
        speaker_name TEXT NOT NULL,
        text TEXT NOT NULL,
        time_str TEXT NOT NULL,
        UNIQUE(conversation_id, turn_index)
      );

      CREATE INDEX IF NOT EXISTS idx_turns_conv
        ON conversation_turns(conversation_id, turn_index ASC);

      CREATE TABLE IF NOT EXISTS promises (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    // Non-destructive column migrations for existing town.sqlite databases
    this.ensureColumn('agents', 'last_reflection_day', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('memories', 'importance', 'INTEGER NOT NULL DEFAULT 5');
    this.ensureColumn('memories', 'embedding', 'BLOB');
    this.ensureColumn('conversations', 'affinity_delta', 'INTEGER');
    this.ensureColumn('conversations', 'impression_a_to_b', 'TEXT');
    this.ensureColumn('conversations', 'impression_b_to_a', 'TEXT');
    this.ensureColumn('conversations', 'retrieved_count', 'INTEGER');
    this.ensureColumn('conversations', 'tone', 'TEXT');
    this.ensureColumn('conversations', 'tone_reasons', 'TEXT');
    this.ensureColumn('conversations', 'all_participants_json', 'TEXT');
    this.ensureColumn('relationships', 'stage', 'TEXT');
    this.ensureColumn('world_meta', 'extras_json', 'TEXT');

    // New tables are created above with IF NOT EXISTS, so old saves migrate
    // automatically without touching existing rows.
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    const exists = cols.some((c) => String(c.name) === column);
    if (!exists) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  public loadWorld(defaultTemplates: AgentState[]): LoadedWorldState | null {
    const metaRow = this.db.prepare('SELECT * FROM world_meta WHERE id = 1').get();
    if (!metaRow) return null;

    const agentRows = this.db.prepare('SELECT * FROM agents ORDER BY sort_order ASC').all();
    if (agentRows.length === 0) return null;

    const templateById = new Map(defaultTemplates.map((t) => [t.id, t]));

    const memStmt = this.db.prepare(
      `SELECT id, day, time_str, type, importance, partner_name, content, (embedding IS NOT NULL) AS has_emb
       FROM memories WHERE agent_id = ? ORDER BY seq DESC LIMIT 40`
    );

    const agents: AgentState[] = agentRows.map((row) => {
      const agentId = String(row.id);
      const tpl = templateById.get(agentId);
      const profile = JSON.parse(String(row.profile_json)) as StoredProfile;
      const pathPts = JSON.parse(String(row.path_json)) as Point[];
      const overrideGoal = row.override_goal_json
        ? (JSON.parse(String(row.override_goal_json)) as AgentState['overrideGoal'])
        : null;

      const rawStatus = String(row.status) as AgentState['status'];
      const recoveredStatus: AgentState['status'] =
        rawStatus === 'conversing' || rawStatus === 'reflecting'
          ? pathPts.length > 0
            ? 'walking'
            : 'working'
          : rawStatus;

      const memRows = memStmt.all(agentId);
      const memories: MemoryEntry[] = memRows.map((m) => ({
        id: String(m.id),
        day: Number(m.day),
        timeStr: String(m.time_str),
        type: String(m.type) as MemoryEntry['type'],
        importance: Number(m.importance ?? 5),
        content: String(m.content),
        partnerName: m.partner_name ? String(m.partner_name) : undefined,
        embedded: Boolean(m.has_emb),
      }));

      return {
        id: agentId,
        name: String(row.name),
        role: String(row.role),
        gender: normalizeGender(profile.gender, tpl?.gender ?? 'unspecified'),
        ...(profile.isCraftsman ? { isCraftsman: true } : {}),
        avatarColor: profile.avatarColor,
        emoji: profile.emoji,
        appearance: normalizeAppearance(profile.appearance, tpl?.appearance ?? FALLBACK_APPEARANCE),
        bio: profile.bio,
        traits: profile.traits,
        speechStyle: profile.speechStyle || tpl?.speechStyle || '自然亲切、贴合职业身份',
        flaw: profile.flaw || tpl?.flaw || '无明显缺点',
        workPlaceIds: profile.workPlaceIds || tpl?.workPlaceIds || [],
        interruptSensitivity: profile.interruptSensitivity ?? tpl?.interruptSensitivity ?? 0.5,
        mood: normalizeMood(profile.mood ?? tpl?.mood),
        goal: normalizeGoal(agentId, profile.goal, tpl?.goal),
        dailyPlan: normalizeDailyPlan(profile.dailyPlan),
        coins: normalizeCoins(profile.coins, tpl?.coins ?? DEFAULT_COINS),
        inventory: normalizeInventory(profile.inventory, agentId),
        homeId: profile.homeId,
        schedule: Array.isArray(profile.schedule) ? profile.schedule : (tpl?.schedule ?? []),
        x: Number(row.x),
        y: Number(row.y),
        targetX: Number(row.target_x),
        targetY: Number(row.target_y),
        path: pathPts,
        currentPlaceId: row.current_place_id ? String(row.current_place_id) : null,
        targetPlaceId: row.target_place_id ? String(row.target_place_id) : null,
        status: recoveredStatus,
        currentActivity: String(row.current_activity),
        activityEmoji: String(row.activity_emoji),
        bubbleText: null,
        bubbleExpiresAtTick: 0,
        conversationId: null,
        socialCooldownUntilTick: Number(row.social_cooldown_until_tick),
        lastReflectionDay: Number(row.last_reflection_day ?? 0),
        overrideGoal,
        memories,
      };
    });

    const relationships = this.loadRelationships();
    const promises = this.loadPromises();
    const messages = this.loadMessages();

    const convRows = this.db
      .prepare(
        `SELECT * FROM conversations
         WHERE status = 'finished' OR EXISTS (SELECT 1 FROM conversation_turns t WHERE t.conversation_id = conversations.id)
         ORDER BY seq DESC LIMIT 30`
      )
      .all();

    const turnStmt = this.db.prepare(
      'SELECT speaker_id, speaker_name, text, time_str FROM conversation_turns WHERE conversation_id = ? ORDER BY turn_index ASC'
    );

    const conversations: ConversationRecord[] = convRows.map((c) => {
      const convId = String(c.id);
      const turns: ConversationTurn[] = turnStmt.all(convId).map((t) => ({
        speakerId: String(t.speaker_id),
        speakerName: String(t.speaker_name),
        text: String(t.text),
        timeStr: String(t.time_str),
      }));

      let allParticipantIds: string[] | undefined;
      let allParticipantNames: string[] | undefined;
      if (c.all_participants_json) {
        try {
          const parsed = JSON.parse(String(c.all_participants_json)) as {
            ids?: string[];
            names?: string[];
          };
          if (Array.isArray(parsed.ids) && parsed.ids.length >= 3) {
            allParticipantIds = parsed.ids.map(String);
            allParticipantNames = Array.isArray(parsed.names) ? parsed.names.map(String) : undefined;
          }
        } catch {
          // Ignore malformed json
        }
      }

      const conv: ConversationRecord = {
        id: convId,
        day: Number(c.day),
        participantIds: [String(c.agent_a_id), String(c.agent_b_id)],
        participantNames: [String(c.agent_a_name), String(c.agent_b_name)],
        placeName: String(c.place_name),
        startTimeStr: String(c.start_time_str),
        status: 'finished',
        source: String(c.source) as ConversationRecord['source'],
        affinityDelta: c.affinity_delta !== null && c.affinity_delta !== undefined ? Number(c.affinity_delta) : undefined,
        impressionAToB: c.impression_a_to_b ? String(c.impression_a_to_b) : undefined,
        impressionBToA: c.impression_b_to_a ? String(c.impression_b_to_a) : undefined,
        retrievedCount: c.retrieved_count !== null && c.retrieved_count !== undefined ? Number(c.retrieved_count) : undefined,
        tone: c.tone ? (String(c.tone) as DialogueTone) : undefined,
        toneReasons: c.tone_reasons ? String(c.tone_reasons).split('||').filter(Boolean) : undefined,
        turns,
      };
      if (allParticipantIds && allParticipantIds.length >= 3) {
        conv.allParticipantIds = allParticipantIds;
        conv.allParticipantNames = allParticipantNames;
        conv.isGroup = true;
      }
      return conv;
    });

    let llmConfig: Partial<LLMConfig> | null = null;
    try {
      llmConfig = JSON.parse(String(metaRow.llm_config_json)) as Partial<LLMConfig>;
    } catch {
      llmConfig = null;
    }

    let extras: WorldExtras = {};
    if (metaRow.extras_json) {
      try {
        const parsed = JSON.parse(String(metaRow.extras_json)) as WorldExtras;
        if (parsed && typeof parsed === 'object') {
          extras = {
            seasonOffset: Number.isFinite(Number(parsed.seasonOffset)) ? Number(parsed.seasonOffset) : 0,
            weather: normalizeWeatherState(parsed.weather, Number(metaRow.day) || 1),
            visitor: parsed.visitor,
            newspapers: Array.isArray(parsed.newspapers) ? parsed.newspapers : [],
            recentGifts: Array.isArray(parsed.recentGifts) ? parsed.recentGifts : [],
      projects: Array.isArray(parsed.projects) ? parsed.projects : [],
      customItems: Array.isArray(parsed.customItems) ? parsed.customItems : [],
      bulletinPosts: Array.isArray(parsed.bulletinPosts) ? parsed.bulletinPosts : [],
      objects: Array.isArray(parsed.objects) ? parsed.objects : [],
      mapNorthShift: Number.isFinite(Number(parsed.mapNorthShift)) ? Number(parsed.mapNorthShift) : 0,
    };
        }
      } catch {
        extras = {};
      }
    }

    this.markSavedNow();

    return {
      tick: Number(metaRow.tick),
      day: Number(metaRow.day),
      minuteOfDay: Number(metaRow.minuteOfDay ?? metaRow.minute_of_day),
      speed: Number(metaRow.speed),
      paused: Boolean(metaRow.paused),
      llmConfig,
      agents,
      relationships,
      conversations,
      promises,
      messages,
      extras,
    };
  }

  public loadRelationships(): RelationshipEdge[] {
    const rows = this.db.prepare('SELECT * FROM relationships').all();
    return rows.map((r) => {
      const edge: RelationshipEdge = {
        fromId: String(r.from_id),
        toId: String(r.to_id),
        fromName: String(r.from_name),
        toName: String(r.to_name),
        affinity: Number(r.affinity),
        relationLabel: String(r.relation_label),
        impression: String(r.impression),
        interactionCount: Number(r.interaction_count),
        lastDelta: Number(r.last_delta),
        updatedTimeStr: String(r.updated_time_str),
      };
      if (r.stage === 'close_friend' || r.stage === 'cold_war') {
        edge.stage = String(r.stage) as RelationshipStage;
      }
      return edge;
    });
  }

  public saveRelationships(edges: RelationshipEdge[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO relationships (
         from_id, to_id, from_name, to_name, affinity,
         relation_label, stage, impression, interaction_count, last_delta, updated_time_str
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(from_id, to_id) DO UPDATE SET
         affinity = excluded.affinity,
         relation_label = excluded.relation_label,
         stage = excluded.stage,
         impression = excluded.impression,
         interaction_count = excluded.interaction_count,
         last_delta = excluded.last_delta,
         updated_time_str = excluded.updated_time_str`
    );

    this.db.exec('BEGIN');
    try {
      for (const e of edges) {
        stmt.run(
          e.fromId,
          e.toId,
          e.fromName,
          e.toName,
          e.affinity,
          e.relationLabel,
          e.stage ?? 'normal',
          e.impression,
          e.interactionCount,
          e.lastDelta,
          e.updatedTimeStr
        );
      }
      this.db.exec('COMMIT');
      this.markSavedNow();
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /* ------------------------- town messages (投石) ------------------------- */

  public loadMessages(limit = 120): TownMessage[] {
    const rows = this.db
      .prepare('SELECT data_json FROM messages ORDER BY seq DESC LIMIT ?')
      .all(limit);
    const messages: TownMessage[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row.data_json)) as TownMessage;
        if (parsed && typeof parsed.id === 'string') {
          parsed.knownBy = Array.isArray(parsed.knownBy) ? parsed.knownBy : [];
          parsed.edges = Array.isArray(parsed.edges) ? parsed.edges : [];
          parsed.actions = Array.isArray(parsed.actions) ? parsed.actions : [];
          messages.push(parsed);
        }
      } catch {
        // Skip corrupt message rows rather than breaking world load
      }
    }
    return messages;
  }

  public saveMessage(message: TownMessage): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO messages (id, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`
      )
      .run(message.id, JSON.stringify(message), nowIso, nowIso);
    this.markSavedNow();
  }

  /* --------------------------- promises (约定) ---------------------------- */

  public loadPromises(limit = 100): PromiseRecord[] {
    const rows = this.db
      .prepare('SELECT data_json FROM promises ORDER BY seq DESC LIMIT ?')
      .all(limit);
    const promises: PromiseRecord[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row.data_json)) as PromiseRecord;
        if (
          parsed &&
          typeof parsed.id === 'string' &&
          typeof parsed.makerId === 'string' &&
          typeof parsed.partnerId === 'string' &&
          (parsed.status === 'pending' || parsed.status === 'kept' || parsed.status === 'broken')
        ) {
          promises.push(parsed);
        }
      } catch {
        // Skip corrupt promise rows rather than breaking world load
      }
    }
    return promises;
  }

  public savePromise(promise: PromiseRecord): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO promises (id, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`
      )
      .run(promise.id, JSON.stringify(promise), nowIso, nowIso);
    this.markSavedNow();
  }

  public saveCheckpoint(params: {
    tick: number;
    day: number;
    minuteOfDay: number;
    speed: number;
    paused: boolean;
    llmConfig: LLMConfig;
    agents: AgentState[];
    extras?: WorldExtras;
  }): void {
    const nowIso = new Date().toISOString();

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO world_meta (id, tick, day, minute_of_day, speed, paused, llm_config_json, extras_json, updated_at)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             tick = excluded.tick,
             day = excluded.day,
             minute_of_day = excluded.minute_of_day,
             speed = excluded.speed,
             paused = excluded.paused,
             llm_config_json = excluded.llm_config_json,
             extras_json = excluded.extras_json,
             updated_at = excluded.updated_at`
        )
        .run(
          params.tick,
          params.day,
          params.minuteOfDay,
          params.speed,
          params.paused ? 1 : 0,
          JSON.stringify(params.llmConfig),
          params.extras ? JSON.stringify(params.extras) : null,
          nowIso
        );

      const upsertAgent = this.db.prepare(
        `INSERT INTO agents (
           id, sort_order, name, role, x, y, target_x, target_y, path_json,
           current_place_id, target_place_id, status, current_activity, activity_emoji,
           social_cooldown_until_tick, last_reflection_day, override_goal_json, profile_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           sort_order = excluded.sort_order,
           name = excluded.name,
           role = excluded.role,
           x = excluded.x,
           y = excluded.y,
           target_x = excluded.target_x,
           target_y = excluded.target_y,
           path_json = excluded.path_json,
           current_place_id = excluded.current_place_id,
           target_place_id = excluded.target_place_id,
           status = excluded.status,
           current_activity = excluded.current_activity,
           activity_emoji = excluded.activity_emoji,
           social_cooldown_until_tick = excluded.social_cooldown_until_tick,
           last_reflection_day = excluded.last_reflection_day,
           override_goal_json = excluded.override_goal_json,
           profile_json = excluded.profile_json`
      );

      const insertMem = this.db.prepare(
        `INSERT OR IGNORE INTO memories (id, agent_id, day, time_str, type, importance, partner_name, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      params.agents.forEach((a, idx) => {
        const profile: StoredProfile = {
          avatarColor: a.avatarColor,
          emoji: a.emoji,
          gender: normalizeGender(a.gender),
          ...(a.isCraftsman ? { isCraftsman: true } : {}),
          appearance: normalizeAppearance(a.appearance),
          bio: a.bio,
          traits: a.traits,
          speechStyle: a.speechStyle,
          flaw: a.flaw,
          workPlaceIds: a.workPlaceIds,
          interruptSensitivity: a.interruptSensitivity,
          mood: a.mood,
          goal: a.goal,
          dailyPlan: a.dailyPlan,
          coins: normalizeCoins(a.coins),
          inventory: normalizeInventory(a.inventory),
          homeId: a.homeId,
          schedule: a.schedule,
        };

        upsertAgent.run(
          a.id,
          idx,
          a.name,
          a.role,
          a.x,
          a.y,
          a.targetX,
          a.targetY,
          JSON.stringify(a.path),
          a.currentPlaceId,
          a.targetPlaceId,
          a.status,
          a.currentActivity,
          a.activityEmoji,
          a.socialCooldownUntilTick,
          a.lastReflectionDay,
          a.overrideGoal ? JSON.stringify(a.overrideGoal) : null,
          JSON.stringify(profile)
        );

        for (let i = a.memories.length - 1; i >= 0; i--) {
          const m = a.memories[i];
          insertMem.run(
            m.id,
            a.id,
            m.day,
            m.timeStr,
            m.type,
            m.importance ?? 5,
            m.partnerName ?? null,
            m.content,
            nowIso
          );
        }
      });

      this.db.exec('COMMIT');
      this.markSavedNow();
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public insertMemory(agentId: string, memory: MemoryEntry): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO memories (id, agent_id, day, time_str, type, importance, partner_name, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        memory.id,
        agentId,
        memory.day,
        memory.timeStr,
        memory.type,
        memory.importance ?? 5,
        memory.partnerName ?? null,
        memory.content,
        new Date().toISOString()
      );
    this.markSavedNow();
  }

  public saveMemoryEmbedding(memoryId: string, vector: number[]): void {
    const normVec = normalizeVector(vector);
    const bytes = new Uint8Array(normVec.buffer, normVec.byteOffset, normVec.byteLength);
    this.db.prepare('UPDATE memories SET embedding = ? WHERE id = ?').run(bytes, memoryId);
  }

  public getUnembeddedMemories(limit = 6): Array<{ id: string; agentId: string; content: string }> {
    const rows = this.db
      .prepare(
        `SELECT id, agent_id, content FROM memories
         WHERE embedding IS NULL
         ORDER BY importance DESC, seq DESC
         LIMIT ?`
      )
      .all(limit);

    return rows.map((r) => ({
      id: String(r.id),
      agentId: String(r.agent_id),
      content: String(r.content),
    }));
  }

  public getDayMemoriesForReflection(agentId: string, day: number): MemoryEntry[] {
    const rows = this.db
      .prepare(
        `SELECT id, day, time_str, type, importance, partner_name, content
         FROM memories
         WHERE agent_id = ? AND day >= ?
         ORDER BY importance DESC, seq DESC
         LIMIT 18`
      )
      .all(agentId, Math.max(1, day - 1));

    return rows.map((m) => ({
      id: String(m.id),
      day: Number(m.day),
      timeStr: String(m.time_str),
      type: String(m.type) as MemoryEntry['type'],
      importance: Number(m.importance ?? 5),
      content: String(m.content),
      partnerName: m.partner_name ? String(m.partner_name) : undefined,
    }));
  }

  /**
   * Stanford Smallville Tri-Factor Memory Retrieval:
   * Score = 0.28 * Recency + 0.24 * Importance + 0.48 * SemanticRelevance + SocialBonus
   */
  public retrieveRelevantMemories(params: {
    agentId: string;
    queryVector: number[] | null;
    queryText: string;
    partnerName: string;
    currentDay: number;
    currentMinute: number;
    topK?: number;
  }): MemoryEntry[] {
    const topK = params.topK ?? 4;
    const rows = this.db
      .prepare(
        `SELECT id, day, time_str, type, importance, partner_name, content, embedding
         FROM memories
         WHERE agent_id = ?
         ORDER BY seq DESC
         LIMIT 250`
      )
      .all(params.agentId);

    if (rows.length === 0) return [];

    const normQuery = params.queryVector ? normalizeVector(params.queryVector) : null;
    const nowTotalMin = (params.currentDay - 1) * 1440 + params.currentMinute;

    const scored = rows.map((r) => {
      const day = Number(r.day);
      const timeStr = String(r.time_str);
      const type = String(r.type) as MemoryEntry['type'];
      const importance = Number(r.importance ?? 5);
      const content = String(r.content);
      const partnerName = r.partner_name ? String(r.partner_name) : undefined;

      const memTotalMin = (day - 1) * 1440 + parseTimeStrToMinutes(timeStr);
      const elapsedHours = Math.max(0, (nowTotalMin - memTotalMin) / 60);
      const recencyScore = Math.pow(0.965, elapsedHours);
      const importanceScore = Math.min(1, Math.max(0.1, importance / 10));

      let relevanceScore = 0;
      const embBlob = r.embedding as Uint8Array | null;
      if (normQuery && embBlob && embBlob.byteLength === normQuery.byteLength) {
        const memFloat = new Float32Array(
          embBlob.buffer,
          embBlob.byteOffset,
          embBlob.byteLength / 4
        );
        let dot = 0;
        for (let i = 0; i < normQuery.length; i++) {
          dot += normQuery[i] * memFloat[i];
        }
        relevanceScore = Math.max(0, dot);
      } else {
        relevanceScore = bigramOverlap(params.queryText, content);
      }

      let bonus = 0;
      if (partnerName === params.partnerName || content.includes(params.partnerName)) {
        bonus += 0.16;
      }
      if (type === 'reflection') {
        bonus += 0.08;
      }

      const totalScore =
        0.28 * recencyScore + 0.24 * importanceScore + 0.48 * relevanceScore + bonus;

      return {
        score: totalScore,
        entry: {
          id: String(r.id),
          day,
          timeStr,
          type,
          importance,
          content,
          partnerName,
          embedded: Boolean(embBlob),
        } as MemoryEntry,
      };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK).map((s) => s.entry);
  }

  public upsertConversation(record: ConversationRecord): void {
    const nowIso = new Date().toISOString();
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO conversations (
             id, day, start_time_str, place_name,
             agent_a_id, agent_b_id, agent_a_name, agent_b_name,
             source, status, affinity_delta, impression_a_to_b, impression_b_to_a, retrieved_count, tone, tone_reasons, all_participants_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             source = excluded.source,
             status = excluded.status,
             affinity_delta = COALESCE(excluded.affinity_delta, conversations.affinity_delta),
             impression_a_to_b = COALESCE(excluded.impression_a_to_b, conversations.impression_a_to_b),
             impression_b_to_a = COALESCE(excluded.impression_b_to_a, conversations.impression_b_to_a),
             retrieved_count = COALESCE(excluded.retrieved_count, conversations.retrieved_count),
             tone = COALESCE(excluded.tone, conversations.tone),
             tone_reasons = COALESCE(excluded.tone_reasons, conversations.tone_reasons),
             all_participants_json = COALESCE(excluded.all_participants_json, conversations.all_participants_json)`
        )
        .run(
          record.id,
          record.day,
          record.startTimeStr,
          record.placeName,
          record.participantIds[0],
          record.participantIds[1],
          record.participantNames[0],
          record.participantNames[1],
          record.source,
          record.status,
          record.affinityDelta ?? null,
          record.impressionAToB ?? null,
          record.impressionBToA ?? null,
          record.retrievedCount ?? null,
          record.tone ?? null,
          record.toneReasons ? record.toneReasons.join('||') : null,
          record.allParticipantIds && record.allParticipantIds.length >= 3
            ? JSON.stringify({
                ids: record.allParticipantIds,
                names: record.allParticipantNames ?? [],
              })
            : null,
          nowIso
        );

      const upsertTurn = this.db.prepare(
        `INSERT OR REPLACE INTO conversation_turns (
           conversation_id, turn_index, speaker_id, speaker_name, text, time_str
         ) VALUES (?, ?, ?, ?, ?, ?)`
      );

      record.turns.forEach((t, idx) => {
        upsertTurn.run(record.id, idx, t.speakerId, t.speakerName, t.text, t.timeStr);
      });

      this.db.exec('COMMIT');
      this.markSavedNow();
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public clearAll(): void {
    this.db.exec(`
      DELETE FROM messages;
      DELETE FROM promises;
      DELETE FROM conversation_turns;
      DELETE FROM conversations;
      DELETE FROM relationships;
      DELETE FROM memories;
      DELETE FROM agents;
      DELETE FROM world_meta;
    `);
    this.markSavedNow();
  }

  public getStats(): PersistenceInfo {
    const memCountRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM memories').get();
    const embCountRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM memories WHERE embedding IS NOT NULL')
      .get();
    const refCountRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM memories WHERE type = 'reflection'")
      .get();
    const convCountRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM conversations').get();

    return {
      dbFile: path.relative(process.cwd(), this.dbPath).replace(/\\/g, '/') || this.dbPath,
      totalMemories: Number(memCountRow?.cnt ?? 0),
      embeddedMemories: Number(embCountRow?.cnt ?? 0),
      totalReflections: Number(refCountRow?.cnt ?? 0),
      totalConversations: Number(convCountRow?.cnt ?? 0),
      lastSavedTimeStr: this.lastSavedTimeStr,
    };
  }

  public close(): void {
    this.db.close();
  }

  private markSavedNow(): void {
    const d = new Date();
    this.lastSavedTimeStr = `${String(d.getHours()).padStart(2, '0')}:${String(
      d.getMinutes()
    ).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  }
}

function normalizeVector(vec: number[]): Float32Array {
  const f32 = new Float32Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    f32[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq) || 1;
  for (let i = 0; i < f32.length; i++) {
    f32[i] /= norm;
  }
  return f32;
}

function parseTimeStrToMinutes(timeStr: string): number {
  const [h, m] = timeStr.split(':').map((x) => Number(x) || 0);
  return h * 60 + m;
}

function bigramOverlap(a: string, b: string): number {
  if (!a || !b) return 0;
  const setA = new Set<string>();
  for (let i = 0; i < a.length - 1; i++) setA.add(a.slice(i, i + 2));
  if (setA.size === 0) return 0;
  let hits = 0;
  for (let i = 0; i < b.length - 1; i++) {
    if (setA.has(b.slice(i, i + 2))) hits++;
  }
  return Math.min(1, hits / Math.max(4, setA.size * 0.5));
}
