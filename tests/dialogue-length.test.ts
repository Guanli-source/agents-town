import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {
  DIALOGUE_AVG_MIN_CHARS,
  hasDialogueRepetition,
  isDialogueLengthAcceptable,
  measureDialogueLength,
} from '../src/sim/llmQueue.js';
import { TownWorld } from '../src/sim/world.js';
import { makeTempDir, removeTempDir, sleep, waitFor } from './helpers.js';

interface CapturedRequest {
  system: string;
  user: string;
  maxTokens: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
}

const turn = (speaker: string, text: string): string => `${speaker}: ${text}`;

function dialogueReply(lineCount: 6 | 8): string {
  const texts = [
    '今天的阳光落在咖啡杯沿上，我忽然觉得秋天真的来了，你那边画得怎么样？',
    '我刚画完一张小镇的速写，颜色比去年柔和了不少，可能是最近心情变好的缘故。',
    '那待会儿有空的话，来咖啡馆坐坐吧，我新调的桂花燕麦拿铁还缺一个认真的试喝人。',
    '好啊，我正好想给新画找点暖色的灵感，顺便把那张速写带给你看看。',
    '那就说定了，我会留一个靠窗的位置，等你来的时候给你讲讲这款豆子的来历。',
    '听起来很不错，我大概忙完手头这一点就过去，也不会让你等太久的。',
    '对了，你要是方便，也帮我看看招牌的颜色搭配，我总觉得还差一点秋天的感觉。',
    '没问题，我带着色卡过去，我们边喝边聊，说不定还能想到新的点子。',
  ];
  const speakers = ['林夏', '苏晴'];
  const turns = Array.from({ length: lineCount }, (_, i) => turn(speakers[i % 2], texts[i]));
  return [
    ...turns,
    '摘要: 林夏邀请苏晴试喝新咖啡，两人约好边喝边聊画作和新点子。',
    '好感变化: 2',
    '林夏印象: 温柔有灵气，愿意认真听我聊新配方的室友',
    '苏晴印象: 热情又细腻，总能把咖啡和画聊到一块儿的好朋友',
  ].join('\n');
}

