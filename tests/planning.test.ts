/**
 * Regression tests for src/sim/planning.ts (+ agents.ts goal/mood normalization).
 * Pure functions only: no database, no network, no timer.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyMessageToPlan,
  applyPromiseToPlan,
  buildDailyPlan,
  buildFallbackPlan,
  buildGoalPlanItem,
  buildMessagePlanItems,
  clampNumber,
  cleanInlineText,
  createRoutinePlanItems,
  DAY_MINUTES,
  fillPlanGaps,
  finalizePlanItems,
  formatMinuteOfDay,
  getCurrentPlanItem,
  getCurrentPlanItemForDay,
  getDuePromiseForAgent,
  getNextPlanItem,
  hasPromiseAround,
  normalizeDailyPlan,
  normalizeProposedPlanItem,
  overlayPlanItem,
  parseClockMinutes,
  parsePlanResponse,
  parsePromiseDirective,
  promisePlanItemFor,
  truncateText,
} from '../src/sim/planning.js';
import {
  DEFAULT_MOOD,
  createInitialAgents,
  normalizeGoal,
  normalizeMood,
} from '../src/sim/agents.js';
import { buildTownMap } from '../src/sim/map.js';
import type {
  AgentState,
  DailyPlan,
  DailyPlanItem,
  PlanSource,
  PromiseRecord,
  TownMessage,
} from '../src/sim/types.js';
import {
  itemsInWindow,
  makePromise,
  planInvariantErrors,
  totalPlannedMinutes,
} from './helpers.js';

const map = buildTownMap();
const places = map.places.map((p) => ({ id: p.id, name: p.name, icon: p.icon }));
const placeIds = map.places.map((p) => p.id);
const agents = createInitialAgents(map.places);
const agent = (id: string): AgentState => agents.find((a) => a.id === id)!;
const linxia = agent('linxia');
const suqing = agent('suqing');

const PLAN_CTX = { day: 2, places, promiseIds: ['p1', 'p2'], messageIds: ['m1', 'm2'] };

function item(overrides: Partial<DailyPlanItem> & { startMinute: number; endMinute: number }): DailyPlanItem {
  return {
    id: `it-${overrides.startMinute}-${overrides.endMinute}`,
    placeId: 'cafe',
    activity: '测试活动',
    emoji: '🧪',
    source: 'goal',
    reason: '测试理由',
    ...overrides,
  };
}

function townMessage(overrides: Partial<TownMessage> & { id: string }): TownMessage {
  return {
    title: '消息标题',
    content: '消息正文内容',
    kind: 'event',
    source: 'broadcast',
    importance: 8,
    createdAtDay: 2,
    createdAtMinute: 500,
    createdTimeStr: '08:20',
    createdBy: 'player',
    knownBy: [],
    edges: [],
    actions: [],
    status: 'active',
    ...overrides,
  };
}

function knownBy(agentId: string, name: string, via: TownMessage['knownBy'][number]['via'] = 'broadcast') {
  return [{ agentId, agentName: name, learnedDay: 2, learnedTimeStr: '08:20', via }];
}

const fallbackPlan = (overrides: Partial<Parameters<typeof buildDailyPlan>[0]> = {}): DailyPlan =>
  buildDailyPlan({
    agent: linxia,
    day: 2,
    source: 'fallback',
    summary: '',
    proposed: [],
    promises: [],
    messages: [],
    nowTimeStr: '08:00',
    places,
    ...overrides,
  });

/* -------------------------------------------------------------------------- */
describe('planning: 时间与文本 helpers', () => {
  test('formatMinuteOfDay 覆盖 00:00 / 06:30 / 24:00 与越界 clamp', () => {
    assert.equal(formatMinuteOfDay(0), '00:00');
    assert.equal(formatMinuteOfDay(390), '06:30');
    assert.equal(formatMinuteOfDay(1439), '23:59');
    assert.equal(formatMinuteOfDay(1440), '24:00');
    assert.equal(formatMinuteOfDay(2000), '24:00');
    assert.equal(formatMinuteOfDay(-20), '00:00');
    assert.equal(formatMinuteOfDay(Number.NaN), '00:00');
  });

  test('parseClockMinutes 接受 HH:MM / 全角冒号 / 点 / 数字小时与分钟', () => {
    assert.equal(parseClockMinutes('7:30'), 450);
    assert.equal(parseClockMinutes('07:30'), 450);
    assert.equal(parseClockMinutes(' 07：30 '), 450);
    assert.equal(parseClockMinutes('7点30'), 450);
    assert.equal(parseClockMinutes('7点'), 420);
    assert.equal(parseClockMinutes('7'), 420);
    assert.equal(parseClockMinutes('24:00'), 1440);
    assert.equal(parseClockMinutes('0:00'), 0);
    assert.equal(parseClockMinutes(7.5), 450);
    assert.equal(parseClockMinutes(6), 360);
    assert.equal(parseClockMinutes(450), 450);
    assert.equal(parseClockMinutes(1440), 1440);
  });

  test('parseClockMinutes 拒绝非法时间与越界值', () => {
    for (const bad of [
      '25:00',
      '24:01',
      '24:30',
      '12:60',
      '7:5',
      '7.5',
      'abc',
      '',
      '   ',
      '7点半',
      '1440',
      -1,
      1441,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null,
      undefined,
      {},
    ]) {
      assert.equal(parseClockMinutes(bad as never), null, `应拒绝 ${JSON.stringify(bad)}`);
    }
    // 文档化边界：数字 25 走“分钟数”分支（00:25），不是 25 点。
    assert.equal(parseClockMinutes(25), 25);
    assert.equal(parseClockMinutes(24), 1440);
  });

  test('cleanInlineText / truncateText / clampNumber', () => {
    assert.equal(cleanInlineText('  a\n\tb   c  '), 'a b c');
    assert.equal(truncateText('abcdef', 4), 'abc…');
    assert.equal(truncateText('abc', 4), 'abc');
    assert.equal(truncateText('🎯🎯🎯', 2), '🎯…'); // 按 code point 截断，不劈开代理对
    assert.equal(truncateText('   ', 5), '');
    assert.equal(clampNumber(5, 0, 10), 5);
    assert.equal(clampNumber(-5, 0, 10), 0);
    assert.equal(clampNumber(50, 0, 10), 10);
  });
});

/* -------------------------------------------------------------------------- */
describe('planning: normalizeProposedPlanItem 合法/非法校验', () => {
  test('合法提案：HH:MM + placeId + activity，字段规范化', () => {
    const parsed = normalizeProposedPlanItem(
      {
        start: '07:30',
        end: '08:15',
        placeId: 'cafe',
        activity: '  手冲咖啡\n品鉴  ',
        emoji: '☕☕☕',
        source: 'goal',
        reason: '  推进个人目标  ',
      },
      PLAN_CTX
    );
    assert.ok(parsed);
    assert.equal(parsed.startMinute, 450);
    assert.equal(parsed.endMinute, 495);
    assert.equal(parsed.placeId, 'cafe');
    assert.equal(parsed.activity, '手冲咖啡 品鉴');
    assert.equal(parsed.emoji, '☕☕'); // 最多 2 个 code point
    assert.equal(parsed.source, 'goal');
    assert.equal(parsed.reason, '推进个人目标');
    assert.equal(parsed.id, 'llm-450-495');
    assert.equal(parsed.promiseId, undefined);
    assert.equal(parsed.messageId, undefined);
  });

  test('接受常见别名：中文地点名、startMinute/startHour、title 作 activity、中文 source', () => {
    const byName = normalizeProposedPlanItem(
      { startMinute: 600, endMinute: 660, place: '晨光咖啡馆', title: '写生', source: '目标' },
      PLAN_CTX
    );
    assert.ok(byName);
    assert.equal(byName.placeId, 'cafe');
    assert.equal(byName.startMinute, 600);
    assert.equal(byName.endMinute, 660);
    assert.equal(byName.activity, '写生');
    assert.equal(byName.source, 'goal');

    const byHour = normalizeProposedPlanItem(
      { startHour: 9, endHour: 10, location: 'park', what: '晒太阳', source: '日常', reason: '放松' },
      PLAN_CTX
    );
    assert.ok(byHour);
    assert.equal(byHour.startMinute, 540);
    assert.equal(byHour.endMinute, 600);
    assert.equal(byHour.placeId, 'park');
    assert.equal(byHour.source, 'routine');

    // 数字分钟（>24）与数字小时（<=24）都走 parseClockMinutes
    const numericMinutes = normalizeProposedPlanItem(
      { start: 570, end: 600, placeId: 'bakery', activity: '买面包' },
      PLAN_CTX
    );
    assert.equal(numericMinutes?.startMinute, 570);
    assert.equal(numericMinutes?.endMinute, 600);
  });

  test('拒绝：非对象 / 未知地点 / 坏时间 / end<=start / 过短 / 活动为空或 1 字', () => {
    const bads: unknown[] = [
      null,
      undefined,
      'string',
      [],
      42,
      { start: '07:00', end: '08:00', placeId: 'nowhere', activity: '活动' },
      { start: '07:00', end: '08:00', placeId: '咖啡馆', activity: '活动' },
      { start: '07:00', end: 'oops', placeId: 'cafe', activity: '活动' },
      { start: '08:00', end: '08:00', placeId: 'cafe', activity: '活动' },
      { start: '08:00', end: '07:30', placeId: 'cafe', activity: '活动' },
      { start: '08:00', end: '08:09', placeId: 'cafe', activity: '活动' }, // <10 分钟
      { start: '07:00', end: '08:00', placeId: 'cafe', activity: '   ' },
      { start: '07:00', end: '08:00', placeId: 'cafe', activity: '喝' },
      { start: '07:00', end: '08:00', placeId: 'cafe' },
      { start: '23:00', end: '23:30', placeId: 'cafe', activity: '太晚开始' },
      { start: '24:00', end: '24:30', placeId: 'cafe', activity: '无效时间' },
      { start: '05:00', end: '05:30', placeId: 'cafe', activity: '整段在 06:00 前' },
    ];
    for (const bad of bads) {
      assert.equal(
        normalizeProposedPlanItem(bad, PLAN_CTX),
        null,
        `应拒绝 ${JSON.stringify(bad)}`
      );
    }
  });

  test('边界裁剪：06:00 前开始裁到 06:00；23:00 后结束裁到 23:00；最长 300 分钟', () => {
    const early = normalizeProposedPlanItem(
      { start: '05:00', end: '06:30', placeId: 'cafe', activity: '早起喝咖啡' },
      PLAN_CTX
    );
    assert.ok(early);
    assert.equal(early.startMinute, 360);
    assert.equal(early.endMinute, 390);

    const late = normalizeProposedPlanItem(
      { start: '22:30', end: '23:50', placeId: 'home_oak', activity: '睡前看书' },
      PLAN_CTX
    );
    assert.ok(late);
    assert.equal(late.startMinute, 1350);
    assert.equal(late.endMinute, 1380);

    const long = normalizeProposedPlanItem(
      { start: '08:00', end: '15:00', placeId: 'studio', activity: '写代码' },
      PLAN_CTX
    );
    assert.ok(long);
    assert.equal(long.startMinute, 480);
    assert.equal(long.endMinute, 780); // 300 分钟封顶
    assert.equal(long.endMinute - long.startMinute, 300);

    const exactTen = normalizeProposedPlanItem(
      { start: '08:00', end: '08:10', placeId: 'cafe', activity: '十分钟' },
      PLAN_CTX
    );
    assert.equal(exactTen?.endMinute, 490);
    assert.equal(exactTen?.startMinute, 480);
  });

  test('source 归一：未知 source→goal；promise/message 仅保留合法 ID；互斥', () => {
    const unknownSource = normalizeProposedPlanItem(
      { start: '08:00', end: '09:00', placeId: 'cafe', activity: '活动', source: '外星安排' },
      PLAN_CTX
    );
    assert.equal(unknownSource?.source, 'goal');

    const promiseWithoutId = normalizeProposedPlanItem(
      { start: '08:00', end: '09:00', placeId: 'cafe', activity: '活动', source: 'promise' },
      PLAN_CTX
    );
    assert.equal(promiseWithoutId?.source, 'goal');
    assert.equal(promiseWithoutId?.promiseId, undefined);

    const forgedPromise = normalizeProposedPlanItem(
      { start: '08:00', end: '09:00', placeId: 'cafe', activity: '活动', source: 'promise', promiseId: 'p-forged' },
      PLAN_CTX
    );
    assert.equal(forgedPromise?.source, 'goal');
    assert.equal(forgedPromise?.promiseId, undefined);

    const forgedMessage = normalizeProposedPlanItem(
      { start: '08:00', end: '09:00', placeId: 'cafe', activity: '活动', source: 'message', messageId: 'm-forged' },
      PLAN_CTX
    );
    assert.equal(forgedMessage?.source, 'goal');
    assert.equal(forgedMessage?.messageId, undefined);

    const validPromise = normalizeProposedPlanItem(
      { start: '08:00', end: '09:00', placeId: 'cafe', activity: '活动', source: 'goal', promiseId: 'p1' },
      PLAN_CTX
    );
    assert.equal(validPromise?.source, 'promise');
    assert.equal(validPromise?.promiseId, 'p1');
    assert.equal(validPromise?.messageId, undefined);

    const validMessage = normalizeProposedPlanItem(
      { start: '08:00', end: '09:00', placeId: 'cafe', activity: '活动', source: 'message', messageId: 'm2' },
      PLAN_CTX
    );
    assert.equal(validMessage?.source, 'message');
    assert.equal(validMessage?.messageId, 'm2');
    assert.equal(validMessage?.promiseId, undefined);

    // 同时给了合法 promiseId 与 messageId：promise 优先，messageId 被丢弃
    const both = normalizeProposedPlanItem(
      { start: '08:00', end: '09:00', placeId: 'cafe', activity: '活动', promiseId: 'p1', messageId: 'm1' },
      PLAN_CTX
    );
    assert.equal(both?.source, 'promise');
    assert.equal(both?.promiseId, 'p1');
    assert.equal(both?.messageId, undefined);

    // 带合法 messageId 且 source=promise（promiseId 缺失）：降级为 goal，但 messageId 仍保留？当前实现：
    // promiseId 为空 → source='goal'；messageId 合法但 source 不是 message/promise → 不再改 source，只保留 messageId。
    const odd = normalizeProposedPlanItem(
      { start: '08:00', end: '09:00', placeId: 'cafe', activity: '活动', source: 'promise', messageId: 'm1' },
      PLAN_CTX
    );
    assert.equal(odd?.source, 'goal');
    assert.equal(odd?.messageId, 'm1');
  });

  test('长度与默认值：activity 截断 28、reason 截断 48、默认 emoji/reason', () => {
    const long = normalizeProposedPlanItem(
      {
        start: '08:00',
        end: '09:00',
        placeId: 'cafe',
        activity: '一'.repeat(80),
        reason: '理'.repeat(120),
      },
      PLAN_CTX
    );
    assert.ok(long);
    assert.equal(Array.from(long.activity).length, 28);
    assert.equal(Array.from(long.reason).length, 48);
    assert.equal(long.emoji, '📌');
    assert.ok(long.activity.endsWith('…'));
    assert.ok(long.reason.endsWith('…'));
  });
});

