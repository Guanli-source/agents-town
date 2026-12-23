/**
 * Regression tests for the consistency hardening added during QA (A/B/C):
 *  A) 传播一致：对话必须由传播者亲口提到被记录为 gossip 的消息；LLM 漏提 → 队列内重试 1 次 → 仍漏 → fallback 模板整段替换；
 *  B) 约定 grounding：4 句台词没有依据的 `约定:` 行被丢弃；
 *  C) 行动链规则兜底：计划补丁 / 约定标题匹配，只给知情者、去重。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {
  buildPlanAdjustmentAction,
  buildPromiseMessageActions,
  dialogueMentionsGossip,
  extractMessageKeywords,
  extractTitleKeywords,
  textMentionsMessage,
} from '../src/sim/gossip.js';
import {
  extractPromiseActivityKeywords,
  isPromiseGroundedInDialogue,
} from '../src/sim/planning.js';
import { TownWorld } from '../src/sim/world.js';
import { buildTownMap } from '../src/sim/map.js';
import { TownStorage } from '../src/sim/storage.js';
import { createInitialAgents } from '../src/sim/agents.js';
import { buildDailyPlan } from '../src/sim/planning.js';
import type { TownMessage } from '../src/sim/types.js';
import { makePromise, makeTempDir, planInvariantErrors, removeTempDir, seededRandom, sleep, waitFor } from './helpers.js';

const map = buildTownMap();
const placeIds = map.places.map((p) => p.id);

function msg(overrides: Partial<TownMessage> & { id: string }): TownMessage {
  return {
    title: '秋季市集',
    content: '下周末银杏广场要举办秋季市集，欢迎大家来摆摊和品尝新品。',
    kind: 'event',
    source: 'whisper',
    importance: 8,
    createdAtDay: 1,
    createdAtMinute: 480,
    createdTimeStr: '08:00',
    createdBy: 'player',
    knownBy: [],
    edges: [],
    actions: [],
    status: 'active',
    ...overrides,
  };
}

const know = (agentId: string, agentName: string): TownMessage['knownBy'][number] => ({
  agentId,
  agentName,
  learnedDay: 1,
  learnedTimeStr: '08:00',
  via: 'seed',
});

/* ========================================================================== */
describe('fixes A: 传播提及一致性（纯函数）', () => {
  const market = msg({ id: 'm-market' });
  const outage = msg({
    id: 'm-outage',
    title: '工坊停电',
    content: '创客工坊明天上午停电检修，请各位居民提前安排。',
    kind: 'incident',
  });

  test('extractTitleKeywords / extractMessageKeywords：标题与正文的显著词被提取', () => {
    const keys = extractTitleKeywords('秋季市集');
    assert.ok(keys.includes('秋季市集'));
    assert.ok(keys.includes('市集'));
    assert.ok(keys.includes('秋季'));
    // 长关键词优先
    assert.ok(keys.indexOf('秋季市集') < keys.indexOf('市集'));

    const all = extractMessageKeywords(market);
    for (const k of ['秋季市集', '市集', '银杏', '摆摊', '品尝']) {
      assert.ok(all.includes(k), `消息关键词应包含 ${k}: ${JSON.stringify(all)}`);
    }
    // 单字/空标题不产生关键词
    assert.deepEqual(extractTitleKeywords(''), []);
    assert.deepEqual(extractTitleKeywords('市'), []);
  });

  test('textMentionsMessage：标题/内容关键词命中；无关闲聊不命中', () => {
    assert.equal(textMentionsMessage('听说周末有秋季市集，一起去摆摊吧', market), true);
    assert.equal(textMentionsMessage('银杏广场要办市集了', market), true);
    assert.equal(textMentionsMessage('明天上午停电检修，工坊要关门', outage), true);
    assert.equal(textMentionsMessage('今天天气真不错，我们各自忙完再聊。', market), false);
    assert.equal(textMentionsMessage('', market), false);
    assert.equal(textMentionsMessage('   ', market), false);
    assert.equal(textMentionsMessage('随便说点什么', msg({ id: 'empty', title: '', content: '' })), false);
  });

  test('dialogueMentionsGossip：必须由传播者(fromId)亲口提到；只有听者提到不算', () => {
    const turnsSpreader = [
      { speakerId: 'linxia', text: '苏晴，你听说了吗？周末有秋季市集！' },
      { speakerId: 'suqing', text: '真的吗？我还不知道呢。' },
    ];
    assert.equal(dialogueMentionsGossip(turnsSpreader, market, 'linxia'), true);
    assert.equal(dialogueMentionsGossip(turnsSpreader, market), true, '不传 fromId 时任一人提及即可');
    assert.equal(dialogueMentionsGossip(turnsSpreader, market, 'suqing'), false, '传播者是苏晴但只有林夏提到');

    const turnsListenerOnly = [
      { speakerId: 'linxia', text: '今天天气真不错呀。' },
      { speakerId: 'suqing', text: '是呀，听说周末有秋季市集，要去看看吗？' },
    ];
    assert.equal(dialogueMentionsGossip(turnsListenerOnly, market, 'linxia'), false);
    assert.equal(dialogueMentionsGossip(turnsListenerOnly, market, 'suqing'), true);

    const turnsNone = [
      { speakerId: 'linxia', text: '今天天气真不错呀。' },
      { speakerId: 'suqing', text: '是呀，我们各自忙完再聊。' },
    ];
    assert.equal(dialogueMentionsGossip(turnsNone, market, 'linxia'), false);
    assert.equal(dialogueMentionsGossip(turnsNone, market), false);
    assert.equal(dialogueMentionsGossip([], market), false);
    assert.equal(dialogueMentionsGossip([], market, 'linxia'), false);
    // 同一句里既有传播者又有听者：能识别传播者那句
    const mixed = [
      { speakerId: 'linxia', text: '你听说了吗，创客工坊明天停电检修。' },
      { speakerId: 'suqing', text: '听说了，工坊停电确实麻烦。' },
    ];
    assert.equal(dialogueMentionsGossip(mixed, outage, 'linxia'), true);
    assert.equal(dialogueMentionsGossip(mixed, outage, 'suqing'), true);
  });
});

