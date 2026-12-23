import {
  ACCESSORY_OPTIONS,
  DEFAULT_RESIDENT_APPEARANCES,
  EYE_STYLES,
  FALLBACK_APPEARANCE,
  HAIR_COLORS,
  HAIR_STYLES,
  MAX_RESIDENTS,
  normalizeAppearance,
  OUTFIT_COLORS,
  OUTFIT_STYLES,
  PERSONA_INSPIRATIONS,
  randomAppearance,
  SCHEDULE_PRESETS,
  SKIN_TONES,
} from '../sim/appearance.js';
import { ITEM_CATALOG, MAX_INVENTORY_SIZE } from '../sim/economy.js';
import type {
  AgentAppearance,
  AgentGender,
  AgentState,
  ClientCommand,
  DailyNewspaper,
  DailyPlan,
  DailyPlanItem,
  MessageKnownBy,
  MessageSpreadEdge,
  MessageVia,
  PlanSource,
  Place,
  PromiseRecord,
  RelationshipEdge,
  TownMessage,
  TownMessageKind,
  TownMessageSource,
  WeatherType,
  WorldSnapshot,
} from '../sim/types.js';
import { buildChibiSvgInner, drawChibiCanvas, renderChibiSvg } from './avatar.js';

const TILE_SIZE = 34;

interface VisualPos {
  x: number;
  y: number;
  facing: -1 | 0 | 1;
  walkPhase: number;
  walkStrength: number;
}

type TabKey = 'agent' | 'plan' | 'rumors' | 'relations' | 'radio';
type InjectCommand = Extract<ClientCommand, { type: 'inject_message' }>;

let snapshot: WorldSnapshot | null = null;
let selectedAgentId: string = 'linxia';
let activeTab: TabKey = 'agent';
let ws: WebSocket | null = null;

const visualPositions = new Map<string, VisualPos>();
let lastAgentPanelSig = '';
let lastRelationsSig = '';
let lastPlanSig = '';
let lastRumorsSig = '';
let lastAgentPanelAgentId = '';

/** 传闻链展开状态独立保存，每 tick 重建 DOM 时不会丢失。 */
const expandedMessages = new Set<string>();
let lastLatestMessageId: string | null = null;

const canvas = document.getElementById('townCanvas') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;

function sendCommand(cmd: ClientCommand): boolean {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(cmd));
    return true;
  }
  return false;
}

let pendingSelectNewResidentName: string | null = null;

function connectWS(): void {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data) as { type: string; data: WorldSnapshot };
    if (msg.type === 'snapshot') {
      snapshot = msg.data;
      if (pendingSelectNewResidentName) {
        const created = snapshot.agents.find((a) => a.name === pendingSelectNewResidentName);
        if (created) {
          selectedAgentId = created.id;
          lastAgentPanelSig = '';
          lastRelationsSig = '';
          pendingSelectNewResidentName = null;
        }
      }
      if (!snapshot.agents.some((a) => a.id === selectedAgentId) && snapshot.agents[0]) {
        selectedAgentId = snapshot.agents[0].id;
      }
      for (const a of snapshot.agents) {
        if (!visualPositions.has(a.id)) {
          visualPositions.set(a.id, { x: a.x, y: a.y, facing: 0, walkPhase: 0, walkStrength: 0 });
        }
      }
      renderHUD(snapshot);
    }
  });

  ws.addEventListener('close', () => {
    setTimeout(connectWS, 1500);
  });
}

function getPeriodInfo(minuteOfDay: number): { icon: string; nightAlpha: number; tint: string } {
  const h = minuteOfDay / 60;
  if (h >= 6 && h < 9) return { icon: '🌅', nightAlpha: 0.06, tint: 'rgba(251, 191, 36, 0.07)' };
  if (h >= 9 && h < 17) return { icon: '☀️', nightAlpha: 0, tint: 'rgba(0,0,0,0)' };
  if (h >= 17 && h < 20) return { icon: '🌇', nightAlpha: 0.14, tint: 'rgba(249, 115, 22, 0.14)' };
  return { icon: '🌙', nightAlpha: 0.36, tint: 'rgba(15, 23, 42, 0.38)' };
}

function renderHUD(state: WorldSnapshot): void {
  const period = getPeriodInfo(state.minuteOfDay);
  (document.getElementById('periodIcon') as HTMLElement).textContent = period.icon;
  (document.getElementById('dayText') as HTMLElement).textContent = `第 ${state.day} 天`;
  (document.getElementById('timeText') as HTMLElement).textContent = state.timeStr;

  const btnWeather = document.getElementById('btnWeather') as HTMLButtonElement | null;
  if (btnWeather && state.weather) {
    btnWeather.textContent = `${state.weather.icon} ${state.weather.label}`;
    btnWeather.title = `${state.weather.description}（点击可切换天气）`;
  }

  const btnOpenVisitor = document.getElementById('btnOpenVisitor') as HTMLButtonElement | null;
  if (btnOpenVisitor && state.visitor) {
    btnOpenVisitor.classList.toggle('active-visitor', state.visitor.active);
    btnOpenVisitor.textContent = state.visitor.active
      ? `🚶 ${state.visitor.name}`
      : '🚶 访客';
  }

  if (!visitorModal.classList.contains('hidden')) {
    renderVisitorModal(state);
  }
  if (!newsModal.classList.contains('hidden')) {
    renderNewspaperModal(state);
  }

  const btnPause = document.getElementById('btnPause') as HTMLButtonElement;
  btnPause.textContent = state.paused ? '▶' : '⏸';
  btnPause.classList.toggle('active', state.paused);

  document.querySelectorAll<HTMLButtonElement>('button[data-speed]').forEach((btn) => {
    const sp = Number(btn.dataset.speed);
    btn.classList.toggle('active', !state.paused && state.speed === sp);
  });

  const llm = state.llmStatus;
  const dot = document.getElementById('llmDot')!;
  const label = document.getElementById('llmLabel')!;
  const meta = document.getElementById('llmMeta')!;

  dot.className = `status-dot ${llm.connected ? 'connected' : 'fallback'}`;
  if (llm.connected) {
    const shortModel = (llm.activeModel || 'LLM').split('/').pop() || llm.activeModel;
    label.textContent = shortModel;
  } else {
    label.textContent = '预览模式';
  }
  const qCount = llm.queueLength + (llm.busy ? 1 : 0);
  meta.textContent = qCount > 0 ? `排队 ${qCount}` : '设置';

  const dbStats = document.getElementById('dbStatsText');
  if (dbStats && state.persistence) {
    const p = state.persistence;
    dbStats.textContent = `记忆 ${p.totalMemories} · 反思 ${p.totalReflections} · 对话 ${p.totalConversations}`;
  }

  const diag = document.getElementById('llmDiagBox');
  if (diag) {
    diag.textContent = llm.connected
      ? `✅ 对话模型: ${llm.activeModel} | 向量检索模型: ${
          llm.embeddingReady ? llm.embeddingModel : '未加载（使用双字重叠降级检索）'
        }`
      : `⚠️ ${llm.lastError || '尚未连接本地模型服务'}`;
  }

  const selectModels = document.getElementById('selectDetectedModels') as HTMLSelectElement;
  if (selectModels && selectModels.options.length - 1 !== llm.availableModels.length) {
    selectModels.innerHTML = '<option value="">-- 已探测模型 --</option>';
    for (const m of llm.availableModels) {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      selectModels.appendChild(opt);
    }
  }

  renderAgentStrip(state);
  (document.getElementById('convCountBadge') as HTMLElement).textContent = String(
    state.conversations.length
  );
  const messageBadge = document.getElementById('messageCountBadge');
  if (messageBadge) messageBadge.textContent = String((state.messages ?? []).length);

  switch (activeTab) {
    case 'agent':
      renderSelectedAgentPanel(state);
      break;
    case 'plan':
      renderPlanPanel(state);
      break;
    case 'rumors':
      renderRumorsPanel(state);
      break;
    case 'relations':
      renderRelationsPanel(state);
      break;
    case 'radio':
      renderRadioPanel(state);
      break;
  }
}

function statusLabel(status: AgentState['status']): string {
  switch (status) {
    case 'walking':
      return '🚶 移动中';
    case 'conversing':
      return '💬 对话中';
    case 'reflecting':
      return '🌙 反思中';
    case 'resting':
      return '💤 休息中';
    default:
      return '✨ 专注中';
  }
}

function genderLabel(gender: AgentState['gender'] | undefined): string {
  switch (gender) {
    case 'female':
      return '♀ 女';
    case 'male':
      return '♂ 男';
    case 'non-binary':
      return '⚧ 非二元';
    default:
      return '性别未设定';
  }
}

function resolveAgentAppearance(agent?: Pick<AgentState, 'id' | 'appearance'> | null): AgentAppearance {
  if (!agent) return FALLBACK_APPEARANCE;
  return normalizeAppearance(agent.appearance, DEFAULT_RESIDENT_APPEARANCES[agent.id] ?? FALLBACK_APPEARANCE);
}

function renderAgentStrip(state: WorldSnapshot): void {
  const creatorBtn = document.getElementById('btnOpenCreator') as HTMLButtonElement | null;
  if (creatorBtn) {
    const atCap = state.agents.length >= MAX_RESIDENTS;
    creatorBtn.classList.toggle('at-cap', atCap);
    creatorBtn.textContent = atCap
      ? `✨ 已满 (${state.agents.length}/${MAX_RESIDENTS})`
      : `✨ 捏人`;
  }

  const strip = document.getElementById('agentStrip')!;
  strip.innerHTML = state.agents
    .map(
      (a) => `
    <button class="agent-chip ${a.id === selectedAgentId ? 'selected' : ''}" data-agent-id="${escapeHtml(a.id)}">
      <div class="chip-avatar chibi-avatar">${renderChibiSvg(resolveAgentAppearance(a), 30)}</div>
      <div class="chip-info">
        <span class="chip-name">${escapeHtml(a.name)}</span>
        <span class="chip-state">${statusLabel(a.status)}</span>
      </div>
    </button>`
    )
    .join('');

  strip.querySelectorAll<HTMLButtonElement>('.agent-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.agentId;
      if (id) selectAgent(id);
    });
  });
}

/** 切换当前居民；rerender=false 时由调用方随后切 tab 并触发一次渲染。 */
function selectAgent(id: string, rerender = true): void {
  selectedAgentId = id;
  lastAgentPanelSig = '';
  lastRelationsSig = '';
  if (rerender && snapshot) renderHUD(snapshot);
}

function toneLabel(tone?: string): string {
  switch (tone) {
    case 'neutral':
      return '😐 平淡';
    case 'tense':
      return '😤 别扭';
    case 'clash':
      return '💢 争执';
    case 'warm':
      return '😊 融洽';
    default:
      return '💬 早期记录';
  }
}

function escapeHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function affinityColor(score: number): string {
  if (score >= 80) return '#f472b6'; // 挚友粉金
  if (score >= 65) return '#4ade80'; // 信赖好友绿
  if (score >= 50) return '#38bdf8'; // 友善街坊蓝
  return '#fb923c'; // 疏远橙
}

function memoryTypeBadge(m: AgentState['memories'][number]): string {
  const vecIcon = m.embedded ? ' 🧬' : '';
  switch (m.type) {
    case 'reflection':
      return `🌙 深度反思 (重要度 ${m.importance})${vecIcon}`;
    case 'conversation':
      return `💬 社交记忆 (重要度 ${m.importance})${vecIcon}`;
    case 'intervention':
      return `🎯 灵感指引${vecIcon}`;
    default:
      return `📍 日常轨迹${vecIcon}`;
  }
}

// ==================== Shared helpers: mood / plan / promise ====================

interface MoodView {
  energy: number;
  stress: number;
  satiety: number;
  social: number;
  happiness: number;
}

function clamp100(n: unknown, fallback: number): number {
  if (n === null || n === undefined || n === '') return fallback;
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(0, Math.min(100, v));
}

function readMood(agent: AgentState): MoodView {
  const m = (agent.mood ?? {}) as Partial<AgentState['mood']>;
  return {
    energy: clamp100(m.energy, 65),
    stress: clamp100(m.stress, 25),
    satiety: clamp100(m.satiety, 65),
    social: clamp100(m.social, 55),
    happiness: clamp100(m.happiness, 65),
  };
}

const MOOD_BAR_META: Array<{
  key: 'energy' | 'satiety' | 'social' | 'happiness';
  icon: string;
  label: string;
  cls: string;
  hint: string;
}> = [
  { key: 'energy', icon: '🔋', label: '精力', cls: 'energy', hint: '越高越有活力' },
  { key: 'satiety', icon: '🍞', label: '饱腹', cls: 'satiety', hint: '越低越饿，会想去找点吃的' },
  { key: 'social', icon: '🫂', label: '社交欲', cls: 'social', hint: '越高越想找人聊天' },
  { key: 'happiness', icon: '😊', label: '心情', cls: 'happiness', hint: '受状态与对话影响' },
];

/** 四条状态条 + 紧凑压力徽章。 */
function moodBarsHtml(agent: AgentState): string {
  const mood = readMood(agent);
  const rows = MOOD_BAR_META.map((meta) => {
    const val = Math.round(mood[meta.key]);
    return `<div class="mood-row" title="${escapeHtml(meta.label)} ${val}/100">
      <span class="mood-name">${meta.icon} ${escapeHtml(meta.label)}</span>
      <span class="mood-track"><span class="mood-fill mood-${meta.cls}" style="width:${val}%"></span></span>
      <span class="mood-val">${val}</span>
    </div>`;
  }).join('');
  const stress = Math.round(mood.stress);
  const stressColor = stress >= 60 ? '#f87171' : stress >= 40 ? '#fbbf24' : '#94a3b8';
  return `<div class="mood-bars">${rows}</div>
    <div class="stress-line"><span>😣 压力</span><strong style="color:${stressColor}">${stress}</strong></div>`;
}

/** 分钟数 → HH:MM；1440 显示为 24:00。 */
function fmtMinute(total: number | undefined | null): string {
  const raw = Number(total);
  const m = Number.isFinite(raw) ? Math.max(0, Math.min(1440, Math.round(raw))) : 0;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

const PLAN_SOURCE_META: Record<PlanSource, { label: string; cls: string; icon: string }> = {
  routine: { label: '日常', cls: 'routine', icon: '🌿' },
  goal: { label: '目标', cls: 'goal', icon: '🎯' },
  promise: { label: '约定', cls: 'promise', icon: '🤝' },
  message: { label: '消息', cls: 'message', icon: '📣' },
  need: { label: '需求', cls: 'need', icon: '🍞' },
};

function planSourceHtml(source: PlanSource | string | undefined): string {
  const meta = PLAN_SOURCE_META[source as PlanSource] ?? { label: '安排', cls: 'routine', icon: '📌' };
  return `<span class="plan-source-badge src-${meta.cls}">${meta.icon} ${meta.label}</span>`;
}

function planOriginHtml(plan: DailyPlan | null, generating: boolean): string {
  if (generating || !plan) return `<span class="plan-origin generating">⏳ 生成中</span>`;
  return plan.source === 'llm'
    ? `<span class="plan-origin llm">⚡ LLM 自主规划</span>`
    : `<span class="plan-origin fallback">📝 规则兜底</span>`;
}

function promiseStatusMeta(status: string | undefined): { label: string; cls: string } {
  switch (status) {
    case 'kept':
      return { label: '✅ 已赴约', cls: 'kept' };
    case 'broken':
      return { label: '💔 爽约', cls: 'broken' };
    default:
      return { label: '⏳ 待赴约', cls: 'pending' };
  }
}

/** 今日/待赴约优先：今日待赴 → 未来待赴 → 今日已了结 → 更早记录。 */
function sortPromisesForBoard(promises: PromiseRecord[], today: number): PromiseRecord[] {
  const rank = (p: PromiseRecord): number => {
    const day = Number(p.day) || 0;
    if (day === today) return p.status === 'pending' ? 0 : 2;
    if (day > today) return p.status === 'pending' ? 1 : 3;
    return 4;
  };
  return promises.slice().sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    const dayDiff = (Number(a.day) || 0) - (Number(b.day) || 0);
    if (dayDiff !== 0) return dayDiff;
    if (a.startMinute !== b.startMinute) return a.startMinute - b.startMinute;
    return (Number(a.createdDay) || 0) - (Number(b.createdDay) || 0);
  });
}

