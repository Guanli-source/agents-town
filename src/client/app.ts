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
import { CRAFTSMAN_ID, FURNITURE_LABEL_ZH } from '../sim/builder.js';
import {
  isAgentNearVisitor,
  ITEM_CATALOG,
  MAX_INVENTORY_SIZE,
  VISITOR_INTERACT_RADIUS,
} from '../sim/economy.js';
import { isIndoorPlace, objectBlocksDoorway } from '../sim/furniture.js';
import { InteriorRoomModal } from './interiorModal.js';
import type {
  AgentAppearance,
  AgentGender,
  AgentState,
  BulletinKind,
  BulletinPost,
  ClientCommand,
  ConstructionProject,
  ConstructionVoteVia,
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
  SeasonType,
  TownMessage,
  TownMessageKind,
  TownMessageSource,
  WeatherType,
  WorldSnapshot,
} from '../sim/types.js';
import { TownAudioEngine } from './audio.js';
import { buildChibiSvgInner, drawChibiCanvas, renderChibiSvg } from './avatar.js';
import {
  clampCameraTarget,
  createDefaultCamera,
  drawCachedStaticWorld,
  drawConstructionSites,
  drawDoorAnimations,
  drawPlazaBulletinBoard,
  focusBoundsCamera,
  focusPlaceCamera,
  FurnitureAnchor,
  getMinZoomForWorld,
  getPlazaBoardTile,
  isPointOnPlazaBoard,
  MapCamera,
  resetCamera,
  resolveFurnitureAnchor,
  screenToWorld,
  stepCamera,
  WORLD_LOGICAL_H,
  WORLD_LOGICAL_W,
} from './mapRenderer.js';

const TILE_SIZE = 34;

interface VisualPos {
  x: number;
  y: number;
  facing: -1 | 0 | 1;
  walkPhase: number;
  walkStrength: number;
}

type InspectorScope = 'public' | 'personal';
type PublicTabKey = 'radio' | 'rumors' | 'relations' | 'build';
type PersonalTabKey = 'overview' | 'schedule' | 'memory';
type TabKey = 'agent' | PublicTabKey;
type InjectCommand = Extract<ClientCommand, { type: 'inject_message' }>;

let snapshot: WorldSnapshot | null = null;
let selectedAgentId: string | null = null;
let lastPersonalAgentId: string = 'linxia';
let activeScope: InspectorScope = 'public';
let activePublicTab: PublicTabKey = 'radio';
let activePersonalTab: PersonalTabKey = 'overview';
let ws: WebSocket | null = null;

const camera: MapCamera = createDefaultCamera();
const audio = new TownAudioEngine();
let canvasDpr = 1;
let lastSeenConvId = '';
let lastSeenGiftId = '';
let lastRoomCardSig = '';
let lastBuildSig = '';
let lastStripSig = '';
let lastFrameMs = performance.now();
let lastZoomText = '';
let lastFollowActive: boolean | null = null;
let lastMapSizeKey = '';
let lastMinimapDrawAt = 0;
const zoomReadoutEl = document.getElementById('zoomReadout');
const btnFollowEl = document.getElementById('btnFollowAgent');

function currentWorldSize(): { worldW: number; worldH: number } {
  return {
    worldW: (snapshot?.mapWidth ?? 28) * TILE_SIZE,
    worldH: (snapshot?.mapHeight ?? 18) * TILE_SIZE,
  };
}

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
          lastPersonalAgentId = created.id;
          lastAgentPanelSig = '';
          lastRelationsSig = '';
          pendingSelectNewResidentName = null;
        }
      }
      if (selectedAgentId && !snapshot.agents.some((a) => a.id === selectedAgentId)) {
        selectedAgentId = null;
      }
      if (!snapshot.agents.some((a) => a.id === lastPersonalAgentId) && snapshot.agents[0]) {
        lastPersonalAgentId = snapshot.agents[0].id;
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

function getPeriodInfo(
  minuteOfDay: number,
  season: SeasonType = 'autumn'
): { icon: string; nightAlpha: number; tint: string } {
  const h = minuteOfDay / 60;
  // Seasonal daylight length: summer days stay bright longer; winter gets dark earlier
  const dawnStart = season === 'summer' ? 5 : season === 'winter' ? 7 : 6;
  const dayStart = season === 'summer' ? 8 : season === 'winter' ? 9.5 : 9;
  const duskStart = season === 'summer' ? 19 : season === 'winter' ? 16 : 17.5;
  const nightStart = season === 'summer' ? 21 : season === 'winter' ? 18 : 19.5;

  if (h >= dawnStart && h < dayStart) {
    return { icon: '🌅', nightAlpha: 0.06, tint: 'rgba(251, 191, 36, 0.07)' };
  }
  if (h >= dayStart && h < duskStart) {
    return { icon: '☀️', nightAlpha: 0, tint: 'rgba(0,0,0,0)' };
  }
  if (h >= duskStart && h < nightStart) {
    return { icon: '🌇', nightAlpha: 0.14, tint: 'rgba(249, 115, 22, 0.14)' };
  }
  return { icon: '🌙', nightAlpha: 0.36, tint: 'rgba(15, 23, 42, 0.38)' };
}

function renderHUD(state: WorldSnapshot): void {
  const seasonType = state.season?.type ?? 'autumn';
  const period = getPeriodInfo(state.minuteOfDay, seasonType);
  (document.getElementById('periodIcon') as HTMLElement).textContent = period.icon;
  (document.getElementById('dayText') as HTMLElement).textContent = `第 ${state.day} 天`;
  (document.getElementById('timeText') as HTMLElement).textContent = state.timeStr;

  const btnSeason = document.getElementById('btnSeason') as HTMLButtonElement | null;
  if (btnSeason && state.season) {
    btnSeason.textContent = `${state.season.icon} ${state.season.label}`;
    btnSeason.title = `第 ${state.season.year} 年 · ${state.season.label}季第 ${state.season.dayInSeason}/${state.season.daysPerSeason} 天（点击可切换季节）`;
  }

  const btnWeather = document.getElementById('btnWeather') as HTMLButtonElement | null;
  if (btnWeather && state.weather) {
    btnWeather.textContent = `${state.weather.icon} ${state.weather.label}`;
    btnWeather.title = `${state.weather.description}（点击可切换天气）`;
    audio.setWeather(state.weather.type);
  }
  audio.setAmbience(seasonType, period.nightAlpha >= 0.3);

  // Trigger subtle sound cues on fresh conversations or gifts
  const topConvId = state.conversations?.[0]?.id ?? '';
  if (lastSeenConvId && topConvId && topConvId !== lastSeenConvId) {
    audio.playCue(state.conversations[0].isGroup ? 'celebrate' : 'chat');
  }
  if (topConvId) lastSeenConvId = topConvId;

  const topGiftId = state.recentGifts?.[0]?.id ?? '';
  if (lastSeenGiftId && topGiftId && topGiftId !== lastSeenGiftId) {
    audio.playCue('gift');
  }
  if (topGiftId) lastSeenGiftId = topGiftId;

  renderRoomDetailCard(state);
  renderVisitorPromptBar(state);

  // Trigger door open/close animations whenever a resident crosses a cottage doorway!
  const nowDoorMs = performance.now();
  for (const a of state.agents) {
    const prevP = lastAgentPlaceIds.get(a.id);
    const curP = a.currentPlaceId ?? null;
    if (prevP !== undefined && prevP !== curP) {
      if (prevP) {
        const exited = state.places.find((p) => p.id === prevP);
        if (exited && isIndoorPlace(exited)) doorAnimStartMs.set(exited.id, nowDoorMs);
      }
      if (curP) {
        const entered = state.places.find((p) => p.id === curP);
        if (entered && isIndoorPlace(entered)) doorAnimStartMs.set(entered.id, nowDoorMs);
      }
    }
    lastAgentPlaceIds.set(a.id, curP);
  }

  // Auto-open the spacious 10x8 interior view (and animate door!) when the visitor walks inside an indoor cottage!
  if (state.visitor?.active) {
    const curVP = state.visitor.currentPlaceId ?? null;
    if (lastSeenVisitorPlaceId !== undefined && lastSeenVisitorPlaceId !== curVP) {
      if (lastSeenVisitorPlaceId) {
        const exited = state.places.find((p) => p.id === lastSeenVisitorPlaceId);
        if (exited && isIndoorPlace(exited)) doorAnimStartMs.set(exited.id, nowDoorMs);
      }
      if (curVP) {
        const entered = state.places.find((p) => p.id === curVP);
        if (entered && isIndoorPlace(entered)) {
          doorAnimStartMs.set(entered.id, nowDoorMs);
          selectedPlaceId = entered.id;
          interiorModal.open(entered.id);
        }
      }
    }
    lastSeenVisitorPlaceId = curVP;
  } else {
    lastSeenVisitorPlaceId = undefined;
  }

  interiorModal.render();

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
  if (!bulletinModal.classList.contains('hidden')) {
    renderBulletinModal(state);
  }
  if (!bulletinZoomModal.classList.contains('hidden')) {
    renderBulletinZoom(state);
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
  const curAgent = selectedAgentId
    ? state.agents.find((a) => a.id === selectedAgentId) ?? null
    : null;
  const scopeNameEl = document.getElementById('scopeAgentName');
  if (scopeNameEl) scopeNameEl.textContent = curAgent ? curAgent.name : '未选中';
  const memBadge = document.getElementById('memCountBadge');
  if (memBadge) memBadge.textContent = curAgent ? String(curAgent.memories.length) : '0';

  (document.getElementById('convCountBadge') as HTMLElement).textContent = String(
    state.conversations.length
  );
  const messageBadge = document.getElementById('messageCountBadge');
  if (messageBadge) messageBadge.textContent = String((state.messages ?? []).length);
  const buildBadge = document.getElementById('buildCountBadge');
  if (buildBadge) {
    const activeProjects = (state.projects ?? []).filter(
      (p) => p.status === 'voting' || p.status === 'building'
    ).length;
    buildBadge.textContent = String(
      activeProjects > 0
        ? activeProjects
        : (state.projects ?? []).filter((p) => p.status === 'completed').length
    );
  }

  if (activeScope === 'personal') {
    renderSelectedAgentPanel(state);
  } else {
    switch (activePublicTab) {
      case 'radio':
        renderRadioPanel(state);
        break;
      case 'rumors':
        renderRumorsPanel(state);
        break;
      case 'relations':
        renderRelationsPanel(state);
        break;
      case 'build':
        renderBuildPanel(state);
        break;
    }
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

  const stripSig = JSON.stringify({
    sel: selectedAgentId,
    agents: state.agents.map((a) => [a.id, a.name, a.appearance]),
  });
  if (stripSig === lastStripSig) return;
  lastStripSig = stripSig;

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
      if (id) selectAgent(id, true, true);
    });
  });
}

/** 切换当前居民；openPersonal=true 时自动切到「居民个人」域。 */
function selectAgent(id: string, rerender = true, openPersonal = false): void {
  selectedAgentId = id;
  lastPersonalAgentId = id;
  selectedPlaceId = null;
  if (camera.focusedPlaceId) {
    camera.focusedPlaceId = null;
  }
  if (camera.followAgentId) {
    camera.followAgentId = id;
  }
  if (openPersonal) {
    activeScope = 'personal';
    updateTabUI();
  }
  lastAgentPanelSig = '';
  lastRelationsSig = '';
  if (rerender && snapshot) renderHUD(snapshot);
}

