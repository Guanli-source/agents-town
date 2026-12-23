import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createInitialAgents } from '../src/sim/agents.js';
import {
  DEFAULT_RESIDENT_APPEARANCES,
  FALLBACK_APPEARANCE,
  MAX_RESIDENTS,
  normalizeAppearance,
  randomAppearance,
} from '../src/sim/appearance.js';
import { buildTownMap } from '../src/sim/map.js';
import { TownWorld } from '../src/sim/world.js';
import { makeTempDir, removeTempDir } from './helpers.js';

test('preset residents have tailored default appearances', () => {
  const agents = createInitialAgents(buildTownMap().places);
  assert.equal(agents.length, 6);
  for (const agent of agents) {
    assert.deepEqual(agent.appearance, DEFAULT_RESIDENT_APPEARANCES[agent.id]);
  }
  assert.equal(agents.find((a) => a.id === 'zhoubo')!.appearance.accessory, 'round_glasses');
  assert.equal(agents.find((a) => a.id === 'ajie')!.appearance.accessory, 'chef_hat');
  assert.equal(agents.find((a) => a.id === 'chenmo')!.appearance.outfitStyle, 'hoodie');
});

test('normalizeAppearance handles missing/invalid fields and randomAppearance produces valid data', () => {
  assert.deepEqual(normalizeAppearance(null), FALLBACK_APPEARANCE);
  assert.deepEqual(
    normalizeAppearance(
      {
        skinTone: 'not-a-color',
        hairStyle: 'mohawk' as never,
        hairColor: '#112233',
        eyeStyle: 'laser' as never,
        outfitStyle: 'apron',
        outfitColor: '#445566',
        accessory: 'crown' as never,
      },
      DEFAULT_RESIDENT_APPEARANCES.linxia
    ),
    {
      skinTone: DEFAULT_RESIDENT_APPEARANCES.linxia.skinTone,
      hairStyle: DEFAULT_RESIDENT_APPEARANCES.linxia.hairStyle,
      hairColor: '#112233',
      eyeStyle: DEFAULT_RESIDENT_APPEARANCES.linxia.eyeStyle,
      outfitStyle: 'apron',
      outfitColor: '#445566',
      accessory: DEFAULT_RESIDENT_APPEARANCES.linxia.accessory,
    }
  );

  const rnd = randomAppearance(() => 0.37);
  assert.deepEqual(normalizeAppearance(rnd), rnd);
});

test('legacy save migration restores default appearances without resetting town', () => {
  const dir = makeTempDir('agents-town-appearance-mig-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  let reopened: TownWorld | null = null;
  try {
    world = new TownWorld(() => {}, { dbPath });
    world.shutdown();
    world = null;

    // Strip appearance from profile_json to simulate an old save
    const raw = new DatabaseSync(dbPath);
    const rows = raw.prepare('SELECT id, profile_json FROM agents').all() as Array<{
      id: string;
      profile_json: string;
    }>;
    for (const row of rows) {
      const profile = JSON.parse(row.profile_json) as Record<string, unknown>;
      delete profile.appearance;
      raw.prepare('UPDATE agents SET profile_json = ? WHERE id = ?').run(JSON.stringify(profile), row.id);
    }
    raw.close();

    reopened = new TownWorld(() => {}, { dbPath });
    assert.equal(reopened.restoredFromDisk, true);
    for (const agent of reopened.getSnapshot().agents) {
      assert.deepEqual(agent.appearance, DEFAULT_RESIDENT_APPEARANCES[agent.id]);
    }
    reopened.shutdown();
    reopened = null;
  } finally {
    if (world) world.shutdown();
    if (reopened) reopened.shutdown();
    removeTempDir(dir);
  }
});

test('create_resident and update_agent_appearance persist, build relationships, and enforce cap', async () => {
  const dir = makeTempDir('agents-town-creator-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  let reopened: TownWorld | null = null;
  try {
    world = new TownWorld(() => {}, { dbPath });
    assert.equal(world.getSnapshot().agents.length, 6);

    const customAppearance = {
      skinTone: '#fde2cf',
      hairStyle: 'ponytail' as const,
      hairColor: '#0f766e',
      eyeStyle: 'happy' as const,
      outfitStyle: 'cardigan' as const,
      outfitColor: '#0d9488',
      accessory: 'beret' as const,
    };

    await world.handleCommand({
      type: 'create_resident',
      resident: {
        name: '顾清禾',
        gender: 'female',
        role: '植物标本师',
        bio: '刚搬来小镇的自然观察者。',
        traits: ['细腻温柔', '自然系'],
        speechStyle: '轻声细语',
        flaw: '容易忘掉时间',
        homeId: 'home_moss',
        schedulePresetId: 'scholar',
        goalTitle: '制作《小镇四季植物图鉴》',
        appearance: customAppearance,
      },
    });

    const snap = world.getSnapshot();
    assert.equal(snap.agents.length, 7);
    const created = snap.agents.find((a) => a.name === '顾清禾');
    assert.ok(created, 'new resident should exist in snapshot');
    assert.equal(created.gender, 'female');
    assert.equal(created.homeId, 'home_moss');
    assert.deepEqual(created.appearance, customAppearance);
    assert.equal(created.avatarColor, customAppearance.outfitColor);
    assert.equal(created.goal.title, '制作《小镇四季植物图鉴》');

    // Bidirectional relationships initialized with all 6 existing residents
    const outgoing = snap.relationships.filter((r) => r.fromId === created.id);
    const incoming = snap.relationships.filter((r) => r.toId === created.id);
    assert.equal(outgoing.length, 6);
    assert.equal(incoming.length, 6);

    // Edit existing resident appearance
    const editedAppearance = {
      ...DEFAULT_RESIDENT_APPEARANCES.linxia,
      hairStyle: 'long' as const,
      accessory: 'glasses' as const,
      outfitColor: '#e11d48',
    };
    await world.handleCommand({
      type: 'update_agent_appearance',
      agentId: 'linxia',
      appearance: editedAppearance,
      avatarColor: '#e11d48',
    });
    assert.deepEqual(
      world.getSnapshot().agents.find((a) => a.id === 'linxia')!.appearance,
      editedAppearance
    );

    // Enforce MAX_RESIDENTS soft cap
    for (let i = 0; i < MAX_RESIDENTS + 3; i++) {
      await world.handleCommand({
        type: 'create_resident',
        resident: {
          name: `新居民${i + 1}`,
          gender: 'unspecified',
          role: '旅人',
          bio: '路过小镇的旅人',
          traits: ['随和'],
          speechStyle: '平和',
          flaw: '健忘',
          homeId: 'home_oak',
          schedulePresetId: 'creator',
          goalTitle: '认识新朋友',
          appearance: FALLBACK_APPEARANCE,
        },
      });
    }
    assert.equal(world.getSnapshot().agents.length, MAX_RESIDENTS);

    world.shutdown();
    world = null;

    // Reopen from SQLite and verify custom resident + edited appearance survive
    reopened = new TownWorld(() => {}, { dbPath });
    const restored = reopened.getSnapshot();
    assert.equal(restored.agents.length, MAX_RESIDENTS);
    assert.deepEqual(
      restored.agents.find((a) => a.name === '顾清禾')!.appearance,
      customAppearance
    );
    assert.deepEqual(
      restored.agents.find((a) => a.id === 'linxia')!.appearance,
      editedAppearance
    );
    reopened.shutdown();
    reopened = null;
  } finally {
    if (world) world.shutdown();
    if (reopened) reopened.shutdown();
    removeTempDir(dir);
  }
});
