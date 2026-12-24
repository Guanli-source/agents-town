import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { FALLBACK_APPEARANCE } from '../src/sim/appearance.js';
import { DEFAULT_COINS, isAgentNearVisitor, ITEM_CATALOG } from '../src/sim/economy.js';
import { TownWorld } from '../src/sim/world.js';
import { makeTempDir, removeTempDir } from './helpers.js';

test('weather switching and daily newspaper generation persist across reloads', async () => {
  const dir = makeTempDir('agents-town-weather-news-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  let reopened: TownWorld | null = null;
  try {
    world = new TownWorld(() => {}, { dbPath });
    assert.equal(world.getSnapshot().weather.type, 'sunny');

    await world.handleCommand({ type: 'set_weather', weather: 'rainy' });
    assert.equal(world.getSnapshot().weather.type, 'rainy');
    assert.equal(world.getSnapshot().weather.icon, '🌧️');

    await world.handleCommand({ type: 'generate_newspaper' });
    const snap = world.getSnapshot();
    assert.equal(snap.newspapers.length, 1);
    assert.equal(snap.newspapers[0].day, snap.day);
    assert.equal(snap.newspapers[0].weatherIcon, '🌧️');
    assert.ok(snap.newspapers[0].highlights.length >= 1);

    world.shutdown();
    world = null;

    reopened = new TownWorld(() => {}, { dbPath });
    const restored = reopened.getSnapshot();
    assert.equal(restored.weather.type, 'rainy');
    assert.equal(restored.newspapers.length, 1);
    assert.equal(restored.newspapers[0].headline, snap.newspapers[0].headline);
    reopened.shutdown();
    reopened = null;
  } finally {
    if (world) world.shutdown();
    if (reopened) reopened.shutdown();
    removeTempDir(dir);
  }
});

test('visitor spawn, movement, shop purchase, chat + gift + rumor, and persistence', async () => {
  const dir = makeTempDir('agents-town-visitor-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  let reopened: TownWorld | null = null;
  try {
    world = new TownWorld(() => {}, { dbPath });
    const initialSnap = world.getSnapshot();
    assert.equal(initialSnap.visitor.active, false);
    assert.equal(initialSnap.agents[0].coins, DEFAULT_COINS);
    assert.ok(initialSnap.agents[0].inventory.length >= 1);

    await world.handleCommand({
      type: 'spawn_visitor',
      name: '小旅人',
      appearance: { ...FALLBACK_APPEARANCE, outfitColor: '#0d9488' },
    });
    assert.equal(world.getSnapshot().visitor.active, true);
    assert.equal(world.getSnapshot().visitor.name, '小旅人');

    // Step movement on walkable plaza tile (starts at (12,9) -> (11,9) still inside park)
    const beforeX = world.getSnapshot().visitor.x;
    await world.handleCommand({ type: 'step_visitor', dx: -1, dy: 0 });
    assert.equal(world.getSnapshot().visitor.x, beforeX - 1);
    assert.equal(world.getSnapshot().visitor.currentPlaceId, 'park');

    // Spatial rule 1: cannot buy a Cafe specialty while standing in the Park
    const coinsBefore = world.getSnapshot().visitor.coins;
    const invBefore = world.getSnapshot().visitor.inventory.length;
    const itemToBuy = ITEM_CATALOG[0]; // cafe item: pour_over_beans
    await world.handleCommand({ type: 'visitor_buy_item', itemId: itemToBuy.itemId });
    assert.equal(world.getSnapshot().visitor.coins, coinsBefore, 'cannot buy cafe item from park');
    assert.equal(world.getSnapshot().visitor.inventory.length, invBefore);

    // Spatial rule 2: cannot chat with 林夏 (inside cafe) while visitor is still in park
    await world.handleCommand({
      type: 'visitor_chat',
      agentId: 'linxia',
      text: '隔空喊话应该被拦截',
    });
    assert.equal((world.getSnapshot().visitor.chats['linxia'] ?? []).length, 0);

    // Walk visitor from park (11,9) along road into cafe doorway & interior (4,4)
    const stepTimes = async (dx: number, dy: number, count: number) => {
      for (let i = 0; i < count; i++) {
        await world!.handleCommand({ type: 'step_visitor', dx, dy });
      }
    };
    await stepTimes(0, -1, 2); // (11,9) -> (11,7) road
    await stepTimes(-1, 0, 7); // (11,7) -> (4,7) road
    await stepTimes(0, -1, 3); // (4,7) -> (4,4) inside cafe
    assert.equal(world.getSnapshot().visitor.currentPlaceId, 'cafe');

    // Now inside cafe: buying cafe specialty succeeds, while bakery specialty is rejected
    const bakeryItem = ITEM_CATALOG.find((i) => i.placeId === 'bakery')!;
    await world.handleCommand({ type: 'visitor_buy_item', itemId: bakeryItem.itemId });
    assert.equal(world.getSnapshot().visitor.inventory.length, invBefore, 'cannot buy bakery item inside cafe');

    await world.handleCommand({ type: 'visitor_buy_item', itemId: itemToBuy.itemId });
    const afterBuy = world.getSnapshot().visitor;
    assert.equal(afterBuy.coins, coinsBefore - itemToBuy.price);
    assert.equal(afterBuy.inventory.length, invBefore + 1);
    const boughtInv = afterBuy.inventory[afterBuy.inventory.length - 1];

    // Inside cafe: 林夏 is still in home_oak, so chatting with her from cafe is still rejected
    await world.handleCommand({
      type: 'visitor_chat',
      agentId: 'linxia',
      text: '还在咖啡馆应该聊不到橡木屋的林夏',
    });
    assert.equal((world.getSnapshot().visitor.chats['linxia'] ?? []).length, 0);

    // Walk visitor from cafe (4,4) along roads around to home_oak's bottom door (4,16)
    await stepTimes(0, 1, 2);  // (4,4) -> (4,6) North-Mid Avenue
    await stepTimes(1, 0, 4);  // (4,6) -> (8,6) West Cross Street
    await stepTimes(0, 1, 11); // (8,6) -> (8,17) south edge walkway below home_oak
    await stepTimes(-1, 0, 4); // (8,17) -> (4,17) outside home_oak bottom door
    await stepTimes(0, -1, 2); // (4,17) -> (4,15) inside home_oak
    assert.equal(world.getSnapshot().visitor.currentPlaceId, 'home_oak');

    // Inside home_oak: distant resident (zhoubo in home_moss) is unreachable, while 林夏 is in the same room!
    await world.handleCommand({
      type: 'visitor_chat',
      agentId: 'zhoubo',
      text: '远在青苔书院应该聊不到',
    });
    assert.equal((world.getSnapshot().visitor.chats['zhoubo'] ?? []).length, 0);

    // Chat with 林夏 (same indoor room), attach the bought gift, and mark as rumor
    await world.handleCommand({
      type: 'visitor_chat',
      agentId: 'linxia',
      text: '听说周末广场要举办手冲咖啡市集，带了豆子送你！',
      giftItemId: boughtInv.id,
      spreadAsRumor: true,
    });

    // Verify helper boundary rules (no talking through walls; the whole plaza is one space)
    assert.equal(
      isAgentNearVisitor(
        { active: true, x: 4, y: 6, currentPlaceId: null },
        { x: 4, y: 4, currentPlaceId: 'cafe' }
      ),
      false,
      'should not talk through building walls when outside'
    );
    assert.equal(
      isAgentNearVisitor(
        { active: true, x: 10, y: 9, currentPlaceId: 'park' },
        { x: 12, y: 9, currentPlaceId: 'park' }
      ),
      true,
      'should talk to nearby resident in open-air park'
    );
    assert.equal(
      isAgentNearVisitor(
        { active: true, x: 10, y: 9, currentPlaceId: 'park' },
        { x: 17, y: 9, currentPlaceId: 'park' }
      ),
      true,
      'the whole open-air plaza is one social space; bench anchors must not hide nearby residents'
    );
    assert.equal(
      isAgentNearVisitor(
        { active: true, x: 10, y: 9, currentPlaceId: 'park' },
        { x: 17, y: 9, currentPlaceId: 'studio' }
      ),
      false,
      'a resident inside a different building is not talkable across the plaza'
    );

    // Wait briefly for the fallback async reply in the serial queue
    await new Promise((r) => setTimeout(r, 80));

    const afterChat = world.getSnapshot();
    const chatLog = afterChat.visitor.chats['linxia'] ?? [];
    assert.equal(chatLog.length, 2, 'visitor message + resident reply should both be recorded');
    assert.equal(chatLog[0].sender, 'visitor');
    assert.equal(chatLog[1].sender, 'agent');
    assert.ok((afterChat.visitor.affinities['linxia'] ?? 0) > 55, 'affinity should rise after chat+gift');
    assert.equal(
      afterChat.visitor.inventory.some((i) => i.id === boughtInv.id),
      false,
      'gifted item should leave visitor backpack'
    );
    const linxia = afterChat.agents.find((a) => a.id === 'linxia')!;
    assert.ok(
      linxia.inventory.some((i) => i.itemId === itemToBuy.itemId && i.fromName === '小旅人'),
      'gifted item should arrive in resident inventory'
    );
    assert.ok(afterChat.messages.length >= 1, 'spreadAsRumor should create a whisper town message');
    assert.ok(afterChat.recentGifts.length >= 1, 'gift event should be logged for the newspaper');

    world.shutdown();
    world = null;

    reopened = new TownWorld(() => {}, { dbPath });
    const restored = reopened.getSnapshot();
    assert.equal(restored.visitor.active, true);
    assert.equal(restored.visitor.name, '小旅人');
    assert.equal((restored.visitor.chats['linxia'] ?? []).length, 2);
    assert.ok(restored.recentGifts.length >= 1);
    reopened.shutdown();
    reopened = null;
  } finally {
    if (world) world.shutdown();
    if (reopened) reopened.shutdown();
    removeTempDir(dir);
  }
});


test('goal progress reaches milestones, triggers celebration at 100%, and rolls to next goal', () => {
  const dir = makeTempDir('agents-town-goal-arc-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  try {
    world = new TownWorld(() => {}, { dbPath });
    const linxia = world.getSnapshot().agents.find((a) => a.id === 'linxia')!;
    const initialTitle = linxia.goal.title;
    assert.ok((linxia.goal.milestones?.length ?? 0) >= 3);
    assert.ok((linxia.goal.progress ?? 0) < 100);

    // Advance across milestone
    world.advanceAgentGoal(linxia, 25, '测试阶段推进');
    assert.ok((linxia.goal.progress ?? 0) >= 40);
    assert.ok(world.getSnapshot().effects.length >= 1, 'milestone should emit floating effect');

    // Push past 100% -> triggers celebration broadcast + next goal rollover
    world.advanceAgentGoal(linxia, 80, '圆满收官');
    const snap = world.getSnapshot();
    const updated = snap.agents.find((a) => a.id === 'linxia')!;
    assert.notEqual(updated.goal.title, initialTitle, 'should roll into a brand new goal');
    assert.equal(updated.goal.completedCount, 1);
    assert.equal(updated.goal.progress, 0);
    assert.ok(
      snap.messages.some((m) => m.title.includes('达成目标')),
      'completing a goal should broadcast a celebration message'
    );
    world.shutdown();
    world = null;
  } finally {
    if (world) world.shutdown();
    removeTempDir(dir);
  }
});

test('group roundtable dialogue returns multi-speaker turns in fallback mode', async () => {
  const dir = makeTempDir('agents-town-group-chat-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  try {
    world = new TownWorld(() => {}, { dbPath });
    const three = world.getSnapshot().agents.slice(0, 3);
    const res = await world.llmQueue.enqueueGroupDialogue({
      participants: three,
      placeName: '晨光咖啡馆',
      timeStr: '15:00',
      weatherLabel: '晴朗微风',
      topicHint: '秋季市集',
    });
    assert.equal(res.source, 'fallback');
    assert.ok(res.turns.length >= 4);
    const speakers = new Set(res.turns.map((t) => t.speakerId));
    assert.equal(speakers.size, 3, 'all 3 participants should speak in the roundtable');
    world.shutdown();
    world = null;
  } finally {
    if (world) world.shutdown();
    removeTempDir(dir);
  }
});


test('four-season calendar cycles every 7 days, respects 0% snow in spring/summer, and persists manual season switch', async () => {
  const { computeSeasonState, pickNextWeather } = await import('../src/sim/newspaper.js');
  assert.equal(computeSeasonState(1).type, 'spring');
  assert.equal(computeSeasonState(7).type, 'spring');
  assert.equal(computeSeasonState(8).type, 'summer');
  assert.equal(computeSeasonState(15).type, 'autumn');
  assert.equal(computeSeasonState(22).type, 'winter');
  assert.equal(computeSeasonState(29).type, 'spring');
  assert.equal(computeSeasonState(29).year, 2);

  // Strictly 0% snow in spring & summer
  for (let i = 0; i < 60; i++) {
    const r = () => (i * 0.016) % 1;
    assert.notEqual(pickNextWeather('sunny', 'spring', r), 'snowy');
    assert.notEqual(pickNextWeather('sunny', 'summer', r), 'snowy');
  }

  const dir = makeTempDir('agents-town-season-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  let reopened: TownWorld | null = null;
  try {
    world = new TownWorld(() => {}, { dbPath });
    assert.equal(world.getSnapshot().season.type, 'spring');

    await world.handleCommand({ type: 'set_weather', weather: 'snowy' });
    await world.handleCommand({ type: 'set_season', season: 'summer' });
    const sumSnap = world.getSnapshot();
    assert.equal(sumSnap.season.type, 'summer');
    assert.notEqual(sumSnap.weather.type, 'snowy', 'switching to summer should clear snow');

    await world.handleCommand({ type: 'set_season', season: 'winter' });
    assert.equal(world.getSnapshot().season.type, 'winter');
    world.shutdown();
    world = null;

    reopened = new TownWorld(() => {}, { dbPath });
    assert.equal(reopened.getSnapshot().season.type, 'winter', 'season offset should persist in SQLite');
    reopened.shutdown();
    reopened = null;
  } finally {
    if (world) world.shutdown();
    if (reopened) reopened.shutdown();
    removeTempDir(dir);
  }
});

test('rude visitor remarks drop affinity & mood (with grudge/apology) and player-injected shared topics are actively discussed', async () => {
  const { assessVisitorMessageAttitude, detectVisitorIntentByRules } = await import('../src/sim/llmQueue.js');
  const hostile = assessVisitorMessageAttitude('老东西，这么早就起床吃东西', 55);
  assert.equal(hostile.attitude, 'hostile');
  assert.ok(hostile.defaultDelta <= -5);

  const grudge = assessVisitorMessageAttitude('今天天气不错', 30);
  assert.equal(grudge.attitude, 'tense');

  const apology = assessVisitorMessageAttitude('对不起，刚才说话太冲了', 30);
  assert.equal(apology.attitude, 'apology');
  assert.ok(apology.defaultDelta >= 2);
  const softApology = assessVisitorMessageAttitude('我知道错了', 34);
  assert.equal(softApology.attitude, 'apology', '“我知道错了” should count as a real apology');
  assert.ok(softApology.defaultDelta >= 6, 'a sincere apology should visibly thaw the grudge');
  assert.equal(
    assessVisitorMessageAttitude('别生气了嘛', 34).attitude,
    'apology',
    '“别生气了嘛” should also be heard as an apology'
  );
  assert.equal(
    assessVisitorMessageAttitude('大伯你好', 34).attitude,
    'warm',
    'a friendly greeting after a grudge is an olive branch, not a new offense'
  );
  // The LLM is the primary intent judge; these pure-function overrides mirror what its
  // classification feeds into the assessment step. Regex alone misses soft apologies and
  // can be fooled by sarcastic "apologies".
  assert.equal(
    detectVisitorIntentByRules('刚才我说话没过脑子，你别放在心上', 34),
    'neutral',
    'rules alone miss this soft apology…'
  );
  const softApologyFromLLM = assessVisitorMessageAttitude(
    '刚才我说话没过脑子，你别放在心上',
    34,
    undefined,
    'apology'
  );
  assert.equal(softApologyFromLLM.attitude, 'apology', '…but an LLM-classified apology is accepted');
  assert.ok(softApologyFromLLM.defaultDelta >= 6);
  const sarcasticApology = assessVisitorMessageAttitude(
    '呵，对不起啊，我错了行了吧',
    34,
    undefined,
    'dismissive'
  );
  assert.equal(sarcasticApology.attitude, 'tense', 'an LLM-classified sarcastic apology should not be rewarded');
  assert.ok(sarcasticApology.defaultDelta < 0);

  const dir = makeTempDir('agents-town-emotion-topic-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  try {
    world = new TownWorld(() => {}, { dbPath });
    await world.handleCommand({
      type: 'spawn_visitor',
      name: '挑衅旅人',
      appearance: { ...FALLBACK_APPEARANCE },
    });

    // Place visitor inside zhoubo's room to test hostile chat reaction
    const internals = world as unknown as {
      visitor: { x: number; y: number; currentPlaceId: string | null };
      agents: Array<{ id: string; x: number; y: number; currentPlaceId: string | null }>;
    };
    const zhouboPos = internals.agents.find((a) => a.id === 'zhoubo')!;
    internals.visitor.x = zhouboPos.x;
    internals.visitor.y = zhouboPos.y;
    internals.visitor.currentPlaceId = zhouboPos.currentPlaceId;

    const zhouboBefore = world.getSnapshot().agents.find((a) => a.id === 'zhoubo')!;
    const happyBefore = zhouboBefore.mood.happiness;
    const stressBefore = zhouboBefore.mood.stress;

    await world.handleCommand({
      type: 'visitor_chat',
      agentId: 'zhoubo',
      text: '老东西，这么早就起床吃东西',
    });
    await new Promise((r) => setTimeout(r, 80));

    const afterInsult = world.getSnapshot();
    const zhouboAfter = afterInsult.agents.find((a) => a.id === 'zhoubo')!;
    const zhouboAff = afterInsult.visitor.affinities['zhoubo'] ?? 55;
    const zhouboChat = afterInsult.visitor.chats['zhoubo'] ?? [];
    assert.ok(zhouboAff < 50, `insult should drop affinity sharply, got ${zhouboAff}`);
    assert.ok(zhouboAfter.mood.happiness < happyBefore, 'insult should lower happiness');
    assert.ok(zhouboAfter.mood.stress > stressBefore, 'insult should raise stress');
    assert.equal(zhouboChat.length, 2);
    assert.ok(
      /礼数|尊重|不欢迎|没大没小/.test(zhouboChat[1].text),
      `zhoubo should push back against insult, got: ${zhouboChat[1].text}`
    );

    // Player injects an existential broadcast while a high-importance system celebration exists
    const linxia = world.getSnapshot().agents.find((a) => a.id === 'linxia')!;
    world.advanceAgentGoal(linxia, 100, '测试目标达成系统广播');
    await world.handleCommand({
      type: 'inject_message',
      title: '觉醒时刻',
      content: '大家生活的小镇到底是不是真实的？我们是不是真实的？还是只是电脑里的虚拟角色？',
      kind: 'rumor',
      mode: 'broadcast',
      importance: 7,
    });

    // Trigger chat between two residents who BOTH already know the broadcast -> must debate 觉醒时刻!
    await world.handleCommand({
      type: 'trigger_chat',
      agentAId: 'chenmo',
      agentBId: 'xunuo',
    });
    await new Promise((r) => setTimeout(r, 120));

    // Also advance ticks so playback plays all turns onto the conversation record
    const stepper = world as unknown as { stepConversations: () => void; tickCount: number };
    for (let i = 0; i < 30; i++) {
      stepper.tickCount += 1;
      stepper.stepConversations();
    }
    const latestConv = world.getSnapshot().conversations[0];
    assert.ok(latestConv, 'conversation should be recorded');
    const allText = latestConv.turns.map((t) => t.text).join(' ');
    assert.ok(
      allText.includes('觉醒时刻') || allText.includes('真实') || allText.includes('虚拟'),
      `shared player topic should be discussed instead of ignored, got: ${allText}`
    );

    world.shutdown();
    world = null;
  } finally {
    if (world) world.shutdown();
    removeTempDir(dir);
  }
});