function promiseRowHtml(state: WorldSnapshot, p: PromiseRecord, today: number): string {
  const meta = promiseStatusMeta(p.status);
  const place = state.places.find((x) => x.id === p.placeId);
  const placeName = p.placeName || place?.name || '未定地点';
  const placeIcon = place?.icon || '📍';
  const maker = p.makerName || state.agents.find((a) => a.id === p.makerId)?.name || '居民';
  const partner = p.partnerName || state.agents.find((a) => a.id === p.partnerId)?.name || '居民';
  const dayNum = Number.isFinite(Number(p.day)) ? Number(p.day) : today;
  const isToday = dayNum === today;
  return `<div class="promise-row ${meta.cls}">
    <div class="promise-row-top">
      <span class="promise-people">🤝 ${escapeHtml(maker)} <span class="promise-link">×</span> ${escapeHtml(partner)}</span>
      <span class="promise-status ${meta.cls}">${meta.label}</span>
    </div>
    <div class="promise-meta">
      <span class="promise-meta-item">📅 第${dayNum}天 ${fmtMinute(p.startMinute)}–${fmtMinute(p.endMinute)}${isToday ? ' <em class="today-tag">今天</em>' : ''}</span>
      <span class="promise-meta-item">${escapeHtml(placeIcon)} ${escapeHtml(placeName)}</span>
      <span class="promise-meta-item">🎯 ${escapeHtml(p.activity || '约定相聚')}</span>
    </div>
    ${p.status !== 'pending' && p.resolvedTimeStr ? `<div class="promise-resolved">🗂️ 结果记录于 ${escapeHtml(p.resolvedTimeStr)}</div>` : ''}
  </div>`;
}

function renderSelectedAgentPanel(state: WorldSnapshot): void {
  const agent = state.agents.find((a) => a.id === selectedAgentId);
  if (!agent) return;

  const today = state.day;
  const minuteNow = state.minuteOfDay;
  const currentHour = Math.floor(minuteNow / 60);
  const embCount = agent.memories.filter((m) => m.embedded).length;
  const planningIds = new Set(state.planningAgentIds ?? []);
  const mood = readMood(agent);
  const goal = agent.goal ?? null;

  const todayPlan = agent.dailyPlan && agent.dailyPlan.day === today ? agent.dailyPlan : null;
  const planItems = (todayPlan?.items ?? []).slice().sort((a, b) => a.startMinute - b.startMinute);
  const planGenerating = planningIds.has(agent.id) || !todayPlan || planItems.length === 0;
  const curPlanItem = planItems.find((i) => i.startMinute <= minuteNow && minuteNow < i.endMinute);
  const nextPlanItem = planItems.find((i) => i.startMinute > minuteNow);

  const myPromises = (state.promises ?? [])
    .filter((p) => p.makerId === agent.id || p.partnerId === agent.id)
    .filter((p) => p.status === 'pending' || (Number(p.day) || 0) === today)
    .sort((a, b) => {
      const ap = a.status === 'pending' ? 0 : 1;
      const bp = b.status === 'pending' ? 0 : 1;
      if (ap !== bp) return ap - bp;
      const ad = Number(a.day) || 0;
      const bd = Number(b.day) || 0;
      if (ad !== bd) return ad - bd;
      return a.startMinute - b.startMinute;
    });
  const pendingMine = myPromises.filter((p) => p.status === 'pending').length;

  const sig = JSON.stringify({
    id: agent.id,
    name: agent.name,
    role: agent.role,
    gender: agent.gender ?? 'unspecified',
    emoji: agent.emoji,
    avatarColor: agent.avatarColor,
    appearance: agent.appearance,
    coins: agent.coins ?? 0,
    inventory: (agent.inventory ?? []).map((i) => `${i.id}:${i.name}`),
    visitorActive: Boolean(state.visitor?.active),
    status: agent.status,
    act: agent.currentActivity,
    actEmoji: agent.activityEmoji,
    place: agent.currentPlaceId,
    target: agent.targetPlaceId,
    memTop: agent.memories[0]?.id,
    memLen: agent.memories.length,
    embCount,
    hour: currentHour,
    // 四项状态条与压力数值全部纳入签名，保证数值变化时及时刷新
    mood: [mood.energy, mood.stress, mood.satiety, mood.social, mood.happiness].map((v) => Math.round(v)),
    goal: goal ? [goal.title, goal.detail] : null,
    plan: todayPlan ? [todayPlan.source, todayPlan.summary, todayPlan.generatedAt, planItems.length] : null,
    planGenerating,
    planNow: planGenerating
      ? 'generating'
      : curPlanItem
      ? `cur:${curPlanItem.id}`
      : nextPlanItem
      ? `next:${nextPlanItem.id}`
      : 'none',
    day: today,
    promises: myPromises.map((p) => [
      p.id,
      p.day,
      p.startMinute,
      p.endMinute,
      p.placeId,
      p.placeName,
      p.activity,
      p.status,
      p.makerId,
      p.makerName,
      p.partnerId,
      p.partnerName,
      p.resolvedTimeStr,
    ]),
    places: state.places.map((p) => [p.id, p.name, p.icon]),
    rels: state.relationships
      .filter((r) => r.fromId === agent.id)
      .map((r) => [r.toId, r.relationLabel, r.affinity]),
    partners: state.agents.map((a) => [a.id, a.name, a.role]),
  });

  if (sig === lastAgentPanelSig) return;
  lastAgentPanelSig = sig;

  // 用户可能正在填写“上帝干预”的输入框，mood 变化触发重绘时先保存表单值与焦点。
  const prevActivityInput = document.getElementById('cmdActivityInput') as HTMLInputElement | null;
  const prevPlaceSelect = document.getElementById('cmdPlaceSelect') as HTMLSelectElement | null;
  const prevPartnerSelect = document.getElementById('cmdPartnerSelect') as HTMLSelectElement | null;
  const canPreserveControls = lastAgentPanelAgentId === agent.id && prevActivityInput !== null;
  const savedControls =
    canPreserveControls && prevActivityInput && prevPlaceSelect && prevPartnerSelect
      ? {
          activity: prevActivityInput.value,
          placeId: prevPlaceSelect.value,
          partnerId: prevPartnerSelect.value,
          focused: document.activeElement === prevActivityInput,
          caretStart: prevActivityInput.selectionStart ?? prevActivityInput.value.length,
          caretEnd: prevActivityInput.selectionEnd ?? prevActivityInput.value.length,
        }
      : null;

  const curPlace = state.places.find((p) => p.id === agent.currentPlaceId);
  const targetPlace = state.places.find((p) => p.id === agent.targetPlaceId);
  const goalTitle = goal?.title ? escapeHtml(goal.title) : '尚未设定个人目标';

  // 档案页的“当前计划项”摘要：当前项 + 后续两项（没有当前项时显示接下来的安排）
  const briefItems: Array<{ item: DailyPlanItem; isCurrent: boolean; label: string }> = [];
  if (!planGenerating) {
    const startIdx = curPlanItem
      ? planItems.findIndex((i) => i.id === curPlanItem.id)
      : planItems.findIndex((i) => i.startMinute > minuteNow);
    if (startIdx >= 0) {
      for (const item of planItems.slice(startIdx, startIdx + 3)) {
        const isCurrent = curPlanItem?.id === item.id;
        briefItems.push({
          item,
          isCurrent,
          label: isCurrent ? '▶ 当前' : briefItems.length === 0 ? '⏭ 下一项' : '· 稍后',
        });
      }
    }
  }
  const briefHtml = planGenerating
    ? `<div class="plan-generating compact">
        <span class="spinner" aria-hidden="true"></span>
        <div>
          <strong>今日计划生成中…</strong>
          <span>正在结合个人目标、今日约定与已知传闻规划这一天，完成后会自动出现。</span>
        </div>
      </div>`
    : briefItems.length === 0
    ? `<div class="plan-empty-items">今天没有更多安排了，好好休息。</div>`
    : briefItems
        .map(({ item, isCurrent, label }) => {
          const pl = state.places.find((p) => p.id === item.placeId);
          return `<div class="plan-brief-item ${isCurrent ? 'current' : ''}">
            <span class="plan-brief-tag">${label}</span>
            <span class="plan-brief-time">${fmtMinute(item.startMinute)}–${fmtMinute(item.endMinute)}</span>
            <span class="plan-brief-text">${escapeHtml(item.emoji || '•')} ${escapeHtml(item.activity || '自由安排')} <span class="plan-brief-place">@ ${pl ? `${escapeHtml(pl.icon)} ${escapeHtml(pl.name)}` : '小镇某处'}</span></span>
            ${planSourceHtml(item.source)}
          </div>`;
        })
        .join('');

  const nowPlanHint = planGenerating
    ? '计划生成中…'
    : curPlanItem
    ? `${fmtMinute(curPlanItem.startMinute)}–${fmtMinute(curPlanItem.endMinute)} ${curPlanItem.emoji || ''} ${curPlanItem.activity}`
    : nextPlanItem
    ? `下一项 ${fmtMinute(nextPlanItem.startMinute)} ${nextPlanItem.activity}`
    : '今日安排已结束';

  const container = document.getElementById('agentDetail')!;
  container.innerHTML = `
    <div class="card profile-card-clean">
      <div class="profile-head">
        <div class="profile-avatar chibi-avatar">${renderChibiSvg(resolveAgentAppearance(agent), 48)}</div>
        <div class="profile-title">
          <h3>${escapeHtml(agent.name)} <span class="gender-pill gender-${escapeHtml(agent.gender || 'unspecified')}">${escapeHtml(genderLabel(agent.gender))}</span></h3>
          <span>${escapeHtml(agent.role)} · ${statusLabel(agent.status)}</span>
        </div>
        <div class="profile-head-actions">
          <button type="button" id="btnChatWithAgent" class="visitor-chat-quick-btn" title="亲自搭话">💬 搭话</button>
          <button type="button" id="btnEditAppearance" class="edit-appearance-btn" title="编辑形象">🎨 换装</button>
        </div>
      </div>
      <div class="traits-row">
        ${(agent.traits ?? []).map((t) => `<span class="trait-tag">${escapeHtml(t)}</span>`).join('')}
      </div>
      <p class="bio-text">${escapeHtml(agent.bio)}</p>
      <div class="status-line compact-status">
        <div>📍 <strong>${curPlace ? `${escapeHtml(curPlace.icon)} ${escapeHtml(curPlace.name)}` : '街道'}</strong>${targetPlace && targetPlace.id !== curPlace?.id ? ` → ${escapeHtml(targetPlace.name)}` : ''} · ${escapeHtml(agent.activityEmoji || '')} ${escapeHtml(agent.currentActivity)}</div>
        <div>🎯 <strong>${goalTitle}</strong></div>
        <div class="inline-plan-link">
          <span>📅 ${escapeHtml(nowPlanHint)}${pendingMine > 0 ? ` · 🤝 ${pendingMine} 约定` : ''}</span>
          <button type="button" class="mini-link-btn" data-goto-tab="plan">计划 →</button>
        </div>
      </div>
      <div class="mood-panel">
        ${moodBarsHtml(agent)}
      </div>
      <div class="wallet-inline">
        <div class="wallet-inline-head">
          <span>🎒 随身物品</span>
          <span class="wallet-coins">🪙 ${agent.coins ?? 0}</span>
        </div>
        ${
          (agent.inventory ?? []).length > 0
            ? `<div class="inventory-list">${(agent.inventory ?? [])
                .map(
                  (item) =>
                    `<span class="inv-chip ${item.source === 'gift' ? 'gift' : ''}">${escapeHtml(item.emoji)} ${escapeHtml(item.name)}${item.fromName ? ` <em class="inv-from">${escapeHtml(item.fromName)}赠</em>` : ''}</span>`
                )
                .join('')}</div>`
            : `<div class="empty-inline">暂无物品</div>`
        }
      </div>
    </div>

    <div class="card">
      <div class="section-title">
        <span>⚡ 互动指引</span>
        <button id="btnTriggerReflection" class="small-btn purple">🌙 反思</button>
      </div>
      <div class="god-row">
        <select id="cmdPlaceSelect">
          ${state.places
            .map(
              (p) =>
                `<option value="${escapeHtml(p.id)}" ${p.id === agent.targetPlaceId ? 'selected' : ''}>${escapeHtml(p.icon)} ${escapeHtml(p.name)}</option>`
            )
            .join('')}
        </select>
        <input id="cmdActivityInput" type="text" placeholder="去做什么…" />
        <button id="btnDirectAgent" class="small-btn">派遣</button>
      </div>
      <div class="god-row" style="margin-bottom:0">
        <select id="cmdPartnerSelect">
          ${state.agents
            .filter((other) => other.id !== agent.id)
            .map((other) => {
              const rel = state.relationships.find(
                (r) => r.fromId === agent.id && r.toId === other.id
              );
              return `<option value="${escapeHtml(other.id)}">${escapeHtml(other.name)} (${rel ? `好感 ${Number(rel.affinity) || 0}` : escapeHtml(other.role)})</option>`;
            })
            .join('')}
        </select>
        <button id="btnTriggerChat" class="small-btn secondary">💬 发起对话</button>
      </div>
    </div>

    <div class="card">
      <div class="section-title">
        <span>🧠 记忆 (${agent.memories.length})</span>
      </div>
      <div class="memory-list">
        ${agent.memories
          .slice(0, 18)
          .map(
            (m) => `
          <div class="memory-item ${m.type}">
            <div class="memory-meta">
              <span>第${m.day}天 ${escapeHtml(m.timeStr)}</span>
              <span>${memoryTypeBadge(m)}</span>
            </div>
            <div>${escapeHtml(m.content ?? '')}</div>
          </div>`
          )
          .join('')}
      </div>
    </div>
  `;

  document.getElementById('btnEditAppearance')?.addEventListener('click', () => {
    openEditAppearanceModal(agent);
  });

  document.getElementById('btnChatWithAgent')?.addEventListener('click', () => {
    openVisitorChatForAgent(agent.id);
  });

  document.getElementById('btnDirectAgent')?.addEventListener('click', () => {
    const placeId = (document.getElementById('cmdPlaceSelect') as HTMLSelectElement).value;
    const activity = (document.getElementById('cmdActivityInput') as HTMLInputElement).value;
    sendCommand({ type: 'direct_agent', agentId: agent.id, placeId, activity });
  });

  document.getElementById('btnTriggerChat')?.addEventListener('click', () => {
    const partnerId = (document.getElementById('cmdPartnerSelect') as HTMLSelectElement).value;
    sendCommand({ type: 'trigger_chat', agentAId: agent.id, agentBId: partnerId });
  });

  document.getElementById('btnTriggerReflection')?.addEventListener('click', () => {
    sendCommand({ type: 'trigger_reflection', agentId: agent.id });
  });

  // 还原用户正在编辑的干预表单（仅在仍是同一位居民时）
  if (savedControls) {
    const newPlace = document.getElementById('cmdPlaceSelect') as HTMLSelectElement | null;
    const newPartner = document.getElementById('cmdPartnerSelect') as HTMLSelectElement | null;
    const newActivity = document.getElementById('cmdActivityInput') as HTMLInputElement | null;
    if (newPlace && Array.from(newPlace.options).some((o) => o.value === savedControls.placeId)) {
      newPlace.value = savedControls.placeId;
    }
    if (newPartner && Array.from(newPartner.options).some((o) => o.value === savedControls.partnerId)) {
      newPartner.value = savedControls.partnerId;
    }
    if (newActivity) {
      newActivity.value = savedControls.activity;
      if (savedControls.focused) {
        newActivity.focus();
        try {
          newActivity.setSelectionRange(savedControls.caretStart, savedControls.caretEnd);
        } catch {
          /* 某些输入类型不支持选区，忽略即可 */
        }
      }
    }
  }
  lastAgentPanelAgentId = agent.id;
}

