/**
 * Storage regression tests using throw-away SQLite files under os.tmpdir().
 * Never opens data/town.sqlite: every test passes an explicit dbPath.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TownStorage } from '../src/sim/storage.js';
import { DEFAULT_MOOD, createInitialAgents, createInitialRelationships } from '../src/sim/agents.js';
import { buildTownMap } from '../src/sim/map.js';
import { buildDailyPlan } from '../src/sim/planning.js';
import type {
  AgentState,
  ConversationRecord,
  DailyPlan,
  MemoryEntry,
  PromiseRecord,
  RelationshipEdge,
  TownMessage,
} from '../src/sim/types.js';
import { makePromise, makeTempDir, removeTempDir } from './helpers.js';

const map = buildTownMap();
const places = map.places.map((p) => ({ id: p.id, name: p.name, icon: p.icon }));
const memoryEntries: MemoryEntry[] = []; // keep references (unused placeholder for type-only imports)
void memoryEntries;

function withDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = makeTempDir('agents-town-storage-');
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => removeTempDir(dir));
}

function legacySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE world_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      tick INTEGER NOT NULL,
      day INTEGER NOT NULL,
      minute_of_day INTEGER NOT NULL,
      speed INTEGER NOT NULL,
      paused INTEGER NOT NULL,
      llm_config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- 旧 agents 表：没有 last_reflection_day（由 ensureColumn 补）
    CREATE TABLE agents (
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
      override_goal_json TEXT,
      profile_json TEXT NOT NULL
    );
    -- 旧 memories 表：没有 importance / embedding（由 ensureColumn 补）
    CREATE TABLE memories (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      agent_id TEXT NOT NULL,
      day INTEGER NOT NULL,
      time_str TEXT NOT NULL,
      type TEXT NOT NULL,
      partner_name TEXT,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE relationships (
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
    -- 旧 conversations 表：没有 tone / tone_reasons（由 ensureColumn 补）
    CREATE TABLE conversations (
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
    CREATE TABLE conversation_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      speaker_id TEXT NOT NULL,
      speaker_name TEXT NOT NULL,
      text TEXT NOT NULL,
      time_str TEXT NOT NULL,
      UNIQUE(conversation_id, turn_index)
    );
  `);
}

const NOW = '2026-01-02T03:04:05.000Z';

function fullMessage(id: string, overrides: Partial<TownMessage> = {}): TownMessage {
  return {
    id,
    title: '秋季市集',
    content: '下周末银杏广场要举办秋季市集，欢迎大家来摆摊和品尝新品。',
    kind: 'event',
    source: 'whisper',
    importance: 8,
    createdAtDay: 3,
    createdAtMinute: 600,
    createdTimeStr: '10:00',
    createdBy: 'player',
    targetAgentId: 'linxia',
    targetAgentName: '林夏',
    knownBy: [
      { agentId: 'linxia', agentName: '林夏', learnedDay: 3, learnedTimeStr: '10:00', via: 'seed' },
      {
        agentId: 'suqing',
        agentName: '苏晴',
        learnedDay: 3,
        learnedTimeStr: '10:05',
        via: 'gossip',
        fromAgentId: 'linxia',
        fromAgentName: '林夏',
      },
    ],
    edges: [
      { fromAgentId: 'linxia', fromAgentName: '林夏', toAgentId: 'suqing', toAgentName: '苏晴', day: 3, timeStr: '10:05' },
    ],
    actions: [
      { agentId: 'suqing', agentName: '苏晴', description: '打算周末去市集摆摊', day: 3, timeStr: '10:05' },
    ],
    status: 'active',
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
describe('storage: 旧 schema（无 mood 新字段 / 无 messages/promises 表）迁移', () => {
  test('打开旧档：自动补齐列与新表，旧数据不丢，mood/goal/plan 被归一化', async () => {
    await withDir((dir) => {
      const dbPath = path.join(dir, 'legacy.sqlite');
      const raw = new DatabaseSync(dbPath);
      legacySchema(raw);
      raw
        .prepare('INSERT INTO world_meta (id, tick, day, minute_of_day, speed, paused, llm_config_json, updated_at) VALUES (1,?,?,?,?,?,?,?)')
        .run(321, 2, 795, 2, 1, JSON.stringify({ baseUrl: 'http://127.0.0.1:9/v1', model: 'legacy-model' }), NOW);
      const oldProfile = {
        avatarColor: '#f59e0b',
        emoji: '☕',
        bio: '旧档咖啡师',
        traits: ['热情健谈'],
        speechStyle: '旧档口癖',
        flaw: '旧档缺点',
        workPlaceIds: ['cafe'],
        interruptSensitivity: 0.5,
        mood: { energy: 76, stress: 60 }, // 旧档只有两维
        homeId: 'home_oak',
        schedule: [
          { startHour: 0, endHour: 7, placeId: 'home_oak', activity: '睡觉', emoji: '💤' },
          { startHour: 7, endHour: 12, placeId: 'cafe', activity: '冲咖啡', emoji: '☕' },
        ],
        // 没有 goal / dailyPlan / satiety / social / happiness
      };
      raw
        .prepare(
          `INSERT INTO agents (id, sort_order, name, role, x, y, target_x, target_y, path_json,
            current_place_id, target_place_id, status, current_activity, activity_emoji,
            social_cooldown_until_tick, override_goal_json, profile_json)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          'linxia',
          0,
          '林夏',
          '独立咖啡师',
          5,
          5,
          6,
          6,
          JSON.stringify([{ x: 5, y: 5 }]),
          'cafe',
          'park',
          'conversing', // 旧档在对话中途被关掉 → loadWorld 应恢复成 walking
          '旧活动',
          '☕',
          7,
          null,
          JSON.stringify(oldProfile)
        );
      const insMem = raw.prepare(
        'INSERT INTO memories (id, agent_id, day, time_str, type, partner_name, content, created_at) VALUES (?,?,?,?,?,?,?,?)'
      );
      insMem.run('old-mem-1', 'linxia', 2, '08:10', 'schedule', null, '旧日程记忆', NOW);
      insMem.run('old-mem-2', 'linxia', 2, '21:00', 'reflection', null, '旧反思记忆', NOW);
      raw
        .prepare(
          `INSERT INTO conversations (id, day, start_time_str, place_name, agent_a_id, agent_b_id,
             agent_a_name, agent_b_name, source, status, affinity_delta, impression_a_to_b,
             impression_b_to_a, retrieved_count, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run('conv-old-1', 2, '12:00', '晨光咖啡馆', 'linxia', 'suqing', '林夏', '苏晴', 'fallback', 'finished', 2, '旧印象A', '旧印象B', 3, NOW);
      const insTurn = raw.prepare(
        'INSERT INTO conversation_turns (conversation_id, turn_index, speaker_id, speaker_name, text, time_str) VALUES (?,?,?,?,?,?)'
      );
      insTurn.run('conv-old-1', 0, 'linxia', '林夏', '旧对话第一句', '12:00');
      insTurn.run('conv-old-1', 1, 'suqing', '苏晴', '旧对话第二句', '12:00');
      raw.close();

      const templates = createInitialAgents(map.places);
      const storage = new TownStorage(dbPath);

      // --- schema 迁移结果 ---
      const columnsOf = (table: string) =>
        (storage as unknown as { db: DatabaseSync }).db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map((c) => String(c.name));
      for (const col of ['last_reflection_day']) assert.ok(columnsOf('agents').includes(col), `agents.${col}`);
      for (const col of ['importance', 'embedding']) assert.ok(columnsOf('memories').includes(col), `memories.${col}`);
      for (const col of ['tone', 'tone_reasons']) assert.ok(columnsOf('conversations').includes(col), `conversations.${col}`);
      assert.ok(columnsOf('messages').length > 0, 'messages 表应被创建');
      assert.ok(columnsOf('promises').length > 0, 'promises 表应被创建');
      // 旧数据仍在
      const rawCheck = new DatabaseSync(dbPath);
      assert.equal(Number((rawCheck.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c), 1);
      assert.equal(Number((rawCheck.prepare('SELECT COUNT(*) AS c FROM memories').get() as { c: number }).c), 2);
      rawCheck.close();

      // --- loadWorld ---
      const loaded = storage.loadWorld(templates);
      assert.ok(loaded, '旧档应能 loadWorld');
      assert.equal(loaded.tick, 321);
      assert.equal(loaded.day, 2);
      assert.equal(loaded.minuteOfDay, 795);
      assert.equal(loaded.speed, 2);
      assert.equal(loaded.paused, true);
      assert.deepEqual(loaded.llmConfig, { baseUrl: 'http://127.0.0.1:9/v1', model: 'legacy-model' });
      assert.equal(loaded.agents.length, 1);
      assert.deepEqual(loaded.relationships, []);
      assert.deepEqual(loaded.messages, []);
      assert.deepEqual(loaded.promises, []);

      const linxia = loaded.agents[0];
      assert.equal(linxia.id, 'linxia');
      assert.equal(linxia.name, '林夏');
      assert.equal(linxia.homeId, 'home_oak');
      assert.equal(linxia.currentPlaceId, 'cafe');
      assert.equal(linxia.currentActivity, '旧活动');
      // 旧档 mood：保留 energy/stress，补齐 satiety/social，推导 happiness
      assert.equal(linxia.mood.energy, 76);
      assert.equal(linxia.mood.stress, 60);
      assert.equal(linxia.mood.satiety, DEFAULT_MOOD.satiety);
      assert.equal(linxia.mood.social, DEFAULT_MOOD.social);
      assert.ok(Math.abs(linxia.mood.happiness - 57.6) < 1e-9, `happiness=${linxia.mood.happiness}`);
      for (const v of Object.values(linxia.mood)) assert.ok(Number.isFinite(v) && v >= 4 && v <= 100);
      // profile 无 goal → 回退到当前版本的模板目标；无 dailyPlan → null
      const tplGoal = templates.find((a) => a.id === 'linxia')!.goal;
      assert.deepEqual(linxia.goal, tplGoal);
      assert.equal(linxia.dailyPlan, null);
      // 旧档缺列 last_reflection_day → 0；对话中断状态 → walking
      assert.equal(linxia.lastReflectionDay, 0);
      assert.equal(linxia.status, 'walking');
      assert.deepEqual(linxia.path, [{ x: 5, y: 5 }]);
      assert.equal(linxia.speechStyle, '旧档口癖');
      assert.equal(linxia.flaw, '旧档缺点');
      assert.equal(linxia.overrideGoal, null);

      // 旧 memories 迁移：importance 默认 5、embedding 为空 → embedded=false
      assert.equal(linxia.memories.length, 2);
      const oldMem1 = linxia.memories.find((m) => m.id === 'old-mem-1')!;
      const oldMem2 = linxia.memories.find((m) => m.id === 'old-mem-2')!;
      assert.equal(oldMem1.importance, 5);
      assert.equal(oldMem1.embedded, false);
      assert.equal(oldMem1.content, '旧日程记忆');
      assert.equal(oldMem2.type, 'reflection');
      assert.equal(oldMem2.importance, 5);

      // 旧对话迁移：tone 列刚补 → undefined；turn / 印象 / 好感保留
      assert.equal(loaded.conversations.length, 1);
      const conv = loaded.conversations[0];
      assert.equal(conv.id, 'conv-old-1');
      assert.equal(conv.status, 'finished');
      assert.equal(conv.source, 'fallback');
      assert.equal(conv.tone, undefined);
      assert.equal(conv.toneReasons, undefined);
      assert.equal(conv.affinityDelta, 2);
      assert.equal(conv.impressionAToB, '旧印象A');
      assert.equal(conv.impressionBToA, '旧印象B');
      assert.equal(conv.retrievedCount, 3);
      assert.deepEqual(conv.turns.map((t) => t.text), ['旧对话第一句', '旧对话第二句']);

      // 迁移后的库可立即写入新表
      const msg = fullMessage('migrated-msg');
      const pr = makePromise({ id: 'migrated-promise', day: 3, startMinute: 600, endMinute: 660 }) as PromiseRecord;
      storage.saveMessage(msg);
      storage.savePromise(pr);
      storage.close();

      // 重新打开：旧数据 + 新数据都在
      const storage2 = new TownStorage(dbPath);
      const loaded2 = storage2.loadWorld(createInitialAgents(map.places));
      assert.ok(loaded2);
      assert.equal(loaded2.agents.length, 1);
      assert.equal(loaded2.agents[0].memories.length, 2);
      assert.equal(loaded2.conversations.length, 1);
      assert.deepEqual(loaded2.messages, [msg]);
      assert.deepEqual(loaded2.promises, [pr]);
      assert.equal(loaded2.minuteOfDay, 795);
      storage2.close();
    });
  });

  test('旧档 profile 缺少 schedule 时回退到模板作息；旧档 overrideGoal 可恢复', async () => {
    await withDir((dir) => {
      const dbPath = path.join(dir, 'legacy-noschedule.sqlite');
      const raw = new DatabaseSync(dbPath);
      legacySchema(raw);
      raw
        .prepare('INSERT INTO world_meta (id, tick, day, minute_of_day, speed, paused, llm_config_json, updated_at) VALUES (1,?,?,?,?,?,?,?)')
        .run(10, 1, 480, 1, 0, 'not-json', NOW);
      raw
        .prepare(
          `INSERT INTO agents (id, sort_order, name, role, x, y, target_x, target_y, path_json,
            current_place_id, target_place_id, status, current_activity, activity_emoji,
            social_cooldown_until_tick, override_goal_json, profile_json)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          'suqing',
          0,
          '苏晴',
          '自由插画师',
          3,
          4,
          3,
          4,
          '[]',
          'home_oak',
          'home_oak',
          'resting',
          '休息',
          '💤',
          0,
          JSON.stringify({ placeId: 'park', activity: '写生', emoji: '🎨', expiresAtMinute: 3000 }),
          // schedule 缺失、mood 缺失、goal 缺失
          JSON.stringify({ avatarColor: '#ec4899', emoji: '🎨', bio: '旧档插画师', traits: ['温柔'], homeId: 'home_oak' })
        );
      raw.close();

      const templates = createInitialAgents(map.places);
      const storage = new TownStorage(dbPath);
      const loaded = storage.loadWorld(templates)!;
      const suqing = loaded.agents[0];
      // 缺 llm_config_json 的坏 JSON → null（不崩）
      assert.equal(loaded.llmConfig, null);
      // 缺 schedule → 模板作息
      assert.deepEqual(suqing.schedule, templates.find((a) => a.id === 'suqing')!.schedule);
      // 缺 mood → 回退到当前模板居民的五维默认 mood
      assert.deepEqual(suqing.mood, templates.find((a) => a.id === 'suqing')!.mood);
      assert.deepEqual({ ...suqing.mood }, { ...DEFAULT_MOOD });
      // 缺 goal → 模板目标
      assert.deepEqual(suqing.goal, templates.find((a) => a.id === 'suqing')!.goal);
      // 旧 status=resting 原样保留；overrideGoal 恢复
      assert.equal(suqing.status, 'resting');
      assert.deepEqual(suqing.overrideGoal, { placeId: 'park', activity: '写生', emoji: '🎨', expiresAtMinute: 3000 });
      // 旧档 workPlaceIds/interruptSensitivity 缺省回退模板
      assert.deepEqual(suqing.workPlaceIds, templates.find((a) => a.id === 'suqing')!.workPlaceIds);
      storage.close();
    });
  });
});

/* -------------------------------------------------------------------------- */
describe('storage: 消息 / 约定 / 计划 / 对话 / 关系 持久化 reopen', () => {
  test('saveCheckpoint + saveMessage + savePromise + upsertConversation + saveRelationships 全量往返', async () => {
    await withDir((dir) => {
      const dbPath = path.join(dir, 'roundtrip.sqlite');
      const storage = new TownStorage(dbPath);

      const agents = createInitialAgents(map.places);
      const rels: RelationshipEdge[] = createInitialRelationships(agents);
      const linxia = agents.find((a) => a.id === 'linxia')!;
      const suqing = agents.find((a) => a.id === 'suqing')!;

      // 修改 linxia 的持久化字段
      linxia.mood = { energy: 61.5, stress: 42, satiety: 83, social: 58, happiness: 77 };
      linxia.goal = { id: 'goal-custom', title: '自定义目标', detail: '自定义细节' };
      linxia.lastReflectionDay = 2;
      linxia.overrideGoal = { placeId: 'park', activity: '散步', emoji: '🌿', expiresAtMinute: 3 * 1440 + 900 };
      linxia.status = 'walking';
      linxia.x = 9;
      linxia.y = 10;

      const plan: DailyPlan = buildDailyPlan({
        agent: linxia,
        day: 3,
        source: 'fallback',
        summary: '',
        proposed: [],
        promises: [],
        messages: [],
        nowTimeStr: '09:00',
        places,
      });
      linxia.dailyPlan = plan;

      // 两条新记忆：一条反思（带 embedding）、一条普通对话
      const refl: MemoryEntry = {
        id: 'mem-refl-1',
        day: 3,
        timeStr: '21:00',
        type: 'reflection',
        importance: 9,
        content: '今天很有收获，明天继续把绘本画完。',
        embedded: false,
      };
      const normal: MemoryEntry = {
        id: 'mem-conv-1',
        day: 3,
        timeStr: '10:20',
        type: 'conversation',
        importance: 7,
        content: '和苏晴在广场聊了绘本的分镜。',
        partnerName: '苏晴',
        embedded: false,
      };
      linxia.memories.unshift(refl);
      linxia.memories.unshift(normal);
      storage.insertMemory('linxia', refl);
      storage.insertMemory('linxia', normal);
      // 幂等：同 id 再插一次不报错、不增加行数
      storage.insertMemory('linxia', refl);
      storage.saveMemoryEmbedding(refl.id, [3, 4]); // 归一化为 [0.6, 0.8]

      const llmConfig = {
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'fake-model',
        embeddingModel: 'fake-embed',
        maxTokens: 560,
        temperature: 0.75,
        disableThinking: true,
      };
      storage.saveCheckpoint({
        tick: 1234,
        day: 3,
        minuteOfDay: 600,
        speed: 4,
        paused: false,
        llmConfig,
        agents,
      });
      storage.saveRelationships(rels);

      const msg1 = fullMessage('msg-1');
      const msg2 = fullMessage('msg-2', {
        title: '工坊停电',
        kind: 'incident',
        source: 'post',
        targetPlaceId: 'studio',
        targetPlaceName: '创客工坊',
        targetAgentId: undefined,
        targetAgentName: undefined,
        knownBy: [
          { agentId: 'chenmo', agentName: '陈默', learnedDay: 3, learnedTimeStr: '10:10', via: 'poster' },
          { agentId: 'suqing', agentName: '苏晴', learnedDay: 3, learnedTimeStr: '10:20', via: 'gossip', fromAgentId: 'chenmo', fromAgentName: '陈默' },
        ],
        edges: [
          { fromAgentId: 'chenmo', fromAgentName: '陈默', toAgentId: 'suqing', toAgentName: '苏晴', day: 3, timeStr: '10:20' },
        ],
        actions: [],
        importance: 9,
      });
      storage.saveMessage(msg1);
      storage.saveMessage(msg2);

      const p1 = makePromise({ id: 'promise-pending', day: 3, startMinute: 600, endMinute: 660 }) as PromiseRecord;
      const p2 = makePromise({
        id: 'promise-kept',
        day: 2,
        startMinute: 960,
        endMinute: 1020,
        makerId: 'ajie',
        makerName: '阿杰',
        partnerId: 'xunuo',
        partnerName: '许诺',
        placeId: 'bistro',
        placeName: '晚风小酒馆',
        activity: '一起吃晚饭',
        status: 'kept',
        resolvedTimeStr: '17:01',
        sourceConversationId: 'conv-old',
      }) as PromiseRecord;
      storage.savePromise(p1);
      storage.savePromise(p2);

      const conv: ConversationRecord = {
        id: 'conv-3-100',
        day: 3,
        participantIds: ['linxia', 'suqing'],
        participantNames: ['林夏', '苏晴'],
        placeName: '中心银杏广场',
        startTimeStr: '10:00',
        status: 'finished',
        source: 'llm',
        affinityDelta: 2,
        impressionAToB: '温柔又有灵气的室友',
        impressionBToA: '最懂我口味的闺蜜',
        retrievedCount: 5,
        tone: 'warm',
        toneReasons: ['两人是闺蜜', '林夏状态平稳'],
        turns: [
          { speakerId: 'linxia', speakerName: '林夏', text: '苏晴，今天天气真好呀。', timeStr: '10:00' },
          { speakerId: 'suqing', speakerName: '苏晴', text: '是呀，光影特别适合写生。', timeStr: '10:01' },
        ],
      };
      storage.upsertConversation(conv);

      // 写前统计
      const statsBefore = storage.getStats();
      assert.equal(statsBefore.totalMemories, 6 + 2);
      assert.equal(statsBefore.embeddedMemories, 1);
      assert.equal(statsBefore.totalReflections, 1);
      assert.equal(statsBefore.totalConversations, 1);
      assert.ok(statsBefore.dbFile.length > 0);
      assert.equal(storage.loadMessages().length, 2);
      assert.equal(storage.loadPromises().length, 2);

      storage.close();

      // ---------------- reopen ----------------
      const storage2 = new TownStorage(dbPath);
      const templates = createInitialAgents(map.places);
      const loaded = storage2.loadWorld(templates);
      assert.ok(loaded);
      assert.equal(loaded.tick, 1234);
      assert.equal(loaded.day, 3);
      assert.equal(loaded.minuteOfDay, 600);
      assert.equal(loaded.speed, 4);
      assert.equal(loaded.paused, false);
      assert.deepEqual(loaded.llmConfig, llmConfig);
      assert.equal(loaded.agents.length, 6);

      const l2 = loaded.agents.find((a) => a.id === 'linxia')!;
      assert.deepEqual(l2.mood, { energy: 61.5, stress: 42, satiety: 83, social: 58, happiness: 77 });
      assert.deepEqual(l2.goal, { id: 'goal-custom', title: '自定义目标', detail: '自定义细节' });
      assert.deepEqual(l2.dailyPlan, plan);
      assert.equal(l2.lastReflectionDay, 2);
      assert.deepEqual(l2.overrideGoal, { placeId: 'park', activity: '散步', emoji: '🌿', expiresAtMinute: 3 * 1440 + 900 });
      assert.equal(l2.status, 'walking');
      assert.equal(l2.x, 9);
      assert.equal(l2.y, 10);
      // 记忆：新增两条 + 初始一条；嵌入标记/重要性/partner 都恢复
      assert.equal(l2.memories.length, 3);
      const lr = l2.memories.find((m) => m.id === 'mem-refl-1')!;
      assert.equal(lr.embedded, true);
      assert.equal(lr.importance, 9);
      assert.equal(lr.type, 'reflection');
      const ln = l2.memories.find((m) => m.id === 'mem-conv-1')!;
      assert.equal(ln.partnerName, '苏晴');
      assert.equal(ln.embedded, false);
      const li = l2.memories.find((m) => m.id === 'm-init-1')!;
      assert.ok(li, '初始记忆仍在');
      // 其他居民保持默认（未被 linxia 的修改污染）
      const s2 = loaded.agents.find((a) => a.id === 'suqing')!;
      assert.equal(s2.dailyPlan, null);
      assert.equal(s2.goal.title, templates.find((a) => a.id === 'suqing')!.goal.title);
      // 关系
      assert.deepEqual(loaded.relationships, rels);
      // 消息：新到旧，knownBy/edges/actions 原样保留
      // JSON 往返会丢掉值为 undefined 的可选键（targetAgentId/targetAgentName），按 JSON 结果比较
      assert.deepEqual(loaded.messages, JSON.parse(JSON.stringify([msg2, msg1])));
      // 约定：新到旧（未按状态过滤），全部字段保留
      assert.deepEqual(loaded.promises, [p2, p1]);
      // 对话
      assert.equal(loaded.conversations.length, 1);
      assert.deepEqual(loaded.conversations[0], conv);
      assert.equal(loaded.conversations[0].turns.length, 2);
      assert.equal(loaded.conversations[0].tone, 'warm');
      assert.deepEqual(loaded.conversations[0].toneReasons, ['两人是闺蜜', '林夏状态平稳']);

      // 统计与加载一致
      const statsAfter = storage2.getStats();
      assert.equal(statsAfter.totalMemories, 8);
      assert.equal(statsAfter.embeddedMemories, 1);
      assert.equal(statsAfter.totalReflections, 1);
      assert.equal(statsAfter.totalConversations, 1);

      // 用加载回来的 plan 再验一次全天不变量（normalizeDailyPlan 未破坏数据）
      assert.equal(l2.dailyPlan!.day, 3);
      assert.equal(l2.dailyPlan!.items[0].startMinute, 0);
      assert.equal(l2.dailyPlan!.items[l2.dailyPlan!.items.length - 1].endMinute, 1440);

      // ---------------- 更新（upsert）后再次 reopen ----------------
      assert.equal(loaded.messages[1].status, 'active');
      loaded.messages[1].status = 'cold';
      storage2.saveMessage(loaded.messages[1]);
      const pending = loaded.promises.find((p) => p.id === 'promise-pending')!;
      pending.status = 'broken';
      pending.resolvedTimeStr = '11:01';
      storage2.savePromise(pending);
      storage2.close();

      const storage3 = new TownStorage(dbPath);
      const loaded3 = storage3.loadWorld(createInitialAgents(map.places))!;
      assert.equal(loaded3.messages.length, 2, '更新不应产生重复消息行');
      assert.equal(loaded3.messages.find((m) => m.id === 'msg-1')!.status, 'cold');
      assert.equal(loaded3.messages.find((m) => m.id === 'msg-2')!.status, 'active');
      assert.equal(loaded3.promises.length, 2, '更新不应产生重复约定行');
      const pb = loaded3.promises.find((p) => p.id === 'promise-pending')!;
      assert.equal(pb.status, 'broken');
      assert.equal(pb.resolvedTimeStr, '11:01');
      // seq 顺序不变 → 仍为新到旧
      assert.deepEqual(loaded3.messages.map((m) => m.id), ['msg-2', 'msg-1']);
      assert.deepEqual(loaded3.promises.map((p) => p.id), ['promise-kept', 'promise-pending']);
      storage3.close();
    });
  });

  test('limit 参数生效：loadMessages(1) / loadPromises(1) 只回最新一条；loadMessages(0) 为空', async () => {
    await withDir((dir) => {
      const storage = new TownStorage(path.join(dir, 'limits.sqlite'));
      storage.saveMessage(fullMessage('lim-1'));
      storage.saveMessage(fullMessage('lim-2'));
      storage.saveMessage(fullMessage('lim-3'));
      storage.savePromise(makePromise({ id: 'lim-p1', day: 3 }) as PromiseRecord);
      storage.savePromise(makePromise({ id: 'lim-p2', day: 3 }) as PromiseRecord);
      assert.deepEqual(storage.loadMessages().map((m) => m.id), ['lim-3', 'lim-2', 'lim-1']);
      assert.deepEqual(storage.loadMessages(2).map((m) => m.id), ['lim-3', 'lim-2']);
      assert.deepEqual(storage.loadMessages(1).map((m) => m.id), ['lim-3']);
      assert.deepEqual(storage.loadMessages(0), []);
      assert.deepEqual(storage.loadPromises(1).map((p) => p.id), ['lim-p2']);
      assert.deepEqual(storage.loadPromises(0), []);
      storage.close();
    });
  });

  test('坏 JSON / 缺字段的消息与约定行被跳过；缺数组的消息被补成空数组', async () => {
    await withDir((dir) => {
      const dbPath = path.join(dir, 'corrupt.sqlite');
      const storage = new TownStorage(dbPath);
      storage.saveMessage(fullMessage('good-1'));
      storage.savePromise(makePromise({ id: 'good-p1', day: 3 }) as PromiseRecord);
      storage.close();

      const raw = new DatabaseSync(dbPath);
      const insMsg = raw.prepare('INSERT INTO messages (id, data_json, created_at, updated_at) VALUES (?,?,?,?)');
      insMsg.run('bad-json', '{not valid json', NOW, NOW);
      insMsg.run('no-id', JSON.stringify({ title: '缺 id' }), NOW, NOW);
      insMsg.run('id-number', JSON.stringify({ id: 123, title: 'id 不是字符串' }), NOW, NOW);
      insMsg.run(
        'no-arrays',
        JSON.stringify({
          id: 'no-arrays',
          title: '缺数组的旧消息',
          content: '正文',
          kind: 'event',
          source: 'broadcast',
          importance: 5,
          createdAtDay: 2,
          createdAtMinute: 1,
          createdTimeStr: '00:01',
          createdBy: 'player',
          status: 'cold',
        }),
        NOW,
        NOW
      );
      const insPromise = raw.prepare('INSERT INTO promises (id, data_json, created_at, updated_at) VALUES (?,?,?,?)');
      insPromise.run('bad-json', '{oops', NOW, NOW);
      insPromise.run('bad-status', JSON.stringify({ id: 'bad-status', makerId: 'a', makerName: 'A', partnerId: 'b', partnerName: 'B', status: 'maybe' }), NOW, NOW);
      insPromise.run('missing-partner', JSON.stringify({ id: 'missing-partner', makerId: 'a', status: 'pending' }), NOW, NOW);
      insPromise.run('missing-status', JSON.stringify({ id: 'missing-status', makerId: 'a', partnerId: 'b' }), NOW, NOW);
      insPromise.run('ok-raw', JSON.stringify(makePromise({ id: 'ok-raw', day: 2 })), NOW, NOW);
      raw.close();

      const storage2 = new TownStorage(dbPath);
      const msgs = storage2.loadMessages();
      assert.deepEqual(msgs.map((m) => m.id), ['no-arrays', 'good-1']);
      const legacy = msgs[0];
      assert.equal(legacy.status, 'cold');
      assert.deepEqual(legacy.knownBy, []);
      assert.deepEqual(legacy.edges, []);
      assert.deepEqual(legacy.actions, []);
      assert.equal(legacy.title, '缺数组的旧消息');
      assert.equal(msgs[1].knownBy.length, 2);
      assert.equal(msgs[1].edges.length, 1);
      assert.equal(msgs[1].actions.length, 1);

      const promises = storage2.loadPromises();
      assert.deepEqual(promises.map((p) => p.id), ['ok-raw', 'good-p1']);
      assert.equal(promises[0].status, 'pending');
      assert.equal(promises[0].makerId, 'linxia');
      storage2.close();
    });
  });
});

