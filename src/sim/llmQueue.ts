import {
  buildFallbackBlueprint,
  isCraftsmanHomeHint,
  normalizeBlueprint,
  VALID_FLOOR_STYLES,
  VALID_FURNITURE_MODULES,
} from './builder.js';
import { dialogueMentionsGossip, MESSAGE_KIND_LABEL } from './gossip.js';
import { genderLabelZh } from './agents.js';
import {
  formatMinuteOfDay,
  isPromiseGroundedInDialogue,
  parsePlanResponse,
  parsePromiseDirective,
  PromiseDraft,
  PromiseParseContext,
  truncateText,
} from './planning.js';
import {
  AgentGoal,
  AgentState,
  DailyPlanItem,
  DialogueTone,
  DynamicRoomBlueprint,
  LLMConfig,
  LLMStatus,
  MemoryEntry,
  Place,
  PromiseRecord,
  RelationshipEdge,
  TownMessage,
} from './types.js';

export interface DialogueActionDraft {
  messageId: string;
  agentName: string;
  description: string;
}

export interface DialogueGossipHint {
  message: TownMessage;
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
}

export interface DialogueInput {
  agentA: AgentState;
  agentB: AgentState;
  relAToB: RelationshipEdge;
  relBToA: RelationshipEdge;
  memoriesA: MemoryEntry[];
  memoriesB: MemoryEntry[];
  tone: DialogueTone;
  toneReasons: string[];
  placeName: string;
  timeStr: string;
  day: number;
  /** Active town messages each participant knows about (for natural mentions). */
  messagesA?: TownMessage[];
  messagesB?: TownMessage[];
  /** Set when a message just spread from one participant to the other in this encounter. */
  gossip?: DialogueGossipHint | null;
  /** Set when both participants already know a fresh player-injected topic to debate together. */
  sharedTopic?: TownMessage | null;
  /** Context used to validate an optional `约定:` line from the LLM. */
  promiseContext?: PromiseParseContext;
}

export interface PlanInput {
  agent: AgentState;
  day: number;
  timeStr: string;
  places: Array<Pick<Place, 'id' | 'name' | 'icon' | 'category'>>;
  todayPromises: PromiseRecord[];
  knownMessages: TownMessage[];
  recentMemories: MemoryEntry[];
  routine: DailyPlanItem[];
}

export interface PlanResult {
  source: 'llm' | 'fallback';
  summary: string;
  /** Validated proposals only; empty means the world should build the rule fallback. */
  items: DailyPlanItem[];
}

export interface VisitorReplyInput {
  agent: AgentState;
  visitorName: string;
  visitorText: string;
  affinity: number;
  recentMemories: MemoryEntry[];
  recentChatHistory: Array<{ sender: 'visitor' | 'agent'; text: string }>;
  placeName: string;
  timeStr: string;
  weatherLabel: string;
  giftItemName?: string;
}

export type VisitorAttitude = 'hostile' | 'tense' | 'apology' | 'warm' | 'neutral';
/** What the visitor's latest utterance is trying to do, independent of the current relationship. */
export type VisitorIntent = 'hostile' | 'apology' | 'dismissive' | 'warm' | 'neutral';

export interface VisitorAttitudeAssessment {
  attitude: VisitorAttitude;
  minDelta: number;
  maxDelta: number;
  defaultDelta: number;
  directive: string;
  reason: string;
}

const VISITOR_HOSTILE_RE =
  /老东西|老不死|死老头|死老太|臭老头|老顽固|滚蛋|滚开|快滚|给我滚|傻逼|傻比|沙雕|蠢货|白痴|废物|恶心|闭嘴|垃圾|有病|神经病|丑八怪|丑死了|真难吃|难吃死了|难喝死了|破店|黑店|骗子|去死|混蛋|王八蛋|讨厌你|烦死了|别烦我|狗屁|智障|笨蛋|穷鬼|算什么东西|你算老几|谁问你了|少废话|多管闲事|真蠢|真笨|弱智|他妈|妈的|操你|草泥马|去你的|死胖子|臭小子|shut up|idiot|stupid|fuck/i;

const VISITOR_DISMISSIVE_RE =
  /切[，。！! ]|^呵+|真无聊|也就那样|一般般|真差劲|不怎么样|别吹了|少装|装什么|敷衍|懒得理|关我屁事|关你屁事|没兴趣|浪费时间|难看死了|吵死了|真慢|太差了/i;

const VISITOR_APOLOGY_RE =
  /对不起|抱歉|不好意思|赔不是|我错了|知道错|认错|是我不好|是我不对|刚才太冲|刚才失礼|太冲了|冲动了|说得(?:太)?过(?:分|了)?|别生气|别气了|消消气|原谅|向你道歉|给你道歉|说错了|不该这样|别往心里去/i;

const VISITOR_WARM_RE =
  /谢谢|多谢|辛苦|真棒|真好喝|真好吃|好香|厉害|喜欢|佩服|开心|很棒|真不错|帮大忙|太贴心|早安|晚安|你好/i;

const HOSTILE_DEFLECTION_RE =
  /心旷神怡|欢迎光临|暖胃又暖心|尝尝这|天气真好|雪景真|风景真|祝你愉快|有空常来/i;

const HOSTILE_PUSHBACK_RE =
  /礼貌|失礼|怎么说话|尊重|生气|不欢迎|过分|放肆|教养|别来|凭什么|礼数|不爱听|懒得|离我远点|找茬|少来|什么态度|闭嘴|请便|慢走|哼|岂有此理|太冲|过火|胡说|无礼|不客气|脸色|不高兴|惹|烦|够了|客气|嘴里|放尊重点|没规矩|别在我|谁乐意|自重/i;

/** Normalize away punctuation/whitespace before comparing a new reply with recent resident replies. */
function normalizeVisitorReplyForRepeat(text: string): string {
  return String(text ?? '').replace(/[\s，。！？、；：""''“”‘’「」『』（）()…—\-,.!?~～]/g, '');
}

function longestCommonSubstring(a: string, b: string): string {
  if (!a || !b) return '';
  let best = 0;
  let endInA = 0;
  let previous = new Uint16Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    const current = new Uint16Array(b.length + 1);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        current[j] = previous[j - 1] + 1;
        if (current[j] > best) {
          best = current[j];
          endInA = i;
        }
      }
    }
    previous = current;
  }
  return best > 0 ? a.slice(endInA - best, endInA) : '';
}

/**
 * Detects a 4B model falling into a self-reinforcing verbal tic ("倒让我想起那年在洛阳的书生…").
 * Returns the offending shared phrase, or null if the reply is fresh enough.
 */
function findVisitorReplyRepetition(reply: string, recentAgentReplies: string[]): string | null {
  const normalizedReply = normalizeVisitorReplyForRepeat(reply);
  if (!normalizedReply) return null;
  for (const previousReply of recentAgentReplies) {
    const normalizedPrevious = normalizeVisitorReplyForRepeat(previousReply);
    if (!normalizedPrevious) continue;
    const common = longestCommonSubstring(normalizedReply, normalizedPrevious);
    const shorter = Math.min(normalizedReply.length, normalizedPrevious.length);
    if (common.length >= 10 || (common.length >= 6 && common.length / Math.max(1, shorter) >= 0.45)) {
      return common;
    }
  }
  return null;
}

/** Deterministic fallback used when the local model is offline or its classification fails. */
export function detectVisitorIntentByRules(
  visitorText: string,
  affinity: number,
  giftItemName?: string
): VisitorIntent {
  const text = String(visitorText ?? '').trim();
  if (VISITOR_HOSTILE_RE.test(text)) return 'hostile';
  if (VISITOR_APOLOGY_RE.test(text) && (affinity < 52 || Boolean(giftItemName))) return 'apology';
  if (VISITOR_DISMISSIVE_RE.test(text)) return 'dismissive';
  if (giftItemName || VISITOR_WARM_RE.test(text)) return 'warm';
  return 'neutral';
}

/**
 * Turns an intent (+ current relationship state) into the resident's emotional stance,
 * allowed affinity delta and behavioral directive. The intent normally comes from the
 * LLM classifier; `assessVisitorMessageAttitude` without an override uses the regex
 * fallback directly. Relationship state is kept rule-based so game numbers stay bounded:
 * a sincere apology is always accepted, a guarded resident stays cool but civil,
 * and an explicit slur is always treated as hostile.
 */
export function assessVisitorMessageAttitude(
  visitorText: string,
  affinity: number,
  giftItemName?: string,
  intentOverride?: VisitorIntent
): VisitorAttitudeAssessment {
  const intent = intentOverride ?? detectVisitorIntentByRules(visitorText, affinity, giftItemName);
  switch (intent) {
    case 'hostile':
      return {
        attitude: 'hostile',
        minDelta: -12,
        maxDelta: -5,
        defaultDelta: -8,
        directive:
          '【严重冒犯·严禁客套】对方刚才的话极其无礼/冒犯了你！你是有血有肉、有自尊的真实居民，绝不是忍气吞声的客服AI！你必须正面针对对方的无礼言辞表现出真实的不满、愤怒、冷脸训斥或犀利回怼（结合你自己的性格与缺点），绝对禁止装作没听见、禁止转移话题去夸天气或推荐食物、禁止赔笑迎合！',
        reason: '访客出言不逊、冒犯了你',
      };
    case 'apology': {
      const stillHurt = affinity < 52 || Boolean(giftItemName);
      return {
        attitude: 'apology',
        minDelta: giftItemName ? 8 : stillHurt ? 6 : 2,
        maxDelta: giftItemName ? 12 : stillHurt ? 10 : 5,
        defaultDelta: giftItemName ? 10 : stillHurt ? 8 : 3,
        directive: `对方正在向你道歉/服软${giftItemName ? `，还送了赔礼「${giftItemName}」` : ''}，你现在对 TA 的好感是 ${affinity}/100。既然对方已经主动认错，你要顺着台阶下：可以保留一句嘴硬或长辈式提醒，但必须明确表示接受道歉、这次算了或愿意翻篇；禁止继续长篇训斥、禁止要求对方反复道歉，也不要再搬出同一段往事典故来数落 TA。`,
        reason: '访客正在道歉缓和关系',
      };
    }
    case 'dismissive':
      return {
        attitude: 'tense',
        minDelta: -5,
        maxDelta: -1,
        defaultDelta: -3,
        directive:
          '对方在阴阳怪气、反讽或敷衍挑刺，不要按字面当真心话/好话。结合你的性格与缺点冷脸点破、反问或简短回怼，必须接住对方的潜台词，严禁客套或硬扯天气。',
        reason: '访客语气挑刺或敷衍',
      };
    case 'warm': {
      const guarded = !giftItemName && affinity < 45;
      return {
        attitude: 'warm',
        minDelta: giftItemName ? 4 : guarded ? 0 : 1,
        maxDelta: giftItemName ? 9 : guarded ? 2 : 4,
        defaultDelta: giftItemName ? 6 : guarded ? 1 : 2,
        directive: guarded
          ? `对方现在说的是问候/示好，不是挑衅，别曲解，也不要指控对方不礼貌或编造对方没说过的话。你心里还有疙瘩（好感 ${affinity}/100），可以淡淡地应一声、简短试探或嘴硬一句，但必须接住这句问候；禁止无故发火、长篇训斥、翻旧账或提往事典故。`
          : `对方态度友善${giftItemName ? `且送了你礼物「${giftItemName}」` : ''}。请紧扣对方刚才说的话自然接梗互动，保持你的性格口癖与活人感，不要讲空洞客服套话。`,
        reason: giftItemName
          ? '收到访客礼物，气氛融洽'
          : guarded
          ? '访客主动示好，但仍心存戒备'
          : '访客态度友善',
      };
    }
    default:
      if (affinity <= 35 && !giftItemName) {
        return {
          attitude: 'tense',
          minDelta: -2,
          maxDelta: 1,
          defaultDelta: 0,
          directive: `你之前被这位访客冒犯过，目前对 TA 很戒备（好感仅 ${affinity}/100）。这次语气要冷淡、简短、保持距离，直接回应 TA 现在这句话；最多用一句带过之前的不愉快，严禁反复讲同一段往事/典故或长篇说教，也不要无故发火。`,
          reason: '此前关系僵硬，仍心存芥蒂',
        };
      }
      return {
        attitude: 'neutral',
        minDelta: -2,
        maxDelta: 3,
        defaultDelta: 1,
        directive:
          '像有主见的真实街坊一样直接针对对方刚才这句话的核心意思回应（可以好奇、反问、认真回答、调侃或吐槽），严禁答非所问去硬夸天气或食物，也不要端着客服腔。',
        reason: '普通日常交流',
      };
  }
}