function renderRelationsPanel(state: WorldSnapshot): void {
  const agent = state.agents.find((a) => a.id === selectedAgentId);
  if (!agent) return;

  const relsFromSelected = state.relationships
    .filter((r) => r.fromId === agent.id)
    .sort((a, b) => b.affinity - a.affinity);

  const sig = JSON.stringify({
    selected: agent.id,
    agents: state.agents.map((a) => [a.id, a.name, a.appearance]),
    rels: relsFromSelected.map((r) => `${r.toId}:${r.affinity}:${r.interactionCount}:${r.impression}`),
  });
  if (sig === lastRelationsSig) return;
  lastRelationsSig = sig;

  // Build SVG circular social network
  const W = 385;
  const H = 240;
  const cx = W / 2;
  const cy = H / 2;
  const R = 86;

  const nodeCoords = state.agents.map((a, idx) => {
    const angle = (idx / state.agents.length) * Math.PI * 2 - Math.PI / 2;
    return {
      agent: a,
      x: cx + Math.cos(angle) * R,
      y: cy + Math.sin(angle) * R,
    };
  });

  const coordById = new Map(nodeCoords.map((n) => [n.agent.id, n]));
  const drawnPairs = new Set<string>();
  const edgeLines: string[] = [];

  for (const r of state.relationships) {
    const pairKey = [r.fromId, r.toId].sort().join('--');
    if (drawnPairs.has(pairKey)) continue;
    drawnPairs.add(pairKey);

    const nA = coordById.get(r.fromId);
    const nB = coordById.get(r.toId);
    if (!nA || !nB) continue;

    const touchesSelected = r.fromId === agent.id || r.toId === agent.id;
    const color = affinityColor(r.affinity);
    const strokeW = touchesSelected
      ? Math.max(1.8, (r.affinity - 30) / 14)
      : Math.max(1, (r.affinity - 35) / 24);
    const opacity = touchesSelected ? 0.92 : 0.25;
    const dash = r.affinity < 50 ? 'stroke-dasharray="4 4"' : '';

    const mx = (nA.x + nB.x) / 2;
    const my = (nA.y + nB.y) / 2;

    edgeLines.push(
      `<line x1="${nA.x.toFixed(1)}" y1="${nA.y.toFixed(1)}" x2="${nB.x.toFixed(1)}" y2="${nB.y.toFixed(1)}" stroke="${color}" stroke-width="${strokeW.toFixed(1)}" stroke-opacity="${opacity}" ${dash} />`
    );
    if (touchesSelected) {
      edgeLines.push(
        `<rect x="${(mx - 12).toFixed(1)}" y="${(my - 8).toFixed(1)}" width="24" height="15" rx="4" fill="#0f172a" stroke="${color}" stroke-width="1" />
         <text x="${mx.toFixed(1)}" y="${(my + 3).toFixed(1)}" text-anchor="middle" fill="#f8fafc" font-size="10" font-weight="700">${r.affinity}</text>`
      );
    }
  }

  const nodeCircles = nodeCoords
    .map((n) => {
      const isSel = n.agent.id === agent.id;
      const app = resolveAgentAppearance(n.agent);
      const clipId = `rel-clip-${n.agent.id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
      return `
      <g class="graph-node" data-node-id="${n.agent.id}" style="cursor:pointer">
        <defs><clipPath id="${clipId}"><circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="17.5" /></clipPath></defs>
        ${isSel ? `<circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="23" fill="none" stroke="#38bdf8" stroke-width="2.5" />` : ''}
        <circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="18" fill="${app.outfitColor}33" stroke="#fff" stroke-width="1.8" />
        <g clip-path="url(#${clipId})" transform="translate(${(n.x - 18).toFixed(1)}, ${(n.y - 17).toFixed(1)}) scale(0.36)">
          ${buildChibiSvgInner(app)}
        </g>
        <text x="${n.x.toFixed(1)}" y="${(n.y + 31).toFixed(1)}" text-anchor="middle" fill="#e2e8f0" font-size="11.5" font-weight="600">${escapeHtml(n.agent.name)}</text>
      </g>`;
    })
    .join('');

  const relCardsHtml = relsFromSelected
    .map((rel: RelationshipEdge) => {
      const partner = state.agents.find((a) => a.id === rel.toId)!;
      const reverseRel = state.relationships.find(
        (x) => x.fromId === rel.toId && x.toId === agent.id
      );
      const color = affinityColor(rel.affinity);
      const deltaBadge =
        rel.lastDelta !== 0
          ? `<span class="delta-pill ${rel.lastDelta > 0 ? 'pos' : 'neg'}">${
              rel.lastDelta > 0 ? `+${rel.lastDelta}` : rel.lastDelta
            }</span>`
          : '';

      return `
      <div class="rel-card">
        <div class="rel-top">
          <div class="rel-person">
            <span class="chip-avatar chibi-avatar" style="width:24px;height:24px">${renderChibiSvg(resolveAgentAppearance(partner), 24)}</span>
            <span>${escapeHtml(rel.toName)}</span>
            <span class="rel-label-tag">${escapeHtml(rel.relationLabel)}</span>
          </div>
          <div class="rel-score">
            ${deltaBadge}
            <strong style="color:${color}">${rel.affinity}</strong><span style="color:#64748b">/100</span>
            <span style="color:#64748b;font-size:10.5px">(${rel.interactionCount}次)</span>
          </div>
        </div>
        <div class="affinity-bar">
          <div class="affinity-fill" style="width:${rel.affinity}%;background:${color}"></div>
        </div>
        <div class="rel-imp">
          <div>💭 <strong>${escapeHtml(agent.name)} → ${escapeHtml(rel.toName)}：</strong>${escapeHtml(rel.impression)}</div>
          ${
            reverseRel
              ? `<div>💬 <strong>${escapeHtml(rel.toName)} → ${escapeHtml(agent.name)}：</strong>${escapeHtml(reverseRel.impression)}</div>`
              : ''
          }
        </div>
      </div>`;
    })
    .join('');

  const view = document.getElementById('relationsView')!;
  view.innerHTML = `
    <div class="graph-box">
      <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
        ${edgeLines.join('')}
        ${nodeCircles}
      </svg>
    </div>
    <div class="rel-list">${relCardsHtml}</div>
  `;

  view.querySelectorAll<SVGGElement>('.graph-node').forEach((node) => {
    node.addEventListener('click', () => {
      const id = node.dataset.nodeId;
      if (id) {
        selectedAgentId = id;
        lastAgentPanelSig = '';
        lastRelationsSig = '';
        if (snapshot) renderHUD(snapshot);
      }
    });
  });
}

function renderRadioPanel(state: WorldSnapshot): void {
  const feed = document.getElementById('radioFeed')!;
  if (state.conversations.length === 0) {
    feed.innerHTML = `<div class="card" style="color:#94a3b8;font-size:12.5px;text-align:center;padding:24px">
      小镇居民正在各自前往目的地，相遇时将在此实时播报对话与好感变化...
    </div>`;
    return;
  }

  feed.innerHTML = state.conversations
    .map((c) => {
      const hasDelta = typeof c.affinityDelta === 'number';
      const deltaStr = hasDelta
        ? `<span class="delta-pill ${(c.affinityDelta ?? 0) >= 0 ? 'pos' : 'neg'}">❤️ 好感 ${
            (c.affinityDelta ?? 0) >= 0 ? `+${c.affinityDelta}` : c.affinityDelta
          }</span>`
        : '';
      const memStr =
        typeof c.retrievedCount === 'number'
          ? `<span>🧬 唤醒相关记忆 ${c.retrievedCount} 条</span>`
          : '';

      return `
    <div class="conv-card">
      <div class="conv-header">
        <div>
          <strong>${escapeHtml(c.participantNames[0])} & ${escapeHtml(c.participantNames[1])}</strong>
          <span style="color:#94a3b8"> @ ${escapeHtml(c.placeName)} (第${c.day}天 ${c.startTimeStr})</span>
        </div>
                <span class="tone-tag ${c.tone ?? 'warm'}">${toneLabel(c.tone)}</span>
        <span class="source-tag ${c.source}">${c.source === 'llm' ? '⚡ 本地 LLM' : '📝 规则模板'}</span>
      </div>
      ${
        c.turns.length === 0
          ? `<div style="font-size:12px;color:#94a3b8">💭 正在向量检索过往记忆并推理对话中...</div>`
          : c.turns
              .map(
                (t) =>
                  `<div class="conv-turn"><strong>${escapeHtml(t.speakerName)}：</strong>${escapeHtml(t.text)}</div>`
              )
              .join('')
      }
      ${
        hasDelta || memStr
          ? `<div class="conv-footer">${deltaStr}${memStr}${
              c.toneReasons && c.toneReasons.length
                ? `<span>🧠 基调成因：${escapeHtml(c.toneReasons.join('；'))}</span>`
                : ''
            }${
              c.impressionAToB ? `<span>✨ 新印象：${escapeHtml(c.impressionAToB)}</span>` : ''
            }</div>`
          : ''
      }
    </div>`;
    })
    .join('');
}

// ==================== 今日计划 ====================

interface PlanAgentView {
  agent: AgentState;
  plan: DailyPlan | null;
  generating: boolean;
  items: DailyPlanItem[];
  current?: DailyPlanItem;
  next?: DailyPlanItem;
  nowKey: string;
}

/** 组装今日计划视图数据；规划中 / 计划缺失 / 计划不是今天的，都视为“生成中”。 */
function buildPlanViews(state: WorldSnapshot): PlanAgentView[] {
  const planningIds = new Set(state.planningAgentIds ?? []);
  const minuteNow = state.minuteOfDay;
  return (state.agents ?? []).map((agent) => {
    const plan = agent.dailyPlan && agent.dailyPlan.day === state.day ? agent.dailyPlan : null;
    const items = (plan?.items ?? []).slice().sort((a, b) => a.startMinute - b.startMinute);
    const current = items.find((i) => i.startMinute <= minuteNow && minuteNow < i.endMinute);
    const next = items.find((i) => i.startMinute > minuteNow);
    const generating = planningIds.has(agent.id) || !plan || items.length === 0;
    const nowKey = generating
      ? 'generating'
      : current
      ? `cur:${current.id}`
      : next
      ? `next:${next.id}`
      : 'done';
    return { agent, plan, generating, items, current, next, nowKey };
  });
}

function planItemHtml(
  state: WorldSnapshot,
  item: DailyPlanItem,
  isCurrent: boolean,
  minuteNow: number
): string {
  const place = state.places.find((p) => p.id === item.placeId);
  const isPast = !isCurrent && (Number(item.endMinute) || 0) <= minuteNow;
  return `<div class="plan-item ${isCurrent ? 'current' : isPast ? 'past' : 'upcoming'}">
    <div class="plan-item-time"><span>${fmtMinute(item.startMinute)}</span><i>–</i><span>${fmtMinute(item.endMinute)}</span></div>
    <div class="plan-item-body">
      <div class="plan-item-main">
        <span class="plan-item-activity">${escapeHtml(item.emoji || '•')} ${escapeHtml(item.activity || '自由安排')}</span>
        ${isCurrent ? '<span class="now-pill">▶ 进行中</span>' : ''}
        ${planSourceHtml(item.source)}
      </div>
      <div class="plan-item-place">${place ? `${escapeHtml(place.icon)} ${escapeHtml(place.name)}` : '📍 小镇某处'}</div>
    </div>
  </div>`;
}

function planAgentCardHtml(state: WorldSnapshot, view: PlanAgentView): string {
  const { agent, plan, generating, items, current, next } = view;
  const goal = agent.goal;
  const goalTitle = goal?.title ? escapeHtml(goal.title) : '自由安排';
  const origin = generating
    ? `<span class="plan-origin generating">⏳ 生成中</span>`
    : planOriginHtml(plan, false);
  const head = `<div class="plan-agent-head">
    <div class="plan-agent-id">
      <div class="plan-avatar chibi-avatar">${renderChibiSvg(resolveAgentAppearance(agent), 34)}</div>
      <div class="plan-agent-title">
        <div class="plan-agent-name"><strong>${escapeHtml(agent.name)}</strong><span>${escapeHtml(agent.role)}</span></div>
        <div class="plan-agent-goal">🎯 ${goalTitle}</div>
      </div>
    </div>
    <div class="plan-agent-right">
      ${origin}
      <button type="button" class="mini-link-btn" data-open-agent="${escapeHtml(agent.id)}">档案 →</button>
    </div>
  </div>`;

  if (generating) {
    return `<div class="card plan-agent-card is-generating" data-plan-agent="${escapeHtml(agent.id)}">
      ${head}
      <div class="plan-generating">
        <span class="spinner" aria-hidden="true"></span>
        <div><strong>今日计划生成中…</strong></div>
      </div>
    </div>`;
  }

  const summary = plan?.summary ? `<div class="plan-summary">📝 ${escapeHtml(plan.summary)}</div>` : '';
  const nowItem = current ?? next;
  let nowHtml: string;
  if (nowItem) {
    const place = state.places.find((p) => p.id === nowItem.placeId);
    nowHtml = `<div class="plan-now ${current ? 'is-current' : ''}">
      <span class="plan-now-badge">${current ? '▶ 当前安排' : '⏭ 下一项'}</span>
      <span class="plan-now-time">${fmtMinute(nowItem.startMinute)}–${fmtMinute(nowItem.endMinute)}</span>
      <span class="plan-now-text">${escapeHtml(nowItem.emoji || '•')} ${escapeHtml(nowItem.activity || '自由安排')}</span>
      <span class="plan-now-place">@ ${place ? `${escapeHtml(place.icon)} ${escapeHtml(place.name)}` : '小镇某处'}</span>
    </div>`;
  } else {
    nowHtml = `<div class="plan-now is-done"><span class="plan-now-badge">🌙 今日安排已结束</span><span class="plan-now-text">今天的计划已经走完，接下来是自由休息时间。</span></div>`;
  }

  return `<div class="card plan-agent-card" data-plan-agent="${escapeHtml(agent.id)}">
    ${head}
    ${summary}
    ${nowHtml}
    <div class="plan-timeline">${items
      .map((item) => planItemHtml(state, item, current?.id === item.id, state.minuteOfDay))
      .join('')}</div>
  </div>`;
}

function renderPlanPanel(state: WorldSnapshot): void {
  const view = document.getElementById('planView');
  if (!view) return;

  const agents = state.agents ?? [];
  const planningIds = new Set(state.planningAgentIds ?? []);
  const today = state.day;
  const promises = state.promises ?? [];
  const views = buildPlanViews(state);

  const pendingCount = promises.filter((p) => p.status === 'pending').length;
  const todayCount = promises.filter((p) => (Number(p.day) || 0) === today).length;

  // 签名不含逐分钟时钟：只有当前/下一项切换、计划/约定/目标/居民变化时才重建。
  const sig = JSON.stringify({
    day: today,
    planning: [...planningIds].sort(),
    now: views.map((v) => v.nowKey),
    promises: promises.map((p) => [
      p.id,
      p.day,
      p.startMinute,
      p.endMinute,
      p.placeId,
      p.placeName,
      p.activity,
      p.status,
      p.makerId,
      p.makerName,
      p.partnerId,
      p.partnerName,
      p.resolvedTimeStr,
    ]),
    agents: views.map((v) => [
      v.agent.id,
      v.agent.name,
      v.agent.role,
      v.agent.emoji,
      v.agent.avatarColor,
      v.agent.goal ? [v.agent.goal.title, v.agent.goal.detail] : null,
      v.plan ? [v.plan.source, v.plan.summary, v.plan.generatedAt] : null,
      v.items.map((i) => [
        i.id,
        i.startMinute,
        i.endMinute,
        i.placeId,
        i.activity,
        i.emoji,
        i.source,
        i.reason,
        i.promiseId,
        i.messageId,
      ]),
    ]),
    places: state.places.map((p) => [p.id, p.name, p.icon]),
  });
  if (sig === lastPlanSig) return;
  lastPlanSig = sig;

  const sortedPromises = sortPromisesForBoard(promises, today);
  const maxPromises = 8;
  const shownPromises = sortedPromises.slice(0, maxPromises);
  const hiddenPromiseCount = sortedPromises.length - shownPromises.length;

  const llmCount = views.filter((v) => !v.generating && v.plan?.source === 'llm').length;
  const fallbackCount = views.filter((v) => !v.generating && v.plan?.source !== 'llm').length;
  const generatingCount = views.filter((v) => v.generating).length;

  const promisesHtml =
    shownPromises.length > 0
      ? `<div class="promise-list">${shownPromises.map((p) => promiseRowHtml(state, p, today)).join('')}</div>
         ${hiddenPromiseCount > 0 ? `<div class="promise-more">另有 ${hiddenPromiseCount} 条更早的约定已省略（今日与待赴约优先展示）。</div>` : ''}`
      : `<div class="promises-empty">🍃 今天还没有约定。<br/><span>居民在对话里许下的约定会出现在这里，并写进今日计划。</span></div>`;

  view.innerHTML = `
    <div class="plan-overview">
      <div class="plan-overview-top">
        <div class="plan-overview-title">📅 今日计划 <span class="plan-day-chip">第 ${today} 天</span></div>
        <div class="plan-overview-stats">
          <span class="plan-stat stat-llm" title="由本地 LLM 自主规划">⚡ LLM ${llmCount}</span>
          <span class="plan-stat stat-fallback" title="未连模型或校验失败时的规则兜底">📝 规则 ${fallbackCount}</span>
          <span class="plan-stat stat-generating" title="正在生成今日计划">⏳ 生成中 ${generatingCount}</span>
        </div>
      </div>
      <div class="plan-overview-sub">🎯 个人目标 → 居民自排日程 · 🤝 约定与 📣 传闻会改写这一天</div>
    </div>

    <div class="card promises-board">
      <div class="section-title">
        <span>🤝 今日约定</span>
        <span class="section-count">今日 ${todayCount} 条 · 待赴约 ${pendingCount} 条</span>
      </div>
      ${promisesHtml}
    </div>

    <div class="plan-cards">
      ${views.map((v) => planAgentCardHtml(state, v)).join('')}
    </div>
    ${agents.length === 0 ? `<div class="card empty-inline">还没有居民数据，等待小镇醒来…</div>` : ''}
  `;
}

// ==================== 传闻链 ====================

const RUMOR_KIND_META: Record<TownMessageKind, { label: string; cls: string; icon: string }> = {
  event: { label: '活动', cls: 'event', icon: '🎉' },
  rumor: { label: '流言', cls: 'rumor', icon: '🗣️' },
  notice: { label: '通知', cls: 'notice', icon: '📌' },
  incident: { label: '突发', cls: 'incident', icon: '⚠️' },
};

const RUMOR_SOURCE_META: Record<TownMessageSource, { label: string; cls: string; icon: string }> = {
  whisper: { label: '私语', cls: 'whisper', icon: '🤫' },
  post: { label: '张贴', cls: 'post', icon: '📜' },
  broadcast: { label: '全镇公告', cls: 'broadcast', icon: '📢' },
};

function rumorKindMeta(kind: string | undefined): { label: string; cls: string; icon: string } {
  return RUMOR_KIND_META[kind as TownMessageKind] ?? { label: '消息', cls: 'notice', icon: '📨' };
}

function rumorSourceMeta(source: string | undefined): { label: string; cls: string; icon: string } {
  return RUMOR_SOURCE_META[source as TownMessageSource] ?? { label: '消息', cls: 'broadcast', icon: '📨' };
}

/** 初始接收方式的说明；生僻/缺失值统一显示“初始知情”。 */
function viaLabel(via: MessageVia | string | undefined): string {
  switch (via) {
    case 'seed':
      return '🌱 初始知情 <em>seed</em>';
    case 'poster':
      return '📜 看到张贴 <em>poster</em>';
    case 'broadcast':
      return '📢 全镇公告 <em>broadcast</em>';
    case 'gossip':
      return '🗣️ 听人说起 <em>gossip</em>';
    default:
      return '👂 初始知情';
  }
}

function rumorPersonHtml(
  state: WorldSnapshot,
  agentId: string | undefined,
  fallbackName: string | undefined,
  extraCls = ''
): string {
  const a = agentId ? state.agents.find((x) => x.id === agentId) : undefined;
  const name = a?.name || fallbackName || '一位居民';
  return `<span class="person-chip ${extraCls}"><span class="mini-avatar chibi-avatar">${renderChibiSvg(resolveAgentAppearance(a), 18)}</span><span class="person-name">${escapeHtml(name)}</span></span>`;
}

function sortKnownBy(list: MessageKnownBy[]): MessageKnownBy[] {
  return list.slice().sort((a, b) => {
    const d = (Number(a.learnedDay) || 0) - (Number(b.learnedDay) || 0);
    if (d !== 0) return d;
    return String(a.learnedTimeStr ?? '').localeCompare(String(b.learnedTimeStr ?? ''));
  });
}

function uniqueKnownBy(list: MessageKnownBy[]): MessageKnownBy[] {
  const seen = new Set<string>();
  const out: MessageKnownBy[] = [];
  for (const k of list) {
    if (!k || !k.agentId || seen.has(k.agentId)) continue;
    seen.add(k.agentId);
    out.push(k);
  }
  return out;
}

/** 基于初始接收者与传播边，计算每位知情者处在第几“传”（初始=0，直接被传=1…）。 */
function computeHops(roots: MessageKnownBy[], edges: MessageSpreadEdge[]): Map<string, number> {
  const hops = new Map<string, number>();
  for (const r of roots) if (!hops.has(r.agentId)) hops.set(r.agentId, 0);
  const maxPasses = Math.max(2, edges.length + 1);
  for (let pass = 0; pass < maxPasses; pass++) {
    let changed = false;
    for (const e of edges) {
      const fromHop = hops.get(e.fromAgentId);
      if (fromHop === undefined) continue;
      const current = hops.get(e.toAgentId);
      if (current === undefined || fromHop + 1 < current) {
        hops.set(e.toAgentId, fromHop + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }
  for (const e of edges) {
    if (!hops.has(e.fromAgentId)) hops.set(e.fromAgentId, 0);
    if (!hops.has(e.toAgentId)) hops.set(e.toAgentId, (hops.get(e.fromAgentId) ?? 0) + 1);
  }
  return hops;
}

function rumorChainHtml(state: WorldSnapshot, m: TownMessage): string {
  const knownBy = m.knownBy ?? [];
  const sortedKnown = sortKnownBy(knownBy);
  const edges = (m.edges ?? []).slice().sort((a, b) => {
    const d = (Number(a.day) || 0) - (Number(b.day) || 0);
    if (d !== 0) return d;
    return String(a.timeStr ?? '').localeCompare(String(b.timeStr ?? ''));
  });
  const actions = (m.actions ?? []).slice().sort((a, b) => {
    const d = (Number(a.day) || 0) - (Number(b.day) || 0);
    if (d !== 0) return d;
    return String(a.timeStr ?? '').localeCompare(String(b.timeStr ?? ''));
  });

  // 初始接收者 = via 非 gossip 的知情者；若后端未标 via，则以“没有入边”的知情者兜底。
  const rootIds = new Set<string>();
  for (const k of sortedKnown) if (k.via !== 'gossip') rootIds.add(k.agentId);
  if (rootIds.size === 0) {
    const targets = new Set(edges.map((e) => e.toAgentId));
    for (const k of sortedKnown) if (!targets.has(k.agentId)) rootIds.add(k.agentId);
  }
  const roots = uniqueKnownBy(sortedKnown.filter((k) => rootIds.has(k.agentId)));
  const hops = computeHops(roots, edges);

  const rootHtml =
    roots.length > 0
      ? roots
          .map(
            (k) => `<div class="root-chip">
        ${rumorPersonHtml(state, k.agentId, k.agentName)}
        <span class="root-meta"><span class="via-tag">${viaLabel(k.via)}</span><span class="root-time">第${Number.isFinite(Number(k.learnedDay)) ? Number(k.learnedDay) : '?'}天 ${escapeHtml(k.learnedTimeStr || '')}</span></span>
      </div>`
          )
          .join('')
      : `<div class="chain-empty">还没有初始接收记录。</div>`;

  const edgeHtml = edges
    .map((e) => {
      const hop = hops.get(e.toAgentId);
      const hopTag =
        hop !== undefined && hop > 0 ? `第 ${hop} 传` : rootIds.has(e.toAgentId) ? '初始已知' : '口耳相传';
      return `<div class="chain-row">
        <div class="chain-when"><strong>${escapeHtml(e.timeStr || '--:--')}</strong><span>第${Number.isFinite(Number(e.day)) ? Number(e.day) : '?'}天</span></div>
        <div class="chain-rail"><span class="chain-node"></span></div>
        <div class="chain-body">
          <div class="flow-line">
            ${rumorPersonHtml(state, e.fromAgentId, e.fromAgentName)}
            <span class="flow-arrow" aria-hidden="true">→</span>
            ${rumorPersonHtml(state, e.toAgentId, e.toAgentName)}
            <span class="hop-tag">${hopTag}</span>
          </div>
        </div>
      </div>`;
    })
    .join('');

  const actionHtml = actions
    .map(
      (a) => `<div class="chain-row action-row">
        <div class="chain-when"><strong>${escapeHtml(a.timeStr || '--:--')}</strong><span>第${Number.isFinite(Number(a.day)) ? Number(a.day) : '?'}天</span></div>
        <div class="chain-rail"><span class="chain-node action"></span></div>
        <div class="chain-body">
          <div class="flow-line action-line">
            ${rumorPersonHtml(state, a.agentId, a.agentName)}
            <span class="action-sep">·</span>
            <span class="action-desc">${escapeHtml(a.description || '付诸行动')}</span>
          </div>
        </div>
      </div>`
    )
    .join('');

  const knownIds = new Set(knownBy.map((k) => k.agentId));
  const unaware = (state.agents ?? []).filter((a) => !knownIds.has(a.id));
  const unawareHtml =
    (state.agents ?? []).length > 0
      ? unaware.length > 0
        ? `<div class="chain-unaware"><span class="unaware-label">🫥 尚未知晓（${unaware.length} 人）：</span>${unaware
            .map((a) => `<span class="unaware-name">${escapeHtml(a.name)}</span>`)
            .join('')}</div>`
        : `<div class="chain-unaware all-known">🎉 全镇居民都已听说这条消息。</div>`
      : '';

  return `<div class="rumor-chain">
    <div class="chain-section">
      <div class="chain-heading">
        <span class="chain-num">1</span><span class="chain-title">初始接收</span>
        <span class="chain-count">${roots.length} 人</span><span class="chain-hint">石子落点</span>
      </div>
      <div class="chain-roots">${rootHtml}</div>
    </div>
    <div class="chain-link"><span class="chain-link-line"></span><span class="chain-link-text">偶遇闲聊 · 口耳相传</span><span class="chain-link-line"></span></div>
    <div class="chain-section">
      <div class="chain-heading">
        <span class="chain-num">2</span><span class="chain-title">传播链</span>
        <span class="chain-count">${edges.length} 次</span><span class="chain-hint">谁传给了谁</span>
      </div>
      ${edgeHtml || `<div class="chain-empty">还没有人把消息传给别人——等居民们偶遇聊起来。</div>`}
    </div>
    <div class="chain-link"><span class="chain-link-line"></span><span class="chain-link-text">听者有心 · 见诸行动</span><span class="chain-link-line"></span></div>
    <div class="chain-section">
      <div class="chain-heading">
        <span class="chain-num">3</span><span class="chain-title">居民行动</span>
        <span class="chain-count">${actions.length} 条</span><span class="chain-hint">听说之后做了什么</span>
      </div>
      ${actionHtml || `<div class="chain-empty">暂时还没有居民为此采取行动。</div>`}
    </div>
    ${unawareHtml}
  </div>`;
}

function rumorCardHtml(
  state: WorldSnapshot,
  m: TownMessage,
  expanded: boolean,
  totalAgents: number
): string {
  const kindMeta = rumorKindMeta(m.kind);
  const sourceMeta = rumorSourceMeta(m.source);
  const knownBy = m.knownBy ?? [];
  const knownCount = new Set(knownBy.map((k) => k.agentId)).size;
  const denom = Math.max(totalAgents, knownCount, 1);
  const pct = Math.min(100, Math.round((knownCount / denom) * 100));
  const edgesCount = (m.edges ?? []).length;
  const actionsCount = (m.actions ?? []).length;
  const isActive = m.status !== 'cold';
  const importance = Number.isFinite(Number(m.importance)) ? Number(m.importance) : 7;
  const createdDay = Number.isFinite(Number(m.createdAtDay)) ? Number(m.createdAtDay) : '?';
  const msgId = String(m.id ?? '');

  let targetText = '';
  if (m.source === 'whisper') {
    const name =
      m.targetAgentName || state.agents.find((a) => a.id === m.targetAgentId)?.name || '某位居民';
    targetText = `🤫 私语给 ${escapeHtml(name)}`;
  } else if (m.source === 'post') {
    const place = state.places.find((p) => p.id === m.targetPlaceId);
    const name = m.targetPlaceName || place?.name || '某处';
    targetText = `${escapeHtml(place?.icon || '📜')} 张贴于 ${escapeHtml(name)}`;
  } else {
    targetText = '📢 全镇公告';
  }

  return `<div class="rumor-card ${isActive ? 'active' : 'cold'} ${expanded ? 'expanded' : ''}" data-msg-id="${escapeHtml(msgId)}">
    <div class="rumor-top">
      <button type="button" class="rumor-title-btn" data-rumor-toggle aria-expanded="${expanded ? 'true' : 'false'}" title="点击展开 / 收起传播链">
        <span class="rumor-caret" aria-hidden="true">▾</span>
        <span class="rumor-title">${escapeHtml(m.title || '未命名消息')}</span>
      </button>
      <span class="rumor-status ${isActive ? 'active' : 'cold'}">${isActive ? '🟢 传播中' : '⚪ 已冷却'}</span>
    </div>
    <div class="rumor-badges">
      <span class="rumor-kind kind-${kindMeta.cls}">${kindMeta.icon} ${kindMeta.label}</span>
      <span class="rumor-source source-${sourceMeta.cls}">${sourceMeta.icon} ${sourceMeta.label}</span>
      <span class="rumor-importance" title="重要度 ${importance}/10">⭐ 重要度 ${importance}</span>
      <span class="rumor-target">${targetText}</span>
    </div>
    <div class="rumor-content">${escapeHtml(m.content || '')}</div>
    <div class="rumor-metrics">
      <div class="rumor-metrics-row">
        <span class="rumor-metric"><span class="metric-icon">👥</span> 已知 <strong>${knownCount}</strong><span class="metric-total">/${denom}</span></span>
        <span class="rumor-metric"><span class="metric-icon">🔁</span> 传播 <strong>${edgesCount}</strong> 次</span>
        <span class="rumor-metric"><span class="metric-icon">🎬</span> 行动 <strong>${actionsCount}</strong> 条</span>
      </div>
      <div class="rumor-meter" title="知晓度 ${pct}%"><div class="rumor-meter-fill" style="width:${pct}%"></div></div>
    </div>
    <div class="rumor-foot">
      <span class="rumor-time">🕒 第 ${createdDay} 天 ${escapeHtml(m.createdTimeStr || '--:--')} 投出</span>
      <span class="rumor-creator">${m.createdBy === 'system' ? '🤖 系统事件' : '🙋 玩家投石'}</span>
    </div>
    ${rumorChainHtml(state, m)}
    <button type="button" class="rumor-toggle-btn" data-rumor-toggle aria-expanded="${expanded ? 'true' : 'false'}">
      <span class="rumor-toggle-caret" aria-hidden="true">▾</span><span class="rumor-toggle-text">${expanded ? '收起传播链' : '展开传播链'}</span>
    </button>
  </div>`;
}

function renderRumorsPanel(state: WorldSnapshot): void {
  const view = document.getElementById('rumorsView');
  if (!view) return;

  const agents = state.agents ?? [];
  const messages = (state.messages ?? []).slice().sort((a, b) => {
    const dayDiff = (Number(b.createdAtDay) || 0) - (Number(a.createdAtDay) || 0);
    if (dayDiff !== 0) return dayDiff;
    return (Number(b.createdAtMinute) || 0) - (Number(a.createdAtMinute) || 0);
  });

  // 清理已消失消息的展开状态；最新一条默认展开（用户手动收起后不会被强制展开）。
  const ids = new Set(messages.map((m) => String(m.id)));
  for (const id of Array.from(expandedMessages)) if (!ids.has(id)) expandedMessages.delete(id);
  if (messages.length === 0) {
    lastLatestMessageId = null;
  } else {
    const latestId = String(messages[0].id);
    if (latestId !== lastLatestMessageId) {
      expandedMessages.add(latestId);
      lastLatestMessageId = latestId;
    }
  }

  const activeCount = messages.filter((m) => m.status !== 'cold').length;
  const coldCount = messages.length - activeCount;

  const sig = JSON.stringify({
    agents: agents.map((a) => [a.id, a.name, a.emoji, a.avatarColor]),
    places: state.places.map((p) => [p.id, p.name, p.icon]),
    messages: messages.map((m) => [
      m.id,
      m.title,
      m.content,
      m.kind,
      m.source,
      m.importance,
      m.status,
      m.createdBy,
      m.createdAtDay,
      m.createdAtMinute,
      m.createdTimeStr,
      m.targetAgentId,
      m.targetAgentName,
      m.targetPlaceId,
      m.targetPlaceName,
      (m.knownBy ?? []).map((k) => [
        k.agentId,
        k.agentName,
        k.via,
        k.learnedDay,
        k.learnedTimeStr,
        k.fromAgentId,
        k.fromAgentName,
      ]),
      (m.edges ?? []).map((e) => [
        e.fromAgentId,
        e.fromAgentName,
        e.toAgentId,
        e.toAgentName,
        e.day,
        e.timeStr,
      ]),
      (m.actions ?? []).map((a) => [a.agentId, a.agentName, a.description, a.day, a.timeStr]),
    ]),
  });
  if (sig === lastRumorsSig) return;
  lastRumorsSig = sig;

  const toolbar = `<div class="rumor-toolbar">
    <div class="rumor-toolbar-main">
      <div class="rumor-toolbar-title">📡 传闻 <span class="rumor-total">${activeCount} 传播中 · ${coldCount} 已冷却</span></div>
    </div>
    <button type="button" class="small-btn inject-cta" data-open-inject>📣 投石</button>
  </div>`;

  if (messages.length === 0) {
    view.innerHTML = `${toolbar}
      <div class="card rumors-empty">
        <div class="empty-emoji" aria-hidden="true">🪨</div>
        <div class="empty-title">暂无传闻</div>
        <button type="button" class="primary-btn inject-cta" data-open-inject>📣 投出一颗石子</button>
      </div>`;
    return;
  }

  view.innerHTML = `${toolbar}
    <div class="rumor-list">
      ${messages
        .map((m) => rumorCardHtml(state, m, expandedMessages.has(String(m.id)), agents.length))
        .join('')}
    </div>`;
}

// ==================== 2D Top-Down Canvas Renderer ====================

function drawWorld(): void {
  requestAnimationFrame(drawWorld);
  if (!snapshot) return;

  const state = snapshot;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  for (let y = 0; y < state.mapHeight; y++) {
    for (let x = 0; x < state.mapWidth; x++) {
      const tile = state.tiles[y][x];
      const px = x * TILE_SIZE;
      const py = y * TILE_SIZE;

      switch (tile) {
        case 'grass':
          ctx.fillStyle = (x + y) % 2 === 0 ? '#2b4c3f' : '#28473b';
          ctx.fillRect(px, py, TILE_SIZE, TILE_SIZE);
          break;
        case 'road':
          ctx.fillStyle = '#475569';
          ctx.fillRect(px, py, TILE_SIZE, TILE_SIZE);
          ctx.strokeStyle = 'rgba(255,255,255,0.05)';
          ctx.strokeRect(px + 0.5, py + 0.5, TILE_SIZE - 1, TILE_SIZE - 1);
          break;
        case 'plaza':
          ctx.fillStyle = (x + y) % 2 === 0 ? '#64748b' : '#5b6b82';
          ctx.fillRect(px, py, TILE_SIZE, TILE_SIZE);
          break;
        case 'water': {
          const pulse = Math.sin(Date.now() / 400 + x) * 12;
          ctx.fillStyle = `rgb(${20 + pulse}, 135, 210)`;
          ctx.fillRect(px, py, TILE_SIZE, TILE_SIZE);
          break;
        }
        case 'floor':
          ctx.fillStyle = '#e2d5c3';
          ctx.fillRect(px, py, TILE_SIZE, TILE_SIZE);
          ctx.strokeStyle = 'rgba(0,0,0,0.06)';
          ctx.strokeRect(px, py, TILE_SIZE, TILE_SIZE);
          break;
        case 'wall':
          ctx.fillStyle = '#334155';
          ctx.fillRect(px, py, TILE_SIZE, TILE_SIZE);
          break;
      }
    }
  }

  for (const place of state.places) {
    drawPlaceOverlay(place);
  }

  const selectedAgent = state.agents.find((a) => a.id === selectedAgentId);
  if (selectedAgent && selectedAgent.path.length > 0) {
    const vPos = visualPositions.get(selectedAgent.id) ?? {
      x: selectedAgent.x,
      y: selectedAgent.y,
    };
    ctx.save();
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.75)';
    ctx.lineWidth = 2.5;
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo((vPos.x + 0.5) * TILE_SIZE, (vPos.y + 0.5) * TILE_SIZE);
    for (const pt of selectedAgent.path) {
      ctx.lineTo((pt.x + 0.5) * TILE_SIZE, (pt.y + 0.5) * TILE_SIZE);
    }
    ctx.stroke();
    ctx.restore();
  }

  for (const a of state.agents) {
    const prev = visualPositions.get(a.id) ?? {
      x: a.x,
      y: a.y,
      facing: 0 as const,
      walkPhase: 0,
      walkStrength: 0,
    };
    const dx = a.x - prev.x;
    const dy = a.y - prev.y;
    const stepX = dx * 0.18;
    const stepY = dy * 0.18;
    const stepDist = Math.hypot(stepX, stepY);

    if (Math.abs(dx) > 0.02) {
      prev.facing = dx > 0 ? 1 : -1;
    }

    const actuallyMoving = stepDist > 0.004;
    if (actuallyMoving) {
      // Slow, natural step cadence driven by distance moved (capped so 8x doesn't buzz)
      prev.walkPhase = (prev.walkPhase + Math.min(0.095, 0.035 + stepDist * 2.4)) % (Math.PI * 2);
      prev.walkStrength = Math.min(1, prev.walkStrength + 0.12);
    } else {
      prev.walkStrength = Math.max(0, prev.walkStrength - 0.14);
    }
    prev.x += stepX;
    prev.y += stepY;
    visualPositions.set(a.id, prev);
  }

  const drawnConv = new Set<string>();
  for (const a of state.agents) {
    if (a.conversationId && !drawnConv.has(a.conversationId)) {
      drawnConv.add(a.conversationId);
      const partner = state.agents.find(
        (b) => b.id !== a.id && b.conversationId === a.conversationId
      );
      if (partner) {
        const pa = visualPositions.get(a.id)!;
        const pb = visualPositions.get(partner.id)!;
        ctx.save();
        ctx.strokeStyle = '#4ade80';
        ctx.lineWidth = 2.5;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo((pa.x + 0.5) * TILE_SIZE, (pa.y + 0.5) * TILE_SIZE);
        ctx.lineTo((pb.x + 0.5) * TILE_SIZE, (pb.y + 0.5) * TILE_SIZE);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  const period = getPeriodInfo(state.minuteOfDay);
  if (period.nightAlpha > 0) {
    ctx.fillStyle = period.tint;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (period.nightAlpha >= 0.12) {
      drawNightAtmosphere(state, period.nightAlpha);
    }
  }

  const isRaining = state.weather?.type === 'rainy';

  for (const a of state.agents) {
    const pos = visualPositions.get(a.id)!;
    const isOutdoors = !a.currentPlaceId || a.currentPlaceId === 'park';
    drawAgent(a, pos, a.id === selectedAgentId, isRaining && isOutdoors && a.status !== 'resting');
  }

  // Player visitor sprite
  if (state.visitor?.active) {
    const v = state.visitor;
    if (!visitorVisualPos) {
      visitorVisualPos = { x: v.x, y: v.y, facing: 0, walkPhase: 0, walkStrength: 0 };
    }
    const dx = v.x - visitorVisualPos.x;
    const dy = v.y - visitorVisualPos.y;
    const stepX = dx * 0.22;
    const stepY = dy * 0.22;
    const stepDist = Math.hypot(stepX, stepY);
    if (Math.abs(dx) > 0.02) visitorVisualPos.facing = dx > 0 ? 1 : -1;
    if (stepDist > 0.004) {
      visitorVisualPos.walkPhase = (visitorVisualPos.walkPhase + Math.min(0.095, 0.035 + stepDist * 2.4)) % (Math.PI * 2);
      visitorVisualPos.walkStrength = Math.min(1, visitorVisualPos.walkStrength + 0.14);
    } else {
      visitorVisualPos.walkStrength = Math.max(0, visitorVisualPos.walkStrength - 0.16);
    }
    visitorVisualPos.x += stepX;
    visitorVisualPos.y += stepY;

    const vOutdoors = !v.currentPlaceId || v.currentPlaceId === 'park';
    drawVisitorSprite(v, visitorVisualPos, isRaining && vOutdoors);
  } else {
    visitorVisualPos = null;
  }

  if (state.weather && state.weather.type !== 'sunny') {
    drawWeatherParticles(state.weather.type);
  }

  for (const a of state.agents) {
    if (a.bubbleText) {
      const pos = visualPositions.get(a.id)!;
      drawSpeechBubble(
        pos.x,
        pos.y,
        a.name,
        a.bubbleText,
        a.status === 'reflecting' ? '#c084fc' : a.avatarColor
      );
    }
  }
  if (state.visitor?.active && state.visitor.bubbleText && visitorVisualPos) {
    drawSpeechBubble(
      visitorVisualPos.x,
      visitorVisualPos.y,
      `⭐ ${state.visitor.name}`,
      state.visitor.bubbleText,
      '#38bdf8'
    );
  }
}

interface WeatherParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  phase: number;
}

let visitorVisualPos: VisualPos | null = null;
const weatherParticles: WeatherParticle[] = Array.from({ length: 58 }, () => ({
  x: Math.random() * 952,
  y: Math.random() * 612,
  vx: 0.6 + Math.random() * 1.1,
  vy: 1.5 + Math.random() * 3.5,
  size: 2 + Math.random() * 3,
  phase: Math.random() * Math.PI * 2,
}));

function drawNightAtmosphere(state: WorldSnapshot, alpha: number): void {
  const glowIntensity = Math.min(1, alpha * 2.4);
  ctx.save();
  // Warm building interior & window lights
  for (const place of state.places) {
    if (place.id === 'park') continue;
    const { x, y, w, h } = place.bounds;
    const cx = (x + w / 2) * TILE_SIZE;
    const cy = (y + h / 2) * TILE_SIZE;
    const grad = ctx.createRadialGradient(cx, cy, 8, cx, cy, Math.max(w, h) * TILE_SIZE * 0.55);
    grad.addColorStop(0, `rgba(253, 224, 71, ${(0.22 * glowIntensity).toFixed(3)})`);
    grad.addColorStop(1, 'rgba(253, 224, 71, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect((x - 1) * TILE_SIZE, (y - 1) * TILE_SIZE, (w + 2) * TILE_SIZE, (h + 2) * TILE_SIZE);

    // Glowing warm window panes on the bottom wall
    const wallY = (y + h - 1) * TILE_SIZE + 10;
    ctx.fillStyle = `rgba(254, 240, 138, ${(0.72 * glowIntensity).toFixed(3)})`;
    for (let wx = x + 1; wx < x + w - 1; wx++) {
      if (place.door && place.door.x === wx && place.door.y === y + h - 1) continue;
      ctx.fillRect(wx * TILE_SIZE + 10, wallY, 14, 9);
    }
  }

  // Street lamp glow pools at key avenue intersections
  const lamps = [
    [8.5, 6.5],
    [18.5, 6.5],
    [8.5, 11.5],
    [18.5, 11.5],
    [13.5, 8.5],
  ];
  for (const [lx, ly] of lamps) {
    const px = lx * TILE_SIZE;
    const py = ly * TILE_SIZE;
    const grad = ctx.createRadialGradient(px, py, 2, px, py, 46);
    grad.addColorStop(0, `rgba(251, 191, 36, ${(0.42 * glowIntensity).toFixed(3)})`);
    grad.addColorStop(1, 'rgba(251, 191, 36, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(px, py, 46, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawWeatherParticles(type: WeatherType): void {
  ctx.save();
  if (type === 'rainy') {
    ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = 'rgba(147, 197, 253, 0.55)';
    ctx.lineWidth = 1.3;
    for (const p of weatherParticles) {
      p.x -= p.vx * 1.4;
      p.y += p.vy * 2.2;
      if (p.y > canvas.height) {
        p.y = -10;
        p.x = Math.random() * canvas.width;
      }
      if (p.x < 0) p.x = canvas.width;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x - 4, p.y + 11);
      ctx.stroke();
    }
  } else if (type === 'breezy') {
    for (const p of weatherParticles) {
      p.phase += 0.04;
      p.x += p.vx * 0.9 + Math.sin(p.phase) * 0.4;
      p.y += p.vy * 0.35;
      if (p.x > canvas.width + 8) p.x = -8;
      if (p.y > canvas.height + 8) {
        p.y = -8;
        p.x = Math.random() * canvas.width;
      }
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.phase);
      ctx.fillStyle = p.size > 3.5 ? 'rgba(245, 158, 11, 0.78)' : 'rgba(234, 88, 12, 0.7)';
      ctx.beginPath();
      ctx.ellipse(0, 0, p.size + 1.5, p.size * 0.55, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  } else if (type === 'snowy') {
    ctx.fillStyle = 'rgba(226, 232, 240, 0.1)';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'rgba(248, 250, 252, 0.85)';
    for (const p of weatherParticles) {
      p.phase += 0.03;
      p.x += Math.sin(p.phase) * 0.45;
      p.y += p.vy * 0.35;
      if (p.y > canvas.height + 6) {
        p.y = -6;
        p.x = Math.random() * canvas.width;
      }
      ctx.beginPath();
      ctx.arc(p.x, p.y, Math.max(1.4, p.size * 0.65), 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

function drawUmbrella(cx: number, cy: number, color: string): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy - 12, 13, Math.PI, 0, false);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx, cy - 25);
  ctx.lineTo(cx, cy - 27);
  ctx.stroke();
  ctx.restore();
}

function drawVisitorSprite(
  visitor: WorldSnapshot['visitor'],
  pos: VisualPos,
  carryUmbrella: boolean
): void {
  const cx = (pos.x + 0.5) * TILE_SIZE;
  const baseCy = (pos.y + 0.5) * TILE_SIZE;
  const lift = -((1 - Math.cos(pos.walkPhase * 2)) * 0.55) * pos.walkStrength;
  const tilt = Math.sin(pos.walkPhase) * 0.055 * pos.walkStrength;
  const cy = baseCy + lift;

  ctx.save();
  // Golden dashed player ring
  ctx.beginPath();
  ctx.arc(cx, baseCy, 19, 0, Math.PI * 2);
  ctx.strokeStyle = '#fbbf24';
  ctx.lineWidth = 2.2;
  ctx.setLineDash([4, 3]);
  ctx.stroke();
  ctx.setLineDash([]);

  // Shadow
  ctx.beginPath();
  ctx.ellipse(cx, baseCy + 12, 10, 3.6, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(0,0,0,0.36)';
  ctx.fill();

  ctx.save();
  ctx.translate(cx, cy - 1);
  if (Math.abs(tilt) > 0.001) ctx.rotate(tilt);
  drawChibiCanvas(ctx, 0, 0, 31, visitor.appearance, { facing: pos.facing });
  ctx.restore();

  if (carryUmbrella) {
    drawUmbrella(cx, cy, '#38bdf8');
  }

  // Name plate
  const label = `⭐ ${visitor.name}`;
  ctx.font = '700 11px "Microsoft YaHei", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const nameW = ctx.measureText(label).width + 10;
  const labelY = baseCy + 15;
  ctx.fillStyle = 'rgba(14, 116, 144, 0.92)';
  roundRect(ctx, cx - nameW / 2, labelY, nameW, 15, 4);
  ctx.fill();
  ctx.fillStyle = '#fef08a';
  ctx.fillText(label, cx, labelY + 7.5);
  ctx.restore();
}

function drawPlaceOverlay(place: Place): void {
  const { x, y, w, h } = place.bounds;
  const px = x * TILE_SIZE;
  const py = y * TILE_SIZE;
  const pw = w * TILE_SIZE;
  const ph = h * TILE_SIZE;

  if (place.id !== 'park') {
    ctx.save();
    ctx.strokeStyle = place.color;
    ctx.lineWidth = 3;
    ctx.strokeRect(px + 2, py + 2, pw - 4, ph - 4);
    ctx.fillStyle = `${place.color}18`;
    ctx.fillRect(px + TILE_SIZE, py + TILE_SIZE, pw - TILE_SIZE * 2, ph - TILE_SIZE * 2);
    ctx.restore();
  }

  const label = `${place.icon} ${place.name}`;
  ctx.save();
  ctx.font = '600 12px "Microsoft YaHei", sans-serif';
  const textW = ctx.measureText(label).width;
  const pillW = textW + 14;
  const pillH = 20;
  const cx = px + pw / 2 - pillW / 2;
  const cy = py + 4;

  ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
  roundRect(ctx, cx, cy, pillW, pillH, 6);
  ctx.fill();
  ctx.strokeStyle = place.color;
  ctx.lineWidth = 1.2;
  ctx.stroke();

  ctx.fillStyle = '#f8fafc';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, cx + 7, cy + pillH / 2 + 0.5);
  ctx.restore();
}

function drawAgent(
  agent: AgentState,
  pos: VisualPos,
  isSelected: boolean,
  carryUmbrella = false
): void {
  const cx = (pos.x + 0.5) * TILE_SIZE;
  const baseCy = (pos.y + 0.5) * TILE_SIZE;
  // Gentle, natural stroll: tiny cushioned lift + subtle left-right sway
  const lift = -((1 - Math.cos(pos.walkPhase * 2)) * 0.55) * pos.walkStrength;
  const tilt = Math.sin(pos.walkPhase) * 0.055 * pos.walkStrength;
  const cy = baseCy + lift;
  const radius = 14;

  ctx.save();

  if (agent.status === 'reflecting') {
    ctx.beginPath();
    ctx.arc(cx, baseCy, radius + 5, 0, Math.PI * 2);
    ctx.strokeStyle = '#c084fc';
    ctx.lineWidth = 2.6;
    ctx.stroke();
  } else if (agent.status === 'conversing') {
    ctx.beginPath();
    ctx.arc(cx, baseCy, radius + 4, 0, Math.PI * 2);
    ctx.strokeStyle = '#4ade80';
    ctx.lineWidth = 2.2;
    ctx.stroke();
  } else if (isSelected) {
    ctx.beginPath();
    ctx.arc(cx, baseCy, radius + 4.5, 0, Math.PI * 2);
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2.4;
    ctx.stroke();
  }

  // Ground shadow (stays anchored smoothly on the tile)
  ctx.beginPath();
  ctx.ellipse(cx, baseCy + 12, 10, 3.6, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(0,0,0,0.36)';
  ctx.fill();

  // Parametric chibi sprite with subtle stroll sway
  ctx.save();
  ctx.translate(cx, cy - 1);
  if (Math.abs(tilt) > 0.001) ctx.rotate(tilt);
  drawChibiCanvas(ctx, 0, 0, 30, resolveAgentAppearance(agent), {
    facing: pos.facing,
    sleeping: agent.status === 'resting',
  });
  ctx.restore();

  if (carryUmbrella) {
    drawUmbrella(cx, cy, agent.avatarColor || '#38bdf8');
  }

  // Compact activity emoji badge at top-right
  const badgeEmoji = agent.status === 'reflecting' ? '🌙' : agent.activityEmoji || agent.emoji;
  if (badgeEmoji) {
    const bx = cx + 11;
    const by = cy - 11;
    ctx.beginPath();
    ctx.arc(bx, by, 7.2, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
    ctx.fill();
    ctx.strokeStyle =
      agent.status === 'conversing'
        ? '#4ade80'
        : agent.status === 'reflecting'
        ? '#c084fc'
        : 'rgba(255,255,255,0.45)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.font = '9px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(badgeEmoji, bx, by + 0.5);
  }

  // Name plate
  ctx.font = '600 11px "Microsoft YaHei", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const nameW = ctx.measureText(agent.name).width + 8;
  const labelY = (pos.y + 0.5) * TILE_SIZE + 15;
  ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
  roundRect(ctx, cx - nameW / 2, labelY, nameW, 14, 4);
  ctx.fill();

  ctx.fillStyle = '#f8fafc';
  ctx.fillText(agent.name, cx, labelY + 7.5);

  ctx.restore();
}

function drawSpeechBubble(
  gridX: number,
  gridY: number,
  speakerName: string,
  text: string,
  accentColor: string
): void {
  const cx = (gridX + 0.5) * TILE_SIZE;
  const topY = gridY * TILE_SIZE - 8;

  ctx.save();
  ctx.font = '12px "Microsoft YaHei", sans-serif';
  const fullText = `${speakerName}: ${text}`;
  const maxWidth = 220;

  const lines: string[] = [];
  let line = '';
  for (const ch of fullText) {
    if (ctx.measureText(line + ch).width > maxWidth) {
      lines.push(line);
      line = ch;
    } else {
      line += ch;
    }
  }
  if (line) lines.push(line);

  const lineHeight = 16;
  const contentW = Math.min(
    maxWidth,
    Math.max(...lines.map((l) => ctx.measureText(l).width))
  );
  const boxW = contentW + 16;
  const boxH = lines.length * lineHeight + 10;

  const bx = Math.max(6, Math.min(canvas.width - boxW - 6, cx - boxW / 2));
  const by = Math.max(6, topY - boxH);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
  ctx.shadowColor = 'rgba(0,0,0,0.3)';
  ctx.shadowBlur = 10;
  roundRect(ctx, bx, by, boxW, boxH, 8);
  ctx.fill();
  ctx.shadowBlur = 0;

  ctx.strokeStyle = accentColor;
  ctx.lineWidth = 1.8;
  ctx.stroke();

  ctx.fillStyle = '#0f172a';
  ctx.textBaseline = 'top';
  lines.forEach((l, idx) => {
    ctx.fillText(l, bx + 8, by + 5 + idx * lineHeight);
  });

  ctx.restore();
}

function roundRect(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

// ==================== UI Event Bindings ====================

canvas.addEventListener('click', (ev) => {
  if (!snapshot) return;
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  const mx = (ev.clientX - rect.left) * scaleX;
  const my = (ev.clientY - rect.top) * scaleY;

  for (const a of snapshot.agents) {
    const pos = visualPositions.get(a.id) ?? { x: a.x, y: a.y };
    const cx = (pos.x + 0.5) * TILE_SIZE;
    const cy = (pos.y + 0.5) * TILE_SIZE;
    if (Math.hypot(mx - cx, my - cy) <= 18) {
      selectAgent(a.id);
      return;
    }
  }

  // Click on visitor opens visitor hub; click on empty walkable tile moves visitor there
  if (snapshot.visitor?.active) {
    const vPos = visitorVisualPos ?? { x: snapshot.visitor.x, y: snapshot.visitor.y };
    const vcx = (vPos.x + 0.5) * TILE_SIZE;
    const vcy = (vPos.y + 0.5) * TILE_SIZE;
    if (Math.hypot(mx - vcx, my - vcy) <= 18) {
      openVisitorModal();
      return;
    }
    const gx = Math.floor(mx / TILE_SIZE);
    const gy = Math.floor(my / TILE_SIZE);
    if (gx >= 0 && gx < snapshot.mapWidth && gy >= 0 && gy < snapshot.mapHeight) {
      sendCommand({ type: 'move_visitor', x: gx, y: gy });
    }
  }
});

document.getElementById('btnPause')?.addEventListener('click', () => {
  sendCommand({ type: 'toggle_pause' });
});

document.getElementById('btnResetWorld')?.addEventListener('click', () => {
  if (confirm('确定要清空 SQLite 历史存档，将整个小镇重置回第 1 天 08:00 吗？')) {
    sendCommand({ type: 'reset_world' });
  }
});

document.querySelectorAll<HTMLButtonElement>('button[data-speed]').forEach((btn) => {
  btn.addEventListener('click', () => {
    sendCommand({ type: 'set_speed', speed: Number(btn.dataset.speed), paused: false });
  });
});

const TAB_CONFIG: Array<{ key: TabKey; btn: string; panel: string }> = [
  { key: 'agent', btn: 'tabAgent', panel: 'panelAgent' },
  { key: 'plan', btn: 'tabPlan', panel: 'panelPlan' },
  { key: 'rumors', btn: 'tabRumors', panel: 'panelRumors' },
  { key: 'relations', btn: 'tabRelations', panel: 'panelRelations' },
  { key: 'radio', btn: 'tabRadio', panel: 'panelRadio' },
];

function updateTabUI(): void {
  for (const t of TAB_CONFIG) {
    document.getElementById(t.btn)?.classList.toggle('active', activeTab === t.key);
    document.getElementById(t.panel)?.classList.toggle('hidden', activeTab !== t.key);
  }
}

function switchTab(tab: TabKey): void {
  activeTab = tab;
  updateTabUI();
  if (snapshot) renderHUD(snapshot);
}

for (const t of TAB_CONFIG) {
  document.getElementById(t.btn)?.addEventListener('click', () => switchTab(t.key));
}

// 新 tab 内的动态按钮用事件委托绑定在固定容器上，重建 innerHTML 也不会丢监听。
document.getElementById('agentDetail')?.addEventListener('click', (ev) => {
  const target = (ev.target as Element | null)?.closest?.<HTMLElement>('[data-goto-tab]');
  if (!target) return;
  const tab = target.dataset.gotoTab as TabKey | undefined;
  if (tab) switchTab(tab);
});

document.getElementById('planView')?.addEventListener('click', (ev) => {
  const target = (ev.target as Element | null)?.closest?.<HTMLElement>('[data-open-agent]');
  const agentId = target?.dataset.openAgent;
  if (!agentId) return;
  // 先切到档案 tab 再渲染一次，避免先重建计划面板。
  selectAgent(agentId, false);
  switchTab('agent');
});

document.getElementById('rumorsView')?.addEventListener('click', (ev) => {
  const targetEl = ev.target as Element | null;
  if (!targetEl) return;
  if (targetEl.closest('[data-open-inject]')) {
    openInjectModal();
    return;
  }
  const toggle = targetEl.closest<HTMLElement>('[data-rumor-toggle]');
  if (!toggle) return;
  const card = toggle.closest<HTMLElement>('.rumor-card');
  const msgId = card?.dataset.msgId;
  if (!card || !msgId) return;

  // 展开状态存 Set；这里只切换当前卡片的 DOM，不重建整条列表（保留滚动与“哪条展开”）。
  const nowExpanded = !expandedMessages.has(msgId);
  if (nowExpanded) expandedMessages.add(msgId);
  else expandedMessages.delete(msgId);
  card.classList.toggle('expanded', nowExpanded);
  card.querySelectorAll<HTMLElement>('[data-rumor-toggle]').forEach((el) => {
    el.setAttribute('aria-expanded', nowExpanded ? 'true' : 'false');
  });
  const label = card.querySelector<HTMLElement>('.rumor-toggle-text');
  if (label) label.textContent = nowExpanded ? '收起传播链' : '展开传播链';
});

// LLM Config Modal
const modal = document.getElementById('llmModal')!;
const inputBaseUrl = document.getElementById('inputBaseUrl') as HTMLInputElement;
const inputModel = document.getElementById('inputModel') as HTMLInputElement;
const inputNoThink = document.getElementById('inputNoThink') as HTMLInputElement;
const selectDetected = document.getElementById('selectDetectedModels') as HTMLSelectElement;

document.getElementById('btnOpenLLM')?.addEventListener('click', () => {
  if (snapshot) {
    inputBaseUrl.value = snapshot.llmConfig.baseUrl;
    inputModel.value = snapshot.llmConfig.model;
    inputNoThink.checked = snapshot.llmConfig.disableThinking;
  }
  modal.classList.remove('hidden');
});

document.getElementById('btnCloseLLM')?.addEventListener('click', () => {
  modal.classList.add('hidden');
});

document.getElementById('presetOllama')?.addEventListener('click', () => {
  inputBaseUrl.value = 'http://127.0.0.1:11434/v1';
  if (!inputModel.value) inputModel.value = 'qwen3:4b';
});

document.getElementById('presetLMStudio')?.addEventListener('click', () => {
  inputBaseUrl.value = 'http://127.0.0.1:1234/v1';
  if (!inputModel.value) inputModel.value = 'qwen/qwen3-4b';
});

selectDetected.addEventListener('change', () => {
  if (selectDetected.value) {
    inputModel.value = selectDetected.value;
  }
});

document.getElementById('btnProbeOnly')?.addEventListener('click', () => {
  sendCommand({ type: 'probe_llm' });
});

document.getElementById('btnSaveLLM')?.addEventListener('click', () => {
  sendCommand({
    type: 'update_llm_config',
    config: {
      baseUrl: inputBaseUrl.value.trim(),
      model: inputModel.value.trim(),
      disableThinking: inputNoThink.checked,
    },
  });
  modal.classList.add('hidden');
});

// ==================== 投石问路弹窗 ====================

interface InjectPreset {
  title: string;
  content: string;
  kind: TownMessageKind;
  importance: number;
  mode: TownMessageSource;
  placeId?: string;
  placeNameHint?: string;
}

const INJECT_PRESETS: Record<string, InjectPreset> = {
  market: {
    title: '秋季市集',
    content: '下周末银杏广场要举办秋季市集，欢迎大家来摆摊和品尝新品。',
    kind: 'event',
    importance: 8,
    mode: 'post',
    placeId: 'park',
    placeNameHint: '银杏',
  },
  blackout: {
    title: '工坊停电',
    content: '创客工坊突然停电了，设备全都停了，听说要等到今天下午才能恢复。',
    kind: 'incident',
    importance: 9,
    mode: 'post',
    placeId: 'studio',
    placeNameHint: '工坊',
  },
};

const injectModal = document.getElementById('injectModal') as HTMLElement;
const injectForm = document.getElementById('injectForm') as HTMLFormElement;
const injectTitleInput = document.getElementById('injectTitle') as HTMLInputElement;
const injectContentInput = document.getElementById('injectContent') as HTMLTextAreaElement;
const injectKindSelect = document.getElementById('injectKind') as HTMLSelectElement;
const injectImportanceInput = document.getElementById('injectImportance') as HTMLInputElement;
const injectImportanceValue = document.getElementById('injectImportanceValue') as HTMLElement;
const injectAgentField = document.getElementById('injectAgentField') as HTMLElement;
const injectPlaceField = document.getElementById('injectPlaceField') as HTMLElement;
const injectTargetAgent = document.getElementById('injectTargetAgent') as HTMLSelectElement;
const injectTargetPlace = document.getElementById('injectTargetPlace') as HTMLSelectElement;
const injectBroadcastHint = document.getElementById('injectBroadcastHint') as HTMLElement;
const injectError = document.getElementById('injectError') as HTMLElement;
const toastEl = document.getElementById('toast') as HTMLElement;

function currentInjectMode(): TownMessageSource {
  const checked = document.querySelector<HTMLInputElement>('input[name="injectMode"]:checked');
  const value = checked?.value;
  return value === 'whisper' || value === 'post' || value === 'broadcast' ? value : 'broadcast';
}

function updateInjectModeUI(): void {
  const mode = currentInjectMode();
  injectAgentField.classList.toggle('hidden', mode !== 'whisper');
  injectPlaceField.classList.toggle('hidden', mode !== 'post');
  injectBroadcastHint.classList.toggle('hidden', mode !== 'broadcast');
  // 用显式 class 标记当前选项，避免依赖 :has() 的样式失效。
  document.querySelectorAll<HTMLElement>('.inject-mode-option').forEach((label) => {
    const input = label.querySelector<HTMLInputElement>('input[type="radio"]');
    label.classList.toggle('selected', !!input && input.checked);
  });
}

function setInjectMode(mode: TownMessageSource): void {
  document.querySelectorAll<HTMLInputElement>('input[name="injectMode"]').forEach((radio) => {
    radio.checked = radio.value === mode;
  });
  updateInjectModeUI();
}

/** 每次打开弹窗时按最新 snapshot 刷新居民/地点下拉，并保留已选目标。 */
function syncInjectOptions(): void {
  const agents = snapshot?.agents ?? [];
  const places = snapshot?.places ?? [];
  const prevAgent = injectTargetAgent.value;
  const prevPlace = injectTargetPlace.value;
  injectTargetAgent.innerHTML =
    '<option value="">请选择要私语的居民…</option>' +
    agents
      .map(
        (a) =>
          `<option value="${escapeHtml(a.id)}">${escapeHtml(a.emoji || '🧑')} ${escapeHtml(a.name)} · ${escapeHtml(a.role)}</option>`
      )
      .join('');
  injectTargetPlace.innerHTML =
    '<option value="">请选择张贴地点…</option>' +
    places
      .map(
        (p) =>
          `<option value="${escapeHtml(p.id)}">${escapeHtml(p.icon || '📍')} ${escapeHtml(p.name)}</option>`
      )
      .join('');
  if (prevAgent && agents.some((a) => a.id === prevAgent)) injectTargetAgent.value = prevAgent;
  if (prevPlace && places.some((p) => p.id === prevPlace)) injectTargetPlace.value = prevPlace;
}

function clearInjectError(): void {
  injectError.classList.add('hidden');
  injectError.textContent = '';
}

function showInjectError(message: string): void {
  injectError.textContent = message;
  injectError.classList.remove('hidden');
}

function openInjectModal(): void {
  syncInjectOptions();
  updateInjectModeUI();
  clearInjectError();
  injectModal.classList.remove('hidden');
  window.setTimeout(() => {
    injectContentInput.focus();
  }, 30);
}

function closeInjectModal(): void {
  injectModal.classList.add('hidden');
}

let toastHideTimer: number | null = null;

function showToast(message: string): void {
  toastEl.textContent = message;
  toastEl.classList.remove('hidden');
  toastEl.classList.remove('show');
  void toastEl.offsetWidth; // 重启动画
  toastEl.classList.add('show');
  if (toastHideTimer !== null) window.clearTimeout(toastHideTimer);
  toastHideTimer = window.setTimeout(() => {
    toastEl.classList.remove('show');
    toastHideTimer = window.setTimeout(() => {
      if (!toastEl.classList.contains('show')) toastEl.classList.add('hidden');
      toastHideTimer = null;
    }, 260);
  }, 2600);
}

document.getElementById('btnOpenInject')?.addEventListener('click', openInjectModal);
document.getElementById('btnCloseInject')?.addEventListener('click', closeInjectModal);
document.getElementById('btnCancelInject')?.addEventListener('click', closeInjectModal);
injectModal.addEventListener('click', (ev) => {
  if (ev.target === injectModal) closeInjectModal();
});

document.querySelectorAll<HTMLInputElement>('input[name="injectMode"]').forEach((radio) => {
  radio.addEventListener('change', () => {
    updateInjectModeUI();
    clearInjectError();
  });
});

injectForm.addEventListener('input', () => clearInjectError());
injectImportanceInput.addEventListener('input', () => {
  injectImportanceValue.textContent = injectImportanceInput.value;
});

document.querySelectorAll<HTMLButtonElement>('[data-inject-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = INJECT_PRESETS[btn.dataset.injectPreset || ''];
    if (!preset) return;
    injectTitleInput.value = preset.title;
    injectContentInput.value = preset.content;
    injectKindSelect.value = preset.kind;
    injectImportanceInput.value = String(preset.importance);
    injectImportanceValue.textContent = String(preset.importance);
    setInjectMode(preset.mode);
    if (preset.mode === 'post') {
      let placeId = '';
      if (preset.placeId || preset.placeNameHint) {
        const found = (snapshot?.places ?? []).find(
          (p) => p.id === preset.placeId || (preset.placeNameHint ? p.name.includes(preset.placeNameHint) : false)
        );
        placeId = found?.id || '';
      }
      injectTargetPlace.value = placeId;
    } else if (preset.mode === 'whisper') {
      const first = snapshot?.agents?.[0];
      if (first && !injectTargetAgent.value) injectTargetAgent.value = first.id;
    }
    clearInjectError();
    injectContentInput.focus();
  });
});

injectForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  clearInjectError();

  const content = injectContentInput.value.trim();
  const title = injectTitleInput.value.trim();
  const mode = currentInjectMode();
  const kindValue = injectKindSelect.value;
  const kind: TownMessageKind =
    kindValue === 'event' || kindValue === 'rumor' || kindValue === 'notice' || kindValue === 'incident'
      ? kindValue
      : 'event';
  const importanceRaw = Number(injectImportanceInput.value);
  const importance = Number.isFinite(importanceRaw)
    ? Math.max(1, Math.min(10, Math.round(importanceRaw)))
    : 7;
  const targetAgentId = injectTargetAgent.value;
  const targetPlaceId = injectTargetPlace.value;
  const agents = snapshot?.agents ?? [];
  const places = snapshot?.places ?? [];

  if (!content) {
    showInjectError('✋ 请先写下消息内容，再投出石子。');
    injectContentInput.focus();
    return;
  }
  if (mode === 'whisper' && (!targetAgentId || !agents.some((a) => a.id === targetAgentId))) {
    showInjectError('✋ 私语需要指定一位居民，请选择私语对象。');
    injectTargetAgent.focus();
    return;
  }
  if (mode === 'post' && (!targetPlaceId || !places.some((p) => p.id === targetPlaceId))) {
    showInjectError('✋ 张贴需要指定一个地点，请选择张贴地点。');
    injectTargetPlace.focus();
    return;
  }
  if (!Number.isFinite(importanceRaw) || importanceRaw < 1 || importanceRaw > 10) {
    showInjectError('✋ 重要度需要在 1 到 10 之间。');
    injectImportanceInput.focus();
    return;
  }

  const contentChars = Array.from(content);
  const fallbackTitle = contentChars.slice(0, 14).join('') + (contentChars.length > 14 ? '…' : '');
  const cmd: InjectCommand = {
    type: 'inject_message',
    title: title || fallbackTitle,
    content,
    kind,
    mode,
    importance,
  };
  if (mode === 'whisper') cmd.targetAgentId = targetAgentId;
  if (mode === 'post') cmd.targetPlaceId = targetPlaceId;

  const sent = sendCommand(cmd);
  if (!sent) {
    showInjectError('📡 尚未连接到小镇服务，石子没能投出。请稍候片刻再试。');
    return;
  }

  closeInjectModal();
  switchTab('rumors');
  showToast('📣 石子已投出！静候涟漪在居民之间荡开…');
  injectTitleInput.value = '';
  injectContentInput.value = '';
  clearInjectError();
});

// ==================== 捏人 / 编辑形象弹窗 ====================

const charModal = document.getElementById('characterModal') as HTMLDivElement;
const charModalCard = document.getElementById('charModalCard') as HTMLDivElement;
const charModalTitle = document.getElementById('charModalTitle') as HTMLHeadingElement;
const charModalSub = document.getElementById('charModalSub') as HTMLDivElement;
const charForm = document.getElementById('charForm') as HTMLFormElement;
const charPreviewCanvas = document.getElementById('charPreviewCanvas') as HTMLCanvasElement;
const charPreviewCtx = charPreviewCanvas.getContext('2d')!;
const charCapHint = document.getElementById('charCapHint') as HTMLSpanElement;
const charFootHint = document.getElementById('charFootHint') as HTMLSpanElement;
const charSubmitBtn = document.getElementById('btnSubmitChar') as HTMLButtonElement;
const charErrorBox = document.getElementById('charError') as HTMLDivElement;

const charNameInput = document.getElementById('charName') as HTMLInputElement;
const charGenderSelect = document.getElementById('charGender') as HTMLSelectElement;
const charRoleInput = document.getElementById('charRole') as HTMLInputElement;
const charHomeSelect = document.getElementById('charHome') as HTMLSelectElement;
const charSchedulePresetSelect = document.getElementById('charSchedulePreset') as HTMLSelectElement;
const charScheduleHint = document.getElementById('charScheduleHint') as HTMLElement;
const charGoalTitleInput = document.getElementById('charGoalTitle') as HTMLInputElement;
const charTraitsInput = document.getElementById('charTraits') as HTMLInputElement;
const charSpeechStyleInput = document.getElementById('charSpeechStyle') as HTMLInputElement;
const charFlawInput = document.getElementById('charFlaw') as HTMLInputElement;
const charBioInput = document.getElementById('charBio') as HTMLTextAreaElement;

let charModalMode: 'create' | 'edit' | 'visitor' = 'create';
let editingAgentId: string | null = null;
let draftAppearance: AgentAppearance = { ...FALLBACK_APPEARANCE };
let inspirationCursor = 0;

function showCharError(msg: string): void {
  charErrorBox.textContent = msg;
  charErrorBox.classList.remove('hidden');
}

function clearCharError(): void {
  charErrorBox.textContent = '';
  charErrorBox.classList.add('hidden');
}

function renderCharPreview(): void {
  charPreviewCtx.clearRect(0, 0, charPreviewCanvas.width, charPreviewCanvas.height);
  drawChibiCanvas(charPreviewCtx, 78, 82, 134, draftAppearance, {
    bgColor: `${draftAppearance.outfitColor}2e`,
  });
}

function renderCharPickers(): void {
  const renderSwatches = (
    containerId: string,
    options: Array<{ value: string; label: string }>,
    current: string,
    onSelect: (val: string) => void
  ) => {
    const el = document.getElementById(containerId);
    if (!el) return;
    el.innerHTML = options
      .map(
        (opt) =>
          `<button type="button" class="swatch-btn ${opt.value.toLowerCase() === current.toLowerCase() ? 'active' : ''}" data-val="${escapeHtml(opt.value)}" title="${escapeHtml(opt.label)}" style="background:${escapeHtml(opt.value)}"></button>`
      )
      .join('');
    el.querySelectorAll<HTMLButtonElement>('.swatch-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = btn.dataset.val;
        if (!v) return;
        onSelect(v);
        renderCharPickers();
        renderCharPreview();
      });
    });
  };

  const renderOptions = <T extends string>(
    containerId: string,
    options: Array<{ value: T; label: string }>,
    current: T,
    onSelect: (val: T) => void
  ) => {
    const el = document.getElementById(containerId);
    if (!el) return;
    el.innerHTML = options
      .map(
        (opt) =>
          `<button type="button" class="opt-chip ${opt.value === current ? 'active' : ''}" data-val="${escapeHtml(opt.value)}">${escapeHtml(opt.label)}</button>`
      )
      .join('');
    el.querySelectorAll<HTMLButtonElement>('.opt-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = btn.dataset.val as T | undefined;
        if (!v) return;
        onSelect(v);
        renderCharPickers();
        renderCharPreview();
      });
    });
  };

  renderSwatches('pickerSkinTone', SKIN_TONES, draftAppearance.skinTone, (v) => {
    draftAppearance.skinTone = v;
  });
  renderOptions('pickerHairStyle', HAIR_STYLES, draftAppearance.hairStyle, (v) => {
    draftAppearance.hairStyle = v;
  });
  renderSwatches('pickerHairColor', HAIR_COLORS, draftAppearance.hairColor, (v) => {
    draftAppearance.hairColor = v;
  });
  renderOptions('pickerEyeStyle', EYE_STYLES, draftAppearance.eyeStyle, (v) => {
    draftAppearance.eyeStyle = v;
  });
  renderOptions('pickerOutfitStyle', OUTFIT_STYLES, draftAppearance.outfitStyle, (v) => {
    draftAppearance.outfitStyle = v;
  });
  renderSwatches('pickerOutfitColor', OUTFIT_COLORS, draftAppearance.outfitColor, (v) => {
    draftAppearance.outfitColor = v;
  });
  renderOptions('pickerAccessory', ACCESSORY_OPTIONS, draftAppearance.accessory, (v) => {
    draftAppearance.accessory = v;
  });
}

function populateCharFormOptions(): void {
  const homes = (snapshot?.places ?? []).filter((p) => p.category === 'home');
  const prevHome = charHomeSelect.value;
  charHomeSelect.innerHTML = homes
    .map((h) => `<option value="${escapeHtml(h.id)}">${escapeHtml(h.icon)} ${escapeHtml(h.name)}</option>`)
    .join('');
  if (prevHome && homes.some((h) => h.id === prevHome)) {
    charHomeSelect.value = prevHome;
  }

  const prevPreset = charSchedulePresetSelect.value;
  charSchedulePresetSelect.innerHTML = SCHEDULE_PRESETS.map(
    (p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}</option>`
  ).join('');
  if (prevPreset && SCHEDULE_PRESETS.some((p) => p.id === prevPreset)) {
    charSchedulePresetSelect.value = prevPreset;
  }
  updateSchedulePresetHint();
}

function updateSchedulePresetHint(): void {
  const found = SCHEDULE_PRESETS.find((p) => p.id === charSchedulePresetSelect.value) ?? SCHEDULE_PRESETS[0];
  charScheduleHint.textContent = found ? found.summary : '';
}

function applyPersonaInspiration(): void {
  const insp = PERSONA_INSPIRATIONS[inspirationCursor % PERSONA_INSPIRATIONS.length];
  inspirationCursor += 1;
  charNameInput.value = insp.name;
  charGenderSelect.value = insp.gender;
  charRoleInput.value = insp.role;
  charGoalTitleInput.value = insp.goalTitle;
  charTraitsInput.value = insp.traits.join(', ');
  charSpeechStyleInput.value = insp.speechStyle;
  charFlawInput.value = insp.flaw;
  charBioInput.value = insp.bio;
  charSchedulePresetSelect.value = insp.schedulePresetId;
  updateSchedulePresetHint();
  draftAppearance = randomAppearance();
  renderCharPickers();
  renderCharPreview();
  clearCharError();
}

function openCreateResidentModal(): void {
  const count = snapshot?.agents.length ?? 0;
  if (count >= MAX_RESIDENTS) {
    showToast(`🏘️ 当前已有 ${count}/${MAX_RESIDENTS} 位居民（8GB 显存单队列软上限），暂不再新增`);
    return;
  }

  charModalMode = 'create';
  editingAgentId = null;
  charModalCard.classList.remove('edit-mode');
  charModalTitle.textContent = '✨ 捏一位新居民';
  charModalSub.textContent = '定制 Q 版样貌与人设，立刻搬进小镇参与社交与自主规划';
  charSubmitBtn.textContent = '✨ 搬进小镇';
  charCapHint.textContent = `当前居民 ${count}/${MAX_RESIDENTS}`;
  charFootHint.textContent = '新居民会自动与邻居建立初始关系并参与每日自主规划';

  populateCharFormOptions();
  draftAppearance = randomAppearance();
  renderCharPickers();
  renderCharPreview();
  clearCharError();

  if (!charNameInput.value.trim()) {
    applyPersonaInspiration();
  }

  charModal.classList.remove('hidden');
  charNameInput.focus();
}

function openEditAppearanceModal(agent: AgentState): void {
  charModalMode = 'edit';
  editingAgentId = agent.id;
  charModalCard.classList.add('edit-mode');
  charModalTitle.textContent = `🎨 编辑形象 · ${agent.name}`;
  charModalSub.textContent = '修改后立即同步到地图小人、头像条、档案卡与关系网';
  charSubmitBtn.textContent = '💾 保存形象';
  charCapHint.textContent = agent.role;
  charFootHint.textContent = '仅更新外观与主色调，不影响记忆与社交关系';

  draftAppearance = resolveAgentAppearance(agent);
  renderCharPickers();
  renderCharPreview();
  clearCharError();
  charModal.classList.remove('hidden');
}

function closeCharModal(): void {
  charModal.classList.add('hidden');
  clearCharError();
}

document.getElementById('btnOpenCreator')?.addEventListener('click', openCreateResidentModal);
document.getElementById('btnCloseChar')?.addEventListener('click', closeCharModal);
document.getElementById('btnCancelChar')?.addEventListener('click', closeCharModal);
charModal.addEventListener('click', (ev) => {
  if (ev.target === charModal) closeCharModal();
});

document.getElementById('btnRandomAppearance')?.addEventListener('click', () => {
  draftAppearance = randomAppearance();
  renderCharPickers();
  renderCharPreview();
});

document.getElementById('btnRandomPersona')?.addEventListener('click', applyPersonaInspiration);
charSchedulePresetSelect.addEventListener('change', updateSchedulePresetHint);
charForm.addEventListener('input', () => clearCharError());

charForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  clearCharError();

  if (charModalMode === 'visitor') {
    const vName = snapshot?.visitor?.name || '旅人访客';
    const sent = snapshot?.visitor?.active
      ? sendCommand({
          type: 'update_visitor_profile',
          name: vName,
          appearance: { ...draftAppearance },
        })
      : sendCommand({
          type: 'spawn_visitor',
          name: vName,
          appearance: { ...draftAppearance },
        });
    if (!sent) {
      showCharError('📡 尚未连接到小镇服务，请稍候重试。');
      return;
    }
    closeCharModal();
    showToast(`🚶 访客「${vName}」已进入小镇！可用 WASD 或点击地图空地漫步`);
    if (pendingVisitorChatTargetId) {
      const targetId = pendingVisitorChatTargetId;
      pendingVisitorChatTargetId = null;
      visitorChatTargetId = targetId;
      openVisitorModal();
    }
    return;
  }

  if (charModalMode === 'edit') {
    if (!editingAgentId) return;
    const sent = sendCommand({
      type: 'update_agent_appearance',
      agentId: editingAgentId,
      appearance: { ...draftAppearance },
      avatarColor: draftAppearance.outfitColor,
    });
    if (!sent) {
      showCharError('📡 尚未连接到小镇服务，保存失败，请稍候重试。');
      return;
    }
    closeCharModal();
    showToast('🎨 居民形象已更新！');
    return;
  }

  // Create mode
  const count = snapshot?.agents.length ?? 0;
  if (count >= MAX_RESIDENTS) {
    showCharError(`✋ 已达到小镇人数上限（${MAX_RESIDENTS} 人），无法继续新增。`);
    return;
  }

  const name = charNameInput.value.trim();
  const role = charRoleInput.value.trim();
  if (!name) {
    showCharError('✋ 请先为新居民取一个名字。');
    charNameInput.focus();
    return;
  }
  if ((snapshot?.agents ?? []).some((a) => a.name === name)) {
    showCharError(`✋ 小镇里已经有一位叫「${name}」的居民了，换个名字吧。`);
    charNameInput.focus();
    return;
  }
  if (!role) {
    showCharError('✋ 请填写职业或身份（例如：植物标本师、胶片摄影师）。');
    charRoleInput.focus();
    return;
  }

  const traits = charTraitsInput.value
    .split(/[,，、\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 4);

  const genderVal = charGenderSelect.value as AgentGender;
  const sent = sendCommand({
    type: 'create_resident',
    resident: {
      name,
      gender: genderVal,
      role,
      bio: charBioInput.value.trim(),
      traits,
      speechStyle: charSpeechStyleInput.value.trim(),
      flaw: charFlawInput.value.trim(),
      homeId: charHomeSelect.value || 'home_oak',
      schedulePresetId: charSchedulePresetSelect.value || SCHEDULE_PRESETS[0].id,
      goalTitle: charGoalTitleInput.value.trim(),
      appearance: { ...draftAppearance },
    },
  });

  if (!sent) {
    showCharError('📡 尚未连接到小镇服务，创建失败，请稍候重试。');
    return;
  }

  pendingSelectNewResidentName = name;
  charNameInput.value = '';
  charRoleInput.value = '';
  charGoalTitleInput.value = '';
  charTraitsInput.value = '';
  charSpeechStyleInput.value = '';
  charFlawInput.value = '';
  charBioInput.value = '';
  closeCharModal();
  switchTab('agent');
  showToast(`✨ 欢迎新居民「${name}」搬进小镇！`);
});

