import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  buildFallbackBlueprint,
  CRAFTSMAN_ID,
  isCraftsmanHomeHint,
  normalizeBlueprint,
} from '../src/sim/builder.js';
import { MAP_HEIGHT, MAP_WIDTH } from '../src/sim/map.js';
import { TownWorld } from '../src/sim/world.js';
import { makeTempDir, removeTempDir } from './helpers.js';

test('normalizeBlueprint sanitizes free-form LLM room proposals cleanly', () => {
  const existing = new Set(['晨光咖啡馆', '创客工坊']);
  const fallback = {
    id: 'zone_fb',
    name: '银杏阳光花房',
    icon: '🌸',
    category: 'park' as const,
    color: '#16a34a',
    floorStyle: 'garden' as const,
    furniture: ['plant_garden' as const, 'fountain' as const],
    description: '默认花房描述',
    proposerName: '苏晴',
  };

  const out = normalizeBlueprint(
    {
      name: '《星光黑胶茶室》',
      icon: '🎵',
      category: 'cafe',
      color: '#7c3aed',
      floorStyle: 'tatami',
      furniture: ['vinyl_deck', 'tea_mat', 'lanterns', 'invalid_prop' as never],
      proposerName: '许诺',
      description: '晚上放黑胶喝热茶的静谧小空间。',
      specialtyItem: { itemId: 'tmp', name: '桂花乌龙', emoji: '🍵', price: 26 },
    },
    existing,
    fallback
  );

  assert.equal(out.name, '星光黑胶茶室');
  assert.equal(out.floorStyle, 'tatami');
  assert.deepEqual(out.furniture, ['vinyl_deck', 'tea_mat', 'lanterns']);
  assert.equal(out.specialtyItem?.name, '桂花乌龙');
  assert.equal(out.specialtyItem?.price, 26);

  // Duplicate name falls back to the entire fallback blueprint (never mixes old LLM description/furniture)
  const dup = normalizeBlueprint(
    {
      name: '晨光咖啡馆',
      category: 'cafe',
      description: '旧咖啡馆描述',
      furniture: ['counter_bar', 'round_tables'],
    },
    existing,
    fallback
  );
  assert.deepEqual(dup, fallback);
});

