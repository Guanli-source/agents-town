/**
 * Regression tests for src/sim/gossip.ts.
 * Pure functions only: deterministic random stubs, no DB, no network.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_SOCIALITY,
  chooseEncounterGossip,
  chooseGossipCandidate,
  computeSpreadChance,
  createTownMessage,
  doesKnowMessage,
  getAgentSociality,
  getKnownActiveMessages,
  isGossipEligible,
  recordGossip,
  recordMessageKnowledge,
} from '../src/sim/gossip.js';
import { createInitialAgents } from '../src/sim/agents.js';
import { buildTownMap } from '../src/sim/map.js';
import type { MessageKnownBy, TownMessage } from '../src/sim/types.js';
import { randomSeq } from './helpers.js';

const map = buildTownMap();
const agents = createInitialAgents(map.places);
const parties = agents.map((a) => ({ id: a.id, name: a.name, traits: a.traits }));
const party = (id: string) => parties.find((p) => p.id === id)!;
const agentList = agents.map((a) => ({ id: a.id, name: a.name }));
const placeList = map.places.map((p) => ({ id: p.id, name: p.name }));

function message(overrides: Partial<TownMessage> & { id: string }): TownMessage {
  return {
    title: '测试消息',
    content: '这是一条用于测试的消息正文',
    kind: 'event',
    source: 'whisper',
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

function known(agentId: string, name: string, via: MessageKnownBy['via'] = 'seed'): MessageKnownBy {
  return { agentId, agentName: name, learnedDay: 2, learnedTimeStr: '08:20', via };
}

const close = (actual: number, expected: number, eps = 1e-9): void => {
  assert.ok(Math.abs(actual - expected) < eps, `expected ${expected}, got ${actual}`);
};

const createParams = (overrides: Record<string, unknown> = {}) => ({
  content: '今晚广场有露天电影，记得带上毯子',
  mode: 'broadcast' as const,
  day: 2,
  minute: 480,
  timeStr: '08:00',
  agents: agentList,
  places: placeList,
  ...overrides,
});

/* -------------------------------------------------------------------------- */
describe('gossip: createTownMessage 校验与归一化', () => {
  test('broadcast 默认值：标题取内容、kind=rumor、importance=7、空 knownBy/edges/actions', () => {
    const msg = createTownMessage(
      createParams({
        content: '  今晚   广场有露天电影\n记得带毯子  ',
        id: 'msg-fixed',
      }) as never
    );
    assert.ok(msg);
    assert.equal(msg.id, 'msg-fixed');
    assert.equal(msg.content, '今晚 广场有露天电影 记得带毯子');
    assert.equal(msg.title, '今晚 广场有露天电影 记得带毯子'); // 内容 <=24 字 → 直接用全文作标题
    assert.equal(msg.kind, 'rumor');
    assert.equal(msg.source, 'broadcast');
    assert.equal(msg.importance, 7);
    assert.equal(msg.createdBy, 'player');
    assert.equal(msg.status, 'active');
    assert.equal(msg.createdAtDay, 2);
    assert.equal(msg.createdAtMinute, 480);
    assert.equal(msg.createdTimeStr, '08:00');
    assert.deepEqual(msg.knownBy, []);
    assert.deepEqual(msg.edges, []);
    assert.deepEqual(msg.actions, []);
    assert.equal(msg.targetAgentId, undefined);
    assert.equal(msg.targetAgentName, undefined);
    assert.equal(msg.targetPlaceId, undefined);
    assert.equal(msg.targetPlaceName, undefined);
  });

  test('未传 id 时生成 msg-<day>-<minute>-<随机后缀>', () => {
    const msg = createTownMessage(createParams() as never)!;
    assert.match(msg.id, /^msg-2-480-[a-z0-9]{1,8}$/);
    const msg2 = createTownMessage(createParams({ day: 5, minute: 0 }) as never)!;
    assert.match(msg2.id, /^msg-5-0-[a-z0-9]{1,8}$/);
  });

  test('标题归一：提供标题时 trim/压缩空白/截断 24；空白标题回退到内容', () => {
    const withTitle = createTownMessage(
      createParams({ title: '  秋季\n  市集  ', content: '正文', id: 't1' }) as never
    )!;
    assert.equal(withTitle.title, '秋季 市集');

    const longTitle = createTownMessage(
      createParams({ title: '一'.repeat(40), content: '正文', id: 't2' }) as never
    )!;
    assert.equal(longTitle.title, '一'.repeat(24));

    const blankTitle = createTownMessage(
      createParams({ title: '   \n ', content: '正文内容在这里', id: 't3' }) as never
    )!;
    assert.equal(blankTitle.title, '正文内容在这里');
  });

  test('三种 mode 的初始目标字段：whisper 只认 agent、post 只认 place、broadcast 忽略目标', () => {
    const whisper = createTownMessage(
      createParams({ mode: 'whisper', targetAgentId: 'suqing', targetPlaceId: 'park', id: 'w1' }) as never
    )!;
    assert.equal(whisper.source, 'whisper');
    assert.equal(whisper.targetAgentId, 'suqing');
    assert.equal(whisper.targetAgentName, '苏晴');
    assert.equal(whisper.targetPlaceId, undefined);
    assert.equal(whisper.targetPlaceName, undefined);
    assert.deepEqual(whisper.knownBy, []); // 初始知识由 world 层写入，纯函数只建消息

    const post = createTownMessage(
      createParams({ mode: 'post', targetPlaceId: 'park', targetAgentId: 'suqing', id: 'p1' }) as never
    )!;
    assert.equal(post.source, 'post');
    assert.equal(post.targetPlaceId, 'park');
    assert.equal(post.targetPlaceName, '中心银杏广场');
    assert.equal(post.targetAgentId, undefined);
    assert.equal(post.targetAgentName, undefined);

    const broadcast = createTownMessage(
      createParams({ mode: 'broadcast', targetAgentId: 'suqing', targetPlaceId: 'park', id: 'b1' }) as never
    )!;
    assert.equal(broadcast.source, 'broadcast');
    assert.equal(broadcast.targetAgentId, undefined);
    assert.equal(broadcast.targetPlaceId, undefined);
  });

  test('拒绝：空/纯空白内容、缺目标或目标不存在、非法 mode', () => {
    const bads: Array<Record<string, unknown>> = [
      { content: '' },
      { content: '   \n\t ' },
      { content: '有内容', mode: 'whisper' },
      { content: '有内容', mode: 'whisper', targetAgentId: 'ghost' },
      { content: '有内容', mode: 'whisper', targetAgentId: undefined },
      { content: '有内容', mode: 'post' },
      { content: '有内容', mode: 'post', targetPlaceId: 'mars' },
      { content: '有内容', mode: 'post', targetPlaceId: undefined },
      { content: '有内容', mode: 'shout' },
      { content: '有内容', mode: 'whisper' } as never,
      { content: '有内容', mode: undefined },
      { content: '有内容', mode: null },
    ];
    for (const override of bads) {
      const params = createParams(override);
      if (!('mode' in override) && override.mode !== null) {
        // 上面显式给了 mode 的用例保持原值；未给 mode 的仅空内容用例使用默认 broadcast
      }
      assert.equal(createTownMessage(params as never), null, `应拒绝 ${JSON.stringify(override)}`);
    }
  });

  test('自定义 agents/places 列表生效（不硬编码小镇 ID）', () => {
    const msg = createTownMessage(
      createParams({
        mode: 'whisper',
        targetAgentId: 'ghost',
        content: '只给幽灵的消息',
        agents: [{ id: 'ghost', name: '幽灵' }],
        places: [],
        id: 'custom',
        createdBy: 'system',
      }) as never
    );
    assert.ok(msg);
    assert.equal(msg.targetAgentName, '幽灵');
    assert.equal(msg.createdBy, 'system');
    assert.equal(msg.id, 'custom');

    const ghostPost = createTownMessage(
      createParams({
        mode: 'post',
        targetPlaceId: 'attic',
        content: '阁楼告示',
        agents: [],
        places: [{ id: 'attic', name: '阁楼' }],
      }) as never
    );
    assert.equal(ghostPost?.targetPlaceId, 'attic');
    assert.equal(ghostPost?.targetPlaceName, '阁楼');
  });

  test('kind 白名单：四种合法 kind 保留，非法 kind 回退 rumor', () => {
    for (const kind of ['event', 'rumor', 'notice', 'incident'] as const) {
      assert.equal(createTownMessage(createParams({ kind }) as never)?.kind, kind);
    }
    for (const kind of ['gossip', 'news', '', undefined, null, 123]) {
      assert.equal(createTownMessage(createParams({ kind }) as never)?.kind, 'rumor', `kind=${String(kind)}`);
    }
  });

  test('importance 归一：缺省/非法→7，clamp 到 1..10 后四舍五入', () => {
    const cases: Array<[unknown, number]> = [
      [undefined, 7],
      [Number.NaN, 7],
      ['abc', 7],
      [Number.POSITIVE_INFINITY, 7],
      [1, 1],
      [0, 1],
      [-3, 1],
      [0.4, 1],
      [5.4, 5],
      [5.5, 6],
      [10, 10],
      [11, 10],
      [100, 10],
      ['8', 8],
      ['2.6', 3],
    ];
    for (const [input, expected] of cases) {
      assert.equal(
        createTownMessage(createParams({ importance: input }) as never)?.importance,
        expected,
        `importance=${String(input)}`
      );
    }
  });

  test('content 截断到 240、title 截断到 24（超长输入）', () => {
    const msg = createTownMessage(
      createParams({ content: '字'.repeat(300), title: '题'.repeat(100), id: 'long' }) as never
    )!;
    assert.equal(Array.from(msg.content).length, 240);
    assert.equal(Array.from(msg.title).length, 24);
    // 恰好 240 不截断
    const exact = createTownMessage(createParams({ content: '字'.repeat(240), id: 'exact' }) as never)!;
    assert.equal(Array.from(exact.content).length, 240);
  });

  test('不修改入参对象/数组', () => {
    const params = createParams({ content: '原文', title: '原题', id: 'pure' }) as Record<string, unknown>;
    const snapshot = JSON.stringify(params);
    const out = createTownMessage(params as never)!;
    assert.equal(JSON.stringify(params), snapshot);
    assert.notEqual(out as unknown, params);
  });
});

