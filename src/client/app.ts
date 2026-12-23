import type {
  AgentState,
  ClientCommand,
  Place,
  RelationshipEdge,
  WorldSnapshot,
} from '../sim/types.js';

const TILE_SIZE = 34;

interface VisualPos {
  x: number;
  y: number;
}

let snapshot: WorldSnapshot | null = null;
let selectedAgentId: string = 'linxia';
let activeTab: 'agent' | 'relations' | 'radio' = 'agent';
let ws: WebSocket | null = null;

const visualPositions = new Map<string, VisualPos>();
let lastAgentPanelSig = '';
let lastRelationsSig = '';

const canvas = document.getElementById('townCanvas') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;

function sendCommand(cmd: ClientCommand): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(cmd));
  }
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

  if (activeTab === 'agent') {
    renderSelectedAgentPanel(state);
  } else if (activeTab === 'relations') {
    renderRelationsPanel(state);
  } else {
    renderRadioPanel(state);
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

function renderAgentStrip(state: WorldSnapshot): void {
  const strip = document.getElementById('agentStrip')!;
  strip.innerHTML = state.agents
    .map(
      (a) => `
    <button class="agent-chip ${a.id === selectedAgentId ? 'selected' : ''}" data-agent-id="${a.id}">
      <div class="chip-avatar" style="background:${a.avatarColor}">${a.emoji}</div>
      <div class="chip-info">
        <span class="chip-name">${a.name}</span>
        <span class="chip-state">${statusLabel(a.status)}</span>
      </div>
    </button>`
    )
    .join('');

  strip.querySelectorAll<HTMLButtonElement>('.agent-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedAgentId = btn.dataset.agentId!;
      lastAgentPanelSig = '';
      lastRelationsSig = '';
      if (snapshot) renderHUD(snapshot);
    });
  });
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
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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

function renderSelectedAgentPanel(state: WorldSnapshot): void {
  const agent = state.agents.find((a) => a.id === selectedAgentId);
  if (!agent) return;

  const currentHour = Math.floor(state.minuteOfDay / 60);
  const embCount = agent.memories.filter((m) => m.embedded).length;
  const sig = JSON.stringify({
    id: agent.id,
    status: agent.status,
    act: agent.currentActivity,
    place: agent.currentPlaceId,
    target: agent.targetPlaceId,
    memTop: agent.memories[0]?.id,
    memLen: agent.memories.length,
    embCount,
    hour: currentHour,
    mood: `${Math.round(agent.mood.energy / 5)}-${Math.round(agent.mood.stress / 5)}`,
  });

  if (sig === lastAgentPanelSig) return;
  lastAgentPanelSig = sig;

  const curPlace = state.places.find((p) => p.id === agent.currentPlaceId);
  const targetPlace = state.places.find((p) => p.id === agent.targetPlaceId);

  const container = document.getElementById('agentDetail')!;
  container.innerHTML = `
    <div class="card">
      <div class="profile-head">
        <div class="profile-avatar" style="background:${agent.avatarColor}">${agent.emoji}</div>
        <div class="profile-title">
          <h3>${escapeHtml(agent.name)} · <small style="font-weight:400;color:#94a3b8">${statusLabel(agent.status)}</small></h3>
          <span>${escapeHtml(agent.role)}</span>
        </div>
      </div>
      <div class="traits-row">
        ${agent.traits.map((t) => `<span class="trait-tag">${escapeHtml(t)}</span>`).join('')}
      </div>
      <p class="bio-text">${escapeHtml(agent.bio)}</p>
      <div class="speech-style-line">🗣️ 口癖风格：${escapeHtml(agent.speechStyle)}</div>
      <div class="status-line">
        <div>📍 当前位置：<strong>${curPlace ? `${curPlace.icon} ${curPlace.name}` : '小镇街道'}</strong>
          ${targetPlace && targetPlace.id !== curPlace?.id ? ` → 前往 <strong>${targetPlace.name}</strong>` : ''}
        </div>
        <div>${agent.activityEmoji} 当前行动：<strong>${escapeHtml(agent.currentActivity)}</strong></div>
        <div>🔋 精力 <strong>${Math.round(agent.mood.energy)}</strong> · 😣 压力 <strong style="color:${agent.mood.stress >= 60 ? '#f87171' : '#e2e8f0'}">${Math.round(agent.mood.stress)}</strong></div>
        <div>⚠️ 缺点：${escapeHtml(agent.flaw)}</div>
      </div>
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
                `<option value="${p.id}" ${p.id === agent.targetPlaceId ? 'selected' : ''}>${p.icon} ${p.name}</option>`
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
              return `<option value="${other.id}">与 ${other.name} (${rel ? `${rel.relationLabel} · 好感${rel.affinity}` : other.role})</option>`;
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
              <span>第${m.day}天 ${m.timeStr}</span>
              <span>${memoryTypeBadge(m)}</span>
            </div>
            <div>${escapeHtml(m.content)}</div>
          </div>`
          )
          .join('')}
      </div>
    </div>

    <div class="card">
      <div class="section-title"><span>📅 每日作息表</span></div>
      <div class="schedule-list">
        ${agent.schedule
          .map((s) => {
            const isCur = currentHour >= s.startHour && currentHour < s.endHour;
            const pl = state.places.find((p) => p.id === s.placeId);
            return `<div class="schedule-row ${isCur ? 'current' : ''}">
              <span>${String(s.startHour).padStart(2, '0')}:00-${String(s.endHour).padStart(2, '0')}:00</span>
              <span>${s.emoji} ${pl ? pl.name : ''} · ${escapeHtml(s.activity.slice(0, 13))}</span>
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
      selectedAgentId = a.id;
      lastAgentPanelSig = '';
      lastRelationsSig = '';
      renderHUD(snapshot);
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

function updateTabUI(): void {
  document.getElementById('tabAgent')!.classList.toggle('active', activeTab === 'agent');
  document.getElementById('tabRelations')!.classList.toggle('active', activeTab === 'relations');
  document.getElementById('tabRadio')!.classList.toggle('active', activeTab === 'radio');

  document.getElementById('panelAgent')!.classList.toggle('hidden', activeTab !== 'agent');
  document.getElementById('panelRelations')!.classList.toggle('hidden', activeTab !== 'relations');
  document.getElementById('panelRadio')!.classList.toggle('hidden', activeTab !== 'radio');
}

document.getElementById('tabAgent')?.addEventListener('click', () => {
  activeTab = 'agent';
  lastAgentPanelSig = '';
  updateTabUI();
  if (snapshot) renderHUD(snapshot);
});

document.getElementById('tabRelations')?.addEventListener('click', () => {
  activeTab = 'relations';
  lastRelationsSig = '';
  updateTabUI();
  if (snapshot) renderHUD(snapshot);
});

document.getElementById('tabRadio')?.addEventListener('click', () => {
  activeTab = 'radio';
  updateTabUI();
  if (snapshot) renderHUD(snapshot);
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

connectWS();
requestAnimationFrame(drawWorld);
