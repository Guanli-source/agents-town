import {
  MessageKnownBy,
  MessageSpreadEdge,
  MessageVia,
  PromiseRecord,
  TownMessage,
  TownMessageKind,
  TownMessageSource,
} from './types.js';

/**
 * Pure-ish helpers for "投石" (town messages) and gossip propagation.
 * Nothing in this module touches storage, the world or timers: the world layer
 * calls these functions and persists/records the results, which keeps the
 * propagation rules deterministic and easy to test with a seeded random source.
 */

export const MESSAGE_KIND_LABEL: Record<TownMessageKind, string> = {
  event: '活动',
  rumor: '流言',
  notice: '通知',
  incident: '突发',
};

export const MESSAGE_KIND_EMOJI: Record<TownMessageKind, string> = {
  event: '🎪',
  rumor: '👂',
  notice: '📌',
  incident: '⚡',
};

export const MESSAGE_KINDS: TownMessageKind[] = ['event', 'rumor', 'notice', 'incident'];
export const MESSAGE_MODES: TownMessageSource[] = ['whisper', 'post', 'broadcast'];

/**
 * How talkative each resident is (0 ~ 1). Known residents get hand-tuned values;
 * unknown ids fall back to a trait-based heuristic so migrating agents still work.
 */
export const AGENT_SOCIALITY: Record<string, number> = {
  linxia: 0.85,
  chenmo: 0.32,
  suqing: 0.62,
  zhoubo: 0.55,
  ajie: 0.95,
  xunuo: 0.88,
};

export interface GossipParty {
  id: string;
  name: string;
  traits?: string[];
}

export interface GossipCandidate {
  message: TownMessage;
  from: GossipParty;
  to: GossipParty;
  chance: number;
}

export interface EncounterGossipOutcome {
  message: TownMessage;
  from: GossipParty;
  to: GossipParty;
  chance: number;
  roll: number;
  spreads: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return clamp(value, 0, 1);
}

export function getAgentSociality(agentId: string, traits?: string[]): number {
  const tuned = AGENT_SOCIALITY[agentId];
  if (typeof tuned === 'number') return clampUnit(tuned);
  if (traits && traits.length > 0) {
    let score = 0.5;
    for (const trait of traits) {
      if (/社交|热情|健谈|豪爽|开朗|外向|健谈|活泼/.test(trait)) score += 0.12;
      if (/社恐|内向|慢热|独行|冷|沉默/.test(trait)) score -= 0.12;
    }
    return clampUnit(score);
  }
  return 0.5;
}

export function doesKnowMessage(message: TownMessage, agentId: string): boolean {
  return message.knownBy.some((k) => k.agentId === agentId);
}

/**
 * Probability that one resident passes a message on to another during an encounter.
 * Driven by how important the news is and how sociable both parties are, plus how
 * close they are. Always within [0.05, 0.85] so low-importance gossip still has a
 * chance while important news never becomes a guaranteed instant broadcast.
 */
export function computeSpreadChance(params: {
  importance: number;
  fromSociality?: number;
  toOpenness?: number;
  affinity?: number;
}): number {
  const importance = clamp(Number.isFinite(params.importance) ? params.importance : 5, 1, 10);
  const fromSociality = clampUnit(params.fromSociality ?? 0.5);
  const toOpenness = clampUnit(params.toOpenness ?? 0.6);
  const affinity = clamp(Number.isFinite(params.affinity) ? (params.affinity as number) : 50, 0, 100);

  const byImportance = 0.34 * (importance / 10);
  const bySociality = 0.24 * fromSociality + 0.1 * toOpenness;
  const byAffinity = 0.12 * ((affinity - 40) / 60);
  return clamp(0.08 + byImportance + bySociality + byAffinity, 0.05, 0.85);
}

/**
 * Active messages the given resident knows about, most important / newest first.
 */
export function getKnownActiveMessages(
  messages: TownMessage[],
  agentId: string,
  limit = 2
): TownMessage[] {
  return messages
    .filter((m) => m.status === 'active' && doesKnowMessage(m, agentId))
    .sort(
      (a, b) =>
        b.importance - a.importance ||
        b.createdAtDay - a.createdAtDay ||
        b.createdAtMinute - a.createdAtMinute
    )
    .slice(0, Math.max(0, limit));
}

export function isGossipEligible(message: TownMessage, fromId: string, toId: string): boolean {
  if (message.status !== 'active') return false;
  if (fromId === toId) return false;
  return doesKnowMessage(message, fromId) && !doesKnowMessage(message, toId);
}

/* -------------------------------------------------------------------------- */
/* Text keyword helpers used to keep "spread chain" and dialogue consistent   */
/* -------------------------------------------------------------------------- */