/* -------------------------------------------------------------------------- */
describe('planning: parsePlanResponse 容错解析与回退信号', () => {
  test('JSON 对象（含 think 块与 markdown 围栏）被正确解析并排序', () => {
    const raw = [
      '<think>先想想大家今天要做什么……</think>',
      '```json',
      JSON.stringify({
        summary: '上午咖啡、下午写生，晚上整理画稿',
        items: [
          { start: '14:00', end: '15:30', placeId: 'park', activity: '去广场写生', emoji: '🎨', source: 'goal', reason: '找光影' },
          { start: '09:00', end: '10:00', placeId: 'cafe', activity: '喝咖啡', emoji: '☕', source: 'goal', reason: '提神' },
        ],
      }),
      '```',
    ].join('\n');
    const parsed = parsePlanResponse(raw, PLAN_CTX);
    assert.equal(parsed.summary, '上午咖啡、下午写生，晚上整理画稿');
    assert.equal(parsed.items.length, 2);
    assert.equal(parsed.items[0].startMinute, 540);
    assert.equal(parsed.items[1].startMinute, 840);
    assert.equal(parsed.items[1].activity, '去广场写生');
    assert.equal(parsed.items[1].emoji, '🎨');
  });

  test('JSON 数组 / plan 别名 也被接受', () => {
    const arr = parsePlanResponse(
      JSON.stringify([
        { start: '08:00', end: '09:00', placeId: 'bakery', activity: '买早餐', source: 'routine' },
      ]),
      PLAN_CTX
    );
    assert.equal(arr.items.length, 1);
    assert.equal(arr.items[0].placeId, 'bakery');

    const alias = parsePlanResponse(
      JSON.stringify({
        theme: '轻松的一天',
        plan: [{ start: '10:00', end: '11:00', placeId: 'library', activity: '看书', source: 'goal' }],
      }),
      PLAN_CTX
    );
    assert.equal(alias.summary, '轻松的一天');
    assert.equal(alias.items.length, 1);
    assert.equal(alias.items[0].placeId, 'library');
  });

  test('JSON 前面有含花括号的噪声/解释文字时仍能提取', () => {
    const raw =
      '说明：{这不是合法 JSON}，下面是正式计划：' +
      JSON.stringify({
        summary: '专注创作',
        items: [{ start: '10:00', end: '11:30', placeId: 'studio', activity: '画角色立绘', source: 'goal' }],
      }) +
      ' 以上。';
    const parsed = parsePlanResponse(raw, PLAN_CTX);
    assert.equal(parsed.summary, '专注创作');
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.items[0].placeId, 'studio');
  });

  test('纯文本行备选格式：HH:MM-HH:MM | place | activity | source | reason', () => {
    const raw = [
      '好的，这是今天的安排：',
      '1. 07:30-08:15 | cafe | 手冲咖啡品鉴 | goal | 推进咖啡会',
      '- 10:00-11:00｜library｜查阅地方志｜routine｜整理档案',
      '* 14:00–15:30 | 中心银杏广场 | 写生 | goal | 找光影',
      '随便一行没有时间的废话',
      '99:99-99:99 | cafe | 非法时间 | goal | x',
    ].join('\n');
    const parsed = parsePlanResponse(raw, PLAN_CTX);
    assert.equal(parsed.items.length, 3);
    assert.deepEqual(
      parsed.items.map((it) => [it.startMinute, it.endMinute, it.placeId, it.source]),
      [
        [450, 495, 'cafe', 'goal'],
        [600, 660, 'library', 'routine'],
        [840, 930, 'park', 'goal'],
      ]
    );
    assert.equal(parsed.items[0].reason, '推进咖啡会');
    assert.equal(parsed.items[2].placeId, 'park');
  });

  test('空响应 / 乱码 / 只有 think / 只有无效项 / 非字符串内容 → 空 items（触发规则兜底）', () => {
    for (const raw of [
      '',
      '   ',
      '这不是计划，只是一段闲聊。',
      '<think>只在思考里写了 08:00-09:00 | cafe | 喝咖啡 | goal</think>',
      '{"summary":"空计划","items":[]}',
      '{"summary":"全是坏项","items":[{"start":"25:00","end":"26:00","placeId":"cafe","activity":"x"},{"start":"08:00","end":"09:00","placeId":"mars","activity":"x"}]}',
      '{"summary":"没有 items"}',
      '[]',
      '{坏掉的 json',
      '```json\n{坏掉的 json\n```',
    ]) {
      const parsed = parsePlanResponse(raw, PLAN_CTX);
      assert.equal(parsed.items.length, 0, `应回退，raw=${JSON.stringify(raw.slice(0, 40))}`);
    }
    // 全是坏项的 JSON：行解析也失败 → 空；summary 仍可保留，但 items 为空时上层会走 fallback
    const allBad = parsePlanResponse(
      '{"summary":"只是一个标题","items":[{"start":"08:00","end":"09:00","placeId":"mars","activity":"x"}]}',
      PLAN_CTX
    );
    assert.equal(allBad.items.length, 0);
    assert.equal(allBad.summary, '只是一个标题');
  });

  test('部分无效项被剔除，合法项保留；最多 12 条；summary 截断 64', () => {
    const rawItems: unknown[] = [];
    for (let i = 0; i < 15; i++) {
      const start = 6 * 60 + i * 60;
      rawItems.push({
        start: `${String(Math.floor(start / 60)).padStart(2, '0')}:00`,
        end: `${String(Math.floor((start + 40) / 60)).padStart(2, '0')}:${String((start + 40) % 60).padStart(2, '0')}`,
        placeId: i % 3 === 0 ? 'cafe' : i % 3 === 1 ? 'park' : 'studio',
        activity: `活动${i}`,
        source: 'goal',
      });
    }
    rawItems.splice(2, 0, { start: 'bad', end: '09:00', placeId: 'cafe', activity: '坏项' });
    rawItems.push({ start: '10:00', end: '11:00', placeId: 'nowhere', activity: '坏地点' });
    const parsed = parsePlanResponse(
      JSON.stringify({ summary: '长'.repeat(100), items: rawItems }),
      PLAN_CTX
    );
    assert.equal(parsed.items.length, 12);
    assert.equal(Array.from(parsed.summary).length, 64);
    assert.ok(parsed.summary.endsWith('…'));
    for (let i = 1; i < parsed.items.length; i++) {
      assert.ok(parsed.items[i].startMinute >= parsed.items[i - 1].startMinute);
    }
    assert.ok(parsed.items.every((it) => it.placeId !== 'nowhere'));
  });
});

