import type {
  AgentState,
  ClientCommand,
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
  WorldSnapshot,
} from '../sim/types.js';

const TILE_SIZE = 34;

interface VisualPos {
  x: number;
  y: number;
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

function connectWS(): void {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data) as { type: string; data: WorldSnapshot };
    if (msg.type === 'snapshot') {
      snapshot = msg.data;
      if (!snapshot.agents.some((a) => a.id === selectedAgentId) && snapshot.agents[0]) {
        selectedAgentId = snapshot.agents[0].id;
      }
      for (const a of snapshot.agents) {
        if (!visualPositions.has(a.id)) {
          visualPositions.set(a.id, { x: a.x, y: a.y });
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

  const btnPause = document.getElementById('btnPause') as HTMLButtonElement;
  btnPause.textContent = state.paused ? '▶ 继续' : '⏸ 暂停';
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
    const embTag = llm.embeddingReady ? ' + 🧬向量' : '';
    const lat = llm.lastLatencyMs ? ` · ${llm.lastLatencyMs}ms` : '';
    label.textContent = `${llm.activeModel}${embTag}${lat}`;
  } else {
    label.textContent = '规则降级预览 (点击连接本地模型)';
  }
  meta.textContent = `队列 ${llm.queueLength + (llm.busy ? 1 : 0)}`;

  const dbStats = document.getElementById('dbStatsText');
  if (dbStats && state.persistence) {
    const p = state.persistence;
    dbStats.textContent = `记忆 ${p.totalMemories} (🧬${p.embeddedMemories} · 🌙${p.totalReflections}) · 对话 ${p.totalConversations}`;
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

function renderAgentStrip(state: WorldSnapshot): void {
  const strip = document.getElementById('agentStrip')!;
  strip.innerHTML = state.agents
    .map(
      (a) => `
    <button class="agent-chip ${a.id === selectedAgentId ? 'selected' : ''}" data-agent-id="${escapeHtml(a.id)}">
      <div class="chip-avatar" style="background:${escapeHtml(a.avatarColor || '#475569')}">${escapeHtml(a.emoji || '🧑')}</div>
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

/** 四条状态条：精力 / 饱腹 / 社交欲 / 心情；压力保留为小字数值。 */
function moodBarsHtml(agent: AgentState): string {
  const mood = readMood(agent);
  const rows = MOOD_BAR_META.map((meta) => {
    const val = Math.round(mood[meta.key]);
    return `<div class="mood-row" title="${escapeHtml(meta.label)} ${val} / 100 · ${escapeHtml(meta.hint)}">
      <span class="mood-name">${meta.icon} ${escapeHtml(meta.label)}</span>
      <span class="mood-track"><span class="mood-fill mood-${meta.cls}" style="width:${val}%"></span></span>
      <span class="mood-val">${val}</span>
    </div>`;
  }).join('');
  const stress = Math.round(mood.stress);
  const stressColor = stress >= 60 ? '#f87171' : stress >= 40 ? '#fbbf24' : '#94a3b8';
  const stressHint = stress >= 60 ? '紧绷，容易烦躁' : stress >= 40 ? '有些紧张' : '还算松弛';
  return `<div class="mood-bars">${rows}</div>
    <div class="stress-line">😣 压力 <strong style="color:${stressColor}">${stress}</strong><span class="stress-max"> / 100</span><span class="stress-hint">（${stressHint}）</span></div>`;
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

  const container = document.getElementById('agentDetail')!;
  container.innerHTML = `
    <div class="card">
      <div class="profile-head">
        <div class="profile-avatar" style="background:${escapeHtml(agent.avatarColor || '#475569')}">${escapeHtml(agent.emoji)}</div>
        <div class="profile-title">
          <h3>${escapeHtml(agent.name)} · <small style="font-weight:400;color:#94a3b8">${statusLabel(agent.status)}</small></h3>
          <span>${escapeHtml(agent.role)}</span> <span class="gender-pill gender-${escapeHtml(agent.gender || 'unspecified')}">${escapeHtml(genderLabel(agent.gender))}</span>
        </div>
      </div>
      <div class="traits-row">
        ${(agent.traits ?? []).map((t) => `<span class="trait-tag">${escapeHtml(t)}</span>`).join('')}
      </div>
      <p class="bio-text">${escapeHtml(agent.bio)}</p>
      <div class="speech-style-line">🗣️ 口癖风格：${escapeHtml(agent.speechStyle)}</div>
      <div class="status-line">
        <div>📍 当前位置：<strong>${curPlace ? `${escapeHtml(curPlace.icon)} ${escapeHtml(curPlace.name)}` : '小镇街道'}</strong>
          ${targetPlace && targetPlace.id !== curPlace?.id ? ` → 前往 <strong>${escapeHtml(targetPlace.name)}</strong>` : ''}
        </div>
        <div>${escapeHtml(agent.activityEmoji || '✨')} 当前行动：<strong>${escapeHtml(agent.currentActivity)}</strong></div>
        <div>⚠️ 缺点：${escapeHtml(agent.flaw)}</div>
      </div>
      <div class="mood-panel">
        <div class="mood-panel-head"><span>🌡️ 身心状态</span><span class="mood-panel-hint">每 tick 平滑变化 · 0–100</span></div>
        ${moodBarsHtml(agent)}
      </div>
    </div>

    <div class="card goal-card">
      <div class="section-title"><span>🎯 个人目标</span><span class="section-note">长期牵引 · 会写进今日计划</span></div>
      ${
        goal
          ? `<div class="goal-title">${escapeHtml(goal.title || '未命名目标')}</div>
             ${goal.detail ? `<div class="goal-detail">${escapeHtml(goal.detail)}</div>` : ''}`
          : `<div class="empty-inline">尚未设定个人目标，居民会先按基础作息生活。</div>`
      }
    </div>

    <div class="card plan-brief-card">
      <div class="section-title">
        <span>📅 今日计划 ${planOriginHtml(todayPlan, planGenerating)}</span>
        <button type="button" class="mini-link-btn" data-goto-tab="plan">查看今日计划 →</button>
      </div>
      ${!planGenerating && todayPlan?.summary ? `<div class="plan-summary">📝 ${escapeHtml(todayPlan.summary)}</div>` : ''}
      ${briefHtml}
      <div class="plan-brief-foot">💡 今日计划由目标、约定与传闻生成；下方“每日作息表”为兜底的基础作息。</div>
    </div>

    <div class="card promises-card">
      <div class="section-title">
        <span>🤝 约定</span>
        <span class="section-note">${pendingMine > 0 ? `${pendingMine} 条待赴约` : myPromises.length > 0 ? '今日已了结' : '暂无约定'}</span>
      </div>
      ${
        myPromises.length > 0
          ? `<div class="promise-list">${myPromises.map((p) => promiseRowHtml(state, p, today)).join('')}</div>`
          : `<div class="empty-inline">🍃 暂无涉及 ${escapeHtml(agent.name)} 的待赴约定。</div>`
      }
    </div>

    <div class="card">
      <div class="section-title">
        <span>✨ 上帝干预 & 认知触发</span>
        <button id="btnTriggerReflection" class="small-btn purple" title="立即汇总该角色今日记忆与人际关系，提炼高阶反思洞察">🌙 立即深度反思</button>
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
        <input id="cmdActivityInput" type="text" placeholder="行动理由 (如: 去探讨游戏美术)" />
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
              return `<option value="${escapeHtml(other.id)}">与 ${escapeHtml(other.name)} (${rel ? `${escapeHtml(rel.relationLabel)} · 好感${Number(rel.affinity) || 0}` : escapeHtml(other.role)})</option>`;
            })
            .join('')}
        </select>
        <button id="btnTriggerChat" class="small-btn secondary">💬 立即发起对话</button>
      </div>
    </div>

    <div class="card">
      <div class="section-title">
        <span>🧠 长期记忆与反思流 (近 ${agent.memories.length} 条)</span>
        <span style="font-weight:400;font-size:11px">🧬 语义检索 + 每日22:20自动反思</span>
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

    <div class="card">
      <div class="section-title"><span>🕰️ 每日作息表 <small>（基础作息）</small></span><span class="section-note">未规划时段的兜底安排</span></div>
      <div class="schedule-list">
        ${agent.schedule
          .map((s) => {
            const isCur = currentHour >= s.startHour && currentHour < s.endHour;
            const pl = state.places.find((p) => p.id === s.placeId);
            return `<div class="schedule-row ${isCur ? 'current' : ''}">
              <span>${String(s.startHour).padStart(2, '0')}:00-${String(s.endHour).padStart(2, '0')}:00</span>
              <span>${escapeHtml(s.emoji)} ${pl ? escapeHtml(pl.name) : ''} · ${escapeHtml((s.activity || '').slice(0, 13))}</span>
            </div>`;
          })
          .join('')}
      </div>
    </div>
  `;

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
      return `
      <g class="graph-node" data-node-id="${n.agent.id}" style="cursor:pointer">
        ${isSel ? `<circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="23" fill="none" stroke="#38bdf8" stroke-width="2.5" />` : ''}
        <circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="18" fill="${n.agent.avatarColor}" stroke="#fff" stroke-width="1.8" />
        <text x="${n.x.toFixed(1)}" y="${(n.y + 4).toFixed(1)}" text-anchor="middle" font-size="14">${n.agent.emoji}</text>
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
            <span class="chip-avatar" style="width:22px;height:22px;font-size:12px;background:${partner?.avatarColor || '#475569'}">${partner?.emoji || '👤'}</span>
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
      <div style="width:100%;display:flex;justify-content:space-between;font-size:11.5px;color:#94a3b8;padding:2px 6px">
        <span>当前聚焦：<strong style="color:#f8fafc">${escapeHtml(agent.name)}</strong> 的人际网</span>
        <span>点击节点可切换居民</span>
      </div>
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
  const refs: string[] = [];
  if (item.promiseId) {
    refs.push(`<span class="plan-ref">🤝 约定 #${escapeHtml(String(item.promiseId))}</span>`);
  }
  if (item.messageId) {
    refs.push(`<span class="plan-ref">📣 消息 #${escapeHtml(String(item.messageId))}</span>`);
  }
  return `<div class="plan-item ${isCurrent ? 'current' : isPast ? 'past' : 'upcoming'}">
    <div class="plan-item-time"><span>${fmtMinute(item.startMinute)}</span><i>–</i><span>${fmtMinute(item.endMinute)}</span></div>
    <div class="plan-item-body">
      <div class="plan-item-main">
        <span class="plan-item-activity">${escapeHtml(item.emoji || '•')} ${escapeHtml(item.activity || '自由安排')}</span>
        ${isCurrent ? '<span class="now-pill">▶ 进行中</span>' : ''}
        ${planSourceHtml(item.source)}
      </div>
      <div class="plan-item-place">${place ? `${escapeHtml(place.icon)} ${escapeHtml(place.name)}` : '📍 小镇某处'}</div>
      <div class="plan-item-reason"><span class="reason-icon">💭</span> ${escapeHtml(item.reason || '按今日计划行动')}${refs.length ? ' ' + refs.join(' ') : ''}</div>
    </div>
  </div>`;
}

function planAgentCardHtml(state: WorldSnapshot, view: PlanAgentView): string {
  const { agent, plan, generating, items, current, next } = view;
  const goal = agent.goal;
  const goalTitle = goal?.title ? escapeHtml(goal.title) : '尚未设定个人目标';
  const goalDetail = goal?.detail ? escapeHtml(goal.detail) : '';
  const origin = generating
    ? `<span class="plan-origin generating">⏳ 生成中</span>`
    : planOriginHtml(plan, false);
  const head = `<div class="plan-agent-head">
    <div class="plan-agent-id">
      <div class="plan-avatar" style="background:${escapeHtml(agent.avatarColor || '#475569')}">${escapeHtml(agent.emoji || '🧑')}</div>
      <div class="plan-agent-title">
        <div class="plan-agent-name"><strong>${escapeHtml(agent.name)}</strong><span>${escapeHtml(agent.role)}</span></div>
        <div class="plan-agent-goal"${goalDetail ? ` title="${goalDetail}"` : ''}>🎯 ${goalTitle}</div>
      </div>
    </div>
    <div class="plan-agent-right">
      ${origin}
      <button type="button" class="mini-link-btn" data-open-agent="${escapeHtml(agent.id)}" title="查看 ${escapeHtml(agent.name)} 的档案">档案 →</button>
    </div>
  </div>`;

  if (generating) {
    return `<div class="card plan-agent-card is-generating" data-plan-agent="${escapeHtml(agent.id)}">
      ${head}
      <div class="plan-generating">
        <span class="spinner" aria-hidden="true"></span>
        <div>
          <strong>今日计划生成中…</strong>
          <span>正在结合「${goalTitle}」、今日约定与已知传闻安排一天，稍候会自动刷新。</span>
        </div>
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
  const emoji = a?.emoji || '👤';
  const color = a?.avatarColor || '#475569';
  return `<span class="person-chip ${extraCls}"><span class="mini-avatar" style="background:${escapeHtml(color)}">${escapeHtml(emoji)}</span><span class="person-name">${escapeHtml(name)}</span></span>`;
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
      <div class="rumor-toolbar-title">📡 传闻链 <span class="rumor-total">共 ${messages.length} 条</span></div>
      <div class="rumor-toolbar-sub">🟢 传播中 ${activeCount} · ⚪ 已冷却 ${coldCount} · 一颗石子能荡开几圈涟漪？</div>
    </div>
    <button type="button" class="small-btn inject-cta" data-open-inject>📣 投石问路</button>
  </div>`;

  if (messages.length === 0) {
    view.innerHTML = `${toolbar}
      <div class="card rumors-empty">
        <div class="empty-emoji" aria-hidden="true">🪨</div>
        <div class="empty-title">小镇的湖面还很平静</div>
        <div class="empty-desc">还没有消息在居民之间流传。<br/>投一颗石子试试：一场秋季市集、一则流言，或一场突发停电。</div>
        <button type="button" class="primary-btn inject-cta" data-open-inject>📣 投出第一颗石子</button>
        <div class="empty-hint">投出后会自动回到这里，实时看到“一传十”的传播链。</div>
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
    const prev = visualPositions.get(a.id) ?? { x: a.x, y: a.y };
    prev.x += (a.x - prev.x) * 0.22;
    prev.y += (a.y - prev.y) * 0.22;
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
  }

  for (const a of state.agents) {
    const pos = visualPositions.get(a.id)!;
    drawAgent(a, pos, a.id === selectedAgentId);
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

function drawAgent(agent: AgentState, pos: VisualPos, isSelected: boolean): void {
  const cx = (pos.x + 0.5) * TILE_SIZE;
  const cy = (pos.y + 0.5) * TILE_SIZE;
  const radius = 12;

  ctx.save();

  if (agent.status === 'reflecting') {
    ctx.beginPath();
    ctx.arc(cx, cy, radius + 6, 0, Math.PI * 2);
    ctx.strokeStyle = '#c084fc';
    ctx.lineWidth = 2.8;
    ctx.stroke();
  } else if (isSelected) {
    ctx.beginPath();
    ctx.arc(cx, cy, radius + 5, 0, Math.PI * 2);
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.ellipse(cx, cy + radius - 1, radius * 0.85, 4, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = agent.avatarColor;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle =
    agent.status === 'conversing'
      ? '#4ade80'
      : agent.status === 'reflecting'
      ? '#c084fc'
      : '#ffffff';
  ctx.stroke();

  ctx.font = '13px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(
    agent.status === 'reflecting' ? '🌙' : agent.activityEmoji || agent.emoji,
    cx,
    cy + 0.5
  );

  ctx.font = '600 11px "Microsoft YaHei", sans-serif';
  const nameW = ctx.measureText(agent.name).width + 8;
  ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
  roundRect(ctx, cx - nameW / 2, cy + radius + 2, nameW, 15, 4);
  ctx.fill();

  ctx.fillStyle = '#f8fafc';
  ctx.fillText(agent.name, cx, cy + radius + 9.5);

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

document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  if (!injectModal.classList.contains('hidden')) {
    closeInjectModal();
    return;
  }
  if (!modal.classList.contains('hidden')) modal.classList.add('hidden');
});

updateTabUI();
updateInjectModeUI();
connectWS();
requestAnimationFrame(drawWorld);