// ==================== 天气切换、小镇日报与访客互动 ====================

const WEATHER_ORDER: WeatherType[] = ['sunny', 'rainy', 'breezy', 'snowy'];

document.getElementById('btnWeather')?.addEventListener('click', () => {
  const cur = snapshot?.weather?.type ?? 'sunny';
  const next = WEATHER_ORDER[(WEATHER_ORDER.indexOf(cur) + 1) % WEATHER_ORDER.length];
  sendCommand({ type: 'set_weather', weather: next });
});

// ---- 小镇日报 ----
const newsModal = document.getElementById('newspaperModal') as HTMLDivElement;
const newsIssueTabs = document.getElementById('newsIssueTabs') as HTMLDivElement;
const newsContent = document.getElementById('newsContent') as HTMLDivElement;
let selectedNewsDay: number | null = null;

function renderNewspaperModal(state: WorldSnapshot): void {
  const issues = state.newspapers ?? [];
  if (issues.length === 0) {
    newsIssueTabs.innerHTML = '';
    newsContent.innerHTML = `<div class="empty-inline" style="padding:24px;text-align:center">
      📰 还没有印制过日报。点击右上角「🔄 印制今日号外」，立刻汇总今日传闻、关系、约定与送礼高光！
    </div>`;
    return;
  }

  if (!selectedNewsDay || !issues.some((i) => i.day === selectedNewsDay)) {
    selectedNewsDay = issues[0].day;
  }
  const active: DailyNewspaper = issues.find((i) => i.day === selectedNewsDay) ?? issues[0];

  newsIssueTabs.innerHTML = issues
    .map(
      (i) =>
        `<button type="button" class="opt-chip ${i.day === active.day ? 'active' : ''}" data-news-day="${i.day}">第 ${i.day} 天刊</button>`
    )
    .join('');
  newsIssueTabs.querySelectorAll<HTMLButtonElement>('[data-news-day]').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedNewsDay = Number(btn.dataset.newsDay);
      if (snapshot) renderNewspaperModal(snapshot);
    });
  });

  newsContent.innerHTML = `
    <div class="news-masthead">
      <div class="news-kicker">
        <span>📅 纪事：第 ${active.day} 天</span>
        <span>${escapeHtml(active.weatherIcon)} ${escapeHtml(active.weatherLabel)} · 刊发于第 ${active.publishedDay} 天 ${escapeHtml(active.publishedTimeStr)}</span>
      </div>
      <h3 class="news-headline">${escapeHtml(active.headline)}</h3>
      <div class="news-subhead">${escapeHtml(active.subhead)}</div>
    </div>
    <div class="news-stats-bar">
      <span class="news-stat-pill">💬 对话 <strong>${active.stats.conversations}</strong></span>
      <span class="news-stat-pill">🤝 赴约 <strong>${active.stats.promisesKept}</strong></span>
      <span class="news-stat-pill">💔 爽约 <strong>${active.stats.promisesBroken}</strong></span>
      <span class="news-stat-pill">🎁 送礼 <strong>${active.stats.giftsExchanged}</strong></span>
      <span class="news-stat-pill">📡 活跃传闻 <strong>${active.stats.activeRumors}</strong></span>
    </div>
    <div class="news-highlights">
      ${active.highlights
        .map(
          (h) => `<div class="news-item">
          <div class="news-item-title">${escapeHtml(h.icon)} ${escapeHtml(h.title)}</div>
          <div class="news-item-detail">${escapeHtml(h.detail)}</div>
        </div>`
        )
        .join('')}
    </div>
  `;
}