export interface VisitorReplyResult {
  source: 'llm' | 'fallback';
  reply: string;
  affinityDelta: number;
  attitude: VisitorAttitude;
  memorySummary: string;
}

export interface GroupDialogueInput {
  participants: AgentState[];
  placeName: string;
  timeStr: string;
  weatherLabel: string;
  topicHint?: string;
}

export interface GroupDialogueResult {
  source: 'llm' | 'fallback';
  turns: Array<{ speakerId: string; speakerName: string; text: string }>;
  summary: string;
  affinityDelta: number;
}

export interface BlueprintProposalInput {
  craftsman: AgentState;
  agents: AgentState[];
  existingPlaces: Place[];
  activeMessages: TownMessage[];
  visitorHints: string[];
  playerHint?: string;
  seasonWeatherHint?: string;
}

export interface BlueprintProposalResult {
  source: 'llm' | 'fallback';
  blueprint: DynamicRoomBlueprint;
}

export const TONE_RANGE: Record<DialogueTone, { min: number; max: number }> = {
  warm: { min: 1, max: 3 },
  neutral: { min: -1, max: 1 },
  tense: { min: -3, max: 0 },
  clash: { min: -5, max: -2 },
};

export const TONE_DIRECTIVE: Record<DialogueTone, string> = {
  warm: '气氛轻松融洽，可以有玩笑和互相关心',
  neutral: '气氛平淡客套，话不多，各忙各的，没有明显热络，不要互相夸奖',
  tense:
    '气氛有些别扭：至少一方态度冷淡、敲衍、带刺或不耐烦，另一方会感到不舒服；把话说完，保持完整句子，不要只甩短句；不要强行和解，结尾可以尴尬或不欢而散',
  clash:
    '发生明显争执或互相顶撞，语气可以尖锐，直接指出对方让自己不满的具体行为、原因和感受，把话说完，不要只甩一句短骂；不要强行和好，结尾可以拂袖而去',
};

/** Bounds for one encounter dialogue. The model is asked for 6 lines (3 each) by default. */
export const DIALOGUE_TURNS_MIN = 4;
export const DIALOGUE_TURNS_MAX = 8;
export const DIALOGUE_TURNS_DEFAULT = 6;
export const DIALOGUE_TURN_SOFT_MIN_CHARS = 30;
export const DIALOGUE_TURN_SOFT_MAX_CHARS = 65;
export const DIALOGUE_TURN_HARD_MAX_CHARS = 75;
export const DIALOGUE_MIN_TOKEN_BUDGET = 1100;
/** Quality floor used by the one automatic rewording retry (not a hard truncation). */
export const DIALOGUE_TURN_MIN_VALID_CHARS = 20;
export const DIALOGUE_AVG_MIN_CHARS = 30;

export interface DialogueLengthStats {
  count: number;
  totalChars: number;
  averageChars: number;
  minChars: number;
  maxChars: number;
}

/**
 * Count Chinese characters (code points) per turn, excluding the speaker name.
 * Used to detect the 4B model falling back to terse 20-ish-character conflict
 * lines even when the prompt asks for natural, complete sentences.
 */
export function measureDialogueLength(
  turns: Array<{ text: string }>
): DialogueLengthStats {
  const lengths = turns.map((t) => Array.from(t.text ?? '').length);
  if (lengths.length === 0) {
    return { count: 0, totalChars: 0, averageChars: 0, minChars: 0, maxChars: 0 };
  }
  const totalChars = lengths.reduce((sum, n) => sum + n, 0);
  return {
    count: lengths.length,
    totalChars,
    averageChars: totalChars / lengths.length,
    minChars: Math.min(...lengths),
    maxChars: Math.max(...lengths),
  };
}

/** A retry is requested when any line is clipped short or the mean is below 30 chars. */
export function isDialogueLengthAcceptable(turns: Array<{ text: string }>): boolean {
  if (turns.length < DIALOGUE_TURNS_MIN) return false;
  const stats = measureDialogueLength(turns);
  return stats.minChars >= DIALOGUE_TURN_MIN_VALID_CHARS && stats.averageChars >= DIALOGUE_AVG_MIN_CHARS;
}

function normalizeForRepetition(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function longestCommonSubstringLen(a: string, b: string): number {
  if (!a || !b) return 0;
  let maxLen = 0;
  const prev = new Int32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const temp = prev[j];
      if (a.charCodeAt(i - 1) === b.charCodeAt(j - 1)) {
        prev[j] = diag + 1;
        if (prev[j] > maxLen) maxLen = prev[j];
      } else {
        prev[j] = 0;
      }
      diag = temp;
    }
  }
  return maxLen;
}

function bigramContainment(a: string, b: string): number {
  if (a.length < 10 || b.length < 10) return 0;
  const setA = new Set<string>();
  const setB = new Set<string>();
  for (let i = 0; i < a.length - 1; i++) setA.add(a.slice(i, i + 2));
  for (let i = 0; i < b.length - 1; i++) setB.add(b.slice(i, i + 2));
  const denom = Math.min(setA.size, setB.size);
  if (denom === 0) return 0;
  let overlap = 0;
  for (const bg of setA) {
    if (setB.has(bg)) overlap += 1;
  }
  return overlap / denom;
}

/**
 * Detects 4B-model echo/repetition loops where a later turn copies a whole
 * clause (>= 11 consecutive chars) or heavily overlaps (>= 45% bigrams) with an
 * earlier turn.
 */
export function hasDialogueRepetition(turns: Array<{ text: string }>): boolean {
  const norms = turns.map((t) => normalizeForRepetition(t.text));
  for (let i = 1; i < norms.length; i++) {
    const cur = norms[i];
    if (cur.length < 10) continue;
    for (let j = 0; j < i; j++) {
      const prev = norms[j];
      if (prev.length < 10) continue;
      if (longestCommonSubstringLen(cur, prev) >= 11) return true;
      if (bigramContainment(cur, prev) >= 0.45) return true;
    }
  }
  return false;
}

export interface DialogueResult {
  source: 'llm' | 'fallback';
  turns: Array<{ speakerId: string; speakerName: string; text: string }>;
  summaryForA: string;
  summaryForB: string;
  affinityDelta: number;
  impressionAToB: string;
  impressionBToA: string;
  /** Optional appointment agreed in this conversation, already validated. */
  promise: PromiseDraft | null;
  /** Optional `行动:` records for known town messages. */
  actions: DialogueActionDraft[];
}

export interface ReflectionInput {
  agent: AgentState;
  day: number;
  timeStr: string;
  recentMemories: MemoryEntry[];
  relationships: RelationshipEdge[];
}

export interface ReflectionResult {
  source: 'llm' | 'fallback';
  insights: string[];
}

const CANDIDATE_ENDPOINTS = [
  'http://127.0.0.1:1234/v1', // LM Studio default
  'http://127.0.0.1:11434/v1', // Ollama default
];

export class SerialLLMQueue {
  private config: LLMConfig = {
    baseUrl: process.env.LLM_BASE_URL || 'http://127.0.0.1:1234/v1',
    model: process.env.LLM_MODEL || 'qwen/qwen3-4b',
    embeddingModel:
      process.env.LLM_EMBEDDING_MODEL || 'text-embedding-nomic-embed-text-v1.5',
    maxTokens: 1100,
    temperature: 0.75,
    disableThinking: true,
  };

  private connected = false;
  private embeddingReady = false;
  private detectedEmbeddingModel: string | null = null;
  private availableModels: string[] = [];
  private lastLatencyMs: number | null = null;
  private lastError: string | null = null;
  private busy = false;
  private queue: Array<() => Promise<void>> = [];
  private readonly maxQueueSize = 8;

  public getConfig(): LLMConfig {
    return { ...this.config };
  }

  public getStatus(): LLMStatus {
    return {
      connected: this.connected,
      mode: this.connected ? 'local-llm' : 'mock-fallback',
      activeUrl: this.config.baseUrl,
      activeModel: this.config.model,
      embeddingModel: this.embeddingReady ? this.detectedEmbeddingModel : null,
      embeddingReady: this.embeddingReady,
      queueLength: this.queue.length,
      busy: this.busy,
      lastLatencyMs: this.lastLatencyMs,
      lastError: this.lastError,
      availableModels: [...this.availableModels],
    };
  }

  public canEnqueueEncounter(): boolean {
    return this.queue.length < 3;
  }

  public isIdle(): boolean {
    return !this.busy && this.queue.length === 0;
  }

  public async updateConfig(partial: Partial<LLMConfig>): Promise<LLMStatus> {
    this.config = {
      ...this.config,
      ...partial,
      baseUrl: (partial.baseUrl ?? this.config.baseUrl).replace(/\/+$/, ''),
    };
    await this.probe(false);
    return this.getStatus();
  }