/* -------------------------------------------------------------------------- */
describe('planning: overlay / finalize / gap-fill 不变量', () => {
  test('overlayPlanItem：插入、拆分、嵌套覆盖均保持 0-1440 无缝无叠', () => {
    const routine = createRoutinePlanItems(linxia);
    assert.equal(routine.length, 7);
    assert.equal(routine[0].startMinute, 0);
    assert.equal(routine[routine.length - 1].endMinute, 1440);
    for (let i = 1; i < routine.length; i++) {
      assert.equal(routine[i].startMinute, routine[i - 1].endMinute);
    }

    const inserted = overlayPlanItem(routine, item({ startMinute: 13 * 60, endMinute: 14 * 60, placeId: 'park', source: 'goal' }));
    const inWindow = itemsInWindow(inserted, 13 * 60, 14 * 60);
    assert.equal(inWindow.length, 1);
    assert.equal(inWindow[0].placeId, 'park');
    assert.equal(totalPlannedMinutes({ day: 2, generatedAt: '', source: 'llm', summary: '', items: inserted }), DAY_MINUTES);
    assert.ok(inserted.every((it) => it.endMinute > it.startMinute));

    const nested = overlayPlanItem(routine, item({ startMinute: 10 * 60, endMinute: 10 * 60 + 30, placeId: 'park' }));
    assert.deepEqual(
      nested
        .filter((it) => it.placeId === 'cafe' && it.startMinute < 12 * 60)
        .map((it) => [it.startMinute, it.endMinute]),
      [
        [7 * 60, 10 * 60],
        [10 * 60 + 30, 12 * 60],
      ]
    );
    assert.equal(totalPlannedMinutes({ day: 2, generatedAt: '', source: 'llm', summary: '', items: nested }), DAY_MINUTES);

    const full = overlayPlanItem(routine, item({ startMinute: 0, endMinute: 1440, placeId: 'park', source: 'goal' }));
    assert.equal(full.length, 1);
    assert.equal(full[0].placeId, 'park');

    // 传入非法/空区间：不改变原数组，返回副本
    const untouched = overlayPlanItem(routine, item({ startMinute: 600, endMinute: 600 }));
    assert.deepEqual(untouched, routine);
    assert.notEqual(untouched, routine);

    // 越界 incoming 会被 clamp 到 [0,1440]
    const clamped = overlayPlanItem(routine, item({ startMinute: -30, endMinute: 30, placeId: 'park' }));
    assert.equal(clamped[0].startMinute, 0);
    assert.equal(clamped[0].endMinute, 30);
    assert.equal(totalPlannedMinutes({ day: 2, generatedAt: '', source: 'llm', summary: '', items: clamped }), DAY_MINUTES);
  });

  test('finalizePlanItems：乱序/重叠/越界/零时长/缺地点输入 → 合法全天且 id 唯一', () => {
    const messy: DailyPlanItem[] = [
      item({ startMinute: 100, endMinute: 200, placeId: 'cafe' }),
      item({ startMinute: 150, endMinute: 300, placeId: 'park' }), // 与上一条重叠 → 裁成 200-300
      item({ startMinute: 300, endMinute: 360, placeId: 'cafe' }),
      item({ startMinute: 1400, endMinute: 1500, placeId: 'park' }), // 结束越界
      item({ startMinute: 1380, endMinute: 1440, placeId: 'library' }),
      item({ startMinute: 700, endMinute: 700, placeId: 'cafe' }), // 0 时长
      item({ startMinute: 500, endMinute: 400, placeId: 'cafe' }), // 负时长
      item({ startMinute: 600, endMinute: 700, placeId: '' }), // 无地点
      item({ startMinute: Number.NaN, endMinute: 700, placeId: 'cafe' }),
      item({ startMinute: -100, endMinute: 50, placeId: 'bakery' }), // 起点越界 → 0-50
      item({ startMinute: 900, endMinute: 1000, placeId: 'studio' }),
    ];
    const top = item({ startMinute: 100, endMinute: 200, placeId: 'cafe' });
    for (const it of messy) it.id = it.id || top.id;

    const cleaned = finalizePlanItems(messy, [], 'home_oak');
    const plan: DailyPlan = { day: 2, generatedAt: '08:00', source: 'fallback', summary: '', items: cleaned };
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    assert.equal(totalPlannedMinutes(plan), DAY_MINUTES);

    // 早开始者胜出：park 的 150-300 被裁成 200-300
    const park = cleaned.filter((it) => it.placeId === 'park');
    const parkMid = park.find((it) => it.startMinute <= 250 && it.endMinute > 250);
    assert.deepEqual([parkMid?.startMinute, parkMid?.endMinute], [200, 300]);
    // 1380-1440 先占位 → 1400-1500 被整段丢弃
    assert.equal(cleaned.filter((it) => it.startMinute >= 1380).length, 1);
    assert.equal(cleaned.filter((it) => it.startMinute >= 1380)[0].placeId, 'library');
    // 空档由默认地点 rest 项补全（0-50 是越界 bakery 项裁剪后的合法段，不能当 rest）
    const restItems = cleaned.filter((it) => it.activity === '在家休息');
    assert.ok(restItems.length >= 3);
    assert.ok(restItems.every((it) => it.placeId === 'home_oak'));
    assert.equal(cleaned.find((it) => it.startMinute <= 60 && it.endMinute > 60)?.placeId, 'home_oak');
    // id 全局唯一且规范化
    const ids = cleaned.map((it) => it.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.every((id) => id.startsWith('plan-')));
  });

  test('finalizePlanItems：空输入 + 有 routine fillers 时仍填满 0-1440', () => {
    const routine = createRoutinePlanItems(linxia);
    const filled = finalizePlanItems([], routine, 'home_oak');
    const plan: DailyPlan = { day: 2, generatedAt: '', source: 'fallback', summary: '', items: filled };
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    assert.equal(filled.length, 7);
    assert.ok(filled.every((it) => it.source === 'routine'));
    // 每个 filler 都被裁剪进原时间段，且 id 唯一
    assert.equal(filled[0].startMinute, 0);
    assert.equal(filled[0].endMinute, 420);
    assert.equal(filled[6].endMinute, 1440);
  });

  test('fillPlanGaps：没有 filler 覆盖的空档用默认地点休息项补齐，filler 被裁剪不越界', () => {
    const filler = item({ startMinute: 100, endMinute: 200, placeId: 'cafe', activity: '被裁剪的 filler', source: 'routine' });
    const filled = fillPlanGaps([], [filler], 'home_oak');
    assert.deepEqual(
      filled.map((it) => [it.startMinute, it.endMinute, it.placeId, it.activity]),
      [
        [0, 100, 'home_oak', '在家休息'],
        [100, 200, 'cafe', '被裁剪的 filler'],
        [200, 1440, 'home_oak', '在家休息'],
      ]
    );

    // 已有 item 为 500-600，filler 100-200 + 550-700：只填 0-100、200-500、600-1440
    const existing = item({ startMinute: 500, endMinute: 600, placeId: 'park', activity: '已有安排', source: 'goal' });
    const filled2 = fillPlanGaps(
      [existing],
      [filler, item({ startMinute: 550, endMinute: 700, placeId: 'studio', activity: '重叠 filler', source: 'routine' })],
      'home_oak'
    );
    assert.equal(filled2[0].startMinute, 0);
    assert.equal(filled2[filled2.length - 1].endMinute, 1440);
    for (let i = 1; i < filled2.length; i++) {
      assert.equal(filled2[i].startMinute, filled2[i - 1].endMinute);
    }
    // 550-700 窗口：已有项 500-600 保留；filler 550-700 只填到 600-700（不覆盖已有项）
    const overlap = itemsInWindow(filled2, 550, 700);
    assert.deepEqual(
      overlap.map((it) => [it.startMinute, it.endMinute, it.activity]),
      [
        [500, 600, '已有安排'],
        [600, 700, '重叠 filler'],
      ]
    );
  });

  test('createRoutinePlanItems：跳过非法/零时长作息，按开始时间排序', () => {
    const custom = {
      ...linxia,
      schedule: [
        { startHour: 14, endHour: 18, placeId: 'cafe', activity: '下午' },
        { startHour: 8, endHour: 8, placeId: 'park', activity: '零时长' },
        { startHour: Number.NaN, endHour: 9, placeId: 'park', activity: 'NaN' },
        { startHour: 7, endHour: 5, placeId: 'park', activity: '倒挂' },
        { startHour: 8, endHour: 9, placeId: 'bakery', activity: '早餐' },
      ],
    } as unknown as AgentState;
    const created = createRoutinePlanItems(custom);
    assert.equal(created.length, 2);
    assert.deepEqual(
      created.map((it) => [it.startMinute, it.endMinute, it.placeId]),
      [
        [480, 540, 'bakery'],
        [840, 1080, 'cafe'],
      ]
    );
    assert.ok(created.every((it) => it.id.startsWith('routine-')));
  });
});