/* ========================================================================== */
describe('fixes B: 约定 grounding（纯函数）', () => {
  test('extractPromiseActivityKeywords：提取活动显著词，过滤“一起/聊聊”等泛词', () => {
    const keys = extractPromiseActivityKeywords('一起散步聊聊绘本');
    assert.ok(keys.includes('散步'), JSON.stringify(keys));
    assert.ok(keys.includes('绘本'), JSON.stringify(keys));
    assert.ok(!keys.includes('一起'));
    assert.ok(!keys.includes('聊聊'));
    const marketKeys = extractPromiseActivityKeywords('去秋季市集摆摊');
    assert.ok(marketKeys.includes('秋季市集'), JSON.stringify(marketKeys));
    assert.ok(marketKeys.includes('市集'), JSON.stringify(marketKeys));
    assert.deepEqual(extractPromiseActivityKeywords(''), []);
    assert.deepEqual(extractPromiseActivityKeywords('一起'), []);
  });

  test('活动关键词命中 → grounded', () => {
    assert.equal(
      isPromiseGroundedInDialogue([{ text: '那就今天 08:20 在公园见，一起散步聊聊绘本。' }], { activity: '一起散步聊聊绘本' }),
      true
    );
    assert.equal(
      isPromiseGroundedInDialogue([{ text: '说真的，我打算去秋季市集摆摊。' }], { activity: '去秋季市集摆摊' }),
      true
    );
  });

  test('强约定线索 → grounded（即使没提活动关键词）', () => {
    for (const text of ['那就说好了，明天见。', '一言为定，不见不散！', '行，到时候见面再聊。', '我答应你。', '记得来工坊找我。']) {
      assert.equal(isPromiseGroundedInDialogue([{ text }], { activity: '去市集摆摊' }), true, text);
    }
  });

  test('时间线索 + 软线索 → grounded；只有时间线索或只有软线索 → 不 grounded', () => {
    assert.equal(isPromiseGroundedInDialogue([{ text: '明天下午一起过去吧。' }], { activity: '去看画稿' }), true);
    assert.equal(isPromiseGroundedInDialogue([{ text: '今天天气真好，下午也有空。' }], { activity: '去看画稿' }), false, '只有时间');
    assert.equal(isPromiseGroundedInDialogue([{ text: '我们一起去吧。' }], { activity: '去看画稿' }), false, '只有软线索');
  });

  test('clash / 无关台词 + 凭空约定 → 拒绝；空台词 → 拒绝', () => {
    const clashTurns = [
      { text: '又是你？我正忙着，你非要现在来说这个吗！' },
      { text: '我说两句怎么了？你每次都这种态度！' },
      { text: '你根本没听我说完，别再来烦我了。' },
      { text: '随便你，我也懒得跟你吵！' },
    ];
    assert.equal(isPromiseGroundedInDialogue(clashTurns, { activity: '去秋季市集摆摊' }), false);
    assert.equal(isPromiseGroundedInDialogue(clashTurns, { activity: '去市集摆摊' }), false);
    const soupTurns = [
      { text: '今天的浓汤味道真不错。' },
      { text: '是呀，我还在忙写文章的事。' },
      { text: '那你先忙，我不打扰了。' },
      { text: '嗯，回头再说。' },
    ];
    assert.equal(isPromiseGroundedInDialogue(soupTurns, { activity: '去秋季市集摆摊' }), false);
    assert.equal(isPromiseGroundedInDialogue([], { activity: '去市集摆摊' }), false);
    assert.equal(isPromiseGroundedInDialogue([{ text: '   ' }], { activity: '去市集摆摊' }), false);
  });
});