/* -------------------------------------------------------------------------- */
describe('gossip: 传播概率 computeSpreadChance 边界与单调性', () => {
  test('默认参数（importance=5，社交性/开放度/好感默认）→ 0.45', () => {
    close(computeSpreadChance({ importance: 5 }), 0.45);
    close(computeSpreadChance({ importance: 5, fromSociality: 0.5, toOpenness: 0.6, affinity: 50 }), 0.45);
  });

  test('下限 0.05、上限 0.85', () => {
    close(computeSpreadChance({ importance: 1, fromSociality: 0, toOpenness: 0, affinity: 0 }), 0.05);
    close(computeSpreadChance({ importance: 10, fromSociality: 1, toOpenness: 1, affinity: 100 }), 0.85);
    // 0.08 + 0.34 + 0.24 + 0.1 + 0.12 = 0.88 → 0.85
    close(computeSpreadChance({ importance: 10, fromSociality: 1, toOpenness: 1, affinity: 100 }), 0.85);
  });

  test('精确公式校验：importance 8 / from .95 / to .62 / affinity 75 → 0.712', () => {
    close(
      computeSpreadChance({ importance: 8, fromSociality: 0.95, toOpenness: 0.62, affinity: 75 }),
      0.712
    );
  });

  test('importance 越界/NaN：clamp 1..10；非法值按 5；自定义非法值不产生 NaN', () => {
    close(computeSpreadChance({ importance: -100 }), computeSpreadChance({ importance: 1 }));
    close(computeSpreadChance({ importance: 100 }), computeSpreadChance({ importance: 10 }));
    close(computeSpreadChance({ importance: Number.NaN }), computeSpreadChance({ importance: 5 }));
    close(computeSpreadChance({ importance: Number.POSITIVE_INFINITY }), computeSpreadChance({ importance: 5 }));
    close(computeSpreadChance({ importance: 5, fromSociality: 0.5, toOpenness: 0.6, affinity: 50 }), 0.45);
  });

  test('fromSociality / toOpenness / affinity 的 NaN/Infinity/越界被安全归一', () => {
    close(computeSpreadChance({ importance: 5, fromSociality: Number.NaN }), 0.45);
    // clampUnit 对非有限值统一回退 0.5（toOpenness 的“缺失”默认是 0.6，但显式 NaN 走 0.5）
    close(computeSpreadChance({ importance: 5, toOpenness: Number.NaN }), 0.44);
    close(computeSpreadChance({ importance: 5, affinity: Number.NaN }), 0.45);
    close(computeSpreadChance({ importance: 5, fromSociality: Number.POSITIVE_INFINITY }), 0.45);
    close(computeSpreadChance({ importance: 5, toOpenness: Number.NEGATIVE_INFINITY }), 0.44);
    close(computeSpreadChance({ importance: 5, affinity: Number.POSITIVE_INFINITY }), 0.45);
    close(computeSpreadChance({ importance: 5, fromSociality: 99, toOpenness: 99, affinity: 999 }), computeSpreadChance({ importance: 5, fromSociality: 1, toOpenness: 1, affinity: 100 }));
    close(computeSpreadChance({ importance: 5, fromSociality: -99, toOpenness: -99, affinity: -999 }), computeSpreadChance({ importance: 5, fromSociality: 0, toOpenness: 0, affinity: 0 }));
  });

  test('单调性：importance / fromSociality / toOpenness / affinity 增大时概率不下降', () => {
    let prev = -1;
    for (let imp = 1; imp <= 10; imp += 0.5) {
      const c = computeSpreadChance({ importance: imp });
      assert.ok(c >= prev - 1e-12, `importance ${imp}`);
      prev = c;
    }
    prev = -1;
    for (let s = 0; s <= 1.0001; s += 0.05) {
      const c = computeSpreadChance({ importance: 6, fromSociality: s });
      assert.ok(c >= prev - 1e-12, `fromSociality ${s}`);
      prev = c;
    }
    prev = -1;
    for (let s = 0; s <= 1.0001; s += 0.05) {
      const c = computeSpreadChance({ importance: 6, toOpenness: s });
      assert.ok(c >= prev - 1e-12, `toOpenness ${s}`);
      prev = c;
    }
    prev = -1;
    for (let a = 0; a <= 100; a += 5) {
      const c = computeSpreadChance({ importance: 6, affinity: a });
      assert.ok(c >= prev - 1e-12, `affinity ${a}`);
      prev = c;
    }
  });

  test('网格边界：任意组合结果均为 [0.05,0.85] 内的有限数', () => {
    const values = [-100, -1, 0, 0.25, 0.5, 1, 5, 10, 50, 100, 1000];
    for (const importance of values) {
      for (const s of values) {
        for (const o of values) {
          for (const affinity of values) {
            const c = computeSpreadChance({ importance, fromSociality: s, toOpenness: o, affinity });
            assert.ok(Number.isFinite(c), `non-finite for ${importance}/${s}/${o}/${affinity}`);
            assert.ok(c >= 0.05 - 1e-12 && c <= 0.85 + 1e-12, `${c} out of bounds`);
          }
        }
      }
    }
  });
});

