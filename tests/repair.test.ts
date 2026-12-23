/**
 * Regression tests for the load-time historical-plan repair (QA P4 aftermath):
 * old plans may contain LLM promise proposals whose promiseId/time/place did not
 * match the real PromiseRecord, leaving two items with the same promiseId next to
 * the canonical promise item (observed on live day-11 for ajie).
 *
 * `repairHistoricalPlan(plan, {homeId, schedule}, PromiseRecord[], places)` must:
 *  - keep only promiseId items whose day/start/end/place match the real record;
 *  - keep only the first of exact duplicates;
 *  - drop bad items, refill the day from base routine, and return a valid 0-1440 plan;
 *  - return the SAME object when nothing was dropped (no churn on fresh plans);
 *  - be invoked by TownWorld on load and persisted immediately.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { TownWorld } from '../src/sim/world.js';
import { TownStorage } from '../src/sim/storage.js';
import { buildTownMap } from '../src/sim/map.js';
import { createInitialAgents } from '../src/sim/agents.js';
import {
  buildDailyPlan,
  finalizePlanItems,
  overlayPlanItem,
  promisePlanItemFor,
  repairHistoricalPlan,
} from '../src/sim/planning.js';
import type { AgentState, DailyPlan, DailyPlanItem, PromiseRecord } from '../src/sim/types.js';
import { makePromise, makeTempDir, planInvariantErrors, removeTempDir } from './helpers.js';

const map = buildTownMap();
const places = map.places.map((p) => ({ id: p.id, name: p.name, icon: p.icon }));
const placeIds = map.places.map((p) => p.id);
const totalMinutes = (items: DailyPlanItem[]): number =>
  items.reduce((sum, it) => sum + (it.endMinute - it.startMinute), 0);

function freshAgents(): { agents: AgentState[]; linxia: AgentState } {
  const agents = createInitialAgents(map.places);
  return { agents, linxia: agents.find((a) => a.id === 'linxia')! };
}

function basePlan(agent: AgentState, day: number): DailyPlan {
  return buildDailyPlan({
    agent,
    day,
    source: 'fallback',
    summary: '',
    proposed: [],
    promises: [],
    messages: [],
    nowTimeStr: '08:00',
    places,
  });
}

function historicalBadProposal(): DailyPlanItem {
  return {
    id: 'llm-600-660',
    startMinute: 600,
    endMinute: 660,
    placeId: 'cafe',
    activity: '错位提案：喝咖啡',
    emoji: '☕',
    source: 'promise',
    reason: 'LLM 误引 promiseId',
    promiseId: 'p-real',
  };
}

function historicalTwoItemsPlan(agent: AgentState, day: number, real: PromiseRecord): DailyPlan {
  const base = basePlan(agent, day);
  const canonical = promisePlanItemFor(real, agent.id);
  return {
    ...base,
    items: finalizePlanItems(
      [...overlayPlanItem(overlayPlanItem(base.items, historicalBadProposal()), canonical)],
      base.items,
      real.placeId
    ),
  };
}

/* -------------------------------------------------------------------------- */
describe('历史计划修复 repairHistoricalPlan（纯函数）', () => {
  const { linxia } = freshAgents();
  const real = makePromise({
    id: 'p-real',
    day: 2,
    startMinute: 960,
    endMinute: 1020,
    placeId: 'park',
    placeName: '中心银杏广场',
    activity: '一起散步',
    makerId: 'linxia',
    makerName: '林夏',
    partnerId: 'suqing',
    partnerName: '苏晴',
  }) as PromiseRecord;
  const hist = historicalTwoItemsPlan(linxia, 2, real);

  test('旧代码产物：两个同 promiseId 项 → 丢弃错位项、只留真实约定、按作息补洞、全天合法', () => {
    assert.equal(hist.items.filter((it) => it.promiseId === 'p-real').length, 2, '前置：历史计划确有两个同 promiseId 项');
    assert.equal(hist.items.some((it) => it.activity === '错位提案：喝咖啡'), true);
    const fixed = repairHistoricalPlan(hist, linxia, [real], places)!;
    assert.ok(fixed);
    assert.notEqual(fixed, hist, '有修复时应返回新对象');
    assert.deepEqual(planInvariantErrors(fixed, placeIds), []);
    for (const key of ['day', 'source', 'summary', 'generatedAt'] as const) {
      assert.equal(fixed[key], hist[key], `应保留 ${key}`);
    }
    const promiseItems = fixed.items.filter((it) => it.promiseId);
    assert.equal(promiseItems.length, 1);
    assert.ok(promiseItems[0].id.startsWith('plan-promise-'), '修复后的计划 id 会被 finalize 重新生成');
    assert.deepEqual(
      [promiseItems[0].startMinute, promiseItems[0].endMinute, promiseItems[0].placeId, promiseItems[0].activity, promiseItems[0].promiseId],
      [960, 1020, 'park', '一起散步', 'p-real']
    );
    // 错位内容被丢弃；600-660 由基础作息 filler（林夏 14:00-18:00 咖啡馆）补齐
    assert.equal(fixed.items.some((it) => it.activity === '错位提案：喝咖啡'), false);
    const filled = fixed.items.find((it) => it.startMinute <= 620 && it.endMinute > 620)!;
    assert.equal(filled.source, 'routine');
    assert.equal(filled.placeId, 'cafe');
    // 非 promise 项（目标）仍在
    assert.ok(fixed.items.some((it) => it.source === 'goal' && it.activity.includes('手冲咖啡品鉴会')));
    assert.equal(totalMinutes(fixed.items), 1440);
  });

  test('没有坏项时返回同一引用：新鲜计划 / 无 promiseId 计划 / 空值', () => {
    const clean = buildDailyPlan({
      agent: linxia,
      day: 2,
      source: 'fallback',
      summary: '',
      proposed: [],
      promises: [real],
      messages: [],
      nowTimeStr: '08:00',
      places,
    });
    assert.equal(clean.items.filter((it) => it.promiseId === 'p-real').length, 1);
    assert.equal(repairHistoricalPlan(clean, linxia, [real], places), clean, '合法计划必须原引用返回（无 churn）');
    const base = basePlan(linxia, 2);
    assert.equal(repairHistoricalPlan(base, linxia, [real], places), base, '无 promiseId 项原引用返回');
    assert.equal(repairHistoricalPlan(null, linxia, [real], places), null);
    assert.equal(repairHistoricalPlan(undefined, linxia, [real], places), null);
  });

  test('缺记录 / 错天 / 错时 / 错地点 的 promiseId 项均被丢弃，并补齐全天', () => {
    const base = basePlan(linxia, 2);
    const canonical = promisePlanItemFor(real, 'linxia');
    const cleanPlan: DailyPlan = {
      ...base,
      items: finalizePlanItems(overlayPlanItem(base.items, canonical), base.items, 'park'),
    };
    const cases: Array<[string, Array<Record<string, unknown>>]> = [
      ['缺记录', []],
      ['错天', [{ ...real, day: 3 }]],
      ['错开始', [{ ...real, startMinute: 970 }]],
      ['错结束', [{ ...real, endMinute: 1030 }]],
      ['错地点', [{ ...real, placeId: 'cafe' }]],
    ];
    for (const [label, promises] of cases) {
      const fixed = repairHistoricalPlan(cleanPlan, linxia, promises as unknown as PromiseRecord[], places)!;
      assert.ok(fixed, label);
      assert.notEqual(fixed, cleanPlan, label);
      assert.deepEqual(planInvariantErrors(fixed, placeIds), [], label);
      assert.equal(fixed.items.some((it) => it.promiseId), false, `${label}: 所有 promiseId 项都应被丢弃`);
      assert.equal(fixed.items.some((it) => it.activity === '一起散步'), false, `${label}: 真实约定内容也不应留下`);
      assert.ok(fixed.items.some((it) => it.source === 'goal' && it.activity.includes('手冲咖啡品鉴会')), `${label}: 目标项保留`);
      assert.equal(totalMinutes(fixed.items), 1440, label);
    }
  });

  test('同 promiseId 的重复项只保留第一个，其余丢弃后仍 0–1440 连续', () => {
    const base = basePlan(linxia, 2);
    const first = { ...promisePlanItemFor(real, 'linxia'), id: 'first-canonical' };
    // 窗口/地点与真实约定一致（因此“匹配”）但与第一个重复 → 应整条丢弃
    const second = { ...promisePlanItemFor(real, 'linxia'), id: 'second-duplicate', activity: '重复项应被丢弃' };
    const dupPlan: DailyPlan = {
      ...base,
      items: [...overlayPlanItem(base.items, first), second],
    };
    assert.equal(dupPlan.items.filter((it) => it.promiseId === 'p-real').length, 2);
    const fixed = repairHistoricalPlan(dupPlan, linxia, [real], places)!;
    assert.notEqual(fixed, dupPlan);
    assert.deepEqual(planInvariantErrors(fixed, placeIds), []);
    const promiseItems = fixed.items.filter((it) => it.promiseId);
    assert.equal(promiseItems.length, 1);
    assert.equal(promiseItems[0].activity, '一起散步', '保留第一个');
    assert.equal(fixed.items.some((it) => it.activity === '重复项应被丢弃'), false, '重复的第二个被丢弃');
    assert.equal(totalMinutes(fixed.items), 1440);
  });

  test('只有错位项、没有真实项：丢弃后该时段由作息 filler 补回（不产生空洞/重叠）', () => {
    const base = basePlan(linxia, 2);
    const badOnly: DailyPlan = {
      ...base,
      items: finalizePlanItems(overlayPlanItem(base.items, historicalBadProposal()), base.items, 'cafe'),
    };
    assert.deepEqual(planInvariantErrors(badOnly, placeIds), []);
    assert.equal(badOnly.items.filter((it) => it.promiseId === 'p-real').length, 1, '前置：只有错位项');
    const fixed = repairHistoricalPlan(badOnly, linxia, [real], places)!;
    assert.deepEqual(planInvariantErrors(fixed, placeIds), []);
    assert.equal(fixed.items.some((it) => it.promiseId), false);
    assert.equal(fixed.items.some((it) => it.activity === '错位提案：喝咖啡'), false);
    // 600-660 由 14:00-18:00 咖啡馆作息段恢复
    const filled = fixed.items.find((it) => it.startMinute <= 620 && it.endMinute > 620)!;
    assert.deepEqual([filled.startMinute, filled.endMinute, filled.placeId, filled.source], [600, 660, 'cafe', 'routine']);
    assert.equal(totalMinutes(fixed.items), 1440);
  });
});

