import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { FALLBACK_APPEARANCE } from '../src/sim/appearance.js';
import { DEFAULT_COINS, ITEM_CATALOG } from '../src/sim/economy.js';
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

    // Step movement on walkable plaza tile
    const beforeX = world.getSnapshot().visitor.x;
    await world.handleCommand({ type: 'step_visitor', dx: -1, dy: 0 });
    assert.equal(world.getSnapshot().visitor.x, beforeX - 1);

    // Buy an item from the Town Shop
    const coinsBefore = world.getSnapshot().visitor.coins;
    const invBefore = world.getSnapshot().visitor.inventory.length;
    const itemToBuy = ITEM_CATALOG[0];
    await world.handleCommand({ type: 'visitor_buy_item', itemId: itemToBuy.itemId });
    const afterBuy = world.getSnapshot().visitor;
    assert.equal(afterBuy.coins, coinsBefore - itemToBuy.price);
    assert.equal(afterBuy.inventory.length, invBefore + 1);
    const boughtInv = afterBuy.inventory[afterBuy.inventory.length - 1];

    // Chat with 林夏, attach the bought gift, and mark as rumor
    await world.handleCommand({
      type: 'visitor_chat',
      agentId: 'linxia',
      text: '听说周末广场要举办手冲咖啡市集，带了豆子送你！',
      giftItemId: boughtInv.id,
      spreadAsRumor: true,
    });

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