/* -------------------------------------------------------------------------- */
describe('storage: clearAll 清空新旧表并保留可用 schema', () => {
  test('clearAll 后 loadWorld/loadMessages/loadPromises/loadRelationships 全空、stats 归零；可再次写入', async () => {
    await withDir((dir) => {
      const dbPath = path.join(dir, 'clear.sqlite');
      const storage = new TownStorage(dbPath);
      const agents = createInitialAgents(map.places);
      const rels = createInitialRelationships(agents);
      storage.saveCheckpoint({ tick: 99, day: 2, minuteOfDay: 500, speed: 2, paused: false, llmConfig: { baseUrl: 'http://x/v1' } as never, agents });
      storage.saveRelationships(rels);
      storage.saveMessage(fullMessage('clear-msg'));
      storage.savePromise(makePromise({ id: 'clear-promise', day: 2 }) as PromiseRecord);
      storage.upsertConversation({
        id: 'clear-conv',
        day: 2,
        participantIds: ['linxia', 'suqing'],
        participantNames: ['林夏', '苏晴'],
        placeName: '晨光咖啡馆',
        startTimeStr: '08:00',
        status: 'finished',
        source: 'fallback',
        turns: [{ speakerId: 'linxia', speakerName: '林夏', text: '你好', timeStr: '08:00' }],
      });
      storage.insertMemory('linxia', { id: 'clear-mem', day: 2, timeStr: '08:01', type: 'conversation', importance: 5, content: '记忆' });

      assert.ok(storage.loadWorld(createInitialAgents(map.places)));
      assert.equal(storage.loadMessages().length, 1);
      assert.equal(storage.loadPromises().length, 1);
      assert.equal(storage.loadRelationships().length, rels.length);
      assert.ok(storage.getStats().totalMemories > 0);

      storage.clearAll();

      assert.equal(storage.loadWorld(createInitialAgents(map.places)), null);
      assert.deepEqual(storage.loadMessages(), []);
      assert.deepEqual(storage.loadPromises(), []);
      assert.deepEqual(storage.loadRelationships(), []);
      assert.deepEqual(storage.getStats(), {
        dbFile: storage.getStats().dbFile,
        totalMemories: 0,
        embeddedMemories: 0,
        totalReflections: 0,
        totalConversations: 0,
        lastSavedTimeStr: storage.getStats().lastSavedTimeStr,
      });
      storage.close();

      const storage2 = new TownStorage(dbPath);
      assert.equal(storage2.loadWorld(createInitialAgents(map.places)), null);
      assert.deepEqual(storage2.loadMessages(), []);
      assert.deepEqual(storage2.loadPromises(), []);
      assert.deepEqual(storage2.loadRelationships(), []);

      // 清空后仍可重新写入（reset_world 的 seedFreshWorld 路径依赖这一点）
      const nextAgents = createInitialAgents(map.places);
      storage2.saveCheckpoint({ tick: 0, day: 1, minuteOfDay: 480, speed: 1, paused: false, llmConfig: { baseUrl: 'http://x/v1' } as never, agents: nextAgents });
      storage2.saveRelationships(createInitialRelationships(nextAgents));
      storage2.saveMessage(fullMessage('after-clear'));
      storage2.savePromise(makePromise({ id: 'after-clear-p', day: 1 }) as PromiseRecord);
      const reloaded = storage2.loadWorld(createInitialAgents(map.places))!;
      assert.ok(reloaded);
      assert.equal(reloaded.tick, 0);
      assert.equal(reloaded.day, 1);
      assert.equal(reloaded.agents.length, 6);
      assert.equal(storage2.loadMessages().length, 1);
      assert.equal(storage2.loadPromises().length, 1);
      assert.equal(storage2.loadRelationships().length, 30);
      storage2.close();
    });
  });

  test('临时目录隔离：dbPath 文件位于 tmp 目录而非 data/town.sqlite', async () => {
    await withDir((dir) => {
      const dbPath = path.join(dir, 'isolated.sqlite');
      const storage = new TownStorage(dbPath);
      assert.equal(storage.dbPath, dbPath);
      assert.ok(fs.existsSync(dbPath));
      assert.ok(path.resolve(storage.dbPath).startsWith(path.resolve(dir)));
      assert.ok(!path.resolve(storage.dbPath).includes(`${path.sep}data${path.sep}`));
      storage.close();
    });
  });
});

// 类型占位：确保测试文件只依赖公开导出类型（编译期检查，运行时无影响）
export type _StorageTestTypes = [AgentState, DailyPlan, MemoryEntry];
