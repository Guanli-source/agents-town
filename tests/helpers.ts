/**
 * Shared helpers for the committed QA regression suite (tests/**).
 *
 * Everything here is pure / filesystem-only: no live server, no real LM Studio,
 * no data/town.sqlite. Temporary databases always live under os.tmpdir().
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DailyPlan, DailyPlanItem, PlanSource } from '../src/sim/types.js';

export const DAY_MINUTES = 1440;

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `predicate` until it is truthy or the timeout elapses (throws on timeout). */
export async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 4000,
  intervalMs = 10
): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms: ${label}`);
    }
    await sleep(intervalMs);
  }
}

/** Create a throw-away directory outside the repository (for temp DB / cwd isolation). */
export function makeTempDir(prefix = 'agents-town-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Best-effort recursive cleanup of a temp dir; never touches the repository. */
export function removeTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort only
  }
}

/** Small deterministic LCG, so tests never depend on Math.random. */
export function seededRandom(seed = 123456789): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Return a random() stub that yields `values` in order and then keeps repeating the last one. */
export function randomSeq(...values: number[]): () => number {
  if (values.length === 0) throw new Error('randomSeq needs at least one value');
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)];
}

const PLAN_SOURCES: PlanSource[] = ['routine', 'goal', 'promise', 'message', 'need'];

/**
 * Full-day-plan invariant checker shared by planning + integration tests:
 *  - at least one item; sorted; starts at 0; ends at 1440;
 *  - every adjacent pair touches exactly (no gap, no overlap); no zero-length item;
 *  - unique ids; valid placeIds; valid source values.
 * Returns a list of human-readable violations (empty array === healthy plan).
 */
export function planInvariantErrors(
  plan: DailyPlan | null | undefined,
  validPlaceIds: Iterable<string>,
  options: { allowEmpty?: boolean } = {}
): string[] {
  const errors: string[] = [];
  if (!plan) return ['plan is null/undefined'];
  if (!Array.isArray(plan.items)) return ['plan.items is not an array'];
  if (plan.items.length === 0) {
    return options.allowEmpty ? [] : ['plan has no items'];
  }
  const places = new Set(validPlaceIds);
  const ids = new Set<string>();
  const items = plan.items;
  if (items[0].startMinute !== 0) errors.push(`plan starts at ${items[0].startMinute}, expected 0`);
  if (items[items.length - 1].endMinute !== DAY_MINUTES) {
    errors.push(`plan ends at ${items[items.length - 1].endMinute}, expected ${DAY_MINUTES}`);
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!Number.isFinite(item.startMinute) || !Number.isFinite(item.endMinute)) {
      errors.push(`item #${i} has non-finite time`);
      continue;
    }
    if (item.startMinute < 0 || item.endMinute > DAY_MINUTES) {
      errors.push(`item #${i} out of range ${item.startMinute}-${item.endMinute}`);
    }
    if (item.endMinute <= item.startMinute) {
      errors.push(`item #${i} zero/negative length ${item.startMinute}-${item.endMinute}`);
    }
    if (!Number.isInteger(item.startMinute) || !Number.isInteger(item.endMinute)) {
      errors.push(`item #${i} non-integer minutes ${item.startMinute}-${item.endMinute}`);
    }
    if (!item.placeId || !places.has(item.placeId)) {
      errors.push(`item #${i} unknown placeId ${JSON.stringify(item.placeId)}`);
    }
    if (!PLAN_SOURCES.includes(item.source)) {
      errors.push(`item #${i} bad source ${JSON.stringify(item.source)}`);
    }
    if (!ids.has(item.id)) ids.add(item.id);
    else errors.push(`duplicate item id ${item.id}`);
    if (i > 0) {
      const prev = items[i - 1];
      if (item.startMinute !== prev.endMinute) {
        errors.push(
          `gap/overlap between item #${i - 1} (${prev.startMinute}-${prev.endMinute}) and #${i} (${item.startMinute}-${item.endMinute})`
        );
      }
      if (item.startMinute < prev.startMinute) errors.push(`items not sorted at #${i}`);
    }
  }
  return errors;
}

/** Sum of item durations; a healthy full-day plan always sums to 1440. */
export function totalPlannedMinutes(plan: DailyPlan | null | undefined): number {
  if (!plan || !Array.isArray(plan.items)) return 0;
  return plan.items.reduce((sum, item) => sum + (item.endMinute - item.startMinute), 0);
}

/** Shorthand to locate items overlapping a window [from, to). */
export function itemsInWindow(items: DailyPlanItem[], from: number, to: number): DailyPlanItem[] {
  return items.filter((item) => item.startMinute < to && item.endMinute > from);
}

/** Create a valid pending PromiseRecord fixture. */
export function makePromise(overrides: Record<string, unknown> = {}) {
  return {
    id: 'promise-test-1',
    makerId: 'linxia',
    makerName: '林夏',
    partnerId: 'suqing',
    partnerName: '苏晴',
    day: 1,
    startMinute: 10 * 60,
    endMinute: 11 * 60,
    placeId: 'park',
    placeName: '中心银杏广场',
    activity: '一起散步',
    status: 'pending' as const,
    createdDay: 1,
    createdTimeStr: '08:00',
    ...overrides,
  };
}