async function startFakeLlm(reply: string | string[]) {
  const replies = Array.isArray(reply) ? reply : [reply];
  const requests: CapturedRequest[] = [];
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
      let maxTokens = 0;
      let frequencyPenalty: number | undefined;
      let presencePenalty: number | undefined;
      try {
        const parsed = JSON.parse(body || '{}') as {
          messages?: Array<{ role?: string; content?: string }>;
          max_tokens?: number;
          frequency_penalty?: number;
          presence_penalty?: number;
        };
        system = parsed.messages?.[0]?.content ?? '';
        user = parsed.messages?.[1]?.content ?? '';
        maxTokens = Number(parsed.max_tokens ?? 0);
        frequencyPenalty = parsed.frequency_penalty;
        presencePenalty = parsed.presence_penalty;
      } catch {
        // ignore malformed test body
      }
      let content = '好的。';
      if (system.includes('叙事与社交演化引擎')) {
        requests.push({ system, user, maxTokens, frequencyPenalty, presencePenalty });
        content = replies[Math.min(requests.length - 1, replies.length - 1)];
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
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function drive(world: TownWorld): void {
  (world as unknown as { step: () => void }).step();
}

async function runDialogueCase(lineCount: 6 | 8, replies?: string[]) {
  const dir = makeTempDir('agents-town-dialogue-length-');
  const dbPath = path.join(dir, 'world.sqlite');
  const fake = await startFakeLlm(replies ?? dialogueReply(lineCount));
  let world: TownWorld | null = null;
  try {
    world = new TownWorld(() => {}, { dbPath });
    await world.handleCommand({
      type: 'update_llm_config',
      config: { baseUrl: fake.url, model: 'fake-chat' },
    });
    assert.equal(world.getSnapshot().llmStatus.connected, true);
    await waitFor(
      () => {
        const s = world!.getSnapshot();
        return (
          s.planningAgentIds.length === 0 &&
          s.agents.every((a) => a.dailyPlan && a.dailyPlan.day === s.day) &&
          !s.llmStatus.busy
        );
      },
      'plans ready and queue idle',
      6000,
      15
    );

    await world.handleCommand({ type: 'trigger_chat', agentAId: 'linxia', agentBId: 'suqing' });
    await waitFor(
      () =>
        world!.getSnapshot().conversations.some(
          (c) => c.participantIds.includes('linxia') && c.participantIds.includes('suqing') && c.status !== 'generating'
        ),
      'dialogue starts playing',
      3000,
      10
    );
    const conv = world
      .getSnapshot()
      .conversations.find(
        (c) => c.participantIds.includes('linxia') && c.participantIds.includes('suqing')
      )!;
    for (let i = 0; i < 70; i++) {
      drive(world);
      await sleep(0);
      const current = world.getSnapshot().conversations.find((c) => c.id === conv.id);
      if (current && current.status === 'finished') break;
    }
    const done = world.getSnapshot().conversations.find((c) => c.id === conv.id)!;
    return { done, requests: fake.requests };
  } finally {
    if (world) world.shutdown();
    await fake.close();
    removeTempDir(dir);
  }
}

test('dialogue length: 6-turn LLM reply is fully kept, played and uses the relaxed prompt/token budget', async () => {
  const { done, requests } = await runDialogueCase(6);
  assert.ok(requests.length >= 1);
  assert.ok(requests[0].maxTokens >= 1100, `max_tokens 应至少 1100，实际 ${requests[0].maxTokens}`);
  assert.ok(requests[0].system.includes('默认写 6 句'), 'Prompt 应要求默认 6 句');
  assert.ok(requests[0].system.includes('30–65 字'), 'Prompt 应放宽单句字数到 30–65 字');
  assert.ok(requests[0].system.includes('最多 75 字'), 'Prompt 应有 75 字硬上限');
  assert.equal(done.source, 'llm');
  assert.equal(done.turns.length, 6, '6 句不能被裁成 4 句');
  assert.equal(done.turns[0].speakerId, 'linxia');
  assert.equal(done.turns[1].speakerId, 'suqing');
  for (const t of done.turns) {
    assert.ok(Array.from(t.text).length >= 30 && Array.from(t.text).length <= 75, '每句应在放宽后的长度范围内');
  }
});

test('dialogue length: 8-turn LLM reply is accepted up to the 8-turn ceiling', async () => {
  const { done, requests } = await runDialogueCase(8);
  assert.ok(requests.length >= 1);
  assert.equal(done.source, 'llm');
  assert.equal(done.turns.length, 8, '8 句应完整保留并播放');
  assert.equal(done.turns[0].speakerId, 'linxia');
  assert.equal(done.turns[7].speakerId, 'suqing');
});

test('dialogue length: terse 20-ish conflict lines fail the floor and trigger one rewrite retry', async () => {
  assert.equal(DIALOGUE_AVG_MIN_CHARS, 30);
  const shortReply = [
    '林夏: 你又把咖啡机弄得一团糟，我等下还要招呼客人呢。',
    '苏晴: 我只是想借点热水洗画笔，你每次都这么不耐烦。',
    '林夏: 你画画重要，我店里的事就不重要了吗？',
    '苏晴: 那你也别用这种语气跟我说话，我听了很不舒服。',
    '林夏: 好啊，那以后你别来我店里借热水了。',
    '苏晴: 不来就不来，我自己想办法，也不用看你的脸色。',
    '摘要: 两人为借热水和店里的事起了争执。',
    '好感变化: -2',
    '林夏印象: 苏晴总在忙的时候来添乱',
    '苏晴印象: 林夏说话越来越不客气',
  ].join('\n');
  const shortStats = measureDialogueLength(
    shortReply
      .split('\n')
      .filter((l) => /^(林夏|苏晴)[:：]/.test(l))
      .map((l) => ({ text: l.replace(/^(林夏|苏晴)[:：]\s*/, '') }))
  );
  assert.ok(shortStats.averageChars < 30, `短样例平均应低于 30，实际 ${shortStats.averageChars}`);
  assert.equal(isDialogueLengthAcceptable([{ text: '太短了。' }]), false);

  const { done, requests } = await runDialogueCase(6, [shortReply, dialogueReply(6)]);
  assert.ok(requests.length >= 2, '过短的第一版应触发一次重试');
  assert.equal(requests[0].user.includes('重试·必须修正'), false);
  assert.ok(requests[1].user.includes('重试·必须修正'), '第二次请求应带重试修正提示');
  assert.ok(requests[1].user.includes('上一版台词太短'), '重试提示应说明台词过短');
  assert.equal(done.source, 'llm', '重写成功后应保留 LLM 对话');
  assert.equal(done.turns.length, 6);
  assert.ok(measureDialogueLength(done.turns).averageChars >= 30, '最终对话应达到平均 30 字以上');
});

test('dialogue repetition: echo/copied turns are detected and retried with repetition penalties', async () => {
  const echoTurns = [
    { text: '你这话说得倒是挺像咖啡豆，表面平静，内里却藏着火药味。我这新配方可是花了好几天心血。' },
    { text: '你这话说得倒是挺像咖啡豆，表面平静，内里却藏着火药味。我这8GB显卡可比预言家靠谱多了。' },
  ];
  assert.equal(hasDialogueRepetition(echoTurns), true);
  assert.equal(
    hasDialogueRepetition([
      { text: '今天的阳光落在咖啡杯沿上，我忽然觉得秋天真的来了，你那边画得怎么样？' },
      { text: '我刚画完一张小镇的速写，颜色比去年柔和了不少，可能是最近心情变好的缘故。' },
    ]),
    false
  );

  const echoReply = [
    '林夏: 你昨晚是不是又在熬夜画插画？我刚从阿杰那儿听说新肉桂卷出炉了，你记得去尝尝。',
    '苏晴: 哎呀我昨晚确实画到凌晨两点，不过你别担心，我今天下午肯定早点收工去休息。',
    '林夏: 你这话说得倒是挺像咖啡豆，表面平静，内里却藏着火药味。我这新配方花了好几天心血。',
    '苏晴: 你这话说得倒是挺像咖啡豆，表面平静，内里却藏着火药味。我今天下午肯定早点收工去休息。',
    '林夏: 那你得答应我，今天下午去银杏广场，我跟周伯说好要一起看看秋叶，你别只顾着画画。',
    '苏晴: 好吧好吧，我答应你，今天下午去银杏广场，我跟周伯说好要一起看看秋叶，你别只顾着画画。',
    '摘要: 林夏关心苏晴熬夜画画，两人约好下午去银杏广场散步。',
    '好感变化: 2',
    '林夏印象: 苏晴熬夜赶稿但愿意听劝',
    '苏晴印象: 林夏总是很关心我的作息',
  ].join('\n');

  const { done, requests } = await runDialogueCase(6, [echoReply, dialogueReply(6)]);
  assert.ok(requests.length >= 2, '复读对话应触发重写重试');
  assert.ok((requests[0].frequencyPenalty ?? 0) > 0, '应携带 frequency_penalty');
  assert.ok((requests[0].presencePenalty ?? 0) > 0, '应携带 presence_penalty');
  assert.ok(requests[1].user.includes('复读或照抄'), '重试提示应指出复读照抄');
  assert.equal(done.source, 'llm');
  assert.equal(hasDialogueRepetition(done.turns), false, '重写后不应再存在复读');
});
