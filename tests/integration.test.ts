/**
 * Lightweight TownWorld integration smoke, fully offline from the real LLM:
 *  - temp DB under os.tmpdir() (never data/town.sqlite);
 *  - a local 503 server is used as an "LLM unavailable" endpoint;
 *  - a tiny fake OpenAI-compatible server is used only for the known-bug P1 regression;
 *  - the world timer is NOT started in most tests: ticks are driven deterministically via
 *    the private step() (white-box), so no test depends on wall-clock speed.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { TownWorld } from '../src/sim/world.js';
import { buildTownMap } from '../src/sim/map.js';
import { createInitialAgents } from '../src/sim/agents.js';
import type { WorldSnapshot } from '../src/sim/types.js';
import {
  itemsInWindow,
  makeTempDir,
  planInvariantErrors,
  removeTempDir,
  seededRandom,
  sleep,
  waitFor,
} from './helpers.js';

const map = buildTownMap();
const placeIds = map.places.map((p) => p.id);
const templates = createInitialAgents(map.places);
const initialGoalTitles = new Map(templates.map((a) => [a.id, a.goal.title]));

/** Drive one deterministic world tick without starting the real-time timer. */
function drive(world: TownWorld): void {
  (world as unknown as { step: () => void }).step();
}

const agentOf = (snap: WorldSnapshot, id: string) => snap.agents.find((a) => a.id === id)!;

/* -------------------------------------------------------------------------- */
/* Fake / offline HTTP endpoints                                              */
/* -------------------------------------------------------------------------- */