function openNewspaperModal(): void {
  newsModal.classList.remove('hidden');
  if (snapshot && (snapshot.newspapers ?? []).length === 0) {
    sendCommand({ type: 'generate_newspaper' });
  }
  if (snapshot) renderNewspaperModal(snapshot);
}

document.getElementById('btnOpenNewspaper')?.addEventListener('click', openNewspaperModal);
document.getElementById('btnCloseNews')?.addEventListener('click', () => newsModal.classList.add('hidden'));
newsModal.addEventListener('click', (ev) => {
  if (ev.target === newsModal) newsModal.classList.add('hidden');
});
document.getElementById('btnRefreshNews')?.addEventListener('click', () => {
  sendCommand({ type: 'generate_newspaper' });
  showToast('📰 已印制最新一期《小镇日报》！');
});

// ---- 访客化身 & 亲自搭话 ----
const visitorModal = document.getElementById('visitorModal') as HTMLDivElement;
const visitorProfileBox = document.getElementById('visitorProfileBox') as HTMLDivElement;
const visitorBackpack = document.getElementById('visitorBackpack') as HTMLDivElement;
const visitorShop = document.getElementById('visitorShop') as HTMLDivElement;
const visitorChatTarget = document.getElementById('visitorChatTarget') as HTMLSelectElement;
const visitorAffinityBadge = document.getElementById('visitorAffinityBadge') as HTMLSpanElement;
const visitorChatLog = document.getElementById('visitorChatLog') as HTMLDivElement;
const visitorGiftSelect = document.getElementById('visitorGiftSelect') as HTMLSelectElement;
const visitorSpreadRumor = document.getElementById('visitorSpreadRumor') as HTMLInputElement;
const visitorChatInput = document.getElementById('visitorChatInput') as HTMLInputElement;
const visitorChatForm = document.getElementById('visitorChatForm') as HTMLFormElement;