/* -------------------------------------------------------------------------- */
describe('gossip: getAgentSociality 社交性', () => {
  test('已调参居民使用手调值', () => {
    assert.equal(getAgentSociality('linxia'), 0.85);
    assert.equal(getAgentSociality('chenmo'), 0.32);
    assert.equal(getAgentSociality('suqing'), 0.62);
    assert.equal(getAgentSociality('zhoubo'), 0.55);
    assert.equal(getAgentSociality('ajie'), 0.95);
    assert.equal(getAgentSociality('xunuo'), 0.88);
    assert.deepEqual(Object.keys(AGENT_SOCIALITY).sort(), ['ajie', 'chenmo', 'linxia', 'suqing', 'xunuo', 'zhoubo']);
    // 已调参 ID 忽略传入 traits
    assert.equal(getAgentSociality('linxia', ['社恐', '内向']), 0.85);
  });

  test('未知 ID：按 traits 加减，clamp 到 [0,1]；无 traits → 0.5', () => {
    assert.equal(getAgentSociality('ghost'), 0.5);
    assert.equal(getAgentSociality('ghost', []), 0.5);
    close(getAgentSociality('ghost', ['热情', '健谈']), 0.74);
    close(getAgentSociality('ghost', ['社恐', '内向']), 0.26);
    close(getAgentSociality('ghost', ['热情', '社恐']), 0.5);
    close(getAgentSociality('ghost', ['慢热']), 0.38);
    close(getAgentSociality('ghost', ['开朗']), 0.62);
    assert.equal(getAgentSociality('ghost', Array(10).fill('热情')), 1);
    assert.equal(getAgentSociality('ghost', Array(10).fill('社恐')), 0);
  });
});