/* -------------------------------------------------------------------------- */
describe('planning: 规则兜底计划 buildDailyPlan / buildFallbackPlan', () => {
  test('无消息无约定：全天合法、含个人目标项、summary 可读', () => {
    const plan = fallbackPlan();
    assert.equal(plan.day, 2);
    assert.equal(plan.source, 'fallback');
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    assert.equal(plan.items.filter((it) => it.source === 'message').length, 0);
    assert.equal(plan.items.filter((it) => it.source === 'promise').length, 0);
    const goalItems = plan.items.filter((it) => it.source === 'goal');
    assert.equal(goalItems.length, 1);
    // 林夏：咖啡馆 14-18 是工作时段 → 目标排 14:00-15:30
    assert.equal(goalItems[0].placeId, 'cafe');
    assert.equal(goalItems[0].startMinute, 840);
    assert.equal(goalItems[0].endMinute, 930);
    assert.equal(goalItems[0].emoji, '🎯');
    assert.ok(goalItems[0].activity.includes('手冲咖啡品鉴会'));
    assert.ok(goalItems[0].reason.startsWith('个人目标：'));
    assert.equal(plan.summary, '围绕「办一场手冲咖啡品鉴会」安排一天，劳逸结合。');
  });

  test('buildFallbackPlan 与 buildDailyPlan(source=fallback) 等价', () => {
    const a = buildFallbackPlan({ agent: linxia, day: 2, nowTimeStr: '08:00', places });
    const b = fallbackPlan();
    assert.deepEqual(a, b);
  });

  test('目标项：工作时段不足 60 分钟/无可用地点时返回 null，不破坏全天覆盖', () => {
    const noGoal = { ...linxia, goal: { id: 'g', title: '', detail: '' } } as AgentState;
    assert.equal(buildGoalPlanItem(noGoal, places), null);

    const tiny = {
      ...linxia,
      schedule: [
        { startHour: 0, endHour: 8, placeId: 'home_oak', activity: '睡觉' },
        { startHour: 8, endHour: 8.75, placeId: 'cafe', activity: '只开 45 分钟' },
        { startHour: 9, endHour: 24, placeId: 'home_oak', activity: '回家' },
      ],
    } as AgentState;
    assert.equal(buildGoalPlanItem(tiny, places), null);
    const plan = buildDailyPlan({ agent: tiny, day: 2, source: 'fallback', summary: '', proposed: [], promises: [], messages: [], nowTimeStr: '08:00', places });
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    assert.equal(plan.items.filter((it) => it.source === 'goal').length, 0);
  });

  test('已知消息：最多 2 条、按 importance 优先、冷消息/他人消息/未知消息不排入', () => {
    const mA = townMessage({
      id: 'msg-a',
      title: '露天电影',
      content: '今晚广场有露天电影，记得带上毯子',
      kind: 'event',
      importance: 9,
      targetPlaceId: 'park',
      targetPlaceName: '中心银杏广场',
      knownBy: knownBy('linxia', '林夏'),
    });
    const mB = townMessage({
      id: 'msg-b',
      title: '秋季市集',
      content: '下周末银杏广场要举办秋季市集',
      kind: 'event',
      importance: 6,
      knownBy: knownBy('linxia', '林夏'),
    });
    const mCold = townMessage({
      id: 'msg-cold',
      title: '已经冷却但很重要',
      importance: 10,
      status: 'cold',
      knownBy: knownBy('linxia', '林夏'),
    });
    const mOther = townMessage({
      id: 'msg-other',
      title: '只有苏晴知道',
      importance: 10,
      knownBy: knownBy('suqing', '苏晴'),
    });

    const plan = fallbackPlan({ messages: [mA, mB, mCold, mOther] });
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    const msgItems = plan.items.filter((it) => it.source === 'message');
    assert.equal(msgItems.length, 2);
    assert.deepEqual(msgItems.map((it) => it.messageId).sort(), ['msg-a', 'msg-b']);
    const itemA = msgItems.find((it) => it.messageId === 'msg-a')!;
    const itemB = msgItems.find((it) => it.messageId === 'msg-b')!;
    assert.equal(itemA.placeId, 'park'); // 张贴/指向公共地点时去该地点留意
    assert.ok(itemA.activity.includes('露天电影'));
    assert.ok(itemA.reason.includes('听说了活动'));
    assert.ok(itemB.activity.includes('秋季市集'));
    assert.equal(itemB.placeId, 'bakery');
    // 消息项之间、消息项与目标项之间均不重叠
    const goalItem = plan.items.find((it) => it.source === 'goal')!;
    const windows = [...msgItems, goalItem].map((it) => [it.startMinute, it.endMinute] as [number, number]);
    for (let i = 0; i < windows.length; i++) {
      for (let j = i + 1; j < windows.length; j++) {
        assert.ok(
          windows[i][1] <= windows[j][0] || windows[j][1] <= windows[i][0],
          `窗口重叠 ${JSON.stringify(windows[i])} vs ${JSON.stringify(windows[j])}`
        );
      }
    }
  });

  test('buildMessagePlanItems：home_* 目标地点不作为外出目的地；最多 2 条；未知消息忽略', () => {
    const homePost = townMessage({
      id: 'msg-home',
      title: '家门口的通知',
      content: '通知内容足够长',
      targetPlaceId: 'home_oak',
      targetPlaceName: '橡木合租屋',
      importance: 10,
      knownBy: knownBy('linxia', '林夏'),
    });
    const unknown = townMessage({
      id: 'msg-unknown',
      title: '林夏不知道',
      importance: 10,
      knownBy: knownBy('suqing', '苏晴'),
    });
    const built = buildMessagePlanItems(linxia, [homePost, unknown], places);
    assert.equal(built.length, 1);
    assert.ok(!built[0].placeId.startsWith('home_'));
    assert.equal(built[0].messageId, 'msg-home');

    const many = ['1', '2', '3'].map((n) =>
      townMessage({
        id: `msg-many-${n}`,
        title: `消息${n}`,
        importance: 10 - Number(n),
        knownBy: knownBy('linxia', '林夏'),
      })
    );
    const limited = buildMessagePlanItems(linxia, many, places);
    assert.equal(limited.length, 2);
    assert.deepEqual(limited.map((it) => it.messageId).sort(), ['msg-many-1', 'msg-many-2']);
  });

  test('fallback：作息有空档时用默认地点休息项补齐', () => {
    const holed = {
      ...linxia,
      schedule: [
        { startHour: 0, endHour: 7, placeId: 'home_oak', activity: '睡觉', emoji: '💤' },
        { startHour: 7, endHour: 12, placeId: 'cafe', activity: '冲咖啡', emoji: '☕' },
        { startHour: 14, endHour: 18, placeId: 'cafe', activity: '研发新品', emoji: '✨' },
        { startHour: 18, endHour: 24, placeId: 'home_oak', activity: '回家', emoji: '🏠' },
      ],
    } as AgentState;
    const plan = buildDailyPlan({ agent: holed, day: 2, source: 'fallback', summary: '', proposed: [], promises: [], messages: [], nowTimeStr: '08:00', places });
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    // 12:00-14:00 原本没有作息 → 由 rest 项填充 home_oak
    const gapItems = plan.items.filter((it) => it.startMinute < 840 && it.endMinute > 720 && it.placeId === 'home_oak');
    assert.ok(gapItems.length >= 1);
    assert.equal(totalPlannedMinutes(plan), DAY_MINUTES);
  });

  test('LLM 合法提案优先：source 保留 llm、summary 采用、重叠被消解、非法项被过滤', () => {
    const proposals = [
      item({ startMinute: 9 * 60, endMinute: 10 * 60, placeId: 'cafe', activity: '手冲咖啡', source: 'goal', reason: '推进咖啡会' }),
      item({ startMinute: 10 * 60 + 30, endMinute: 11 * 60 + 30, placeId: 'park', activity: '写生', source: 'goal', reason: '找光影' }),
      item({ startMinute: 10 * 60, endMinute: 11 * 60, placeId: 'studio', activity: '与写生重叠的安排', source: 'need', reason: '测试重叠' }),
      item({ startMinute: 12 * 60, endMinute: 13 * 60, placeId: 'nowhere', activity: '非法地点', source: 'goal', reason: '应被丢弃' }),
    ];
    const plan = buildDailyPlan({
      agent: linxia,
      day: 2,
      source: 'llm',
      summary: '上午咖啡与写生',
      proposed: proposals,
      promises: [],
      messages: [],
      nowTimeStr: '08:00',
      places,
    });
    assert.equal(plan.source, 'llm');
    assert.equal(plan.summary, '上午咖啡与写生');
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    // 非法地点提案不进入计划
    assert.equal(plan.items.some((it) => it.activity === '非法地点'), false);
    // 三个合法提案按开始时间 overlay：9-10、10-10:30、10:30-11:30
    assert.deepEqual(itemsInWindow(plan.items, 9 * 60, 10 * 60).map((it) => it.placeId), ['cafe']);
    assert.deepEqual(
      itemsInWindow(plan.items, 10 * 60, 11 * 60 + 30).map((it) => [it.startMinute, it.endMinute, it.placeId]),
      [
        [600, 630, 'studio'],
        [630, 690, 'park'],
      ]
    );
    assert.deepEqual(itemsInWindow(plan.items, 10 * 60 + 30, 11 * 60 + 30).map((it) => it.activity), ['写生']);
    // 目标/消息提示类自动项不应被额外塞入（LLM 已有安排且无已知消息）
    assert.equal(plan.items.filter((it) => it.source === 'goal' && it.placeId === 'bakery').length, 0);
  });

  test('LLM 忽略已知消息时，兜底补上消息项', () => {
    const known = townMessage({
      id: 'm-known',
      title: '秋季市集',
      content: '下周末银杏广场要举办秋季市集，欢迎大家来摆摊',
      importance: 9,
      knownBy: knownBy('linxia', '林夏'),
    });
    const plan = buildDailyPlan({
      agent: linxia,
      day: 2,
      source: 'llm',
      summary: '专注咖啡的一天',
      proposed: [
        item({ startMinute: 8 * 60, endMinute: 9 * 60, placeId: 'cafe', activity: '备豆子', source: 'goal' }),
        item({ startMinute: 9 * 60, endMinute: 10 * 60, placeId: 'cafe', activity: '冲煮咖啡', source: 'goal' }),
      ],
      promises: [],
      messages: [known],
      nowTimeStr: '08:00',
      places,
    });
    assert.equal(plan.source, 'llm');
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    const msgItems = plan.items.filter((it) => it.source === 'message');
    assert.equal(msgItems.length, 1);
    assert.equal(msgItems[0].messageId, 'm-known');
    assert.ok(msgItems[0].activity.includes('秋季市集'));
  });

  test('LLM 已主动安排消息项（合法 messageId）时不再重复追加', () => {
    const known = townMessage({
      id: 'm-known',
      title: '秋季市集',
      content: '下周末银杏广场要举办秋季市集，欢迎大家来摆摊',
      importance: 9,
      knownBy: knownBy('linxia', '林夏'),
    });
    const plan = buildDailyPlan({
      agent: linxia,
      day: 2,
      source: 'llm',
      summary: '去市集看看',
      proposed: [
        {
          ...item({ startMinute: 8 * 60, endMinute: 8 * 60 + 30, placeId: 'park', activity: '去广场打听市集', source: 'message' }),
          messageId: 'm-known',
        },
        item({ startMinute: 9 * 60, endMinute: 10 * 60, placeId: 'cafe', activity: '备豆子', source: 'goal' }),
      ],
      promises: [],
      messages: [known],
      nowTimeStr: '08:00',
      places,
    });
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    const msgItems = plan.items.filter((it) => it.source === 'message');
    assert.equal(msgItems.length, 1);
    assert.equal(msgItems[0].messageId, 'm-known');
    assert.ok(msgItems[0].activity.includes('打听市集'));
  });

  test('LLM 全部提案非法 → 透明降级为规则兜底（source=fallback，summary 用兜底）', () => {
    const plan = buildDailyPlan({
      agent: linxia,
      day: 2,
      source: 'llm',
      summary: '这是 LLM 的坏摘要',
      proposed: [
        item({ startMinute: 8 * 60, endMinute: 9 * 60, placeId: 'nowhere', activity: '非法地点', source: 'goal' }),
        item({ startMinute: 10 * 60, endMinute: 10 * 60, placeId: 'cafe', activity: '零时长', source: 'goal' }),
        item({ startMinute: Number.NaN, endMinute: 720, placeId: 'cafe', activity: '坏时间', source: 'goal' }),
      ],
      promises: [],
      messages: [],
      nowTimeStr: '08:00',
      places,
    });
    assert.equal(plan.source, 'fallback');
    assert.equal(plan.summary, '围绕「办一场手冲咖啡品鉴会」安排一天，劳逸结合。');
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    assert.equal(plan.items.filter((it) => it.source === 'goal').length, 1);
    assert.equal(plan.items.some((it) => it.activity === '非法地点'), false);
  });

  test('buildDailyPlan 对直接传入的越界 proposed 只做 [0,1440] clamp（06:00/23:00 的精细裁剪由 normalizeProposedPlanItem 负责）', () => {
    const plan = buildDailyPlan({
      agent: linxia,
      day: 2,
      source: 'llm',
      summary: '早晚都安排',
      proposed: [
        { ...item({ startMinute: 5 * 60, endMinute: 6 * 60 + 30, placeId: 'cafe', activity: '早起', source: 'goal' }) },
        { ...item({ startMinute: 22 * 60 + 30, endMinute: 23 * 60 + 40, placeId: 'home_oak', activity: '睡前', source: 'routine' }) },
      ],
      promises: [],
      messages: [],
      nowTimeStr: '08:00',
      places,
    });
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    // 本项目真实路径里 proposed 已经过 normalizeProposedPlanItem（06:00 起、23:00 止）；
    // 这里直接构造的原始 05:00-06:30 / 22:30-23:40 只会被 overlaySafe clamp 到 [0,1440]，
    // 仍应保证无重叠、覆盖完整。
    const early = plan.items.find((it) => it.activity === '早起');
    assert.deepEqual([early?.startMinute, early?.endMinute, early?.placeId], [300, 390, 'cafe']);
    const late = plan.items.find((it) => it.activity === '睡前');
    assert.deepEqual([late?.startMinute, late?.endMinute, late?.placeId], [1350, 1420, 'home_oak']);
  });
});

