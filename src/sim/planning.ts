import { MESSAGE_KIND_EMOJI, MESSAGE_KIND_LABEL } from './gossip.js';
import {
  AgentState,
  DailyPlan,
  DailyPlanItem,
  PlanSource,
  PromiseRecord,
  TownMessage,
} from './types.js';

/**
 * Pure planning logic (no storage / timers / LLM transport):
 *  - base routine -> DailyPlanItem[]
 *  - validation + tolerant parsing of the LLM plan response
 *  - overlay / gap-fill / finalize -> a full 00:00-24:00 plan
 *  - fallback plan (goal + known messages + promises)
 *  - promise directive parsing and promise -> plan overlay
 *  - current plan item / due promise lookups
 */

export const DAY_MINUTES = 1440;
export const PLAN_START_MINUTE = 6 * 60;
export const PLAN_END_MINUTE = 23 * 60;
export const PROMISE_MIN_START_MINUTE = 6 * 60;
export const PROMISE_MAX_START_MINUTE = 22 * 60 + 30;
export const PROMISE_DEFAULT_DURATION_MINUTES = 60;
/** A "today" promise must start at least this many minutes in the future. */
export const PROMISE_TODAY_LEAD_MINUTES = 20;
export const MAX_PLAN_ITEMS = 12;
export const MAX_PLAN_ACTIVITY_LENGTH = 28;
export const MAX_PLAN_REASON_LENGTH = 48;
const MIN_PLAN_ITEM_MINUTES = 10;
const MAX_PROPOSED_ITEM_MINUTES = 300;

const PLAN_SOURCE_SET = new Set<PlanSource>(['routine', 'goal', 'promise', 'message', 'need']);

const SOURCE_ALIASES: Record<string, PlanSource> = {
  routine: 'routine',
  goal: 'goal',
  promise: 'promise',
  message: 'message',
  need: 'need',
  日常: 'routine',
  作息: 'routine',
  目标: 'goal',
  个人目标: 'goal',
  约定: 'promise',
  消息: 'message',
  传闻: 'message',
  需求: 'need',
};

export interface PlaceLite {
  id: string;
  name: string;
  icon?: string;
}

export interface AgentLite {
  id: string;
  name: string;
}

export interface PromiseParseContext {
  currentDay: number;
  currentMinute: number;
  /** Participants allowed to make the promise (the two people in the dialogue). */
  agents: AgentLite[];
  places: PlaceLite[];
}

export interface PromiseDraft {
  makerId: string;
  makerName: string;
  partnerId: string;
  partnerName: string;
  /** Absolute target day. */
  day: number;
  startMinute: number;
  endMinute: number;
  placeId: string;
  placeName: string;
  activity: string;
}

export interface PlanParseContext {
  day: number;
  places: PlaceLite[];
  promiseIds?: string[];
  /**
   * Real pending promises for `day`. When provided, a promise-source proposal
   * must match the real promise's day/start/end/place exactly; otherwise the
   * promise claim is stripped (the real promise is overlaid later anyway).
   */
  promises?: Array<{
    id: string;
    day: number;
    startMinute: number;
    endMinute: number;
    placeId: string;
  }>;
  messageIds?: string[];
}

export interface ParsedPlanResponse {
  summary: string;
  items: DailyPlanItem[];
}

export interface BuildDailyPlanParams {
  agent: AgentState;
  day: number;
  source: 'llm' | 'fallback';
  summary?: string;
  /** Validated LLM proposals (empty for a pure rule-based fallback). */
  proposed?: DailyPlanItem[];
  promises?: PromiseRecord[];
  messages?: TownMessage[];
  nowTimeStr: string;
  places: PlaceLite[];
}

/* -------------------------------------------------------------------------- */
/* Small text / number helpers                                                */
/* -------------------------------------------------------------------------- */

