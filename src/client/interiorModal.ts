import {
  INTERIOR_DOOR_CELLS,
  INTERIOR_H,
  INTERIOR_W,
  isIndoorPlace,
  objectBlocksDoorway,
  objectCoversCell,
  ROOM_OBJECT_CATALOG,
} from '../sim/furniture.js';
import {
  AgentState,
  ClientCommand,
  Place,
  RoomObject,
  RoomObjectKind,
  WorldSnapshot,
} from '../sim/types.js';
import { drawChibiCanvas, renderChibiSvg } from './avatar.js';

const CELL = 64;
const WALL_TOP = 64;
const WALL_SIDE = 22;
const WALL_BOTTOM = 26;
const CANVAS_W = WALL_SIDE * 2 + INTERIOR_W * CELL; // 684
const CANVAS_H = WALL_TOP + INTERIOR_H * CELL + WALL_BOTTOM; // 602

export interface InteriorModalCallbacks {
  sendCommand: (cmd: ClientCommand) => void;
  getSnapshot: () => WorldSnapshot | null;
  selectAgent: (agentId: string) => void;
  showToast: (msg: string) => void;
}

function rRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function shade(hex: string, delta: number): string {
  const m = hex.match(/^#([0-9a-f]{6})$/i);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const c = (v: number) => Math.max(0, Math.min(255, v));
  return `#${((1 << 24) | (c(((n >> 16) & 255) + delta) << 16) | (c(((n >> 8) & 255) + delta) << 8) | c((n & 255) + delta)).toString(16).slice(1)}`;
}

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export class InteriorRoomModal {
  private overlay: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private activePlaceId: string | null = null;
  private selectedObjectId: string | null = null;
  private placingKind: RoomObjectKind | null = null;
  private hoverCell: { x: number; y: number } | null = null;
  private draggingObjectId: string | null = null;
  private dragMoved = false;
  private dragOffsetCell = { dx: 0, dy: 0 };
  private visitorCell: { x: number; y: number } = { x: 4, y: 6 };
  private lastSidebarSig = '';
  private cb: InteriorModalCallbacks;

  constructor(cb: InteriorModalCallbacks) {
    this.cb = cb;
  }

  public isOpen(): boolean {
    return Boolean(this.activePlaceId && this.overlay && !this.overlay.classList.contains('hidden'));
  }

  public getActivePlaceId(): string | null {
    return this.isOpen() ? this.activePlaceId : null;
  }

  public open(placeId: string): void {
    const snap = this.cb.getSnapshot();
    const place = snap?.places.find((p) => p.id === placeId);
    if (!place || !isIndoorPlace(place)) return;

    this.ensureDom();
    this.activePlaceId = placeId;
    this.selectedObjectId = null;
    this.placingKind = null;
    this.draggingObjectId = null;
    this.visitorCell = { x: 4, y: INTERIOR_H - 2 };
    this.lastSidebarSig = '';
    this.overlay?.classList.remove('hidden');
    this.render();
  }

  public close(): void {
    this.activePlaceId = null;
    this.selectedObjectId = null;
    this.placingKind = null;
    this.draggingObjectId = null;
    this.overlay?.classList.add('hidden');
  }

  public render(): void {
    if (!this.isOpen() || !this.activePlaceId) return;
    const snap = this.cb.getSnapshot();
    if (!snap) return;
    const place = snap.places.find((p) => p.id === this.activePlaceId);
    if (!place) {
      this.close();
      return;
    }

    this.renderHeader(snap, place);
    this.renderCanvas(snap, place);
    this.renderSidebar(snap, place);
  }

  private ensureDom(): void {
    if (this.overlay) return;
    const el = document.createElement('div');
    el.id = 'interiorRoomOverlay';
    el.className = 'interior-dock hidden';
    el.innerHTML = `
      <div class="interior-shell" role="region" aria-label="房间室内视图">
        <div class="interior-header">
          <div class="interior-title-group">
            <button type="button" id="interiorBtnBack" class="interior-back-btn">← 返回小镇</button>
            <strong id="interiorRoomTitle" class="interior-room-title">🏠 房间</strong>
            <select id="interiorRoomSwitch" class="interior-room-switch" title="切换其他小屋"></select>
          </div>
          <div class="interior-header-meta">
            <button type="button" id="interiorBtnVisitorWalk" class="small-btn hidden">🚶 走进来</button>
            <button type="button" id="interiorBtnVisitorExit" class="small-btn hidden">🚪 走出房间</button>
            <span id="interiorOccCount" class="interior-occ-pill">👥 0 人</span>
            <span id="interiorDoorOk" class="interior-door-ok">✓ 门口畅通</span>
            <span id="interiorDoorWarn" class="interior-warn hidden">💢 门口被挡住</span>
            <button type="button" id="interiorBtnClose" class="icon-btn" title="返回小镇 (Esc)">✕</button>
          </div>
        </div>
        <div class="interior-body">
          <div class="interior-canvas-wrap">
            <canvas id="interiorCanvas" width="${CANVAS_W}" height="${CANVAS_H}"></canvas>
          </div>
          <aside class="interior-sidebar" id="interiorSidebar"></aside>
        </div>
      </div>
      <div class="interior-stage-foot">
        <span>拖拽家具挪位置 · 挡住底部「出入口」会红框告警并让居民生气 · Esc 返回小镇</span>
        <span class="interior-stage-foot-note">顶部时间栏与右侧对话栏全程保留</span>
      </div>
    `;
    const host = document.querySelector('.map-stage') ?? document.body;
    host.appendChild(el);
    this.overlay = el;
    this.canvas = el.querySelector<HTMLCanvasElement>('#interiorCanvas');
    this.ctx = this.canvas?.getContext('2d') ?? null;

    el.querySelector('#interiorBtnBack')?.addEventListener('click', () => this.close());
    el.querySelector('#interiorBtnClose')?.addEventListener('click', () => this.close());
    el.querySelector('#interiorBtnVisitorWalk')?.addEventListener('click', () => {
      const snap = this.cb.getSnapshot();
      const place = snap?.places.find((p) => p.id === this.activePlaceId);
      const dest = place?.spots[0] ?? place?.door;
      if (place && dest) {
        this.cb.sendCommand({ type: 'move_visitor', x: dest.x, y: dest.y });
        this.cb.showToast(`🚶 正在前往 ${place.icon} ${place.name}`);
      }
    });
    el.querySelector('#interiorBtnVisitorExit')?.addEventListener('click', () => {
      const snap = this.cb.getSnapshot();
      const place = snap?.places.find((p) => p.id === this.activePlaceId);
      if (snap && place) this.exitVisitorFromRoom(snap, place);
    });
    el.querySelector<HTMLSelectElement>('#interiorRoomSwitch')?.addEventListener('change', (ev) => {
      const nextId = (ev.currentTarget as HTMLSelectElement).value;
      if (nextId) this.open(nextId);
    });

    this.bindCanvasEvents();
  }

  private canvasToCell(ev: MouseEvent): { x: number; y: number } | null {
    if (!this.canvas) return null;
    const rect = this.canvas.getBoundingClientRect();
    const scaleX = this.canvas.width / rect.width;
    const scaleY = this.canvas.height / rect.height;
    const px = (ev.clientX - rect.left) * scaleX;
    const py = (ev.clientY - rect.top) * scaleY;
    const cx = Math.floor((px - WALL_SIDE) / CELL);
    const cy = Math.floor((py - WALL_TOP) / CELL);
    if (cx < 0 || cx >= INTERIOR_W || cy < 0 || cy >= INTERIOR_H) return null;
    return { x: cx, y: cy };
  }

  private hitObjectAt(objects: RoomObject[], cx: number, cy: number): RoomObject | null {
    // Prefer solid objects over rugs on the same cell
    const matches = objects.filter((o) => objectCoversCell(o, cx, cy));
    if (matches.length === 0) return null;
    const solid = matches.find((o) => o.solid);
    return solid ?? matches[matches.length - 1];
  }

  private bindCanvasEvents(): void {
    const canvas = this.canvas;
    if (!canvas) return;

    canvas.addEventListener('mousedown', (ev) => {
      const snap = this.cb.getSnapshot();
      if (!snap || !this.activePlaceId) return;
      const cell = this.canvasToCell(ev);
      if (!cell) return;

      if (this.placingKind) {
        this.cb.sendCommand({
          type: 'add_room_object',
          placeId: this.activePlaceId,
          kind: this.placingKind,
          x: cell.x,
          y: cell.y,
        });
        const entry = ROOM_OBJECT_CATALOG.find((e) => e.kind === this.placingKind);
        this.cb.showToast(`✨ 已添置「${entry?.name ?? this.placingKind}」`);
        this.placingKind = null;
        this.lastSidebarSig = '';
        this.render();
        return;
      }

      const roomObjs = (snap.objects ?? []).filter((o) => o.placeId === this.activePlaceId);
      const hit = this.hitObjectAt(roomObjs, cell.x, cell.y);
      if (hit) {
        this.selectedObjectId = hit.id;
        if (hit.movable) {
          this.draggingObjectId = hit.id;
          this.dragMoved = false;
          this.dragOffsetCell = { dx: cell.x - hit.x, dy: cell.y - hit.y };
        }
      } else {
        this.selectedObjectId = null;
      }
      this.lastSidebarSig = '';
      this.render();
    });

    canvas.addEventListener('mousemove', (ev) => {
      const cell = this.canvasToCell(ev);
      this.hoverCell = cell;
      if (this.draggingObjectId && cell) {
        this.dragMoved = true;
      }
      const snap = this.cb.getSnapshot();
      const place = snap?.places.find((p) => p.id === this.activePlaceId);
      if (snap && place) this.renderCanvas(snap, place);
    });

    window.addEventListener('mouseup', () => {
      if (!this.draggingObjectId) return;
      const snap = this.cb.getSnapshot();
      const obj = snap?.objects?.find((o) => o.id === this.draggingObjectId);
      if (obj && this.dragMoved && this.hoverCell && this.activePlaceId) {
        const nx = this.hoverCell.x - this.dragOffsetCell.dx;
        const ny = this.hoverCell.y - this.dragOffsetCell.dy;
        if (nx !== obj.x || ny !== obj.y) {
          this.cb.sendCommand({
            type: 'move_room_object',
            objectId: obj.id,
            targetPlaceId: this.activePlaceId,
            x: nx,
            y: ny,
          });
        }
      }
      this.draggingObjectId = null;
      this.dragMoved = false;
      this.lastSidebarSig = '';
      this.render();
    });

    canvas.addEventListener('mouseleave', () => {
      if (!this.draggingObjectId) {
        this.hoverCell = null;
        const snap = this.cb.getSnapshot();
        const place = snap?.places.find((p) => p.id === this.activePlaceId);
        if (snap && place) this.renderCanvas(snap, place);
      }
    });
  }

  private renderHeader(snap: WorldSnapshot, place: Place): void {
    const titleEl = this.overlay?.querySelector('#interiorRoomTitle');
    if (titleEl) titleEl.textContent = `${place.icon} ${place.name}`;

    const switchEl = this.overlay?.querySelector<HTMLSelectElement>('#interiorRoomSwitch');
    if (switchEl) {
      const indoorPlaces = snap.places.filter(isIndoorPlace);
      const curSig = indoorPlaces.map((p) => p.id).join(',');
      if (switchEl.dataset.sig !== curSig) {
        switchEl.dataset.sig = curSig;
        switchEl.innerHTML = indoorPlaces
          .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.icon)} ${escapeHtml(p.name)}</option>`)
          .join('');
      }
      switchEl.value = place.id;
    }

    const roomObjs = (snap.objects ?? []).filter((o) => o.placeId === place.id);
    const doorBlocked = roomObjs.some(objectBlocksDoorway);
    this.overlay?.querySelector('#interiorDoorWarn')?.classList.toggle('hidden', !doorBlocked);
    this.overlay?.querySelector('#interiorDoorOk')?.classList.toggle('hidden', doorBlocked);

    const present = snap.agents.filter((a) => a.currentPlaceId === place.id);
    const visitorHere = Boolean(snap.visitor?.active) && snap.visitor?.currentPlaceId === place.id;
    const occEl = this.overlay?.querySelector('#interiorOccCount');
    if (occEl) occEl.textContent = `👥 ${present.length + (visitorHere ? 1 : 0)} 人在场`;

    this.overlay?.querySelector('#interiorBtnVisitorWalk')?.classList.toggle('hidden', !snap.visitor?.active || visitorHere);
    this.overlay?.querySelector('#interiorBtnVisitorExit')?.classList.toggle('hidden', !visitorHere);
  }

  public handleVisitorStep(dx: number, dy: number): boolean {
    if (!this.isOpen() || !this.activePlaceId) return false;
    const snap = this.cb.getSnapshot();
    const place = snap?.places.find((p) => p.id === this.activePlaceId);
    if (!snap || !place || !snap.visitor?.active || snap.visitor.currentPlaceId !== place.id) {
      return false;
    }

    const nx = this.visitorCell.x + Math.sign(dx);
    const ny = this.visitorCell.y + Math.sign(dy);

    // Stepping down out of the bottom doorway exits the cottage back onto the street!
    if (ny >= INTERIOR_H && INTERIOR_DOOR_CELLS.some((d) => d.x === this.visitorCell.x)) {
      this.exitVisitorFromRoom(snap, place);
      return true;
    }
    if (nx < 0 || nx >= INTERIOR_W || ny < 0 || ny >= INTERIOR_H) return true;

    const blocker = (snap.objects ?? []).find(
      (o) => o.placeId === place.id && o.solid && objectCoversCell(o, nx, ny)
    );
    if (blocker) {
      this.cb.showToast(`💢 被「${blocker.name}」挡住了！`);
      return true;
    }

    this.visitorCell = { x: nx, y: ny };
    this.renderCanvas(snap, place);
    return true;
  }

  private exitVisitorFromRoom(snap: WorldSnapshot, place: Place): void {
    const { x, y, w, h } = place.bounds;
    const door = place.door ?? { x: x + Math.floor(w / 2), y: y + h - 1 };
    const candidates = [
      { x: door.x, y: door.y + 1 },
      { x: door.x, y: door.y - 1 },
      { x: door.x - 1, y: door.y },
      { x: door.x + 1, y: door.y },
    ];
    const outside = candidates.find((pt) => {
      if (pt.y < 0 || pt.y >= snap.mapHeight || pt.x < 0 || pt.x >= snap.mapWidth) return false;
      const inPlace = pt.x >= x && pt.x < x + w && pt.y >= y && pt.y < y + h;
      if (inPlace) return false;
      const t = snap.tiles[pt.y]?.[pt.x];
      return t === 'road' || t === 'plaza' || t === 'grass' || t === 'floor';
    });
    if (outside) {
      this.cb.sendCommand({ type: 'move_visitor', x: outside.x, y: outside.y });
    }
    this.close();
    this.cb.showToast(`🚪 正在走出 ${place.icon} ${place.name}`);
  }

  private renderCanvas(snap: WorldSnapshot, place: Place): void {
    const ctx = this.ctx;
    if (!ctx) return;

    const floorColors: Record<string, { a: string; b: string; wall: string; accent: string }> = {
      home_pine: { a: '#4b5563', b: '#434d5b', wall: '#334155', accent: '#60a5fa' },
      home_oak: { a: '#8c6239', b: '#7d5631', wall: '#5b3c20', accent: '#fbbf24' },
      home_moss: { a: '#6b705c', b: '#5e6350', wall: '#3f4f3c', accent: '#a3e635' },
      home_breeze: { a: '#6d597a', b: '#614f6d', wall: '#3b2d4d', accent: '#c084fc' },
      cafe: { a: '#7c5333', b: '#6e492c', wall: '#4a301d', accent: '#f59e0b' },
      studio: { a: '#475569', b: '#3f4c5e', wall: '#1e293b', accent: '#38bdf8' },
      library: { a: '#5c4033', b: '#52382c', wall: '#3b2621', accent: '#a78bfa' },
      bakery: { a: '#9a6b43', b: '#8b5f3a', wall: '#5c3a21', accent: '#fb923c' },
      bistro: { a: '#5b3a3f', b: '#503237', wall: '#361f24', accent: '#fb7185' },
    };
    const palette = floorColors[place.id] ?? {
      a: '#8d6641',
      b: '#7e5a38',
      wall: '#4a3420',
      accent: place.color || '#f59e0b',
    };

    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);

    // Outer frame / walls
    ctx.fillStyle = palette.wall;
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

    // Back wall wainscoting & sunlit windows
    const wallGrad = ctx.createLinearGradient(0, 0, 0, WALL_TOP);
    wallGrad.addColorStop(0, shade(palette.wall, 22));
    wallGrad.addColorStop(1, shade(palette.wall, -12));
    ctx.fillStyle = wallGrad;
    ctx.fillRect(WALL_SIDE, 0, INTERIOR_W * CELL, WALL_TOP);

    // Baseboard trim
    ctx.fillStyle = shade(palette.wall, -28);
    ctx.fillRect(WALL_SIDE, WALL_TOP - 8, INTERIOR_W * CELL, 8);

    // Two cozy sunlit windows on back wall
    const hour = Math.floor(snap.minuteOfDay / 60);
    const isNight = hour < 6 || hour >= 19;
    for (const wx of [WALL_SIDE + CELL * 2.2, WALL_SIDE + CELL * 6.4]) {
      ctx.fillStyle = isNight ? '#1e3a5f' : '#bae6fd';
      rRect(ctx, wx, 12, 86, 36, 4);
      ctx.fill();
      if (!isNight) {
        ctx.fillStyle = 'rgba(254, 249, 195, 0.45)';
        ctx.fillRect(wx + 4, 15, 22, 30);
      }
      ctx.strokeStyle = '#f5e6d3';
      ctx.lineWidth = 3;
      ctx.strokeRect(wx, 12, 86, 36);
      ctx.beginPath();
      ctx.moveTo(wx + 43, 12);
      ctx.lineTo(wx + 43, 48);
      ctx.stroke();
    }

    // Spacious 10x8 wooden/tile floor grid
    for (let y = 0; y < INTERIOR_H; y++) {
      for (let x = 0; x < INTERIOR_W; x++) {
        const fx = WALL_SIDE + x * CELL;
        const fy = WALL_TOP + y * CELL;
        ctx.fillStyle = (x + y) % 2 === 0 ? palette.a : palette.b;
        ctx.fillRect(fx, fy, CELL, CELL);
        // Subtle plank lines
        ctx.strokeStyle = 'rgba(15, 23, 42, 0.14)';
        ctx.lineWidth = 1;
        ctx.strokeRect(fx + 0.5, fy + 0.5, CELL - 1, CELL - 1);
      }
    }

    // Door frame + welcome mat on bottom wall (cells 4,7 and 5,7)
    const matX = WALL_SIDE + INTERIOR_DOOR_CELLS[0].x * CELL;
    const matY = WALL_TOP + INTERIOR_DOOR_CELLS[0].y * CELL;
    ctx.fillStyle = '#92400e';
    rRect(ctx, matX + 10, matY + 12, CELL * 2 - 20, CELL - 16, 6);
    ctx.fill();
    ctx.strokeStyle = 'rgba(254, 243, 199, 0.6)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = '#7c2d12';
    ctx.fillRect(matX + 8, WALL_TOP + INTERIOR_H * CELL, CELL * 2 - 16, 16);
    ctx.fillStyle = '#fde68a';
    ctx.font = '600 11px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('出入口', matX + CELL, WALL_TOP + INTERIOR_H * CELL + 9);

    const roomObjs = (snap.objects ?? []).filter((o) => o.placeId === place.id);

    // Draw flat decor first (rugs, tea mats), then solid objects
    const sorted = [...roomObjs].sort((a, b) => Number(a.solid) - Number(b.solid) || a.y - b.y);
    for (const obj of sorted) {
      this.drawRoomObject(ctx, obj, obj.id === this.selectedObjectId, isNight);
    }

    // Doorway blocking red hatched halo warning
    for (const obj of roomObjs) {
      if (!objectBlocksDoorway(obj)) continue;
      ctx.save();
      ctx.strokeStyle = '#ef4444';
      ctx.fillStyle = 'rgba(239, 68, 68, 0.24)';
      ctx.lineWidth = 2.5;
      ctx.setLineDash([6, 4]);
      const ox = WALL_SIDE + obj.x * CELL;
      const oy = WALL_TOP + obj.y * CELL;
      rRect(ctx, ox + 2, oy + 2, obj.w * CELL - 4, obj.h * CELL - 4, 8);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#fef2f2';
      ctx.font = '700 12px "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('💢 挡路', ox + (obj.w * CELL) / 2, oy + 14);
      ctx.restore();
    }

    // Drag or placement ghost preview
    if (this.hoverCell && (this.placingKind || this.draggingObjectId)) {
      const ghost = this.placingKind
        ? ROOM_OBJECT_CATALOG.find((e) => e.kind === this.placingKind)
        : roomObjs.find((o) => o.id === this.draggingObjectId);
      if (ghost) {
        const gx = this.draggingObjectId ? this.hoverCell.x - this.dragOffsetCell.dx : this.hoverCell.x;
        const gy = this.draggingObjectId ? this.hoverCell.y - this.dragOffsetCell.dy : this.hoverCell.y;
        const clampedX = Math.max(0, Math.min(INTERIOR_W - ghost.w, gx));
        const clampedY = Math.max(0, Math.min(INTERIOR_H - ghost.h, gy));
        const blocksDoor =
          ghost.solid &&
          INTERIOR_DOOR_CELLS.some(
            (d) => d.x >= clampedX && d.x < clampedX + ghost.w && d.y >= clampedY && d.y < clampedY + ghost.h
          );
        ctx.save();
        ctx.fillStyle = blocksDoor ? 'rgba(239, 68, 68, 0.28)' : 'rgba(56, 189, 248, 0.26)';
        ctx.strokeStyle = blocksDoor ? '#ef4444' : '#38bdf8';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 4]);
        rRect(ctx, WALL_SIDE + clampedX * CELL + 2, WALL_TOP + clampedY * CELL + 2, ghost.w * CELL - 4, ghost.h * CELL - 4, 8);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }

    // Draw live residents (and visitor if currently inside this cottage!)
    const present = snap.agents.filter((a) => a.currentPlaceId === place.id);
    this.drawInteriorResidents(ctx, present, roomObjs);
    if (snap.visitor?.active && snap.visitor.currentPlaceId === place.id) {
      this.drawInteriorVisitor(ctx, snap.visitor);
    }
  }

  private drawInteriorVisitor(
    ctx: CanvasRenderingContext2D,
    visitor: NonNullable<WorldSnapshot['visitor']>
  ): void {
    if (this.visitorCell.x >= 0 && this.visitorCell.y >= 0) {
      const cx = WALL_SIDE + (this.visitorCell.x + 0.5) * CELL;
      const cy = WALL_TOP + (this.visitorCell.y + 0.5) * CELL;

      ctx.save();
      ctx.fillStyle = 'rgba(251, 191, 36, 0.22)';
      ctx.beginPath();
      ctx.ellipse(cx, cy + 16, 20, 8, 0, 0, Math.PI * 2);
      ctx.fill();

      drawChibiCanvas(ctx, cx, cy - 5, 56, visitor.appearance, {
        pose: 'standing',
      });

      // Tiny golden star badge marking the player visitor
      ctx.fillStyle = '#0f172a';
      ctx.beginPath();
      ctx.arc(cx + 18, cy - 22, 8.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('⭐', cx + 18, cy - 21.5);

      ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
      const label = `${visitor.name} (你)`;
      ctx.font = '700 10.5px "Microsoft YaHei", sans-serif';
      const lw = Math.max(58, ctx.measureText(label).width + 12);
      rRect(ctx, cx - lw / 2, cy + 20, lw, 16, 5);
      ctx.fill();
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = '#fde68a';
      ctx.fillText(label, cx, cy + 28.5);

      if (visitor.bubbleText) {
        const bText = visitor.bubbleText.slice(0, 18);
        ctx.font = '600 10.5px "Microsoft YaHei", sans-serif';
        const bw = Math.max(88, ctx.measureText(bText).width + 16);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
        rRect(ctx, cx - bw / 2, cy - 54, bw, 22, 7);
        ctx.fill();
        ctx.fillStyle = '#0f172a';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(bText, cx, cy - 43);
      }
      ctx.restore();
    }
  }

  private drawRoomObject(
    ctx: CanvasRenderingContext2D,
    obj: RoomObject,
    selected: boolean,
    isNight: boolean
  ): void {
    const px = WALL_SIDE + obj.x * CELL;
    const py = WALL_TOP + obj.y * CELL;
    const pw = obj.w * CELL;
    const ph = obj.h * CELL;
    const color = obj.color || '#b45309';

    ctx.save();

    if (obj.solid) {
      ctx.fillStyle = 'rgba(2, 6, 23, 0.28)';
      rRect(ctx, px + 6, py + 9, pw - 8, ph - 8, 8);
      ctx.fill();
    }

    switch (obj.kind) {
      case 'rug':
        ctx.fillStyle = shade(color, -10);
        rRect(ctx, px + 6, py + 6, pw - 12, ph - 12, 10);
        ctx.fill();
        ctx.strokeStyle = shade(color, 38);
        ctx.lineWidth = 3;
        ctx.setLineDash([8, 4]);
        ctx.strokeRect(px + 14, py + 14, pw - 28, ph - 28);
        ctx.setLineDash([]);
        break;

      case 'bed':
        // Wooden frame
        ctx.fillStyle = '#5c3a21';
        rRect(ctx, px + 6, py + 6, pw - 12, ph - 12, 8);
        ctx.fill();
        // Mattress
        ctx.fillStyle = '#f8fafc';
        rRect(ctx, px + 11, py + 14, pw - 22, ph - 26, 6);
        ctx.fill();
        // Pillows
        ctx.fillStyle = '#e2e8f0';
        rRect(ctx, px + 16, py + 18, (pw - 38) / 2, 22, 5);
        ctx.fill();
        rRect(ctx, px + 22 + (pw - 38) / 2, py + 18, (pw - 38) / 2, 22, 5);
        ctx.fill();
        // Quilt blanket
        ctx.fillStyle = color;
        rRect(ctx, px + 11, py + 44, pw - 22, ph - 56, 6);
        ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,0.22)';
        ctx.fillRect(px + 13, py + 46, pw - 26, 8);
        break;

      case 'desk':
      case 'workbench':
        ctx.fillStyle = color;
        rRect(ctx, px + 4, py + 8, pw - 8, ph - 14, 6);
        ctx.fill();
        ctx.fillStyle = shade(color, -25);
        ctx.fillRect(px + 8, py + ph - 8, 8, 6);
        ctx.fillRect(px + pw - 16, py + ph - 8, 8, 6);
        if (obj.kind === 'desk') {
          ctx.fillStyle = '#0f172a';
          rRect(ctx, px + pw / 2 - 20, py + 14, 40, 22, 3);
          ctx.fill();
          ctx.fillStyle = isNight ? '#38bdf8' : '#7dd3fc';
          ctx.fillRect(px + pw / 2 - 17, py + 17, 34, 15);
        } else {
          ctx.fillStyle = '#fde68a';
          ctx.fillRect(px + 14, py + 18, 32, 20);
          ctx.fillStyle = '#94a3b8';
          ctx.fillRect(px + pw - 42, py + 20, 26, 8);
        }
        break;

      case 'bookshelf':
        ctx.fillStyle = color;
        rRect(ctx, px + 4, py + 6, pw - 8, ph - 12, 5);
        ctx.fill();
        ctx.fillStyle = shade(color, -35);
        ctx.fillRect(px + 10, py + 14, pw - 20, ph - 28);
        for (let i = 0; i < 8; i++) {
          ctx.fillStyle = ['#ef4444', '#f59e0b', '#3b82f6', '#10b981', '#a855f7'][i % 5];
          ctx.fillRect(px + 14 + i * 12, py + 16, 9, ph - 32);
        }
        break;

      case 'trash_can':
        ctx.fillStyle = '#475569';
        rRect(ctx, px + 14, py + 16, pw - 28, ph - 24, 7);
        ctx.fill();
        ctx.fillStyle = '#94a3b8';
        rRect(ctx, px + 10, py + 10, pw - 20, 10, 4);
        ctx.fill();
        if (obj.trashedItems && obj.trashedItems.length > 0) {
          ctx.fillStyle = '#f59e0b';
          ctx.beginPath();
          ctx.arc(px + pw - 14, py + 14, 9, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#0f172a';
          ctx.font = '700 10px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(obj.trashedItems.length), px + pw - 14, py + 14);
        }
        break;

      case 'plant':
        ctx.fillStyle = '#b45309';
        rRect(ctx, px + 18, py + 32, pw - 36, 22, 5);
        ctx.fill();
        ctx.fillStyle = '#15803d';
        ctx.beginPath();
        ctx.arc(px + pw / 2, py + 26, 17, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#22c55e';
        ctx.beginPath();
        ctx.arc(px + pw / 2 - 5, py + 22, 10, 0, Math.PI * 2);
        ctx.fill();
        break;

      case 'lamp':
        if (isNight) {
          ctx.fillStyle = 'rgba(253, 224, 71, 0.25)';
          ctx.beginPath();
          ctx.arc(px + pw / 2, py + ph / 2, 42, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = '#78350f';
        ctx.fillRect(px + pw / 2 - 3, py + 28, 6, 24);
        ctx.fillStyle = '#fef08a';
        ctx.beginPath();
        ctx.arc(px + pw / 2, py + 24, 15, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 2;
        ctx.stroke();
        break;

      case 'tea_mat':
        ctx.fillStyle = '#a3e635';
        ctx.globalAlpha = 0.35;
        rRect(ctx, px + 6, py + 6, pw - 12, ph - 12, 8);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.fillStyle = '#78350f';
        rRect(ctx, px + pw / 2 - 22, py + ph / 2 - 14, 44, 28, 5);
        ctx.fill();
        ctx.fillStyle = '#ecfdf5';
        ctx.beginPath();
        ctx.arc(px + pw / 2, py + ph / 2, 7, 0, Math.PI * 2);
        ctx.fill();
        break;

      default:
        ctx.fillStyle = color;
        rRect(ctx, px + 6, py + 8, pw - 12, ph - 14, 8);
        ctx.fill();
        ctx.strokeStyle = shade(color, 25);
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.font = '24px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(obj.icon, px + pw / 2, py + ph / 2 - 1);
        break;
    }

    // Object label pill underneath/center
    ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
    ctx.font = '600 10px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const labelText = obj.ownerName ? `${obj.name}` : obj.name;
    const tw = Math.min(pw + 12, ctx.measureText(labelText).width + 10);
    rRect(ctx, px + pw / 2 - tw / 2, py + ph - 15, tw, 14, 4);
    ctx.fill();
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(labelText, px + pw / 2, py + ph - 8);

    if (selected) {
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 3;
      rRect(ctx, px + 1, py + 1, pw - 2, ph - 2, 9);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawInteriorResidents(
    ctx: CanvasRenderingContext2D,
    agents: AgentState[],
    roomObjs: RoomObject[]
  ): void {
    agents.forEach((a, i) => {
      // Tuck resting resident into their own bed if present in this room!
      const ownBed =
        a.status === 'resting'
          ? roomObjs.find((o) => o.kind === 'bed' && o.ownerId === a.id) ??
            roomObjs.find((o) => o.kind === 'bed')
          : null;
      let cx: number;
      let cy: number;
      if (ownBed) {
        cx = WALL_SIDE + (ownBed.x + ownBed.w / 2) * CELL;
        cy = WALL_TOP + (ownBed.y + ownBed.h * 0.48) * CELL;
      } else {
        const col = 2 + (i % 3) * 2.6;
        const row = 3.2 + Math.floor(i / 3) * 1.9;
        cx = WALL_SIDE + col * CELL;
        cy = WALL_TOP + row * CELL;
      }

      ctx.save();
      ctx.fillStyle = 'rgba(2, 6, 23, 0.32)';
      ctx.beginPath();
      ctx.ellipse(cx, cy + 16, 15, 6, 0, 0, Math.PI * 2);
      ctx.fill();

      drawChibiCanvas(ctx, cx, cy - 5, 56, a.appearance, {
        pose: ownBed ? 'bed' : 'standing',
        blanketColor: ownBed?.color,
      });

      ctx.font = '600 10.5px "Microsoft YaHei", sans-serif';
      const nW = Math.max(46, ctx.measureText(a.name).width + 12);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
      rRect(ctx, cx - nW / 2, cy + 20, nW, 16, 5);
      ctx.fill();
      ctx.fillStyle = '#f8fafc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(a.name, cx, cy + 28.5);

      if (a.bubbleText) {
        const bText = a.bubbleText.slice(0, 18);
        ctx.font = '600 10.5px "Microsoft YaHei", sans-serif';
        const bw = Math.max(88, ctx.measureText(bText).width + 16);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
        rRect(ctx, cx - bw / 2, cy - 54, bw, 22, 7);
        ctx.fill();
        ctx.fillStyle = '#0f172a';
        ctx.fillText(bText, cx, cy - 43);
      }
      ctx.restore();
    });
  }

  private renderSidebar(snap: WorldSnapshot, place: Place): void {
    const sidebar = this.overlay?.querySelector('#interiorSidebar');
    if (!sidebar) return;

    const roomObjs = (snap.objects ?? []).filter((o) => o.placeId === place.id);
    const selObj = this.selectedObjectId
      ? roomObjs.find((o) => o.id === this.selectedObjectId) ?? null
      : null;
    const indoorPlaces = snap.places.filter(isIndoorPlace);
    const present = snap.agents.filter((a) => a.currentPlaceId === place.id);
    const visitorHere = Boolean(snap.visitor?.active) && snap.visitor?.currentPlaceId === place.id;

    const sig = JSON.stringify({
      placeId: place.id,
      selId: selObj?.id ?? null,
      selPos: selObj ? [selObj.x, selObj.y] : null,
      trashCount: selObj?.trashedItems?.length ?? 0,
      placing: this.placingKind,
      objCount: roomObjs.length,
      presentIds: present.map((a) => a.id),
      vHere: visitorHere,
      vName: snap.visitor?.name ?? '',
      vInv: snap.visitor?.inventory?.length ?? 0,
      places: indoorPlaces.length,
    });
    if (sig === this.lastSidebarSig) return;
    this.lastSidebarSig = sig;

    const mapW = Math.max(1, snap.mapWidth || 28);
    const mapH = Math.max(1, snap.mapHeight || 18);
    const miniRects = snap.places
      .map((p) => {
        const rx = (p.bounds.x / mapW) * 68;
        const ry = (p.bounds.y / mapH) * 42;
        const rw = Math.max(4, (p.bounds.w / mapW) * 68);
        const rh = Math.max(4, (p.bounds.h / mapH) * 42);
        const active = p.id === place.id;
        return `<rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${rw.toFixed(1)}" height="${rh.toFixed(1)}" rx="1.2" fill="${escapeHtml(p.color || '#64748b')}" ${active ? 'stroke="#38bdf8" stroke-width="1.6"' : 'opacity="0.72"'} />`;
      })
      .join('');
    const miniReturnHtml = `
      <button type="button" id="intBtnMiniReturn" class="int-card int-minimap-card" title="点击返回小镇地图">
        <svg class="int-minimap-svg" viewBox="0 0 68 42" width="68" height="42" aria-hidden="true">
          <rect x="0" y="0" width="68" height="42" rx="4" fill="#1e3a2f" />
          ${miniRects}
        </svg>
        <div class="int-minimap-text">
          <strong>📍 ${escapeHtml(place.name)}</strong>
          <span>点此返回小镇地图</span>
        </div>
      </button>
    `;

    const selectedHtml = selObj
      ? `
        <div class="int-card">
          <div class="int-card-title">${escapeHtml(selObj.icon)} ${escapeHtml(selObj.name)}</div>
          <div class="int-meta">位置 (${selObj.x}, ${selObj.y}) · 尺寸 ${selObj.w}×${selObj.h}${selObj.ownerName ? ` · 归属 ${escapeHtml(selObj.ownerName)}` : ''}</div>
          ${
            selObj.lastMovedByName
              ? `<div class="int-meta">最近移动：${escapeHtml(selObj.lastMovedByName)}</div>`
              : ''
          }
          ${
            objectBlocksDoorway(selObj)
              ? `<div class="int-warn-box">💢 正挡住门口！居民进出会扣心情并抱怨。</div>`
              : ''
          }
          ${
            selObj.movable
              ? `
                <label class="int-field-label">搬运到其他房间：</label>
                <div class="int-row">
                  <select id="intMovePlaceSel">
                    ${indoorPlaces
                      .filter((p) => p.id !== place.id)
                      .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.icon)} ${escapeHtml(p.name)}</option>`)
                      .join('')}
                  </select>
                  <button type="button" id="intBtnMoveCross" class="small-btn">搬过去</button>
                </div>
                ${
                  selObj.kind !== 'trash_can'
                    ? `<button type="button" id="intBtnTrashObj" class="small-btn danger-btn" style="margin-top:6px;width:100%">🗑️ 丢进垃圾桶</button>`
                    : ''
                }
              `
              : ''
          }
          ${
            selObj.kind === 'trash_can'
              ? `
                <div class="int-trash-box">
                  <div class="int-card-sub">垃圾桶内容 (${selObj.trashedItems?.length ?? 0}/12)</div>
                  ${
                    selObj.trashedItems && selObj.trashedItems.length > 0
                      ? selObj.trashedItems
                          .map(
                            (t) =>
                              `<div class="int-trash-row">${escapeHtml(t.emoji)} ${escapeHtml(t.name)} <small>${escapeHtml(t.byName ?? '')} ${escapeHtml(t.timeStr)}</small></div>`
                          )
                          .join('') +
                        `<button type="button" id="intBtnEmptyTrash" class="small-btn" style="margin-top:6px;width:100%">🧹 清空垃圾桶</button>`
                      : `<div class="int-meta">空空如也～</div>`
                  }
                  ${
                    snap.visitor?.active && (snap.visitor.inventory?.length ?? 0) > 0
                      ? `
                        <div class="int-card-sub" style="margin-top:8px">丢弃我的背包物品：</div>
                        ${snap.visitor.inventory
                          .map(
                            (it) =>
                              `<div class="int-inv-row"><span>${escapeHtml(it.emoji)} ${escapeHtml(it.name)}</span><button type="button" class="mini-link-btn" data-trash-vinv="${escapeHtml(it.id)}">扔掉</button></div>`
                          )
                          .join('')}
                      `
                      : ''
                  }
                </div>
              `
              : ''
          }
        </div>
      `
      : `<div class="int-card int-meta">点击画布里的家具可拖拽挪动、跨房搬运（如把松果屋的床搬去匠心木屋）或丢进垃圾桶。</div>`;

    const paletteHtml = `
      <div class="int-card">
        <div class="int-card-title">➕ 添置家具 / 装饰</div>
        ${
          this.placingKind
            ? `<div class="int-warn-box" style="background:rgba(14,116,144,0.22);border-color:#38bdf8;color:#e0f2fe">请在左侧地面点一个格子放置「${escapeHtml(ROOM_OBJECT_CATALOG.find((e) => e.kind === this.placingKind)?.name ?? '')}」 <button type="button" id="intBtnCancelPlace" class="mini-link-btn">取消</button></div>`
            : ''
        }
        <div class="int-palette-grid">
          ${ROOM_OBJECT_CATALOG.map(
            (entry) =>
              `<button type="button" class="int-palette-btn ${this.placingKind === entry.kind ? 'active' : ''}" data-add-kind="${escapeHtml(entry.kind)}" title="${escapeHtml(entry.name)} (${entry.w}×${entry.h})">
                <span>${escapeHtml(entry.icon)}</span>
                <small>${escapeHtml(entry.name)}</small>
              </button>`
          ).join('')}
        </div>
      </div>
    `;

    const residentsHtml = `
      <div class="int-card">
        <div class="int-card-title">👥 当前在场 (${present.length + (visitorHere ? 1 : 0)})</div>
        ${
          visitorHere && snap.visitor
            ? `<span class="room-person-btn" style="border-color:#fbbf24;cursor:default;margin-right:4px;margin-bottom:4px">${renderChibiSvg(snap.visitor.appearance, 18)}<span>⭐ ${escapeHtml(snap.visitor.name)}（你）</span></span>`
            : ''
        }
        ${
          present.length > 0
            ? present
                .map(
                  (a) =>
                    `<button type="button" class="room-person-btn" data-int-agent="${escapeHtml(a.id)}" style="margin-right:4px;margin-bottom:4px">${renderChibiSvg(a.appearance, 18)}<span>${escapeHtml(a.name)}</span></button>`
                )
                .join('')
            : visitorHere
            ? ''
            : `<div class="int-meta">屋里暂时没人</div>`
        }
      </div>
    `;

    sidebar.innerHTML = `${miniReturnHtml}${selectedHtml}${paletteHtml}${residentsHtml}`;

    sidebar.querySelector('#intBtnMiniReturn')?.addEventListener('click', () => {
      this.close();
    });

    sidebar.querySelector('#intBtnMoveCross')?.addEventListener('click', () => {
      if (!selObj) return;
      const targetId = sidebar.querySelector<HTMLSelectElement>('#intMovePlaceSel')?.value;
      if (!targetId) return;
      const targetPlace = snap.places.find((p) => p.id === targetId);
      this.cb.sendCommand({
        type: 'move_room_object',
        objectId: selObj.id,
        targetPlaceId: targetId,
        x: Math.min(INTERIOR_W - selObj.w, 6),
        y: 0,
      });
      this.selectedObjectId = null;
      this.cb.showToast(`📦 已把「${selObj.name}」搬到${targetPlace?.name ?? '新房间'}！`);
      this.lastSidebarSig = '';
      this.render();
    });

    sidebar.querySelector('#intBtnTrashObj')?.addEventListener('click', () => {
      if (!selObj) return;
      this.cb.sendCommand({ type: 'trash_room_object', objectId: selObj.id });
      this.selectedObjectId = null;
      this.cb.showToast(`🗑️ 已把「${selObj.name}」丢进垃圾桶`);
      this.lastSidebarSig = '';
      this.render();
    });

    sidebar.querySelector('#intBtnEmptyTrash')?.addEventListener('click', () => {
      if (!selObj) return;
      this.cb.sendCommand({ type: 'empty_trash_can', trashCanId: selObj.id });
      this.cb.showToast('🧹 垃圾桶已清空');
    });

    sidebar.querySelectorAll<HTMLButtonElement>('[data-trash-vinv]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const itemId = btn.dataset.trashVinv;
        if (itemId && selObj) {
          this.cb.sendCommand({
            type: 'trash_inventory_item',
            ownerType: 'visitor',
            itemId,
            trashCanId: selObj.id,
          });
          this.cb.showToast('🗑️ 已丢弃背包物品');
        }
      });
    });

    sidebar.querySelectorAll<HTMLButtonElement>('[data-add-kind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const kind = btn.dataset.addKind as RoomObjectKind | undefined;
        if (!kind) return;
        this.placingKind = this.placingKind === kind ? null : kind;
        this.selectedObjectId = null;
        this.lastSidebarSig = '';
        this.render();
      });
    });

    sidebar.querySelector('#intBtnCancelPlace')?.addEventListener('click', () => {
      this.placingKind = null;
      this.lastSidebarSig = '';
      this.render();
    });

    sidebar.querySelectorAll<HTMLButtonElement>('[data-int-agent]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const aid = btn.dataset.intAgent;
        if (aid) {
          this.close();
          this.cb.selectAgent(aid);
        }
      });
    });
  }
}