/* -------------------------------------------------------------------------- */
describe('planning: 约定进入/更新计划', () => {
  const p1 = makePromise({
    id: 'p1',
    day: 2,
    startMinute: 10 * 60,
    endMinute: 11 * 60,
    placeId: 'park',
    placeName: '中心银杏广场',
    activity: '一起散步',
    makerId: 'linxia',
    makerName: '林夏',
    partnerId: 'suqing',
    partnerName: '苏晴',
  }) as PromiseRecord;

  test('buildDailyPlan：pending 约定压过 LLM 提案被完整保留；其他状态/日期/无关居民不进入', () => {
    const plan = buildDailyPlan({
      agent: linxia,
      day: 2,
      source: 'llm',
      summary: '写生与约定',
      proposed: [
        item({ startMinute: 9 * 60 + 30, endMinute: 10 * 60 + 30, placeId: 'cafe', activity: '原计划喝咖啡', source: 'goal' }),
      ],
      promises: [
        p1,
        { ...p1, id: 'p-kept', status: 'kept' },
        { ...p1, id: 'p-broken', status: 'broken' },
        { ...p1, id: 'p-otherday', day: 3 },
        { ...p1, id: 'p-otherpair', makerId: 'ajie', makerName: '阿杰', partnerId: 'xunuo', partnerName: '许诺' },
        { ...p1, id: 'p-badplace', placeId: 'mars' },
      ],
      messages: [],
      nowTimeStr: '08:00',
      places,
    });
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    const promItems = plan.items.filter((it) => it.source === 'promise');
    assert.equal(promItems.length, 1);
    assert.equal(promItems[0].promiseId, 'p1');
    assert.deepEqual([promItems[0].startMinute, promItems[0].endMinute, promItems[0].placeId], [600, 660, 'park']);
    // 原 9:30-10:30 提案被裁成 9:30-10:00 保留在约定之前
    const before = plan.items.find((it) => it.activity === '原计划喝咖啡');
    assert.deepEqual([before?.startMinute, before?.endMinute], [570, 600]);
    // 约定项不重复
    assert.equal(plan.items.filter((it) => it.promiseId === 'p1').length, 1);
    assert.ok(promItems[0].reason.includes('苏晴'));
    assert.equal(promItems[0].activity, '一起散步');
    assert.equal(promItems[0].emoji, '🤝');
  });

  test('promisePlanItemFor：从对方视角 reason 用另一方名字；end<=start 时补 60 分钟', () => {
    const fromMaker = promisePlanItemFor(p1, 'linxia');
    assert.ok(fromMaker.reason.includes('苏晴'));
    const fromPartner = promisePlanItemFor(p1, 'suqing');
    assert.ok(fromPartner.reason.includes('林夏'));
    assert.equal(fromMaker.id, 'promise-p1');
    assert.equal(fromMaker.promiseId, 'p1');

    const broken = promisePlanItemFor(makePromise({ id: 'p2', startMinute: 700, endMinute: 700 }) as PromiseRecord, 'linxia');
    assert.deepEqual([broken.startMinute, broken.endMinute], [700, 760]);
    const late = promisePlanItemFor(makePromise({ id: 'p3', startMinute: 1400, endMinute: 1500 }) as PromiseRecord, 'linxia');
    assert.deepEqual([late.startMinute, late.endMinute], [1400, 1440]);
  });

  test('两个约定窗口重叠时：后开始者完整保留，先开始者被裁短，仍保持 0-1440 无缝', () => {
    const first = makePromise({ id: 'p-first', day: 2, startMinute: 600, endMinute: 660, placeId: 'park' }) as PromiseRecord;
    const second = makePromise({ id: 'p-second', day: 2, startMinute: 630, endMinute: 690, placeId: 'cafe', placeName: '晨光咖啡馆' }) as PromiseRecord;
    const plan = buildDailyPlan({
      agent: linxia,
      day: 2,
      source: 'fallback',
      summary: '',
      proposed: [],
      promises: [first, second],
      messages: [],
      nowTimeStr: '08:00',
      places,
    });
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    const firstItem = plan.items.find((it) => it.promiseId === 'p-first')!;
    const secondItem = plan.items.find((it) => it.promiseId === 'p-second')!;
    assert.deepEqual([firstItem.startMinute, firstItem.endMinute], [600, 630]);
    assert.deepEqual([secondItem.startMinute, secondItem.endMinute], [630, 690]);
    assert.equal(firstItem.placeId, 'park');
    assert.equal(secondItem.placeId, 'cafe');
  });

  test('applyPromiseToPlan：同日参与者→插入且不改原 plan；异日/无关居民/未知地点/null 原样返回', () => {
    const base = fallbackPlan();
    const baseSnapshot = JSON.stringify(base);
    assert.equal(base.items.filter((it) => it.source === 'promise').length, 0);

    const patched = applyPromiseToPlan(base, p1, 'linxia', places);
    assert.ok(patched);
    assert.notEqual(patched, base);
    assert.equal(JSON.stringify(base), baseSnapshot, '原 plan 不应被原地修改');
    assert.deepEqual(planInvariantErrors(patched, placeIds), []);
    const promItems = patched.items.filter((it) => it.promiseId === 'p1');
    assert.equal(promItems.length, 1);
    assert.deepEqual([promItems[0].startMinute, promItems[0].endMinute, promItems[0].placeId], [600, 660, 'park']);
    assert.equal(patched.day, base.day);
    assert.equal(patched.source, base.source);
    assert.equal(patched.summary, base.summary);

    // 另一方的 plan 也应有同一约定，且 reason 指向对方
    const partnerPlan = applyPromiseToPlan(base, p1, 'suqing', places);
    assert.ok(partnerPlan);
    assert.ok(partnerPlan.items.find((it) => it.promiseId === 'p1')?.reason.includes('林夏'));

    // 重复 apply 不会产生重复约定项，仍保持合法
    const again = applyPromiseToPlan(patched, p1, 'linxia', places);
    assert.ok(again);
    assert.equal(again.items.filter((it) => it.promiseId === 'p1').length, 1);
    assert.deepEqual(planInvariantErrors(again, placeIds), []);

    // 各种 no-op：返回同一对象
    assert.equal(applyPromiseToPlan(base, { ...p1, day: 3 } as PromiseRecord, 'linxia', places), base);
    assert.equal(applyPromiseToPlan(base, p1, 'ajie', places), base);
    assert.equal(applyPromiseToPlan(base, { ...p1, placeId: 'mars' } as PromiseRecord, 'linxia', places), base);
    assert.equal(applyPromiseToPlan(null, p1, 'linxia', places), null);
    assert.equal(applyPromiseToPlan(undefined, p1, 'linxia', places), null);
  });

  test('parsePlanResponse + promises 上下文：只有 day/start/end/place 全匹配的 promise 提案保留身份', () => {
    const real = { id: 'p-ctx', day: 2, startMinute: 16 * 60, endMinute: 17 * 60, placeId: 'park' };
    const parseCtx = { day: 2, places, promiseIds: ['p-ctx'], promises: [real], messageIds: [] };
    const parseOne = (raw: Record<string, unknown>) =>
      parsePlanResponse(JSON.stringify({ summary: 's', items: [raw] }), parseCtx).items[0];

    // 完全一致 → 保留 promise 身份
    const exact = parseOne({ start: '16:00', end: '17:00', placeId: 'park', activity: '一起散步', source: 'promise', promiseId: 'p-ctx' });
    assert.equal(exact?.source, 'promise');
    assert.equal(exact?.promiseId, 'p-ctx');
    assert.equal(exact?.messageId, undefined);

    // 时间不符 → 降级 goal 并剥离 promiseId
    const wrongTime = parseOne({ start: '16:30', end: '17:30', placeId: 'park', activity: '一起散步', source: 'promise', promiseId: 'p-ctx' });
    assert.equal(wrongTime?.source, 'goal');
    assert.equal(wrongTime?.promiseId, undefined);
    // 地点不符
    const wrongPlace = parseOne({ start: '16:00', end: '17:00', placeId: 'cafe', activity: '一起散步', source: 'promise', promiseId: 'p-ctx' });
    assert.equal(wrongPlace?.source, 'goal');
    assert.equal(wrongPlace?.promiseId, undefined);
    // 时长不符
    const wrongEnd = parseOne({ start: '16:00', end: '17:30', placeId: 'park', activity: '一起散步', source: 'promise', promiseId: 'p-ctx' });
    assert.equal(wrongEnd?.source, 'goal');
    assert.equal(wrongEnd?.promiseId, undefined);
    // 约定不在当前计划日（day 3）→ 同样不匹配
    const wrongDay = parsePlanResponse(
      JSON.stringify({
        summary: 's',
        items: [{ start: '16:00', end: '17:00', placeId: 'park', activity: '一起散步', source: 'promise', promiseId: 'p-ctx' }],
      }),
      { day: 3, places, promiseIds: ['p-ctx'], promises: [real], messageIds: [] }
    ).items[0];
    assert.equal(wrongDay?.source, 'goal');
    assert.equal(wrongDay?.promiseId, undefined);
    // 未传 ctx.promises（旧调用方）时只校验 promiseId 归属，保持旧行为
    const legacy = parsePlanResponse(
      JSON.stringify({
        summary: 's',
        items: [{ start: '10:00', end: '11:00', placeId: 'cafe', activity: '喝咖啡', source: 'promise', promiseId: 'p-ctx' }],
      }),
      { day: 2, places, promiseIds: ['p-ctx'], messageIds: [] }
    ).items[0];
    assert.equal(legacy?.source, 'promise');
    assert.equal(legacy?.promiseId, 'p-ctx');
  });

  test('旧档/坏档 plan：applyPromiseToPlan 不会因约定落在已有 message 窗口上而破坏覆盖', () => {
    const m = townMessage({
      id: 'm1',
      title: '市集',
      content: '周末广场有市集',
      importance: 9,
      knownBy: knownBy('linxia', '林夏'),
    });
    const base = fallbackPlan({ messages: [m] });
    const patched = applyPromiseToPlan(base, makePromise({ id: 'p-mid', day: 2, startMinute: 780, endMinute: 810, placeId: 'park' }) as PromiseRecord, 'linxia', places)!;
    assert.deepEqual(planInvariantErrors(patched, placeIds), []);
    assert.equal(patched.items.filter((it) => it.promiseId === 'p-mid').length, 1);
    assert.deepEqual([patched.items.find((it) => it.promiseId === 'p-mid')!.startMinute, patched.items.find((it) => it.promiseId === 'p-mid')!.endMinute], [780, 810]);
    // 原消息项仍在（被约定裁短/切开但 messageId 至少保留一处）
    assert.ok(patched.items.some((it) => it.messageId === 'm1'));
  });
});