test('personal home hint builds a craftsman cottage with a bed and moves 陆匠 in upon completion', async () => {
  assert.equal(isCraftsmanHomeHint('陆匠应该建立一个属于自己的房间'), true);
  assert.equal(isCraftsmanHomeHint('给陆匠盖一间木屋'), true);
  assert.equal(isCraftsmanHomeHint('银杏阳光花房'), false);
  assert.equal(isCraftsmanHomeHint('晚风黑胶沙龙'), false);

  const existing = new Set(['晨光咖啡馆', '创客工坊', '春日灵感角']);
  const fb = buildFallbackBlueprint([], [], existing, '陆匠应该建立一个属于自己的房间');
  assert.equal(fb.category, 'home');
  assert.ok(fb.furniture.includes('bed'));
  assert.equal(fb.name, '匠心木屋');
  assert.equal(fb.proposerName, '陆匠');

  const dir = makeTempDir('agents-town-craftsman-home-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  let reopened: TownWorld | null = null;

  try {
    world = new TownWorld(() => {}, { dbPath });
    await world.handleCommand({ type: 'recruit_craftsman' });
    const oldHomeId = world.getSnapshot().agents.find((a) => a.id === CRAFTSMAN_ID)!.homeId;

    await world.handleCommand({
      type: 'trigger_blueprint_proposal',
      hint: '陆匠应该建立一个属于自己的房间',
    });
    await new Promise((r) => setTimeout(r, 80));

    const snap = world.getSnapshot();
    const proj = snap.projects[0];
    assert.equal(proj.blueprint.category, 'home');
    assert.ok(proj.blueprint.furniture.includes('bed'));

    for (const a of snap.agents) {
      if (!proj.votes.some((v) => v.voterId === a.id)) {
        proj.votes.push({
          voterId: a.id,
          voterName: a.name,
          choice: 'approve',
          reason: '支持陆匠有自己的小屋！',
          timeStr: '10:00',
        });
      }
    }
    await world.handleCommand({
      type: 'vote_construction',
      projectId: proj.id,
      choice: 'approve',
    });

    (world as unknown as { boostConstructionProgress: (p: typeof proj, d: number, n: string) => void })
      .boostConstructionProgress(world.getSnapshot().projects[0], 100, '封顶入住');

    const after = world.getSnapshot();
    const lujiang = after.agents.find((a) => a.id === CRAFTSMAN_ID)!;
    assert.equal(lujiang.homeId, proj.blueprint.id);
    assert.notEqual(lujiang.homeId, oldHomeId);
    assert.ok(lujiang.schedule.some((s) => s.placeId === proj.blueprint.id));
    assert.ok(lujiang.schedule.every((s) => s.placeId !== oldHomeId));

    world.shutdown();
    world = null;

    reopened = new TownWorld(() => {}, { dbPath });
    const restoredLu = reopened.getSnapshot().agents.find((a) => a.id === CRAFTSMAN_ID)!;
    assert.equal(restoredLu.homeId, proj.blueprint.id);
    reopened.shutdown();
    reopened = null;
  } finally {
    if (world) world.shutdown();
    if (reopened) reopened.shutdown();
    removeTempDir(dir);
  }
});

test('craftsman recruitment, free-form proposal, player vote, dynamic north expansion, completion, and SQLite reload', async () => {
  const dir = makeTempDir('agents-town-builder-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  let reopened: TownWorld | null = null;

  try {
    world = new TownWorld(() => {}, { dbPath });
    assert.equal(world.getSnapshot().agents.length, 6);
    assert.equal(world.getSnapshot().mapWidth, MAP_WIDTH);
    assert.equal(world.getSnapshot().mapHeight, MAP_HEIGHT);

    // 1. Recruit Craftsman 陆匠
    await world.handleCommand({ type: 'recruit_craftsman' });
    const afterRecruit = world.getSnapshot();
    assert.equal(afterRecruit.agents.length, 7);
    const lujiang = afterRecruit.agents.find((a) => a.id === CRAFTSMAN_ID);
    assert.ok(lujiang, '陆匠 should join the town');
    assert.equal(lujiang.isCraftsman, true);
    assert.equal(lujiang.gender, 'male');

    // 2. Trigger free-form blueprint proposal
    await world.handleCommand({
      type: 'trigger_blueprint_proposal',
      hint: '晚风黑胶沙龙',
    });
    await new Promise((r) => setTimeout(r, 80));

    const votingSnap = world.getSnapshot();
    assert.equal(votingSnap.projects.length, 1);
    const proj = votingSnap.projects[0];
    assert.equal(proj.status, 'voting');
    assert.ok(proj.blueprint.name.includes('晚风黑胶沙龙'));
    assert.ok(proj.blueprint.furniture.length >= 2);

    // 3. Residents + player vote approve -> transitions to building & grows the map north!
    for (const a of votingSnap.agents) {
      if (!proj.votes.some((v) => v.voterId === a.id)) {
        proj.votes.push({
          voterId: a.id,
          voterName: a.name,
          choice: 'approve',
          reason: '赞成！',
          timeStr: '10:00',
        });
      }
    }
    await world.handleCommand({
      type: 'vote_construction',
      projectId: proj.id,
      choice: 'approve',
      reason: '我也支持建这个！',
    });

    const buildingSnap = world.getSnapshot();
    assert.equal(buildingSnap.projects[0].status, 'building');
    assert.ok(buildingSnap.projects[0].plotBounds, 'should allocate a plot');
    assert.ok(buildingSnap.mapHeight > MAP_HEIGHT, 'first building should grow the map northward');
    assert.equal(buildingSnap.projects[0].plotBounds!.y, 1, 'new plot should be in the north block');

    // 4. Advance construction to completion -> permanent custom Place + custom shop item!
    (world as unknown as { boostConstructionProgress: (p: typeof proj, d: number, n: string) => void })
      .boostConstructionProgress(buildingSnap.projects[0], 100, '封顶竣工');

    const completedSnap = world.getSnapshot();
    assert.equal(completedSnap.projects[0].status, 'completed');
    const newPlace = completedSnap.places.find((p) => p.id === proj.blueprint.id);
    assert.ok(newPlace, 'completed building should join map.places');
    assert.equal(newPlace.isCustom, true);
    assert.ok(
      completedSnap.customItems.some((i) => i.placeId === newPlace.id),
      'specialty item should be registered in customItems'
    );

    world.shutdown();
    world = null;

    // 5. Reopen from SQLite -> expanded map, custom place, custom item, and 陆匠 all persist!
    reopened = new TownWorld(() => {}, { dbPath });
    const restored = reopened.getSnapshot();
    assert.equal(restored.agents.length, 7);
    assert.ok(restored.agents.some((a) => a.id === CRAFTSMAN_ID && a.isCraftsman));
    assert.ok(restored.mapHeight > MAP_HEIGHT, 'north-expanded map height should be replayed on reload');
    assert.equal(newPlace.bounds.y, 1, 'north plot keeps its coordinates after reload');
    assert.ok(
      restored.places.some((p) => p.id === proj.blueprint.id && p.isCustom),
      'custom built room should be restored on map'
    );
    assert.ok(restored.customItems.some((i) => i.placeId === proj.blueprint.id));
    reopened.shutdown();
    reopened = null;
  } finally {
    if (world) world.shutdown();
    if (reopened) reopened.shutdown();
    removeTempDir(dir);
  }
});

test('proposals spread physically via Plaza Bulletin Board & face-to-face outreach (no telepathic voting), and board persists', async () => {
  const dir = makeTempDir('agents-town-bulletin-outreach-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  let reopened: TownWorld | null = null;

  try {
    world = new TownWorld(() => {}, { dbPath });
    await world.handleCommand({ type: 'recruit_craftsman' });

    // Starter bulletin posts should be present on the Plaza Bulletin Board without polluting gossip messages
    assert.ok(world.getSnapshot().bulletinPosts.length >= 2);
    assert.equal(world.getSnapshot().messages.length, 0);

    // Move 陆匠 to an empty spot away from other residents (road x=1, y=7) before proposing
    const internals = world as unknown as {
      agents: Array<{ id: string; x: number; y: number; currentPlaceId: string | null; status: string }>;
      tickCount: number;
      stepConstructionSystem: () => void;
    };
    const lujiang = internals.agents.find((a) => a.id === CRAFTSMAN_ID)!;
    lujiang.x = 1;
    lujiang.y = 7;
    lujiang.currentPlaceId = null;

    await world.handleCommand({
      type: 'trigger_blueprint_proposal',
      hint: '星空花房茶室',
    });
    await new Promise((r) => setTimeout(r, 80));

    const afterProp = world.getSnapshot();
    const proj = afterProp.projects[0];
    assert.equal(proj.status, 'voting');
    assert.equal(proj.postedAtPlaza, false, 'should not be posted at plaza before 陆匠 walks there');
    assert.equal(proj.votes.length, 1, 'only 陆匠 himself should have voted initially');

    // Step construction system while 陆匠 is isolated on road -> NO telepathic voting!
    internals.tickCount = 20;
    internals.stepConstructionSystem();
    assert.equal(
      world.getSnapshot().projects[0].votes.length,
      1,
      'distant residents must NOT vote telepathically'
    );

    // 1. 陆匠 walks into Central Park -> pins proposal poster on the Plaza Bulletin Board!
    lujiang.x = 12;
    lujiang.y = 10;
    lujiang.currentPlaceId = 'park';
    internals.tickCount = 25;
    internals.stepConstructionSystem();

    const afterPin = world.getSnapshot();
    assert.equal(afterPin.projects[0].postedAtPlaza, true);
    const proposalPost = afterPin.bulletinPosts.find((b) => b.projectId === proj.id);
    assert.ok(proposalPost, 'proposal poster should be pinned on Plaza Bulletin Board');
    assert.equal(proposalPost.kind, 'proposal');

    // 2. 苏晴 walks into Central Park -> reads the pinned proposal poster and votes via plaza_board!
    const suqing = internals.agents.find((a) => a.id === 'suqing')!;
    suqing.x = 16;
    suqing.y = 9;
    suqing.currentPlaceId = 'park';
    suqing.status = 'working';
    internals.tickCount = 26;
    internals.stepConstructionSystem();

    const suqingVote = world.getSnapshot().projects[0].votes.find((v) => v.voterId === 'suqing');
    assert.ok(suqingVote, '苏晴 should vote after visiting the Plaza Bulletin Board');
    assert.equal(suqingVote.via, 'plaza_board');

    // 3. 陆匠 walks into home_oak to talk face-to-face with 林夏 -> 林夏 votes via craftsman_chat!
    const linxia = internals.agents.find((a) => a.id === 'linxia')!;
    lujiang.x = linxia.x;
    lujiang.y = linxia.y;
    lujiang.currentPlaceId = linxia.currentPlaceId;
    lujiang.status = 'working';
    linxia.status = 'working';
    internals.tickCount = 40;
    internals.stepConstructionSystem();

    const linxiaVote = world.getSnapshot().projects[0].votes.find((v) => v.voterId === 'linxia');
    assert.ok(linxiaVote, '林夏 should vote after 陆匠 communicates face-to-face');
    assert.equal(linxiaVote.via, 'craftsman_chat');

    // 4. Player posts a wish & an appeal on the Plaza Bulletin Board + prints newspaper
    await world.handleCommand({
      type: 'post_bulletin',
      kind: 'wish',
      title: '想建一间猫咪阅读角',
      content: '雨天能在屋里撸猫看书喝热可可就好了！',
    });
    await world.handleCommand({
      type: 'post_bulletin',
      kind: 'appeal',
      title: '呼吁广场夜间轻声聊天',
      content: '晚上十点后请照顾早睡的邻里。',
    });
    await world.handleCommand({ type: 'generate_newspaper' });

    const boardSnap = world.getSnapshot();
    const wishPost = boardSnap.bulletinPosts.find((p) => p.title === '想建一间猫咪阅读角');
    const appealPost = boardSnap.bulletinPosts.find((p) => p.title === '呼吁广场夜间轻声聊天');
    const newsPost = boardSnap.bulletinPosts.find((p) => p.kind === 'newspaper');
    assert.ok(wishPost && wishPost.kind === 'wish');
    assert.ok(appealPost && appealPost.kind === 'appeal');
    assert.ok(newsPost, 'daily newspaper should auto-pin onto the Plaza Bulletin Board');
    assert.ok(
      boardSnap.messages.some((m) => m.source === 'post' && m.targetPlaceId === 'park' && m.title.includes('猫咪阅读角')),
      'bulletin post should publish a real Plaza poster TownMessage'
    );

    // Toggle support on starter post
    const seedPost = boardSnap.bulletinPosts.find((p) => p.id === 'bul_seed_wish_1')!;
    const beforeSup = seedPost.supporters.length;
    await world.handleCommand({ type: 'support_bulletin', postId: seedPost.id });
    assert.equal(
      world.getSnapshot().bulletinPosts.find((p) => p.id === seedPost.id)!.supporters.length,
      beforeSup + 1
    );

    // 5. Persist across SQLite reload
    world.shutdown();
    world = null;

    reopened = new TownWorld(() => {}, { dbPath });
    const restored = reopened.getSnapshot();
    assert.ok(restored.bulletinPosts.some((p) => p.title === '想建一间猫咪阅读角'));
    assert.ok(restored.bulletinPosts.some((p) => p.kind === 'newspaper'));
    assert.equal(restored.projects[0].postedAtPlaza, true);
    assert.equal(
      restored.projects[0].votes.find((v) => v.voterId === 'linxia')?.via,
      'craftsman_chat'
    );
    reopened.shutdown();
    reopened = null;
  } finally {
    if (world) world.shutdown();
    if (reopened) reopened.shutdown();
    removeTempDir(dir);
  }
});

test('building plots grow north and south (alternating) instead of only eastward', async () => {
  const dir = makeTempDir('agents-town-vertical-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  try {
    world = new TownWorld(() => {}, { dbPath });
    await world.handleCommand({ type: 'recruit_craftsman' });
    const internals = world as unknown as {
      allocateNextBuildingPlot: () => {
        kind: 'north' | 'south' | 'east';
        bounds: { x: number; y: number; w: number; h: number };
        door: { x: number; y: number };
      };
      projects: Array<Record<string, unknown>>;
    };

    const picks: Array<{ kind: string; x: number; y: number }> = [];
    for (let i = 0; i < 9; i++) {
      const plot = internals.allocateNextBuildingPlot();
      picks.push({ kind: plot.kind, x: plot.bounds.x, y: plot.bounds.y });
      internals.projects.push({
        id: `test_proj_${i}`,
        blueprint: {
          id: `zone_test_${i}`,
          name: `测试屋${i}`,
          icon: '🏠',
          category: 'home',
          color: '#64748b',
          floorStyle: 'wood',
          furniture: [],
          description: '测试',
          proposerName: '测试',
        },
        status: 'building',
        createdDay: 1,
        createdMinute: 0,
        createdTimeStr: '08:00',
        votes: [],
        progress: 8,
        plotBounds: { ...plot.bounds },
        door: { ...plot.door },
      });
    }

    assert.deepEqual(
      picks.map((p) => p.kind),
      ['north', 'north', 'north', 'south', 'south', 'south', 'north', 'north', 'north'],
      'after the first north block the next new block should be south, then north again'
    );
    assert.deepEqual(
      picks.slice(0, 3).map((p) => [p.x, p.y]),
      [[1, 1], [10, 1], [20, 1]],
      'three side-by-side plots fill the north block'
    );
    assert.equal(world.getSnapshot().mapHeight, MAP_HEIGHT + 24, 'three 8-row blocks should be added');
    const park = world.getSnapshot().places.find((p) => p.id === 'park')!;
    assert.equal(park.bounds.y, 8 + 16, 'park and every place shift down with two north expansions');
    assert.ok(
      world.getSnapshot().agents.every((a) => a.y >= 8 + 16),
      'agents shift down with north growth so they remain inside the town'
    );
    assert.ok(
      (internals.projects[0].plotBounds as { y: number }).y === 9,
      'an older north project also shifts down with later north growth'
    );
  } finally {
    if (world) world.shutdown();
    removeTempDir(dir);
  }
});