  public async probe(autoScanPorts = true): Promise<LLMStatus> {
    const urlsToTry = autoScanPorts
      ? Array.from(new Set([this.config.baseUrl, ...CANDIDATE_ENDPOINTS]))
      : [this.config.baseUrl];

    for (const url of urlsToTry) {
      try {
        const res = await fetch(`${url}/models`, {
          method: 'GET',
          signal: AbortSignal.timeout(1800),
        });
        if (!res.ok) continue;

        const data = (await res.json()) as { data?: Array<{ id: string }> };
        const allIds = (data.data ?? []).map((m) => m.id);
        const chatModels = allIds.filter((id) => !/embed|bge-|nomic-embed/i.test(id));
        const embedModels = allIds.filter((id) => /embed|bge-|nomic-embed/i.test(id));

        this.config.baseUrl = url;
        this.availableModels = chatModels;

        if (embedModels.length > 0) {
          this.detectedEmbeddingModel = embedModels.includes(this.config.embeddingModel)
            ? this.config.embeddingModel
            : embedModels[0];
          this.config.embeddingModel = this.detectedEmbeddingModel;
          this.embeddingReady = true;
        } else {
          this.embeddingReady = false;
          this.detectedEmbeddingModel = null;
        }

        if (chatModels.length > 0) {
          if (!chatModels.includes(this.config.model)) {
            this.config.model = chatModels[0];
          }
          this.connected = true;
          this.lastError = null;
          return this.getStatus();
        } else {
          this.connected = false;
          this.lastError = `已连接 ${url}，但尚未加载或拉取对话模型`;
          return this.getStatus();
        }
      } catch {
        // Try next candidate
      }
    }

    this.connected = false;
    this.embeddingReady = false;
    this.detectedEmbeddingModel = null;
    this.availableModels = [];
    this.lastError = '未检测到本地 LM Studio (1234) 或 Ollama (11434)，当前使用规则降级模式';
    return this.getStatus();
  }

  /**
   * Computes a 768-d semantic embedding vector using local nomic-embed-text-v1.5 (takes ~15-30ms).
   */
  public async embedText(
    text: string,
    kind: 'document' | 'query' = 'document'
  ): Promise<number[] | null> {
    if (!this.embeddingReady || !this.detectedEmbeddingModel) return null;
    try {
      const isNomic = /nomic/i.test(this.detectedEmbeddingModel);
      const prefixed = isNomic
        ? `${kind === 'query' ? 'search_query' : 'search_document'}: ${text}`
        : text;

      const res = await fetch(`${this.config.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.detectedEmbeddingModel,
          input: prefixed,
        }),
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        data?: Array<{ embedding?: number[] }>;
      };
      const vec = json.data?.[0]?.embedding;
      return Array.isArray(vec) && vec.length > 0 ? vec : null;
    } catch {
      return null;
    }
  }

  public enqueueDialogue(input: DialogueInput): Promise<DialogueResult> {
    return new Promise<DialogueResult>((resolve) => {
      this.queue.push(async () => {
        const result = await this.runDialogueTask(input);
        resolve(result);
      });
      void this.drain();
    });
  }

  public enqueueReflection(input: ReflectionInput): Promise<ReflectionResult> {
    return new Promise<ReflectionResult>((resolve) => {
      this.queue.push(async () => {
        const result = await this.runReflectionTask(input);
        resolve(result);
      });
      void this.drain();
    });
  }

  /**
   * Queue exactly one daily-plan LLM call per resident. Never rejects: when the
   * local model is disconnected or the response is unusable, it resolves with
   * `source: 'fallback'` / empty items so the world can build the rule plan.
   */
  public enqueuePlan(input: PlanInput): Promise<PlanResult> {
    return new Promise<PlanResult>((resolve) => {
      this.queue.push(async () => {
        try {
          const result = await this.runPlanTask(input);
          resolve(result);
        } catch {
          resolve({ source: 'fallback', summary: '', items: [] });
        }
      });
      void this.drain();
    });
  }

  public enqueueVisitorReply(input: VisitorReplyInput): Promise<VisitorReplyResult> {
    return new Promise<VisitorReplyResult>((resolve) => {
      this.queue.push(async () => {
        try {
          const result = await this.runVisitorReplyTask(input);
          resolve(result);
        } catch {
          resolve(this.buildFallbackVisitorReply(input));
        }
      });
      void this.drain();
    });
  }

  /** Single-request 3-4 person roundtable gathering (keeps concurrency=1 for 8GB VRAM). */
  public enqueueGroupDialogue(input: GroupDialogueInput): Promise<GroupDialogueResult> {
    return new Promise<GroupDialogueResult>((resolve) => {
      this.queue.push(async () => {
        try {
          const result = await this.runGroupDialogueTask(input);
          resolve(result);
        } catch {
          resolve(this.buildFallbackGroupDialogue(input));
        }
      });
      void this.drain();
    });
  }

  /**
   * Free-form room blueprint proposal generated by the Craftsman (陆匠) from
   * town residents' goals, recent memories, active rumors, and visitor chats.
   */
  public enqueueBlueprintProposal(input: BlueprintProposalInput): Promise<BlueprintProposalResult> {
    return new Promise<BlueprintProposalResult>((resolve) => {
      this.queue.push(async () => {
        const existingNames = new Set(input.existingPlaces.map((p) => p.name));
        const fallback = buildFallbackBlueprint(
          input.agents,
          input.activeMessages,
          existingNames,
          input.playerHint
        );
        try {
          const result = await this.runBlueprintProposalTask(input, existingNames, fallback);
          resolve(result);
        } catch {
          resolve({ source: 'fallback', blueprint: fallback });
        }
      });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      try {
        await next();
      } catch {
        // Task handles its own fallback safely
      }
    }
    this.busy = false;
  }

  /**
   * One daily-plan call. Sends goal, recent memories/reflections, today's
   * promises, known town messages, base routine and the place list. Only
   * validated proposals are returned; on any failure we resolve with a
   * fallback marker so the world can apply the deterministic rule plan.
   */
  private async runPlanTask(input: PlanInput): Promise<PlanResult> {
    if (!this.connected) {
      return { source: 'fallback', summary: '', items: [] };
    }
    const startedAt = Date.now();
    try {
      const { agent, day, timeStr, places, todayPromises, knownMessages, recentMemories, routine } = input;
      const goal = agent.goal;
      const placeNameOf = (placeId: string) => places.find((p) => p.id === placeId)?.name ?? placeId;
      const placeLines = places
        .map((p) => `${p.id}=${p.name}${p.icon ? ` ${p.icon}` : ''}`)
        .join('；');
      const routineLines =
        routine
          .map(
            (it) =>
              `${formatMinuteOfDay(it.startMinute)}-${formatMinuteOfDay(it.endMinute)} 在${placeNameOf(
                it.placeId
              )}${it.activity}`
          )
          .join('\n') || '- 按日常起居';
      const memoryLines =
        recentMemories
          .slice(0, 10)
          .map((m) => {
            const tag =
              m.type === 'reflection'
                ? '反思'
                : m.type === 'conversation'
                  ? '对话'
                  : m.type === 'intervention'
                    ? '见闻'
                    : '日程';
            return `- [${tag}] ${truncateText(m.content, 64)}`;
          })
          .join('\n') || '- 暂无';
      const promiseLines =
        todayPromises
          .map((p) => {
            const other = p.makerId === agent.id ? p.partnerName : p.makerName;
            return `- [${p.id}] ${formatMinuteOfDay(p.startMinute)}-${formatMinuteOfDay(
              p.endMinute
            )} 在${p.placeName}（placeId=${p.placeId}）${p.activity}（与${other}）`;
          })
          .join('\n') || '- 今天没有约定';
      const messageLines =
        knownMessages
          .map(
            (m) =>
              `- [${m.id}] ${MESSAGE_KIND_LABEL[m.kind]}「${m.title}」：${truncateText(m.content, 70)}`
          )
          .join('\n') || '- 暂时没有听说什么消息';

      const systemPrompt = `你是微缩小镇居民的每日日程规划器。根据居民的人设、个人目标、最近记忆、今天的约定、已知消息和基础作息，为 TA 安排今天 06:00-23:00 的关键行程。
只输出一个 JSON 对象，不要 markdown 代码块，不要任何解释。
JSON 结构：{"summary":"一句话今日主题（30字以内）","items":[{"start":"HH:MM","end":"HH:MM","placeId":"cafe","activity":"不超过22字","emoji":"☕","source":"goal","reason":"为什么这样安排，不超过32字"}]}
硬性要求：
1) 输出 6-10 条，按时间先后排序，覆盖 06:00-23:00 的关键安排；不要安排 23:00-06:00（睡觉时段由基础作息自动补齐）。
2) start/end 使用 HH:MM 24小时制，每条 20-150 分钟；placeId 只能从【可用地点】里选；activity 与 reason 使用中文。
3) source 只能是 goal / promise / message / routine / need 之一。至少 2 条 source="goal" 来推进个人目标；如与已知消息相关，可安排 1 条 source="message" 并带上 messageId。
4) 今天的约定必须逐条出现在 items 里，source 必须为 "promise"，带上对应的 promiseId，时间与地点必须和约定一致。
5) 只能使用下面给出的 promiseId / messageId，禁止编造；不要输出 JSON 以外的内容。`;

      const userPrompt = `【居民】${agent.name}（${agent.role}，性别：${genderLabelZh(agent.gender)}）| 性格：${agent.traits.join('、')} | 口癖：${agent.speechStyle}