/* -------------------------------------------------------------------------- */
describe('planning: 给已生成的计划补消息项 applyMessageToPlan', () => {
  const mA = townMessage({
    id: 'msg-a',
    title: '露天电影',
    content: '今晚广场有露天电影，记得带上毯子',
    kind: 'event',
    importance: 9,
    knownBy: knownBy('suqing', '苏晴'),
  });
  const mB = townMessage({
    id: 'msg-b',
    title: '秋季市集',
    content: '下周末银杏广场要举办秋季市集',
    kind: 'event',
    importance: 8,
    knownBy: knownBy('suqing', '苏晴'),
  });
  const mC = townMessage({
    id: 'msg-c',
    title: '工坊停电',
    content: '创客工坊明天上午停电检修',
    kind: 'incident',
    importance: 7,
    knownBy: knownBy('suqing', '苏晴'),
  });
  const base = fallbackPlan({ agent: suqing });

  test('首次补入 message 项：保持全天合法、项指向消息、原目标项保留', () => {
    assert.equal(base.items.filter((it) => it.source === 'message').length, 0);
    const patched = applyMessageToPlan(base, suqing, mA, places)!;
    assert.ok(patched);
    assert.notEqual(patched, base);
    assert.equal(base.items.filter((it) => it.source === 'message').length, 0, '原 plan 不应被修改');
    assert.deepEqual(planInvariantErrors(patched, placeIds), []);
    const msgItems = patched.items.filter((it) => it.source === 'message');
    assert.equal(msgItems.length, 1);
    assert.equal(msgItems[0].messageId, 'msg-a');
    assert.ok(msgItems[0].activity.includes('露天电影'));
    assert.ok(!msgItems[0].placeId.startsWith('home_'));
    assert.ok(patched.items.some((it) => it.source === 'goal'), '原目标项必须保留');
  });

  test('重复补同一条消息 / 冷消息 / 不知道的消息 / 非 active → 返回同一对象 no-op', () => {
    const patched = applyMessageToPlan(base, suqing, mA, places)!;
    assert.equal(applyMessageToPlan(patched, suqing, mA, places), patched);
    assert.equal(applyMessageToPlan(base, suqing, { ...mA, status: 'cold' } as TownMessage, places), base);
    assert.equal(applyMessageToPlan(base, suqing, { ...mA, knownBy: knownBy('linxia', '林夏') } as TownMessage, places), base);
    assert.equal(applyMessageToPlan(null, suqing, mA, places), null);
    // 未知地点列表导致无候选 → no-op
    assert.equal(applyMessageToPlan(base, suqing, mA, []), base);
  });

  test('计划已有 2 条 message 项时不再追加（上限 2）', () => {
    const seeded = fallbackPlan({ agent: suqing, messages: [mA, mB] });
    assert.equal(seeded.items.filter((it) => it.source === 'message').length, 2);
    assert.equal(applyMessageToPlan(seeded, suqing, mC, places), seeded);
  });

  // QA P2 回归：第二条消息必须避开 plan 里已有的 message 项（buildMessagePlanItems 的 avoid），
  // 而不是覆盖第一条；仍受“最多 2 条 message 项”上限约束（见上一个用例）。
  test('两条不同消息先后到达：同时保留两个 message 项（不重叠、覆盖仍完整）', () => {
    const p1 = applyMessageToPlan(base, suqing, mA, places)!;
    const p2 = applyMessageToPlan(p1, suqing, mB, places)!;
    assert.deepEqual(planInvariantErrors(p2, placeIds), []);
    const msgItems = p2.items.filter((it) => it.source === 'message');
    assert.equal(msgItems.length, 2);
    assert.deepEqual(msgItems.map((it) => it.messageId).sort(), ['msg-a', 'msg-b']);
    // 苏晴：目标 13:00-14:30；第一条落在 bakery 08:45-09:15（原 preferred），
    // 第二条避开后落在同一 routine 块（面包铺 08:00-10:00）内的 08:15-08:45。
    const byId = new Map(msgItems.map((it) => [it.messageId, it]));
    assert.deepEqual(
      [byId.get('msg-a')!.startMinute, byId.get('msg-a')!.endMinute, byId.get('msg-a')!.placeId],
      [525, 555, 'bakery']
    );
    assert.deepEqual(
      [byId.get('msg-b')!.startMinute, byId.get('msg-b')!.endMinute, byId.get('msg-b')!.placeId],
      [495, 525, 'bakery']
    );
    for (let i = 0; i < msgItems.length; i++) {
      for (let j = i + 1; j < msgItems.length; j++) {
        assert.ok(
          msgItems[i].endMinute <= msgItems[j].startMinute || msgItems[j].endMinute <= msgItems[i].startMinute,
          '两条 message 项不应重叠'
        );
      }
    }
    // 原有目标项仍在，全天覆盖仍为 1440
    assert.ok(p2.items.some((it) => it.source === 'goal'));
    assert.equal(totalPlannedMinutes(p2), DAY_MINUTES);
    // 第三条消息到达时已有 2 条 message 项 → 上限生效，no-op
    assert.equal(applyMessageToPlan(p2, suqing, mC, places), p2);
    assert.equal(p2.items.filter((it) => it.source === 'message').length, 2);
  });
});

/* -------------------------------------------------------------------------- */
describe('planning: 当前项 / 下一项 / 到期约定查询', () => {
  const plan = fallbackPlan();

  test('getCurrentPlanItem：边界 [start, end)，1440 回绕到 0，非整分钟向下取整', () => {
    assert.equal(getCurrentPlanItem(plan, 0)?.placeId, 'home_oak');
    assert.equal(getCurrentPlanItem(plan, 6 * 60 + 59)?.placeId, 'home_oak');
    assert.equal(getCurrentPlanItem(plan, 7 * 60)?.placeId, 'cafe');
    assert.equal(getCurrentPlanItem(plan, 23 * 60 + 59)?.endMinute, 1440);
    assert.equal(getCurrentPlanItem(plan, 1440)?.placeId, 'home_oak'); // 回绕
    assert.equal(getCurrentPlanItem(plan, -1)?.placeId, 'home_oak'); // 回绕到 1439
    assert.equal(getCurrentPlanItem(plan, 10 * 60 + 0.9)?.startMinute <= 600, true);
    assert.equal(getCurrentPlanItem(null, 600), null);
    assert.equal(getCurrentPlanItem({ ...plan, items: [] }, 600), null);
  });

  test('getCurrentPlanItemForDay：plan.day 不匹配直接 null；getNextPlanItem 只找严格之后的项', () => {
    assert.equal(getCurrentPlanItemForDay(plan, 2, 600)?.placeId, 'cafe');
    assert.equal(getCurrentPlanItemForDay(plan, 3, 600), null);
    assert.equal(getCurrentPlanItemForDay(null, 2, 600), null);
    // 08:00 正处于 cafe 7-12 中：下一项从 12:00 开始
    const next = getNextPlanItem(plan, 8 * 60);
    assert.equal(next?.startMinute, 12 * 60);
    // 恰好在某 item 起点：仍找严格 > 的下一项
    const nextAtStart = getNextPlanItem(plan, 7 * 60);
    assert.ok(nextAtStart && nextAtStart.startMinute > 7 * 60);
    assert.equal(getNextPlanItem(plan, 1440), null);
    assert.equal(getNextPlanItem(null, 0), null);
  });

  test('getDuePromiseForAgent：窗口 [start-lead, end] 两端闭区间；leadMinutes 可调', () => {
    const p = makePromise({ id: 'due', day: 2, startMinute: 600, endMinute: 660 }) as PromiseRecord;
    assert.equal(getDuePromiseForAgent('linxia', [p], 2, 589), null);
    assert.equal(getDuePromiseForAgent('linxia', [p], 2, 590)?.id, 'due'); // start-10
    assert.equal(getDuePromiseForAgent('linxia', [p], 2, 600)?.id, 'due');
    assert.equal(getDuePromiseForAgent('linxia', [p], 2, 660)?.id, 'due'); // end inclusive
    assert.equal(getDuePromiseForAgent('linxia', [p], 2, 661), null);
    assert.equal(getDuePromiseForAgent('suqing', [p], 2, 600)?.id, 'due'); // partner 也到期
    assert.equal(getDuePromiseForAgent('linxia', [p], 2, 600, 0)?.id, 'due');
    assert.equal(getDuePromiseForAgent('linxia', [p], 2, 599, 0), null);
    assert.equal(getDuePromiseForAgent('linxia', [p], 2, 600, 30)?.id, 'due');
    assert.equal(getDuePromiseForAgent('linxia', [p], 2, 569, 30), null);
    assert.equal(getDuePromiseForAgent('linxia', [p], 2, 570, 30)?.id, 'due');
  });

  test('getDuePromiseForAgent：状态/日期/参与人过滤；最早开始者优先，同开始取更早结束', () => {
    const pending = makePromise({ id: 'pending', day: 2, startMinute: 600, endMinute: 660 }) as PromiseRecord;
    const kept = makePromise({ id: 'kept', day: 2, startMinute: 590, endMinute: 650, status: 'kept' }) as PromiseRecord;
    const broken = makePromise({ id: 'broken', day: 2, startMinute: 590, endMinute: 650, status: 'broken' }) as PromiseRecord;
    const otherDay = makePromise({ id: 'other-day', day: 3, startMinute: 600, endMinute: 660 }) as PromiseRecord;
    const otherPair = makePromise({ id: 'other-pair', day: 2, makerId: 'ajie', partnerId: 'xunuo' }) as PromiseRecord;
    assert.equal(getDuePromiseForAgent('linxia', [pending, kept, broken, otherDay, otherPair], 2, 600)?.id, 'pending');
    assert.equal(getDuePromiseForAgent('linxia', [kept, broken, otherDay], 2, 600), null);
    assert.equal(getDuePromiseForAgent('ajie', [pending, otherPair], 2, 600)?.id, 'other-pair');

    const later = makePromise({ id: 'later', day: 2, startMinute: 620, endMinute: 700 }) as PromiseRecord;
    assert.equal(getDuePromiseForAgent('linxia', [later, pending], 2, 605)?.id, 'pending');
    // 两个都 due 时选最早开始
    assert.equal(getDuePromiseForAgent('linxia', [later, pending], 2, 630)?.id, 'pending');
    const tieShort = makePromise({ id: 'short', day: 2, startMinute: 600, endMinute: 630 }) as PromiseRecord;
    const tieLong = makePromise({ id: 'long', day: 2, startMinute: 600, endMinute: 660 }) as PromiseRecord;
    assert.equal(getDuePromiseForAgent('linxia', [tieLong, tieShort], 2, 600)?.id, 'short');
    assert.equal(getDuePromiseForAgent('linxia', [tieShort, tieLong], 2, 600)?.id, 'short');
  });

  test('hasPromiseAround：未来 upcoming 分钟至 end 为 true；状态/日期/人/窗口外为 false', () => {
    const p = makePromise({ id: 'around', day: 2, startMinute: 600, endMinute: 660 }) as PromiseRecord;
    const args: [string, PromiseRecord[], number, number, number?][] = [];
    void args;
    assert.equal(hasPromiseAround('linxia', [p], 2, 600 - 12), true);
    assert.equal(hasPromiseAround('linxia', [p], 2, 600 - 13), false);
    assert.equal(hasPromiseAround('linxia', [p], 2, 630), true);
    assert.equal(hasPromiseAround('linxia', [p], 2, 660), true);
    assert.equal(hasPromiseAround('linxia', [p], 2, 661), false);
    assert.equal(hasPromiseAround('linxia', [p], 3, 600), false);
    assert.equal(hasPromiseAround('ajie', [p], 2, 600), false);
    assert.equal(hasPromiseAround('linxia', [{ ...p, status: 'kept' } as PromiseRecord], 2, 600), false);
    assert.equal(hasPromiseAround('suqing', [p], 2, 600, 30), true);
    assert.equal(hasPromiseAround('suqing', [p], 2, 569, 30), false);
  });
});