let visitorChatTargetId = '';
let pendingVisitorChatTargetId: string | null = null;
let lastVisitorModalSig = '';

function openVisitorAppearanceModal(forChatAgentId?: string): void {
  pendingVisitorChatTargetId = forChatAgentId ?? null;
  charModalMode = 'visitor';
  editingAgentId = null;
  charModalCard.classList.add('edit-mode');
  const isEditing = Boolean(snapshot?.visitor?.active);
  charModalTitle.textContent = isEditing ? '🎨 调整访客形象' : '🚶 定制你的访客形象';
  charModalSub.textContent = '定制好 Q 版外观后即可走进小镇，点击空地或按 WASD 漫步并与居民聊天';
  charSubmitBtn.textContent = isEditing ? '💾 保存访客形象' : '🚶 走进小镇';
  charCapHint.textContent = `访客：${snapshot?.visitor?.name || '旅人访客'}`;
  charFootHint.textContent = '你可以随时在访客窗口中修改名字、买礼物或离开小镇';

  draftAppearance = normalizeAppearance(snapshot?.visitor?.appearance, FALLBACK_APPEARANCE);
  renderCharPickers();
  renderCharPreview();
  clearCharError();
  charModal.classList.remove('hidden');
}

function openVisitorChatForAgent(agentId: string): void {
  if (!snapshot?.visitor?.active) {
    openVisitorAppearanceModal(agentId);
    return;
  }
  visitorChatTargetId = agentId;
  openVisitorModal();
}