/** 取消所有地图选中状态（居民与房间均不选中）。 */
function clearAllSelections(): boolean {
  const hadAny = Boolean(
    selectedAgentId || selectedPlaceId || camera.focusedPlaceId || camera.followAgentId
  );
  if (!hadAny) return false;
  selectedAgentId = null;
  selectedPlaceId = null;
  camera.focusedPlaceId = null;
  camera.followAgentId = null;
  lastAgentPanelSig = '';
  lastStripSig = '';
  lastRoomCardSig = '';
  if (snapshot) renderHUD(snapshot);
  return true;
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
  const agent = selectedAgentId ? state.agents.find((a) => a.id === selectedAgentId) : null;
  if (!agent) {
    if (lastAgentPanelSig === '__none__') return;
    lastAgentPanelSig = '__none__';
    const emptyCard = `<div class="card" style="text-align:center;padding:28px 16px;color:#94a3b8;font-size:12.5px">
      👆 当前未选中居民<br/><span style="font-size:11.5px;color:#64748b">点击地图上任意居民或左侧头像查看个人档案</span>
    </div>`;
    const overviewEl = document.getElementById('personalOverview');
    const scheduleEl = document.getElementById('personalSchedule');
    const memoryEl = document.getElementById('personalMemory');
    if (overviewEl) overviewEl.innerHTML = emptyCard;
    if (scheduleEl) scheduleEl.innerHTML = emptyCard;
    if (memoryEl) memoryEl.innerHTML = emptyCard;
    return;
  }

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
    goal: goal ? [goal.title, goal.detail, goal.progress ?? 0, goal.completedCount ?? 0] : null,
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

  const goalPct = Math.max(0, Math.min(100, Math.round(goal?.progress ?? 0)));
  const goalMilestones = (goal?.milestones && goal.milestones.length >= 2)
    ? goal.milestones
    : ['筹备构思', '中期打磨', '落地分享'];
  const goalCompleted = goal?.completedCount ?? 0;

  const overviewEl = document.getElementById('personalOverview')!;
  overviewEl.innerHTML = `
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
        <div class="goal-progress-block">
          <div class="goal-progress-head">
            <span>🎯 <strong>${goalTitle}</strong>${goalCompleted > 0 ? ` <small style="color:#fbbf24">🏆×${goalCompleted}</small>` : ''}</span>
            <span class="goal-pct">${goalPct}%</span>
          </div>
          <div class="goal-track"><div class="goal-fill" style="width:${goalPct}%"></div></div>
          <div class="goal-milestones">
            ${goalMilestones
              .map((ms, idx) => {
                const threshold = idx === 0 ? 0 : idx === 1 ? 34 : 67;
                const reached = goalPct >= threshold;
                return `<span class="goal-ms ${reached ? 'reached' : ''}">${reached ? '●' : '○'} ${escapeHtml(ms)}</span>`;
              })
              .join('')}
          </div>
        </div>
        <div class="inline-plan-link">
          <span>📅 ${escapeHtml(nowPlanHint)}${pendingMine > 0 ? ` · 🤝 ${pendingMine} 约定` : ''}</span>
          <button type="button" class="mini-link-btn" data-personal-tab="schedule">计划 →</button>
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
  `;

  // 专属记忆子页
  const memoryEl = document.getElementById('personalMemory')!;
  memoryEl.innerHTML = `
    <div class="card">
      <div class="section-title">
        <span>🧠 ${escapeHtml(agent.name)} 的记忆 (${agent.memories.length})</span>
      </div>
      <div class="memory-list">
        ${agent.memories
          .slice(0, 30)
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

  // 个人计划子页（该居民专属的今日自主计划 + 约定 + 可折叠基础作息）
  const scheduleEl = document.getElementById('personalSchedule')!;
  scheduleEl.innerHTML = `
    <div class="card">
      <div class="section-title">
        <span>📅 ${escapeHtml(agent.name)} 今日计划</span>
        ${planOriginHtml(todayPlan, planGenerating)}
      </div>
      ${!planGenerating && todayPlan?.summary ? `<div class="plan-summary">📝 ${escapeHtml(todayPlan.summary)}</div>` : ''}
      ${
        planGenerating
          ? `<div class="plan-generating compact"><span class="spinner" aria-hidden="true"></span><div><strong>今日计划生成中…</strong></div></div>`
          : `<div class="plan-timeline">${planItems
              .map((item) => planItemHtml(state, item, curPlanItem?.id === item.id, minuteNow))
              .join('')}</div>`
      }
    </div>
    <div class="card">
      <div class="section-title">
        <span>🤝 个人约定</span>
        <span class="section-note">${pendingMine > 0 ? `${pendingMine} 待赴` : myPromises.length > 0 ? '已了结' : '暂无'}</span>
      </div>
      ${
        myPromises.length > 0
          ? `<div class="promise-list">${myPromises.map((p) => promiseRowHtml(state, p, today)).join('')}</div>`
          : `<div class="empty-inline">暂无约定</div>`
      }
    </div>
    <details class="card">
      <summary class="section-title" style="cursor:pointer;margin-bottom:0">
        <span>🕰️ 基础作息表</span>
        <span class="section-note">展开查看</span>
      </summary>
      <div class="schedule-list" style="margin-top:8px">
        ${agent.schedule
          .map((s) => {
            const isCur = currentHour >= s.startHour && currentHour < s.endHour;
            const pl = state.places.find((p) => p.id === s.placeId);
            return `<div class="schedule-row ${isCur ? 'current' : ''}">
              <span>${String(s.startHour).padStart(2, '0')}:00-${String(s.endHour).padStart(2, '0')}:00</span>
              <span>${escapeHtml(s.emoji)} ${pl ? escapeHtml(pl.name) : ''} · ${escapeHtml((s.activity || '').slice(0, 14))}</span>
            </div>`;
          })
          .join('')}
      </div>
    </details>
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
  const relFocusId = selectedAgentId ?? lastPersonalAgentId;
  const agent = state.agents.find((a) => a.id === relFocusId) ?? state.agents[0];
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
            ${
              rel.stage === 'cold_war'
                ? '<span class="rel-stage-badge cold_war">❄️ 冷战</span>'
                : rel.stage === 'close_friend'
                ? '<span class="rel-stage-badge close_friend">💖 挚友</span>'
                : ''
            }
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
        lastPersonalAgentId = id;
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
          ${c.isGroup ? `<span class="group-badge">🎉 圆桌 (${(c.allParticipantNames ?? c.participantNames).length}人)</span>` : ''}
          <strong>${escapeHtml((c.allParticipantNames && c.allParticipantNames.length >= 3 ? c.allParticipantNames.join(' · ') : `${c.participantNames[0]} & ${c.participantNames[1]}`))}</strong>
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

function syncCanvasResolution(): void {
  const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const targetW = Math.round(WORLD_LOGICAL_W * dpr);
  const targetH = Math.round(WORLD_LOGICAL_H * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  canvasDpr = dpr;
}

function drawWorld(): void {
  requestAnimationFrame(drawWorld);
  if (!snapshot) return;

  syncCanvasResolution();
  const state = snapshot;
  const nowMs = performance.now();
  const dtMs = Math.min(50, Math.max(4, nowMs - lastFrameMs));
  lastFrameMs = nowMs;
  const worldW = state.mapWidth * TILE_SIZE;
  const worldH = state.mapHeight * TILE_SIZE;

  // Follow-agent camera tracking
  if (camera.followAgentId) {
    const fPos = visualPositions.get(camera.followAgentId);
    if (fPos) {
      camera.targetCx = (fPos.x + 0.5) * TILE_SIZE;
      camera.targetCy = (fPos.y + 0.5) * TILE_SIZE;
      if (camera.targetZoom < 1.85) camera.targetZoom = 2.0;
    }
  }
  // First load: center on the plaza (the heart of the base town), not on the raw top-left of a
  // north-grown map. Later, when the town grows (north/south/east), refit so the new block shows.
  const mapSizeKey = `${state.mapWidth}x${state.mapHeight}`;
  if (!lastMapSizeKey) {
    const park = state.places.find((p) => p.id === 'park');
    if (park) {
      camera.targetCx = (park.bounds.x + park.bounds.w / 2) * TILE_SIZE;
      camera.targetCy = (park.bounds.y + park.bounds.h / 2) * TILE_SIZE;
      camera.targetZoom = 1;
      clampCameraTarget(camera, worldW, worldH);
      camera.cx = camera.targetCx;
      camera.cy = camera.targetCy;
      camera.zoom = camera.targetZoom;
    }
  } else if (lastMapSizeKey !== mapSizeKey) {
    resetCamera(camera, worldW, worldH);
  }
  lastMapSizeKey = mapSizeKey;
  stepCamera(camera, worldW, worldH, dtMs, isDraggingMap);

  const zText = `${camera.zoom.toFixed(1)}x`;
  if (zoomReadoutEl && zText !== lastZoomText) {
    zoomReadoutEl.textContent = zText;
    lastZoomText = zText;
  }
  const fActive = Boolean(camera.followAgentId);
  if (btnFollowEl && fActive !== lastFollowActive) {
    btnFollowEl.classList.toggle('active', fActive);
    lastFollowActive = fActive;
  }

  ctx.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
  ctx.clearRect(0, 0, WORLD_LOGICAL_W, WORLD_LOGICAL_H);

  // World-space transform (camera zoom + pan)
  ctx.save();
  ctx.translate(WORLD_LOGICAL_W / 2, WORLD_LOGICAL_H / 2);
  ctx.scale(camera.zoom, camera.zoom);
  ctx.translate(-camera.cx, -camera.cy);

  const seasonType = state.season?.type ?? 'autumn';
  const period = getPeriodInfo(state.minuteOfDay, seasonType);

  // Blit cached static terrain + furnished rooms + night lights in 1 single GPU call!
  drawCachedStaticWorld(ctx, state, period.nightAlpha, period.tint, activeSelectedPlaceId(), nowMs);
  drawDoorAnimations(ctx, state.places, doorAnimStartMs, nowMs);
  drawPlaceOverlayHighlights(ctx, state, nowMs);
  drawConstructionSites(ctx, state.projects ?? [], nowMs);
  drawPlazaBulletinBoard(ctx, state, nowMs, isHoveringPlazaBoard);

  const selectedAgent = selectedAgentId
    ? state.agents.find((a) => a.id === selectedAgentId)
    : null;
  if (selectedAgent && selectedAgent.path.length > 0) {
    const vPos = visualPositions.get(selectedAgent.id) ?? {
      x: selectedAgent.x,
      y: selectedAgent.y,
    };
    ctx.save();
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.75)';
    ctx.lineWidth = 2.2 / Math.sqrt(camera.zoom);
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
        ctx.lineWidth = 2.2;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo((pa.x + 0.5) * TILE_SIZE, (pa.y + 0.5) * TILE_SIZE);
        ctx.lineTo((pb.x + 0.5) * TILE_SIZE, (pb.y + 0.5) * TILE_SIZE);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  const isRaining = state.weather?.type === 'rainy';
  const nearbyVisitorIds = state.visitor?.active
    ? new Set(getNearbyAgentsForVisitor(state).map((a) => a.id))
    : null;

  // Count slot index per place so multiple residents sit at different desks/chairs/beds
  const placeSlotCounter = new Map<string, number>();
  const indoorCounts = new Map<string, number>();
  renderedAgentCenters.clear();
  for (const a of state.agents) {
    const pos = visualPositions.get(a.id)!;
    const pl = a.currentPlaceId ? state.places.find((p) => p.id === a.currentPlaceId) : null;
    if (pl && isIndoorPlace(pl)) {
      // As soon as a resident crosses into a closed cottage, hide them immediately (no floating on roofs!)
      indoorCounts.set(pl.id, (indoorCounts.get(pl.id) ?? 0) + 1);
      continue;
    }
    const isOutdoors = !a.currentPlaceId || a.currentPlaceId === 'park';
    let anchor: FurnitureAnchor | null = null;
    if (a.currentPlaceId && a.status !== 'walking' && pos.walkStrength < 0.08) {
      const slot = placeSlotCounter.get(a.currentPlaceId) ?? 0;
      placeSlotCounter.set(a.currentPlaceId, slot + 1);
      anchor = resolveFurnitureAnchor(pl ?? undefined, a.id, a.status, slot);
    }
    const rcx = anchor ? anchor.wx : (pos.x + 0.5) * TILE_SIZE;
    const rcy = anchor ? anchor.wy : (pos.y + 0.5) * TILE_SIZE;
    renderedAgentCenters.set(a.id, { cx: rcx, cy: rcy });
    drawAgent(
      a,
      pos,
      a.id === selectedAgentId,
      isRaining && isOutdoors && a.status !== 'resting',
      nowMs,
      anchor,
      Boolean(nearbyVisitorIds?.has(a.id)),
      a.id === hoveredAgentId
    );
  }

  // Draw crisp occupancy / visitor-inside / blocked-doorway pills on exterior cottages
  const visitorIndoorPlaceId =
    state.visitor?.active && state.visitor.currentPlaceId
      ? state.places.find((p) => p.id === state.visitor.currentPlaceId && isIndoorPlace(p))?.id ?? null
      : null;
  for (const pl of state.places) {
    if (!isIndoorPlace(pl)) continue;
    const cnt = indoorCounts.get(pl.id) ?? 0;
    const hasVisitor = visitorIndoorPlaceId === pl.id;
    const blocked = (state.objects ?? []).some((o) => o.placeId === pl.id && objectBlocksDoorway(o));
    if (cnt === 0 && !hasVisitor && !blocked) continue;
    const bx = (pl.bounds.x + pl.bounds.w) * TILE_SIZE - 8;
    const by = pl.bounds.y * TILE_SIZE + 27;
    const parts: string[] = [];
    if (blocked) parts.push('💢');
    if (hasVisitor) parts.push('⭐你');
    if (cnt > 0) parts.push(`👥${cnt}`);
    else if (blocked && !hasVisitor) parts.push('堵门');
    const text = parts.join(' ');
    ctx.save();
    ctx.font = '700 10.5px "Microsoft YaHei", sans-serif';
    const tw = ctx.measureText(text).width + 12;
    ctx.fillStyle = blocked ? 'rgba(185, 28, 28, 0.92)' : hasVisitor ? 'rgba(30, 58, 138, 0.92)' : 'rgba(15, 23, 42, 0.88)';
    ctx.beginPath();
    ctx.roundRect(bx - tw, by, tw, 18, 9);
    ctx.fill();
    ctx.strokeStyle = blocked ? '#fca5a5' : hasVisitor ? '#fbbf24' : '#38bdf8';
    ctx.lineWidth = hasVisitor ? 1.8 : 1.2;
    ctx.stroke();
    ctx.fillStyle = hasVisitor && !blocked ? '#fde68a' : '#f8fafc';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx - tw / 2, by + 9.5);
    ctx.restore();
  }

  // Player visitor sprite (hidden on the overworld map when standing inside a closed cottage!)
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

    if (!visitorIndoorPlaceId) {
      const vOutdoors = !v.currentPlaceId || v.currentPlaceId === 'park';
      drawVisitorSprite(v, visitorVisualPos, isRaining && vOutdoors);
    }
  } else {
    visitorVisualPos = null;
  }

  // Sync & draw smooth 60fps client-interpolated floating effects (+4🪙, ❤️ +2, 🔨 +8%, 🎉)
  syncAndDrawFloatingEffects(state, nowMs);

  ctx.restore();

  // Screen-space weather particles (seasonal petals / summer breeze / autumn leaves / snow / rain)
  if (state.weather && state.weather.type !== 'sunny') {
    drawWeatherParticles(state.weather.type, seasonType);
  }

  // Screen-space speech bubbles with automatic anti-overlap & viewport clamping
  drawAllSpeechBubblesScreenSpace(state);
  drawTownMinimap(state);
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

function drawWeatherParticles(type: WeatherType, season: SeasonType = 'autumn'): void {
  ctx.save();
  if (type === 'rainy') {
    ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
    ctx.fillRect(0, 0, WORLD_LOGICAL_W, WORLD_LOGICAL_H);
    ctx.strokeStyle = 'rgba(147, 197, 253, 0.55)';
    ctx.lineWidth = 1.3;
    for (const p of weatherParticles) {
      p.x -= p.vx * 1.4;
      p.y += p.vy * 2.2;
      if (p.y > WORLD_LOGICAL_H) {
        p.y = -10;
        p.x = Math.random() * WORLD_LOGICAL_W;
      }
      if (p.x < 0) p.x = WORLD_LOGICAL_W;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x - 4, p.y + 11);
      ctx.stroke();
    }
  } else if (type === 'breezy') {
    for (const p of weatherParticles) {
      p.phase += 0.04;
      p.x += p.vx * (season === 'winter' ? 1.8 : 0.95) + Math.sin(p.phase) * 0.4;
      p.y += p.vy * (season === 'winter' ? 0.15 : 0.34);
      if (p.x > WORLD_LOGICAL_W + 14) p.x = -14;
      if (p.y > WORLD_LOGICAL_H + 8) {
        p.y = -8;
        p.x = Math.random() * WORLD_LOGICAL_W;
      }
      if (season === 'winter') {
        // Brisk translucent winter wind streaks
        ctx.strokeStyle = 'rgba(226, 232, 240, 0.36)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x + 16, p.y + 2);
        ctx.stroke();
      } else {
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.phase);
        if (season === 'spring') {
          // Pink sakura / spring blossom petals
          ctx.fillStyle = p.size > 3.5 ? 'rgba(249, 168, 212, 0.85)' : 'rgba(251, 207, 232, 0.82)';
        } else if (season === 'summer') {
          // Fresh green summer leaves
          ctx.fillStyle = p.size > 3.5 ? 'rgba(134, 239, 172, 0.72)' : 'rgba(74, 222, 128, 0.62)';
        } else {
          // Golden autumn ginkgo leaves
          ctx.fillStyle = p.size > 3.5 ? 'rgba(245, 158, 11, 0.8)' : 'rgba(234, 88, 12, 0.72)';
        }
        ctx.beginPath();
        ctx.ellipse(0, 0, p.size + 1.5, p.size * 0.55, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }
  } else if (type === 'snowy') {
    ctx.fillStyle = 'rgba(226, 232, 240, 0.1)';
    ctx.fillRect(0, 0, WORLD_LOGICAL_W, WORLD_LOGICAL_H);
    ctx.fillStyle = 'rgba(248, 250, 252, 0.85)';
    for (const p of weatherParticles) {
      p.phase += 0.03;
      p.x += Math.sin(p.phase) * 0.45;
      p.y += p.vy * 0.35;
      if (p.y > WORLD_LOGICAL_H + 6) {
        p.y = -6;
        p.x = Math.random() * WORLD_LOGICAL_W;
      }
      ctx.beginPath();
      ctx.arc(p.x, p.y, Math.max(1.4, p.size * 0.65), 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

/* ------------------------- 左上角小镇缩略图 ------------------------- */

const minimapEl = document.getElementById('townMinimap') as HTMLDivElement | null;
const minimapCanvas = document.getElementById('townMinimapCanvas') as HTMLCanvasElement | null;
const minimapCtx = minimapCanvas ? minimapCanvas.getContext('2d') : null;
const minimapMetaEl = document.getElementById('townMinimapMeta') as HTMLSpanElement | null;
const btnMinimapCollapse = document.getElementById('btnMinimapCollapse') as HTMLButtonElement | null;
const btnMinimapExpand = document.getElementById('btnMinimapExpand') as HTMLButtonElement | null;
const MINIMAP_COLLAPSED_KEY = 'agentsTown.minimapCollapsed';
let minimapCollapsed = false;
let minimapDragging = false;
let minimapLayout: {
  scale: number;
  offsetX: number;
  offsetY: number;
  mapW: number;
  mapH: number;
} | null = null;

function minimapRoundRect(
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

function setMinimapCollapsed(collapsed: boolean, persist = true): void {
  minimapCollapsed = collapsed;
  minimapEl?.classList.toggle('minimap-hidden', collapsed);
  btnMinimapExpand?.classList.toggle('minimap-hidden', !collapsed);
  if (persist) {
    try {
      localStorage.setItem(MINIMAP_COLLAPSED_KEY, collapsed ? '1' : '0');
    } catch {
      // Ignore storage access errors
    }
  }
  if (!collapsed) {
    lastMinimapDrawAt = 0;
    if (snapshot) drawTownMinimap(snapshot, true);
  }
}

/** Draws the full-town overview onto the top-left minimap canvas; also stores its layout for pointer mapping. */
function drawTownMinimap(state: WorldSnapshot, force = false): void {
  if (minimapCollapsed || !minimapCanvas || !minimapCtx) return;
  const now = performance.now();
  if (!force && now - lastMinimapDrawAt < 70) return;
  lastMinimapDrawAt = now;

  const mapW = state.mapWidth;
  const mapH = state.mapHeight;
  const cssW = 208;
  // Keep the map's aspect ratio; tall towns make the card taller (capped at 170px) instead of squashing it.
  const cssH = Math.max(85, Math.min(170, Math.round(cssW * (mapH / Math.max(1, mapW)))));
  if (minimapCanvas.style.height !== `${cssH}px`) minimapCanvas.style.height = `${cssH}px`;
  const cw = 416;
  const ch = Math.round(cssH * 2);
  if (minimapCanvas.width !== cw || minimapCanvas.height !== ch) {
    minimapCanvas.width = cw;
    minimapCanvas.height = ch;
  }
  const c = minimapCtx;
  c.clearRect(0, 0, cw, ch);
  c.fillStyle = '#0b1220';
  c.fillRect(0, 0, cw, ch);

  const scale = Math.min(cw / mapW, ch / mapH);
  const offsetX = (cw - mapW * scale) / 2;
  const offsetY = (ch - mapH * scale) / 2;
  minimapLayout = { scale, offsetX, offsetY, mapW, mapH };

  const tileColors: Record<string, string> = {
    grass: '#244a3a',
    road: '#334155',
    plaza: '#3f6b45',
    water: '#1d5f9c',
    wall: '#5b4635',
    floor: '#7a5a3d',
  };
  for (let y = 0; y < mapH; y++) {
    for (let x = 0; x < mapW; x++) {
      c.fillStyle = tileColors[state.tiles[y]?.[x]] ?? '#1e293b';
      c.fillRect(offsetX + x * scale, offsetY + y * scale, Math.ceil(scale), Math.ceil(scale));
    }
  }

  // Buildings: colour block + icon; custom rooms on the far right are visible even when off-screen.
  const iconSize = Math.max(12, Math.min(17, Math.round(scale * 1.8)));
  for (const p of state.places) {
    const b = p.bounds;
    const x = offsetX + b.x * scale;
    const y = offsetY + b.y * scale;
    const w = b.w * scale;
    const h = b.h * scale;
    c.save();
    c.globalAlpha = 0.55;
    c.fillStyle = p.color || '#64748b';
    minimapRoundRect(c, x + 1, y + 1, w - 2, h - 2, 3);
    c.fill();
    c.globalAlpha = 0.95;
    c.strokeStyle = p.color || '#94a3b8';
    c.lineWidth = 1.5;
    minimapRoundRect(c, x + 1, y + 1, w - 2, h - 2, 3);
    c.stroke();
    c.restore();
    c.save();
    c.globalAlpha = 0.95;
    c.font = `${iconSize}px "Segoe UI Emoji","Apple Color Emoji",sans-serif`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillStyle = '#ffffff';
    c.fillText(p.icon || '🏠', x + w / 2, y + h / 2 + 1);
    c.restore();
  }

  // Residents: coloured dots. Visitor: gold dot with a halo.
  const dotR = Math.max(3.4, Math.min(5.2, scale * 0.55));
  for (const a of state.agents) {
    c.beginPath();
    c.arc(offsetX + (a.x + 0.5) * scale, offsetY + (a.y + 0.5) * scale, dotR, 0, Math.PI * 2);
    c.fillStyle = a.avatarColor || '#e2e8f0';
    c.fill();
    c.lineWidth = 1.6;
    c.strokeStyle = 'rgba(10,16,28,.92)';
    c.stroke();
  }
  const v = state.visitor;
  if (v?.active) {
    const vx = offsetX + (v.x + 0.5) * scale;
    const vy = offsetY + (v.y + 0.5) * scale;
    c.beginPath();
    c.arc(vx, vy, dotR + 3.8, 0, Math.PI * 2);
    c.strokeStyle = 'rgba(251,191,36,.55)';
    c.lineWidth = 2;
    c.stroke();
    c.beginPath();
    c.arc(vx, vy, dotR + 0.3, 0, Math.PI * 2);
    c.fillStyle = '#fbbf24';
    c.fill();
    c.lineWidth = 1.8;
    c.strokeStyle = '#fff7d6';
    c.stroke();
  }

  // Current camera viewport (clamped to the world bounds), drawn as a white frame.
  const worldW = mapW * TILE_SIZE;
  const worldH = mapH * TILE_SIZE;
  const halfW = WORLD_LOGICAL_W / (2 * camera.zoom);
  const halfH = WORLD_LOGICAL_H / (2 * camera.zoom);
  const wx0 = Math.max(0, camera.cx - halfW);
  const wy0 = Math.max(0, camera.cy - halfH);
  const wx1 = Math.min(worldW, camera.cx + halfW);
  const wy1 = Math.min(worldH, camera.cy + halfH);
  if (wx1 > wx0 + 1 && wy1 > wy0 + 1) {
    const px0 = offsetX + (wx0 / TILE_SIZE) * scale;
    const py0 = offsetY + (wy0 / TILE_SIZE) * scale;
    const pw = ((wx1 - wx0) / TILE_SIZE) * scale;
    const ph = ((wy1 - wy0) / TILE_SIZE) * scale;
    c.save();
    c.fillStyle = 'rgba(56,189,248,.07)';
    c.fillRect(px0, py0, pw, ph);
    c.strokeStyle = 'rgba(255,255,255,.92)';
    c.lineWidth = 2.2;
    minimapRoundRect(c, px0, py0, pw, ph, 4);
    c.stroke();
    // Label only when the view doesn't already cover almost the whole town.
    const nearlyWhole = wx1 - wx0 >= worldW - 2 * TILE_SIZE && wy1 - wy0 >= worldH - 2 * TILE_SIZE;
    if (!nearlyWhole) {
      c.font = '600 15px "Microsoft YaHei",sans-serif';
      const label = '当前视野';
      const tw = c.measureText(label).width;
      const lx = Math.min(px0 + 10, cw - tw - 24);
      const ly = Math.min(py0 + 8, ch - 28);
      c.fillStyle = 'rgba(8,15,28,.78)';
      minimapRoundRect(c, lx - 5, ly - 2, tw + 14, 22, 5);
      c.fill();
      c.fillStyle = '#e0f2fe';
      c.textAlign = 'left';
      c.textBaseline = 'middle';
      c.fillText(label, lx + 2, ly + 9);
    }
    c.restore();
  }

  if (minimapMetaEl) minimapMetaEl.textContent = `${mapW}×${mapH}`;
}

function panCameraFromMinimap(ev: PointerEvent): void {
  if (!snapshot || !minimapCanvas || !minimapLayout) return;
  const rect = minimapCanvas.getBoundingClientRect();
  const cx = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * minimapCanvas.width;
  const cy = ((ev.clientY - rect.top) / Math.max(1, rect.height)) * minimapCanvas.height;
  const tx = (cx - minimapLayout.offsetX) / minimapLayout.scale;
  const ty = (cy - minimapLayout.offsetY) / minimapLayout.scale;
  if (tx < -0.5 || ty < -0.5 || tx > minimapLayout.mapW + 0.5 || ty > minimapLayout.mapH + 0.5) return;
  const { worldW, worldH } = currentWorldSize();
  camera.targetCx = Math.max(0, Math.min(worldW, tx * TILE_SIZE));
  camera.targetCy = Math.max(0, Math.min(worldH, ty * TILE_SIZE));
  camera.followAgentId = null;
  camera.focusedPlaceId = null;
  camera.targetZoom = Math.max(1, camera.targetZoom);
  clampCameraTarget(camera, worldW, worldH);
}

btnMinimapCollapse?.addEventListener('click', () => setMinimapCollapsed(true));
btnMinimapExpand?.addEventListener('click', () => setMinimapCollapsed(false));
minimapCanvas?.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0) return;
  minimapDragging = true;
  try {
    minimapCanvas.setPointerCapture(ev.pointerId);
  } catch {
    // Pointer capture can fail if the pointer was already released.
  }
  panCameraFromMinimap(ev);
  ev.preventDefault();
});
minimapCanvas?.addEventListener('pointermove', (ev) => {
  if (!minimapDragging) return;
  panCameraFromMinimap(ev);
  ev.preventDefault();
});
const stopMinimapDrag = (): void => {
  minimapDragging = false;
};
minimapCanvas?.addEventListener('pointerup', stopMinimapDrag);
minimapCanvas?.addEventListener('pointercancel', stopMinimapDrag);
minimapCanvas?.addEventListener('lostpointercapture', stopMinimapDrag);
window.addEventListener('keydown', (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.key.toLowerCase() !== 'm') return;
  const target = ev.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return;
  }
  if (document.querySelector('.modal-backdrop:not(.hidden)')) return;
  setMinimapCollapsed(!minimapCollapsed);
});
try {
  setMinimapCollapsed(localStorage.getItem(MINIMAP_COLLAPSED_KEY) === '1', false);
} catch {
  setMinimapCollapsed(false, false);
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
  // Subtle street interaction radius cue. In a named place (including 银杏广场) the whole
  // place is talkable, so drawing a 3.2-tile ring there would wrongly suggest a small range.
  if (!visitor.currentPlaceId) {
    ctx.beginPath();
    ctx.arc(cx, baseCy, VISITOR_INTERACT_RADIUS * TILE_SIZE, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.16)';
    ctx.lineWidth = 1.1;
    ctx.setLineDash([6, 6]);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  // Golden dashed player ring (brightens on hover)
  ctx.beginPath();
  ctx.arc(cx, baseCy, hoveredVisitor ? 21 : 19, 0, Math.PI * 2);
  ctx.strokeStyle = hoveredVisitor ? '#fef08a' : '#fbbf24';
  ctx.lineWidth = hoveredVisitor ? 2.8 : 2.2;
  ctx.setLineDash([4, 3]);
  ctx.stroke();
  ctx.setLineDash([]);
  if (hoveredVisitor) {
    ctx.fillStyle = 'rgba(254, 240, 138, 0.12)';
    ctx.fill();
  }

  // Shadow
  ctx.beginPath();
  ctx.ellipse(cx, baseCy + 12, 10, 3.6, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(0,0,0,0.36)';
  ctx.fill();

  ctx.save();
  ctx.translate(cx, cy - 1);
  if (Math.abs(tilt) > 0.001) ctx.rotate(tilt);
  drawChibiCanvas(ctx, 0, 0, 32, visitor.appearance, {
    facing: pos.facing,
    walkPhase: pos.walkPhase,
    walkStrength: pos.walkStrength,
    bustOnly: false,
  });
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

interface LocalFloatingEffect {
  id: string;
  agentId: string;
  fallbackX: number;
  fallbackY: number;
  text: string;
  color: string;
  spawnedAtMs: number;
}

const localFloatingEffects = new Map<string, LocalFloatingEffect>();
const seenEffectIds = new Set<string>();
const EFFECT_DURATION_MS = 2200;

function syncAndDrawFloatingEffects(state: WorldSnapshot, nowMs: number): void {
  // Register newly arrived server effects with exact high-res client timestamp
  for (const fx of state.effects ?? []) {
    if (!seenEffectIds.has(fx.id)) {
      seenEffectIds.add(fx.id);
      localFloatingEffects.set(fx.id, {
        id: fx.id,
        agentId: fx.agentId,
        fallbackX: fx.x,
        fallbackY: fx.y,
        text: fx.text,
        color: fx.color,
        spawnedAtMs: nowMs,
      });
    }
  }
  if (seenEffectIds.size > 200) {
    const keep = new Set(localFloatingEffects.keys());
    seenEffectIds.clear();
    for (const k of keep) seenEffectIds.add(k);
  }
  if (localFloatingEffects.size === 0) return;

  ctx.save();
  ctx.font = '700 10.5px "Microsoft YaHei", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  for (const [id, fx] of localFloatingEffects.entries()) {
    const elapsed = nowMs - fx.spawnedAtMs;
    if (elapsed >= EFFECT_DURATION_MS) {
      localFloatingEffects.delete(id);
      continue;
    }
    const t = Math.max(0, Math.min(1, elapsed / EFFECT_DURATION_MS));
    // Silky 60fps easeOutCubic vertical glide + pop-in + smooth fade-out
    const eased = 1 - Math.pow(1 - t, 3);
    const popScale = t < 0.12 ? 0.75 + (t / 0.12) * 0.3 : t < 0.2 ? 1.05 - ((t - 0.12) / 0.08) * 0.05 : 1;
    const alpha = t < 0.72 ? 1 : Math.max(0, 1 - (t - 0.72) / 0.28);

    const vPos = visualPositions.get(fx.agentId) ?? { x: fx.fallbackX, y: fx.fallbackY };
    const cx = (vPos.x + 0.5) * TILE_SIZE;
    const cy = (vPos.y + 0.5) * TILE_SIZE - 20 - eased * 30;
    const w = ctx.measureText(fx.text).width + 10;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(cx, cy);
    ctx.scale(popScale, popScale);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
    roundRect(ctx, -w / 2, -8, w, 16, 8);
    ctx.fill();
    ctx.strokeStyle = fx.color;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.fillStyle = fx.color;
    ctx.fillText(fx.text, 0, 0.5);
    ctx.restore();
  }
  ctx.restore();
}

function drawCornerBrackets(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  arm: number
): void {
  c.beginPath();
  // Top-left
  c.moveTo(x, y + arm);
  c.lineTo(x, y);
  c.lineTo(x + arm, y);
  // Top-right
  c.moveTo(x + w - arm, y);
  c.lineTo(x + w, y);
  c.lineTo(x + w, y + arm);
  // Bottom-right
  c.moveTo(x + w, y + h - arm);
  c.lineTo(x + w, y + h);
  c.lineTo(x + w - arm, y + h);
  // Bottom-left
  c.moveTo(x + arm, y + h);
  c.lineTo(x, y + h);
  c.lineTo(x, y + h - arm);
  c.stroke();
}

function drawPlaceOverlayHighlights(
  c: CanvasRenderingContext2D,
  state: WorldSnapshot,
  nowMs: number
): void {
  const selId = activeSelectedPlaceId();
  const drawBox = (place: Place, mode: 'selected' | 'hovered') => {
    const px = place.bounds.x * TILE_SIZE;
    const py = place.bounds.y * TILE_SIZE;
    const pw = place.bounds.w * TILE_SIZE;
    const ph = place.bounds.h * TILE_SIZE;
    const pulse = 0.72 + 0.24 * Math.sin(nowMs * 0.005);

    c.save();
    if (mode === 'selected') {
      c.fillStyle = 'rgba(56, 189, 248, 0.08)';
      roundRect(c, px + 1, py + 1, pw - 2, ph - 2, 5);
      c.fill();
      c.strokeStyle = `rgba(56, 189, 248, ${pulse.toFixed(2)})`;
      c.lineWidth = 2.8;
      roundRect(c, px + 1, py + 1, pw - 2, ph - 2, 5);
      c.stroke();
      c.strokeStyle = '#bae6fd';
      c.lineWidth = 3;
      drawCornerBrackets(c, px - 1, py - 1, pw + 2, ph + 2, 12);
    } else {
      c.fillStyle = 'rgba(254, 240, 138, 0.06)';
      roundRect(c, px + 1, py + 1, pw - 2, ph - 2, 5);
      c.fill();
      c.strokeStyle = 'rgba(254, 240, 138, 0.88)';
      c.lineWidth = 2;
      c.setLineDash([6, 4]);
      roundRect(c, px + 1, py + 1, pw - 2, ph - 2, 5);
      c.stroke();
      c.setLineDash([]);
      c.strokeStyle = '#fef08a';
      c.lineWidth = 2.4;
      drawCornerBrackets(c, px - 1, py - 1, pw + 2, ph + 2, 10);
    }
    c.restore();
  };

  if (hoveredPlaceId && hoveredPlaceId !== selId) {
    const hp = state.places.find((p) => p.id === hoveredPlaceId);
    if (hp) drawBox(hp, 'hovered');
  }
  if (selId) {
    const sp = state.places.find((p) => p.id === selId);
    if (sp) drawBox(sp, 'selected');
  }
}

function drawAgent(
  agent: AgentState,
  pos: VisualPos,
  isSelected: boolean,
  carryUmbrella = false,
  nowMs = 0,
  anchor: FurnitureAnchor | null = null,
  isNearVisitor = false,
  isHovered = false
): void {
  const cx = anchor ? anchor.wx : (pos.x + 0.5) * TILE_SIZE;
  const baseCy = anchor ? anchor.wy : (pos.y + 0.5) * TILE_SIZE;
  const pose = anchor?.pose ?? 'standing';
  const lift = pose === 'standing' ? -((1 - Math.cos(pos.walkPhase * 2)) * 0.55) * pos.walkStrength : 0;
  const tilt = pose === 'standing' ? Math.sin(pos.walkPhase) * 0.045 * pos.walkStrength : 0;
  const cy = baseCy + lift;
  const radius = 14;

  ctx.save();

  // Crisp selection / hover bounding frame around character + nameplate
  if (isSelected) {
    const fx = cx - 20;
    const fy = baseCy - 19;
    const fw = 40;
    const fh = 50;
    const pulse = 0.72 + 0.24 * Math.sin(nowMs * 0.0055);
    ctx.save();
    ctx.fillStyle = 'rgba(56, 189, 248, 0.13)';
    roundRect(ctx, fx, fy, fw, fh, 8);
    ctx.fill();
    ctx.strokeStyle = `rgba(56, 189, 248, ${pulse.toFixed(2)})`;
    ctx.lineWidth = 2;
    roundRect(ctx, fx, fy, fw, fh, 8);
    ctx.stroke();
    ctx.strokeStyle = '#bae6fd';
    ctx.lineWidth = 2.4;
    drawCornerBrackets(ctx, fx - 1.5, fy - 1.5, fw + 3, fh + 3, 7);
    ctx.restore();
  } else if (isHovered) {
    const fx = cx - 20;
    const fy = baseCy - 19;
    const fw = 40;
    const fh = 50;
    ctx.save();
    ctx.fillStyle = 'rgba(254, 240, 138, 0.1)';
    roundRect(ctx, fx, fy, fw, fh, 8);
    ctx.fill();
    ctx.strokeStyle = 'rgba(254, 240, 138, 0.92)';
    ctx.lineWidth = 1.8;
    ctx.setLineDash([4, 3]);
    roundRect(ctx, fx, fy, fw, fh, 8);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = '#fef08a';
    ctx.lineWidth = 2;
    drawCornerBrackets(ctx, fx - 1, fy - 1, fw + 2, fh + 2, 6);
    ctx.restore();
  }

  // Pulsing golden halo around residents currently within Enter talk range of the visitor
  if (isNearVisitor) {
    const pulse = 0.55 + 0.35 * Math.sin(nowMs * 0.006);
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, baseCy, radius + 7.5, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(251, 191, 36, ${pulse.toFixed(2)})`;
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.restore();
  }

  if (agent.status === 'reflecting') {
    ctx.beginPath();
    ctx.arc(cx, baseCy, radius + 5, 0, Math.PI * 2);
    ctx.strokeStyle = '#c084fc';
    ctx.lineWidth = 2.4;
    ctx.stroke();
  } else if (agent.status === 'conversing') {
    ctx.beginPath();
    ctx.arc(cx, baseCy, radius + 4, 0, Math.PI * 2);
    ctx.strokeStyle = '#4ade80';
    ctx.lineWidth = 2.1;
    ctx.stroke();
  }

  // Ground shadow (hidden when tucked in bed)
  if (pose !== 'bed') {
    ctx.beginPath();
    ctx.ellipse(cx, baseCy + 13, 10, 3.6, 0, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0,0,0,0.36)';
    ctx.fill();
  }

  // Detailed full-body chibi sprite with furniture pose (bed / seated / standing)
  ctx.save();
  ctx.translate(cx, cy - 1);
  if (Math.abs(tilt) > 0.001) ctx.rotate(tilt);
  drawChibiCanvas(ctx, 0, 0, pose === 'bed' ? 28 : 32, resolveAgentAppearance(agent), {
    facing: pos.facing,
    sleeping: agent.status === 'resting',
    walkPhase: pos.walkPhase,
    walkStrength: pos.walkStrength,
    bustOnly: false,
    pose,
    blanketColor: anchor?.blanketColor,
  });
  ctx.restore();

  if (carryUmbrella) {
    drawUmbrella(cx, cy, agent.avatarColor || '#38bdf8');
  }

  // Gentle floating Zzz when resting
  if (agent.status === 'resting') {
    const drift = ((nowMs * 0.008) % 10);
    ctx.save();
    ctx.font = '700 8.5px sans-serif';
    ctx.fillStyle = `rgba(186, 230, 253, ${(0.9 - drift / 12).toFixed(2)})`;
    ctx.fillText('z', cx + 10, cy - 10 - drift * 0.6);
    ctx.fillText('Z', cx + 14, cy - 15 - drift * 0.8);
    ctx.restore();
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
  const labelY = baseCy + 15;
  ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
  roundRect(ctx, cx - nameW / 2, labelY, nameW, 14, 4);
  ctx.fill();

  ctx.fillStyle = '#f8fafc';
  ctx.fillText(agent.name, cx, labelY + 7.5);

  ctx.restore();
}

interface BubbleBox {
  anchorX: number;
  anchorY: number;
  bx: number;
  by: number;
  w: number;
  h: number;
  lines: string[];
  accentColor: string;
}

/**
 * Renders all active speech bubbles in screen/logical space so text stays crisp at every zoom,
 * never clips off viewport edges, and automatically pushes overlapping bubbles apart.
 */
function drawAllSpeechBubblesScreenSpace(state: WorldSnapshot): void {
  const BUBBLE_PREVIEW_CHARS = 5;
  const bubblePreview = (text: string): string => {
    const compact = String(text ?? '').replace(/\s+/g, ' ').trim();
    const chars = Array.from(compact);
    if (chars.length === 0) return '';
    const short = chars.slice(0, BUBBLE_PREVIEW_CHARS).join('');
    return chars.length > BUBBLE_PREVIEW_CHARS ? `${short}…` : short;
  };
  const rawList: Array<{
    gx: number;
    gy: number;
    text: string;
    accentColor: string;
  }> = [];

  for (const a of state.agents) {
    if (!a.bubbleText) continue;
    const pl = a.currentPlaceId ? state.places.find((p) => p.id === a.currentPlaceId) : null;
    if (pl && isIndoorPlace(pl)) continue;
    const preview = bubblePreview(a.bubbleText);
    if (!preview) continue;
    const pos = visualPositions.get(a.id) ?? { x: a.x, y: a.y };
    rawList.push({
      gx: pos.x,
      gy: pos.y,
      text: preview,
      accentColor: a.status === 'reflecting' ? '#c084fc' : a.avatarColor,
    });
  }
  if (state.visitor?.active && state.visitor.bubbleText && visitorVisualPos) {
    const vPlace = state.visitor.currentPlaceId
      ? state.places.find((p) => p.id === state.visitor.currentPlaceId)
      : null;
    if (!(vPlace && isIndoorPlace(vPlace))) {
      const preview = bubblePreview(state.visitor.bubbleText);
      if (preview) {
        rawList.push({
          gx: visitorVisualPos.x,
          gy: visitorVisualPos.y,
          text: preview,
          accentColor: '#38bdf8',
        });
      }
    }
  }
  if (rawList.length === 0) return;

  ctx.save();
  ctx.font = '12px "Microsoft YaHei", sans-serif';
  const maxWidth = 215;
  const lineHeight = 16;
  const minTop = 44; // keep clear of top-right zoom controls
  const pad = 8;

  const boxes: BubbleBox[] = [];
  for (const item of rawList) {
    const wx = (item.gx + 0.5) * TILE_SIZE;
    const wy = item.gy * TILE_SIZE - 4;
    const sx = (wx - camera.cx) * camera.zoom + WORLD_LOGICAL_W / 2;
    const sy = (wy - camera.cy) * camera.zoom + WORLD_LOGICAL_H / 2;
    // Skip speakers completely outside visible viewport
    if (sx < -60 || sx > WORLD_LOGICAL_W + 60 || sy < -60 || sy > WORLD_LOGICAL_H + 60) continue;

    const lines: string[] = [];
    // Map bubbles are deliberately just "first 5 chars…" without the speaker's name:
    // compact at a glance, with the speaker identified by the bubble color/connector.
    lines.push(item.text);

    const contentW = Math.min(maxWidth, Math.max(...lines.map((l) => ctx.measureText(l).width)));
    const w = contentW + 16;
    const h = lines.length * lineHeight + 10;
    const bx = Math.max(pad, Math.min(WORLD_LOGICAL_W - w - pad, sx - w / 2));
    const by = Math.max(minTop, Math.min(WORLD_LOGICAL_H - h - pad, sy - h - 10));

    boxes.push({ anchorX: sx, anchorY: sy, bx, by, w, h, lines, accentColor: item.accentColor });
  }

  // Sort bottom-to-top so higher speakers naturally stack cleanly above lower ones
  boxes.sort((a, b) => a.anchorY - b.anchorY || a.anchorX - b.anchorX);

  // Iterative AABB anti-overlap pass
  const gap = 6;
  for (let pass = 0; pass < 8; pass++) {
    let moved = false;
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const A = boxes[i];
        const B = boxes[j];
        const overlapX = Math.min(A.bx + A.w + gap, B.bx + B.w + gap) - Math.max(A.bx, B.bx);
        const overlapY = Math.min(A.by + A.h + gap, B.by + B.h + gap) - Math.max(A.by, B.by);
        if (overlapX > 0 && overlapY > 0) {
          moved = true;
          // Prefer pushing the upper bubble up or lower bubble down; fall back to horizontal nudge
          if (A.by - overlapY >= minTop) {
            A.by -= overlapY;
          } else if (B.by + B.h + overlapY <= WORLD_LOGICAL_H - pad) {
            B.by += overlapY;
          } else {
            const half = overlapX / 2 + 2;
            if (A.bx <= B.bx) {
              A.bx = Math.max(pad, A.bx - half);
              B.bx = Math.min(WORLD_LOGICAL_W - B.w - pad, B.bx + half);
            } else {
              B.bx = Math.max(pad, B.bx - half);
              A.bx = Math.min(WORLD_LOGICAL_W - A.w - pad, A.bx + half);
            }
          }
        }
      }
    }
    if (!moved) break;
  }

  // Render pointer stems & crisp bubbles
  for (const b of boxes) {
    // Subtle connector line from bubble edge toward speaker head
    const targetX = Math.max(b.bx + 10, Math.min(b.bx + b.w - 10, b.anchorX));
    const targetY = b.anchorY >= b.by + b.h ? b.by + b.h : b.by;
    ctx.strokeStyle = b.accentColor;
    ctx.lineWidth = 1.4;
    ctx.globalAlpha = 0.65;
    ctx.beginPath();
    ctx.moveTo(targetX, targetY);
    ctx.lineTo(b.anchorX, Math.max(minTop, Math.min(WORLD_LOGICAL_H - 6, b.anchorY)));
    ctx.stroke();
    ctx.globalAlpha = 1;

    ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
    roundRect(ctx, b.bx, b.by, b.w, b.h, 8);
    ctx.fill();

    ctx.strokeStyle = b.accentColor;
    ctx.lineWidth = 1.8;
    ctx.stroke();

    ctx.fillStyle = '#0f172a';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    b.lines.forEach((l, idx) => {
      ctx.fillText(l, b.bx + 8, b.by + 5 + idx * lineHeight);
    });
  }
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

// ==================== UI Event Bindings & Map Camera ====================

function canvasClientToLogical(ev: MouseEvent): { sx: number; sy: number } {
  const rect = canvas.getBoundingClientRect();
  return {
    sx: ((ev.clientX - rect.left) / rect.width) * WORLD_LOGICAL_W,
    sy: ((ev.clientY - rect.top) / rect.height) * WORLD_LOGICAL_H,
  };
}

let isDraggingMap = false;
let didDragMap = false;
let isHoveringPlazaBoard = false;
let hoveredAgentId: string | null = null;
let hoveredPlaceId: string | null = null;
let hoveredVisitor = false;
let selectedPlaceId: string | null = null;
let lastCanvasCursor = '';
const renderedAgentCenters = new Map<string, { cx: number; cy: number }>();
const lastAgentPlaceIds = new Map<string, string | null>();
const doorAnimStartMs = new Map<string, number>();
let lastSeenVisitorPlaceId: string | null | undefined = undefined;
const interiorModal = new InteriorRoomModal({
  sendCommand: (cmd) => sendCommand(cmd),
  getSnapshot: () => snapshot,
  selectAgent: (agentId) => selectAgent(agentId, true, true),
  showToast: (msg) => showToast(msg),
});

function activeSelectedPlaceId(): string | null {
  return camera.focusedPlaceId ?? selectedPlaceId;
}

function setCanvasCursor(cursor: string): void {
  if (cursor !== lastCanvasCursor) {
    lastCanvasCursor = cursor;
    canvas.style.cursor = cursor;
  }
}

type WorldHit =
  | { type: 'agent'; agent: AgentState }
  | { type: 'board' }
  | { type: 'visitor' }
  | { type: 'place'; place: Place; onTitlePill: boolean }
  | { type: 'none' };

function hitTestWorld(state: WorldSnapshot, wx: number, wy: number): WorldHit {
  // 1. Residents (using exact rendered positions including furniture seat/bed anchors!)
  let bestAgent: AgentState | null = null;
  let bestDist = 21;
  for (const a of state.agents) {
    const center = renderedAgentCenters.get(a.id);
    const pos = visualPositions.get(a.id) ?? { x: a.x, y: a.y };
    const cx = center ? center.cx : (pos.x + 0.5) * TILE_SIZE;
    const cy = center ? center.cy : (pos.y + 0.5) * TILE_SIZE;
    // Slightly taller hitbox covering avatar + nameplate
    const dx = wx - cx;
    const dy = wy - (cy + 3);
    const dist = Math.hypot(dx, dy * 0.85);
    if (dist <= bestDist) {
      bestDist = dist;
      bestAgent = a;
    }
  }
  if (bestAgent) return { type: 'agent', agent: bestAgent };

  // 2. Plaza Bulletin & Newsstand Board
  if (isPointOnPlazaBoard(wx, wy, state)) return { type: 'board' };

  // 3. Player Visitor
  if (state.visitor?.active) {
    const vPos = visitorVisualPos ?? { x: state.visitor.x, y: state.visitor.y };
    const vcx = (vPos.x + 0.5) * TILE_SIZE;
    const vcy = (vPos.y + 0.5) * TILE_SIZE;
    if (Math.hypot(wx - vcx, wy - vcy) <= 19) return { type: 'visitor' };
  }

  // 4. Room / Building / Plaza
  const gx = wx / TILE_SIZE;
  const gy = wy / TILE_SIZE;
  for (const p of state.places) {
    const { x, y, w, h } = p.bounds;
    if (gx >= x && gx < x + w && gy >= y && gy < y + h) {
      const pillTop = y * TILE_SIZE + 2;
      const pillBottom = y * TILE_SIZE + 24;
      const pillLeft = x * TILE_SIZE + 2;
      const pillRight = (x + w) * TILE_SIZE - 2;
      const onTitlePill =
        wx >= pillLeft && wx <= pillRight && wy >= pillTop && wy <= pillBottom;
      return { type: 'place', place: p, onTitlePill };
    }
  }

  return { type: 'none' };
}

let dragStartClientX = 0;
let dragStartClientY = 0;
let dragStartCamCx = 0;
let dragStartCamCy = 0;
let dragScaleX = 1;
let dragScaleY = 1;

canvas.addEventListener(
  'wheel',
  (ev) => {
    ev.preventDefault();
    const { worldW, worldH } = currentWorldSize();
    const minZoom = getMinZoomForWorld(worldW, worldH);
    const { sx, sy } = canvasClientToLogical(ev);
    const before = screenToWorld(camera, sx, sy);
    const factor = ev.deltaY < 0 ? 1.16 : 0.86;
    camera.targetZoom = Math.max(minZoom, Math.min(2.6, camera.targetZoom * factor));
    camera.followAgentId = null;
    if (camera.targetZoom <= minZoom + 0.03) {
      resetCamera(camera, worldW, worldH);
    } else {
      camera.targetCx = before.wx - (sx - WORLD_LOGICAL_W / 2) / camera.targetZoom;
      camera.targetCy = before.wy - (sy - WORLD_LOGICAL_H / 2) / camera.targetZoom;
      clampCameraTarget(camera, worldW, worldH);
    }
  },
  { passive: false }
);

canvas.addEventListener('mousedown', (ev) => {
  if (ev.button !== 0 && ev.button !== 1) return;
  const { worldW, worldH } = currentWorldSize();
  const minZoom = getMinZoomForWorld(worldW, worldH);
  if (camera.zoom <= minZoom + 0.02 && camera.targetZoom <= minZoom + 0.02 && worldW <= WORLD_LOGICAL_W) return;
  const rect = canvas.getBoundingClientRect();
  dragScaleX = WORLD_LOGICAL_W / Math.max(1, rect.width);
  dragScaleY = WORLD_LOGICAL_H / Math.max(1, rect.height);
  isDraggingMap = true;
  didDragMap = false;
  dragStartClientX = ev.clientX;
  dragStartClientY = ev.clientY;
  dragStartCamCx = camera.cx;
  dragStartCamCy = camera.cy;
  camera.targetZoom = camera.zoom;
  camera.followAgentId = null;
});

window.addEventListener('mousemove', (ev) => {
  if (!isDraggingMap) return;
  const dx = ev.clientX - dragStartClientX;
  const dy = ev.clientY - dragStartClientY;
  if (Math.hypot(dx, dy) > 4) {
    didDragMap = true;
    canvas.classList.add('dragging');
  }
  const { worldW, worldH } = currentWorldSize();
  camera.targetCx = dragStartCamCx - (dx * dragScaleX) / camera.zoom;
  camera.targetCy = dragStartCamCy - (dy * dragScaleY) / camera.zoom;
  clampCameraTarget(camera, worldW, worldH);
  // Instant 1:1 tracking while dragging (zero rubbery lag)
  camera.cx = camera.targetCx;
  camera.cy = camera.targetCy;
});

window.addEventListener('mouseup', () => {
  if (!isDraggingMap) return;
  isDraggingMap = false;
  canvas.classList.remove('dragging');
});

canvas.addEventListener('mousemove', (ev) => {
  if (isDraggingMap || !snapshot) return;
  const { sx, sy } = canvasClientToLogical(ev);
  const { wx, wy } = screenToWorld(camera, sx, sy);
  const hit = hitTestWorld(snapshot, wx, wy);

  hoveredAgentId = hit.type === 'agent' ? hit.agent.id : null;
  isHoveringPlazaBoard = hit.type === 'board';
  hoveredVisitor = hit.type === 'visitor';
  hoveredPlaceId = hit.type === 'place' ? hit.place.id : null;

  // Normal resting cursor is always default arrow; finger pointer ONLY on selectable targets!
  if (hit.type === 'agent' || hit.type === 'board' || hit.type === 'visitor' || hit.type === 'place') {
    setCanvasCursor('pointer');
  } else {
    setCanvasCursor('default');
  }
});

canvas.addEventListener('contextmenu', (ev) => {
  if (!snapshot?.visitor?.active) return;
  ev.preventDefault();
  const { sx, sy } = canvasClientToLogical(ev);
  const { wx, wy } = screenToWorld(camera, sx, sy);
  const gx = Math.floor(wx / TILE_SIZE);
  const gy = Math.floor(wy / TILE_SIZE);
  if (gx >= 0 && gx < snapshot.mapWidth && gy >= 0 && gy < snapshot.mapHeight) {
    const clickedPlace = snapshot.places.find(
      (p) => isIndoorPlace(p) && gx >= p.bounds.x && gx < p.bounds.x + p.bounds.w && gy >= p.bounds.y && gy < p.bounds.y + p.bounds.h
    );
    if (clickedPlace?.door) {
      sendCommand({ type: 'move_visitor', x: clickedPlace.door.x, y: clickedPlace.door.y });
      showToast(`🚶 正在前往 ${clickedPlace.icon} ${clickedPlace.name} 门口`);
    } else {
      sendCommand({ type: 'move_visitor', x: gx, y: gy });
    }
  }
});

canvas.addEventListener('mouseleave', () => {
  hoveredAgentId = null;
  hoveredPlaceId = null;
  hoveredVisitor = false;
  isHoveringPlazaBoard = false;
  setCanvasCursor('default');
});

canvas.addEventListener('dblclick', (ev) => {
  if (!snapshot) return;
  const { worldW, worldH } = currentWorldSize();
  const { sx, sy } = canvasClientToLogical(ev);
  const { wx, wy } = screenToWorld(camera, sx, sy);
  if (isPointOnPlazaBoard(wx, wy, snapshot)) return;
  const gx = wx / TILE_SIZE;
  const gy = wy / TILE_SIZE;

  const hitPlace = snapshot.places.find((p) => {
    const { x, y, w, h } = p.bounds;
    return gx >= x && gx < x + w && gy >= y && gy < y + h;
  });
  if (hitPlace) {
    if (isIndoorPlace(hitPlace)) {
      selectedPlaceId = hitPlace.id;
      interiorModal.open(hitPlace.id);
      audio.playCue('click');
    } else if (camera.focusedPlaceId === hitPlace.id && camera.targetZoom > 1.5) {
      selectedPlaceId = null;
      resetCamera(camera, worldW, worldH);
    } else {
      selectedPlaceId = hitPlace.id;
      focusPlaceCamera(camera, hitPlace, worldW, worldH);
      audio.playCue('click');
    }
    if (snapshot) renderRoomDetailCard(snapshot);
  } else if (camera.targetZoom > getMinZoomForWorld(worldW, worldH) + 0.08) {
    selectedPlaceId = null;
    resetCamera(camera, worldW, worldH);
    if (snapshot) renderRoomDetailCard(snapshot);
  }
});

canvas.addEventListener('click', (ev) => {
  if (!snapshot) return;
  if (didDragMap) {
    didDragMap = false;
    return;
  }
  if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
    document.activeElement.blur();
  }
  const { sx, sy } = canvasClientToLogical(ev);
  const { wx, wy } = screenToWorld(camera, sx, sy);
  const hit = hitTestWorld(snapshot, wx, wy);

  // 1. Click a resident -> select with crisp highlight frame & open Personal Resident view!
  if (hit.type === 'agent') {
    selectAgent(hit.agent.id, true, true);
    audio.playCue('click');
    return;
  }

  // 2. Click the Plaza Bulletin & Newsstand Board -> open interactive pinboard!
  if (hit.type === 'board') {
    audio.playCue('click');
    openBulletinModal();
    return;
  }

  // 3. Click on visitor -> hint Enter key
  if (hit.type === 'visitor') {
    showToast('⏎ 按 Enter 键与身边居民搭话或逛当前店铺');
    return;
  }

  // 4. Click a room / building -> ALWAYS select room & show who is inside!
  if (hit.type === 'place') {
    const p = hit.place;
    const { worldW, worldH } = currentWorldSize();
    selectedAgentId = null;
    camera.followAgentId = null;
    if (hit.onTitlePill) {
      if (camera.focusedPlaceId === p.id && camera.targetZoom > 1.5) {
        selectedPlaceId = null;
        resetCamera(camera, worldW, worldH);
      } else {
        selectedPlaceId = p.id;
        focusPlaceCamera(camera, p, worldW, worldH);
        audio.playCue('click');
      }
      renderHUD(snapshot);
      return;
    }

    selectedPlaceId = p.id;
    audio.playCue('click');
    renderHUD(snapshot);
    return;
  }

  // 5. Click empty street/grass -> deselect EVERYTHING (residents + rooms) & restore default pointer!
  const hadSelection = clearAllSelections();
  hoveredAgentId = null;
  hoveredPlaceId = null;
  hoveredVisitor = false;
  isHoveringPlazaBoard = false;
  setCanvasCursor('default');

  if (!hadSelection && snapshot.visitor?.active) {
    const gx = Math.floor(wx / TILE_SIZE);
    const gy = Math.floor(wy / TILE_SIZE);
    if (gx >= 0 && gx < snapshot.mapWidth && gy >= 0 && gy < snapshot.mapHeight) {
      sendCommand({ type: 'move_visitor', x: gx, y: gy });
    }
  }
});

// Floating map zoom & follow controls
document.getElementById('btnZoomIn')?.addEventListener('click', () => {
  const { worldW, worldH } = currentWorldSize();
  camera.targetZoom = Math.min(2.6, camera.targetZoom + 0.35);
  clampCameraTarget(camera, worldW, worldH);
});

document.getElementById('btnZoomOut')?.addEventListener('click', () => {
  const { worldW, worldH } = currentWorldSize();
  const minZoom = getMinZoomForWorld(worldW, worldH);
  camera.targetZoom = Math.max(minZoom, camera.targetZoom - 0.35);
  if (camera.targetZoom <= minZoom + 0.03) resetCamera(camera, worldW, worldH);
  else clampCameraTarget(camera, worldW, worldH);
});

document.getElementById('btnZoomReset')?.addEventListener('click', () => {
  const { worldW, worldH } = currentWorldSize();
  selectedPlaceId = null;
  resetCamera(camera, worldW, worldH);
  if (snapshot) renderRoomDetailCard(snapshot);
});

function syncAudioButton(): void {
  const btn = document.getElementById('btnToggleAudio');
  if (!btn) return;
  const muted = audio.isMuted();
  btn.textContent = muted ? '🔇' : '🔊';
  btn.classList.toggle('active', !muted);
  btn.title = muted ? '已静音（点击开启背景音乐与音效）' : '背景音乐与音效已开启（点击静音）';
}
syncAudioButton();

document.getElementById('btnToggleAudio')?.addEventListener('click', () => {
  audio.toggleMute();
  syncAudioButton();
});

function renderRoomDetailCard(state: WorldSnapshot): void {
  const card = document.getElementById('roomDetailCard');
  if (!card) return;
  const activePid = activeSelectedPlaceId();
  const place = activePid
    ? state.places.find((p) => p.id === activePid)
    : null;
  if (!place) {
    card.classList.add('hidden');
    lastRoomCardSig = '';
    return;
  }

  const present = state.agents.filter((a) => a.currentPlaceId === place.id);
  const posters = (state.messages ?? []).filter(
    (m) => m.status === 'active' && m.source === 'post' && m.targetPlaceId === place.id
  );
  const placeConvs = (state.conversations ?? [])
    .filter((c) => c.placeName === place.name)
    .slice(0, 2);
  const shopItems = getPlaceShopItems(state, place.id);
  const visitor = state.visitor;
  const visitorHere = Boolean(visitor?.active) && visitor?.currentPlaceId === place.id;

  const isZoomedOnPlace = camera.focusedPlaceId === place.id && camera.targetZoom > 1.5;
  const sig = JSON.stringify({
    id: place.id,
    zoomed: isZoomedOnPlace,
    present: present.map((a) => [a.id, a.name, a.status, a.currentActivity]),
    posters: posters.map((m) => m.id),
    convs: placeConvs.map((c) => c.id),
    vActive: Boolean(visitor?.active),
    vPlace: visitor?.currentPlaceId ?? null,
    vCoins: visitor?.coins ?? 0,
    vInv: visitor?.inventory?.length ?? 0,
    bulletinCount: place.id === 'park' ? (state.bulletinPosts ?? []).length : 0,
  });
  if (sig === lastRoomCardSig && !card.classList.contains('hidden')) return;
  lastRoomCardSig = sig;

  card.classList.remove('hidden');
  card.innerHTML = `
    <div class="room-card-head">
      <strong>${escapeHtml(place.icon)} ${escapeHtml(place.name)}</strong>
      <div style="display:flex;align-items:center;gap:5px">
        ${
          visitor?.active && !visitorHere
            ? `<button type="button" class="room-walk-btn" data-room-walk="${escapeHtml(place.id)}">🚶 走进来</button>`
            : ''
        }
        ${
          isIndoorPlace(place)
            ? `<button type="button" id="btnEnterInteriorRoom" class="room-walk-btn" title="进入宽敞的 10×8 室内装修与互动视图">🚪 进入室内</button>`
            : !isZoomedOnPlace
            ? `<button type="button" id="btnZoomIntoRoom" class="room-walk-btn" title="放大查看区域">🔍 放大</button>`
            : ''
        }
        <button type="button" id="btnCloseRoomCard" class="icon-btn" title="关闭房间详情">✕</button>
      </div>
    </div>
    ${
      place.id === 'park'
        ? `<button type="button" id="btnOpenPlazaBoardFromCard" class="primary-btn" style="padding:6px 10px;font-size:12px">📰 打开广场报刊栏（${(state.bulletinPosts ?? []).length} 张报纸/告示）</button>`
        : ''
    }
    <div>
      <div class="room-card-sec-title">👥 当前在场 (${present.length + (visitorHere ? 1 : 0)})</div>
      ${
        present.length > 0 || visitorHere
          ? `<div class="room-people-row">${
              visitorHere
                ? `<span class="room-person-btn" style="border-color:#fbbf24;cursor:default">${renderChibiSvg(visitor.appearance, 18)}<span>⭐ ${escapeHtml(visitor.name)}（你）</span></span>`
                : ''
            }${present
              .map(
                (a) =>
                  `<button type="button" class="room-person-btn" data-room-agent="${escapeHtml(a.id)}" title="${escapeHtml(a.currentActivity)}">${renderChibiSvg(resolveAgentAppearance(a), 18)}<span>${escapeHtml(a.name)}</span></button>`
              )
              .join('')}</div>`
          : `<div class="empty-inline">此刻空无一人</div>`
      }
    </div>
    ${
      posters.length > 0
        ? `<div><div class="room-card-sec-title">📜 墙上告示</div>${posters
            .map((m) => `<div class="room-poster-box"><strong>${escapeHtml(m.title)}</strong>：${escapeHtml(m.content)}</div>`)
            .join('')}</div>`
        : ''
    }
    ${
      shopItems.length > 0
        ? `<div>
            <div class="room-card-sec-title room-shop-head">
              <span>🛍️ 本店特产${
                visitorHere
                  ? `（访客 🪙 ${visitor.coins}）`
                  : visitor?.active
                  ? '（需走进本店购买）'
                  : '（化身访客进店可购买）'
              }</span>
              ${
                visitor?.active && !visitorHere
                  ? `<button type="button" class="room-walk-btn" data-room-walk="${escapeHtml(place.id)}">🚶 走过来</button>`
                  : ''
              }
            </div>
            <div class="room-shop-list">${shopItems
              .map((cat) => {
                const canBuy =
                  visitorHere &&
                  (visitor?.coins ?? 0) >= cat.price &&
                  (visitor?.inventory?.length ?? 0) < MAX_INVENTORY_SIZE;
                return `<div class="shop-row"><span>${escapeHtml(cat.emoji)} ${escapeHtml(cat.name)}</span><button type="button" class="shop-buy-btn" data-room-buy="${escapeHtml(cat.itemId)}" ${canBuy ? '' : 'disabled'}>🪙 ${cat.price}</button></div>`;
              })
              .join('')}</div>
          </div>`
        : ''
    }
    ${
      placeConvs.length > 0
        ? `<div><div class="room-card-sec-title">💬 近期对话</div>${placeConvs
            .map(
              (c) =>
                `<div class="room-conv-line"><strong>${escapeHtml((c.allParticipantNames ?? c.participantNames).join(' · '))}</strong> (${escapeHtml(c.startTimeStr)})</div>`
            )
            .join('')}</div>`
        : ''
    }
  `;

  card.querySelector('#btnCloseRoomCard')?.addEventListener('click', () => {
    selectedPlaceId = null;
    if (camera.focusedPlaceId) resetCamera(camera);
    renderRoomDetailCard(state);
  });
  card.querySelector('#btnEnterInteriorRoom')?.addEventListener('click', () => {
    interiorModal.open(place.id);
    audio.playCue('click');
  });
  card.querySelector('#btnZoomIntoRoom')?.addEventListener('click', () => {
    const { worldW, worldH } = currentWorldSize();
    focusPlaceCamera(camera, place, worldW, worldH);
    audio.playCue('click');
    renderRoomDetailCard(state);
  });
  card.querySelector('#btnOpenPlazaBoardFromCard')?.addEventListener('click', () => {
    audio.playCue('click');
    openBulletinModal();
  });
  card.querySelectorAll<HTMLButtonElement>('[data-room-agent]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.roomAgent;
      if (id) selectAgent(id, true, true);
    });
  });
  card.querySelectorAll<HTMLButtonElement>('[data-room-walk]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const dest = place.spots[0] ?? place.door;
      if (dest) {
        sendCommand({ type: 'move_visitor', x: dest.x, y: dest.y });
        showToast(`🚶 正在前往 ${place.icon} ${place.name}，进店后按 Enter 即可互动`);
      }
    });
  });
  card.querySelectorAll<HTMLButtonElement>('[data-room-buy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const itemId = btn.dataset.roomBuy;
      if (itemId) {
        sendCommand({ type: 'visitor_buy_item', itemId });
        audio.playCue('gift');
      }
    });
  });
}

document.getElementById('btnFollowAgent')?.addEventListener('click', () => {
  if (camera.followAgentId) {
    camera.followAgentId = null;
  } else if (selectedAgentId) {
    camera.followAgentId = selectedAgentId;
    camera.focusedPlaceId = null;
    if (camera.targetZoom < 1.9) camera.targetZoom = 2.05;
  } else {
    showToast('🎯 请先在地图上点击选中一位居民后再开启跟随');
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

const PUBLIC_TAB_CONFIG: Array<{ key: PublicTabKey; btn: string; panel: string }> = [
  { key: 'radio', btn: 'tabRadio', panel: 'panelRadio' },
  { key: 'rumors', btn: 'tabRumors', panel: 'panelRumors' },
  { key: 'relations', btn: 'tabRelations', panel: 'panelRelations' },
  { key: 'build', btn: 'tabBuild', panel: 'panelBuild' },
];

const PERSONAL_TAB_CONFIG: Array<{ key: PersonalTabKey; btn: string; panel: string }> = [
  { key: 'overview', btn: 'perTabOverview', panel: 'panelPersonalOverview' },
  { key: 'schedule', btn: 'perTabSchedule', panel: 'panelPersonalSchedule' },
  { key: 'memory', btn: 'perTabMemory', panel: 'panelPersonalMemory' },
];

function updateTabUI(): void {
  document.getElementById('btnScopePublic')?.classList.toggle('active', activeScope === 'public');
  document.getElementById('btnScopePersonal')?.classList.toggle('active', activeScope === 'personal');
  document.getElementById('publicScopeView')?.classList.toggle('hidden', activeScope !== 'public');
  document.getElementById('personalScopeView')?.classList.toggle('hidden', activeScope !== 'personal');

  for (const t of PUBLIC_TAB_CONFIG) {
    document.getElementById(t.btn)?.classList.toggle('active', activePublicTab === t.key);
    document.getElementById(t.panel)?.classList.toggle('hidden', activePublicTab !== t.key);
  }
  for (const t of PERSONAL_TAB_CONFIG) {
    document.getElementById(t.btn)?.classList.toggle('active', activePersonalTab === t.key);
    document.getElementById(t.panel)?.classList.toggle('hidden', activePersonalTab !== t.key);
  }
}

function switchScope(scope: InspectorScope): void {
  activeScope = scope;
  if (scope === 'personal' && !selectedAgentId && snapshot?.agents.length) {
    selectedAgentId = snapshot.agents.some((a) => a.id === lastPersonalAgentId)
      ? lastPersonalAgentId
      : snapshot.agents[0].id;
    lastAgentPanelSig = '';
    lastStripSig = '';
  }
  updateTabUI();
  if (snapshot) renderHUD(snapshot);
}

function switchTab(tab: TabKey): void {
  if (tab === 'agent') {
    activeScope = 'personal';
  } else {
    activeScope = 'public';
    activePublicTab = tab;
  }
  updateTabUI();
  if (snapshot) renderHUD(snapshot);
}

function switchPersonalTab(tab: PersonalTabKey): void {
  activeScope = 'personal';
  activePersonalTab = tab;
  updateTabUI();
  if (snapshot) renderHUD(snapshot);
}

document.getElementById('btnScopePublic')?.addEventListener('click', () => switchScope('public'));
document.getElementById('btnScopePersonal')?.addEventListener('click', () => switchScope('personal'));

for (const t of PUBLIC_TAB_CONFIG) {
  document.getElementById(t.btn)?.addEventListener('click', () => switchTab(t.key));
}
for (const t of PERSONAL_TAB_CONFIG) {
  document.getElementById(t.btn)?.addEventListener('click', () => switchPersonalTab(t.key));
}

// 个人概览页的快捷子页跳转（如「日程 →」）
document.getElementById('personalOverview')?.addEventListener('click', (ev) => {
  const target = (ev.target as Element | null)?.closest?.<HTMLElement>('[data-personal-tab]');
  const tab = target?.dataset.personalTab as PersonalTabKey | undefined;
  if (tab) switchPersonalTab(tab);
});

document.getElementById('planView')?.addEventListener('click', (ev) => {
  const target = (ev.target as Element | null)?.closest?.<HTMLElement>('[data-open-agent]');
  const agentId = target?.dataset.openAgent;
  if (!agentId) return;
  selectAgent(agentId, false, true);
  if (snapshot) renderHUD(snapshot);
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
    bustOnly: true,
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
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    if (pendingVisitorChatTargetId) {
      const targetId = pendingVisitorChatTargetId;
      pendingVisitorChatTargetId = null;
      const target = snapshot?.agents.find((a) => a.id === targetId);
      const vState = snapshot?.visitor;
      if (target && vState && isAgentNearVisitor({ ...vState, active: true }, target)) {
        visitorChatTargetId = targetId;
        openVisitorModal();
      } else if (target) {
        sendCommand({ type: 'move_visitor', x: target.x, y: target.y });
        showToast(`🚶 访客「${vName}」已进镇，正走向 ${target.name}（靠近后按 Enter 搭话）`);
      } else {
        showToast(`🚶 访客「${vName}」已进入小镇！WASD / 点击空地走动，按 Enter 互动`);
      }
    } else {
      showToast(`🚶 访客「${vName}」已进入小镇！WASD / 点击空地走动，靠近居民或进店后按 Enter 互动`);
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
const CLIENT_SEASON_ORDER: SeasonType[] = ['spring', 'summer', 'autumn', 'winter'];

document.getElementById('btnSeason')?.addEventListener('click', () => {
  const cur = snapshot?.season?.type ?? 'spring';
  const next = CLIENT_SEASON_ORDER[(CLIENT_SEASON_ORDER.indexOf(cur) + 1) % CLIENT_SEASON_ORDER.length];
  sendCommand({ type: 'set_season', season: next });
  audio.playCue('click');
});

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
const visitorModalTitle = document.getElementById('visitorModalTitle') as HTMLHeadingElement;
const visitorProfileBox = document.getElementById('visitorProfileBox') as HTMLDivElement;
const visitorBackpack = document.getElementById('visitorBackpack') as HTMLDivElement;
const visitorShopTitle = document.getElementById('visitorShopTitle') as HTMLDivElement;
const visitorShop = document.getElementById('visitorShop') as HTMLDivElement;
const visitorContactList = document.getElementById('visitorContactList') as HTMLDivElement;
const visitorContactCount = document.getElementById('visitorContactCount') as HTMLSpanElement;
const visitorConversationTitle = document.getElementById('visitorConversationTitle') as HTMLDivElement;
const visitorAffinityBadge = document.getElementById('visitorAffinityBadge') as HTMLSpanElement;
const visitorChatLog = document.getElementById('visitorChatLog') as HTMLDivElement;
const visitorGiftSelect = document.getElementById('visitorGiftSelect') as HTMLSelectElement;
const visitorSpreadRumor = document.getElementById('visitorSpreadRumor') as HTMLInputElement;
const visitorChatInput = document.getElementById('visitorChatInput') as HTMLInputElement;
const btnSendVisitorChat = document.getElementById('btnSendVisitorChat') as HTMLButtonElement;
const visitorChatForm = document.getElementById('visitorChatForm') as HTMLFormElement;
const visitorPromptBar = document.getElementById('visitorPromptBar') as HTMLButtonElement | null;
const mapLegendHint = document.getElementById('mapLegendHint') as HTMLElement | null;

let visitorChatTargetId = '';
let pendingVisitorChatTargetId: string | null = null;
let lastVisitorModalSig = '';
let lastPromptBarSig = '';
let lastLegendVisitorActive: boolean | null = null;

/**
 * WeChat-style grouping is about real elapsed time, not the fast game clock:
 * at 1x, one game minute is 0.65 real seconds, so "5 real minutes" would be ~462 game minutes
 * (and ~1385 at 3x / ~3692 at 8x) — a fixed game-minute threshold is not equivalent across speeds.
 * Message ids embed the real send time as `vmsg_<base36 Date.now()>_u|a`; group by real 5 minutes.
 */
const VISITOR_CHAT_TIME_GAP_MS = 5 * 60 * 1000;
/** Only used if a non-standard old message id has no recoverable real timestamp. */
const VISITOR_CHAT_FALLBACK_GAME_GAP_MINUTES = 60;

function visitorChatMinute(day: number, timeStr: string): number {
  const [hh, mm] = String(timeStr ?? '').split(':');
  return (Number(day) || 0) * 1440 + (Number(hh) || 0) * 60 + (Number(mm) || 0);
}

function visitorChatRealAt(message: { id: string }): number | null {
  const match = /^vmsg_([a-z0-9]+)_[ua]$/i.exec(String(message.id ?? ''));
  if (!match) return null;
  const realAt = parseInt(match[1], 36);
  return Number.isFinite(realAt) ? realAt : null;
}

function getNearbyAgentsForVisitor(state: WorldSnapshot): AgentState[] {
  const v = state.visitor;
  if (!v?.active) return [];
  return state.agents
    .filter((a) => isAgentNearVisitor(v, a))
    .sort(
      (a, b) =>
        Math.hypot(a.x - v.x, a.y - v.y) - Math.hypot(b.x - v.x, b.y - v.y)
    );
}

function getPlaceShopItems(state: WorldSnapshot, placeId: string | null) {
  if (!placeId) return [];
  return [
    ...ITEM_CATALOG.filter((i) => i.placeId === placeId),
    ...(state.customItems ?? []).filter((i) => i.placeId === placeId),
  ];
}

function renderVisitorPromptBar(state: WorldSnapshot): void {
  const v = state.visitor;
  const active = Boolean(v?.active);

  if (mapLegendHint && lastLegendVisitorActive !== active) {
    lastLegendVisitorActive = active;
    mapLegendHint.textContent = active
      ? 'WASD / 右键移动访客 · Enter 互动 · 左键点房间/小人查看 · 滚轮缩放'
      : '左键点房间看在场居民 · 双击房间放大 · 点小人看档案 · 滚轮缩放';
  }

  if (!visitorPromptBar) return;
  if (!active) {
    if (lastPromptBarSig !== 'hidden') {
      lastPromptBarSig = 'hidden';
      visitorPromptBar.classList.add('hidden');
      visitorPromptBar.classList.remove('ready', 'idle');
    }
    return;
  }

  const nearby = getNearbyAgentsForVisitor(state);
  const curPlace = state.places.find((p) => p.id === v.currentPlaceId) ?? null;
  const shopItems = getPlaceShopItems(state, v.currentPlaceId);
  const canInteract = nearby.length > 0 || shopItems.length > 0;

  const sig = JSON.stringify({
    place: curPlace?.id ?? null,
    shopCount: shopItems.length,
    nearby: nearby.map((a) => a.name),
  });
  if (sig === lastPromptBarSig) return;
  lastPromptBarSig = sig;

  visitorPromptBar.classList.remove('hidden');
  visitorPromptBar.classList.toggle('ready', canInteract);
  visitorPromptBar.classList.toggle('idle', !canInteract);

  if (canInteract) {
    const parts: string[] = [];
    if (nearby.length > 0) {
      const names =
        nearby.length <= 2
          ? nearby.map((a) => a.name).join('、')
          : `${nearby[0].name}、${nearby[1].name} 等${nearby.length}人`;
      parts.push(`与 ${names} 搭话`);
    }
    if (shopItems.length > 0 && curPlace) {
      parts.push(`逛 ${curPlace.icon}${curPlace.name}特产`);
    }
    const boardTile = getPlazaBoardTile(state);
    if (Math.hypot(v.x - boardTile.x, v.y - boardTile.y) <= 2.4) {
      parts.push('点击报刊栏看报纸');
    }
    visitorPromptBar.innerHTML = `<kbd class="visitor-prompt-kbd">Enter</kbd><span class="visitor-prompt-text">${escapeHtml(parts.join(' · '))}</span>`;
    visitorPromptBar.title = '按 Enter 键（或点击此处）触发互动';
  } else {
    const loc = curPlace ? `${curPlace.icon} ${curPlace.name}` : '小镇街道';
    visitorPromptBar.innerHTML = `<span class="visitor-prompt-text">🚶 ${escapeHtml(loc)} · 走近居民或进店后按 Enter 互动</span>`;
    visitorPromptBar.title = '用 WASD / 方向键或点击地图空地移动';
  }
}

visitorPromptBar?.addEventListener('click', () => {
  visitorPromptBar.blur();
  openVisitorModal({ fromEnter: true });
});

function openVisitorAppearanceModal(forChatAgentId?: string): void {
  pendingVisitorChatTargetId = forChatAgentId ?? null;
  charModalMode = 'visitor';
  editingAgentId = null;
  charModalCard.classList.add('edit-mode');
  const isEditing = Boolean(snapshot?.visitor?.active);
  charModalTitle.textContent = isEditing ? '🎨 调整访客形象' : '🚶 定制你的访客形象';
  charModalSub.textContent = '定制好 Q 版外观后走进小镇，走近居民或进入店铺后按 Enter 互动';
  charSubmitBtn.textContent = isEditing ? '💾 保存访客形象' : '🚶 走进小镇';
  charCapHint.textContent = `访客：${snapshot?.visitor?.name || '旅人访客'}`;
  charFootHint.textContent = '你可以随时在右上角访客面板中改名、看背包或离开小镇';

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
  const target = snapshot.agents.find((a) => a.id === agentId);
  if (!target) return;
  if (isAgentNearVisitor(snapshot.visitor, target)) {
    visitorChatTargetId = agentId;
    openVisitorModal();
  } else {
    sendCommand({ type: 'move_visitor', x: target.x, y: target.y });
    showToast(`🚶 ${target.name} 不在身边，正走过去找TA（靠近后按 Enter 搭话）`);
  }
}

function openVisitorModal(options?: { fromEnter?: boolean }): void {
  if (!snapshot?.visitor?.active) {
    openVisitorAppearanceModal();
    return;
  }
  const nearby = getNearbyAgentsForVisitor(snapshot);
  const shopItems = getPlaceShopItems(snapshot, snapshot.visitor.currentPlaceId);
  if (options?.fromEnter && nearby.length === 0 && shopItems.length === 0) {
    showToast('🚶 身边暂无可交流的居民或特产店铺，走近居民或进店后再按 Enter');
    return;
  }
  if (nearby.length > 0 && (!visitorChatTargetId || !nearby.some((a) => a.id === visitorChatTargetId))) {
    visitorChatTargetId = nearby[0].id;
  }
  lastVisitorModalSig = '';
  visitorModal.classList.remove('hidden');
  renderVisitorModal(snapshot);
  if (nearby.length > 0) {
    visitorChatInput.focus();
  }
}

function renderVisitorModal(state: WorldSnapshot): void {
  const v = state.visitor;
  if (!v) return;

  const nearbyAgents = getNearbyAgentsForVisitor(state);
  const curPlace = state.places.find((p) => p.id === v.currentPlaceId) ?? null;
  const shopItems = getPlaceShopItems(state, v.currentPlaceId);

  if (nearbyAgents.length > 0) {
    if (!visitorChatTargetId || !nearbyAgents.some((a) => a.id === visitorChatTargetId)) {
      visitorChatTargetId = nearbyAgents[0].id;
    }
  } else {
    visitorChatTargetId = '';
  }

  const targetAgent = nearbyAgents.find((a) => a.id === visitorChatTargetId) ?? null;
  const chatHistory = targetAgent ? (v.chats?.[targetAgent.id] ?? []) : [];
  const sig = JSON.stringify({
    active: v.active,
    name: v.name,
    app: v.appearance,
    coins: v.coins,
    inv: v.inventory.map((i) => i.id),
    place: v.currentPlaceId,
    shopIds: shopItems.map((i) => i.itemId),
    nearby: nearbyAgents.map((a) => [a.id, a.name, a.currentPlaceId]),
    contactAff: nearbyAgents.map((a) => [
      a.id,
      v.affinities?.[a.id] ?? 55,
      (v.chats?.[a.id]?.slice(-1)[0]?.text ?? '').slice(0, 40),
    ]),
    target: visitorChatTargetId,
    aff: targetAgent ? (v.affinities?.[targetAgent.id] ?? 55) : null,
    chatting: v.chattingWithId,
    chatLen: chatHistory.length,
    chatLast: chatHistory[chatHistory.length - 1]?.id,
  });
  if (sig === lastVisitorModalSig) return;
  lastVisitorModalSig = sig;

  visitorModalTitle.textContent = curPlace
    ? `🚶 访客互动 · ${curPlace.icon} ${curPlace.name}`
    : '🚶 访客互动 · 小镇街道';

  visitorProfileBox.innerHTML = `
    <div class="profile-avatar chibi-avatar">${renderChibiSvg(v.appearance, 42)}</div>
    <div class="visitor-profile-meta">
      <div class="visitor-profile-name">${escapeHtml(v.name)} · <span style="color:#fbbf24">🪙 ${v.coins}</span></div>
      <div class="visitor-profile-sub">📍 ${curPlace ? `${escapeHtml(curPlace.icon)} ${escapeHtml(curPlace.name)}` : '小镇街道'}</div>
    </div>
    <div class="visitor-profile-btns">
      <button type="button" id="btnEditVisitorLook" class="opt-chip">🎨 换装</button>
      <button type="button" id="btnRenameVisitor" class="opt-chip">✏️ 改名</button>
      <button type="button" id="btnLeaveTown" class="opt-chip">🚪 离开</button>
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
      : `<span class="empty-inline">空空的</span>`;

  // Shop strictly scoped to the place the visitor is currently standing inside!
  const full = v.inventory.length >= MAX_INVENTORY_SIZE;
  if (shopItems.length > 0 && curPlace) {
    visitorShopTitle.classList.remove('hidden');
    visitorShop.classList.remove('hidden');
    visitorShopTitle.textContent = '🛍️ 本处特产';
    visitorShop.innerHTML = shopItems
      .map((cat) => {
        const canBuy = !full && v.coins >= cat.price;
        return `<div class="shop-row">
      <span>${escapeHtml(cat.emoji)} ${escapeHtml(cat.name)}</span>
      <button type="button" class="shop-buy-btn" data-buy-item="${escapeHtml(cat.itemId)}" ${canBuy ? '' : 'disabled'}>🪙 ${cat.price}</button>
    </div>`;
      })
      .join('');
    visitorShop.querySelectorAll<HTMLButtonElement>('[data-buy-item]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const itemId = btn.dataset.buyItem;
        if (itemId) {
          sendCommand({ type: 'visitor_buy_item', itemId });
          audio.playCue('gift');
        }
      });
    });
  } else {
    // No shop here: hide the whole section instead of printing a long explanation.
    visitorShopTitle.classList.add('hidden');
    visitorShop.classList.add('hidden');
    visitorShopTitle.textContent = '';
    visitorShop.innerHTML = '';
  }

  // Target selector strictly scoped to nearby residents!
  const hasNearby = nearbyAgents.length > 0 && targetAgent !== null;
  visitorGiftSelect.disabled = !hasNearby;
  visitorSpreadRumor.disabled = !hasNearby;
  visitorChatInput.disabled = !hasNearby;
  btnSendVisitorChat.disabled = !hasNearby;

  if (!hasNearby) {
    visitorContactCount.textContent = '0';
    visitorContactList.innerHTML = `<div class="visitor-contact-empty">
      <span>身边暂无居民</span>
      <small>走近后会出现在这里</small>
    </div>`;
    visitorConversationTitle.textContent = '💬 还没有可搭话的居民';
    visitorAffinityBadge.textContent = '🚶 无人可聊';
    visitorGiftSelect.innerHTML = '<option value="">不送礼物</option>';
    visitorChatInput.placeholder = '走近居民后按 Enter 即可搭话…';
    visitorChatLog.innerHTML = `<div class="empty-inline" style="margin:auto;text-align:center;line-height:1.7">
      🚶 你身边暂时没有居民。<br/>
      关闭弹窗后用 <strong>WASD / 方向键</strong> 或 <strong>点击地图空地</strong> 走近居民，<br/>
      看到居民周围亮起金色光环后按 <strong>Enter</strong> 即可搭话！
    </div>`;
    return;
  }

  visitorContactCount.textContent = String(nearbyAgents.length);
  visitorContactList.innerHTML = nearbyAgents
    .map((a) => {
      const sameIndoor =
        v.currentPlaceId && v.currentPlaceId !== 'park' && a.currentPlaceId === v.currentPlaceId;
      const dist = Math.hypot(a.x - v.x, a.y - v.y).toFixed(1);
      const locNote = sameIndoor && curPlace ? `同在${curPlace.name}` : `身边 · ${dist}格`;
      const aff = v.affinities?.[a.id] ?? 55;
      const lastMsg = v.chats?.[a.id]?.slice(-1)[0]?.text ?? '';
      const preview = lastMsg || locNote;
      const active = a.id === targetAgent.id;
      return `<button type="button" class="visitor-contact ${active ? 'active' : ''}" data-visitor-target="${escapeHtml(a.id)}" title="${escapeHtml(`${a.name} · ${locNote} · 好感 ${aff}`)}">
        <span class="visitor-contact-avatar" style="background:${escapeHtml(a.avatarColor || '#475569')}">${escapeHtml(a.emoji || '🧑')}</span>
        <span class="visitor-contact-info">
          <span class="visitor-contact-name">${escapeHtml(a.name)}</span>
          <span class="visitor-contact-meta">${escapeHtml(preview)}</span>
        </span>
        ${active ? '<span class="visitor-contact-active-dot" aria-hidden="true"></span>' : ''}
      </button>`;
    })
    .join('');
  visitorConversationTitle.innerHTML = `💬 与 <strong>${escapeHtml(targetAgent.name)}</strong> 对话`;

  const aff = v.affinities?.[targetAgent.id] ?? 55;
  visitorAffinityBadge.textContent =
    aff <= 35
      ? `💢 ${targetAgent.name}戒备中 ${aff}/100`
      : aff >= 75
      ? `💖 ${targetAgent.name}亲密 ${aff}/100`
      : `❤️ ${targetAgent.name}好感 ${aff}/100`;
  visitorChatInput.placeholder =
    aff <= 35
      ? `${targetAgent.name}对你还有点防备，试着好好沟通或道个歉…`
      : `对身边的 ${targetAgent.name} 说点什么…`;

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
      💬 还没有和 ${escapeHtml(targetAgent.name)} 聊过天。<br/>打个招呼，或者顺手送一份小礼物吧！
    </div>`;
  } else {
    let previousChat: (typeof chatHistory)[number] | null = null;
    visitorChatLog.innerHTML =
      chatHistory
        .map((m) => {
          const minute = visitorChatMinute(m.day, m.timeStr);
          const realAt = visitorChatRealAt(m);
          const previousRealAt = previousChat ? visitorChatRealAt(previousChat) : null;
          const gameGap = previousChat
            ? minute - visitorChatMinute(previousChat.day, previousChat.timeStr)
            : null;
          let showTime = previousChat === null;
          if (!showTime && previousChat) {
            if (m.day !== previousChat.day) {
              showTime = true;
            } else if (realAt !== null && previousRealAt !== null) {
              // Real elapsed time, so 1x / 3x / 8x feel the same as WeChat.
              showTime = realAt < previousRealAt || realAt - previousRealAt >= VISITOR_CHAT_TIME_GAP_MS;
            } else {
              // Fallback for legacy/non-standard ids that have no real timestamp embedded.
              showTime =
                gameGap !== null &&
                (gameGap < 0 || gameGap >= VISITOR_CHAT_FALLBACK_GAME_GAP_MINUTES);
            }
          }
          previousChat = m;
          const isVisitor = m.sender === 'visitor';
          const senderName = isVisitor ? v.name : m.senderName || targetAgent.name;
          const appearance = isVisitor ? v.appearance : targetAgent.appearance;
          const avatar = `<div class="vchat-avatar ${isVisitor ? 'visitor' : 'agent'}" title="${escapeHtml(senderName)}">${renderChibiSvg(appearance, 34)}</div>`;
          const main = `<div class="vchat-main">
              <div class="vchat-name">${escapeHtml(senderName)}</div>
              <div class="vchat-bubble ${isVisitor ? 'visitor' : 'agent'}">
                ${m.giftItemName ? `<div class="vchat-gift-tag">🎁 附赠礼物：${escapeHtml(m.giftItemName)}</div>` : ''}
                <div class="vchat-text">${escapeHtml(m.text)}</div>
              </div>
            </div>`;
          return `<div class="vchat-row ${isVisitor ? 'visitor' : 'agent'}">
            ${showTime ? `<div class="vchat-time"><span>第${m.day}天 ${escapeHtml(m.timeStr)}</span></div>` : ''}
            <div class="vchat-line">${isVisitor ? main + avatar : avatar + main}</div>
          </div>`;
        })
        .join('') +
      (v.chattingWithId === targetAgent.id
        ? `<div class="vchat-row agent thinking">
            <div class="vchat-line">
              <div class="vchat-avatar agent" title="${escapeHtml(targetAgent.name)}">${renderChibiSvg(targetAgent.appearance, 34)}</div>
              <div class="vchat-main">
                <div class="vchat-name">${escapeHtml(targetAgent.name)}</div>
                <div class="vchat-bubble agent vchat-typing"><em>💭 ${escapeHtml(targetAgent.name)} 正在思考回复…</em></div>
              </div>
            </div>
          </div>`
        : '');
    visitorChatLog.scrollTop = visitorChatLog.scrollHeight;
  }
}

document.getElementById('btnOpenVisitor')?.addEventListener('click', () => {
  (document.getElementById('btnOpenVisitor') as HTMLElement | null)?.blur();
  openVisitorModal();
});
document.getElementById('btnCloseVisitor')?.addEventListener('click', () => visitorModal.classList.add('hidden'));
visitorModal.addEventListener('click', (ev) => {
  if (ev.target === visitorModal) visitorModal.classList.add('hidden');
});

visitorContactList.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-visitor-target]');
  if (!btn) return;
  const id = btn.dataset.visitorTarget;
  if (!id) return;
  visitorChatTargetId = id;
  lastVisitorModalSig = '';
  if (snapshot) renderVisitorModal(snapshot);
  visitorChatInput.focus();
});

visitorChatForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const text = visitorChatInput.value.trim();
  if (!text || !visitorChatTargetId || !snapshot) return;
  const stillNear = getNearbyAgentsForVisitor(snapshot).some((a) => a.id === visitorChatTargetId);
  if (!stillNear) {
    showToast('🚶 对方已经走远了，走近后再按 Enter 搭话');
    lastVisitorModalSig = '';
    renderVisitorModal(snapshot);
    return;
  }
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
    if (!bulletinZoomModal.classList.contains('hidden')) {
      closeBulletinZoom();
      return;
    }
    if (!bulletinModal.classList.contains('hidden')) {
      bulletinModal.classList.add('hidden');
      return;
    }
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
    if (interiorModal.isOpen()) {
      interiorModal.close();
      return;
    }
    if (!modal.classList.contains('hidden')) {
      modal.classList.add('hidden');
      return;
    }
    if (camera.targetZoom > 1.05 || camera.followAgentId || selectedPlaceId || selectedAgentId) {
      clearAllSelections();
      const { worldW, worldH } = currentWorldSize();
      resetCamera(camera, worldW, worldH);
      if (snapshot) renderRoomDetailCard(snapshot);
    }
    return;
  }

  // Enter & WASD/Arrow keys for active visitor when no input or modal is active
  if (!snapshot?.visitor?.active) return;
  const tag = (document.activeElement?.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (
    !bulletinZoomModal.classList.contains('hidden') ||
    !bulletinModal.classList.contains('hidden') ||
    !visitorModal.classList.contains('hidden') ||
    !newsModal.classList.contains('hidden') ||
    !charModal.classList.contains('hidden') ||
    !injectModal.classList.contains('hidden') ||
    !modal.classList.contains('hidden')
  ) {
    return;
  }

  if (ev.key === 'Enter' && !ev.isComposing) {
    ev.preventDefault();
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }
    openVisitorModal({ fromEnter: true });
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
    if (document.activeElement instanceof HTMLButtonElement) {
      document.activeElement.blur();
    }
    if (interiorModal.isOpen() && interiorModal.handleVisitorStep(dx, dy)) {
      return;
    }
    sendCommand({ type: 'step_visitor', dx, dy });
  }
});

// ==================== 广场报刊栏（点开看报纸，再点放大详情） ====================

const bulletinModal = document.getElementById('bulletinModal') as HTMLDivElement;
const bulletinGrid = document.getElementById('bulletinGrid') as HTMLDivElement;
const bulletinFilterRow = document.getElementById('bulletinFilterRow') as HTMLDivElement;
const bulletinComposer = document.getElementById('bulletinComposer') as HTMLFormElement;
const bulletinTitleInput = document.getElementById('bulletinTitleInput') as HTMLInputElement;
const bulletinContentInput = document.getElementById('bulletinContentInput') as HTMLTextAreaElement;
const bulletinComposeError = document.getElementById('bulletinComposeError') as HTMLSpanElement;
const bulletinZoomModal = document.getElementById('bulletinZoomModal') as HTMLDivElement;
const bulletinZoomMeta = document.getElementById('bulletinZoomMeta') as HTMLSpanElement;
const bulletinZoomSheet = document.getElementById('bulletinZoomSheet') as HTMLDivElement;

let activeBulletinFilter: 'all' | BulletinKind = 'all';
let zoomedBulletinPostId: string | null = null;
let lastBulletinSig = '';
let lastBulletinZoomSig = '';

function bulletinKindLabel(kind: BulletinKind): string {
  switch (kind) {
    case 'newspaper':
      return '📰 小镇日报';
    case 'proposal':
      return '📐 建造提案';
    case 'wish':
      return '🌟 居民需求';
    case 'appeal':
      return '📢 公开伸张';
    default:
      return '📌 广场告示';
  }
}

function voteViaLabel(via?: ConstructionVoteVia): string {
  switch (via) {
    case 'proposer':
      return '📐 提案人';
    case 'craftsman_chat':
      return '🗣️ 陆匠上门沟通';
    case 'plaza_board':
      return '📰 广场报刊栏';
    case 'gossip':
      return '💬 街坊相传';
    case 'player':
      return '🙋 玩家';
    default:
      return '';
  }
}

function openBulletinModal(filter?: 'all' | BulletinKind, autoZoomPostId?: string): void {
  if (filter) activeBulletinFilter = filter;
  lastBulletinSig = '';
  bulletinModal.classList.remove('hidden');
  if (snapshot) renderBulletinModal(snapshot);
  if (autoZoomPostId) {
    openBulletinZoom(autoZoomPostId);
  }
}

function openBulletinZoom(postId: string): void {
  zoomedBulletinPostId = postId;
  lastBulletinZoomSig = '';
  bulletinZoomModal.classList.remove('hidden');
  if (snapshot) renderBulletinZoom(snapshot);
}

function closeBulletinZoom(): void {
  zoomedBulletinPostId = null;
  bulletinZoomModal.classList.add('hidden');
}

function renderBulletinModal(state: WorldSnapshot): void {
  const posts = state.bulletinPosts ?? [];
  const filtered =
    activeBulletinFilter === 'all'
      ? posts
      : posts.filter((p) => p.kind === activeBulletinFilter);

  const sig = JSON.stringify({
    filter: activeBulletinFilter,
    posts: filtered.map((p) => [
      p.id,
      p.kind,
      p.title,
      p.readByIds.length,
      p.supporters.length,
    ]),
    projVotes: (state.projects ?? []).map((pr) => [pr.id, pr.status, pr.votes.length]),
  });
  if (sig === lastBulletinSig) return;
  lastBulletinSig = sig;

  bulletinFilterRow.querySelectorAll<HTMLButtonElement>('[data-bfilter]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.bfilter === activeBulletinFilter);
  });

  if (filtered.length === 0) {
    bulletinGrid.innerHTML = `<div class="card" style="grid-column:1/-1;text-align:center;padding:28px;color:#e2e8f0">
      📰 当前分类下暂时没有张贴报纸或告示。点击右上角「✍️ 写需求 / 伸张」或「📰 贴最新日报」吧！
    </div>`;
    return;
  }

  bulletinGrid.innerHTML = filtered
    .map((p: BulletinPost) => {
      const colorCls = `paper-${p.paperColor || (p.kind === 'newspaper' ? 'cream' : p.kind === 'proposal' ? 'sky' : p.kind === 'appeal' ? 'rose' : 'amber')}`;
      const linkedProj = p.projectId
        ? (state.projects ?? []).find((pr) => pr.id === p.projectId)
        : undefined;
      let extraPill = '';
      if (linkedProj) {
        const yes = linkedProj.votes.filter((v) => v.choice === 'approve').length;
        const no = linkedProj.votes.filter((v) => v.choice === 'reject').length;
        extraPill = `<div style="font-size:11px;font-weight:700;color:#0369a1">🗳️ ${
          linkedProj.status === 'voting'
            ? `表决中 · 👍${yes} 👎${no}`
            : linkedProj.status === 'building'
            ? `🚧 施工中 ${linkedProj.progress}%`
            : linkedProj.status === 'completed'
            ? '🎊 已竣工开业'
            : '已搁置'
        }</div>`;
      }
      return `<button type="button" class="paper-card ${colorCls}" data-zoom-bulletin="${escapeHtml(p.id)}">
        <span class="paper-pin" aria-hidden="true"></span>
        <div class="paper-kicker">
          <span class="paper-tag kind-${escapeHtml(p.kind)}">${bulletinKindLabel(p.kind)}</span>
          <span>第${p.day}天 ${escapeHtml(p.timeStr)}</span>
        </div>
        <h3 class="paper-headline">${escapeHtml(p.title)}</h3>
        <div class="paper-snippet">${escapeHtml(p.content)}</div>
        ${extraPill}
        <div class="paper-footer">
          <span>✍️ ${escapeHtml(p.authorName)}${p.supporters.length > 0 ? ` · 👍${p.supporters.length}` : ''}</span>
          <span class="paper-zoom-cue">🔍 放大细读</span>
        </div>
      </button>`;
    })
    .join('');

  bulletinGrid.querySelectorAll<HTMLButtonElement>('[data-zoom-bulletin]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.zoomBulletin;
      if (id) {
        audio.playCue('click');
        openBulletinZoom(id);
      }
    });
  });
}

function renderBulletinZoom(state: WorldSnapshot): void {
  if (!zoomedBulletinPostId) return;
  const post = (state.bulletinPosts ?? []).find((p) => p.id === zoomedBulletinPostId);
  if (!post) {
    closeBulletinZoom();
    return;
  }

  const linkedProj = post.projectId
    ? (state.projects ?? []).find((pr) => pr.id === post.projectId)
    : undefined;
  const linkedNews =
    post.kind === 'newspaper' && typeof post.newspaperDay === 'number'
      ? (state.newspapers ?? []).find((n) => n.day === post.newspaperDay)
      : undefined;

  const sig = JSON.stringify({
    post: [post.id, post.title, post.content, post.readByIds.length, post.supporters.length],
    proj: linkedProj
      ? [linkedProj.status, linkedProj.progress, linkedProj.votes.map((v) => `${v.voterId}:${v.choice}:${v.via ?? ''}`)]
      : null,
    news: linkedNews ? [linkedNews.id, linkedNews.highlights.length] : null,
    hasActiveProj: (state.projects ?? []).some((p) => p.status === 'voting' || p.status === 'building'),
  });
  if (sig === lastBulletinZoomSig) return;
  lastBulletinZoomSig = sig;

  bulletinZoomMeta.textContent = `${bulletinKindLabel(post.kind)} · 第 ${post.day} 天 ${post.timeStr} · 署名：${post.authorName}`;

  // 1. Full Broadsheet Newspaper Zoom View
  if (post.kind === 'newspaper' && linkedNews) {
    bulletinZoomSheet.innerHTML = `<div class="zoom-sheet-paper">
      <div class="zoom-masthead">
        <div class="zoom-masthead-sub">THE AGENTS TOWN CHRONICLE · 广场报刊栏特刊</div>
        <h2 class="zoom-headline">${escapeHtml(linkedNews.headline)}</h2>
        <div class="zoom-byline">
          <span>📅 纪事：第 ${linkedNews.day} 天</span>
          <span>${escapeHtml(linkedNews.weatherIcon)} ${escapeHtml(linkedNews.weatherLabel)}</span>
          <span>🗞️ 刊发于第 ${linkedNews.publishedDay} 天 ${escapeHtml(linkedNews.publishedTimeStr)}</span>
        </div>
      </div>
      <div style="text-align:center;font-size:14px;color:#475569;font-style:italic">${escapeHtml(linkedNews.subhead)}</div>
      <div class="news-stats-bar" style="justify-content:center">
        <span class="news-stat-pill">💬 对话 <strong>${linkedNews.stats.conversations}</strong></span>
        <span class="news-stat-pill">🤝 赴约 <strong>${linkedNews.stats.promisesKept}</strong></span>
        <span class="news-stat-pill">💔 爽约 <strong>${linkedNews.stats.promisesBroken}</strong></span>
        <span class="news-stat-pill">🎁 送礼 <strong>${linkedNews.stats.giftsExchanged}</strong></span>
        <span class="news-stat-pill">📡 活跃传闻 <strong>${linkedNews.stats.activeRumors}</strong></span>
      </div>
      <div class="zoom-news-highlights">
        ${linkedNews.highlights
          .map(
            (h) => `<article class="zoom-news-col">
            <h4>${escapeHtml(h.icon)} ${escapeHtml(h.title)}</h4>
            <p>${escapeHtml(h.detail)}</p>
          </article>`
          )
          .join('')}
      </div>
    </div>`;
    return;
  }

  // 2. Full Construction Proposal Blueprint Poster Zoom View
  if (post.kind === 'proposal' && linkedProj) {
    const bp = linkedProj.blueprint;
    let yesW = 0;
    let noW = 0;
    for (const v of linkedProj.votes) {
      const w = v.voterId === 'player' ? 2 : 1;
      if (v.choice === 'approve') yesW += w;
      else noW += w;
    }
    const totalW = Math.max(1, yesW + noW);
    const yesPct = Math.round((yesW / totalW) * 100);
    const playerVote = linkedProj.votes.find((v) => v.voterId === 'player');
    const byChat = linkedProj.votes.filter((v) => v.via === 'craftsman_chat').length;
    const byBoard = linkedProj.votes.filter((v) => v.via === 'plaza_board').length;
    const byGossip = linkedProj.votes.filter((v) => v.via === 'gossip').length;

    bulletinZoomSheet.innerHTML = `<div class="zoom-sheet-paper">
      <div class="zoom-masthead">
        <div class="zoom-masthead-sub">小镇共建公示海报 · 陆匠建筑工坊张贴</div>
        <h2 class="zoom-headline">${escapeHtml(bp.icon)} 新建提案：${escapeHtml(bp.name)}</h2>
        <div class="zoom-byline">
          <span>💡 灵感源自：${escapeHtml(bp.proposerName)}</span>
          <span>🔨 提案工匠：${escapeHtml(post.authorName)}</span>
          <span>📅 第 ${post.day} 天 ${escapeHtml(post.timeStr)} 公示</span>
        </div>
      </div>

      <div class="zoom-body-text">${escapeHtml(bp.description)}</div>

      <div class="zoom-proposal-box">
        <div style="font-size:13px;font-weight:700;color:#0c4a6e">📐 室内陈设与特产规划</div>
        <div class="furniture-tags">
          ${bp.furniture.map((f) => `<span class="furniture-tag" style="background:#e0f2fe;color:#0c4a6e;border-color:#7dd3fc">${escapeHtml(FURNITURE_LABEL_ZH[f] ?? f)}</span>`).join('')}
          ${
            bp.specialtyItem
              ? `<span class="furniture-tag" style="background:#fef3c7;color:#78350f;border-color:#fcd34d">🛍️ 拟售特产：${escapeHtml(bp.specialtyItem.emoji)}${escapeHtml(bp.specialtyItem.name)} (🪙${bp.specialtyItem.price})</span>`
              : ''
          }
        </div>
        <div style="font-size:12px;color:#0369a1">
          📣 传播轨迹：🗣️ 陆匠上门沟通 <strong>${byChat}</strong> 人 · 📰 广场报刊栏阅览 <strong>${byBoard}</strong> 人 · 💬 街坊相传 <strong>${byGossip}</strong> 人
        </div>
        <div>
          <div style="display:flex;justify-content:space-between;font-size:12px;font-weight:700;margin-bottom:4px">
            <span style="color:#15803d">👍 赞成权重 ${yesW}</span>
            <span style="color:#b91c1c">👎 暂缓权重 ${noW}</span>
          </div>
          <div class="vote-meter">
            <div class="vote-meter-yes" style="width:${yesPct}%"></div>
            <div class="vote-meter-no" style="width:${100 - yesPct}%"></div>
          </div>
        </div>
        ${
          linkedProj.status === 'voting'
            ? `<div class="vote-actions">
                <button type="button" class="vote-btn approve ${playerVote?.choice === 'approve' ? 'picked' : ''}" data-zoom-vote="approve" data-proj-id="${escapeHtml(linkedProj.id)}" style="color:#14532d">👍 在海报签字赞成 (×2)</button>
                <button type="button" class="vote-btn reject ${playerVote?.choice === 'reject' ? 'picked' : ''}" data-zoom-vote="reject" data-proj-id="${escapeHtml(linkedProj.id)}" style="color:#7f1d1d">👎 签字暂缓搁置 (×2)</button>
              </div>`
            : `<div style="font-size:12.5px;font-weight:700;color:#0369a1">当前状态：${
                linkedProj.status === 'building'
                  ? `🚧 已通过表决，正在新地块施工中（${linkedProj.progress}%）`
                  : linkedProj.status === 'completed'
                  ? '🎊 已竣工开业！'
                  : '🗂️ 本次提案已暂缓搁置'
              }</div>`
        }
      </div>

      <div style="display:flex;flex-direction:column;gap:6px">
        <div style="font-size:13px;font-weight:700;color:#334155">✍️ 街坊签字表态记录 (${linkedProj.votes.length})</div>
        ${linkedProj.votes
          .map(
            (v) => `<div class="zoom-vote-row">
              <strong>${v.choice === 'approve' ? '👍' : '👎'} ${escapeHtml(v.voterName)}</strong>
              ${voteViaLabel(v.via) ? `<span class="vote-via-tag">${escapeHtml(voteViaLabel(v.via))}</span>` : ''}
              <span>：${escapeHtml(v.reason)}</span>
              <span style="margin-left:auto;font-size:11px;color:#64748b">${escapeHtml(v.timeStr)}</span>
            </div>`
          )
          .join('')}
      </div>
    </div>`;

    bulletinZoomSheet.querySelectorAll<HTMLButtonElement>('[data-zoom-vote]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const choice = btn.dataset.zoomVote === 'reject' ? 'reject' : 'approve';
        const projectId = btn.dataset.projId;
        if (projectId) {
          sendCommand({ type: 'vote_construction', projectId, choice });
          audio.playCue('click');
          showToast(choice === 'approve' ? '👍 你在提案海报上签字赞成了！' : '👎 你在提案海报上签字暂缓');
        }
      });
    });
    return;
  }

  // 3. Full Community Wish / Appeal / Notice Sheet Zoom View
  const playerSupported = post.supporters.some((s) => s.id === 'player');
  const readerNames = post.readByIds
    .map((id) => state.agents.find((a) => a.id === id)?.name)
    .filter(Boolean) as string[];
  const hasActiveProj = (state.projects ?? []).some(
    (p) => p.status === 'voting' || p.status === 'building'
  );

  bulletinZoomSheet.innerHTML = `<div class="zoom-sheet-paper">
    <div class="zoom-masthead">
      <div class="zoom-masthead-sub">${
        post.kind === 'wish'
          ? '中心银杏广场 · 居民需求与心愿征集栏'
          : '中心银杏广场 · 公开伸张与邻里建言栏'
      }</div>
      <h2 class="zoom-headline">${escapeHtml(post.title)}</h2>
      <div class="zoom-byline">
        <span>✍️ 执笔人：<strong>${escapeHtml(post.authorName)}</strong>${post.authorRole ? `（${escapeHtml(post.authorRole)}）` : ''}</span>
        <span>🕒 第 ${post.day} 天 ${escapeHtml(post.timeStr)} 张贴</span>
      </div>
    </div>

    <div class="zoom-body-text">${escapeHtml(post.content)}</div>

    <div class="zoom-signatures">
      <div>👀 <strong>广场驻足阅览 (${readerNames.length})：</strong>${
        readerNames.length > 0 ? escapeHtml(readerNames.join('、')) : '刚贴上去，等待路过街坊驻足查看…'
      }</div>
      <div>✍️ <strong>附议支持 (${post.supporters.length})：</strong>${
        post.supporters.length > 0
          ? escapeHtml(post.supporters.map((s) => s.name).join('、'))
          : '还没有人附议，成为第一个签名支持的人吧！'
      }</div>
    </div>

    <div class="zoom-actions-bar">
      <button type="button" id="btnZoomSupportPost" class="primary-btn">${
        playerSupported ? '✅ 已附议签名（点击取消）' : '👍 附议签名支持'
      }</button>
      ${
        post.kind === 'wish' && !hasActiveProj
          ? `<button type="button" id="btnZoomPitchToCraftsman" class="chip-btn" style="background:#0284c7;color:#fff;border-color:#0369a1">📐 递给陆匠画蓝图</button>`
          : ''
      }
    </div>
  </div>`;

  bulletinZoomSheet.querySelector('#btnZoomSupportPost')?.addEventListener('click', () => {
    sendCommand({ type: 'support_bulletin', postId: post.id });
    audio.playCue('click');
  });
  bulletinZoomSheet.querySelector('#btnZoomPitchToCraftsman')?.addEventListener('click', () => {
    sendCommand({ type: 'trigger_blueprint_proposal', hint: post.title });
    closeBulletinZoom();
    bulletinModal.classList.add('hidden');
    switchTab('build');
    showToast(`📐 已把「${post.title}」递给陆匠参考画蓝图！`);
  });
}

document.getElementById('btnCloseBulletin')?.addEventListener('click', () => {
  bulletinModal.classList.add('hidden');
});
bulletinModal.addEventListener('click', (ev) => {
  if (ev.target === bulletinModal) bulletinModal.classList.add('hidden');
});
document.getElementById('btnCloseBulletinZoom')?.addEventListener('click', closeBulletinZoom);
document.getElementById('btnBackToBulletin')?.addEventListener('click', closeBulletinZoom);
bulletinZoomModal.addEventListener('click', (ev) => {
  if (ev.target === bulletinZoomModal) closeBulletinZoom();
});

document.getElementById('btnBulletinPrintNews')?.addEventListener('click', () => {
  sendCommand({ type: 'generate_newspaper' });
  showToast('📰 已印制最新一期《小镇日报》并贴到广场报刊栏！');
});

document.getElementById('btnToggleBulletinCompose')?.addEventListener('click', () => {
  bulletinComposer.classList.toggle('hidden');
  bulletinComposeError.classList.add('hidden');
  if (!bulletinComposer.classList.contains('hidden')) {
    bulletinTitleInput.focus();
  }
});

document.getElementById('btnCancelBulletinCompose')?.addEventListener('click', () => {
  bulletinComposer.classList.add('hidden');
  bulletinComposeError.classList.add('hidden');
});

bulletinComposer.querySelectorAll<HTMLInputElement>('input[name="bulletinKind"]').forEach((radio) => {
  radio.addEventListener('change', () => {
    bulletinComposer.querySelectorAll<HTMLElement>('.bulletin-kind-opt').forEach((lbl) => {
      const inp = lbl.querySelector<HTMLInputElement>('input');
      lbl.classList.toggle('selected', Boolean(inp?.checked));
    });
  });
});

bulletinComposer.addEventListener('submit', (ev) => {
  ev.preventDefault();
  bulletinComposeError.classList.add('hidden');
  const title = bulletinTitleInput.value.trim();
  const content = bulletinContentInput.value.trim();
  if (!title) {
    bulletinComposeError.textContent = '请写一个简短标题';
    bulletinComposeError.classList.remove('hidden');
    bulletinTitleInput.focus();
    return;
  }
  if (!content) {
    bulletinComposeError.textContent = '请填写详细的需求或伸张内容';
    bulletinComposeError.classList.remove('hidden');
    bulletinContentInput.focus();
    return;
  }
  const checkedKind = bulletinComposer.querySelector<HTMLInputElement>('input[name="bulletinKind"]:checked')?.value;
  const kind: 'wish' | 'appeal' = checkedKind === 'appeal' ? 'appeal' : 'wish';
  const sent = sendCommand({ type: 'post_bulletin', kind, title, content });
  if (!sent) {
    bulletinComposeError.textContent = '尚未连接到小镇服务，请稍候重试';
    bulletinComposeError.classList.remove('hidden');
    return;
  }
  bulletinTitleInput.value = '';
  bulletinContentInput.value = '';
  bulletinComposer.classList.add('hidden');
  activeBulletinFilter = 'all';
  audio.playCue('click');
  showToast(`📌 已将「${title}」贴到广场报刊栏！路过居民会驻足阅读`);
});

bulletinFilterRow.querySelectorAll<HTMLButtonElement>('[data-bfilter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeBulletinFilter = (btn.dataset.bfilter as 'all' | BulletinKind) || 'all';
    lastBulletinSig = '';
    if (snapshot) renderBulletinModal(snapshot);
  });
});

// ==================== 建设（工匠陆匠 & 居民自主扩建） ====================

function renderBuildPanel(state: WorldSnapshot): void {
  const view = document.getElementById('buildView');
  if (!view) return;

  const craftsman = state.agents.find((a) => a.id === CRAFTSMAN_ID || a.isCraftsman);
  const projects = state.projects ?? [];
  const sig = JSON.stringify({
    craftsman: craftsman ? [craftsman.id, craftsman.currentActivity, craftsman.status] : null,
    projects: projects.map((p) => [
      p.id,
      p.status,
      p.postedAtPlaza ?? false,
      p.progress,
      p.votes.length,
      p.votes.map((v) => `${v.voterId}:${v.choice}:${v.via ?? ''}`),
    ]),
    placesCount: state.places.length,
  });
  if (sig === lastBuildSig) return;
  lastBuildSig = sig;

  const prevHintInput = document.getElementById('buildProposalHint') as HTMLInputElement | null;
  const savedHint = prevHintInput?.value ?? '';

  const activeVoting = projects.find((p) => p.status === 'voting');
  const activeBuilding = projects.find((p) => p.status === 'building');
  const completed = projects.filter((p) => p.status === 'completed');
  const rejected = projects.filter((p) => p.status === 'rejected').slice(0, 3);

  const craftsmanCard = craftsman
    ? `<div class="card build-card">
        <div class="build-head">
          <div style="display:flex;align-items:center;gap:8px">
            <div class="chip-avatar chibi-avatar">${renderChibiSvg(resolveAgentAppearance(craftsman), 34)}</div>
            <div>
              <strong>🔨 ${escapeHtml(craftsman.name)}</strong>
              <div style="font-size:11px;color:#94a3b8">${escapeHtml(craftsman.currentActivity)}</div>
            </div>
          </div>
          <div style="display:flex;gap:5px">
            <button type="button" class="mini-link-btn" id="btnChatCraftsman">💬 提建议</button>
            <button type="button" class="mini-link-btn" id="btnViewCraftsman">档案 →</button>
          </div>
        </div>
      </div>`
    : `<div class="card build-card" style="text-align:center;padding:18px">
        <div style="font-size:24px">🔨</div>
        <strong>尚未邀请小镇工匠</strong>
        <button type="button" id="btnRecruitCraftsman" class="primary-btn">邀请木工「陆匠」搬进小镇</button>
      </div>`;

  let activeHtml = '';
  if (activeVoting) {
    const bp = activeVoting.blueprint;
    let yesW = 0;
    let noW = 0;
    for (const v of activeVoting.votes) {
      const w = v.voterId === 'player' ? 2 : 1;
      if (v.choice === 'approve') yesW += w;
      else noW += w;
    }
    const totalW = Math.max(1, yesW + noW);
    const yesPct = Math.round((yesW / totalW) * 100);
    const noPct = 100 - yesPct;
    const playerVote = activeVoting.votes.find((v) => v.voterId === 'player');

    const residentVotedCount = state.agents.filter((a) =>
      activeVoting.votes.some((v) => v.voterId === a.id)
    ).length;
    const proposalBulletinId = (state.bulletinPosts ?? []).find(
      (b) => b.projectId === activeVoting.id
    )?.id;

    activeHtml = `<div class="card build-card">
      <div class="build-head">
        <span class="build-title">${escapeHtml(bp.icon)} ${escapeHtml(bp.name)}</span>
        <span class="build-status-pill voting">🗳️ 实地征询中</span>
      </div>
      <div class="outreach-status-banner">
        <span>${
          activeVoting.postedAtPlaza
            ? `📌 已贴于广场报刊栏 · 陆匠正逐户沟通（${residentVotedCount}/${state.agents.length} 位居民已表态）`
            : `🚶 陆匠正带着提案海报赶往广场报刊栏张贴…`
        }</span>
        ${
          proposalBulletinId
            ? `<button type="button" class="mini-link-btn" id="btnOpenProposalPoster" data-poster-id="${escapeHtml(proposalBulletinId)}">📰 看海报</button>`
            : ''
        }
      </div>
      <div style="font-size:12px;color:#cbd5e1;line-height:1.5">${escapeHtml(bp.description)}</div>
      <div style="font-size:11px;color:#94a3b8">💡 灵感源自：<strong>${escapeHtml(bp.proposerName)}</strong>${bp.specialtyItem ? ` · 拟上架特产 ${escapeHtml(bp.specialtyItem.emoji)}${escapeHtml(bp.specialtyItem.name)}` : ''}</div>
      <div class="furniture-tags">
        ${bp.furniture.map((f) => `<span class="furniture-tag">${escapeHtml(FURNITURE_LABEL_ZH[f] ?? f)}</span>`).join('')}
      </div>
      <div>
        <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:4px">
          <span style="color:#4ade80">👍 赞成 ${yesW}</span>
          <span style="color:#f87171">👎 暂缓 ${noW}</span>
        </div>
        <div class="vote-meter">
          <div class="vote-meter-yes" style="width:${yesPct}%"></div>
          <div class="vote-meter-no" style="width:${noPct}%"></div>
        </div>
      </div>
      <div class="vote-actions">
        <button type="button" class="vote-btn approve ${playerVote?.choice === 'approve' ? 'picked' : ''}" data-cast-vote="approve" data-proj-id="${escapeHtml(activeVoting.id)}">👍 赞成建造 (×2)</button>
        <button type="button" class="vote-btn reject ${playerVote?.choice === 'reject' ? 'picked' : ''}" data-cast-vote="reject" data-proj-id="${escapeHtml(activeVoting.id)}">👎 暂缓搁置 (×2)</button>
      </div>
      <div class="vote-list">
        ${activeVoting.votes
          .map(
            (v) => `<div class="vote-row"><strong>${v.choice === 'approve' ? '👍' : '👎'} ${escapeHtml(v.voterName)}</strong>${
              voteViaLabel(v.via) ? `<span class="vote-via-tag">${escapeHtml(voteViaLabel(v.via))}</span>` : ''
            }：${escapeHtml(v.reason)}</div>`
          )
          .join('')}
      </div>
    </div>`;
  } else if (activeBuilding) {
    const bp = activeBuilding.blueprint;
    activeHtml = `<div class="card build-card">
      <div class="build-head">
        <span class="build-title">${escapeHtml(bp.icon)} ${escapeHtml(bp.name)}</span>
        <span class="build-status-pill building">🚧 施工中 ${activeBuilding.progress}%</span>
      </div>
      <div style="font-size:12px;color:#cbd5e1">${escapeHtml(bp.description)}</div>
      <div class="goal-track"><div class="goal-fill" style="width:${activeBuilding.progress}%"></div></div>
      <div class="furniture-tags">
        ${bp.furniture.map((f) => `<span class="furniture-tag">${escapeHtml(FURNITURE_LABEL_ZH[f] ?? f)}</span>`).join('')}
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center">
        <span style="font-size:11px;color:#94a3b8">找陆匠聊聊天或送杯咖啡可加速施工</span>
        <button type="button" class="small-btn" id="btnFocusSite">🔍 定位工地</button>
      </div>
    </div>`;
  } else if (craftsman) {
    activeHtml = `<div class="card build-card">
      <div class="section-title"><span>📐 新区域构思</span><span class="section-note">全镇自由演化</span></div>
      <div class="build-hint-row">
        <input id="buildProposalHint" type="text" maxlength="40" placeholder="留空由居民自由构思，或写个灵感…" value="${escapeHtml(savedHint)}" />
        <button type="button" id="btnTriggerProposal" class="small-btn">构思蓝图</button>
      </div>
    </div>`;
  }

  const completedHtml =
    completed.length > 0
      ? `<div class="card build-card">
          <div class="section-title"><span>🏛️ 居民共建地标 (${completed.length})</span></div>
          ${completed
            .map(
              (p: ConstructionProject) => `<div class="shop-row">
                <span>${escapeHtml(p.blueprint.icon)} <strong>${escapeHtml(p.blueprint.name)}</strong> <small style="color:#94a3b8">第${p.completedDay ?? p.createdDay}天落成</small></span>
                <button type="button" class="mini-link-btn" data-zoom-place="${escapeHtml(p.blueprint.id)}">查看内部 →</button>
              </div>`
            )
            .join('')}
        </div>`
      : '';

  const rejectedHtml =
    rejected.length > 0
      ? `<div class="card build-card">
          <div class="section-title"><span>🗂️ 已搁置提案</span></div>
          ${rejected
            .map(
              (p) => `<div style="font-size:11.5px;color:#94a3b8">${escapeHtml(p.blueprint.icon)} ${escapeHtml(p.blueprint.name)}（第${p.createdDay}天未通过）</div>`
            )
            .join('')}
        </div>`
      : '';

  view.innerHTML = `${craftsmanCard}${activeHtml}${completedHtml}${rejectedHtml}`;

  view.querySelector('#btnRecruitCraftsman')?.addEventListener('click', () => {
    sendCommand({ type: 'recruit_craftsman' });
    showToast('🔨 欢迎建筑木工「陆匠」搬进小镇！');
  });
  view.querySelector('#btnViewCraftsman')?.addEventListener('click', () => {
    if (craftsman) selectAgent(craftsman.id, true, true);
  });
  view.querySelector('#btnChatCraftsman')?.addEventListener('click', () => {
    if (craftsman) openVisitorChatForAgent(craftsman.id);
  });
  view.querySelector<HTMLButtonElement>('#btnOpenProposalPoster')?.addEventListener('click', (ev) => {
    const pid = (ev.currentTarget as HTMLButtonElement).dataset.posterId;
    audio.playCue('click');
    openBulletinModal('proposal', pid);
  });
  view.querySelector('#btnTriggerProposal')?.addEventListener('click', () => {
    const hint = (document.getElementById('buildProposalHint') as HTMLInputElement | null)?.value.trim();
    sendCommand({ type: 'trigger_blueprint_proposal', hint: hint || undefined });
    showToast('📐 陆匠正在结合大家的心愿构思新蓝图…');
  });
  view.querySelectorAll<HTMLButtonElement>('[data-cast-vote]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const choice = btn.dataset.castVote === 'reject' ? 'reject' : 'approve';
      const projectId = btn.dataset.projId;
      if (projectId) {
        sendCommand({ type: 'vote_construction', projectId, choice });
        audio.playCue('click');
        showToast(choice === 'approve' ? '👍 你投出了赞成票！' : '👎 你投出了暂缓票');
      }
    });
  });
  view.querySelector('#btnFocusSite')?.addEventListener('click', () => {
    if (activeBuilding?.plotBounds) {
      const { worldW, worldH } = currentWorldSize();
      focusBoundsCamera(camera, activeBuilding.plotBounds, null, worldW, worldH);
      audio.playCue('click');
    }
  });
  view.querySelectorAll<HTMLButtonElement>('[data-zoom-place]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = btn.dataset.zoomPlace;
      const pl = state.places.find((x) => x.id === pid);
      if (pl) {
        if (isIndoorPlace(pl)) {
          interiorModal.open(pl.id);
        } else {
          const { worldW, worldH } = currentWorldSize();
          focusPlaceCamera(camera, pl, worldW, worldH);
          renderRoomDetailCard(state);
        }
        audio.playCue('click');
      }
    });
  });
}

updateTabUI();
updateInjectModeUI();
connectWS();
requestAnimationFrame(drawWorld);