/* -------------------------------------------------------------------------- */
describe('planning: parsePromiseDirective 合法/非法', () => {
  const ctx = {
    currentDay: 2,
    currentMinute: 13 * 60,
    agents: [
      { id: 'linxia', name: '林夏' },
      { id: 'suqing', name: '苏晴' },
    ],
    places,
  };

  test('合法：今天 / 明天 / 第N天；发起人/对方支持姓名或 id', () => {
    const today = parsePromiseDirective('林夏|苏晴|今天|14:00|park|一起散步', ctx);
    assert.ok(today);
    assert.deepEqual(
      {
        makerId: today.makerId,
        makerName: today.makerName,
        partnerId: today.partnerId,
        partnerName: today.partnerName,
        day: today.day,
        startMinute: today.startMinute,
        endMinute: today.endMinute,
        placeId: today.placeId,
        placeName: today.placeName,
        activity: today.activity,
      },
      {
        makerId: 'linxia',
        makerName: '林夏',
        partnerId: 'suqing',
        partnerName: '苏晴',
        day: 2,
        startMinute: 840,
        endMinute: 900,
        placeId: 'park',
        placeName: '中心银杏广场',
        activity: '一起散步',
      }
    );

    const byId = parsePromiseDirective('suqing|linxia|明天|08:15|晨光咖啡馆|喝早茶', ctx);
    assert.ok(byId);
    assert.equal(byId.makerId, 'suqing');
    assert.equal(byId.partnerId, 'linxia');
    assert.equal(byId.day, 3);
    assert.equal(byId.startMinute, 495);
    assert.equal(byId.endMinute, 555);
    assert.equal(byId.placeId, 'cafe');

    const explicitDay = parsePromiseDirective('林夏|苏晴|第5天|20:00|bistro|吃晚饭', ctx);
    assert.equal(explicitDay?.day, 5);
    assert.equal(explicitDay?.startMinute, 1200);
    assert.equal(explicitDay?.placeId, 'bistro');
  });

  test('全角竖线、活动内含竖线、首尾空格都可接受', () => {
    const parsed = parsePromiseDirective('  林夏 ｜ 苏晴 ｜ 今天 ｜ 14:00 ｜ park ｜ 散步｜聊天  ', ctx);
    assert.ok(parsed);
    assert.equal(parsed.activity, '散步|聊天'); // 活动内全角/半角竖线统一成半角
    assert.equal(parsed.day, 2);
  });

  test('活动缺省（尾随分隔符）用“在<地点>碰面聊聊”；1 字活动拒绝；过长截断 28', () => {
    const omitted = parsePromiseDirective('林夏|苏晴|今天|14:00|park|', ctx);
    assert.ok(omitted);
    assert.equal(omitted.activity, '在中心银杏广场碰面聊聊');

    // 只有 5 段（连活动分隔符都没有）→ 非法
    assert.equal(parsePromiseDirective('林夏|苏晴|今天|14:00|park', ctx), null);
    assert.equal(parsePromiseDirective('林夏|苏晴|今天|14:00|park|喝', ctx), null);

    const long = parsePromiseDirective(`林夏|苏晴|今天|14:00|park|${'看'.repeat(60)}`, ctx);
    assert.ok(long);
    assert.equal(Array.from(long.activity).length, 28);
    assert.ok(long.activity.endsWith('…'));
  });

  test('拒绝：未知居民 / 非对话参与者 / 同一人 / 缺少字段', () => {
    for (const raw of [
      '周伯|苏晴|今天|14:00|park|散步', // 周伯不在 agents 上下文
      '林夏|阿杰|今天|14:00|park|散步',
      '林夏|林夏|今天|14:00|park|散步',
      '苏晴|苏晴|今天|14:00|park|散步',
      '|苏晴|今天|14:00|park|散步',
      '林夏||今天|14:00|park|散步',
      '林夏|苏晴||14:00|park|散步',
      '林夏|苏晴|今天||park|散步',
      '林夏|苏晴|今天|14:00||散步',
      '',
      '   ',
    ]) {
      assert.equal(parsePromiseDirective(raw, ctx), null, `应拒绝 ${JSON.stringify(raw)}`);
    }
  });

  test('拒绝非法日期：后天/昨天/0天/过去/超过 7 天', () => {
    for (const dayRaw of ['后天', '昨天', '0天', '第0天', '1天', '第1天', '第10天', '第999天', 'monday', '三天后', '2.5天']) {
      assert.equal(
        parsePromiseDirective(`林夏|苏晴|${dayRaw}|14:00|park|散步`, ctx),
        null,
        `应拒绝日期 ${dayRaw}`
      );
    }
    // “今天/今日/当天/today” 与 “明天/明日/次日/tomorrow” 均合法
    for (const dayRaw of ['今天', '今日', '当天', 'today', 'TODAY']) {
      assert.equal(parsePromiseDirective(`林夏|苏晴|${dayRaw}|14:00|park|散步`, ctx)?.day, 2, dayRaw);
    }
    for (const dayRaw of ['明天', '明日', '次日', 'tomorrow']) {
      assert.equal(parsePromiseDirective(`林夏|苏晴|${dayRaw}|14:00|park|散步`, ctx)?.day, 3, dayRaw);
    }
    // 第 2 天（今天）与第 9 天（+7）合法
    assert.equal(parsePromiseDirective('林夏|苏晴|第2天|14:00|park|散步', ctx)?.day, 2);
    assert.equal(parsePromiseDirective('林夏|苏晴|第9天|14:00|park|散步', ctx)?.day, 9);
  });

  test('今天最早为 currentMinute+20（13:20 合法，13:19 拒绝）；明天不受此限制', () => {
    assert.equal(parsePromiseDirective('林夏|苏晴|今天|13:20|park|散步', ctx)?.startMinute, 800);
    assert.equal(parsePromiseDirective('林夏|苏晴|今天|13:19|park|散步', ctx), null);
    assert.equal(parsePromiseDirective('林夏|苏晴|今天|13:00|park|散步', ctx), null);
    // 明天 06:00 合法（时间范围下界）
    assert.equal(parsePromiseDirective('林夏|苏晴|明天|06:00|park|晨练', ctx)?.startMinute, 360);
    assert.equal(parsePromiseDirective('林夏|苏晴|明天|05:59|park|晨练', ctx), null);
  });

  test('拒绝越界/非法时间与未知地点', () => {
    for (const timeRaw of ['05:59', '22:31', '23:00', '24:00', '24:30', '25:00', '7:5', 'abc', '']) {
      assert.equal(
        parsePromiseDirective(`林夏|苏晴|明天|${timeRaw}|park|散步`, ctx),
        null,
        `应拒绝时间 ${JSON.stringify(timeRaw)}`
      );
    }
    assert.equal(parsePromiseDirective('林夏|苏晴|明天|06:00|park|散步', ctx)?.endMinute, 420);
    assert.equal(parsePromiseDirective('林夏|苏晴|明天|22:30|park|散步', ctx)?.endMinute, 1410);
    assert.equal(parsePromiseDirective('林夏|苏晴|明天|22:29|park|散步', ctx)?.endMinute, 1409);
    for (const placeRaw of ['mars', '不存在的地方', 'home?', '']) {
      assert.equal(parsePromiseDirective(`林夏|苏晴|明天|14:00|${placeRaw}|散步`, ctx), null, `应拒绝地点 ${placeRaw}`);
    }
    // 按地点中文名也可匹配
    assert.equal(parsePromiseDirective('林夏|苏晴|明天|14:00|晨光咖啡馆|喝咖啡', ctx)?.placeId, 'cafe');
  });

  test('今天 22:30 但当前已 22:50 → 拒绝（已过 lead 窗口）', () => {
    const lateCtx = { ...ctx, currentMinute: 22 * 60 + 50 };
    assert.equal(parsePromiseDirective('林夏|苏晴|今天|22:30|park|散步', lateCtx), null);
    assert.equal(parsePromiseDirective('林夏|苏晴|明天|22:30|park|散步', lateCtx)?.day, 3);
  });
});