/* -------------------------------------------------------------------------- */
describe('gossip: 知情判定、候选资格与已知消息排序', () => {
  test('doesKnowMessage 按 knownBy.agentId 判定', () => {
    const msg = message({ id: 'k1', knownBy: [known('linxia', '林夏')] });
    assert.equal(doesKnowMessage(msg, 'linxia'), true);
    assert.equal(doesKnowMessage(msg, 'suqing'), false);
    assert.equal(doesKnowMessage(message({ id: 'k2' }), 'linxia'), false);
  });

  test('isGossipEligible：active + 传者知道 + 听者不知道 + 不同人', () => {
    const msg = message({ id: 'e1', knownBy: [known('linxia', '林夏')] });
    assert.equal(isGossipEligible(msg, 'linxia', 'suqing'), true);
    assert.equal(isGossipEligible(msg, 'linxia', 'chenmo'), true);
    assert.equal(isGossipEligible(msg, 'linxia', 'linxia'), false, '同人');
    assert.equal(isGossipEligible(msg, 'suqing', 'linxia'), false, '传者不知道');
    assert.equal(isGossipEligible(msg, 'suqing', 'chenmo'), false);
    assert.equal(isGossipEligible(msg, 'linxia', 'ajie'), true, '阿杰不知道 → 可传');
    const listenerKnows = message({
      id: 'e2',
      knownBy: [known('linxia', '林夏'), known('ajie', '阿杰', 'gossip')],
    });
    assert.equal(isGossipEligible(listenerKnows, 'linxia', 'ajie'), false, '听者已知道');
    assert.equal(isGossipEligible({ ...msg, status: 'cold' }, 'linxia', 'suqing'), false, '冷消息');
    assert.equal(isGossipEligible({ ...msg, status: 'cold' }, 'linxia', 'chenmo'), false, '冷消息');
  });

  test('getKnownActiveMessages：仅 active 且知道；importance→day→minute 降序；limit 生效', () => {
    const mA = message({ id: 'mA', importance: 8, createdAtDay: 2, createdAtMinute: 500, knownBy: [known('linxia', '林夏')] });
    const mB = message({ id: 'mB', importance: 9, createdAtDay: 1, createdAtMinute: 100, knownBy: [known('linxia', '林夏')] });
    const mC = message({ id: 'mC', importance: 9, createdAtDay: 2, createdAtMinute: 500, knownBy: [known('linxia', '林夏')] });
    const mD = message({ id: 'mD', importance: 10, status: 'cold', knownBy: [known('linxia', '林夏')] });
    const mE = message({ id: 'mE', importance: 10, knownBy: [known('suqing', '苏晴')] });
    const mF = message({ id: 'mF', importance: 8, createdAtDay: 2, createdAtMinute: 600, knownBy: [known('linxia', '林夏')] });
    const all = [mA, mB, mC, mD, mE, mF];
    const inputOrder = all.map((m) => m.id);
    assert.deepEqual(getKnownActiveMessages(all, 'linxia').map((m) => m.id), ['mC', 'mB']);
    assert.deepEqual(getKnownActiveMessages(all, 'linxia', 3).map((m) => m.id), ['mC', 'mB', 'mF']);
    assert.deepEqual(getKnownActiveMessages(all, 'linxia', 10).map((m) => m.id), ['mC', 'mB', 'mF', 'mA']);
    assert.deepEqual(getKnownActiveMessages(all, 'linxia', 0), []);
    assert.deepEqual(getKnownActiveMessages(all, 'linxia', -3), []);
    assert.deepEqual(getKnownActiveMessages(all, 'suqing', 10).map((m) => m.id), ['mE']);
    assert.deepEqual(getKnownActiveMessages(all, 'xunuo', 10), []);
    assert.deepEqual(getKnownActiveMessages([], 'linxia'), []);
    assert.deepEqual(all.map((m) => m.id), inputOrder, '不应打乱传入数组');
  });
});