/* -------------------------------------------------------------------------- */
describe('历史计划修复：World 加载旧档时自动修复并立即持久化', () => {
  test('加载含重复 promiseId 的历史计划：内存修复为 1 条真实约定、磁盘回写、二次加载幂等', async () => {
    const dir = makeTempDir('agents-town-repair-');
    const dbPath = path.join(dir, 'repair.sqlite');
    const { agents, linxia } = freshAgents();
    const real = makePromise({
      id: 'p-history',
      day: 1,
      startMinute: 960,
      endMinute: 1020,
      placeId: 'park',
      placeName: '中心银杏广场',
      activity: '一起散步',
    }) as PromiseRecord;
    const base = basePlan(linxia, 1);
    const canonical = promisePlanItemFor(real, 'linxia');
    const badProposal: DailyPlanItem = {
      id: 'llm-600-660',
      startMinute: 600,
      endMinute: 660,
      placeId: 'cafe',
      activity: '错位提案：喝咖啡',
      emoji: '☕',
      source: 'promise',
      reason: 'LLM 误引 promiseId',
      promiseId: 'p-history',
    };
    // 模拟旧代码落库的坏计划：错位项 + 真实项并存
    linxia.dailyPlan = {
      ...base,
      summary: '历史计划摘要',
      items: finalizePlanItems(overlayPlanItem(overlayPlanItem(base.items, badProposal), canonical), base.items, 'park'),
    };
    assert.equal(linxia.dailyPlan.items.filter((it) => it.promiseId === 'p-history').length, 2);

    const storage = new TownStorage(dbPath);
    storage.saveCheckpoint({
      tick: 100,
      day: 1,
      minuteOfDay: 600,
      speed: 1,
      paused: false,
      llmConfig: { baseUrl: 'http://127.0.0.1:9/v1', model: 'x', embeddingModel: 'e', maxTokens: 1, temperature: 0.5, disableThinking: true },
      agents,
    });
    storage.saveRelationships([]);
    storage.savePromise(real);
    storage.close();

    let world: TownWorld | null = null;
    let world2: TownWorld | null = null;
    try {
      world = new TownWorld(() => {}, { dbPath });
      assert.equal(world.restoredFromDisk, true);
      const s1 = world.getSnapshot();
      const p1 = s1.agents.find((a) => a.id === 'linxia')!.dailyPlan!;
      assert.deepEqual(planInvariantErrors(p1, placeIds), []);
      const promiseItems = p1.items.filter((it) => it.promiseId);
      assert.equal(promiseItems.length, 1, '加载时应修复为 1 条');
      assert.deepEqual(
        [promiseItems[0].startMinute, promiseItems[0].endMinute, promiseItems[0].placeId, promiseItems[0].activity, promiseItems[0].promiseId],
        [960, 1020, 'park', '一起散步', 'p-history']
      );
      assert.equal(p1.items.some((it) => it.activity === '错位提案：喝咖啡'), false);
      assert.equal(p1.items.some((it) => it.source === 'goal' && it.activity.includes('手冲咖啡品鉴会')), true);
      assert.equal(p1.summary, '历史计划摘要', '其余计划元信息保留');
      assert.equal(p1.day, 1);
      assert.equal(totalMinutes(p1.items), 1440);
      // 修复结果应立即回写磁盘（不依赖下一次定时 checkpoint）
      const persisted = world.storage.loadWorld(freshAgents().agents)!;
      const pp = persisted.agents.find((a) => a.id === 'linxia')!.dailyPlan!;
      assert.equal(pp.items.filter((it) => it.promiseId).length, 1);
      assert.equal(pp.items.some((it) => it.activity === '错位提案：喝咖啡'), false);
      assert.equal(totalMinutes(pp.items), 1440);
      world.shutdown();
      world = null;

      // 再开一次：已是干净计划 → repair no-op，仍 1 条；不产生额外改动
      world2 = new TownWorld(() => {}, { dbPath });
      const p2 = world2.getSnapshot().agents.find((a) => a.id === 'linxia')!.dailyPlan!;
      assert.equal(p2.items.filter((it) => it.promiseId).length, 1);
      assert.deepEqual(
        p2.items.map((it) => [it.startMinute, it.endMinute, it.placeId]),
        p1.items.map((it) => [it.startMinute, it.endMinute, it.placeId]),
        '二次加载不应再改动已修复计划'
      );
      world2.shutdown();
      world2 = null;
    } finally {
      if (world) world.shutdown();
      if (world2) world2.shutdown();
      removeTempDir(dir);
    }
  });
});