【今天】第${day}天，现在 ${timeStr}
【个人目标】${goal?.title ?? '把今天过好'} —— ${goal?.detail ?? '照顾好自己，也和邻居们多交流。'}
【可用地点】${placeLines}
【基础作息（未覆盖的时段会自动沿用）】
${routineLines}
【最近记忆与反思】
${memoryLines}
【今天的约定（必须安排）】
${promiseLines}
【已经知道的小镇消息（可参考，不要编造消息ID）】
${messageLines}
请输出今天 06:00-23:00 的 JSON 日程。${this.config.disableThinking ? '/no_think' : ''}`;

      const res = await fetch(`${this.config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.config.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.55,
          max_tokens: 760,
          stream: false,
        }),
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      let raw = json.choices?.[0]?.message?.content ?? '';
      raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

      const parsed = parsePlanResponse(raw, {
        day,
        places,
        promiseIds: todayPromises.map((p) => p.id),
        promises: todayPromises.map((p) => ({
          id: p.id,
          day: p.day,
          startMinute: p.startMinute,
          endMinute: p.endMinute,
          placeId: p.placeId,
        })),
        messageIds: knownMessages.map((m) => m.id),
      });
      this.lastLatencyMs = Date.now() - startedAt;
      if (parsed.items.length === 0) {
        this.lastError = '每日计划响应无法解析，已使用规则兜底';
        return { source: 'fallback', summary: '', items: [] };
      }
      this.lastError = null;
      return { source: 'llm', summary: parsed.summary, items: parsed.items };
    } catch (err) {
      this.lastError = `每日计划生成失败 (${err instanceof Error ? err.message : '未知错误'})，已使用规则兜底`;
      return { source: 'fallback', summary: '', items: [] };
    }
  }

  private formatRetrievedMemories(memories: MemoryEntry[]): string {
    if (memories.length === 0) return '无';
    return memories
      .map((m) => {
        const tag = m.type === 'reflection' ? '[深度反思]' : `[第${m.day}天 ${m.timeStr}]`;
        return `${tag} ${m.content}`;
      })
      .join('；');
  }

  private async runDialogueTask(input: DialogueInput): Promise<DialogueResult> {
    if (!this.connected) {
      return this.generateFallbackDialogue(input);
    }

    const startedAt = Date.now();
    try {
      const {
        agentA,
        agentB,
        relAToB,
        relBToA,
        memoriesA,
        memoriesB,
        tone,
        toneReasons,
        placeName,
        timeStr,
        day,
      } = input;

      const memA = this.formatRetrievedMemories(memoriesA);
      const memB = this.formatRetrievedMemories(memoriesB);
      const messagesA = input.messagesA ?? [];
      const messagesB = input.messagesB ?? [];
      const gossip = input.gossip ?? null;
      const sharedTopic = !gossip ? (input.sharedTopic ?? null) : null;
      const promisePlaceIds = input.promiseContext?.places.map((p) => p.id) ?? [];
      const formatKnown = (list: TownMessage[]) =>
        list.length > 0
          ? list
              .map(
                (m) =>
                  `- [${m.id}]「${m.title}」${truncateText(m.content, 56)}（${
                    MESSAGE_KIND_LABEL[m.kind]
                  }，重要度${m.importance}）`
              )
              .join('\n')
          : '- 无';
      const gossipHardRule = gossip
        ? `【最高优先级·传闻一致】本次偶遇刚传开消息「${gossip.message.title}」（消息ID: ${gossip.message.id}）：${gossip.fromName} 把它告诉了 ${gossip.toName}。该消息的提及要求高于对话基调：对话台词中必须至少有一句由${gossip.fromName}亲口提到这条消息（可以用自己的话，不必念标题或消息ID），且${gossip.toName}必须明确回应；即使是 clash/tense，也要一边争执一边把消息说出来，绝不能整段忽略。`
        : sharedTopic
        ? `【最高优先级·全镇热议话题】${agentA.name}与${agentB.name}都已经知道了这件事——「${sharedTopic.title}」：${sharedTopic.content}（消息ID: ${sharedTopic.id}）。这件事在小镇引起了热议，两人本次对话必须直接围绕这个话题展开真实、有各自职业与性格立场的讨论（可以困惑、怀疑、反驳、求证或共鸣），绝不能避开去聊无关日常寒暄！`
        : '';
      const gossipSection = gossip
        ? `\n【本次偶遇刚刚传开的消息】${gossip.fromName} 把「${gossip.message.title}」告诉了 ${
            gossip.toName
          }：${gossip.message.content}（消息ID: ${gossip.message.id}）\n要求：${gossip.fromName} 必须在对话台词中亲口提到这条消息（用自己的话讲，不必念标题、不要念消息ID），${gossip.toName} 必须回应；该要求优先于基调，clash/tense 也要边争执边把消息说出来。`
        : sharedTopic
        ? `\n【全镇正在热议的共同话题】两人都已听说「${sharedTopic.title}」：${sharedTopic.content}（消息ID: ${sharedTopic.id}）\n要求：请两位居民结合各自职业、性格和过往经历，围绕这个核心问题展开真正有思想碰撞的讨论（不要只敷衍一句就转去聊咖啡面包）。`
        : '';
      const knownSection =
        messagesA.length > 0 || messagesB.length > 0
          ? `\n【${agentA.name}知道的传闻】\n${formatKnown(
              messagesA
            )}\n【${agentB.name}知道的传闻】\n${formatKnown(
              messagesB
            )}\n${
              gossip || sharedTopic
                ? '（以上其他传闻仅作背景，不要喧宾夺主；本次核心话题必须明确讨论，见下方【必须提及】。）'
                : '（仅作背景参考：若与当前对话自然相关可顺带一句，否则不必强塞；不得编造未列出的消息或消息ID。）'
            }`
          : '';
      const mustMention = gossip
        ? `\n【必须提及·最后提醒】对话台词里至少一句必须由${gossip.fromName}亲口提到「${gossip.message.title}」这件事（可用自己的话，不必念标题），并且${gossip.toName}要回应；即使当前基调是 ${tone} 也必须做到。听者应给出一个具体打算，并追加一行「行动: ${gossip.message.id}|居民名|行动内容」。`
        : sharedTopic
        ? `\n【必须提及·最后提醒】两位居民必须围绕「${sharedTopic.title}」（${truncateText(sharedTopic.content, 60)}）展开实质讨论，至少 2 句台词直接切入该问题本身，表达各自的真实反应与看法。`
        : '';

      const systemPrompt = `你是微缩虚拟小镇的叙事与社交演化引擎。请根据两位居民的人设、说话口癖、当前好感度关系以及向量检索出的相关记忆，生成一段自然生动、贴合关系的偶遇对话，并评估此次对话带来的好感度变化与彼此印象更新。
${gossipHardRule ? `${gossipHardRule}\n` : ''}【本次对话基调】${TONE_DIRECTIVE[tone]}
基调成因：${toneReasons.join('；') || '双方状态平稳'}
硬性要求：不得互相空洞夸奖；必须体现各自口癖与缺点；气氛必须与基调一致；不要编造传闻；角色性别以【居民】信息为准，台词和称谓要符合各自性别；严禁复读、照抄或拼接对方或自己前面说过的句子或半句，每句必须推进新内容并保持说话人自己的人称视角。${gossip ? '若上方有【最高优先级·传闻一致】，必须履行：由传播者亲口在台词中提到该消息、听者回应；这一条优先于对话基调。' : ''}
【台词长度与节奏】默认写 6 句（${agentA.name}、${agentB.name} 各 3 句）；话题丰富时可写到 8 句（各 4 句）；轻松寒暄或激烈冲突可只写 4 句（各 2 句）。台词必须严格交替，${agentA.name} 先说。每句必须 ${DIALOGUE_TURN_SOFT_MIN_CHARS}–${DIALOGUE_TURN_SOFT_MAX_CHARS} 字、最多 ${DIALOGUE_TURN_HARD_MAX_CHARS} 字（含标点）；任何一句少于 ${DIALOGUE_TURN_SOFT_MIN_CHARS} 字都不合格。要像真人自然说出口，允许 1–2 个短句，但不要为了省字写成电报或半截话，也不要写成一段独白；不要带括号动作描写。写完后逐句自检字数，过短的句子要扩写完整；即使 clash/tense 的台词也要把不满说完整，不能只甩一句短骂。
【台词区】先输出 4–8 行台词（默认 6 行，不要编号、不要 markdown），严格按 ${agentA.name}、${agentB.name}、${agentA.name}、${agentB.name}…交替：
${agentA.name}: 第一句台词
${agentB.name}: 第二句台词
${agentA.name}: 第三句台词
${agentB.name}: 第四句台词
${agentA.name}: 第五句台词
${agentB.name}: 第六句台词
（只写 4 句时到第四句结束；写 8 句时继续按同样格式追加第 7、8 句）
【台词区之后】再逐行输出以下信息：
摘要: 一句话概括两人聊了什么（45字以内）
好感变化: ${TONE_RANGE[tone].min}到${TONE_RANGE[tone].max}之间的整数（按本次对话实际气氛打分，负数表示关系变差）
${agentA.name}印象: ${agentA.name}对${agentB.name}的最新看法（30字以内）
${agentB.name}印象: ${agentB.name}对${agentA.name}的最新看法（30字以内）
【可选补充行】只有确实发生时才追加在以上内容之后，没有就不输出；不要输出其他解释：
约定: 发起人|对方|今天/明天|HH:MM|地点ID|活动
  - 只有前面的对话台词本身已经说定才可输出1行：台词里要出现“约/一起/帮/见面/明天/等你/说好/答应/来…”等约定语义，或明确谈到要做的事；活动必须与台词里说的事一致。台词没提就绝不输出约定，禁止凭空追加。
  - 发起人和对方必须是${agentA.name}或${agentB.name}；地点ID只能从 [${promisePlaceIds.join(
    '、'
  )}] 中选；时间限06:00-22:30，若约“今天”时间至少比现在（${timeStr}）晚30分钟，拿不准就约“明天”；活动不超过28字。今天=第${day}天，明天=第${day + 1}天。
行动: 消息ID|居民名|行动内容
  - 当对话里有人对下方给出的已知消息表现出具体打算/行动（如“打算去市集摆摊”“回头去看看”“要告诉邻居”“留意后续”等）时，应输出1条行动行（最多2行），不要省略；消息ID只能使用对话上下文里给出的ID；居民名是${agentA.name}或${agentB.name}；行动内容不超过32字。正文里不要念出消息ID。${
    gossip
      ? `\n  - 本次偶遇刚传开的消息被提及时，听者应给出一个具体打算，并尽量输出对应的行动行（消息ID用 ${gossip.message.id}）。`
      : ''
  }`;

      const thinkSuffix = this.config.disableThinking ? '\n/no_think' : '';
      const baseUserPrompt = `时间：第${day}天 ${timeStr}，地点：${placeName}
【两人关系】${relAToB.relationLabel}（当前好感度 ${relAToB.affinity}/100，已互动 ${relAToB.interactionCount} 次）
- ${agentA.name}此前对${agentB.name}印象：${relAToB.impression}
- ${agentB.name}此前对${agentA.name}印象：${relBToA.impression}

【${agentA.name}】${agentA.role}（性别：${genderLabelZh(agentA.gender)}；${agentA.bio}）| 性格：${agentA.traits.join('、')} | 口癖：${agentA.speechStyle}
当前动作：${agentA.currentActivity} | 状态：精力${Math.round(agentA.mood.energy)} 压力${Math.round(agentA.mood.stress)} 饱腹${Math.round(agentA.mood.satiety)} 心情${Math.round(agentA.mood.happiness)} | 缺点：${agentA.flaw} | 检索到的相关记忆：${memA}

【${agentB.name}】${agentB.role}（性别：${genderLabelZh(agentB.gender)}；${agentB.bio}）| 性格：${agentB.traits.join('、')} | 口癖：${agentB.speechStyle}
当前动作：${agentB.currentActivity} | 状态：精力${Math.round(agentB.mood.energy)} 压力${Math.round(agentB.mood.stress)} 饱腹${Math.round(agentB.mood.satiety)} 心情${Math.round(agentB.mood.happiness)} | 缺点：${agentB.flaw} | 检索到的相关记忆：${memB}${knownSection}${gossipSection}${mustMention}${thinkSuffix}`;

      // Every encounter may be retried once: gossip must actually mention the
      // rumour, and all dialogues must meet the relaxed length floor. Without
      // the length check the 4B model often ignores the prompt and writes terse
      // 20-char conflict lines. If a retry still misses the rumour for gossip we
      // use the rule template (so the chain and radio stay consistent); otherwise
      // we keep the longest valid LLM candidate instead of falling back to a
      // shorter 4-line template.
      const maxAttempts = 2;
      let bestCandidate: DialogueResult | null = null;
      let bestCandidateAvg = -1;
      let lastIssue = '';
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const retryNote =
          attempt > 0
            ? `\n\n【重试·必须修正】${lastIssue}请保持角色、关系、当前氛围和原来的事件/约定，重写 6–8 句严格交替的台词，每句 ${DIALOGUE_TURN_SOFT_MIN_CHARS}–${DIALOGUE_TURN_SOFT_MAX_CHARS} 字（最多 ${DIALOGUE_TURN_HARD_MAX_CHARS} 字，含标点），不要只靠标点或语气词凑字数，更不要复读或照抄前文原句：每句补充新的行为、原因、感受或追问，保持各自人称视角。${
                gossip
                  ? `必须由${gossip.fromName}亲口自然提到「${gossip.message.title}」，并由${gossip.toName}回应。`
                  : sharedTopic
                  ? `必须围绕「${sharedTopic.title}」（${truncateText(sharedTopic.content, 50)}）展开正面讨论。`
                  : ''
              }摘要、好感变化、印象和基调保持不变。${this.config.disableThinking ? '/no_think' : ''}`
            : '';
        const res = await fetch(`${this.config.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: this.config.model,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: `${baseUserPrompt}${retryNote}` },
            ],
            temperature:
              attempt === 0
                ? this.config.temperature
                : Math.max(0.65, Math.min(this.config.temperature, 0.78)),
            frequency_penalty: 0.45,
            presence_penalty: 0.3,
            // A persisted old config can still carry the previous 560-token
            // budget; the relaxed 6–8 line dialogue needs at least 1100.
            max_tokens: Math.max(this.config.maxTokens, DIALOGUE_MIN_TOKEN_BUDGET),
            stream: false,
          }),
          signal: AbortSignal.timeout(28000),
        });

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }

        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        let raw = json.choices?.[0]?.message?.content ?? '';
        raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

        const parsed = this.parseDialogueOutput(raw, input);
        const mentionOk = gossip
          ? dialogueMentionsGossip(parsed.turns, gossip.message, gossip.fromId)
          : !sharedTopic || dialogueMentionsGossip(parsed.turns, sharedTopic);
        const stats = measureDialogueLength(parsed.turns);
        const lengthOk = isDialogueLengthAcceptable(parsed.turns);
        const repetitionOk = !hasDialogueRepetition(parsed.turns);
        if (parsed.source === 'llm' && mentionOk && repetitionOk && stats.averageChars > bestCandidateAvg) {
          bestCandidate = parsed;
          bestCandidateAvg = stats.averageChars;
        }
        if (parsed.source === 'llm' && mentionOk && lengthOk && repetitionOk) {
          this.lastLatencyMs = Date.now() - startedAt;
          this.lastError = null;
          return parsed;
        }
        const issues: string[] = [];
        if (!mentionOk) {
          const targetMsg = gossip?.message ?? sharedTopic!;
          issues.push(
            `上一版台词完全没有讨论「${targetMsg.title}」（${truncateText(targetMsg.content, 36)}），不合格`
          );
        }
        if (!repetitionOk) {
          issues.push('上一版台词出现复读或照抄前文原话，角色不能重复对方或自己刚说过的句子，不合格');
        }
        if (!lengthOk) {
          issues.push(
            `上一版台词太短（平均 ${stats.averageChars.toFixed(1)} 字，最短 ${stats.minChars} 字），不合格`
          );
        }
        if (issues.length === 0) issues.push('上一版输出无法组成合格对话');
        lastIssue = `${issues.join('；')}。`;
        if (!mentionOk) {
          const targetMsg = gossip?.message ?? sharedTopic!;
          this.lastError = `对话未提及话题「${targetMsg.title}」，${
            attempt + 1 < maxAttempts ? '重试一次' : '改用规则模板兜底'
          }`;
        } else if (!repetitionOk) {
          this.lastError = `对话检测到复读照抄，${
            attempt + 1 < maxAttempts ? '重试一次' : '改用规则模板兜底'
          }`;
        } else if (!lengthOk) {
          this.lastError = `对话台词过短（平均 ${stats.averageChars.toFixed(1)} 字），${
            attempt + 1 < maxAttempts ? '重试一次' : '采用已生成的最长版本'
          }`;
        } else {
          this.lastError = `对话输出无法解析，${
            attempt + 1 < maxAttempts ? '重试一次' : '使用规则模板兜底'
          }`;
        }
      }
      if (gossip && !bestCandidate) {
        this.lastLatencyMs = Date.now() - startedAt;
        return this.generateFallbackDialogue(input, { allowPromise: false });
      }
      if (bestCandidate) {
        this.lastLatencyMs = Date.now() - startedAt;
        return bestCandidate;
      }
      this.lastLatencyMs = Date.now() - startedAt;
      return this.generateFallbackDialogue(input);
    } catch (err) {
      this.lastError = `推理请求失败 (${err instanceof Error ? err.message : '未知错误'})，本次使用规则模板`;
      return this.generateFallbackDialogue(input);
    }
  }

  private parseDialogueOutput(raw: string, input: DialogueInput): DialogueResult {
    const { agentA, agentB, relAToB, relBToA, placeName } = input;
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/^[-*•\d.)\s]+/, '').trim())
      .filter(Boolean);

    const turns: Array<{ speakerId: string; speakerName: string; text: string }> = [];
    let summary = '';
    const range = TONE_RANGE[input.tone];
    let affinityDelta = Math.round((range.min + range.max) / 2);
    let impAB = relAToB.impression;
    let impBA = relBToA.impression;
    let promiseCandidate: PromiseDraft | null = null;
    const actions: DialogueActionDraft[] = [];
    const knownMessagePool: TownMessage[] = [];
    for (const m of [
      ...(input.messagesA ?? []),
      ...(input.messagesB ?? []),
      ...(input.gossip ? [input.gossip.message] : []),
    ]) {
      if (!knownMessagePool.some((x) => x.id === m.id)) knownMessagePool.push(m);
    }

    for (const line of lines) {
      const colonIdx = line.search(/[:：]/);
      if (colonIdx <= 0) continue;
      const key = line.slice(0, colonIdx).trim();
      const val = line
        .slice(colonIdx + 1)
        .trim()
        .replace(/^[“"「]|[”"」]$/g, '');
      if (!val) continue;

      if (/^约定/.test(key)) {
        if (!promiseCandidate && input.promiseContext) {
          const draft = parsePromiseDirective(val, input.promiseContext);
          // Grounding is checked after all turns are parsed (the 约定 line may
          // appear before or after the four dialogue lines).
          if (draft) promiseCandidate = draft;
        }
        continue;
      } else if (/^(?:行动|行为)/.test(key) || /(?:行动|行为)\s*\d*$/.test(key)) {
        const parts = val.split(/[|｜]/).map((s) => s.trim());
        if (parts.length < 3) continue;
        const ref = parts[0];
        const agentRaw = parts[1];
        const description = truncateText(parts.slice(2).join('|'), 30);
        const message =
          knownMessagePool.find((m) => m.id === ref) ??
          knownMessagePool.find(
            (m) =>
              m.title === ref ||
              (ref.length >= 2 && (m.title.includes(ref) || ref.includes(m.title)))
          );
        const actor = [agentA, agentB].find(
          (a) => a.name === agentRaw || a.id === agentRaw || agentRaw.includes(a.name)
        );
        if (
          message &&
          actor &&
          Array.from(description).length >= 2 &&
          !actions.some(
            (x) =>
              x.messageId === message.id &&
              x.agentName === actor.name &&
              x.description === description
          )
        ) {
          actions.push({ messageId: message.id, agentName: actor.name, description });
        }
        continue;
      } else if (/^(?:摘要|总结|Summary)$/i.test(key)) {
        summary = val;
      } else if (/好感|关系变化|delta/i.test(key)) {
        const m = val.match(/[+-]?\d+/);
        if (m) {
          affinityDelta = Math.max(range.min, Math.min(range.max, parseInt(m[0], 10)));
        }
      } else if (key.includes(agentA.name) && key.includes('印象')) {
        impAB = val.slice(0, 32);
      } else if (key.includes(agentB.name) && key.includes('印象')) {
        impBA = val.slice(0, 32);
      } else if (key === agentA.name || (key.includes(agentA.name) && !key.includes('印象'))) {
        turns.push({ speakerId: agentA.id, speakerName: agentA.name, text: val });
      } else if (key === agentB.name || (key.includes(agentB.name) && !key.includes('印象'))) {
        turns.push({ speakerId: agentB.id, speakerName: agentB.name, text: val });
      }
    }

    if (turns.length < DIALOGUE_TURNS_MIN) {
      return this.generateFallbackDialogue(input);
    }

    const clippedTurns = turns.slice(0, DIALOGUE_TURNS_MAX);
    if (
      !clippedTurns.some((t) => t.speakerId === agentA.id) ||
      !clippedTurns.some((t) => t.speakerId === agentB.id)
    ) {
      return this.generateFallbackDialogue(input);
    }
    const cleanSummary =
      summary || `在${placeName}聊了“${clippedTurns[0].text.slice(0, 16)}”等话题。`;
    // Only keep an appointment the dialogue turns actually support. A clash
    // conversation about soup/articles must never spawn a random 「摆摊」约定.
    const promise =
      promiseCandidate && isPromiseGroundedInDialogue(clippedTurns, promiseCandidate)
        ? promiseCandidate
        : null;

    return {
      source: 'llm',
      turns: clippedTurns,
      summaryForA: `在${placeName}与${agentB.name}交谈：${cleanSummary}`,
      summaryForB: `在${placeName}与${agentA.name}交谈：${cleanSummary}`,
      affinityDelta,
      impressionAToB: impAB,
      impressionBToA: impBA,
      promise,
      actions: actions.slice(0, 4),
    };
  }

  private async runReflectionTask(input: ReflectionInput): Promise<ReflectionResult> {
    const { agent, day, recentMemories, relationships } = input;
    if (!this.connected) {
      return {
        source: 'fallback',
        insights: [
          `回顾第${day}天，作为${agent.role}在小镇与邻居们的每次交流都让我更有归属感，明天想继续把创作推进下去。`,
        ],
      };
    }

    const startedAt = Date.now();
    try {
      const memLines = recentMemories
        .slice(0, 12)
        .map((m) => `- [第${m.day}天 ${m.timeStr}] ${m.content}`)
        .join('\n');

      const relLines = relationships
        .sort((a, b) => b.affinity - a.affinity)
        .slice(0, 4)
        .map((r) => `- 对${r.toName}（${r.relationLabel}，好感${r.affinity}）：${r.impression}`)
        .join('\n');

      const thinkSuffix = this.config.disableThinking ? '\n/no_think' : '';
      const systemPrompt = `你是虚拟小镇居民的内心独白与记忆反思模块（Stanford Generative Agents Reflection）。请以第一人称“我”的口吻，结合今天经历的记忆片段与人际关系，提炼出 2 条有深度的高阶洞察或明日打算（每条 30～48 字，体现人物性格与人际羁绊）。
严格只输出2行，格式如下：
洞察1: ...
洞察2: ...`;

      const userPrompt = `我是${agent.name}（${agent.role}，性别：${genderLabelZh(agent.gender)}，${agent.bio}，性格：${agent.traits.join('、')}）。
今天是第${day}天夜晚，我近期的经历：
${memLines || '- 平静充实的一天'}

我与身边人的关系：
${relLines}${thinkSuffix}`;

      const res = await fetch(`${this.config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.config.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.72,
          max_tokens: 320,
          stream: false,
        }),
        signal: AbortSignal.timeout(25000),
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      let raw = json.choices?.[0]?.message?.content ?? '';
      raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

      const insights = raw
        .split(/\r?\n/)
        .map((l) => l.replace(/^(?:洞察\d*|[-*•\d.)]+)\s*[:：]?\s*/, '').trim())
        .filter((l) => l.length >= 8)
        .slice(0, 2);

      this.lastLatencyMs = Date.now() - startedAt;
      if (insights.length === 0) {
        throw new Error('Empty reflection');
      }
      return { source: 'llm', insights };
    } catch {
      return {
        source: 'fallback',
        insights: [
          `第${day}天夜深了，回想今天在小镇遇到的朋友们，明天想带着新灵感继续和大家交流。`,
        ],
      };
    }
  }

  /**
   * Ask the local model what the visitor actually means BEFORE choosing the resident's
   * stance. Regex remains an offline/failure fallback; this catches soft apologies,
   * backhanded apologies, sarcasm and mixed messages that keywords cannot.
   */
  private async classifyVisitorIntent(input: VisitorReplyInput): Promise<VisitorIntent | null> {
    try {
      const { agent, visitorName, visitorText, affinity, recentChatHistory, giftItemName, placeName } = input;
      const history =
        recentChatHistory.length > 0 &&
        recentChatHistory[recentChatHistory.length - 1].sender === 'visitor' &&
        recentChatHistory[recentChatHistory.length - 1].text === visitorText
          ? recentChatHistory.slice(0, -1)
          : recentChatHistory;
      const recentText = history
        .slice(-6)
        .map((h) => `${h.sender === 'visitor' ? visitorName : agent.name}：${h.text}`)
        .join('\n');
      const systemPrompt = `${this.config.disableThinking ? '/no_think\n' : ''}你是 Agents Town 的社交意图判断器。你只判断访客「${visitorName}」刚刚这句话对居民「${agent.name}」（${agent.role}）的真实意图，不写回复。
可选 intent：
- hostile: 辱骂、侮辱、威胁、挑衅、恶意贬低
- apology: 道歉、认错、服软、请求原谅、主动想缓和关系
- dismissive: 阴阳怪气、反讽、敷衍、挑刺、看不起人
- warm: 友善问候、感谢、夸奖、关心、送礼示好
- neutral: 普通闲聊、提问、陈述，没有明显正面或负面态度
判断要求：结合上下文与当前关系，不要只按关键词；注意反讽（例如“对不起行了吧”“呵，我错了”通常是 dismissive 而不是 apology）；软一点的认错（“是我格局小了”“刚才我说话没过脑子”）也算 apology；单纯的友善问候（“大伯你好”“最近好吗”）是 warm，不要因为有“大伯/你好”就当成 apology。只输出一个 JSON 对象，不要 markdown、不要解释：
{"intent":"apology","confidence":0.9,"reason":"不超过16字的判断依据"}`;
      const userPrompt = `【居民】${agent.name}（${agent.role}），当前对访客好感 ${affinity}/100；${
        affinity <= 35 ? '之前被访客冒犯过，心里仍有戒备。' : affinity < 45 ? '关系一般，仍有些保留。' : '关系尚可。'
      }
【最近对话】
${recentText || '（这是你们第一次聊天）'}
【访客「${visitorName}」刚刚说】${visitorText}
${giftItemName ? `【同时送了礼物】${giftItemName}\n` : ''}【地点】${placeName}
请判断访客这句话的真实意图，只输出 JSON。`;
      const res = await fetch(`${this.config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.config.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.1,
          max_tokens: 120,
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const raw = (json.choices?.[0]?.message?.content ?? '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return null;
      const parsed = JSON.parse(jsonMatch[0]) as { intent?: string };
      const intent = parsed.intent;
      return intent === 'hostile' ||
        intent === 'apology' ||
        intent === 'dismissive' ||
        intent === 'warm' ||
        intent === 'neutral'
        ? intent
        : null;
    } catch {
      // Any classification failure falls back to the deterministic rules above.
      return null;
    }
  }

  private async runVisitorReplyTask(input: VisitorReplyInput): Promise<VisitorReplyResult> {
    const ruleAssessment = assessVisitorMessageAttitude(
      input.visitorText,
      input.affinity,
      input.giftItemName
    );
    if (!this.connected) {
      return this.buildFallbackVisitorReply(input, ruleAssessment);
    }

    const startedAt = Date.now();
    let assessment = ruleAssessment;
    try {
      // Intent is judged by the LLM (soft apologies, sarcasm, mixed messages); regex is
      // only a safety rail / offline fallback. Explicit slurs never get re-labelled as
      // apologies, and a clear rule signal is kept if the classifier says "neutral".
      const ruleIntent = detectVisitorIntentByRules(input.visitorText, input.affinity, input.giftItemName);
      const llmIntent = await this.classifyVisitorIntent(input);
      if (llmIntent) {
        let effectiveIntent: VisitorIntent = llmIntent;
        if (ruleIntent === 'hostile') effectiveIntent = 'hostile';
        else if (
          ruleIntent === 'apology' &&
          llmIntent !== 'dismissive' &&
          llmIntent !== 'hostile'
        ) {
          // An explicit apology phrase should not be lost just because the model is unsure.
          effectiveIntent = 'apology';
        } else if (
          ruleIntent === 'warm' &&
          llmIntent !== 'dismissive' &&
          llmIntent !== 'hostile'
        ) {
          // A clear friendly greeting stays a greeting even if prior hostility confuses the model.
          effectiveIntent = 'warm';
        } else if (llmIntent === 'neutral' && ruleIntent !== 'neutral') {
          effectiveIntent = ruleIntent;
        }
        assessment = assessVisitorMessageAttitude(
          input.visitorText,
          input.affinity,
          input.giftItemName,
          effectiveIntent
        );
      }
      const {
        agent,
        visitorName,
        visitorText,
        affinity,
        recentMemories,
        recentChatHistory,
        placeName,
        timeStr,
        weatherLabel,
        giftItemName,
      } = input;
      const memText = recentMemories
        .slice(0, 3)
        .map((m) => `- ${truncateText(m.content, 52)}`)
        .join('\n');
      // Avoid duplicating the current visitor message if it was already pushed to history
      const priorHistory =
        recentChatHistory.length > 0 &&
        recentChatHistory[recentChatHistory.length - 1].sender === 'visitor' &&
        recentChatHistory[recentChatHistory.length - 1].text === visitorText
          ? recentChatHistory.slice(0, -1).slice(-4)
          : recentChatHistory.slice(-4);
      // The small local model latches onto its own previous sentences and repeats the
      // same anecdote forever. Keep its recent replies for repetition checks, but when
      // the relationship is still guarded or its own replies already repeat, remove the
      // resident's lines from the prompt so the model cannot keep copying itself.
      const recentAgentReplies = recentChatHistory
        .filter((h) => h.sender === 'agent')
        .map((h) => h.text)
        .slice(-4);
      const hasRepeatedOwnReply = recentAgentReplies.some((text, index) =>
        recentAgentReplies
          .slice(0, index)
          .some((previous) => findVisitorReplyRepetition(text, [previous]) !== null)
      );
      const includeOwnReplies = affinity >= 45 && !hasRepeatedOwnReply;
      const promptHistory = includeOwnReplies
        ? priorHistory
        : priorHistory.filter((h) => h.sender === 'visitor');
      const histText = promptHistory
        .map((h) => `${h.sender === 'visitor' ? visitorName : agent.name}：${h.text}`)
        .join('\n');

      const systemPrompt = `${this.config.disableThinking ? '/no_think\n' : ''}你在扮演虚拟小镇的真实居民「${agent.name}」（${genderLabelZh(agent.gender)}，${agent.role}）。
性格：${agent.traits.join('、')}；说话口癖：${agent.speechStyle}；性格缺点：${agent.flaw}。
【核心扮演原则】
1. 你是有自尊、有脾气的活生生的人，绝对不是圆滑客套的客服AI！
2. 必须先正面回应访客刚才这句话的字面意思与态度，严禁装作没听见、严禁突然转移话题去夸天气/风景/食物。
3. ${assessment.directive}
4. 禁止复读：不要重复你最近说过的句子、开场白、比喻或往事典故；每次都要针对访客此刻这句话给出新内容，同一件事说一次就够，别翻来覆去说教。
5. 对方明确道歉或服软时，要顺着台阶下：明确表示接受道歉、这次算了或愿意翻篇，最多嘴硬一句，禁止继续抓着不放或要求反复道歉。
6. 按下面两行格式输出（不要加引号、不要写括号动作描写、不要加多余解释）：
回复: 你的真实口语回复（1到2句，20-75字）
好感变化: ${assessment.minDelta}到${assessment.maxDelta}之间的整数`;

      const userPrompt = `【访客「${visitorName}」刚刚当面跟你说】${visitorText}
${giftItemName ? `【同时递给你一份礼物】${giftItemName}\n` : ''}【当前关系】你对 TA 的好感度 ${affinity}/100；当前心境：精力${Math.round(agent.mood.energy)} 压力${Math.round(agent.mood.stress)} 心情${Math.round(agent.mood.happiness)}（${assessment.reason}）
【简短场景】${timeStr} · ${placeName}（${weatherLabel}），你原本在「${agent.currentActivity}」
${histText ? `【${includeOwnReplies ? '刚才的对话' : '访客之前说过的话（只作背景，这次只回应访客当前这句话，别翻旧账）'}】\n${histText}\n` : ''}${memText ? `【相关记忆】\n${memText}\n` : ''}请严格按「回复: ...」与「好感变化: 整数」两行输出：`;

      const parseVisitorResponse = (rawText: string): { reply: string; delta: number } => {
        const cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
        let replyLine = '';
        let delta = assessment.defaultDelta;

        for (const line of cleaned.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const rMatch = trimmed.match(/^回复\s*[:：]\s*(.+)$/);
          if (rMatch) {
            replyLine = rMatch[1].trim();
            continue;
          }
          const dMatch = trimmed.match(/^好感变化\s*[:：]\s*([+\-−]?\d+)/);
          if (dMatch) {
            const parsedNum = Number(dMatch[1].replace('−', '-'));
            if (Number.isFinite(parsedNum)) {
              delta = Math.max(assessment.minDelta, Math.min(assessment.maxDelta, Math.round(parsedNum)));
            }
            continue;
          }
        }

        if (!replyLine) {
          const fallbackLines = cleaned
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l && !/^好感变化\s*[:：]/.test(l));
          replyLine = fallbackLines.join(' ');
        }

        replyLine = replyLine
          .replace(/^["“「]+|["”」]+$/g, '')
          .replace(new RegExp(`^${agent.name}\\s*[:：]\\s*`), '')
          .replace(/\s+/g, ' ')
          .trim();

        return { reply: replyLine, delta };
      };

      let bestReply = '';
      let bestDelta = assessment.defaultDelta;
      const maxAttempts = 2;
      let retryNote = '';

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const retrySuffix = attempt > 0 && retryNote ? `\n【严厉纠偏】${retryNote}` : '';
        const res = await fetch(`${this.config.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: this.config.model,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: `${userPrompt}${retrySuffix}` },
            ],
            temperature: Math.min(0.95, Math.max(0.85, this.config.temperature)),
            presence_penalty: 0.25,
            max_tokens: 240,
          }),
          signal: AbortSignal.timeout(35000),
        });

        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const { reply, delta } = parseVisitorResponse(json.choices?.[0]?.message?.content ?? '');
        if (!reply || reply.length < 4) {
          retryNote = '你刚才没有给出有效的「回复:」。请只按两行格式输出，回复要完整（20-75字）。';
          continue;
        }

        const deflectedHostility =
          assessment.attitude === 'hostile' &&
          (HOSTILE_DEFLECTION_RE.test(reply) || !HOSTILE_PUSHBACK_RE.test(reply));
        const repetition = findVisitorReplyRepetition(reply, recentAgentReplies);

        if (!deflectedHostility && !repetition) {
          bestReply = reply;
          bestDelta = delta;
          break;
        }
        const issues: string[] = [];
        if (deflectedHostility) {
          issues.push(
            '你刚才又在客套或转移话题，没有正面回应对方的无礼冒犯！请立刻直接表达生气、冷脸训斥或犀利反驳，严禁客套、严禁提天气/雪景/食物。'
          );
        }
        if (repetition) {
          issues.push(
            `你刚才的回复和前面的回复太像，又出现了“${repetition}”这样的重复内容！请换一个全新的说法和角度来回应访客当前这句话，严禁再提同一段往事/典故，禁止复用旧句式。`
          );
        }
        retryNote = issues.join(' ');
      }

      if (!bestReply) {
        return this.buildFallbackVisitorReply(input, assessment);
      }

      this.lastLatencyMs = Date.now() - startedAt;
      this.lastError = null;
      const reply = truncateText(bestReply, 95);
      const memorySummary = this.buildVisitorMemorySummary(input, assessment, bestDelta);
      return {
        source: 'llm',
        reply,
        affinityDelta: bestDelta,
        attitude: assessment.attitude,
        memorySummary,
      };
    } catch (err) {
      this.lastError = `访客对话回退：${err instanceof Error ? err.message : String(err)}`;
      return this.buildFallbackVisitorReply(input, assessment);
    }
  }

  private buildVisitorMemorySummary(
    input: VisitorReplyInput,
    assessment: VisitorAttitudeAssessment,
    delta: number
  ): string {
    const { visitorName, visitorText, placeName, giftItemName } = input;
    const snippet = truncateText(visitorText, 22);
    if (assessment.attitude === 'hostile' || delta <= -5) {
      return `在${placeName}被访客${visitorName}无礼冒犯（对方竟说「${snippet}」），心里很生气，对 TA 印象变差。`;
    }
    if (assessment.attitude === 'tense' || delta < 0) {
      return `在${placeName}和访客${visitorName}聊得不太愉快（对方提到「${snippet}」），觉得对方态度欠妥。`;
    }
    if (assessment.attitude === 'apology') {
      return `访客${visitorName}在${placeName}向我道了歉${giftItemName ? `还送了${giftItemName}` : ''}，心里稍微舒坦了些。`;
    }
    if (giftItemName) {
      return `在${placeName}和访客${visitorName}聊起「${snippet}」，还收到了对方送的${giftItemName}，很开心。`;
    }
    return `在${placeName}和访客${visitorName}聊了聊，对方提到「${snippet}」。`;
  }

  private buildFallbackVisitorReply(
    input: VisitorReplyInput,
    assessmentOverride?: VisitorAttitudeAssessment
  ): VisitorReplyResult {
    const { agent, visitorName, visitorText, placeName, weatherLabel, giftItemName } = input;
    const assessment =
      assessmentOverride ??
      assessVisitorMessageAttitude(visitorText, input.affinity, giftItemName);
    const shortTopic = truncateText(visitorText, 18);
    let reply: string;

    if (assessment.attitude === 'hostile') {
      if (agent.id === 'zhoubo') {
        reply = `年轻人，张口就这么没大没小，家里没教过基本礼数吗？你要是不懂尊重人，这儿不欢迎你。`;
      } else if (agent.id === 'ajie' || agent.id === 'lujiang') {
        reply = `嘿，你这人怎么说话呢？一大早跑来找茬是吧，有话好好说，没礼貌就请便！`;
      } else {
        reply = `你这么说话未免太过分了吧？大家素不相识，请你放尊重点，我懒得跟这种态度的人多聊。`;
      }
    } else if (assessment.attitude === 'tense') {
      reply =
        input.affinity <= 35
          ? `上次的事我还没忘呢。你有什么事直说吧，没事的话我手头还忙着，恕不奉陪。`
          : `你这语气听着可不太友善啊。我可没义务顺着你说话，要是觉得无聊你大可以去别处逛逛。`;
    } else if (assessment.attitude === 'apology') {
      reply = giftItemName
        ? `行吧，看在你诚心赔不是还带了「${giftItemName}」的份上，这事就算翻篇了，下次说话注意点。`
        : `听得出你是真心道歉，我也就不再计较了，以后大家好好说话就行。`;
    } else if (giftItemName) {
      reply = `哇，谢谢你${visitorName}！这份「${giftItemName}」太合我心意了，你说的「${shortTopic}」我也记在心里啦。`;
    } else if (/天气|下雨|下雪|冷|热/.test(visitorText)) {
      reply = `是呀，今天${weatherLabel}，在${placeName}待着刚好舒服些。你刚来逛小镇，觉得这边氛围怎么样？`;
    } else if (/咖啡|面包|吃|饿|喝/.test(visitorText)) {
      reply = `说到吃的喝的，我刚刚还在琢磨这事呢！在${placeName}忙完手头这一阵，回头一起尝尝鲜吧。`;
    } else {
      reply = `听你提到「${shortTopic}」还挺有意思的，我这会儿在${placeName}${agent.currentActivity}，你怎么突然想到聊这个？`;
    }

    return {
      source: 'fallback',
      reply,
      affinityDelta: assessment.defaultDelta,
      attitude: assessment.attitude,
      memorySummary: this.buildVisitorMemorySummary(input, assessment, assessment.defaultDelta),
    };
  }

  private async runBlueprintProposalTask(
    input: BlueprintProposalInput,
    existingNames: Set<string>,
    fallback: DynamicRoomBlueprint
  ): Promise<BlueprintProposalResult> {
    if (!this.connected) {
      return { source: 'fallback', blueprint: fallback };
    }
    const startedAt = Date.now();
    try {
      const residentSummaries = input.agents
        .filter((a) => a.id !== input.craftsman.id)
        .map((a) => {
          const latestMem = a.memories[0]?.content ?? '';
          return `- ${a.name}（${a.role}）：目标「${a.goal?.title || '日常'}」；近况：${truncateText(latestMem, 36)}`;
        })
        .join('\n');
      const existingList = input.existingPlaces.map((p) => `${p.icon}${p.name}`).join('、');
      const rumorList = input.activeMessages
        .slice(0, 4)
        .map((m) => `「${m.title}：${truncateText(m.content, 36)}」`)
        .join('；');
      const wantsPersonalHome = isCraftsmanHomeHint(input.playerHint);
      const hintLines = [
        ...(input.playerHint ? [`访客明确提议：${input.playerHint}`] : []),
        ...(wantsPersonalHome
          ? ['⚠️ 重要约束：这次提议是为陆匠自己建造专属住处/个人房间！category 必须是 "home"，furniture 必须包含 "bed"（建议搭配 workbench、bookshelf、lanterns），name 必须是3-6字的小屋/房间名（不要重复已有场所，不要写成公共咖啡馆/灵感角），proposerName 写 "陆匠"。']
          : []),
        ...input.visitorHints.slice(-3).map((h) => `访客曾和陆匠聊起：${truncateText(h, 40)}`),
      ].join('\n');

      const systemPrompt = `${this.config.disableThinking ? '/no_think\n' : ''}你是虚拟小镇的建筑木工「陆匠」。请根据明确提议、居民心愿、聊天与小镇氛围，**完全自由地**构思一栋小镇目前还没有的新房间/新区域蓝图。如果提议是给你自己建房间/住处，请构思属于你自己的温馨木屋。
严格只输出一个 JSON 对象，不要 markdown 代码块或额外文字，字段如下：
{
  "name": "新空间名字（3-8字，不要与已有场所重名）",
  "icon": "1个贴合的emoji",
  "category": "从 cafe / work / library / shop / park / home 选1个",
  "color": "#6位十六进制主题色",
  "floorStyle": "从 ${VALID_FLOOR_STYLES.join(' / ')} 选1个",
  "furniture": ["从 ${VALID_FURNITURE_MODULES.join(', ')} 中选3到4个最贴合该空间的家具模块"],
  "proposerName": "最受哪位居民启发（写居民姓名）",
  "description": "一句话说明为什么大家或陆匠需要这个新空间（25-60字）",
  "specialtyItem": { "name": "该空间限定特产或纪念品名（3-8字）", "emoji": "1个emoji", "price": 24 }
}`;

      const userPrompt = `${input.seasonWeatherHint ? `当前季节与天气：${input.seasonWeatherHint}\n` : ''}小镇已有场所（不能重复）：${existingList}
居民心愿与近况：
${residentSummaries}
${rumorList ? `近期热议传闻：${rumorList}\n` : ''}${hintLines ? `${hintLines}\n` : ''}请输出你的新空间蓝图 JSON：`;

      const res = await fetch(`${this.config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.config.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.85,
          max_tokens: 420,
        }),
        signal: AbortSignal.timeout(40000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const raw = (json.choices?.[0]?.message?.content ?? '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return { source: 'fallback', blueprint: fallback };

      const parsed = JSON.parse(jsonMatch[0]) as Partial<DynamicRoomBlueprint>;
      const blueprint = normalizeBlueprint(parsed, existingNames, fallback);
      if (blueprint === fallback) {
        return { source: 'fallback', blueprint: fallback };
      }
      if (wantsPersonalHome && (blueprint.category !== 'home' || !blueprint.furniture.includes('bed'))) {
        return { source: 'fallback', blueprint: fallback };
      }
      this.lastLatencyMs = Date.now() - startedAt;
      this.lastError = null;
      return { source: 'llm', blueprint };
    } catch {
      return { source: 'fallback', blueprint: fallback };
    }
  }

  private async runGroupDialogueTask(input: GroupDialogueInput): Promise<GroupDialogueResult> {
    if (!this.connected || input.participants.length < 3) {
      return this.buildFallbackGroupDialogue(input);
    }
    const { participants, placeName, timeStr, weatherLabel, topicHint } = input;
    const startedAt = Date.now();
    try {
      const cast = participants
        .map(
          (p) =>
            `- ${p.name}（${genderLabelZh(p.gender)}，${p.role}；性格：${p.traits.join('、')}；目标：${p.goal?.title || '日常'}）`
        )
        .join('\n');

      const systemPrompt = `${this.config.disableThinking ? '/no_think\n' : ''}你在为虚拟小镇编写一段自然生动的多人圆桌闲聊。
参与者共 ${participants.length} 人：
${cast}
要求：
1. 输出 6 句轮流接话，每人至少说 1–2 句，格式严格为「姓名: 台词」，每句 22–55 字，自然口语化、互相接梗、不复读。
2. 最后加一行「摘要: 一句话概括这次小聚（30字内）」。`;

      const userPrompt = `时间：${timeStr}，地点：${placeName}，天气：${weatherLabel}。${
        topicHint
          ? `\n【本场圆桌核心议题·必须紧扣讨论】${topicHint}\n请让每位居民结合自己的职业与性格对这件事发表真实看法（可以震惊、怀疑、争论或共鸣），不要跑题去聊普通吃喝！`
          : '\n大家碰巧聚在一起，聊起各自最近的计划和手头的事。'
      }\n请直接输出圆桌对话与摘要：`;

      const res = await fetch(`${this.config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.config.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: Math.min(0.95, Math.max(0.65, this.config.temperature)),
          max_tokens: 720,
        }),
        signal: AbortSignal.timeout(45000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const raw = (json.choices?.[0]?.message?.content ?? '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();

      const byName = new Map(participants.map((p) => [p.name, p]));
      const turns: Array<{ speakerId: string; speakerName: string; text: string }> = [];
      let summary = '';
      for (const line of raw.split(/\r?\n/)) {
        const clean = line.trim().replace(/^[-*•\d.\s]+/, '');
        if (!clean) continue;
        const sumMatch = clean.match(/^摘要\s*[:：]\s*(.+)$/);
        if (sumMatch) {
          summary = truncateText(sumMatch[1].trim(), 48);
          continue;
        }
        const m = clean.match(/^([^:：]{1,12})\s*[:：]\s*(.+)$/);
        if (!m) continue;
        const speaker = byName.get(m[1].trim());
        const text = m[2].trim().replace(/^["“「]+|["”」]+$/g, '');
        if (speaker && text.length >= 6) {
          turns.push({ speakerId: speaker.id, speakerName: speaker.name, text: truncateText(text, 70) });
        }
      }

      if (turns.length < 3) {
        return this.buildFallbackGroupDialogue(input);
      }

      this.lastLatencyMs = Date.now() - startedAt;
      this.lastError = null;
      return {
        source: 'llm',
        turns: turns.slice(0, 8),
        summary:
          summary ||
          `在${placeName}和${participants.map((p) => p.name).join('、')}一起小聚畅聊，气氛融洽。`,
        affinityDelta: 2,
      };
    } catch {
      return this.buildFallbackGroupDialogue(input);
    }
  }

  private buildFallbackGroupDialogue(input: GroupDialogueInput): GroupDialogueResult {
    const { participants, placeName, weatherLabel, topicHint } = input;
    const [a, b, c, d] = participants;
    const topic = topicHint ? `「${truncateText(topicHint, 14)}」` : `各自最近的计划`;
    const turns: Array<{ speakerId: string; speakerName: string; text: string }> = [
      {
        speakerId: a.id,
        speakerName: a.name,
        text: `难得今天${weatherLabel}大伙儿都在${placeName}凑齐了，正好一起聊聊${topic}！`,
      },
      {
        speakerId: b.id,
        speakerName: b.name,
        text: `我刚还在琢磨「${truncateText(b.goal?.title || '手头的事', 16)}」呢，人多正好帮我出出主意。`,
      },
      {
        speakerId: c.id,
        speakerName: c.name,
        text: `算我一个！我最近也在忙「${truncateText(c.goal?.title || '新点子', 16)}」，回头咱们可以搭把手互相帮忙。`,
      },
      {
        speakerId: a.id,
        speakerName: a.name,
        text: `那太棒了，小镇就是要有这种热热闹闹一起把想法做出来的氛围！`,
      },
    ];
    if (d) {
      turns.push({
        speakerId: d.id,
        speakerName: d.name,
        text: `听你们这么一说我也干劲十足，下次聚在${placeName}我带点好东西来分享！`,
      });
    }
    return {
      source: 'fallback',
      turns,
      summary: `在${placeName}举行了 ${participants.length} 人圆桌小聚，聊起${topic}，彼此更有默契了。`,
      affinityDelta: 2,
    };
  }

  private generateFallbackDialogue(
    input: DialogueInput,
    options?: { allowPromise?: boolean }
  ): DialogueResult {
    const { agentA, agentB, relAToB, relBToA, placeName } = input;
    const actA = agentA.currentActivity.replace(/^在.+?(?:里|中)?/, '');
    const actB = agentB.currentActivity.replace(/^在.+?(?:里|中)?/, '');
    const closeFriend = relAToB.affinity >= 75;
    const allowPromise = options?.allowPromise !== false;
    const gossip = input.gossip ?? null;
    const messagesA = input.messagesA ?? [];
    const messagesB = input.messagesB ?? [];
    const actions: DialogueActionDraft[] = [];

    // A fallback conversation can only mention a non-gossip message when BOTH
    // participants already know it (otherwise the listener would talk about
    // something they have no way of knowing). A gossip message is always fair
    // game: the listener just heard it from the teller.
    const sharedKnown =
      input.sharedTopic ??
      messagesA.find(
        (m) => m.status === 'active' && messagesB.some((other) => other.id === m.id)
      ) ??
      null;
    const topic =
      gossip?.message ??
      (input.sharedTopic || input.tone === 'warm' || input.tone === 'neutral' ? sharedKnown : null);

    let turns: Array<{ speakerId: string; speakerName: string; text: string }>;
    let summaryForA = '';
    let summaryForB = '';
    let affinityDelta = 1;
    let impressionAToB = relAToB.impression;
    let impressionBToA = relBToA.impression;

    if (input.tone !== 'warm') {
      const range = TONE_RANGE[input.tone];
      const scripts: Record<'neutral' | 'tense' | 'clash', string[]> = {
        neutral: [
          `哦，${agentB.name}，你也在${placeName}啊。`,
          `嗯，我还在${actB || '忙'}，先不聊了。`,
          `行，那你先忙。`,
          `好。`,
        ],
        tense: [
          `${agentB.name}，能不能别在我忙的时候来打岁？`,
          `我就问一句，你至于这么冲吗？`,
          `我这边${actA || '事情'}一堆，真没心情闲聊。`,
          `行，那我走，不打扰了。`,
        ],
        clash: [
          `又是你？我正${actA || '忙着'}，你非要现在来说这个吗！`,
          `我说两句怎么了？你每次都这种态度！`,
          `你根本没听我说完，别再来烦我了。`,
          `随便你，我也懒得跟你吵！`,
        ],
      };
      const lines = scripts[input.tone as 'neutral' | 'tense' | 'clash'];
      const speakers = [agentA, agentB, agentA, agentB];
      const bad = input.tone !== 'neutral';
      turns = lines.map((text, i) => ({
        speakerId: speakers[i].id,
        speakerName: speakers[i].name,
        text,
      }));
      summaryForA = `在${placeName}和${agentB.name}${bad ? '发生了不愉快' : '客套寒暄了几句'}。`;
      summaryForB = `在${placeName}和${agentA.name}${bad ? '发生了不愉快' : '客套寒暄了几句'}。`;
      affinityDelta = Math.round((range.min + range.max) / 2);
      impressionAToB = bad ? `${agentB.name}最近有点让人不耐烦` : relAToB.impression;
      impressionBToA = bad ? `${agentA.name}说话太冲了` : relBToA.impression;
    } else {
      turns = closeFriend
        ? [
            {
              speakerId: agentA.id,
              speakerName: agentA.name,
              text: `${agentB.name}！咱俩还真是默契，在${placeName}又碰上啦。`,
            },
            {
              speakerId: agentB.id,
              speakerName: agentB.name,
              text: `哈哈是呀，我正${actB || '忙着呢'}，你那边${actA || '进展'}怎么样？`,
            },
            {
              speakerId: agentA.id,
              speakerName: agentA.name,
              text: `挺顺利的！等晚上空了咱们再好好细聊。`,
            },
            {
              speakerId: agentB.id,
              speakerName: agentB.name,
              text: `一言为定，到时候给你带点好东西！`,
            },
          ]
        : [
            {
              speakerId: agentA.id,
              speakerName: agentA.name,
              text: `嗨${agentB.name}，真巧在${placeName}碰到你！`,
            },
            {
              speakerId: agentB.id,
              speakerName: agentB.name,
              text: `你好呀${agentA.name}，我正准备${actB || '待一会儿'}呢。`,
            },
            {
              speakerId: agentA.id,
              speakerName: agentA.name,
              text: `我刚在${actA || '忙手头的事'}，今天小镇氛围真不错。`,
            },
            {
              speakerId: agentB.id,
              speakerName: agentB.name,
              text: `是呀，有空常来聊聊！`,
            },
          ];
      summaryForA = `在${placeName}偶遇${agentB.name}，愉快寒暄并聊了各自近况。`;
      summaryForB = `在${placeName}偶遇${agentA.name}，愉快寒暄并聊了各自近况。`;
      affinityDelta = 1;
      impressionAToB = relAToB.impression;
      impressionBToA = relBToA.impression;
    }

    // Rule fallback for appointments: close friends having a warm chat may agree
    // to meet tomorrow afternoon. The world dedupes and re-validates it.
    let promise: PromiseDraft | null = null;
    const ctx = input.promiseContext;
    if (
      allowPromise &&
      ctx &&
      input.tone === 'warm' &&
      closeFriend &&
      ctx.currentMinute < 20 * 60 &&
      Math.random() < 0.22
    ) {
      const place =
        ctx.places.find((p) => p.id === 'park') ??
        ctx.places.find((p) => !p.id.startsWith('home_')) ??
        ctx.places[0];
      if (place) {
        const start = 16 * 60;
        promise = {
          makerId: agentA.id,
          makerName: agentA.name,
          partnerId: agentB.id,
          partnerName: agentB.name,
          day: ctx.currentDay + 1,
          startMinute: start,
          endMinute: start + 60,
          placeId: place.id,
          placeName: place.name,
          activity: '一起散步聊聊近况',
        };
        if (closeFriend && turns.length >= 4) {
          turns[2] = {
            ...turns[2],
            text: `那明天下午四点，${place.name}见，一起散散步？`,
          };
          turns[3] = {
            ...turns[3],
            text: `一言为定，到时候给你带点好东西！`,
          };
        }
      }
    }

    // Mention the propagating / shared message naturally, so even in rule-based
    // fallback mode the rumour chain is visible in the dialogue text.
    if (topic) {
      const shortTitle = truncateText(topic.title, 12);
      const brief = truncateText(topic.content, 22);
      let anchor = 0;
      if (gossip) {
        const found = turns.findIndex(
          (t, i) =>
            t.speakerId === gossip.fromId &&
            i + 1 < turns.length &&
            turns[i + 1].speakerId === gossip.toId
        );
        if (found >= 0) anchor = found;
      }
      const mention = `对了，听说「${shortTitle}」——${brief}。`;
      turns = turns.map((t, i) => {
        if (i === anchor) return { ...t, text: `${t.text}${mention}` };
        if (i === anchor + 1) return { ...t, text: `「${shortTitle}」？${t.text}` };
        return t;
      });
      const actorId = gossip?.toId ?? turns[anchor + 1]?.speakerId ?? agentA.id;
      const actor = [agentA, agentB].find((a) => a.id === actorId) ?? agentA;
      actions.push({
        messageId: topic.id,
        agentName: actor.name,
        description: `留意「${shortTitle}」的后续，也讲给邻居听`,
      });
    }

    // Belt and braces: the fallback template only proposes a promise when its
    // own turns already say it (close-friend branch rewrites turns 2/3 below).
    if (promise && !isPromiseGroundedInDialogue(turns, promise)) {
      promise = null;
    }

    return {
      source: 'fallback',
      turns,
      summaryForA,
      summaryForB,
      affinityDelta,
      impressionAToB,
      impressionBToA,
      promise,
      actions,
    };
  }
}