const KEYWORD_STOPWORDS = new Set<string>([
  '我们', '你们', '他们', '她们', '大家', '今天', '明天', '昨天', '现在', '最近', '什么', '怎么',
  '这个', '那个', '一个', '一下', '可以', '欢迎', '时候', '觉得', '知道', '听说', '真的', '不是',
  '就是', '还是', '但是', '因为', '所以', '如果', '然后', '已经', '没有', '一起', '回头', '有空',
  '聊聊', '周末', '下周末', '上午', '下午', '晚上', '今晚', '中午', '一点', '有点', '不要', '不会',
  '不能', '我要', '你要', '好的', '好吧', '行吧', '谢谢', '没事', '那儿', '这儿', '哪里', '消息',
  '传闻', '活动', '事情', '大家来', '欢迎大家', '欢迎大', '迎大家', '记得', '一定要', '千万',
]);

function compactKeywordText(value: string): string {
  return String(value ?? '')
    .replace(/[，。！？；：、,.!?;:\s「」“”"'‘’（）()【】\[\]|｜/—\-_~～…·]+/g, '')
    .trim();
}

function splitKeywordSegments(value: string): string[] {
  return String(value ?? '')
    .split(/[，。！？；：、,.!?;:\s「」“”"'‘’（）()【】\[\]|｜/—\-_~～…·]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

function pushKeywordGram(set: Set<string>, gram: string): void {
  if (gram.length < 2) return;
  if (KEYWORD_STOPWORDS.has(gram)) return;
  if (/^[的了和与在是有个要就都也还又很太这那我你他她它们]+$/.test(gram)) return;
  set.add(gram);
}

/**
 * Distinctive keywords extracted from a message title: the full title, its
 * segments and 2-4 character n-grams. Used to (a) detect whether a dialogue
 * actually mentions a gossiped message and (b) match a promise's activity to a
 * message title.
 */
export function extractTitleKeywords(title: string): string[] {
  const cleaned = compactKeywordText(title);
  if (cleaned.length < 2) return [];
  const out = new Set<string>();
  out.add(cleaned);
  for (const seg of splitKeywordSegments(title)) {
    if (seg.length >= 2) out.add(seg);
  }
  for (let n = 2; n <= Math.min(4, cleaned.length); n++) {
    for (let i = 0; i + n <= cleaned.length; i++) {
      pushKeywordGram(out, cleaned.slice(i, i + n));
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * Keywords from a message's title + content (n-grams per clause, filtering
 * generic small-talk words). A dialogue "mentions" the message when it contains
 * at least one of these — e.g. 「秋季市集」/「市集」/「银杏广」/「摆摊」/「品尝」.
 */
export function extractMessageKeywords(
  message: Pick<TownMessage, 'title' | 'content'>
): string[] {
  const out = new Set<string>(extractTitleKeywords(message.title ?? ''));
  for (const seg of splitKeywordSegments(message.content ?? '')) {
    if (seg.length <= 16) pushKeywordGram(out, seg);
    for (let n = 2; n <= Math.min(3, seg.length); n++) {
      for (let i = 0; i + n <= seg.length; i++) {
        pushKeywordGram(out, seg.slice(i, i + n));
      }
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

export function textMentionsMessage(
  text: string,
  message: Pick<TownMessage, 'title' | 'content'>
): boolean {
  const source = String(text ?? '');
  if (!source.trim()) return false;
  return extractMessageKeywords(message).some((keyword) => source.includes(keyword));
}

/**
 * Self-check for the gossip consistency rule: the dialogue must actually
 * mention the message that the rules recorded as spread. When `fromId` is
 * given, the spreader themself must be the one who mentions it (not just the
 * listener), matching the prompt's hard requirement.
 */
export function dialogueMentionsGossip(
  turns: Array<{ speakerId?: string; text: string }>,
  message: Pick<TownMessage, 'title' | 'content'>,
  fromId?: string
): boolean {
  const list = (turns ?? []).filter((t) => t && typeof t.text === 'string');
  if (list.length === 0) return false;
  if (!list.some((t) => textMentionsMessage(t.text, message))) return false;
  if (!fromId) return true;
  return list.some(
    (t) => (t.speakerId === undefined || t.speakerId === fromId) && textMentionsMessage(t.text, message)
  );
}

export interface RuleMessageActionDraft {
  messageId: string;
  agentId: string;
  agentName: string;
  description: string;
}

function clipPlain(value: string, maxLength: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(text);
  if (chars.length <= maxLength) return text;
  return chars.slice(0, Math.max(0, maxLength - 1)).join('') + '…';
}

/**
 * Rule fallback for the "行动链": when a resident receives a message and their
 * today plan is patched with a「留意…」item, record this action on the message.
 */
export function buildPlanAdjustmentAction(
  message: Pick<TownMessage, 'id' | 'title'>,
  agent: { id: string; name: string }
): RuleMessageActionDraft {
  return {
    messageId: message.id,
    agentId: agent.id,
    agentName: agent.name,
    description: `留意「${clipPlain(message.title, 12)}」，调整今日安排`,
  };
}

/**
 * Rule fallback for actions grounded in a promise: when the promise activity
 * mentions a known message's title (e.g. 「去秋季市集摆摊」 matches the message
 * 「秋季市集」), both participants who already know that message get an action
 * ("决定去秋季市集摆摊"). Residents who do not know the message never get one.
 */
export function buildPromiseMessageActions(
  promise: Pick<PromiseRecord, 'makerId' | 'makerName' | 'partnerId' | 'partnerName' | 'activity'>,
  messages: TownMessage[]
): RuleMessageActionDraft[] {
  const out: RuleMessageActionDraft[] = [];
  const activity = String(promise.activity ?? '').trim();
  if (!activity) return out;
  const activityCompact = compactKeywordText(activity);
  const description = clipPlain(activity.startsWith('去') ? `决定${activity}` : `决定去${activity}`, 30);
  const parties: Array<[string, string]> = [
    [promise.makerId, promise.makerName],
    [promise.partnerId, promise.partnerName],
  ];
  for (const message of messages) {
    const title = String(message.title ?? '').trim();
    if (title.length < 2) continue;
    const titleKeys = extractTitleKeywords(title);
    const matched =
      activity.includes(title) ||
      (activityCompact.length >= 2 &&
        titleKeys.some((key) => key.length >= 2 && activityCompact.includes(key)));
    if (!matched) continue;
    for (const [agentId, agentName] of parties) {
      if (!agentId || !agentName) continue;
      // Never give an action to someone who does not know the message.
      if (!message.knownBy.some((k) => k.agentId === agentId)) continue;
      if (out.some((a) => a.messageId === message.id && a.agentId === agentId)) continue;
      out.push({ messageId: message.id, agentId, agentName, description });
    }
  }
  return out;
}

/**
 * Pick at most one message that `from` could tell `to`, weighted by its spread chance.
 * Pure selection: does NOT roll whether the listener actually learns it; callers
 * either roll with `computeSpreadChance` or use `chooseEncounterGossip`.
 */
export function chooseGossipCandidate(params: {
  messages: TownMessage[];
  from: GossipParty;
  to: GossipParty;
  affinity?: number;
  random?: () => number;
}): GossipCandidate | null {
  const random = params.random ?? Math.random;
  const eligible: GossipCandidate[] = [];
  for (const message of params.messages) {
    if (!isGossipEligible(message, params.from.id, params.to.id)) continue;
    const chance = computeSpreadChance({
      importance: message.importance,
      fromSociality: getAgentSociality(params.from.id, params.from.traits),
      toOpenness: getAgentSociality(params.to.id, params.to.traits),
      affinity: params.affinity ?? 50,
    });
    eligible.push({ message, from: params.from, to: params.to, chance });
  }
  if (eligible.length === 0) return null;
  eligible.sort(
    (a, b) =>
      b.chance - a.chance ||
      b.message.importance - a.message.importance ||
      b.message.createdAtDay - a.message.createdAtDay ||
      b.message.createdAtMinute - a.message.createdAtMinute
  );

  const total = eligible.reduce((sum, c) => sum + c.chance, 0);
  let roll = random() * total;
  for (const candidate of eligible) {
    roll -= candidate.chance;
    if (roll <= 0) return candidate;
  }
  return eligible[eligible.length - 1];
}

/**
 * One encounter can spread at most ONE message in ONE direction. The message is
 * picked (weighted by chance) from the A→B / B→A candidates, then a single roll
 * decides whether it actually spreads. When it does, the caller records the
 * knownBy entry + spread edge via `recordGossip` before building the dialogue.
 */
export function chooseEncounterGossip(params: {
  messages: TownMessage[];
  agentA: GossipParty;
  agentB: GossipParty;
  affinity?: number;
  random?: () => number;
}): EncounterGossipOutcome | null {
  const random = params.random ?? Math.random;
  const candidates: GossipCandidate[] = [];
  const ab = chooseGossipCandidate({
    messages: params.messages,
    from: params.agentA,
    to: params.agentB,
    affinity: params.affinity,
    random,
  });
  const ba = chooseGossipCandidate({
    messages: params.messages,
    from: params.agentB,
    to: params.agentA,
    affinity: params.affinity,
    random,
  });
  if (ab) candidates.push(ab);
  if (ba) candidates.push(ba);
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.chance - a.chance);
  const total = candidates.reduce((sum, c) => sum + c.chance, 0);
  let pickRoll = random() * total;
  let picked = candidates[candidates.length - 1];
  for (const candidate of candidates) {
    pickRoll -= candidate.chance;
    if (pickRoll <= 0) {
      picked = candidate;
      break;
    }
  }

  const roll = random();
  return {
    message: picked.message,
    from: picked.from,
    to: picked.to,
    chance: picked.chance,
    roll,
    spreads: roll < picked.chance,
  };
}

/**
 * Record that `agent` now knows `message` (idempotent). `via` explains how:
 * seed (whisper target), poster (read the notice at the place), broadcast (town
 * announcement) or gossip (heard from another resident, which also adds an edge).
 */
export function recordMessageKnowledge(
  message: TownMessage,
  agent: { id: string; name: string },
  day: number,
  timeStr: string,
  via: MessageVia,
  from?: { id: string; name: string }
): boolean {
  if (doesKnowMessage(message, agent.id)) return false;
  const known: MessageKnownBy = {
    agentId: agent.id,
    agentName: agent.name,
    learnedDay: day,
    learnedTimeStr: timeStr,
    via,
  };
  if (from) {
    known.fromAgentId = from.id;
    known.fromAgentName = from.name;
  }
  message.knownBy.push(known);

  if (via === 'gossip' && from) {
    const edge: MessageSpreadEdge = {
      fromAgentId: from.id,
      fromAgentName: from.name,
      toAgentId: agent.id,
      toAgentName: agent.name,
      day,
      timeStr,
    };
    message.edges.push(edge);
  }
  return true;
}

/** Gossip-specific convenience wrapper: records knownBy + a spread edge. */
export function recordGossip(
  message: TownMessage,
  from: { id: string; name: string },
  to: { id: string; name: string },
  day: number,
  timeStr: string
): boolean {
  return recordMessageKnowledge(message, to, day, timeStr, 'gossip', from);
}

export interface CreateTownMessageParams {
  title?: string;
  content: string;
  kind?: TownMessageKind;
  mode: TownMessageSource;
  importance?: number;
  targetAgentId?: string;
  targetPlaceId?: string;
  day: number;
  minute: number;
  timeStr: string;
  agents: Array<{ id: string; name: string }>;
  places: Array<{ id: string; name: string }>;
  id?: string;
  createdBy?: 'player' | 'system';
}

/**
 * Validate + normalize an incoming player "投石" command into a TownMessage.
 * Returns null when the content is empty or the target for whisper/post is
 * missing/invalid, so the world can simply ignore malformed commands.
 */
export function createTownMessage(params: CreateTownMessageParams): TownMessage | null {
  const content = String(params.content ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  if (!content) return null;

  const mode = MESSAGE_MODES.includes(params.mode) ? params.mode : null;
  if (!mode) return null;

  const kind: TownMessageKind = params.kind && MESSAGE_KINDS.includes(params.kind) ? params.kind : 'rumor';
  const importanceRaw = Number(params.importance);
  const importance = Number.isFinite(importanceRaw) ? Math.round(clamp(importanceRaw, 1, 10)) : 7;

  const titleRaw = String(params.title ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const title = (titleRaw || content).slice(0, 24);

  let targetAgentId: string | undefined;
  let targetAgentName: string | undefined;
  let targetPlaceId: string | undefined;
  let targetPlaceName: string | undefined;

  if (mode === 'whisper') {
    const target = params.agents.find((a) => a.id === params.targetAgentId);
    if (!target) return null;
    targetAgentId = target.id;
    targetAgentName = target.name;
  } else if (mode === 'post') {
    const place = params.places.find((p) => p.id === params.targetPlaceId);
    if (!place) return null;
    targetPlaceId = place.id;
    targetPlaceName = place.name;
  }

  const id =
    params.id ||
    `msg-${params.day}-${params.minute}-${Math.random().toString(36).slice(2, 7)}`;

  return {
    id,
    title,
    content,
    kind,
    source: mode,
    importance,
    createdAtDay: params.day,
    createdAtMinute: params.minute,
    createdTimeStr: params.timeStr,
    createdBy: params.createdBy ?? 'player',
    targetAgentId,
    targetAgentName,
    targetPlaceId,
    targetPlaceName,
    knownBy: [],
    edges: [],
    actions: [],
    status: 'active',
  };
}
