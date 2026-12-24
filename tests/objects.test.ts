import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { CRAFTSMAN_ID } from '../src/sim/builder.js';
import { INTERIOR_DOOR_CELLS, objectBlocksDoorway } from '../src/sim/furniture.js';
import { TownWorld } from '../src/sim/world.js';
import { makeTempDir, removeTempDir } from './helpers.js';

test('home_pine seeds two beds, cross-room move carries bed cleanly, trash can discards items, and SQLite persists', async () => {
  const dir = makeTempDir('agents-town-objects-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;
  let reopened: TownWorld | null = null;

  try {
    world = new TownWorld(() => {}, { dbPath });
    await world.handleCommand({ type: 'recruit_craftsman' });

    const initialObjs = world.getSnapshot().objects;
    const pineBeds = initialObjs.filter((o) => o.placeId === 'home_pine' && o.kind === 'bed');
    assert.equal(pineBeds.length, 2, 'home_pine should start with Chenmo and Lujiang beds');
    const luBed = pineBeds.find((b) => b.ownerId === CRAFTSMAN_ID)!;
    assert.ok(luBed, 'Lujiang should own one of the beds in home_pine');

    // Move Lujiang's bed from home_pine to home_moss
    await world.handleCommand({
      type: 'move_room_object',
      objectId: luBed.id,
      targetPlaceId: 'home_moss',
      x: 6,
      y: 0,
    });
    const afterMove = world.getSnapshot().objects;
    assert.equal(afterMove.filter((o) => o.placeId === 'home_pine' && o.kind === 'bed').length, 1);
    assert.equal(afterMove.find((o) => o.id === luBed.id)?.placeId, 'home_moss');

    // Add a new lamp into home_pine, then throw it into the trash can
    await world.handleCommand({
      type: 'add_room_object',
      placeId: 'home_pine',
      kind: 'lamp',
      x: 8,
      y: 5,
      name: '旧落地灯',
    });
    const addedLamp = world.getSnapshot().objects.find((o) => o.name === '旧落地灯')!;
    assert.ok(addedLamp);

    const trashCan = world.getSnapshot().objects.find((o) => o.placeId === 'home_pine' && o.kind === 'trash_can')!;
    assert.ok(trashCan);

    await world.handleCommand({
      type: 'trash_room_object',
      objectId: addedLamp.id,
      trashCanId: trashCan.id,
    });
    assert.ok(!world.getSnapshot().objects.some((o) => o.id === addedLamp.id));
    const canAfterTrash = world.getSnapshot().objects.find((o) => o.id === trashCan.id)!;
    assert.equal(canAfterTrash.trashedItems?.[0]?.name, '旧落地灯');

    // Empty trash can
    await world.handleCommand({ type: 'empty_trash_can', trashCanId: trashCan.id });
    assert.equal(
      world.getSnapshot().objects.find((o) => o.id === trashCan.id)?.trashedItems?.length ?? 0,
      0
    );

    // Trash an agent inventory item
    const chenmo = world.getSnapshot().agents.find((a) => a.id === 'chenmo')!;
    const itemToTrash = chenmo.inventory[0];
    assert.ok(itemToTrash);
    await world.handleCommand({
      type: 'trash_inventory_item',
      ownerType: 'agent',
      agentId: 'chenmo',
      itemId: itemToTrash.id,
      trashCanId: trashCan.id,
    });
    assert.ok(
      !world.getSnapshot().agents.find((a) => a.id === 'chenmo')!.inventory.some((i) => i.id === itemToTrash.id)
    );
    assert.equal(
      world.getSnapshot().objects.find((o) => o.id === trashCan.id)?.trashedItems?.[0]?.name,
      itemToTrash.name
    );

    world.shutdown();
    world = null;

    reopened = new TownWorld(() => {}, { dbPath });
    const restoredObjs = reopened.getSnapshot().objects;
    assert.equal(restoredObjs.find((o) => o.id === luBed.id)?.placeId, 'home_moss');
    assert.equal(restoredObjs.filter((o) => o.placeId === 'home_pine' && o.kind === 'bed').length, 1);
    reopened.shutdown();
    reopened = null;
  } finally {
    if (world) world.shutdown();
    if (reopened) reopened.shutdown();
    removeTempDir(dir);
  }
});

test('blocking a room doorway triggers soft-collision annoyance, mood hit, and memory without deadlocking', async () => {
  const dir = makeTempDir('agents-town-collision-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;

  try {
    world = new TownWorld(() => {}, { dbPath });
    const internals = world as unknown as {
      agents: Array<{ id: string; currentPlaceId: string | null; targetPlaceId: string | null; mood: { happiness: number; stress: number }; memories: Array<{ content: string }>; bubbleText: string | null }>;
    };
    const chenmo = internals.agents.find((a) => a.id === 'chenmo')!;
    chenmo.currentPlaceId = 'home_pine';
    chenmo.targetPlaceId = 'home_pine';
    const beforeHappy = chenmo.mood.happiness;
    const beforeStress = chenmo.mood.stress;

    // Place a solid box right on the doorway cell
    await world.handleCommand({
      type: 'add_room_object',
      placeId: 'home_pine',
      kind: 'box',
      x: INTERIOR_DOOR_CELLS[0].x,
      y: INTERIOR_DOOR_CELLS[0].y,
      name: '大纸箱',
    });

    const box = world.getSnapshot().objects.find((o) => o.name === '大纸箱')!;
    assert.equal(objectBlocksDoorway(box), true);

    assert.ok(chenmo.mood.happiness < beforeHappy, 'blocking doorway should lower happiness');
    assert.ok(chenmo.mood.stress > beforeStress, 'blocking doorway should raise stress');
    assert.ok(chenmo.bubbleText?.includes('大纸箱'), 'resident should complain in speech bubble');
    assert.ok(chenmo.memories.some((m) => m.content.includes('大纸箱') && m.content.includes('挡了路')));
  } finally {
    if (world) world.shutdown();
    removeTempDir(dir);
  }
});

test('when 陆匠 builds and moves into his own cottage, his bed automatically moves from home_pine', async () => {
  const dir = makeTempDir('agents-town-autbed-');
  const dbPath = path.join(dir, 'town.sqlite');
  let world: TownWorld | null = null;

  try {
    world = new TownWorld(() => {}, { dbPath });
    await world.handleCommand({ type: 'recruit_craftsman' });
    await world.handleCommand({
      type: 'trigger_blueprint_proposal',
      hint: '陆匠应该建立一个属于自己的房间',
    });
    await new Promise((r) => setTimeout(r, 80));

    const snap = world.getSnapshot();
    const proj = snap.projects[0];
    for (const a of snap.agents) {
      if (!proj.votes.some((v) => v.voterId === a.id)) {
        proj.votes.push({ voterId: a.id, voterName: a.name, choice: 'approve', reason: '赞成', timeStr: '10:00' });
      }
    }
    await world.handleCommand({ type: 'vote_construction', projectId: proj.id, choice: 'approve' });
    (world as unknown as { boostConstructionProgress: (p: typeof proj, d: number, n: string) => void })
      .boostConstructionProgress(world.getSnapshot().projects[0], 100, '封顶');

    const internals = world as unknown as {
      tickCount: number;
      minuteOfDay: number;
      stepRoomObjects: () => void;
    };
    internals.tickCount = 40;
    internals.minuteOfDay = 10 * 60;
    internals.stepRoomObjects();

    const after = world.getSnapshot();
    const luBed = after.objects.find((o) => o.ownerId === CRAFTSMAN_ID && o.kind === 'bed')!;
    assert.equal(luBed.placeId, proj.blueprint.id, 'Lujiang bed should move to his new cottage');
    assert.equal(after.objects.filter((o) => o.placeId === 'home_pine' && o.kind === 'bed').length, 1);
  } finally {
    if (world) world.shutdown();
    removeTempDir(dir);
  }
});