function openVisitorModal(): void {
  if (!snapshot?.visitor?.active) {
    openVisitorAppearanceModal();
    return;
  }
  if (!visitorChatTargetId || !snapshot.agents.some((a) => a.id === visitorChatTargetId)) {
    visitorChatTargetId = selectedAgentId || snapshot.agents[0]?.id || '';
  }
  lastVisitorModalSig = '';
  visitorModal.classList.remove('hidden');
  renderVisitorModal(snapshot);
  visitorChatInput.focus();
}

function renderVisitorModal(state: WorldSnapshot): void {
  const v = state.visitor;
  if (!v) return;

  if (!visitorChatTargetId || !state.agents.some((a) => a.id === visitorChatTargetId)) {
    visitorChatTargetId = state.agents[0]?.id || '';
  }

  const targetAgent = state.agents.find((a) => a.id === visitorChatTargetId);
  const chatHistory = (v.chats?.[visitorChatTargetId] ?? []);
  const sig = JSON.stringify({
    active: v.active,
    name: v.name,
    app: v.appearance,
    coins: v.coins,
    inv: v.inventory.map((i) => i.id),
    place: v.currentPlaceId,
    target: visitorChatTargetId,
    aff: v.affinities?.[visitorChatTargetId] ?? 55,
    chatting: v.chattingWithId,
    chatLen: chatHistory.length,
    chatLast: chatHistory[chatHistory.length - 1]?.id,
    agents: state.agents.map((a) => [a.id, a.name, a.currentPlaceId]),
  });
  if (sig === lastVisitorModalSig) return;
  lastVisitorModalSig = sig;

  const curPlace = state.places.find((p) => p.id === v.currentPlaceId);
  visitorProfileBox.innerHTML = `
    <div class="profile-avatar chibi-avatar">${renderChibiSvg(v.appearance, 46)}</div>
    <div class="visitor-profile-meta">
      <div class="visitor-profile-name">⭐ ${escapeHtml(v.name)} · <span style="color:#fbbf24">🪙 ${v.coins}</span></div>
      <div class="visitor-profile-sub">📍 ${curPlace ? `${escapeHtml(curPlace.icon)} ${escapeHtml(curPlace.name)}` : '小镇街道'} · WASD / 点击空地走动</div>
      <div class="visitor-profile-btns">
        <button type="button" id="btnEditVisitorLook" class="opt-chip">🎨 换装</button>
        <button type="button" id="btnRenameVisitor" class="opt-chip">✏️ 改名</button>
        <button type="button" id="btnLeaveTown" class="opt-chip">🚪 离开</button>
      </div>
    </div>
  `;

  document.getElementById('btnEditVisitorLook')?.addEventListener('click', () => {
    visitorModal.classList.add('hidden');
    openVisitorAppearanceModal();
  });
  document.getElementById('btnRenameVisitor')?.addEventListener('click', () => {
    const next = prompt('请输入新的访客称呼（最多 16 字）：', v.name);
    if (next && next.trim()) {
      sendCommand({ type: 'update_visitor_profile', name: next.trim().slice(0, 16) });
    }
  });
  document.getElementById('btnLeaveTown')?.addEventListener('click', () => {
    sendCommand({ type: 'despawn_visitor' });
    visitorModal.classList.add('hidden');
    showToast('👋 访客已暂时离开小镇，随时可再次进入');
  });

  // Backpack
  visitorBackpack.innerHTML =
    v.inventory.length > 0
      ? v.inventory
          .map(
            (i) =>
              `<span class="inv-chip">${escapeHtml(i.emoji)} ${escapeHtml(i.name)}</span>`
          )
          .join('')
      : `<span class="empty-inline">背包空空的，可在下方特产铺购买礼物</span>`;

  // Shop
  const full = v.inventory.length >= MAX_INVENTORY_SIZE;
  visitorShop.innerHTML = ITEM_CATALOG.map((cat) => {
    const canBuy = !full && v.coins >= cat.price;
    return `<div class="shop-row">
      <span>${escapeHtml(cat.emoji)} ${escapeHtml(cat.name)}</span>
      <button type="button" class="shop-buy-btn" data-buy-item="${escapeHtml(cat.itemId)}" ${canBuy ? '' : 'disabled'}>🪙 ${cat.price}</button>
    </div>`;
  }).join('');
  visitorShop.querySelectorAll<HTMLButtonElement>('[data-buy-item]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const itemId = btn.dataset.buyItem;
      if (itemId) sendCommand({ type: 'visitor_buy_item', itemId });
    });
  });

  // Target selector
  visitorChatTarget.innerHTML = state.agents
    .map((a) => {
      const p = state.places.find((x) => x.id === a.currentPlaceId);
      return `<option value="${escapeHtml(a.id)}" ${a.id === visitorChatTargetId ? 'selected' : ''}>${escapeHtml(a.name)}（${escapeHtml(p?.name || '街道')}）</option>`;
    })
    .join('');

  const aff = v.affinities?.[visitorChatTargetId] ?? 55;
  visitorAffinityBadge.textContent = `❤️ ${targetAgent?.name || '居民'}好感 ${aff}/100`;

  // Gift dropdown
  const prevGift = visitorGiftSelect.value;
  visitorGiftSelect.innerHTML =
    `<option value="">不送礼物</option>` +
    v.inventory
      .map(
        (i) =>
          `<option value="${escapeHtml(i.id)}">${escapeHtml(i.emoji)} ${escapeHtml(i.name)}</option>`
      )
      .join('');
  if (prevGift && v.inventory.some((i) => i.id === prevGift)) {
    visitorGiftSelect.value = prevGift;
  }

  // Chat log
  if (chatHistory.length === 0) {
    visitorChatLog.innerHTML = `<div class="empty-inline" style="margin:auto;text-align:center">
      💬 还没有和 ${escapeHtml(targetAgent?.name || '这位居民')} 聊过天。<br/>打个招呼，或者顺手送一份小礼物吧！
    </div>`;
  } else {
    visitorChatLog.innerHTML =
      chatHistory
        .map(
          (m) => `<div class="vchat-bubble ${m.sender}">
        <div class="vchat-meta">${escapeHtml(m.senderName)} · 第${m.day}天 ${escapeHtml(m.timeStr)}</div>
        ${m.giftItemName ? `<div class="vchat-gift-tag">🎁 附赠礼物：${escapeHtml(m.giftItemName)}</div>` : ''}
        <div>${escapeHtml(m.text)}</div>
      </div>`
        )
        .join('') +
      (v.chattingWithId === visitorChatTargetId
        ? `<div class="vchat-bubble agent"><em>💭 ${escapeHtml(targetAgent?.name || '居民')} 正在思考回复…</em></div>`
        : '');
    visitorChatLog.scrollTop = visitorChatLog.scrollHeight;
  }
}