/* ========================================================================== */
describe('fixes C: 行动链规则兜底（纯函数）', () => {
  test('buildPlanAdjustmentAction：固定描述“留意「标题前12字」，调整今日安排”', () => {
    assert.deepEqual(buildPlanAdjustmentAction({ id: 'm1', title: '秋季市集' }, { id: 'linxia', name: '林夏' }), {
      messageId: 'm1',
      agentId: 'linxia',
      agentName: '林夏',
      description: '留意「秋季市集」，调整今日安排',
    });
    const long = buildPlanAdjustmentAction(
      { id: 'm2', title: '这是一个非常非常长的消息标题呀' },
      { id: 'suqing', name: '苏晴' }
    );
    // 标题先裁到 12 code points（11 字 + …）
    assert.equal(long.description, '留意「这是一个非常非常长的消…」，调整今日安排');
  });

  test('buildPromiseMessageActions：活动提及消息标题/关键词时，只给知情的参与双方，各一条', () => {
    const market = msg({
      id: 'm-market',
      title: '秋季市集',
      knownBy: [know('linxia', '林夏'), know('suqing', '苏晴')],
    });
    const promise = {
      makerId: 'linxia',
      makerName: '林夏',
      partnerId: 'suqing',
      partnerName: '苏晴',
      activity: '去秋季市集摆摊',
    };
    const actions = buildPromiseMessageActions(promise, [market]);
    assert.deepEqual(actions, [
      { messageId: 'm-market', agentId: 'linxia', agentName: '林夏', description: '决定去秋季市集摆摊' },
      { messageId: 'm-market', agentId: 'suqing', agentName: '苏晴', description: '决定去秋季市集摆摊' },
    ]);
    // 活动以“去”开头时不重复“去”；不以“去”开头时补“去”
    assert.equal(buildPromiseMessageActions({ ...promise, activity: '秋季市集摆摊' }, [market])[0].description, '决定去秋季市集摆摊');
    // 活动用短关键词“市集”也能匹配标题“秋季市集”
    const short = buildPromiseMessageActions({ ...promise, activity: '去市集摆摊' }, [market]);
    assert.equal(short.length, 2);
    assert.equal(short[0].description, '决定去市集摆摊');
  });

  test('buildPromiseMessageActions：不知道消息的一方/不相关消息/空活动 不产生 action', () => {
    const onlyLinxiaKnows = msg({
      id: 'm-market',
      title: '秋季市集',
      knownBy: [know('linxia', '林夏')],
    });
    const promise = {
      makerId: 'linxia',
      makerName: '林夏',
      partnerId: 'suqing',
      partnerName: '苏晴',
      activity: '去秋季市集摆摊',
    };
    const actions = buildPromiseMessageActions(promise, [onlyLinxiaKnows]);
    assert.deepEqual(actions.map((a) => a.agentId), ['linxia'], '苏晴不知道消息 → 不应得到 action');

    const unrelated = msg({ id: 'm-other', title: '露天电影', knownBy: [know('linxia', '林夏'), know('suqing', '苏晴')] });
    assert.deepEqual(buildPromiseMessageActions(promise, [unrelated]), []);
    assert.deepEqual(buildPromiseMessageActions({ ...promise, activity: '' }, [onlyLinxiaKnows]), []);
    // 标题 < 2 字的消息被忽略
    const tiny = msg({ id: 'm-tiny', title: '市', knownBy: [know('linxia', '林夏'), know('suqing', '苏晴')] });
    assert.deepEqual(
      buildPromiseMessageActions({ ...promise, activity: '去市集摆摊' }, [tiny]),
      [],
      '标题不足 2 字不参与匹配'
    );
    // 标题关键词不足 2 字的短词：用完整标题
    assert.deepEqual(buildPromiseMessageActions({ ...promise, activity: '一起散步聊聊近况' }, [onlyLinxiaKnows]), []);
  });
});