/* -------------------------------------------------------------------------- */
describe('gossip: chooseGossipCandidate 加权选择', () => {
  test('无候选 → null（不知道 / 已知道 / 冷消息 / 同人）', () => {
    assert.equal(chooseGossipCandidate({ messages: [], from: party('linxia'), to: party('suqing') }), null);
    const notKnown = message({ id: 'n1', knownBy: [] });
    assert.equal(chooseGossipCandidate({ messages: [notKnown], from: party('linxia'), to: party('suqing') }), null);
    const bothKnow = message({ id: 'n2', knownBy: [known('linxia', '林夏'), known('suqing', '苏晴')] });
    assert.equal(chooseGossipCandidate({ messages: [bothKnow], from: party('linxia'), to: party('suqing') }), null);
    const cold = message({ id: 'n3', status: 'cold', knownBy: [known('linxia', '林夏')] });
    assert.equal(chooseGossipCandidate({ messages: [cold], from: party('linxia'), to: party('suqing') }), null);
    const knownByFrom = message({ id: 'n4', knownBy: [known('linxia', '林夏')] });
    assert.equal(chooseGossipCandidate({ messages: [knownByFrom], from: party('linxia'), to: party('linxia') }), null);
  });

  test('候选 chance 与 computeSpreadChance 一致；affinity 缺省 50、可覆盖', () => {
    const m = message({ id: 'c1', importance: 6, knownBy: [known('linxia', '林夏')] });
    const dflt = chooseGossipCandidate({ messages: [m], from: party('linxia'), to: party('chenmo'), random: () => 0 });
    assert.ok(dflt);
    assert.equal(dflt.message.id, 'c1');
    assert.equal(dflt.from.id, 'linxia');
    assert.equal(dflt.to.id, 'chenmo');
    close(
      dflt.chance,
      computeSpreadChance({
        importance: 6,
        fromSociality: getAgentSociality('linxia'),
        toOpenness: getAgentSociality('chenmo'),
        affinity: 50,
      })
    );
    close(dflt.chance, 0.54);

    const warm = chooseGossipCandidate({ messages: [m], from: party('linxia'), to: party('chenmo'), affinity: 90, random: () => 0 });
    assert.ok(warm);
    close(warm.chance, computeSpreadChance({ importance: 6, fromSociality: 0.85, toOpenness: 0.32, affinity: 90 }));
    assert.ok(warm.chance > dflt.chance, '更高好感应提高传播概率');
  });

  test('按 chance 加权：random=0 取最高；临界点后切到次高；接近 1 取最低', () => {
    const high = message({ id: 'high', importance: 10, knownBy: [known('linxia', '林夏')] });
    const low = message({ id: 'low', importance: 1, knownBy: [known('linxia', '林夏')] });
    const from = party('linxia');
    const to = party('chenmo');
    const cH = computeSpreadChance({
      importance: 10,
      fromSociality: getAgentSociality('linxia'),
      toOpenness: getAgentSociality('chenmo'),
      affinity: 60,
    });
    const cL = computeSpreadChance({
      importance: 1,
      fromSociality: getAgentSociality('linxia'),
      toOpenness: getAgentSociality('chenmo'),
      affinity: 60,
    });
    const total = cH + cL;
    assert.ok(cH > cL);

    const pickAt = (r: number) => {
      let calls = 0;
      const picked = chooseGossipCandidate({
        messages: [low, high],
        from,
        to,
        affinity: 60,
        random: () => {
          calls++;
          return r;
        },
      });
      assert.equal(calls, 1, '候选选择只应消耗一次 random');
      return picked;
    };

    assert.equal(pickAt(0)?.message.id, 'high');
    assert.equal(pickAt((cH / total) * 0.999)?.message.id, 'high');
    assert.equal(pickAt(cH / total + (cL / total) * 0.5)?.message.id, 'low');
    assert.equal(pickAt(0.999999)?.message.id, 'low');
    // 返回项的 chance 与上界一致
    close(pickAt(0)!.chance, cH);
    close(pickAt(0.999999)!.chance, cL);
  });

  test('只从合格消息中选：已知道/冷消息即使 importance 更高也不参与', () => {
    const highButCold = message({ id: 'cold', importance: 10, status: 'cold', knownBy: [known('linxia', '林夏')] });
    const highButKnown = message({ id: 'known', importance: 10, knownBy: [known('linxia', '林夏'), known('chenmo', '陈默')] });
    const eligible = message({ id: 'ok', importance: 2, knownBy: [known('linxia', '林夏')] });
    const picked = chooseGossipCandidate({
      messages: [highButCold, highButKnown, eligible],
      from: party('linxia'),
      to: party('chenmo'),
      random: () => 0,
    });
    assert.equal(picked?.message.id, 'ok');
  });

  test('纯函数：不修改消息的 knownBy/edges', () => {
    const m = message({ id: 'pure', knownBy: [known('linxia', '林夏')] });
    const before = JSON.stringify(m);
    chooseGossipCandidate({ messages: [m], from: party('linxia'), to: party('chenmo'), random: () => 0 });
    chooseEncounterGossip({ messages: [m], agentA: party('linxia'), agentB: party('chenmo'), random: () => 0 });
    assert.equal(JSON.stringify(m), before);
  });
});