/* -------------------------------------------------------------------------- */
describe('planning: normalizeDailyPlan 持久化校验', () => {
  test('合法计划 roundtrip 保留全部字段（含 promiseId/messageId）', () => {
    const source: DailyPlan = {
      day: 2,
      generatedAt: '08:00',
      source: 'llm',
      summary: '测试摘要',
      items: [
        item({ startMinute: 0, endMinute: 360, placeId: 'home_oak', activity: '睡觉', emoji: '💤', source: 'routine', reason: '基础作息：睡觉' }),
        item({ startMinute: 360, endMinute: 420, placeId: 'park', activity: '晨练', emoji: '🌿', source: 'goal', reason: '目标' }),
        { ...item({ startMinute: 600, endMinute: 660, placeId: 'park', activity: '赴约', emoji: '🤝', source: 'promise', reason: '约定' }), promiseId: 'p1' },
        { ...item({ startMinute: 700, endMinute: 730, placeId: 'cafe', activity: '留意传闻', emoji: '📣', source: 'message', reason: '消息' }), messageId: 'm1' },
        item({ startMinute: 1440 - 60, endMinute: 1440, placeId: 'home_oak', activity: '休息', source: 'routine', reason: '收尾' }),
      ],
    };
    const parsed = normalizeDailyPlan(JSON.parse(JSON.stringify(source)));
    assert.deepEqual(parsed, source);
    assert.notEqual(parsed, source);
  });

  test('非法形状 → null；坏条目被跳过；坏 source→routine；缺省 id/emoji/reason 被补齐', () => {
    for (const bad of [null, undefined, 'x', 42, [], {}, { day: 0, source: 'llm', items: [{}] }, { day: 2, source: 'weird', items: [{}] }]) {
      assert.equal(normalizeDailyPlan(bad), null, `应拒绝 ${JSON.stringify(bad)}`);
    }
    assert.equal(normalizeDailyPlan({ day: 2, source: 'fallback', items: [] }), null);
    assert.equal(
      normalizeDailyPlan({ day: 2, source: 'fallback', items: [{ startMinute: 1, endMinute: 2, placeId: 'cafe', activity: '' }] }),
      null
    );
    assert.equal(
      normalizeDailyPlan({ day: 2, source: 'fallback', items: [{ startMinute: 2, endMinute: 1, placeId: 'cafe', activity: '倒挂' }] }),
      null
    );

    const parsed = normalizeDailyPlan({
      day: '4',
      source: 'fallback',
      generatedAt: 123,
      summary: 456,
      items: [
        { startMinute: 100, endMinute: 200, placeId: 'cafe', activity: '合法项' }, // 无 id/emoji/source/reason
        { startMinute: 200, endMinute: 200, placeId: 'cafe', activity: '零时长' },
        { startMinute: 'bad', endMinute: 300, placeId: 'cafe', activity: '坏时间' },
        { startMinute: 300, endMinute: 400, placeId: '', activity: '无地点' },
        { startMinute: 400, endMinute: 500, placeId: 'park', activity: '' },
        'not-an-object',
        null,
        { startMinute: 600, endMinute: 700, placeId: 'park', activity: '特殊来源', source: '外星', emoji: '', reason: 7 },
        { startMinute: 700, endMinute: 800, placeId: 'cafe', activity: '自定义 id', id: 'my-id', source: 'need', promiseId: 5, messageId: 'm9' },
      ],
    });
    assert.ok(parsed);
    assert.equal(parsed.day, 4);
    assert.equal(parsed.source, 'fallback');
    assert.equal(parsed.generatedAt, '');
    assert.equal(parsed.summary, '');
    assert.deepEqual(parsed.items.map((it) => [it.startMinute, it.endMinute, it.placeId]), [
      [100, 200, 'cafe'],
      [600, 700, 'park'],
      [700, 800, 'cafe'],
    ]);
    assert.equal(parsed.items[0].id, 'plan-100');
    assert.equal(parsed.items[0].emoji, '📌');
    assert.equal(parsed.items[0].source, 'routine');
    assert.equal(parsed.items[0].reason, '');
    assert.equal(parsed.items[1].source, 'routine');
    assert.equal(parsed.items[2].id, 'my-id');
    assert.equal(parsed.items[2].source, 'need');
    assert.equal(parsed.items[2].promiseId, undefined); // 非字符串 promiseId 被丢弃
    assert.equal(parsed.items[2].messageId, 'm9');
    assert.equal(itemsInWindow(parsed.items, 100, 200).length, 1);
  });

  test('越界但裁剪后仍非零的项保留：start 1300 end 2000 → 1300-1440；-20..40 → 0-40', () => {
    const parsed = normalizeDailyPlan({
      day: 2,
      source: 'fallback',
      items: [
        { startMinute: -20, endMinute: 40, placeId: 'home_oak', activity: '开头', source: 'routine' },
        { startMinute: 1300, endMinute: 2000, placeId: 'home_oak', activity: '结尾', source: 'routine' },
      ],
    });
    assert.ok(parsed);
    assert.deepEqual(parsed.items.map((it) => [it.startMinute, it.endMinute]), [
      [0, 40],
      [1300, 1440],
    ]);
  });

  // QA P3 回归：先 clamp 到 [0,1440] 再验 end>start；[2000,2100] / [-100,-50] 应被直接丢弃，
  // 不再产出 [1440,1440] / [0,0] 的零时长项。
  test('越界到不可用的项（[2000,2100] / [-100,-50]）不应留下零时长项', () => {
    const parsed = normalizeDailyPlan({
      day: 2,
      source: 'fallback',
      items: [
        { startMinute: 2000, endMinute: 2100, placeId: 'cafe', activity: '超出结尾', source: 'goal' },
        { startMinute: -100, endMinute: -50, placeId: 'cafe', activity: '早于开头', source: 'goal' },
        { startMinute: 100, endMinute: 200, placeId: 'cafe', activity: '正常项', source: 'goal' },
      ],
    });
    assert.ok(parsed);
    assert.ok(
      parsed.items.every((it) => it.endMinute > it.startMinute),
      `不应存在 0 时长项: ${JSON.stringify(parsed.items.map((it) => [it.startMinute, it.endMinute]))}`
    );
    assert.equal(parsed.items.length, 1);
    assert.deepEqual([parsed.items[0].startMinute, parsed.items[0].endMinute], [100, 200]);
    // 全是越界项 → 等价于空 items → null（上层会重新生成计划）
    assert.equal(
      normalizeDailyPlan({
        day: 2,
        source: 'fallback',
        items: [{ startMinute: 2000, endMinute: 2100, placeId: 'cafe', activity: '超出结尾', source: 'goal' }],
      }),
      null
    );
  });

  // QA P4 回归：promise 提案必须与真实约定的 day/start/end/placeId 完全一致，
  // 不一致时剥离 promiseId 并降级 goal；真实约定由 overlay 补上，同一 promiseId 最终只有一条。
  test('LLM 提案 promiseId 与真实约定的时间/地点不一致时，不应留下两条同 promiseId 的计划项', () => {
    const promise = makePromise({
      id: 'p-mismatch',
      day: 2,
      startMinute: 16 * 60,
      endMinute: 17 * 60,
      placeId: 'park',
      placeName: '中心银杏广场',
      activity: '一起散步',
    }) as PromiseRecord;
    const parseCtx = {
      day: 2,
      places,
      promiseIds: ['p-mismatch'],
      promises: [{ id: 'p-mismatch', day: 2, startMinute: 960, endMinute: 1020, placeId: 'park' }],
      messageIds: [],
    };
    const parsed = parsePlanResponse(
      JSON.stringify({
        summary: '约定日',
        items: [
          { start: '10:00', end: '11:00', placeId: 'cafe', activity: '喝咖啡', source: 'promise', promiseId: 'p-mismatch' },
          { start: '09:00', end: '10:00', placeId: 'cafe', activity: '备豆子', source: 'goal' },
        ],
      }),
      parseCtx
    );
    assert.equal(parsed.items.length, 2);
    const claim = parsed.items.find((it) => it.activity === '喝咖啡')!;
    assert.equal(claim.promiseId, undefined, '时间/地点不符的提案必须剥离 promiseId');
    assert.equal(claim.source, 'goal', '被剥离的 promise 提案降级为普通 goal 项');
    assert.equal(claim.startMinute, 600);
    assert.equal(claim.placeId, 'cafe');

    const plan = buildDailyPlan({
      agent: linxia,
      day: 2,
      source: 'llm',
      summary: '约定日',
      proposed: parsed.items,
      promises: [promise],
      messages: [],
      nowTimeStr: '08:00',
      places,
    });
    assert.deepEqual(planInvariantErrors(plan, placeIds), []);
    const promiseItems = plan.items.filter((it) => it.promiseId === 'p-mismatch');
    assert.equal(
      promiseItems.length,
      1,
      `同 promiseId 只应有一条: ${JSON.stringify(promiseItems.map((it) => [it.startMinute, it.endMinute, it.placeId]))}`
    );
    assert.deepEqual(
      [promiseItems[0].startMinute, promiseItems[0].endMinute, promiseItems[0].placeId],
      [960, 1020, 'park']
    );
    // 错误时间的“约定”内容仍以 goal 项保留在 10:00-11:00@cafe
    const demoted = plan.items.find((it) => it.activity === '喝咖啡')!;
    assert.equal(demoted.source, 'goal');
    assert.deepEqual([demoted.startMinute, demoted.endMinute, demoted.placeId], [600, 660, 'cafe']);
  });
});

/* -------------------------------------------------------------------------- */
describe('agents: 旧档 mood / goal 归一化', () => {
  test('旧档只有 energy/stress：补齐 satiety/social 默认值，happiness 由状态推导', () => {
    const old = normalizeMood({ energy: 76, stress: 60 });
    assert.equal(old.energy, 76);
    assert.equal(old.stress, 60);
    assert.equal(old.satiety, DEFAULT_MOOD.satiety);
    assert.equal(old.social, DEFAULT_MOOD.social);
    // 72 - (60-20)*0.35 + (76-80)*0.1 = 57.6
    assert.ok(Math.abs(old.happiness - 57.6) < 1e-9, `happiness=${old.happiness}`);
    assert.ok(old.happiness >= 38 && old.happiness <= 88);
    for (const value of Object.values(old)) {
      assert.ok(Number.isFinite(value) && value >= 4 && value <= 100);
    }
  });

  test('缺省 mood 用 DEFAULT_MOOD；保留已有 happiness 原值', () => {
    // 注意：DEFAULT_MOOD.happiness=72，但 normalizeMood 在缺 happiness 时按 energy/stress 推导：
    // 72 - (22-20)*0.35 + (82-80)*0.1 = 71.5
    assert.deepEqual(normalizeMood(undefined), { ...DEFAULT_MOOD, happiness: 71.5 });
    assert.deepEqual(normalizeMood(null), { ...DEFAULT_MOOD, happiness: 71.5 });
    assert.deepEqual(normalizeMood({}), { ...DEFAULT_MOOD, happiness: 71.5 });

    // 低能量 + 高压力时缺省 happiness 明显更低
    const tired = normalizeMood({ energy: 30, stress: 90 });
    assert.ok(Math.abs(tired.happiness - 42.5) < 1e-9, `happiness=${tired.happiness}`);
    assert.ok(tired.happiness < oldHappy());

    const partial = normalizeMood({ happiness: 50 });
    assert.equal(partial.happiness, 50);
    assert.equal(partial.energy, DEFAULT_MOOD.energy);
    assert.equal(partial.stress, DEFAULT_MOOD.stress);
    assert.equal(partial.satiety, DEFAULT_MOOD.satiety);
    assert.equal(partial.social, DEFAULT_MOOD.social);
  });

  test('NaN/Infinity/越界值被 clamp 到 [4,100]（NaN 用区间中点 52）', () => {
    const weird = normalizeMood({
      energy: Number.NaN,
      stress: Number.POSITIVE_INFINITY,
      satiety: 999,
      social: -5,
      happiness: 50,
    });
    assert.equal(weird.energy, 52);
    assert.equal(weird.stress, 52);
    assert.equal(weird.satiety, 100);
    assert.equal(weird.social, 4);
    assert.equal(weird.happiness, 50);

    const low = normalizeMood({ energy: 0, stress: 0, satiety: 0, social: 0, happiness: 0 });
    assert.deepEqual(low, { energy: 4, stress: 4, satiety: 4, social: 4, happiness: 4 });
    const high = normalizeMood({ energy: 1000, stress: 1000, satiety: 1000, social: 1000, happiness: 1000 });
    assert.deepEqual(high, { energy: 100, stress: 100, satiety: 100, social: 100, happiness: 100 });
    // 非数字（字符串）按缺省处理
    const strings = normalizeMood({ energy: '90' as never, stress: '10' as never });
    assert.equal(strings.energy, DEFAULT_MOOD.energy);
    assert.equal(strings.stress, DEFAULT_MOOD.stress);
  });

  test('normalizeGoal：profile 优先，其次模板/默认；空标题回退；detail 保留', () => {
    const tpl = { id: 'goal-tpl', title: '模板目标', detail: '模板细节' };
    assert.deepEqual(normalizeGoal('linxia', { title: '  自定义目标  ', detail: '  我的细节  ' }, tpl), {
      id: 'goal-linxia',
      title: '自定义目标',
      detail: '我的细节',
    });
    assert.deepEqual(normalizeGoal('linxia', { id: 'g-custom', title: '带 id', detail: '' }, tpl), {
      id: 'g-custom',
      title: '带 id',
      detail: '',
    });
    assert.deepEqual(normalizeGoal('linxia', undefined, tpl), tpl);
    assert.deepEqual(normalizeGoal('linxia', { title: '   ' }, tpl), tpl);
    assert.deepEqual(normalizeGoal('linxia', null, null), {
      id: 'goal-linxia',
      title: '认真过好今天，和邻居们多聊聊',
      detail: '把手头的事做好，也记得关心身边的人。',
    });
  });

  test('初始 6 位居民都有 goal / 五维 mood / 0-1440 无空洞作息', () => {
    assert.equal(agents.length, 6);
    for (const a of agents) {
      assert.ok(a.goal.title.length > 0, `${a.id} goal.title`);
      assert.ok(a.goal.detail.length > 0, `${a.id} goal.detail`);
      for (const key of ['energy', 'stress', 'satiety', 'social', 'happiness'] as const) {
        assert.equal(typeof a.mood[key], 'number', `${a.id}.mood.${key}`);
        assert.ok(Number.isFinite(a.mood[key]), `${a.id}.mood.${key} finite`);
      }
      assert.ok(a.mood.satiety >= 60 && a.mood.social >= 60 && a.mood.happiness >= 60, `${a.id} 初始状态应中上`);
      assert.equal(a.dailyPlan, null);
      const routine = createRoutinePlanItems(a);
      assert.equal(routine[0].startMinute, 0, `${a.id} 作息从 0 开始`);
      assert.equal(routine[routine.length - 1].endMinute, 1440, `${a.id} 作息到 1440`);
      for (let i = 1; i < routine.length; i++) {
        assert.equal(routine[i].startMinute, routine[i - 1].endMinute, `${a.id} 作息无缝 ${i}`);
      }
      assert.equal(totalPlannedMinutes({ day: 1, generatedAt: '', source: 'fallback', summary: '', items: routine }), DAY_MINUTES);
    }
  });
});

function oldHappy(): number {
  return normalizeMood({ energy: 76, stress: 60 }).happiness;
}
