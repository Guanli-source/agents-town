import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import {
  AGENT_GENDER_LABEL,
  createInitialAgents,
  genderLabelZh,
  normalizeGender,
} from '../src/sim/agents.js';
import { buildTownMap } from '../src/sim/map.js';
import { TownWorld } from '../src/sim/world.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const EXPECTED_GENDERS: Record<string, string> = {
  linxia: 'female',
  chenmo: 'male',
  suqing: 'female',
  zhoubo: 'male',
  ajie: 'male',
  xunuo: 'female',
};

test('resident genders: all six preset residents have an explicit gender (3 female / 3 male)', () => {
  const agents = createInitialAgents(buildTownMap().places);
  assert.equal(agents.length, 6);
  for (const agent of agents) {
    assert.equal(agent.gender, EXPECTED_GENDERS[agent.id], `${agent.name} 的性别应与设定一致`);
  }
  assert.equal(agents.filter((a) => a.gender === 'female').length, 3);
  assert.equal(agents.filter((a) => a.gender === 'male').length, 3);
  // 用户确认的两位此前不明确居民：陈默=男，许诺=女
  assert.equal(agents.find((a) => a.id === 'chenmo')!.gender, 'male');
  assert.equal(agents.find((a) => a.id === 'xunuo')!.gender, 'female');
});

test('normalizeGender accepts canonical + Chinese aliases and falls back safely', () => {
  assert.equal(normalizeGender('female'), 'female');
  assert.equal(normalizeGender('F'), 'female');
  assert.equal(normalizeGender('女'), 'female');
  assert.equal(normalizeGender('女生'), 'female');
  assert.equal(normalizeGender('male'), 'male');
  assert.equal(normalizeGender('M'), 'male');
  assert.equal(normalizeGender('男'), 'male');
  assert.equal(normalizeGender('非二元'), 'non-binary');
  assert.equal(normalizeGender('unknown'), 'unspecified');
  assert.equal(normalizeGender(undefined), 'unspecified');
  assert.equal(normalizeGender(null), 'unspecified');
  assert.equal(normalizeGender(123 as unknown), 'unspecified');
  // Old saves have no stored gender: the template is the fallback.
  assert.equal(normalizeGender(undefined, 'male'), 'male');
  assert.equal(normalizeGender('???', 'female'), 'female');
  assert.equal(normalizeGender('???', 'bogus' as never), 'unspecified');
  assert.equal(genderLabelZh('female'), '女');
  assert.equal(genderLabelZh('male'), '男');
  assert.equal(genderLabelZh(undefined), AGENT_GENDER_LABEL.unspecified);
});

test('legacy save migration: profiles without gender inherit the preset gender and persist it back', () => {
  const dir = makeTempDir('agents-town-gender-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  let second: TownWorld | null = null;
  try {
    world = new TownWorld(() => {}, { dbPath });
    const fresh = world.getSnapshot();
    for (const agent of fresh.agents) {
      assert.equal(agent.gender, EXPECTED_GENDERS[agent.id]);
    }
    world.shutdown();
    world = null;

    // Simulate a pre-gender save: remove the new field from every profile_json.
    const raw = new DatabaseSync(dbPath);
    const rows = raw.prepare('SELECT id, profile_json FROM agents').all() as Array<{
      id: string;
      profile_json: string;
    }>;
    assert.equal(rows.length, 6);
    for (const row of rows) {
      const profile = JSON.parse(row.profile_json) as Record<string, unknown>;
      delete profile.gender;
      raw.prepare('UPDATE agents SET profile_json = ? WHERE id = ?').run(JSON.stringify(profile), row.id);
    }
    raw.close();

    // Reopen: old saves must be normalized, never fail or become unspecified.
    second = new TownWorld(() => {}, { dbPath });
    assert.equal(second.restoredFromDisk, true);
    const restored = second.getSnapshot();
    for (const agent of restored.agents) {
      assert.equal(agent.gender, EXPECTED_GENDERS[agent.id], `${agent.name} 旧档恢复后仍有性别`);
    }
    second.shutdown();
    second = null;

    // Shutdown checkpoint must write the normalized gender back to profile_json.
    const check = new DatabaseSync(dbPath, { readOnly: true });
    const saved = check.prepare('SELECT id, profile_json FROM agents').all() as Array<{
      id: string;
      profile_json: string;
    }>;
    for (const row of saved) {
      const profile = JSON.parse(row.profile_json) as { gender?: string };
      assert.equal(profile.gender, EXPECTED_GENDERS[row.id], `${row.id} 的性别应回写存档`);
    }
    check.close();
  } finally {
    if (world) world.shutdown();
    if (second) second.shutdown();
    removeTempDir(dir);
  }
});