/* ========================================================================== */
/* A 的集成回归：fake LLM 漏提 → 重试 / 仍漏 → fallback 模板整段替换             */
/* ========================================================================== */

const DIALOGUE_OMIT = [
  '林夏: 苏晴，今天窗外的光线真柔和，我刚把店里的咖啡豆整理完，正想歇一会儿。',
  '苏晴: 是呀，我也刚画完一张速写，纸上的颜色总差一点秋天的暖意，正好想找你聊聊。',
  '林夏: 那等我收拾好吧台再慢慢聊，你先安心把手里那幅画收个尾，别又熬到太晚。',
  '苏晴: 好呀，我也正想问问你新调的咖啡是什么味道，回头见的时候给你带张速写。',
  '摘要: 两人闲聊了几句天气。',
  '好感变化: 1',
  '林夏印象: 温柔有灵气的室友',
  '苏晴印象: 最懂我口味的闺蜜',
].join('\n');

const DIALOGUE_MENTION = [
  '林夏: 苏晴，你听说了吗？今晚广场有露天电影，听说还会放一部很老的黑白片子。',
  '苏晴: 真的吗？我还没听说呢，要是放老电影的话，我正好可以带速写本去画几张。',
  '林夏: 听说记得带上毯子，我们一起去吧，晚上广场风大，坐久了容易着凉。',
  '苏晴: 好呀，那我们晚上见！我带上毯子和速写本，散场以后还能顺便聊聊天。',
  '摘要: 林夏把露天电影的消息告诉了苏晴。',
  '好感变化: 1',
  '林夏印象: 温柔有灵气的室友',
  '苏晴印象: 最懂我口味的闺蜜',
].join('\n');

interface ScriptedLlm {
  url: string;
  dialogueCalls: Array<{ user: string; system: string }>;
  close: () => Promise<void>;
}