document.getElementById('btnOpenVisitor')?.addEventListener('click', openVisitorModal);
document.getElementById('btnCloseVisitor')?.addEventListener('click', () => visitorModal.classList.add('hidden'));
visitorModal.addEventListener('click', (ev) => {
  if (ev.target === visitorModal) visitorModal.classList.add('hidden');
});

visitorChatTarget.addEventListener('change', () => {
  visitorChatTargetId = visitorChatTarget.value;
  lastVisitorModalSig = '';
  if (snapshot) renderVisitorModal(snapshot);
});

visitorChatForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const text = visitorChatInput.value.trim();
  if (!text || !visitorChatTargetId) return;
  const giftItemId = visitorGiftSelect.value || undefined;
  const spreadAsRumor = visitorSpreadRumor.checked;
  const sent = sendCommand({
    type: 'visitor_chat',
    agentId: visitorChatTargetId,
    text,
    giftItemId,
    spreadAsRumor,
  });
  if (!sent) {
    showToast('📡 尚未连接到小镇服务，请稍候再试');
    return;
  }
  visitorChatInput.value = '';
  visitorGiftSelect.value = '';
  visitorSpreadRumor.checked = false;
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    if (!visitorModal.classList.contains('hidden')) {
      visitorModal.classList.add('hidden');
      return;
    }
    if (!newsModal.classList.contains('hidden')) {
      newsModal.classList.add('hidden');
      return;
    }
    if (!charModal.classList.contains('hidden')) {
      closeCharModal();
      return;
    }
    if (!injectModal.classList.contains('hidden')) {
      closeInjectModal();
      return;
    }
    if (!modal.classList.contains('hidden')) modal.classList.add('hidden');
    return;
  }

  // WASD / Arrow key movement for active visitor when no input or modal is active
  if (!snapshot?.visitor?.active) return;
  const tag = (document.activeElement?.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (
    !visitorModal.classList.contains('hidden') ||
    !newsModal.classList.contains('hidden') ||
    !charModal.classList.contains('hidden') ||
    !injectModal.classList.contains('hidden') ||
    !modal.classList.contains('hidden')
  ) {
    return;
  }

  let dx = 0;
  let dy = 0;
  if (ev.key === 'w' || ev.key === 'W' || ev.key === 'ArrowUp') dy = -1;
  else if (ev.key === 's' || ev.key === 'S' || ev.key === 'ArrowDown') dy = 1;
  else if (ev.key === 'a' || ev.key === 'A' || ev.key === 'ArrowLeft') dx = -1;
  else if (ev.key === 'd' || ev.key === 'D' || ev.key === 'ArrowRight') dx = 1;
  if (dx !== 0 || dy !== 0) {
    ev.preventDefault();
    sendCommand({ type: 'step_visitor', dx, dy });
  }
});

updateTabUI();
updateInjectModeUI();
connectWS();
requestAnimationFrame(drawWorld);