/* -------------------------------------------------------------------------- */
describe('gossip: chooseEncounterGossip 单次单向、概率判定', () => {
  test('无候选 / 同人 / 都知道 / 冷消息 → null', () => {
    const m = message({ id: 'e1', knownBy: [known('linxia', '林夏')] });
    assert.equal(chooseEncounterGossip({ messages: [], agentA: party('linxia'), agentB: party('suqing') }), null);
    assert.equal(
      chooseEncounterGossip({ messages: [m], agentA: party('linxia'), agentB: party('linxia'), random: randomSeq(0, 0, 0, 0) }),
      null,
      '同一人不能传播'
    );
    assert.equal(
      chooseEncounterGossip({
        messages: [message({ id: 'e2', knownBy: [known('linxia', '林夏'), known('suqing', '苏晴')] })],
        agentA: party('linxia'),
        agentB: party('suqing'),
        random: randomSeq(0, 0, 0, 0),
      }),
      null,
      '双方都知道'
    );
    assert.equal(
      chooseEncounterGossip({
        messages: [message({ id: 'e3', status: 'cold', knownBy: [known('linxia', '林夏')] })],
        agentA: party('linxia'),
        agentB: party('suqing'),
        random: randomSeq(0, 0, 0, 0),
      }),
      null,
      '冷消息不传播'
    );
    assert.equal(
      chooseEncounterGossip({
        messages: [message({ id: 'e4', knownBy: [known('chenmo', '陈默')] })],
        agentA: party('linxia'),
        agentB: party('suqing'),
        random: randomSeq(0, 0, 0, 0),
      }),
      null,
      '双方都不在知情者里'
    );
  });

  test('只有 A 知道 → 只可能 A→B；spreads 由 roll < chance 决定', () => {
    const m = message({ id: 'one', importance: 6, knownBy: [known('linxia', '林夏')] });
    const from = party('linxia');
    const to = party('suqing');
    const affinity = 80;
    const chance = computeSpreadChance({
      importance: 6,
      fromSociality: getAgentSociality('linxia'),
      toOpenness: getAgentSociality('suqing'),
      affinity,
    });

    let calls = 0;
    const spread = chooseEncounterGossip({
      messages: [m],
      agentA: from,
      agentB: to,
      affinity,
      random: () => {
        calls++;
        return 0;
      },
    });
    assert.ok(spread);
    assert.equal(calls, 3, 'A→B 选候选 1 次 + 选取方向 1 次 + 是否传播 1 次');
    assert.equal(spread.message.id, 'one');
    assert.equal(spread.from.id, 'linxia');
    assert.equal(spread.to.id, 'suqing');
    close(spread.chance, chance);
    assert.equal(spread.roll, 0);
    assert.equal(spread.spreads, true);

    // roll 恰好等于 chance：严格小于才算传播
    const atBoundary = chooseEncounterGossip({
      messages: [m],
      agentA: from,
      agentB: to,
      affinity,
      random: randomSeq(0, 0, chance),
    })!;
    close(atBoundary.roll, chance);
    assert.equal(atBoundary.spreads, false, 'roll === chance 不传播');
    const justUnder = chooseEncounterGossip({
      messages: [m],
      agentA: from,
      agentB: to,
      affinity,
      random: randomSeq(0, 0, chance - 1e-9),
    })!;
    assert.equal(justUnder.spreads, true);
    const highRoll = chooseEncounterGossip({
      messages: [m],
      agentA: from,
      agentB: to,
      affinity,
      random: randomSeq(0, 0, 0.999999),
    })!;
    assert.equal(highRoll.spreads, false);
    assert.equal(highRoll.from.id, 'linxia');
    assert.equal(highRoll.to.id, 'suqing');
  });

  test('只有 B 知道 → 只可能 B→A（方向由知情者指向不知情者）', () => {
    const m = message({ id: 'reverse', importance: 6, knownBy: [known('suqing', '苏晴')] });
    const out = chooseEncounterGossip({
      messages: [m],
      agentA: party('linxia'),
      agentB: party('suqing'),
      affinity: 70,
      random: randomSeq(0, 0, 0),
    })!;
    assert.ok(out);
    assert.equal(out.from.id, 'suqing');
    assert.equal(out.to.id, 'linxia');
    assert.equal(out.spreads, true);
  });

  test('双向都有候选时也只选一条、只传播一个方向（另一名听者不因此获知）', () => {
    const mA = message({ id: 'mA', importance: 10, knownBy: [known('linxia', '林夏')] }); // 只有林夏知道
    const mB = message({ id: 'mB', importance: 1, knownBy: [known('ajie', '阿杰')] }); // 只有阿杰知道
    const affinity = 75;
    const cA = computeSpreadChance({
      importance: 10,
      fromSociality: getAgentSociality('linxia'),
      toOpenness: getAgentSociality('ajie'),
      affinity,
    });
    const cB = computeSpreadChance({
      importance: 1,
      fromSociality: getAgentSociality('ajie'),
      toOpenness: getAgentSociality('linxia'),
      affinity,
    });
    assert.ok(cA > cB);

    // 选 B→A 方向（阿杰把 mB 告诉林夏）
    const pickB = chooseEncounterGossip({
      messages: [mA, mB],
      agentA: party('linxia'),
      agentB: party('ajie'),
      affinity,
      random: randomSeq(0, 0, (cA + cB / 2) / (cA + cB), 0),
    })!;
    assert.equal(pickB.message.id, 'mB');
    assert.equal(pickB.from.id, 'ajie');
    assert.equal(pickB.to.id, 'linxia');
    assert.equal(pickB.spreads, true);
    assert.ok(recordGossip(pickB.message, pickB.from, pickB.to, 2, '09:00'));
    // 只有林夏新增 mB；阿杰不因本次传播获知 mA；mB 只有一条边、mA 无边
    assert.equal(doesKnowMessage(mB, 'linxia'), true);
    assert.equal(doesKnowMessage(mB, 'ajie'), true);
    assert.equal(doesKnowMessage(mA, 'linxia'), true);
    assert.equal(doesKnowMessage(mA, 'ajie'), false, 'A 知道的消息不应对 B 产生反向传播');
    assert.equal(mB.edges.length, 1);
    assert.deepEqual([mB.edges[0].fromAgentId, mB.edges[0].toAgentId], ['ajie', 'linxia']);
    assert.equal(mA.edges.length, 0);
    assert.equal(mB.knownBy.filter((k) => k.via === 'gossip').length, 1);

    // 选 A→B 方向（林夏把 mA 告诉阿杰），使用全新的消息
    const mA2 = message({ id: 'mA2', importance: 10, knownBy: [known('linxia', '林夏')] });
    const mB2 = message({ id: 'mB2', importance: 1, knownBy: [known('ajie', '阿杰')] });
    const pickA = chooseEncounterGossip({
      messages: [mA2, mB2],
      agentA: party('linxia'),
      agentB: party('ajie'),
      affinity,
      random: randomSeq(0, 0, 0.001, 0),
    })!;
    assert.equal(pickA.message.id, 'mA2');
    assert.equal(pickA.from.id, 'linxia');
    assert.equal(pickA.to.id, 'ajie');
    assert.ok(recordGossip(pickA.message, pickA.from, pickA.to, 2, '09:00'));
    assert.equal(doesKnowMessage(mA2, 'ajie'), true);
    assert.equal(doesKnowMessage(mB2, 'linxia'), false, 'B 知道的消息不应对 A 产生反向传播');
    assert.equal(mA2.edges.length, 1);
    assert.equal(mB2.edges.length, 0);
    assert.equal(mA2.knownBy.filter((k) => k.via === 'gossip').length, 1);
  });

  test('一次相遇最多传播一条：A 知道两条、B 都不知道 → B 只新增 1 条、只加 1 条边', () => {
    const m1 = message({ id: 'm1', importance: 9, knownBy: [known('linxia', '林夏')] });
    const m2 = message({ id: 'm2', importance: 8, knownBy: [known('linxia', '林夏')] });
    const out = chooseEncounterGossip({
      messages: [m2, m1],
      agentA: party('linxia'),
      agentB: party('zhoubo'),
      affinity: 60,
      random: randomSeq(0, 0, 0, 0),
    })!;
    assert.ok(out);
    assert.equal(out.spreads, true);
    assert.ok(['m1', 'm2'].includes(out.message.id));
    assert.equal(out.from.id, 'linxia');
    assert.equal(out.to.id, 'zhoubo');
    assert.ok(recordGossip(out.message, out.from, out.to, 2, '09:00'));
    const bKnown = [m1, m2].filter((m) => doesKnowMessage(m, 'zhoubo'));
    assert.equal(bKnown.length, 1, '听者一次只能获知一条');
    assert.equal(m1.edges.length + m2.edges.length, 1);
    assert.equal(m1.knownBy.filter((k) => k.via === 'gossip').length + m2.knownBy.filter((k) => k.via === 'gossip').length, 1);
    // 未传播的那条仍只有林夏知道，且没有边
    const other = out.message.id === 'm1' ? m2 : m1;
    assert.deepEqual(other.knownBy.map((k) => k.agentId), ['linxia']);
    assert.equal(other.edges.length, 0);
  });

  test('A 知道两条、B 已知道其中一条 → 只会传 B 还不知道的那条', () => {
    const m1 = message({ id: 'm1', importance: 9, knownBy: [known('linxia', '林夏'), known('zhoubo', '周伯')] });
    const m2 = message({ id: 'm2', importance: 8, knownBy: [known('linxia', '林夏')] });
    const out = chooseEncounterGossip({
      messages: [m1, m2],
      agentA: party('linxia'),
      agentB: party('zhoubo'),
      affinity: 60,
      random: randomSeq(0, 0, 0, 0),
    })!;
    assert.ok(out);
    assert.equal(out.message.id, 'm2');
    assert.equal(out.from.id, 'linxia');
    assert.equal(out.to.id, 'zhoubo');
    assert.equal(out.spreads, true);
  });

  test('spreads=false 时调用方不应写入任何知识（选择器本身零副作用）', () => {
    const m = message({ id: 'no-spread', importance: 1, knownBy: [known('linxia', '林夏')] });
    const before = JSON.stringify(m);
    const out = chooseEncounterGossip({
      messages: [m],
      agentA: party('linxia'),
      agentB: party('chenmo'),
      affinity: 0,
      random: randomSeq(0, 0, 0.999999),
    })!;
    assert.equal(out.spreads, false);
    assert.equal(out.message.id, 'no-spread');
    assert.equal(JSON.stringify(m), before);
    assert.equal(doesKnowMessage(m, 'chenmo'), false);
    assert.equal(m.edges.length, 0);
  });
});