export function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function cleanInlineText(value: string): string {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function truncateText(value: string, maxLength: number): string {
  const text = cleanInlineText(value);
  const chars = Array.from(text);
  if (chars.length <= maxLength) return text;
  return chars.slice(0, Math.max(0, maxLength - 1)).join('') + '…';
}

/** 0 -> "00:00", 390 -> "06:30", 1440 -> "24:00". */
export function formatMinuteOfDay(minute: number): string {
  const m = clampNumber(Math.round(Number.isFinite(minute) ? minute : 0), 0, DAY_MINUTES);
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * Parse a clock value from an LLM into minutes from midnight.
 *  - "7:30" / "07:30" / "7：30" -> 450
 *  - "7" -> 420 (hour form)
 *  - number 0..24 -> hour form (7.5 -> 450, 24 -> 1440)
 *  - number > 24 -> minutes from midnight (450 -> 450)
 */
export function parseClockMinutes(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    if (value <= 24) return Math.round(value * 60);
    if (value <= DAY_MINUTES) return Math.round(value);
    return null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/：/g, ':').replace(/点/g, ':').replace(/:$/, '');
  if (!text) return null;
  let m = text.match(/^(\d{1,2}):(\d{2})$/);
  if (m) {
    const h = Number(m[1]);
    const mm = Number(m[2]);
    if (!Number.isFinite(h) || !Number.isFinite(mm)) return null;
    if (h === 24 && mm === 0) return DAY_MINUTES;
    if (h > 23 || mm > 59) return null;
    return h * 60 + mm;
  }
  m = text.match(/^(\d{1,2})$/);
  if (m) {
    const h = Number(m[1]);
    if (h >= 0 && h <= 24) return h * 60;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function stripModelNoise(raw: string): string {
  return String(raw ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json|JSON)?/g, '')
    .trim();
}

/* -------------------------------------------------------------------------- */
/* Routine + plan item construction                                           */
/* -------------------------------------------------------------------------- */

export function createRoutinePlanItems(
  agent: Pick<AgentState, 'schedule'>,
  idPrefix = 'routine'
): DailyPlanItem[] {
  const items: DailyPlanItem[] = [];
  const schedule = Array.isArray(agent.schedule) ? agent.schedule : [];
  for (const shift of schedule) {
    const start = clampNumber(Math.round(Number(shift.startHour) * 60), 0, DAY_MINUTES);
    const end = clampNumber(Math.round(Number(shift.endHour) * 60), 0, DAY_MINUTES);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const activity = truncateText(shift.activity || '按日常作息活动', MAX_PLAN_ACTIVITY_LENGTH);
    items.push({
      id: `${idPrefix}-${start}-${end}`,
      startMinute: start,
      endMinute: end,
      placeId: shift.placeId,
      activity,
      emoji: shift.emoji || '📌',
      source: 'routine',
      reason: `基础作息：${truncateText(shift.activity || activity, 34)}`,
    });
  }
  return items.sort((a, b) => a.startMinute - b.startMinute);
}

function makeRestItem(from: number, to: number, placeId: string, index: number): DailyPlanItem {
  return {
    id: `rest-${from}-${to}-${index}`,
    startMinute: from,
    endMinute: to,
    placeId,
    activity: '在家休息',
    emoji: '🏠',
    source: 'routine',
    reason: '基础作息：休息',
  };
}

/**
 * Insert `incoming`, trimming or splitting any existing items it overlaps.
 * Existing items outside the incoming window keep their own metadata; split
 * pieces get a fresh id suffix so React keys stay unique.
 */
export function overlayPlanItem(items: DailyPlanItem[], incoming: DailyPlanItem): DailyPlanItem[] {
  const start = clampNumber(Math.round(incoming.startMinute), 0, DAY_MINUTES);
  const end = clampNumber(Math.round(incoming.endMinute), 0, DAY_MINUTES);
  if (end <= start) return [...items];

  const next: DailyPlanItem[] = [];
  for (const item of items) {
    if (item.endMinute <= start || item.startMinute >= end) {
      next.push(item);
      continue;
    }
    if (item.startMinute < start) {
      next.push({ ...item, endMinute: start, id: `${item.id}~${item.startMinute}-${start}` });
    }
    if (item.endMinute > end) {
      next.push({ ...item, startMinute: end, id: `${item.id}~${end}-${item.endMinute}` });
    }
  }
  next.push({ ...incoming, startMinute: start, endMinute: end });
  next.sort((a, b) => a.startMinute - b.startMinute || a.endMinute - b.endMinute);
  return next;
}

/**
 * Fill every uncovered gap in [0, 1440) with clipped routine fillers. If the
 * fillers themselves do not cover a gap, a generic "在家休息" item is used so
 * the plan always spans the whole day without holes.
 */
export function fillPlanGaps(
  items: DailyPlanItem[],
  fillers: DailyPlanItem[],
  defaultPlaceId: string
): DailyPlanItem[] {
  const out: DailyPlanItem[] = [];
  const sortedFillers = [...fillers].sort(
    (a, b) => a.startMinute - b.startMinute || a.endMinute - b.endMinute
  );
  let restCounter = 0;

  const pushGap = (from: number, to: number) => {
    if (to <= from) return;
    let covered = from;
    for (const filler of sortedFillers) {
      if (filler.endMinute <= covered) continue;
      if (filler.startMinute >= to) break;
      const s = Math.max(filler.startMinute, covered);
      const e = Math.min(filler.endMinute, to);
      if (e <= s) continue;
      if (s > covered) out.push(makeRestItem(covered, s, defaultPlaceId, restCounter++));
      out.push({ ...filler, startMinute: s, endMinute: e });
      covered = e;
      if (covered >= to) break;
    }
    if (covered < to) out.push(makeRestItem(covered, to, defaultPlaceId, restCounter++));
  };

  let cursor = 0;
  for (const item of items) {
    if (item.endMinute <= cursor) continue;
    const start = Math.max(item.startMinute, cursor);
    pushGap(cursor, start);
    out.push(start === item.startMinute ? item : { ...item, startMinute: start });
    cursor = Math.max(cursor, item.endMinute);
  }
  pushGap(cursor, DAY_MINUTES);
  return out.sort((a, b) => a.startMinute - b.startMinute);
}

/**
 * Final pass: sort, clip to [0, 1440), remove overlaps, fill gaps, then assign
 * stable, unique ids. Input order decides who wins on overlap (later wins when
 * merging through overlayPlanItem; by the time we get here there should be none).
 */
export function finalizePlanItems(
  items: DailyPlanItem[],
  routineFillers: DailyPlanItem[],
  defaultPlaceId: string
): DailyPlanItem[] {
  const sorted = items
    .filter(
      (it) =>
        it &&
        Number.isFinite(it.startMinute) &&
        Number.isFinite(it.endMinute) &&
        it.endMinute > it.startMinute &&
        !!it.placeId
    )
    .map((it) => ({
      ...it,
      startMinute: clampNumber(Math.round(it.startMinute), 0, DAY_MINUTES),
      endMinute: clampNumber(Math.round(it.endMinute), 0, DAY_MINUTES),
    }))
    .filter((it) => it.endMinute > it.startMinute)
    .sort((a, b) => a.startMinute - b.startMinute || a.endMinute - b.endMinute);

  const cleaned: DailyPlanItem[] = [];
  let cursor = 0;
  for (const item of sorted) {
    if (item.endMinute <= cursor) continue;
    const start = Math.max(item.startMinute, cursor);
    cleaned.push(start === item.startMinute ? item : { ...item, startMinute: start });
    cursor = item.endMinute;
  }

  const filled = fillPlanGaps(cleaned, routineFillers, defaultPlaceId);
  return filled.map((it, idx) => ({
    ...it,
    id: `plan-${it.source}-${String(it.startMinute).padStart(4, '0')}-${idx}`,
  }));
}

/* -------------------------------------------------------------------------- */
/* Fallback plan pieces: personal goal + known messages                       */
/* -------------------------------------------------------------------------- */

/** Pick a daytime work block and mark a 60-90 minute stretch as the personal goal. */
export function buildGoalPlanItem(
  agent: Pick<AgentState, 'goal' | 'schedule' | 'workPlaceIds'>,
  places: PlaceLite[]
): DailyPlanItem | null {
  const placeIds = new Set(places.map((p) => p.id));
  const goal = agent.goal;
  if (!goal || !goal.title || !goal.title.trim()) return null;

  const routine = createRoutinePlanItems(agent);
  const workIds = new Set(agent.workPlaceIds ?? []);
  const daytime = routine.filter(
    (it) =>
      placeIds.has(it.placeId) &&
      it.startMinute >= 8 * 60 &&
      it.endMinute <= 22 * 60 &&
      it.endMinute - it.startMinute >= 60 &&
      it.startMinute <= 21 * 60
  );
  const workBlocks = daytime.filter((it) => workIds.has(it.placeId));
  const nonHome = daytime.filter((it) => !it.placeId.startsWith('home_'));
  const pool = (workBlocks.length > 0 ? workBlocks : nonHome.length > 0 ? nonHome : daytime).sort(
    (a, b) =>
      b.endMinute - b.startMinute - (a.endMinute - a.startMinute) || a.startMinute - b.startMinute
  );
  if (pool.length === 0) return null;

  // Prefer the first work block that can fit a goal session; fall back to a
  // synthetic late-morning slot at the primary workplace if nothing fits.
  let block = pool.find((it) => it.endMinute - it.startMinute >= 60);
  let placeId: string;
  let start: number;
  let end: number;

  if (block) {
    placeId = block.placeId;
    start = Math.max(block.startMinute, 9 * 60);
    start = Math.ceil(start / 15) * 15;
    if (start + 45 > block.endMinute) start = Math.max(block.startMinute, block.endMinute - 60);
    if (start + 30 > block.endMinute) start = block.startMinute;
    end = Math.min(block.endMinute, start + 90);
    if (end - start < 30) return null;
  } else {
    return null;
  }

  return {
    id: `goal-${start}`,
    startMinute: start,
    endMinute: end,
    placeId,
    activity: truncateText(goal.title, MAX_PLAN_ACTIVITY_LENGTH),
    emoji: '🎯',
    source: 'goal',
    reason: `个人目标：${truncateText(goal.detail || goal.title, 40)}`,
  };
}

/**
 * Add short 30-minute "check out the news" items for the most important active
 * messages this resident knows about (max 2). They are placed inside existing
 * daytime, non-home routine blocks, avoiding the goal block and each other.
 */
export function buildMessagePlanItems(
  agent: Pick<AgentState, 'id' | 'goal' | 'schedule' | 'workPlaceIds'>,
  messages: TownMessage[],
  places: PlaceLite[],
  options?: { avoid?: Array<[number, number]> }
): DailyPlanItem[] {
  const placeIds = new Set(places.map((p) => p.id));
  const known = messages
    .filter((m) => m.status === 'active' && m.knownBy.some((k) => k.agentId === agent.id))
    .sort(
      (a, b) =>
        b.importance - a.importance ||
        b.createdAtDay - a.createdAtDay ||
        b.createdAtMinute - a.createdAtMinute
    )
    .slice(0, 2);
  if (known.length === 0) return [];

  const routine = createRoutinePlanItems(agent);
  const goalItem = buildGoalPlanItem(agent, places);
  const blocked: Array<[number, number]> = goalItem ? [[goalItem.startMinute, goalItem.endMinute]] : [];
  // Callers patching an existing plan pass the windows already occupied by
  // other message items so the second 「留意…」 item does not overwrite the first.
  for (const [avoidStart, avoidEnd] of options?.avoid ?? []) {
    if (Number.isFinite(avoidStart) && Number.isFinite(avoidEnd) && avoidEnd > avoidStart) {
      blocked.push([avoidStart, avoidEnd]);
    }
  }
  const overlapsBlocked = (s: number, e: number) =>
    blocked.some(([bs, be]) => s < be && e > bs);

  const items: DailyPlanItem[] = [];
  for (const message of known) {
    const rawTarget = message.targetPlaceId
      ? places.find((p) => p.id === message.targetPlaceId)
      : undefined;
    // A notice posted at someone's home is not worth a trip across town: only
    // public places are used as the destination for "check out the news" items.
    const targetPlace = rawTarget && !rawTarget.id.startsWith('home_') ? rawTarget : undefined;

    let slot: { start: number; end: number; placeId: string } | null = null;
    for (const block of routine) {
      if (!placeIds.has(block.placeId)) continue;
      if (block.placeId.startsWith('home_')) continue;
      if (block.startMinute < 8 * 60 || block.endMinute > 22 * 60) continue;
      const duration = block.endMinute - block.startMinute;
      if (duration < 45) continue;
      const preferred = block.startMinute + Math.min(60, Math.floor((duration - 30) / 2));
      const tries = [preferred, block.startMinute + 15, block.endMinute - 45].filter(
        (s) => s >= block.startMinute && s + 30 <= block.endMinute
      );
      for (const s of tries) {
        if (overlapsBlocked(s, s + 30)) continue;
        slot = { start: s, end: s + 30, placeId: targetPlace ? targetPlace.id : block.placeId };
        break;
      }
      if (slot) break;
    }

    if (!slot) {
      const fallbackPlace =
        targetPlace ??
        places.find((p) => p.id === 'park') ??
        places.find((p) => !p.id.startsWith('home_')) ??
        places[0];
      if (!fallbackPlace) continue;
      // Try a handful of daytime slots that do not collide with the goal, other
      // message items or the caller-supplied `avoid` windows.
      const candidateStarts = [16 * 60, 17 * 60, 15 * 60, 14 * 60, 18 * 60, 10 * 60, 11 * 60, 13 * 60];
      for (const start of candidateStarts) {
        if (overlapsBlocked(start, start + 30)) continue;
        slot = { start, end: start + 30, placeId: fallbackPlace.id };
        break;
      }
      if (!slot) continue;
    }
    blocked.push([slot.start, slot.end]);

    const shortTitle = truncateText(message.title, 10);
    const shortContent = truncateText(message.content, 12);
    items.push({
      id: `message-${message.id}`,
      startMinute: slot.start,
      endMinute: slot.end,
      placeId: slot.placeId,
      activity: `留意「${shortTitle}」：${shortContent}`,
      emoji: MESSAGE_KIND_EMOJI[message.kind] ?? '📣',
      source: 'message',
      reason: `听说了${MESSAGE_KIND_LABEL[message.kind]}「${truncateText(message.title, 12)}」：${truncateText(
        message.content,
        24
      )}`,
      messageId: message.id,
    });
  }
  return items;
}

/* -------------------------------------------------------------------------- */
/* Promises -> plan items                                                     */
/* -------------------------------------------------------------------------- */

export function promisePlanItemFor(
  promise: PromiseRecord,
  forAgentId: string | null
): DailyPlanItem {
  const otherName =
    forAgentId === promise.partnerId
      ? promise.makerName
      : forAgentId === promise.makerId
        ? promise.partnerName
        : promise.partnerName;
  const activity = truncateText(promise.activity || `在${promise.placeName}碰面`, MAX_PLAN_ACTIVITY_LENGTH);
  return {
    id: `promise-${promise.id}`,
    startMinute: clampNumber(promise.startMinute, 0, DAY_MINUTES),
    endMinute: clampNumber(
      promise.endMinute > promise.startMinute ? promise.endMinute : promise.startMinute + PROMISE_DEFAULT_DURATION_MINUTES,
      0,
      DAY_MINUTES
    ),
    placeId: promise.placeId,
    activity,
    emoji: '🤝',
    source: 'promise',
    reason: `与${otherName}约定：${truncateText(promise.activity || activity, 30)}`,
    promiseId: promise.id,
  };
}

function buildPromisePlanItems(
  agent: AgentState,
  promises: PromiseRecord[],
  day: number,
  places: PlaceLite[]
): DailyPlanItem[] {
  const placeIds = new Set(places.map((p) => p.id));
  return promises
    .filter(
      (p) =>
        p &&
        p.status === 'pending' &&
        p.day === day &&
        (p.makerId === agent.id || p.partnerId === agent.id) &&
        placeIds.has(p.placeId)
    )
    .map((p) => promisePlanItemFor(p, agent.id))
    .sort((a, b) => a.startMinute - b.startMinute);
}

/**
 * Reflect a newly created (or loaded) promise in an already generated plan for
 * the same day. Returns the same plan object when nothing changes.
 */
export function applyPromiseToPlan(
  plan: DailyPlan | null | undefined,
  promise: PromiseRecord,
  agentId: string,
  places: PlaceLite[]
): DailyPlan | null {
  if (!plan || plan.day !== promise.day) return plan ?? null;
  if (promise.makerId !== agentId && promise.partnerId !== agentId) return plan;
  const placeIds = new Set(places.map((p) => p.id));
  if (!placeIds.has(promise.placeId)) return plan;
  const item = promisePlanItemFor(promise, agentId);
  const merged = overlayPlanItem(plan.items, item);
  const fillers = plan.items;
  const defaultPlace = placeIds.has(item.placeId) ? item.placeId : (fillers[0]?.placeId ?? 'home_oak');
  return {
    ...plan,
    items: finalizePlanItems(merged, fillers, defaultPlace),
  };
}

/**
 * Patch an already-generated plan when a resident newly learns a town message
 * (broadcast, whisper, posted notice, gossip). Adds one short 30-minute
 * "check out the news" item, unless the message is already represented or the
 * plan already carries two message items. Returns the same object when no
 * change is needed so callers can cheaply detect a no-op.
 */
export function applyMessageToPlan(
  plan: DailyPlan | null | undefined,
  agent: Pick<AgentState, 'id' | 'goal' | 'schedule' | 'workPlaceIds'>,
  message: TownMessage,
  places: PlaceLite[]
): DailyPlan | null {
  if (!plan) return plan ?? null;
  if (message.status !== 'active') return plan;
  if (plan.items.some((it) => it.messageId === message.id)) return plan;
  if (plan.items.filter((it) => it.source === 'message').length >= 2) return plan;
  const avoid: Array<[number, number]> = plan.items
    .filter((it) => it.source === 'message')
    .map((it) => [it.startMinute, it.endMinute] as [number, number]);
  const candidates = buildMessagePlanItems(agent, [message], places, { avoid });
  if (candidates.length === 0) return plan;
  let items = [...plan.items];
  for (const candidate of candidates) {
    items = overlayPlanItem(items, candidate);
  }
  return {
    ...plan,
    items: finalizePlanItems(items, plan.items, candidates[0].placeId),
  };
}

/* -------------------------------------------------------------------------- */
/* Building the final daily plan                                              */
/* -------------------------------------------------------------------------- */

function fallbackSummary(agent: AgentState, promiseCount: number, messageCount: number): string {
  const goalTitle = agent.goal?.title?.trim();
  const base = goalTitle ? `围绕「${truncateText(goalTitle, 16)}」安排一天` : '按基础作息安排一天';
  const extras: string[] = [];
  if (promiseCount > 0) extras.push(`记下${promiseCount}个约定`);
  if (messageCount > 0) extras.push('留意镇上的消息');
  return extras.length > 0 ? `${base}，${extras.join('，')}。` : `${base}，劳逸结合。`;
}

/**
 * Build the complete daily plan.
 *  - `routine` fills the whole day first;
 *  - LLM proposals (or rule-based goal/message items for fallback) overlay it;
 *  - pending promises always overlay last so they can never be dropped;
 *  - gaps are filled from the routine and ids are normalized.
 * If `source === 'llm'` but no valid proposals were produced, we transparently
 * degrade to the rule-based fallback plan.
 */
export function buildDailyPlan(params: BuildDailyPlanParams): DailyPlan {
  const { agent, day, promises = [], messages = [], places, nowTimeStr } = params;
  const placeIds = new Set(places.map((p) => p.id));
  const routine = createRoutinePlanItems(agent).filter(
    (it) => placeIds.has(it.placeId) && it.endMinute > it.startMinute
  );
  const knownMessages = messages.filter(
    (m) => m.status === 'active' && m.knownBy.some((k) => k.agentId === agent.id)
  );

  const validProposed = (params.proposed ?? []).filter(
    (it) =>
      it &&
      placeIds.has(it.placeId) &&
      Number.isFinite(it.startMinute) &&
      Number.isFinite(it.endMinute) &&
      it.endMinute > it.startMinute
  );

  let effectiveSource: 'llm' | 'fallback' = params.source;
  let proposals: DailyPlanItem[] = [];

  if (params.source === 'llm' && validProposed.length > 0) {
    proposals = [...validProposed].sort(
      (a, b) => a.startMinute - b.startMinute || a.endMinute - b.endMinute
    );
    // Even if the model ignored the news, make sure at least one known message
    // shows up in today's plan.
    if (knownMessages.length > 0 && !proposals.some((it) => it.source === 'message')) {
      proposals.push(...buildMessagePlanItems(agent, knownMessages, places));
    }
  } else {
    effectiveSource = 'fallback';
    const goalItem = buildGoalPlanItem(agent, places);
    if (goalItem) proposals.push(goalItem);
    proposals.push(...buildMessagePlanItems(agent, knownMessages, places));
  }

  let items: DailyPlanItem[] = [...routine];
  for (const proposal of proposals) {
    items = overlayPlanItem(items, overlaySafe(proposal, placeIds));
  }
  const promiseItems = buildPromisePlanItems(agent, promises, day, places);
  for (const promiseItem of promiseItems) {
    items = overlayPlanItem(items, promiseItem);
  }

  const homePlace = placeIds.has(agent.homeId)
    ? agent.homeId
    : (routine[0]?.placeId ?? places[0]?.id ?? 'home_oak');
  items = finalizePlanItems(items, routine, homePlace);

  const summary =
    effectiveSource === 'llm' && params.summary && params.summary.trim()
      ? truncateText(params.summary, 64)
      : fallbackSummary(agent, promiseItems.length, knownMessages.length);

  return {
    day,
    generatedAt: nowTimeStr,
    source: effectiveSource,
    summary,
    items,
  };
}

function overlaySafe(item: DailyPlanItem, placeIds: Set<string>): DailyPlanItem {
  const start = clampNumber(Math.round(item.startMinute), 0, DAY_MINUTES);
  const end = clampNumber(Math.round(item.endMinute), 0, DAY_MINUTES);
  return {
    ...item,
    startMinute: start,
    endMinute: end,
    placeId: placeIds.has(item.placeId) ? item.placeId : [...placeIds][0] ?? item.placeId,
    activity: truncateText(item.activity || '按今日安排活动', MAX_PLAN_ACTIVITY_LENGTH),
    emoji: item.emoji || '📌',
    reason: truncateText(item.reason || '按今日安排推进', MAX_PLAN_REASON_LENGTH),
  };
}

/** Convenience wrapper: pure rule-based plan (no LLM proposals). */
export function buildFallbackPlan(params: {
  agent: AgentState;
  day: number;
  nowTimeStr: string;
  promises?: PromiseRecord[];
  messages?: TownMessage[];
  places: PlaceLite[];
}): DailyPlan {
  return buildDailyPlan({
    agent: params.agent,
    day: params.day,
    source: 'fallback',
    summary: '',
    proposed: [],
    promises: params.promises,
    messages: params.messages,
    nowTimeStr: params.nowTimeStr,
    places: params.places,
  });
}

/* -------------------------------------------------------------------------- */
/* Current item / due promise lookups                                         */
/* -------------------------------------------------------------------------- */

/** Current plan item for a minute of the day (or null when outside the plan). */
export function getCurrentPlanItem(
  plan: DailyPlan | null | undefined,
  minuteOfDay: number
): DailyPlanItem | null {
  if (!plan || !Array.isArray(plan.items)) return null;
  const normalized = ((Math.floor(minuteOfDay) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  return plan.items.find((it) => it.startMinute <= normalized && normalized < it.endMinute) ?? null;
}

/** Current plan item, but only when the plan is actually for `day`. */
export function getCurrentPlanItemForDay(
  plan: DailyPlan | null | undefined,
  day: number,
  minuteOfDay: number
): DailyPlanItem | null {
  if (!plan || plan.day !== day) return null;
  return getCurrentPlanItem(plan, minuteOfDay);
}

/** The next plan item that starts after the given minute (useful for prompts/UI). */
export function getNextPlanItem(
  plan: DailyPlan | null | undefined,
  minuteOfDay: number
): DailyPlanItem | null {
  if (!plan || !Array.isArray(plan.items)) return null;
  return plan.items.find((it) => it.startMinute > minuteOfDay) ?? null;
}

/**
 * A pending promise involving `agentId` is "due" from `leadMinutes` before its
 * start until its end (inclusive). Earliest start wins if several overlap.
 */
export function getDuePromiseForAgent(
  agentId: string,
  promises: PromiseRecord[],
  day: number,
  minuteOfDay: number,
  leadMinutes = 10
): PromiseRecord | null {
  let best: PromiseRecord | null = null;
  for (const p of promises) {
    if (!p || p.status !== 'pending' || p.day !== day) continue;
    if (p.makerId !== agentId && p.partnerId !== agentId) continue;
    if (minuteOfDay < p.startMinute - leadMinutes || minuteOfDay > p.endMinute) continue;
    if (!best || p.startMinute < best.startMinute || (p.startMinute === best.startMinute && p.endMinute < best.endMinute)) {
      best = p;
    }
  }
  return best;
}

/**
 * True when the agent has a promise starting within `upcomingMinutes` or still
 * inside its window — used to avoid pulling them into a spontaneous chat or
 * nightly reflection right before they are due to meet someone.
 */
export function hasPromiseAround(
  agentId: string,
  promises: PromiseRecord[],
  day: number,
  minuteOfDay: number,
  upcomingMinutes = 12
): boolean {
  return promises.some(
    (p) =>
      p &&
      p.status === 'pending' &&
      p.day === day &&
      (p.makerId === agentId || p.partnerId === agentId) &&
      minuteOfDay >= p.startMinute - upcomingMinutes &&
      minuteOfDay <= p.endMinute
  );
}

/* -------------------------------------------------------------------------- */
/* Dialogue "约定:" directive parsing                                         */
/* -------------------------------------------------------------------------- */

function findAgent(agents: AgentLite[], raw: string): AgentLite | null {
  const key = raw.trim();
  if (!key) return null;
  return agents.find((a) => a.id === key || a.name === key) ?? null;
}

/**
 * Parse `发起人|对方|今天/明天|HH:MM|地点ID|活动`.
 * Rejects unknown residents, non-participants, past/too-soon/impossible times,
 * unknown places and empty/too-short activities.
 */
export function parsePromiseDirective(
  rawValue: string,
  ctx: PromiseParseContext
): PromiseDraft | null {
  const parts = String(rawValue ?? '')
    .split(/[|｜]/)
    .map((s) => s.trim());
  if (parts.length < 6) return null;
  const [makerRaw, partnerRaw, dayRaw, timeRaw, placeRaw, ...activityParts] = parts;
  if (!makerRaw || !partnerRaw || !dayRaw || !timeRaw || !placeRaw) return null;

  const maker = findAgent(ctx.agents, makerRaw);
  const partner = findAgent(ctx.agents, partnerRaw);
  if (!maker || !partner || maker.id === partner.id) return null;

  let day: number | null = null;
  const dayText = dayRaw.replace(/\s+/g, '');
  if (/^(今天|今日|当天|today)$/i.test(dayText)) day = ctx.currentDay;
  else if (/^(明天|明日|次日|tomorrow)$/i.test(dayText)) day = ctx.currentDay + 1;
  else {
    const m = dayText.match(/^第?(\d{1,3})天$/);
    if (m && Number(m[1]) >= ctx.currentDay && Number(m[1]) <= ctx.currentDay + 7) {
      day = Number(m[1]);
    }
  }
  if (day == null) return null;

  const startMinute = parseClockMinutes(timeRaw);
  if (startMinute == null || startMinute >= DAY_MINUTES) return null;
  if (startMinute < PROMISE_MIN_START_MINUTE || startMinute > PROMISE_MAX_START_MINUTE) return null;
  if (day === ctx.currentDay && startMinute < ctx.currentMinute + PROMISE_TODAY_LEAD_MINUTES) return null;

  const place = ctx.places.find((p) => p.id === placeRaw || p.name === placeRaw);
  if (!place) return null;

  const activityRaw = activityParts.join('|').trim();
  const activity = truncateText(
    activityRaw || `在${place.name}碰面聊聊`,
    MAX_PLAN_ACTIVITY_LENGTH
  );
  if (Array.from(activity).length < 2) return null;

  const endMinute = Math.min(DAY_MINUTES, startMinute + PROMISE_DEFAULT_DURATION_MINUTES);
  if (endMinute <= startMinute) return null;

  return {
    makerId: maker.id,
    makerName: maker.name,
    partnerId: partner.id,
    partnerName: partner.name,
    day,
    startMinute,
    endMinute,
    placeId: place.id,
    placeName: place.name,
    activity,
  };
}

/* -------------------------------------------------------------------------- */
/* Promise grounding: a 约定 line is only accepted when the 4 dialogue turns  */
/* actually say it (prevents LLM from hallucinating an appointment in a fight) */
/* -------------------------------------------------------------------------- */

const PROMISE_STRONG_CUE =
  /约定|约好|约了|约在|约个|约你|约我|见面|碰头|碰面|等你|等我|说好|说定了|讲好|定好|答应|一言为定|不见不散|记得来|别忘了|回头见|回头聊|回头一起|改天见|明天见|后天见|陪我|陪你|陪他|陪她|邀请|请你|邀你|来(?:找我|帮我|看我|拿|玩|尝|喝|坐|一趟|我|我家|我这儿|工坊|咖啡馆|酒馆|广场|图书馆)|过来(?:帮|看|玩|坐|拿|找)|帮我|帮我看|帮你|帮个忙|带(?:给你|点|上)|给我带|到我|去我家|来我家/;
const PROMISE_TIME_CUE =
  /明天|明日|后天|大后天|今晚|今天|周[一二三四五六日天]|星期[一二三四五六日天]|下午|晚上|上午|中午|傍晚|改天|回头|待会儿|等会儿|一会儿|晚点|到时候/;
const PROMISE_SOFT_CUE = /一起|帮|带|给|陪|见面|碰头|过来|约|明天见|后天见|回头见|改天见/;

const ACTIVITY_GENERIC_GRAMS = new Set<string>([
  '一起', '聊聊', '聊天', '一下', '我们', '你们', '大家', '今天', '明天', '后天', '下午', '晚上',
  '上午', '中午', '时候', '看看', '去做', '出来', '待会', '等会', '没事', '有空', '回头', '到时候',
  '一起玩', '一起去', '聊聊天', '一起聊', '一起做', '一起干', '见个面', '碰个头',
]);

/**
 * Distinctive keywords from a promise's activity (e.g. 「看画稿」→ 看画/画稿,
 * 「秋季市集摆摊」→ 市集/摆摊). Used to check whether the dialogue grounds it.
 */
export function extractPromiseActivityKeywords(activity: string): string[] {
  const raw = String(activity ?? '');
  const compact = raw
    .replace(/[，。！？；：、,.!?;:\s「」“”"'‘’（）()【】\[\]|｜/—\-_~～…·]+/g, '')
    .trim();
  if (compact.length < 2) return [];
  const out = new Set<string>();
  for (const segment of raw.split(/[，。！？；：、,.!?;:\s「」“”"'‘’（）()【】\[\]|｜/—\-_~～…·]+/)) {
    const seg = segment.trim();
    if (seg.length >= 2 && seg.length <= 16 && !ACTIVITY_GENERIC_GRAMS.has(seg)) out.add(seg);
  }
  for (let n = 2; n <= Math.min(4, compact.length); n++) {
    for (let i = 0; i + n <= compact.length; i++) {
      const gram = compact.slice(i, i + n);
      if (ACTIVITY_GENERIC_GRAMS.has(gram)) continue;
      if (/^[的了和与在是有个要就都也还又很太这那我你他她它们去来]+$/.test(gram)) continue;
      out.add(gram);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * A promise extracted from a conversation is only kept when the four dialogue
 * turns actually support it: either the activity is mentioned, or the turns
 * contain a clear agreement cue (答应/约好/一起/见面/帮你/来工坊…), or a time
 * cue combined with a soft agreement cue. This prevents a clash conversation
 * about soup/articles from spawning a random 「约定: …摆摊」 line.
 */
export function isPromiseGroundedInDialogue(
  turns: Array<{ text: string }>,
  promise: Pick<PromiseDraft, 'activity'>
): boolean {
  const text = (turns ?? [])
    .map((t) => String(t?.text ?? ''))
    .join('\n')
    .trim();
  if (!text) return false;
  if (extractPromiseActivityKeywords(promise?.activity ?? '').some((k) => text.includes(k))) {
    return true;
  }
  if (PROMISE_STRONG_CUE.test(text)) return true;
  if (PROMISE_TIME_CUE.test(text) && PROMISE_SOFT_CUE.test(text)) return true;
  return false;
}

/* -------------------------------------------------------------------------- */
/* LLM plan response parsing                                                  */
/* -------------------------------------------------------------------------- */

function extractJsonPayload(raw: string): unknown | null {
  const starts: number[] = [];
  for (let i = 0; i < raw.length && starts.length < 6; i++) {
    if (raw[i] === '{' || raw[i] === '[') starts.push(i);
  }
  for (const start of starts) {
    const open = raw[start];
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < raw.length; i++) {
      const ch = raw[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) {
          const candidate = raw.slice(start, i + 1);
          try {
            return JSON.parse(candidate) as unknown;
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

function parsePlace(raw: string, places: PlaceLite[]): PlaceLite | null {
  const key = raw.trim();
  if (!key) return null;
  return places.find((p) => p.id === key || p.name === key) ?? null;
}

/**
 * Validate and normalize one raw plan item from the LLM. Accepts several common
 * key aliases and both "HH:MM" strings and numeric minutes/hours. Returns null
 * for unusable items (unknown place, bad/too-short time, empty activity).
 */
export function normalizeProposedPlanItem(
  raw: unknown,
  ctx: PlanParseContext
): DailyPlanItem | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const rawStart =
    obj.start ?? obj.startMinute ?? obj.startTime ?? obj.start_time ?? obj.startAt ?? obj.from ?? obj.startHour ?? obj.start_hour;
  const rawEnd =
    obj.end ?? obj.endMinute ?? obj.endTime ?? obj.end_time ?? obj.endAt ?? obj.to ?? obj.endHour ?? obj.end_hour;
  let start = parseClockMinutes(rawStart);
  let end = parseClockMinutes(rawEnd);
  if (start == null || end == null) return null;

  const placeRaw = pickString(obj, ['placeId', 'place_id', 'place', 'location', 'where', 'venue']);
  const place = parsePlace(placeRaw, ctx.places);
  if (!place) return null;

  const activityRaw = pickString(obj, ['activity', 'title', 'what', 'task', 'plan', 'name']);
  const activity = truncateText(activityRaw, MAX_PLAN_ACTIVITY_LENGTH);
  if (Array.from(activity).length < 2) return null;

  start = Math.round(start);
  end = Math.round(end);
  if (start < PLAN_START_MINUTE) start = PLAN_START_MINUTE;
  if (start >= PLAN_END_MINUTE) return null;
  if (end > PLAN_END_MINUTE) end = PLAN_END_MINUTE;
  if (end <= start) return null;
  if (end - start < MIN_PLAN_ITEM_MINUTES) return null;
  if (end - start > MAX_PROPOSED_ITEM_MINUTES) end = start + MAX_PROPOSED_ITEM_MINUTES;

  const rawSource = pickString(obj, ['source', 'type', 'kind']).toLowerCase();
  let source: PlanSource = SOURCE_ALIASES[rawSource] ?? 'goal';

  const promiseIds = new Set(ctx.promiseIds ?? (ctx.promises ?? []).map((p) => p.id));
  const messageIds = new Set(ctx.messageIds ?? []);
  const rawPromiseId = pickString(obj, ['promiseId', 'promise_id', 'promise']);
  const rawMessageId = pickString(obj, ['messageId', 'message_id', 'message']);
  let promiseId = rawPromiseId && promiseIds.has(rawPromiseId) ? rawPromiseId : undefined;
  let messageId = rawMessageId && messageIds.has(rawMessageId) ? rawMessageId : undefined;

  // A promiseId claim must match the real promise's day, exact window and place.
  // A mismatching proposal (e.g. 10:00@cafe for a 16:00@park promise) loses its
  // promise claim and becomes a normal goal item; the canonical promise item is
  // overlaid from world.promises afterwards so the plan never carries two
  // conflicting items with the same promiseId.
  if (promiseId && ctx.promises) {
    const real = ctx.promises.find((p) => p.id === promiseId);
    const matches =
      !!real &&
      real.day === ctx.day &&
      real.placeId === place.id &&
      real.startMinute === start &&
      real.endMinute === end;
    if (!matches) promiseId = undefined;
  }

  if (promiseId) {
    source = 'promise';
  } else if (messageId && source !== 'promise') {
    source = 'message';
  }
  if (source === 'promise' && !promiseId) source = 'goal';
  if (source === 'message' && !messageId) source = 'goal';
  if (source === 'promise' && promiseId) messageId = undefined;
  if (source === 'message' && messageId) promiseId = undefined;

  const emojiRaw = pickString(obj, ['emoji', 'icon']);
  const emoji = emojiRaw ? Array.from(emojiRaw).slice(0, 2).join('') : '📌';
  const reasonRaw = pickString(obj, ['reason', 'why', 'note', 'detail', 'purpose']);
  const reason = truncateText(reasonRaw || '按今日安排推进', MAX_PLAN_REASON_LENGTH);

  const item: DailyPlanItem = {
    id: `llm-${start}-${end}`,
    startMinute: start,
    endMinute: end,
    placeId: place.id,
    activity,
    emoji,
    source,
    reason,
  };
  if (promiseId) item.promiseId = promiseId;
  if (messageId) item.messageId = messageId;
  return item;
}

function parsePlanLines(raw: string, ctx: PlanParseContext): DailyPlanItem[] {
  const items: DailyPlanItem[] = [];
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim())
    .filter(Boolean);
  for (const line of lines) {
    const m = line.match(
      /^(\d{1,2})[:：](\d{2})\s*[-–—~至到]\s*(\d{1,2})[:：](\d{2})\s*[|｜,，\t]\s*([^|｜,，\t]+?)\s*[|｜,，\t]\s*(.+)$/
    );
    if (!m) continue;
    const rest = m[6].split(/[|｜]/).map((s) => s.trim());
    const activity = rest[0] ?? '';
    const source = rest[1] ?? '';
    const reason = rest.slice(2).join(' ');
    const item = normalizeProposedPlanItem(
      {
        start: `${m[1]}:${m[2]}`,
        end: `${m[3]}:${m[4]}`,
        placeId: m[5].trim(),
        activity,
        source,
        reason,
      },
      ctx
    );
    if (item) items.push(item);
  }
  return items;
}

/**
 * Tolerant parser for the LLM daily-plan response. Prefers JSON (with or without
 * markdown fences / thinking blocks) and falls back to `HH:MM-HH:MM | place |
 * activity | source | reason` lines. Only validated items are returned; an empty
 * result tells the world to use the rule-based fallback plan.
 */
export function parsePlanResponse(raw: string, ctx: PlanParseContext): ParsedPlanResponse {
  const cleaned = stripModelNoise(raw);
  let summary = '';
  let rawItems: unknown[] = [];
  const payload = extractJsonPayload(cleaned);
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    summary = pickString(obj, ['summary', 'overview', 'theme', 'tip', 'note']);
    const list = obj.items ?? obj.plan ?? obj.schedule ?? obj.arrangements ?? obj.tasks ?? obj.timeline;
    if (Array.isArray(list)) rawItems = list;
  }

  let items: DailyPlanItem[] = [];
  for (const rawItem of rawItems) {
    const item = normalizeProposedPlanItem(rawItem, ctx);
    if (item) items.push(item);
  }
  if (items.length === 0) {
    items = parsePlanLines(cleaned, ctx);
  }
  items.sort((a, b) => a.startMinute - b.startMinute || a.endMinute - b.endMinute);
  items = items.slice(0, MAX_PLAN_ITEMS);

  // Cap LLM-proposed message items at two: any extra keeps its slot/activity but
  // is demoted to a goal item with no messageId claim.
  let messageItemCount = 0;
  for (const item of items) {
    if (item.source !== 'message') continue;
    messageItemCount++;
    if (messageItemCount > 2) {
      item.source = 'goal';
      delete item.messageId;
    }
  }

  return { summary: truncateText(summary, 64), items };
}

/* -------------------------------------------------------------------------- */
/* Persistence normalization                                                  */
/* -------------------------------------------------------------------------- */

/** Validate a persisted DailyPlan from profile_json; returns null on bad shape. */
export function normalizeDailyPlan(raw: unknown): DailyPlan | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const day = Number(obj.day);
  if (!Number.isFinite(day) || day < 1) return null;
  const source = obj.source === 'llm' ? 'llm' : obj.source === 'fallback' ? 'fallback' : null;
  if (!source) return null;
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const items: DailyPlanItem[] = [];
  for (const entry of rawItems) {
    const it = asRecord(entry);
    if (!it) continue;
    const start = Number(it.startMinute);
    const end = Number(it.endMinute);
    const placeId = typeof it.placeId === 'string' ? it.placeId : '';
    const activity = typeof it.activity === 'string' ? it.activity : '';
    if (!Number.isFinite(start) || !Number.isFinite(end) || !placeId || !activity) {
      continue;
    }
    // Clamp first, then require a non-empty window: out-of-range items such as
    // [2000, 2100] or [-100, -50] must be dropped instead of collapsing into
    // [1440, 1440] / [0, 0] zero-length entries.
    const startMinute = clampNumber(Math.round(start), 0, DAY_MINUTES);
    const endMinute = clampNumber(Math.round(end), 0, DAY_MINUTES);
    if (endMinute <= startMinute) continue;
    const rawSource = String(it.source ?? '');
    const itemSource: PlanSource = PLAN_SOURCE_SET.has(rawSource as PlanSource)
      ? (rawSource as PlanSource)
      : 'routine';
    const item: DailyPlanItem = {
      id: typeof it.id === 'string' && it.id ? it.id : `plan-${startMinute}`,
      startMinute,
      endMinute,
      placeId,
      activity: truncateText(activity, MAX_PLAN_ACTIVITY_LENGTH),
      emoji: typeof it.emoji === 'string' && it.emoji ? it.emoji : '📌',
      source: itemSource,
      reason: typeof it.reason === 'string' ? truncateText(it.reason, MAX_PLAN_REASON_LENGTH) : '',
    };
    if (typeof it.promiseId === 'string' && it.promiseId) item.promiseId = it.promiseId;
    if (typeof it.messageId === 'string' && it.messageId) item.messageId = it.messageId;
    items.push(item);
  }
  if (items.length === 0) return null;
  items.sort((a, b) => a.startMinute - b.startMinute || a.endMinute - b.endMinute);
  return {
    day: Math.round(day),
    generatedAt: typeof obj.generatedAt === 'string' ? obj.generatedAt : '',
    source,
    summary: typeof obj.summary === 'string' ? obj.summary : '',
    items,
  };
}

/**
 * Load-time repair for plans written by older code (QA P4 / lead day-11 case):
 * an LLM promise proposal whose promiseId belonged to a real promise but whose
 * time/place did not match it could survive next to the canonical promise item,
 * leaving two items with the same promiseId (e.g. 540-600 bakery「市集新品试吃（与周伯）」
 * + real 600-660「市集新品试吃」).
 *
 * For every plan item that carries a `promiseId`:
 *  - look up the real PromiseRecord by id;
 *  - keep it only if the promise exists AND day / startMinute / endMinute /
 *    placeId all match the record AND no earlier item already kept that promiseId;
 *  - otherwise drop the bad item.
 * If anything was dropped, the holes are filled from the resident's base routine
 * and the whole day is finalized again (0-1440, contiguous, no overlaps). Normal
 * items (no promiseId) are never touched beyond overlap/gap finalization, and a
 * plan with no bad promise items is returned as the SAME object (no churn).
 * New plans built by the fixed P4 pipeline always match, so this is a no-op for
 * them and for freshly generated plans.
 */
export function repairHistoricalPlan(
  plan: DailyPlan | null | undefined,
  agent: Pick<AgentState, 'homeId' | 'schedule'>,
  promises: Array<
    Pick<PromiseRecord, 'id' | 'day' | 'startMinute' | 'endMinute' | 'placeId'>
  >,
  places: PlaceLite[]
): DailyPlan | null {
  if (!plan || !Array.isArray(plan.items)) return plan ?? null;
  const promiseById = new Map<string, (typeof promises)[number]>();
  for (const promise of promises ?? []) {
    if (promise && typeof promise.id === 'string' && promise.id) promiseById.set(promise.id, promise);
  }

  const kept: DailyPlanItem[] = [];
  const keptPromiseIds = new Set<string>();
  let dropped = 0;
  for (const item of plan.items) {
    if (!item) continue;
    if (!item.promiseId) {
      kept.push(item);
      continue;
    }
    const real = promiseById.get(item.promiseId);
    const matches =
      !!real &&
      real.day === plan.day &&
      real.startMinute === item.startMinute &&
      real.endMinute === item.endMinute &&
      real.placeId === item.placeId;
    if (!matches || keptPromiseIds.has(item.promiseId)) {
      dropped += 1;
      continue;
    }
    keptPromiseIds.add(item.promiseId);
    kept.push(item);
  }
  // Nothing suspicious: keep the original plan object (and its item ids) intact.
  if (dropped === 0) return plan;

  const placeIds = new Set(places.map((p) => p.id));
  const routine = createRoutinePlanItems(agent);
  const homePlace = placeIds.has(agent.homeId)
    ? agent.homeId
    : (routine[0]?.placeId ?? places[0]?.id ?? 'home_oak');
  const items = finalizePlanItems(kept, routine, homePlace);
  return { ...plan, items };
}