/** Fake LLM that returns `replies[i]` for the i-th dialogue request (last one repeats). Plans always fall back. */
async function startScriptedLlm(replies: string[]): Promise<ScriptedLlm> {
  const dialogueCalls: ScriptedLlm['dialogueCalls'] = [];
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
      let user = '';
      try {
        const parsed = JSON.parse(body || '{}') as { messages?: Array<{ role?: string; content?: string }> };
        system = parsed.messages?.[0]?.content ?? '';
        user = parsed.messages?.[1]?.content ?? '';
      } catch {
        // ignore
      }
      let content = '好的。';
      if (system.includes('叙事与社交演化引擎')) {
        content = replies[Math.min(dialogueCalls.length, replies.length - 1)];
        dialogueCalls.push({ user, system });
      } else if (system.includes('每日日程规划器')) {
        content = 'not json at all';
      } else if (system.includes('内心独白')) {
        content = '洞察1: 今天和邻居聊天很有收获，明天继续把想做的事做好。\n洞察2: 我会记得今天的约定并认真完成。';
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bind failed');
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    dialogueCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function drive(world: TownWorld): void {
  (world as unknown as { step: () => void }).step();
}

async function waitForPlans(world: TownWorld): Promise<void> {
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
    'plans ready and queue idle',
    6000,
    15
  );
}

/** Run one gossip encounter with a scripted LLM and return the post-dialogue / post-playback snapshots. */
async function runScriptedEncounter(replies: string[]) {
  const dir = makeTempDir('agents-town-gossip-fix-');
  const dbPath = path.join(dir, 'world.sqlite');
  const fake = await startScriptedLlm(replies);
  const realRandom = Math.random;
  let world: TownWorld | null = null;
  try {
    world = new TownWorld(() => {}, { dbPath });
    await world.handleCommand({ type: 'update_llm_config', config: { baseUrl: fake.url, model: 'fake-chat' } });
    assert.equal(world.getSnapshot().llmStatus.connected, true);
    await waitForPlans(world);

    // 投石：私语给林夏（只有林夏知情）
    await world.handleCommand({
      type: 'inject_message',
      title: '露天电影',
      content: '今晚广场有露天电影，记得带上毯子。',
      kind: 'event',
      mode: 'whisper',
      targetAgentId: 'linxia',
      importance: 9,
    });

    // Math.random=0：保证相遇时 gossip 规则一定传播（3 次 random 都取 0；LLM 路径不使用它）
    Math.random = () => 0;
    await world.handleCommand({ type: 'trigger_chat', agentAId: 'linxia', agentBId: 'suqing' });
    await sleep(220); // 等 fake LLM 的 1~2 次请求 + 微任务完成
    // 后续 tick：确定性变化随机序列，避免偶遇/约定/ID 碰撞
    const rng = seededRandom(0x5eed);
    Math.random = () => 0.6 + 0.39 * rng();

    const playing = world.getSnapshot();
    const conv = playing.conversations.find((c) => c.id.startsWith('conv-1-0-linxia-suqing-'))!;
    assert.ok(conv, '应开始对话');
    assert.equal(playing.messages.length, 1);
    // 注意 getSnapshot() 返回运行时对象的引用；进入 tick 后该 conversation 会被原地改为 finished，
    // 所以先把“播放刚开始时”的字段拷贝出来。
    const playingConv = { status: conv.status, source: conv.source, turns: conv.turns.length };

    // 播完 4 句（最快 17 tick）
    for (let i = 0; i < 40; i++) {
      drive(world);
      await sleep(0);
      const c = world.getSnapshot().conversations.find((x) => x.id === conv.id);
      if (c && c.status === 'finished') break;
    }
    const done = world.getSnapshot();
    return { playingConv, done, dialogueCalls: fake.dialogueCalls, convId: conv.id };
  } finally {
    Math.random = realRandom;
    if (world) world.shutdown();
    await fake.close();
    removeTempDir(dir);
  }
}

describe('fixes A: 传播提及一致性的集成回归（fake LLM）', () => {
  test('首次漏提 → 队列内重试 1 次并成功：采用 LLM 版本，source=llm，对话由林夏亲口提到消息', async () => {
    const { playingConv, done, dialogueCalls, convId } = await runScriptedEncounter([DIALOGUE_OMIT, DIALOGUE_MENTION]);

    assert.equal(dialogueCalls.length, 2, '首次漏提后应重试一次');
    assert.equal(dialogueCalls[0].user.includes('重试·必须修正'), false, '首次请求不带重试提示');
    assert.equal(dialogueCalls[1].user.includes('重试·必须修正'), true, '第二次请求应附带【重试·必须修正】');
    assert.equal(dialogueCalls[1].user.includes('露天电影'), true, '重试提示应点名漏提的消息');
    // system prompt 含最高优先级的传闻一致要求 / 必须提及
    assert.ok(dialogueCalls[0].system.includes('传闻一致') || dialogueCalls[0].system.includes('必须提及'), 'system prompt 应含传闻一致/必须提及要求');

    assert.equal(playingConv.status, 'playing');
    assert.equal(playingConv.source, 'llm');
    assert.equal(playingConv.turns, 0);

    const conv = done.conversations.find((c) => c.id === convId)!;
    assert.equal(conv.status, 'finished');
    assert.equal(conv.source, 'llm', '重试成功 → 保留 LLM 对话');
    assert.equal(conv.turns.length, 4);
    const message = done.messages[0];
    const linxiaTurn = conv.turns.find((t) => t.speakerId === 'linxia' && t.text.includes('露天电影'));
    assert.ok(linxiaTurn, '传播者林夏的台词必须提到消息');
    assert.equal(dialogueMentionsGossip(conv.turns, message, 'linxia'), true);
    assert.equal(done.llmStatus.lastError, null, '重试成功应清空 lastError');
    // 回复里没有“约定:”行 → 不应凭空产生约定
    assert.equal(done.promises.length, 0);
    // 规则行动：林夏（初始知情）+ 苏晴（被传者）各一条计划调整；没有 LLM 行动行 → 共 2 条
    assert.deepEqual(done.messages[0].actions.map((a) => [a.agentId, a.description]), [
      ['linxia', '留意「露天电影」，调整今日安排'],
      ['suqing', '留意「露天电影」，调整今日安排'],
    ]);
    // 传播链仍完整：苏晴 knownBy gossip + 1 条边
    assert.equal(message.knownBy.length, 2);
    assert.equal(message.edges.length, 1);
    assert.equal(message.knownBy.find((k) => k.agentId === 'suqing')?.via, 'gossip');
    // 计划合法：双方均含消息项；约定/day 无
    for (const id of ['linxia', 'suqing']) {
      const plan = done.agents.find((a) => a.id === id)!.dailyPlan!;
      assert.deepEqual(planInvariantErrors(plan, placeIds), []);
      assert.equal(plan.items.filter((it) => it.source === 'message').length, 1);
      assert.equal(plan.items.some((it) => it.source === 'promise'), false);
    }
  });

  test('两次都漏提 → 整段替换为 fallback 模板：source=fallback、林夏提到/苏晴回应、allowPromise=false 不造约定', async () => {
    const { playingConv, done, dialogueCalls, convId } = await runScriptedEncounter([DIALOGUE_OMIT, DIALOGUE_OMIT]);

    assert.equal(dialogueCalls.length, 2, '最多重试 1 次（共 2 次 LLM 请求）');
    assert.equal(dialogueCalls[1].user.includes('重试·必须修正'), true);
    assert.equal(playingConv.status, 'playing');
    assert.equal(playingConv.source, 'fallback', '两次都不合格 → 模板替换，记录 source 应与实际播放一致');
    assert.equal(done.llmStatus.lastError?.includes('未提及') ?? false, true, `lastError=${done.llmStatus.lastError}`);

    const conv = done.conversations.find((c) => c.id === convId)!;
    assert.equal(conv.status, 'finished');
    assert.equal(conv.source, 'fallback');
    assert.equal(conv.turns.length, 4);
    const message = done.messages[0];
    assert.equal(dialogueMentionsGossip(conv.turns, message, 'linxia'), true, '模板必须让传播者亲口提消息');
    assert.ok(conv.turns.some((t) => t.speakerId === 'suqing' && t.text.includes('露天电影')), '听者应回应');
    // fallback 模板在 gossip 上会写一条对话行动（听者苏晴）
    assert.deepEqual(done.messages[0].actions.map((a) => [a.agentId, a.description]), [
      ['linxia', '留意「露天电影」，调整今日安排'],
      ['suqing', '留意「露天电影」，调整今日安排'],
      ['suqing', '留意「露天电影」的后续，也讲给邻居听'],
    ]);
    // allowPromise=false：即使 Math.random=0，也不应产生“明天 16:00 公园”的随机约定
    assert.equal(done.promises.length, 0, '被模板替换的 gossip 对话不应附带随机约定');
    for (const id of ['linxia', 'suqing']) {
      const plan = done.agents.find((a) => a.id === id)!.dailyPlan!;
      assert.deepEqual(planInvariantErrors(plan, placeIds), []);
      assert.equal(plan.items.some((it) => it.source === 'promise'), false);
    }
    // 传播链：一次相遇只传一条、一条边
    assert.equal(message.knownBy.length, 2);
    assert.equal(message.edges.length, 1);
    assert.equal(message.knownBy.filter((k) => k.via === 'gossip').length, 1);
  });
});

/* ========================================================================== */
/* C-2：旧档加载 backfill —— 仅在已持久化的计划/约定/知情状态上补齐行动，幂等且不改 mood/记忆 */
/* ========================================================================== */

describe('fixes C: 旧档加载时规则行动 backfill（幂等、只读推导）', () => {
  test('加载已有存档：按今日计划/待赴约定补 actions；重开不重复、不加记忆、不改 mood', async () => {
    const dir = makeTempDir('agents-town-backfill-');
    const dbPath = path.join(dir, 'backfill.sqlite');
    let world: TownWorld | null = null;
    let world2: TownWorld | null = null;
    try {
      const agents = createInitialAgents(map.places);
      const linxia = agents.find((a) => a.id === 'linxia')!;
      const suqing = agents.find((a) => a.id === 'suqing')!;
      const xunuo = agents.find((a) => a.id === 'xunuo')!;
      const places = map.places.map((p) => ({ id: p.id, name: p.name, icon: p.icon }));

      // 已知消息：只有林夏、苏晴知道；actions 为空（旧档没有 action 链）
      const market = msg({
        id: 'backfill-market',
        title: '秋季市集',
        knownBy: [know('linxia', '林夏'), know('suqing', '苏晴')],
        createdAtDay: 1,
        createdAtMinute: 480,
        createdTimeStr: '08:00',
      });
      // 旧档里林夏的今日计划已含「留意秋季市集」项（message 项）
      linxia.dailyPlan = buildDailyPlan({
        agent: linxia,
        day: 1,
        source: 'fallback',
        summary: '',
        proposed: [],
        promises: [],
        messages: [market],
        nowTimeStr: '08:00',
        places,
      });
      assert.ok(linxia.dailyPlan.items.some((it) => it.source === 'message' && it.messageId === 'backfill-market'));
      // 待赴约定：发起人苏晴知道消息；对方许诺不知道 → 只应给苏晴补 action
      const promise = makePromise({
        id: 'backfill-promise',
        day: 1,
        startMinute: 960,
        endMinute: 1020,
        makerId: 'suqing',
        makerName: '苏晴',
        partnerId: 'xunuo',
        partnerName: '许诺',
        placeId: 'park',
        activity: '去秋季市集摆摊',
      });
      const moodBefore = {
        linxia: { ...linxia.mood },
        suqing: { ...suqing.mood },
        xunuo: { ...xunuo.mood },
      };
      const memoriesBefore = {
        linxia: linxia.memories.length,
        suqing: suqing.memories.length,
        xunuo: xunuo.memories.length,
      };
      const memoriesContentBefore = {
        linxia: linxia.memories.map((m) => m.content),
        suqing: suqing.memories.map((m) => m.content),
        xunuo: xunuo.memories.map((m) => m.content),
      };

      const storage = new TownStorage(dbPath);
      storage.saveCheckpoint({
        tick: 50,
        day: 1,
        minuteOfDay: 500,
        speed: 1,
        paused: false,
        llmConfig: { baseUrl: 'http://127.0.0.1:9/v1', model: 'x', embeddingModel: 'e', maxTokens: 1, temperature: 0.5, disableThinking: true },
        agents,
      });
      storage.saveRelationships([]);
      storage.saveMessage(market);
      storage.savePromise(promise as never);
      storage.close();

      // 第一次加载：backfill
      world = new TownWorld(() => {}, { dbPath });
      assert.equal(world.restoredFromDisk, true);
      const s1 = world.getSnapshot();
      assert.equal(s1.messages.length, 1);
      const m1 = s1.messages[0];
      assert.deepEqual(
        m1.actions.map((a) => [a.agentId, a.description, a.day, a.timeStr]),
        [
          ['linxia', '留意「秋季市集」，调整今日安排', 1, '08:20'],
          ['suqing', '决定去秋季市集摆摊', 1, '08:20'],
        ],
        '仅按已持久化的计划/约定+知情者补 action；不知道消息的许诺不应得到'
      );
      assert.equal(m1.knownBy.length, 2);
      assert.equal(m1.edges.length, 0);
      assert.equal(m1.actions.some((a) => a.agentId === 'xunuo'), false, '不知情者绝不补 action');
      // backfill 不写记忆、不改 mood
      const a1 = s1.agents.find((a) => a.id === 'linxia')!;
      const q1 = s1.agents.find((a) => a.id === 'suqing')!;
      const x1 = s1.agents.find((a) => a.id === 'xunuo')!;
      assert.deepEqual(a1.mood, moodBefore.linxia);
      assert.deepEqual(q1.mood, moodBefore.suqing);
      assert.deepEqual(x1.mood, moodBefore.xunuo);
      assert.equal(a1.memories.length, memoriesBefore.linxia);
      assert.equal(q1.memories.length, memoriesBefore.suqing);
      assert.equal(x1.memories.length, memoriesBefore.xunuo);
      assert.deepEqual(a1.memories.map((m) => m.content), memoriesContentBefore.linxia);
      assert.deepEqual(q1.memories.map((m) => m.content), memoriesContentBefore.suqing);
      world.shutdown();
      world = null;

      // 第二次加载：幂等（actions 不重复、不新增）
      world2 = new TownWorld(() => {}, { dbPath });
      const s2 = world2.getSnapshot();
      const m2 = s2.messages[0];
      assert.deepEqual(
        m2.actions.map((a) => [a.agentId, a.description]),
        [
          ['linxia', '留意「秋季市集」，调整今日安排'],
          ['suqing', '决定去秋季市集摆摊'],
        ]
      );
      assert.equal(s2.messages[0].actions.length, 2);
      assert.deepEqual(s2.agents.find((a) => a.id === 'linxia')!.mood, moodBefore.linxia);
      assert.equal(s2.agents.find((a) => a.id === 'linxia')!.memories.length, memoriesBefore.linxia);
      world2.shutdown();
      world2 = null;
    } finally {
      if (world) world.shutdown();
      if (world2) world2.shutdown();
      removeTempDir(dir);
    }
  });
});