/* -------------------------------------------------------------------------- */
describe('gossip: recordGossip / recordMessageKnowledge 幂等与边记录', () => {
  test('recordGossip：首次返回 true，写入 knownBy(gossip+from) 与 edges；重复调用 false 且不重复写', () => {
    const m = message({ id: 'rec-1', knownBy: [known('linxia', '林夏')] });
    const from = { id: 'linxia', name: '林夏' };
    const to = { id: 'suqing', name: '苏晴' };
    assert.equal(recordGossip(m, from, to, 2, '09:05'), true);
    assert.equal(m.knownBy.length, 2);
    const entry = m.knownBy[1];
    assert.deepEqual(entry, {
      agentId: 'suqing',
      agentName: '苏晴',
      learnedDay: 2,
      learnedTimeStr: '09:05',
      via: 'gossip',
      fromAgentId: 'linxia',
      fromAgentName: '林夏',
    });
    assert.deepEqual(m.edges, [
      {
        fromAgentId: 'linxia',
        fromAgentName: '林夏',
        toAgentId: 'suqing',
        toAgentName: '苏晴',
        day: 2,
        timeStr: '09:05',
      },
    ]);

    const snapshot = JSON.stringify(m);
    assert.equal(recordGossip(m, from, to, 2, '09:06'), false, '重复传播应返回 false');
    assert.equal(recordGossip(m, { id: 'ajie', name: '阿杰' }, to, 3, '10:00'), false, '换传者也不算新获知');
    assert.equal(JSON.stringify(m), snapshot, '重复调用不得新增 knownBy/edge');
    assert.equal(m.knownBy.length, 2);
    assert.equal(m.edges.length, 1);
  });

  test('recordGossip：不同听者各自追加 knownBy + edge；第一个听者记录不受影响', () => {
    const m = message({ id: 'rec-2', knownBy: [known('linxia', '林夏')] });
    const linxia = { id: 'linxia', name: '林夏' };
    assert.equal(recordGossip(m, linxia, { id: 'suqing', name: '苏晴' }, 2, '09:00'), true);
    assert.equal(recordGossip(m, linxia, { id: 'chenmo', name: '陈默' }, 2, '09:10'), true);
    assert.equal(m.knownBy.length, 3);
    assert.equal(m.edges.length, 2);
    assert.deepEqual(m.edges.map((e) => `${e.fromAgentId}>${e.toAgentId}@${e.timeStr}`), ['linxia>suqing@09:00', 'linxia>chenmo@09:10']);
    assert.equal(m.knownBy[1].agentId, 'suqing');
    assert.equal(m.knownBy[2].agentId, 'chenmo');
  });

  test('已通过 seed/poster/broadcast 知道的人：recordGossip 返回 false，不追加 gossip 记录或边', () => {
    for (const via of ['seed', 'poster', 'broadcast'] as const) {
      const m = message({ id: `rec-${via}`, knownBy: [known('suqing', '苏晴', via)] });
      assert.equal(recordGossip(m, { id: 'linxia', name: '林夏' }, { id: 'suqing', name: '苏晴' }, 2, '09:00'), false, via);
      assert.equal(m.knownBy.length, 1, via);
      assert.equal(m.edges.length, 0, via);
      assert.equal(m.knownBy[0].via, via, via);
    }
  });

  test('recordMessageKnowledge：seed/poster/broadcast 不写边；gossip 只有带 from 才写边', () => {
    const m = message({ id: 'mk-1' });
    assert.equal(recordMessageKnowledge(m, { id: 'linxia', name: '林夏' }, 1, '08:00', 'seed'), true);
    assert.equal(recordMessageKnowledge(m, { id: 'suqing', name: '苏晴' }, 1, '08:00', 'poster'), true);
    assert.equal(recordMessageKnowledge(m, { id: 'chenmo', name: '陈默' }, 1, '08:00', 'broadcast'), true);
    assert.equal(m.knownBy.length, 3);
    for (const entry of m.knownBy) {
      assert.equal(entry.fromAgentId, undefined);
      assert.equal(entry.fromAgentName, undefined);
    }
    assert.equal(m.edges.length, 0);

    // via gossip 但不给 from：只加 knownBy，不造边（不完整信息不应产生伪传播链）
    assert.equal(recordMessageKnowledge(m, { id: 'zhoubo', name: '周伯' }, 2, '09:00', 'gossip'), true);
    assert.equal(m.knownBy.length, 4);
    assert.equal(m.knownBy[3].via, 'gossip');
    assert.equal(m.knownBy[3].fromAgentId, undefined);
    assert.equal(m.edges.length, 0);

    // 带 from 的 gossip：同时写边
    assert.equal(recordMessageKnowledge(m, { id: 'ajie', name: '阿杰' }, 2, '09:05', 'gossip', { id: 'zhoubo', name: '周伯' }), true);
    assert.equal(m.knownBy.length, 5);
    assert.equal(m.edges.length, 1);
    assert.equal(m.knownBy[4].fromAgentId, 'zhoubo');
    assert.deepEqual([m.edges[0].fromAgentId, m.edges[0].toAgentId], ['zhoubo', 'ajie']);
  });

  test('recordMessageKnowledge / recordGossip 对同一 agent 幂等（已知道 → false 且原 via 不改写）', () => {
    const m = message({ id: 'mk-2' });
    assert.equal(recordMessageKnowledge(m, { id: 'linxia', name: '林夏' }, 1, '08:00', 'seed'), true);
    assert.equal(recordMessageKnowledge(m, { id: 'linxia', name: '林夏' }, 1, '08:30', 'broadcast'), false);
    assert.equal(recordGossip(m, { id: 'suqing', name: '苏晴' }, { id: 'linxia', name: '林夏' }, 1, '09:00'), false);
    assert.equal(m.knownBy.length, 1);
    assert.equal(m.knownBy[0].via, 'seed');
    assert.equal(m.knownBy[0].learnedTimeStr, '08:00');
    assert.equal(m.edges.length, 0);
  });

  test('写边仅在 via=gossip 且有 from 时发生，from/to 名称与时间完整', () => {
    const m = message({ id: 'mk-3' });
    recordMessageKnowledge(m, { id: 'suqing', name: '苏晴' }, 4, '17:45', 'gossip', { id: 'linxia', name: '林夏' });
    assert.equal(m.edges.length, 1);
    assert.deepEqual(m.edges[0], {
      fromAgentId: 'linxia',
      fromAgentName: '林夏',
      toAgentId: 'suqing',
      toAgentName: '苏晴',
      day: 4,
      timeStr: '17:45',
    });
    assert.deepEqual(m.knownBy[0], {
      agentId: 'suqing',
      agentName: '苏晴',
      learnedDay: 4,
      learnedTimeStr: '17:45',
      via: 'gossip',
      fromAgentId: 'linxia',
      fromAgentName: '林夏',
    });
  });

  test('链式传播：A→B 后 B 可作为 from 传给 C；链上每条边可回溯，knownBy 每人最多一条', () => {
    const m = message({ id: 'chain', knownBy: [known('linxia', '林夏')] });
    const A = { id: 'linxia', name: '林夏' };
    const B = { id: 'ajie', name: '阿杰' };
    const C = { id: 'xunuo', name: '许诺' };
    assert.equal(recordGossip(m, A, B, 2, '09:00'), true);
    assert.equal(recordGossip(m, B, C, 2, '10:30'), true);
    assert.equal(recordGossip(m, A, C, 2, '11:00'), false, 'C 已从 B 处听说，A 再传不算新获知');
    assert.deepEqual(m.edges.map((e) => `${e.fromAgentId}>${e.toAgentId}`), ['linxia>ajie', 'ajie>xunuo']);
    assert.deepEqual(m.knownBy.map((k) => `${k.agentId}:${k.via}`), ['linxia:seed', 'ajie:gossip', 'xunuo:gossip']);
    assert.equal(new Set(m.knownBy.map((k) => k.agentId)).size, m.knownBy.length);
  });
});