interface LocalServer {
  url: string;
  close: () => Promise<void>;
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('failed to bind local test server');
  return `http://127.0.0.1:${address.port}`;
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** An endpoint that answers every request with 503 → llmQueue.probe(false) reports disconnected. */
async function startOfflineLlm(): Promise<LocalServer> {
  const server = http.createServer((req, res) => {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('offline');
  });
  const origin = await listen(server);
  return { url: `${origin}/v1`, close: () => closeServer(server) };
}

interface FakeLlmOptions {
  delayMs?: number;
  dialogueReply?: string;
  planReply?: string;
}

interface FakeLlm extends LocalServer {
  requests: Array<{ path: string; system: string }>;
}

/**
 * Minimal OpenAI-compatible fake: /models lists one chat model (no embedding model, so
 * embedText stays a no-op), /chat/completions answers plan/dialogue/reflection by prompt type.
 */
async function startFakeLlm(options: FakeLlmOptions = {}): Promise<FakeLlm> {
  const delayMs = options.delayMs ?? 0;
  const planReply = options.planReply ?? 'not json at all';
  const dialogueReply =
    options.dialogueReply ??
    [
      '林夏: 苏晴，今天下午一起去公园写生吗？我正好想找个人帮我看看新画的构图。',
      '苏晴: 好呀，我正想找点光影灵感，公园那排银杏树这个时节应该已经黄了吧。',
      '林夏: 那就今天 08:20 在公园见，一起散步聊聊绘本，别又像上次那样忙到忘了时间。',
      '苏晴: 一言为定，不见不散！我会带上速写本和铅笔，到时候先到长椅那边等你。',
      '摘要: 两人约好今天去公园散步。',
      '好感变化: 2',
      '林夏印象: 温柔有灵气的室友',
      '苏晴印象: 最懂我的闺蜜',
      '约定: 林夏|苏晴|今天|08:20|park|一起散步聊聊绘本',
    ].join('\n');
  const requests: FakeLlm['requests'] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const reqPath = req.url ?? '';
    if (reqPath.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fake-chat' }] }));
      return;
    }
    if (reqPath.endsWith('/chat/completions')) {
      let system = '';
      try {
        const parsed = JSON.parse(body || '{}') as { messages?: Array<{ content?: string }> };
        system = parsed.messages?.[0]?.content ?? '';
      } catch {
        // ignore malformed body
      }
      requests.push({ path: reqPath, system });
      let content = '好的。';
      if (system.includes('叙事与社交演化引擎')) content = dialogueReply;
      else if (system.includes('每日日程规划器')) content = planReply;
      else if (system.includes('内心独白')) {
        content = '洞察1: 今天和邻居聊天很有收获，明天继续把想做的事做好。\n洞察2: 我会记得今天的约定并认真完成。';
      }
      if (delayMs > 0) await sleep(delayMs);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  const origin = await listen(server);
  return { url: `${origin}/v1`, requests, close: () => closeServer(server) };
}

/** Poll until every resident has today's plan and the plan queue is idle. */
async function waitForPlans(world: TownWorld, timeoutMs = 6000): Promise<WorldSnapshot> {
  await waitFor(
    () => {
      const s = world.getSnapshot();
      return (
        s.planningAgentIds.length === 0 &&
        s.agents.every((a) => a.dailyPlan && a.dailyPlan.day === s.day) &&
        s.llmStatus.queueLength === 0 &&
        !s.llmStatus.busy
      );
    },
    'all residents have daily plans and the LLM queue is idle',
    timeoutMs,
    15
  );
  return world.getSnapshot();
}

/* -------------------------------------------------------------------------- */
/* Unhandled rejection tracking for the whole file                            */
/* -------------------------------------------------------------------------- */
const unhandledRejections: unknown[] = [];
process.on('unhandledRejection', (reason) => {
  unhandledRejections.push(reason);
});
after(() => {
  assert.deepEqual(
    unhandledRejections,
    [],
    `出现未处理的 Promise 拒绝: ${unhandledRejections.map((r) => String(r)).join(' | ')}`
  );
});

/* -------------------------------------------------------------------------- */
describe('integration: LLM 不可用时 fallback 计划 → 投石 → 相遇传播 → 补计划 → 约定/行动 → 重启恢复', () => {
  test('离线 LLM 全链路（临时 DB + 手动 tick，确定性）', async () => {
    const dir = makeTempDir('agents-town-world-');
    const dbPath = path.join(dir, 'world.sqlite');
    const offline = await startOfflineLlm();
    let world: TownWorld | null = null;
    let world2: TownWorld | null = null;
    const realRandom = Math.random;
    try {
      const updates: WorldSnapshot[] = [];
      world = new TownWorld((snap) => updates.push(snap), { dbPath });
      assert.equal(world.restoredFromDisk, false);

      // 用离线端点更新配置：probe(false) 只访问该端点，绝不会扫描/连接真实 LM Studio。
      await world.handleCommand({
        type: 'update_llm_config',
        config: { baseUrl: offline.url, model: 'offline-model' },
      });
      const status = world.getSnapshot().llmStatus;
      assert.equal(status.connected, false);
      assert.equal(status.mode, 'mock-fallback');
      assert.ok(status.lastError && status.lastError.length > 0);
      assert.equal(status.activeUrl, offline.url);

      // ---------- 1. 规则兜底计划仍为每位居民生成 ----------
      const sPlans = await waitForPlans(world);
      assert.equal(sPlans.day, 1);
      assert.equal(sPlans.timeStr, '08:00');
      assert.equal(sPlans.agents.length, 6);
      for (const a of sPlans.agents) {
        const plan = a.dailyPlan!;
        assert.ok(plan, `${a.id} 应有 dailyPlan`);
        assert.equal(plan.day, 1, `${a.id} plan.day`);
        assert.equal(plan.source, 'fallback', `${a.id} LLM 不可用 → fallback`);
        assert.deepEqual(planInvariantErrors(plan, placeIds), [], `${a.id} 计划不变量`);
        assert.ok(plan.items.some((it) => it.source === 'goal'), `${a.id} 应含目标项`);
        assert.equal(plan.items.filter((it) => it.source === 'message').length, 0, `${a.id} 无消息项`);
        assert.equal(plan.items.filter((it) => it.source === 'promise').length, 0, `${a.id} 无约定项`);
        assert.ok(plan.summary.length > 0, `${a.id} summary`);
      }

      // ---------- 2. 投石：whisper 给林夏 → 只有林夏初始知情，计划立即补入消息项 ----------
      const whisperContent = '今晚八点银杏广场有露天电影，记得带上毯子';
      await world.handleCommand({
        type: 'inject_message',
        title: '露天电影',
        content: whisperContent,
        kind: 'event',
        mode: 'whisper',
        targetAgentId: 'linxia',
        importance: 9,
      });
      const sInjected = world.getSnapshot();
      assert.equal(sInjected.messages.length, 1);
      const messageId = sInjected.messages[0].id;
      assert.match(messageId, /^msg-1-480-[a-z0-9]+$/);
      const injected = sInjected.messages[0];
      assert.equal(injected.title, '露天电影');
      assert.equal(injected.content, whisperContent);
      assert.equal(injected.kind, 'event');
      assert.equal(injected.source, 'whisper');
      assert.equal(injected.importance, 9);
      assert.equal(injected.status, 'active');
      assert.equal(injected.targetAgentId, 'linxia');
      assert.equal(injected.targetAgentName, '林夏');
      assert.equal(injected.createdBy, 'player');
      assert.deepEqual(injected.knownBy, [
        { agentId: 'linxia', agentName: '林夏', learnedDay: 1, learnedTimeStr: '08:00', via: 'seed' },
      ]);
      assert.deepEqual(injected.edges, []);
      // 规则行动（C）：计划被补入「留意…」项的居民立即得到一条 action；只给知情者
      assert.deepEqual(
        injected.actions.map((a) => ({ agentId: a.agentId, agentName: a.agentName, description: a.description, day: a.day, timeStr: a.timeStr })),
        [
          {
            agentId: 'linxia',
            agentName: '林夏',
            description: '留意「露天电影」，调整今日安排',
            day: 1,
            timeStr: '08:00',
          },
        ]
      );
      assert.ok(
        agentOf(sInjected, 'linxia').memories.some((m) => m.content === '听说「露天电影」后，我调整了今天的安排，打算多留意这件事。'),
        '规则行动应写入知情者记忆'
      );

      const linPlan1 = agentOf(sInjected, 'linxia').dailyPlan!;
      assert.deepEqual(planInvariantErrors(linPlan1, placeIds), []);
      const linMsgs1 = linPlan1.items.filter((it) => it.source === 'message');
      assert.equal(linMsgs1.length, 1);
      assert.equal(linMsgs1[0].messageId, messageId);
      assert.deepEqual([linMsgs1[0].startMinute, linMsgs1[0].endMinute, linMsgs1[0].placeId], [765, 795, 'bakery']);
      assert.equal(linMsgs1[0].emoji, '🎪');
      assert.ok(linMsgs1[0].activity.includes('露天电影'));
      assert.ok(linMsgs1[0].reason.startsWith('听说了活动「露天电影」'));
      // 目标项仍在，且消息项不与任何项重叠
      assert.ok(linPlan1.items.some((it) => it.source === 'goal'));
      assert.deepEqual(itemsInWindow(linPlan1.items, 765, 795).map((it) => it.source), ['message']);
      // 其他居民不知道这条私语 → 计划中没有 msg 项
      for (const id of ['chenmo', 'suqing', 'zhoubo', 'ajie', 'xunuo']) {
        const a = agentOf(sInjected, id);
        assert.equal(a.dailyPlan!.items.some((it) => it.messageId === messageId), false, `${id} 不应有消息项`);
      }

      // ---------- 3. 强制相遇：Math.random=0 → 确定性传播 + fallback 对话/约定 ----------
      Math.random = () => 0;
      await world.handleCommand({ type: 'trigger_chat', agentAId: 'linxia', agentBId: 'suqing' });
      await sleep(40); // 让 embedText(null)/fallback 对话的微任务跑完
      // 后续手动 tick：用 [0.6,0.99] 的确定性随机序列 —— 高于偶遇概率(<=0.42)与 fallback 约定概率(0.22)，
      // 又保持变化，避免 addMemory/消息/对话 id 的随机后缀在同 tick 内碰撞。
      {
        const stepRng = seededRandom(0x5eed);
        Math.random = () => 0.6 + 0.39 * stepRng();
      }

      const sEncounter = world.getSnapshot();
      assert.equal(sEncounter.messages.length, 1);
      const spreadMsg = sEncounter.messages[0];
      assert.equal(spreadMsg.knownBy.length, 2);
      const gossipEntry = spreadMsg.knownBy.find((k) => k.agentId === 'suqing')!;
      assert.deepEqual(gossipEntry, {
        agentId: 'suqing',
        agentName: '苏晴',
        learnedDay: 1,
        learnedTimeStr: '08:00',
        via: 'gossip',
        fromAgentId: 'linxia',
        fromAgentName: '林夏',
      });
      assert.deepEqual(spreadMsg.edges, [
        { fromAgentId: 'linxia', fromAgentName: '林夏', toAgentId: 'suqing', toAgentName: '苏晴', day: 1, timeStr: '08:00' },
      ]);
      // 苏晴的计划也因传播被补入消息项 → 规则行动追加；此时还没有对话行动
      assert.deepEqual(
        spreadMsg.actions.map((a) => [a.agentId, a.description, a.timeStr]),
        [
          ['linxia', '留意「露天电影」，调整今日安排', '08:00'],
          ['suqing', '留意「露天电影」，调整今日安排', '08:00'],
        ],
        '行动只记录给知情者：林夏（初始）+ 苏晴（刚听说）'
      );
      // 传播链只新增 1 条 knownBy + 1 条 edge（单向）
      assert.equal(spreadMsg.knownBy.filter((k) => k.via === 'gossip').length, 1);
      assert.equal(spreadMsg.knownBy.some((k) => k.fromAgentId === 'suqing'), false);

      const sConv = sEncounter.conversations[0];
      assert.ok(sConv);
      assert.equal(sConv.status, 'playing');
      assert.equal(sConv.source, 'fallback');
      assert.equal(sConv.turns.length, 0);
      assert.deepEqual(sConv.participantIds, ['linxia', 'suqing']);
      assert.deepEqual(sConv.participantNames, ['林夏', '苏晴']);
      assert.equal(sConv.tone, 'warm');
      for (const id of ['linxia', 'suqing']) {
        const a = agentOf(sEncounter, id);
        assert.equal(a.status, 'conversing');
        assert.equal(a.conversationId, sConv.id);
      }
      // 苏晴在相遇当下获知消息，计划即时补入 message 项（不与目标/消息重叠）
      const suPlan = agentOf(sEncounter, 'suqing').dailyPlan!;
      assert.deepEqual(planInvariantErrors(suPlan, placeIds), []);
      const suMsgs = suPlan.items.filter((it) => it.source === 'message');
      assert.equal(suMsgs.length, 1);
      assert.equal(suMsgs[0].messageId, messageId);
      assert.deepEqual([suMsgs[0].startMinute, suMsgs[0].endMinute, suMsgs[0].placeId], [525, 555, 'bakery']);
      assert.ok(suPlan.items.some((it) => it.source === 'goal'));
      assert.deepEqual(itemsInWindow(suPlan.items, 525, 555).map((it) => it.source), ['message']);
      // 林夏的计划在传播后仍合法，仍只有 1 条消息项
      const linPlan2 = agentOf(sEncounter, 'linxia').dailyPlan!;
      assert.deepEqual(planInvariantErrors(linPlan2, placeIds), []);
      assert.equal(linPlan2.items.filter((it) => it.source === 'message').length, 1);
      assert.equal(linPlan2.items.some((it) => it.source === 'promise'), false);
      assert.equal(suPlan.items.some((it) => it.source === 'promise'), false);
      assert.equal(sEncounter.promises.length, 0, 'fallback 对话里的约定要等播放结束才落库');
      assert.equal(sEncounter.tick, 0);
      assert.equal(sEncounter.timeStr, '08:00');

      // ---------- 4. 手动推进 tick：播放 4 句对话 → 结束 → 行动 + 约定 + 关系/记忆 ----------
      for (let i = 0; i < 40; i++) {
        drive(world);
        await sleep(0);
        const c = world.getSnapshot().conversations.find((x) => x.id === sConv.id);
        if (c && c.status === 'finished') break;
      }
      const sDone = world.getSnapshot();
      const convDone = sDone.conversations.find((c) => c.id === sConv.id)!;
      assert.equal(convDone.status, 'finished');
      assert.equal(convDone.source, 'fallback');
      assert.equal(convDone.turns.length, 4);
      assert.deepEqual(convDone.turns.map((t) => t.speakerId), ['linxia', 'suqing', 'linxia', 'suqing']);
      assert.equal(convDone.affinityDelta, 1);
      assert.equal(convDone.impressionAToB, '温柔又有灵气的室友，每次看她画速写都很治愈');
      assert.equal(convDone.impressionBToA, '最懂我口味的闺蜜，她冲的日晒手冲无可替代');
      assert.equal(convDone.tone, 'warm');
      assert.ok((convDone.retrievedCount ?? 0) >= 1);
      assert.equal(sDone.tick, 17, '最快 17 tick 播放完毕（nextTurnAtTick=+1 然后每 4 tick 一句）');
      assert.equal(sDone.timeStr, '08:17');
      assert.equal(sDone.conversations.length, 1, 'Math.random=0.99 期间不应触发额外偶遇');

      // 对话结束：双方退出 conversing，不卡状态；广播/后续 tick 仍正常
      for (const id of ['linxia', 'suqing']) {
        const a = agentOf(sDone, id);
        assert.notEqual(a.status, 'conversing');
        assert.notEqual(a.status, 'reflecting');
        assert.equal(a.conversationId, null);
        assert.equal(a.socialCooldownUntilTick, 17 + 38);
        assert.ok(a.status === 'walking' || a.status === 'working', `status=${a.status}`);
      }

      // 行动：fallback 对话在 gossip 之上生成 1 条“行动”，结束时写给听者（苏晴）
      const doneMsg = sDone.messages[0];
      assert.equal(doneMsg.status, 'active');
      assert.equal(doneMsg.knownBy.length, 2);
      assert.equal(doneMsg.edges.length, 1);
      assert.deepEqual(
        doneMsg.actions.map((a) => ({ agentId: a.agentId, agentName: a.agentName, description: a.description, day: a.day, timeStr: a.timeStr })),
        [
          { agentId: 'linxia', agentName: '林夏', description: '留意「露天电影」，调整今日安排', day: 1, timeStr: '08:00' },
          { agentId: 'suqing', agentName: '苏晴', description: '留意「露天电影」，调整今日安排', day: 1, timeStr: '08:00' },
          {
            agentId: 'suqing',
            agentName: '苏晴',
            description: '留意「露天电影」的后续，也讲给邻居听',
            day: 1,
            timeStr: '08:17',
          },
        ]
      );
      const suDone = agentOf(sDone, 'suqing');
      assert.ok(
        suDone.memories.some((m) => m.content === '关于「露天电影」，我打算留意「露天电影」的后续，也讲给邻居听。'),
        '行动应写入居民记忆'
      );
      assert.ok(
        suDone.memories.some((m) => m.content === '听说「露天电影」后，我调整了今天的安排，打算多留意这件事。'),
        '计划调整规则行动也应写入苏晴记忆'
      );

      // 约定：fallback 规则在 warm + 密友 + 20:00 前生成“明天 16:00 公园”，播放结束时落库
      assert.equal(sDone.promises.length, 1);
      const promise = sDone.promises[0];
      assert.match(promise.id, /^promise-1-17-[a-z0-9]+$/);
      assert.deepEqual(
        {
          makerId: promise.makerId,
          makerName: promise.makerName,
          partnerId: promise.partnerId,
          partnerName: promise.partnerName,
          day: promise.day,
          startMinute: promise.startMinute,
          endMinute: promise.endMinute,
          placeId: promise.placeId,
          placeName: promise.placeName,
          activity: promise.activity,
          status: promise.status,
          createdDay: promise.createdDay,
          createdTimeStr: promise.createdTimeStr,
          sourceConversationId: promise.sourceConversationId,
        },
        {
          makerId: 'linxia',
          makerName: '林夏',
          partnerId: 'suqing',
          partnerName: '苏晴',
          day: 2,
          startMinute: 960,
          endMinute: 1020,
          placeId: 'park',
          placeName: '中心银杏广场',
          activity: '一起散步聊聊近况',
          status: 'pending',
          createdDay: 1,
          createdTimeStr: '08:17',
          sourceConversationId: sConv.id,
        }
      );
      // 约定是明天的 → 今天的计划不应出现 promise 项，且计划仍合法
      const linEnd = agentOf(sDone, 'linxia').dailyPlan!;
      const suEnd = agentOf(sDone, 'suqing').dailyPlan!;
      for (const plan of [linEnd, suEnd]) {
        assert.equal(plan.day, 1);
        assert.deepEqual(planInvariantErrors(plan, placeIds), []);
        assert.equal(plan.items.some((it) => it.source === 'promise'), false);
        assert.equal(plan.items.filter((it) => it.source === 'message').length, 1);
      }
      // 双方都新增“约好了”记忆
      for (const [id, otherName] of [
        ['linxia', '苏晴'],
        ['suqing', '林夏'],
      ] as const) {
        const a = agentOf(sDone, id);
        assert.ok(
          a.memories.some(
            (m) => m.content.startsWith(`和${otherName}约好了：明天 16:00 在中心银杏广场一起散步聊聊近况`)
          ),
          `${id} 应有约定记忆`
        );
      }

      // 关系：对话 +1 好感，双方互评更新、互动计数 +1
      const relAB = sDone.relationships.find((r) => r.fromId === 'linxia' && r.toId === 'suqing')!;
      const relBA = sDone.relationships.find((r) => r.fromId === 'suqing' && r.toId === 'linxia')!;
      assert.equal(relAB.interactionCount, 1);
      assert.equal(relBA.interactionCount, 1);
      assert.equal(relAB.affinity, 88 + 1);
      assert.equal(relBA.affinity, 88 + 1);
      assert.equal(relAB.lastDelta, 1);
      assert.equal(relAB.updatedTimeStr, '08:17');
      // onUpdate 被调用过（计划生成/注入/触发对话都在 tick 0 时触发回调）。
      // 注：手动 drive() 只调用私有 step()，不会走 scheduleNextTick 里的 onUpdate；
      // 真实定时器路径每 tick 都会 onUpdate，由 live/既有 e2e 覆盖。
      assert.ok(updates.length >= 3, `onUpdate 次数=${updates.length}`);
      assert.equal(updates[updates.length - 1].tick, 0);

      // ---------- 5. shutdown → 同库重启恢复（不调用 start/probe 真实端点） ----------
      world.shutdown();
      world = null;
      world2 = new TownWorld(() => {}, { dbPath });
      assert.equal(world2.restoredFromDisk, true);
      const r = world2.getSnapshot();
      assert.equal(r.day, 1);
      assert.equal(r.tick, 17);
      assert.equal(r.minuteOfDay, 497);
      assert.equal(r.timeStr, '08:17');
      assert.equal(r.messages.length, 1);
      const rmsg = r.messages[0];
      assert.equal(rmsg.id, messageId);
      assert.equal(rmsg.status, 'active');
      assert.equal(rmsg.knownBy.length, 2);
      assert.equal(rmsg.edges.length, 1);
      assert.equal(rmsg.actions.length, 3);
      assert.deepEqual(rmsg.actions.map((a) => [a.agentId, a.description]), [
        ['linxia', '留意「露天电影」，调整今日安排'],
        ['suqing', '留意「露天电影」，调整今日安排'],
        ['suqing', '留意「露天电影」的后续，也讲给邻居听'],
      ]);
      assert.equal(r.promises.length, 1);
      assert.equal(r.promises[0].status, 'pending');
      assert.equal(r.promises[0].sourceConversationId, sConv.id);
      assert.equal(r.promises[0].day, 2);
      const rconv = r.conversations.find((c) => c.id === sConv.id)!;
      assert.ok(rconv, '重启后对话应恢复');
      assert.equal(rconv.status, 'finished');
      assert.equal(rconv.turns.length, 4);
      assert.equal(rconv.tone, 'warm');
      // 本次 warm 无 tension 原因：toneReasons=[] 存成空串，加载时按“无”归一为 undefined
      assert.equal(rconv.toneReasons, undefined);
      for (const id of ['linxia', 'suqing']) {
        const a = agentOf(r, id);
        assert.ok(a.dailyPlan, `${id} 计划应随档恢复`);
        assert.equal(a.dailyPlan!.day, 1);
        assert.deepEqual(planInvariantErrors(a.dailyPlan, placeIds), []);
        assert.ok(a.dailyPlan!.items.some((it) => it.messageId === messageId), `${id} 计划中的消息项应恢复`);
        assert.ok(a.memories.some((m) => m.content.includes('约好了')), `${id} 约定记忆应恢复`);
      }
      const rsu = agentOf(r, 'suqing');
      assert.ok(rsu.memories.some((m) => m.content.startsWith('关于「露天电影」')));
      world2.shutdown();
      world2 = null;
    } finally {
      Math.random = realRandom;
      if (world) world.shutdown();
      if (world2) world2.shutdown();
      await offline.close();
      removeTempDir(dir);
    }
  });
});

/* -------------------------------------------------------------------------- */
describe('integration: reset_world 与 shutdown 的边界', () => {
  test('reset_world 清空消息/约定/对话/关系并重建 08:00 新世界，旧数据不残留', async () => {
    const dir = makeTempDir('agents-town-reset-');
    const dbPath = path.join(dir, 'reset.sqlite');
    const offline = await startOfflineLlm();
    let world: TownWorld | null = null;
    try {
      world = new TownWorld(() => {}, { dbPath });
      await world.handleCommand({
        type: 'update_llm_config',
        config: { baseUrl: offline.url, model: 'offline-model' },
      });
      await waitForPlans(world);

      // 制造一些状态：投石、推进 tick、改关系
      await world.handleCommand({
        type: 'inject_message',
        title: '工坊停电',
        content: '创客工坊明天上午停电检修，请各位居民提前安排。',
        kind: 'incident',
        mode: 'broadcast',
        importance: 9,
      });
      for (let i = 0; i < 6; i++) drive(world);
      const before = world.getSnapshot();
      assert.equal(before.messages.length, 1);
      assert.equal(before.messages[0].knownBy.length, 6, 'broadcast 全员初始知情');
      assert.equal(before.tick, 6);
      assert.ok(before.agents.every((a) => a.dailyPlan!.items.some((it) => it.messageId === before.messages[0].id)));
      assert.equal(world.storage.loadMessages().length, 1);

      await world.handleCommand({ type: 'reset_world' });
      // reset 会重置时间并重新排队计划；等 fallback 计划生成
      await waitFor(
        () => {
          const s = world!.getSnapshot();
          return s.planningAgentIds.length === 0 && s.agents.every((a) => a.dailyPlan && a.dailyPlan.day === 1);
        },
        'reset world fallback plans ready',
        5000,
        10
      );
      const after = world.getSnapshot();
      // reset 会重新 scheduleNextTick（650ms 定时器）；等待计划通常 <100ms，但允许机器慢时走几个 tick
      assert.ok(after.tick <= 8, `reset 后 tick 应回到 0 附近: ${after.tick}`);
      assert.equal(after.day, 1);
      assert.equal(after.timeStr, `08:${String(after.tick).padStart(2, '0')}`);
      assert.deepEqual(after.messages, []);
      assert.deepEqual(after.promises, []);
      assert.equal(after.conversations.length, 0);
      assert.equal(after.agents.length, 6);
      for (const a of after.agents) {
        assert.equal(a.dailyPlan!.day, 1);
        assert.equal(a.dailyPlan!.source, 'fallback');
        assert.deepEqual(planInvariantErrors(a.dailyPlan, placeIds), []);
        assert.equal(a.dailyPlan!.items.some((it) => it.source === 'message'), false);
        assert.equal(a.dailyPlan!.items.some((it) => it.source === 'promise'), false);
        assert.equal(a.goal.title, initialGoalTitles.get(a.id), `${a.id} goal 应回到初始`);
        // 来自 reset 前世界的消息不应残留在计划/记忆中
        assert.equal(a.memories.some((m) => m.content.includes('工坊停电')), false, `${a.id} 旧消息记忆应清空`);
        assert.ok(a.memories.length >= 1, `${a.id} 应恢复初始记忆`);
      }
      // 关系回到初始（30 条、无互动记录）；seedFreshWorld 会立即把初始关系写回磁盘
      assert.equal(after.relationships.length, 30);
      assert.ok(after.relationships.every((rel) => rel.interactionCount === 0 && rel.lastDelta === 0));
      assert.equal(world.storage.loadRelationships().length, 30);
      assert.ok(world.storage.loadRelationships().every((rel) => rel.interactionCount === 0 && rel.lastDelta === 0));
      // 新表同样被清空（磁盘层面）
      assert.deepEqual(world.storage.loadMessages(), []);
      assert.deepEqual(world.storage.loadPromises(), []);
      assert.equal(world.storage.loadWorld(createInitialAgents(map.places))?.messages.length, 0);

      world.shutdown();
      world = null;
      // 重启：reset 后的世界而不是旧世界
      const world2 = new TownWorld(() => {}, { dbPath });
      const reloaded = world2.getSnapshot();
      assert.equal(reloaded.day, 1);
      assert.ok(reloaded.tick <= 8);
      assert.deepEqual(reloaded.messages, []);
      assert.deepEqual(reloaded.promises, []);
      assert.equal(reloaded.conversations.length, 0);
      world2.shutdown();
    } finally {
      if (world) world.shutdown();
      await offline.close();
      removeTempDir(dir);
    }
  });

  test('shutdown 在计划任务尚未全部完成时调用：不抛错、不产生未处理拒绝', async () => {
    const dir = makeTempDir('agents-town-shutdown-');
    const dbPath = path.join(dir, 'shutdown.sqlite');
    const offline = await startOfflineLlm();
    try {
      const world = new TownWorld(() => {}, { dbPath });
      await world.handleCommand({
        type: 'update_llm_config',
        config: { baseUrl: offline.url, model: 'offline-model' },
      });
      // 不等待 ensureTodayPlans 的微任务全部完成，立刻 shutdown（epoch 守卫应吞掉迟到回调）
      world.shutdown();
      // 重复 shutdown 也不应抛错
      assert.doesNotThrow(() => world.shutdown());
      await sleep(60);
      assert.deepEqual(unhandledRejections, []);
    } finally {
      await offline.close();
      removeTempDir(dir);
    }
  });
});

/* -------------------------------------------------------------------------- */
describe('integration: 今天近时约定不应被静默丢弃（QA P1 回归）', () => {
  // 历史 bug（已修复，本用例为回归）：解析用 requestMinute，materializePromise 曾用播放结束时的
  // minuteOfDay 再校验 startMinute < minuteOfDay + 3。08:00 的对话里“今天 08:20”，只要 LLM 期间世界走了 1 tick，
  // 结束于 08:18 → 08:20 仍有余量却被丢弃：promises=[]，但对话文本与“约好了”记忆都已写入。
  // 现语义（与 backend-dev 确认）：materializePromise 用对话开始时的 requestDay/requestMinute 做绝对分钟校验
  // （startAbs >= requestAbs + 20），today lead 仍为 20；播放到 08:18 结束后仍应落库，随后按 presence 正常结算。
  test('LLM 期间走 1 tick：08:00 对话中约定的“今天 08:20” 仍应落库并写入双方计划', async () => {
      const dir = makeTempDir('agents-town-p1-');
      const dbPath = path.join(dir, 'p1.sqlite');
      const fake = await startFakeLlm({ delayMs: 300 });
      const realRandom = Math.random;
      let world: TownWorld | null = null;
      try {
        world = new TownWorld(() => {}, { dbPath });
        await world.handleCommand({
          type: 'update_llm_config',
          config: { baseUrl: fake.url, model: 'fake-chat' },
        });
        assert.equal(world.getSnapshot().llmStatus.connected, true);
        assert.equal(world.getSnapshot().llmStatus.embeddingReady, false);
        const sReady = await waitForPlans(world, 10000);
        assert.equal(sReady.timeStr, '08:00');
        assert.equal(sReady.agents.every((a) => a.dailyPlan!.source === 'fallback'), true);

        // 防止手动 tick 时触发随机偶遇；用变化序列避免同 tick 的记忆/约定 id 随机后缀碰撞
        {
          const stepRng = seededRandom(0xbeef);
          Math.random = () => 0.6 + 0.39 * stepRng();
        }
        await world.handleCommand({ type: 'trigger_chat', agentAId: 'linxia', agentBId: 'suqing' });
        // 对话 LLM 调用（300ms）期间，世界正常推进 1 个 tick（speed=1 下 LLM 稍慢即会发生）
        drive(world);
        assert.equal(world.getSnapshot().timeStr, '08:01');
        await sleep(400); // 等 fake LLM 回复 + 对话开始播放

        const sPlaying = world.getSnapshot();
        const conv = sPlaying.conversations.find((c) => c.id.startsWith('conv-1-0-linxia-suqing-'))!;
        assert.ok(conv, '应开始 linxia+suqing 的对话');
        assert.equal(conv.source, 'llm');
        assert.equal(conv.status, 'playing');

        // 推进到对话结束（08:18；08:20 仍还有 2 分钟，并未过期）
        for (let i = 0; i < 40; i++) {
          drive(world);
          await sleep(0);
          const c = world.getSnapshot().conversations.find((x) => x.id === conv.id);
          if (c && c.status === 'finished') break;
        }
        const sDone = world.getSnapshot();
        assert.equal(sDone.timeStr, '08:18');
        assert.equal(sDone.conversations.find((c) => c.id === conv.id)!.status, 'finished');

        // 对话里确实说了“今天 08:20 在公园见”，且双方已有“约好了”记忆
        assert.ok(sDone.conversations.find((c) => c.id === conv.id)!.turns.some((t) => t.text.includes('08:20')));
        for (const id of ['linxia', 'suqing']) {
          assert.ok(
            agentOf(sDone, id).memories.some((m) => m.content.includes('约好了')),
            `${id} 应有“约好了”记忆（当前 bug 下会出现对话/记忆说约好、promises 却为空）`
          );
        }
        const promise = sDone.promises.find((p) => p.startMinute === 500);
        assert.ok(promise, `今天 08:20 的约定不应静默丢失；当前 promises=${JSON.stringify(sDone.promises)}`);
        assert.deepEqual(
          [promise.day, promise.startMinute, promise.endMinute, promise.placeId, promise.makerId, promise.partnerId, promise.status],
          [1, 500, 560, 'park', 'linxia', 'suqing', 'pending']
        );
        // 约定写入双方当天计划，计划保持全天合法
        for (const id of ['linxia', 'suqing']) {
          const plan = agentOf(sDone, id).dailyPlan!;
          assert.deepEqual(planInvariantErrors(plan, placeIds), []);
          const pItems = plan.items.filter((it) => it.promiseId === promise.id);
          assert.equal(pItems.length, 1, `${id} plan 应有 1 条该约定`);
          assert.deepEqual([pItems[0].startMinute, pItems[0].endMinute, pItems[0].placeId], [500, 560, 'park']);
        }
      } finally {
        Math.random = realRandom;
        if (world) world.shutdown();
        await fake.close();
        removeTempDir(dir);
      }
  });
});
