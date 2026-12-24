import type {
  ConstructionProject,
  FloorStyle,
  FurnitureModule,
  Place,
  SeasonType,
  TileType,
  WeatherType,
  WorldSnapshot,
} from '../sim/types.js';

export const WORLD_TILE_SIZE = 34;
export const WORLD_LOGICAL_W = 28 * WORLD_TILE_SIZE; // viewport width (952)
export const WORLD_LOGICAL_H = 18 * WORLD_TILE_SIZE; // viewport height (612)

export interface MapCamera {
  zoom: number;
  targetZoom: number;
  cx: number;
  cy: number;
  targetCx: number;
  targetCy: number;
  focusedPlaceId: string | null;
  followAgentId: string | null;
}

export function createDefaultCamera(): MapCamera {
  return {
    zoom: 1,
    targetZoom: 1,
    cx: WORLD_LOGICAL_W / 2,
    cy: WORLD_LOGICAL_H / 2,
    targetCx: WORLD_LOGICAL_W / 2,
    targetCy: WORLD_LOGICAL_H / 2,
    focusedPlaceId: null,
    followAgentId: null,
  };
}

export function getMinZoomForWorld(worldW: number, worldH: number): number {
  return Math.min(1, WORLD_LOGICAL_W / Math.max(1, worldW), WORLD_LOGICAL_H / Math.max(1, worldH));
}

export function clampCameraTarget(
  cam: MapCamera,
  worldW = WORLD_LOGICAL_W,
  worldH = WORLD_LOGICAL_H
): void {
  const minZoom = getMinZoomForWorld(worldW, worldH);
  cam.targetZoom = Math.max(minZoom, Math.min(2.6, cam.targetZoom));
  const halfW = WORLD_LOGICAL_W / (2 * cam.targetZoom);
  const halfH = WORLD_LOGICAL_H / (2 * cam.targetZoom);
  if (halfW >= worldW / 2) {
    cam.targetCx = worldW / 2;
  } else {
    cam.targetCx = Math.max(halfW, Math.min(worldW - halfW, cam.targetCx));
  }
  if (halfH >= worldH / 2) {
    cam.targetCy = worldH / 2;
  } else {
    cam.targetCy = Math.max(halfH, Math.min(worldH - halfH, cam.targetCy));
  }
}

export function stepCamera(
  cam: MapCamera,
  worldW = WORLD_LOGICAL_W,
  worldH = WORLD_LOGICAL_H,
  dtMs = 16.67,
  isDragging = false
): void {
  clampCameraTarget(cam, worldW, worldH);
  if (isDragging) {
    cam.cx = cam.targetCx;
    cam.cy = cam.targetCy;
    cam.zoom = cam.targetZoom;
    return;
  }
  // Frame-rate independent snappy exponential smoothing
  const alpha = 1 - Math.exp(-Math.min(60, Math.max(4, dtMs)) / 48);
  cam.zoom += (cam.targetZoom - cam.zoom) * alpha;
  cam.cx += (cam.targetCx - cam.cx) * alpha;
  cam.cy += (cam.targetCy - cam.cy) * alpha;
  if (Math.abs(cam.targetZoom - cam.zoom) < 0.0015) cam.zoom = cam.targetZoom;
  if (Math.abs(cam.targetCx - cam.cx) < 0.15) cam.cx = cam.targetCx;
  if (Math.abs(cam.targetCy - cam.cy) < 0.15) cam.cy = cam.targetCy;
}

export function resetCamera(
  cam: MapCamera,
  worldW = WORLD_LOGICAL_W,
  worldH = WORLD_LOGICAL_H
): void {
  cam.targetZoom = getMinZoomForWorld(worldW, worldH);
  cam.targetCx = worldW / 2;
  cam.targetCy = worldH / 2;
  cam.focusedPlaceId = null;
  cam.followAgentId = null;
}

export function focusBoundsCamera(
  cam: MapCamera,
  bounds: { x: number; y: number; w: number; h: number },
  focusedPlaceId: string | null,
  worldW = WORLD_LOGICAL_W,
  worldH = WORLD_LOGICAL_H
): void {
  const { x, y, w, h } = bounds;
  cam.targetCx = (x + w / 2) * WORLD_TILE_SIZE;
  cam.targetCy = (y + h / 2) * WORLD_TILE_SIZE;
  const fitZoom = Math.min(
    (WORLD_LOGICAL_W * 0.72) / (w * WORLD_TILE_SIZE),
    (WORLD_LOGICAL_H * 0.72) / (h * WORLD_TILE_SIZE)
  );
  cam.targetZoom = Math.max(1.85, Math.min(2.45, fitZoom));
  cam.focusedPlaceId = focusedPlaceId;
  cam.followAgentId = null;
  clampCameraTarget(cam, worldW, worldH);
}

export function focusPlaceCamera(
  cam: MapCamera,
  place: Place,
  worldW = WORLD_LOGICAL_W,
  worldH = WORLD_LOGICAL_H
): void {
  focusBoundsCamera(cam, place.bounds, place.id, worldW, worldH);
}

/** Converts CSS canvas-relative coords (in 0..WORLD_LOGICAL_W/H space) to world coordinates. */
export function screenToWorld(cam: MapCamera, sx: number, sy: number): { wx: number; wy: number } {
  return {
    wx: (sx - WORLD_LOGICAL_W / 2) / cam.zoom + cam.cx,
    wy: (sy - WORLD_LOGICAL_H / 2) / cam.zoom + cam.cy,
  };
}

function rRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

let staticMapCanvas: HTMLCanvasElement | null = null;
let staticMapCacheKey = '';

/**
 * Draws the entire static world (terrain, trees, 10+ furnished rooms, doors, badges)
 * into an offscreen 2x cached canvas, then blits it in a SINGLE GPU drawImage() call per frame!
 * Reduces per-frame draw calls from ~1,500 down to 1 during map zoom & drag.
 */
export function drawCachedStaticWorld(
  ctx: CanvasRenderingContext2D,
  state: WorldSnapshot,
  nightAlpha: number,
  nightTint: string,
  focusedPlaceId: string | null,
  animTime: number
): void {
  const T = WORLD_TILE_SIZE;
  const worldW = state.mapWidth * T;
  const worldH = state.mapHeight * T;
  const season: SeasonType = state.season?.type ?? 'autumn';
  const weather: WeatherType = state.weather?.type ?? 'sunny';
  const nightKey = Math.round(nightAlpha * 100);
  const placesKey = state.places.map((p) => p.id).join(',');
  // Zoom is intentionally NOT in cacheKey: always bake full HD 2x once so continuous zooming
  // from minZoom to 2.6x NEVER triggers a single mid-zoom cache rebuild!
  const cacheKey = `${state.mapWidth}x${state.mapHeight}|${season}|${weather}|${nightKey}|${focusedPlaceId ?? ''}|${placesKey}`;

  if (!staticMapCanvas) {
    staticMapCanvas = document.createElement('canvas');
  }
  const cacheScale = 2;
  const targetW = worldW * cacheScale;
  const targetH = worldH * cacheScale;

  if (
    staticMapCacheKey !== cacheKey ||
    staticMapCanvas.width !== targetW ||
    staticMapCanvas.height !== targetH
  ) {
    staticMapCanvas.width = targetW;
    staticMapCanvas.height = targetH;
    const offCtx = staticMapCanvas.getContext('2d');
    if (offCtx) {
      offCtx.setTransform(cacheScale, 0, 0, cacheScale, 0, 0);
      offCtx.clearRect(0, 0, worldW, worldH);
      drawDetailedTerrain(offCtx, state, 0);
      drawDetailedPlaces(offCtx, state.places, 1.5, nightAlpha, weather, focusedPlaceId, season);

      // Bake night tint, warm building windows & radial street lamps into static cache!
      if (nightAlpha > 0) {
        offCtx.fillStyle = nightTint;
        offCtx.fillRect(0, 0, worldW, worldH);
        if (nightAlpha >= 0.12) {
          const glowIntensity = Math.min(1, nightAlpha * 2.4);
          offCtx.save();
          for (const place of state.places) {
            if (place.id === 'park') continue;
            const { x, y, w, h } = place.bounds;
            const cx = (x + w / 2) * T;
            const cy = (y + h / 2) * T;
            const grad = offCtx.createRadialGradient(cx, cy, 8, cx, cy, Math.max(w, h) * T * 0.55);
            grad.addColorStop(0, `rgba(253, 224, 71, ${(0.22 * glowIntensity).toFixed(3)})`);
            grad.addColorStop(1, 'rgba(253, 224, 71, 0)');
            offCtx.fillStyle = grad;
            offCtx.fillRect((x - 1) * T, (y - 1) * T, (w + 2) * T, (h + 2) * T);

            const wallY = (y + h - 1) * T + 10;
            offCtx.fillStyle = `rgba(254, 240, 138, ${(0.72 * glowIntensity).toFixed(3)})`;
            for (let wx = x + 1; wx < x + w - 1; wx++) {
              if (place.door && place.door.x === wx && place.door.y === y + h - 1) continue;
              offCtx.fillRect(wx * T + 10, wallY, 14, 9);
            }
          }

          const lamps = [
            [8.5, 6.5],
            [18.5, 6.5],
            [8.5, 11.5],
            [18.5, 11.5],
            [13.5, 8.5],
          ];
          for (const [lx, ly] of lamps) {
            const px = lx * T;
            const py = ly * T;
            const grad = offCtx.createRadialGradient(px, py, 2, px, py, 46);
            grad.addColorStop(0, `rgba(251, 191, 36, ${(0.42 * glowIntensity).toFixed(3)})`);
            grad.addColorStop(1, 'rgba(251, 191, 36, 0)');
            offCtx.fillStyle = grad;
            offCtx.beginPath();
            offCtx.arc(px, py, 46, 0, Math.PI * 2);
            offCtx.fill();
          }
          offCtx.restore();
        }
      }
    }
    staticMapCacheKey = cacheKey;
  }

  // Single fast GPU blit for the entire town background + furnished rooms + night lights
  ctx.drawImage(staticMapCanvas, 0, 0, worldW, worldH);

  // Lightweight live water ripple on the 2 central fountain tiles
  ctx.save();
  for (const fx of [13, 14]) {
    const px = fx * T;
    const py = 9 * T;
    const waveR = 4 + ((animTime * 0.012 + fx * 4) % 9);
    ctx.strokeStyle = `rgba(224, 242, 254, ${Math.max(0, 0.7 - waveR / 14).toFixed(2)})`;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(px + T / 2, py + T / 2, waveR, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Draws the detailed terrain tiles (grass with foliage flecks, cobblestone roads & curbs,
 * warm patterned plaza, water fountain with ripples, and architectural walls/floors).
 */
export function drawDetailedTerrain(
  ctx: CanvasRenderingContext2D,
  state: WorldSnapshot,
  animTime: number
): void {
  const T = WORLD_TILE_SIZE;
  const weather: WeatherType = state.weather?.type ?? 'sunny';
  const season: SeasonType = state.season?.type ?? 'autumn';
  const snowy = weather === 'snowy' || season === 'winter';
  const autumn = season === 'autumn';
  const spring = season === 'spring';
  const summer = season === 'summer';

  for (let y = 0; y < state.mapHeight; y++) {
    for (let x = 0; x < state.mapWidth; x++) {
      const tile: TileType = state.tiles[y][x];
      const px = x * T;
      const py = y * T;
      const hash = (x * 37 + y * 91) % 17;

      switch (tile) {
        case 'grass': {
          const even = (x + y) % 2 === 0;
          ctx.fillStyle = snowy
            ? even
              ? '#647d78'
              : '#5c7570'
            : spring
            ? even
              ? '#336549'
              : '#2e5d43'
            : summer
            ? even
              ? '#24523d'
              : '#204b37'
            : autumn
            ? even
              ? '#3b5334'
              : '#354c2f'
            : even
            ? '#2d5242'
            : '#294c3d';
          ctx.fillRect(px, py, T, T);

          // Subtle grass tufts & seasonal wildflowers
          if (hash === 2 || hash === 11) {
            ctx.fillStyle = snowy ? 'rgba(241,245,249,0.28)' : 'rgba(134,239,172,0.18)';
            ctx.fillRect(px + 8, py + 11, 2, 5);
            ctx.fillRect(px + 12, py + 13, 2, 4);
          } else if (hash === 7 && !snowy) {
            ctx.fillStyle = spring
              ? 'rgba(249,168,212,0.68)'
              : autumn
              ? 'rgba(251,191,36,0.48)'
              : 'rgba(253,224,71,0.42)';
            ctx.beginPath();
            ctx.arc(px + 22, py + 20, spring ? 2.4 : 2, 0, Math.PI * 2);
            ctx.fill();
          }
          break;
        }
        case 'road': {
          ctx.fillStyle = '#3f4d63';
          ctx.fillRect(px, py, T, T);
          // Sidewalk curb edging adjacent to grass
          ctx.fillStyle = 'rgba(148, 163, 184, 0.22)';
          if (y > 0 && state.tiles[y - 1][x] === 'grass') ctx.fillRect(px, py, T, 3);
          if (y < state.mapHeight - 1 && state.tiles[y + 1][x] === 'grass') ctx.fillRect(px, py + T - 3, T, 3);
          if (x > 0 && state.tiles[y][x - 1] === 'grass') ctx.fillRect(px, py, 3, T);
          if (x < state.mapWidth - 1 && state.tiles[y][x + 1] === 'grass') ctx.fillRect(px + T - 3, py, 3, T);

          // Subtle lane dashed markings
          ctx.fillStyle = 'rgba(226, 232, 240, 0.14)';
          if ((y === 6 || y === 11) && x % 2 === 0) {
            ctx.fillRect(px + 6, py + T - 1.5, 16, 2.5);
          }
          if ((x === 8 || x === 18) && y % 2 === 0) {
            ctx.fillRect(px + T - 1.5, py + 6, 2.5, 16);
          }
          break;
        }
        case 'plaza': {
          const check = (x + y) % 2 === 0;
          ctx.fillStyle = check ? '#5b667a' : '#535e72';
          ctx.fillRect(px, py, T, T);
          ctx.strokeStyle = 'rgba(226, 232, 240, 0.14)';
          ctx.lineWidth = 1;
          ctx.strokeRect(px + 2, py + 2, T - 4, T - 4);
          break;
        }
        case 'water': {
          // Animated fountain basin
          ctx.fillStyle = '#0284c7';
          ctx.fillRect(px, py, T, T);
          ctx.fillStyle = '#38bdf8';
          ctx.fillRect(px + 3, py + 3, T - 6, T - 6);
          const waveR = 4 + ((animTime * 0.012 + x * 4) % 9);
          ctx.strokeStyle = `rgba(224, 242, 254, ${Math.max(0, 0.7 - waveR / 14).toFixed(2)})`;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(px + T / 2, py + T / 2, waveR, 0, Math.PI * 2);
          ctx.stroke();
          break;
        }
        case 'wall': {
          ctx.fillStyle = '#1e293b';
          ctx.fillRect(px, py, T, T);
          // Subtle roof/wall bevel
          ctx.fillStyle = 'rgba(255,255,255,0.06)';
          ctx.fillRect(px, py, T, 4);
          ctx.fillStyle = 'rgba(0,0,0,0.22)';
          ctx.fillRect(px, py + T - 4, T, 4);
          break;
        }
        case 'floor': {
          ctx.fillStyle = '#334155';
          ctx.fillRect(px, py, T, T);
          break;
        }
      }
    }
  }

  // Outdoor decorative trees on perimeter grass (tinted by season!)
  const treeSpots = [
    [0.5, 0.5], [9.5, 0.5], [19.5, 0.5], [27.5, 0.5],
    [0.5, 9.5], [27.5, 9.5], [0.5, 17.4], [8.5, 17.4], [19.5, 17.4], [27.5, 17.4],
  ];
  const treeColor = snowy
    ? '#cbd5e1'
    : spring
    ? '#f472b6'
    : autumn
    ? '#d97706'
    : '#15803d';
  for (let i = 0; i < treeSpots.length; i++) {
    const [tx, ty] = treeSpots[i];
    const col = spring && i % 2 === 1 ? '#22c55e' : treeColor;
    drawTree(ctx, tx * T, ty * T, col, 13);
  }
}

function drawTree(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  canopyColor: string,
  radius: number
): void {
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.28)';
  ctx.beginPath();
  ctx.ellipse(cx + 3, cy + 5, radius * 0.95, radius * 0.65, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = canopyColor;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.16)';
  ctx.beginPath();
  ctx.arc(cx - radius * 0.28, cy - radius * 0.28, radius * 0.55, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/**
 * Draws bespoke interior floors, furniture, props, and details for all 10 places.
 * Uses zoom level to progressively reveal fine LOD details (cups, open books, glowing monitors).
 */
export function drawDetailedPlaces(
  ctx: CanvasRenderingContext2D,
  places: Place[],
  zoom: number,
  nightAlpha: number,
  weather: WeatherType,
  focusedPlaceId: string | null,
  season: SeasonType = 'autumn'
): void {
  const T = WORLD_TILE_SIZE;
  const hiDetail = zoom >= 1.45;
  const isNight = nightAlpha >= 0.12;

  for (const place of places) {
    const { x, y, w, h } = place.bounds;
    const ix = (x + 1) * T;
    const iy = (y + 1) * T;
    const iw = (w - 2) * T;
    const ih = (h - 2) * T;

    ctx.save();

    if (place.id === 'park') {
      drawParkProps(ctx, place, weather, season, hiDetail);
    } else if (place.isCustom && (place.category === 'park' || place.floorStyle === 'garden')) {
      drawModularFloor(ctx, place.floorStyle ?? 'garden', place.bounds, ix, iy, iw, ih);
      drawModularFurnitureSet(ctx, place.furniture ?? ['plant_garden', 'round_tables'], ix, iy, iw, ih, hiDetail, isNight);

      const px = x * T;
      const py = y * T;
      const pw = w * T;
      const ph = h * T;
      ctx.strokeStyle = focusedPlaceId === place.id ? '#38bdf8' : place.color;
      ctx.lineWidth = focusedPlaceId === place.id ? 3.5 : 2.4;
      ctx.strokeRect(px + 2, py + 2, pw - 4, ph - 4);
    } else {
      // Every indoor building renders as a cozy exterior cottage on the overworld map;
      // click to step inside its spacious 10x8 interactive interior!
      drawExteriorCottage(ctx, place, isNight, focusedPlaceId === place.id, weather, season);
    }

    // Room title badge: centered at town overview
    drawPlaceBadge(ctx, place, zoom, focusedPlaceId === place.id);

    ctx.restore();
  }
}

export type DoorSide = 'south';

export function getDoorSide(_place: Place): DoorSide {
  return 'south';
}

export function getDoorVisualRect(place: Place): {
  side: DoorSide;
  x: number;
  y: number;
  w: number;
  h: number;
} {
  const T = WORLD_TILE_SIZE;
  const { x, y, w, h } = place.bounds;
  const px = x * T + 3;
  const py = y * T + 3;
  const pw = w * T - 6;
  const ph = h * T - 6;
  const doorW = Math.min(24, Math.max(18, T - 10));
  const doorH = 22;
  const doorCx = place.door ? place.door.x * T + T / 2 : px + pw / 2;
  return {
    side: 'south',
    x: Math.max(px + 10, Math.min(px + pw - 10 - doorW, doorCx - doorW / 2)),
    y: py + ph - doorH - 2,
    w: doorW,
    h: doorH,
  };
}

/**
 * Renders animated swinging cottage doors with warm interior light spill
 * whenever a resident or visitor enters/leaves an indoor building.
 */
export function drawDoorAnimations(
  ctx: CanvasRenderingContext2D,
  places: Place[],
  doorAnimStartMs: Map<string, number>,
  nowMs: number
): void {
  const DURATION_MS = 900;
  for (const place of places) {
    if (place.id === 'park') continue;
    if (place.isCustom && (place.category === 'park' || place.floorStyle === 'garden')) continue;
    const startMs = doorAnimStartMs.get(place.id);
    if (startMs === undefined) continue;
    const elapsed = nowMs - startMs;
    if (elapsed < 0 || elapsed >= DURATION_MS) {
      if (elapsed >= DURATION_MS) doorAnimStartMs.delete(place.id);
      continue;
    }

    const t = elapsed / DURATION_MS;
    const open = Math.sin(t * Math.PI); // smooth 0 -> 1 -> 0 swing
    const d = getDoorVisualRect(place);

    ctx.save();
    // Warm golden light spilling out of the open doorway onto the ground/mat
    const spillGrad = ctx.createRadialGradient(
      d.x + d.w / 2,
      d.y + d.h / 2,
      2,
      d.x + d.w / 2,
      d.y + d.h / 2,
      26 * open + 8
    );
    spillGrad.addColorStop(0, `rgba(254, 240, 138, ${(0.65 * open).toFixed(2)})`);
    spillGrad.addColorStop(1, 'rgba(251, 191, 36, 0)');
    ctx.fillStyle = spillGrad;
    ctx.beginPath();
    ctx.arc(d.x + d.w / 2, d.y + d.h / 2, 26 * open + 8, 0, Math.PI * 2);
    ctx.fill();

    // Lit doorway cavity revealed behind the swinging door leaf
    ctx.fillStyle = '#fef08a';
    rRect(ctx, d.x + 1, d.y + 1, d.w - 2, d.h - 2, 3);
    ctx.fill();

    // Swinging wooden door leaf hinged on the left edge
    ctx.translate(d.x + 1, d.y + 1);
    const leafW = d.w - 2;
    const leafH = d.h - 2;
    ctx.scale(Math.max(0.18, 1 - open * 0.82), 1);
    ctx.fillStyle = '#7c2d12';
    ctx.fillRect(0, 0, leafW, leafH);
    ctx.strokeStyle = '#fde68a';
    ctx.lineWidth = 1.1;
    ctx.strokeRect(0, 0, leafW, leafH);
    // Doorknob on swinging leaf
    ctx.fillStyle = '#fbbf24';
    ctx.beginPath();
    ctx.arc(leafW - 4, leafH * 0.56, 1.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

function drawExteriorCottage(
  ctx: CanvasRenderingContext2D,
  place: Place,
  isNight: boolean,
  isFocused: boolean,
  weather: WeatherType,
  season: SeasonType
): void {
  const T = WORLD_TILE_SIZE;
  const { x, y, w, h } = place.bounds;
  const px = x * T + 3;
  const py = y * T + 3;
  const pw = w * T - 6;
  const ph = h * T - 6;

  // Soft ground shadow
  ctx.fillStyle = 'rgba(2, 6, 23, 0.36)';
  rRect(ctx, px + 5, py + 7, pw, ph, 8);
  ctx.fill();

  // Warm facade base wall (lower portion)
  const roofH = Math.max(26, Math.round(ph * 0.58));
  const wallY = py + roofH - 6;
  const wallH = ph - (roofH - 6);
  const facadePalette: Record<Place['category'], string> = {
    home: '#f5e6d3',
    cafe: '#fef3c7',
    work: '#e2e8f0',
    library: '#ede9fe',
    shop: '#ffedd5',
    park: '#dcfce7',
  };
  ctx.fillStyle = facadePalette[place.category] ?? '#f5e6d3';
  rRect(ctx, px + 4, wallY, pw - 8, wallH, 5);
  ctx.fill();

  // Stone plinth foundation along bottom
  ctx.fillStyle = '#94a3b8';
  ctx.fillRect(px + 4, py + ph - 7, pw - 8, 7);

  // Subtle side timber trim
  ctx.strokeStyle = 'rgba(120, 53, 15, 0.32)';
  ctx.lineWidth = 2;
  ctx.strokeRect(px + 5, wallY + 1, pw - 10, wallH - 2);

  // Windows (glow warmly at night!)
  const winW = Math.min(22, Math.max(14, Math.floor(pw * 0.14)));
  const winH = Math.min(18, Math.max(11, Math.floor(wallH * 0.44)));
  const winY = wallY + Math.max(8, Math.floor((wallH - winH) * 0.36));
  const winXs =
    pw >= 160
      ? [px + 18, px + Math.round(pw * 0.27), px + Math.round(pw * 0.73) - winW, px + pw - 18 - winW]
      : [px + 16, px + pw - 16 - winW];

  for (const wx of winXs) {
    // Skip windows directly over the door
    if (place.door) {
      const doorCx = place.door.x * T + T / 2;
      if (Math.abs(wx + winW / 2 - doorCx) < 20) continue;
    }
    ctx.fillStyle = isNight ? '#fde047' : '#bae6fd';
    rRect(ctx, wx, winY, winW, winH, 3);
    ctx.fill();
    if (isNight) {
      ctx.fillStyle = 'rgba(253, 224, 71, 0.22)';
      rRect(ctx, wx - 4, winY - 4, winW + 8, winH + 8, 5);
      ctx.fill();
    }
    ctx.strokeStyle = '#78350f';
    ctx.lineWidth = 1.6;
    ctx.strokeRect(wx, winY, winW, winH);
    ctx.beginPath();
    ctx.moveTo(wx + winW / 2, winY);
    ctx.lineTo(wx + winW / 2, winY + winH);
    ctx.moveTo(wx, winY + winH / 2);
    ctx.lineTo(wx + winW, winY + winH / 2);
    ctx.stroke();
  }

  // Door frame & mat uniformly on the bottom (south) facade wall matching place.door!
  const doorRect = getDoorVisualRect(place);
  ctx.fillStyle = '#7c2d12';
  rRect(ctx, doorRect.x, doorRect.y, doorRect.w, doorRect.h, 4);
  ctx.fill();
  ctx.strokeStyle = '#fde68a';
  ctx.lineWidth = 1.2;
  ctx.strokeRect(doorRect.x + 2, doorRect.y + 2, doorRect.w - 4, doorRect.h - 4);
  ctx.fillStyle = '#fbbf24';
  ctx.beginPath();
  ctx.arc(doorRect.x + doorRect.w - 5.5, doorRect.y + doorRect.h * 0.56, 2, 0, Math.PI * 2);
  ctx.fill();

  // Cute striped awning for cafes / shops
  if (place.category === 'cafe' || place.category === 'shop') {
    const awY = wallY - 1;
    const awH = 9;
    const stripeW = 10;
    const startX = px + 8;
    const endX = px + pw - 8;
    for (let sx = startX, i = 0; sx < endX; sx += stripeW, i++) {
      ctx.fillStyle = i % 2 === 0 ? place.color : '#fffbeb';
      ctx.fillRect(sx, awY, Math.min(stripeW, endX - sx), awH);
    }
    ctx.fillStyle = 'rgba(0,0,0,0.18)';
    ctx.fillRect(startX, awY + awH, endX - startX, 2);
  }

  // Chimney for homes, bakery, cafe, bistro
  if (place.category === 'home' || place.id === 'bakery' || place.id === 'bistro') {
    const chX = px + pw - 28;
    const chY = py - 2;
    ctx.fillStyle = '#7c2d12';
    ctx.fillRect(chX, chY, 12, 20);
    ctx.fillStyle = '#475569';
    ctx.fillRect(chX - 2, chY, 16, 4);
  }

  // Gabled pitched roof with shaded front slope & shingle texture
  const roofGrad = ctx.createLinearGradient(0, py, 0, py + roofH);
  roofGrad.addColorStop(0, shadeHex(place.color, 20));
  roofGrad.addColorStop(0.45, place.color);
  roofGrad.addColorStop(1, shadeHex(place.color, -28));
  ctx.fillStyle = roofGrad;
  rRect(ctx, px, py, pw, roofH, 7);
  ctx.fill();

  // Snow dust on roof in snowy weather / winter
  if (weather === 'snowy' || season === 'winter') {
    ctx.fillStyle = 'rgba(241, 245, 249, 0.55)';
    rRect(ctx, px + 3, py + 2, pw - 6, Math.max(8, roofH * 0.34), 5);
    ctx.fill();
  }

  // Roof ridge highlight line
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.36)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(px + 8, py + roofH * 0.42);
  ctx.lineTo(px + pw - 8, py + roofH * 0.42);
  ctx.stroke();

  // Subtle horizontal shingle lines
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.16)';
  ctx.lineWidth = 1;
  for (let ry = py + 12; ry < py + roofH - 4; ry += 8) {
    ctx.beginPath();
    ctx.moveTo(px + 5, ry);
    ctx.lineTo(px + pw - 5, ry);
    ctx.stroke();
  }

  // Roof outline & focus highlight
  ctx.strokeStyle = isFocused ? '#38bdf8' : 'rgba(15, 23, 42, 0.48)';
  ctx.lineWidth = isFocused ? 3.5 : 1.8;
  rRect(ctx, px, py, pw, ph, 7);
  ctx.stroke();

  if (isFocused) {
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.42)';
    ctx.lineWidth = 6;
    rRect(ctx, px - 2, py - 2, pw + 4, ph + 4, 9);
    ctx.stroke();
  }
}

function shadeHex(hex: string, delta: number): string {
  const m = hex.match(/^#([0-9a-f]{6})$/i);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const clamp = (v: number) => Math.max(0, Math.min(255, v));
  const r = clamp(((n >> 16) & 255) + delta);
  const g = clamp(((n >> 8) & 255) + delta);
  const b = clamp((n & 255) + delta);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

function drawRoomFloor(
  ctx: CanvasRenderingContext2D,
  placeId: string,
  ix: number,
  iy: number,
  iw: number,
  ih: number
): void {
  const floorBase: Record<string, string> = {
    cafe: '#4b3626',
    studio: '#2d3748',
    library: '#3f2e22',
    bakery: '#543f2f',
    bistro: '#3e272b',
    home_oak: '#4a3a2d',
    home_pine: '#334155',
    home_moss: '#3c4534',
    home_breeze: '#433447',
  };
  ctx.fillStyle = floorBase[placeId] ?? '#334155';
  ctx.fillRect(ix, iy, iw, ih);

  // Subtle plank or tile texture
  if (placeId === 'bakery' || placeId === 'studio') {
    const step = 17;
    ctx.fillStyle = 'rgba(255,255,255,0.045)';
    for (let yy = iy; yy < iy + ih; yy += step) {
      for (let xx = ix; xx < ix + iw; xx += step) {
        if ((Math.floor((xx - ix) / step) + Math.floor((yy - iy) / step)) % 2 === 0) {
          ctx.fillRect(xx, yy, Math.min(step, ix + iw - xx), Math.min(step, iy + ih - yy));
        }
      }
    }
  } else {
    ctx.strokeStyle = 'rgba(0,0,0,0.16)';
    ctx.lineWidth = 1;
    for (let yy = iy + 11; yy < iy + ih; yy += 11) {
      ctx.beginPath();
      ctx.moveTo(ix, yy);
      ctx.lineTo(ix + iw, yy);
      ctx.stroke();
    }
  }
}

function drawRoomFurniture(
  ctx: CanvasRenderingContext2D,
  placeId: string,
  ix: number,
  iy: number,
  iw: number,
  ih: number,
  hiDetail: boolean,
  isNight: boolean
): void {
  switch (placeId) {
    case 'cafe': {
      // L-shaped pour-over bar counter on top-left
      ctx.fillStyle = '#92400e';
      rRect(ctx, ix + 6, iy + 6, iw * 0.56, 20, 4);
      ctx.fill();
      ctx.fillStyle = '#b45309';
      rRect(ctx, ix + 6, iy + 6, 18, ih * 0.62, 4);
      ctx.fill();
      // Espresso machine & pour-over kettle
      ctx.fillStyle = '#cbd5e1';
      rRect(ctx, ix + 30, iy + 9, 18, 12, 2);
      ctx.fill();
      ctx.fillStyle = '#334155';
      ctx.fillRect(ix + 54, iy + 11, 10, 9);
      // 3 warm cafe round tables + chairs
      const tables = [
        [ix + iw * 0.78, iy + 26],
        [ix + iw * 0.42, iy + ih - 24],
        [ix + iw * 0.78, iy + ih - 24],
      ];
      for (const [tx, ty] of tables) {
        ctx.fillStyle = '#78350f';
        ctx.beginPath();
        ctx.arc(tx - 15, ty, 5, 0, Math.PI * 2);
        ctx.arc(tx + 15, ty, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#d97706';
        ctx.beginPath();
        ctx.arc(tx, ty, 11, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#78350f';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        if (hiDetail) {
          ctx.fillStyle = '#fffbeb';
          ctx.beginPath();
          ctx.arc(tx - 3, ty - 2, 2.5, 0, Math.PI * 2);
          ctx.arc(tx + 4, ty + 2, 2.3, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      // Corner plant
      drawPlant(ctx, ix + iw - 12, iy + 12);
      break;
    }

    case 'studio': {
      // Whiteboard on north wall
      ctx.fillStyle = '#e2e8f0';
      ctx.fillRect(ix + 16, iy + 3, 56, 5);
      // Two rows of maker desks with dual monitors
      const desks = [
        [ix + 14, iy + 22, 68, 22],
        [ix + 106, iy + 22, 68, 22],
        [ix + 14, iy + ih - 32, 68, 22],
      ];
      for (const [dx, dy, dw, dh] of desks) {
        ctx.fillStyle = '#64748b';
        rRect(ctx, dx, dy, dw, dh, 3);
        ctx.fill();
        // Dual monitors
        ctx.fillStyle = isNight ? '#38bdf8' : '#0ea5e9';
        ctx.fillRect(dx + 10, dy + 4, 18, 6);
        ctx.fillRect(dx + 34, dy + 4, 18, 6);
        if (hiDetail) {
          ctx.fillStyle = '#1e293b';
          ctx.fillRect(dx + 14, dy + 13, 14, 5);
          ctx.fillRect(dx + 38, dy + 13, 14, 5);
        }
      }
      // Server rack / 3D printer cabinet in bottom-right
      ctx.fillStyle = '#1e293b';
      rRect(ctx, ix + iw - 38, iy + ih - 34, 30, 26, 3);
      ctx.fill();
      ctx.fillStyle = '#22c55e';
      ctx.fillRect(ix + iw - 33, iy + ih - 28, 4, 3);
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(ix + iw - 26, iy + ih - 28, 4, 3);
      break;
    }

    case 'library': {
      // 3 rows of bookshelves with colorful book spines
      const spineColors = ['#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#a855f7', '#eab308'];
      const shelves = [
        [ix + 8, iy + 8, iw - 16, 16],
        [ix + 8, iy + 34, iw * 0.42, 16],
        [ix + iw * 0.56, iy + 34, iw * 0.4, 16],
      ];
      for (const [sx, sy, sw, sh] of shelves) {
        ctx.fillStyle = '#5c3a21';
        rRect(ctx, sx, sy, sw, sh, 2);
        ctx.fill();
        for (let bx = sx + 4, idx = 0; bx < sx + sw - 6; bx += 7, idx++) {
          ctx.fillStyle = spineColors[idx % spineColors.length];
          ctx.fillRect(bx, sy + 3, 5, sh - 6);
        }
      }
      // Long reading table + green banker's lamps
      ctx.fillStyle = '#7c4a26';
      rRect(ctx, ix + 24, iy + ih - 32, iw - 48, 22, 4);
      ctx.fill();
      // Lamps
      ctx.fillStyle = isNight ? '#4ade80' : '#16a34a';
      ctx.beginPath();
      ctx.arc(ix + 46, iy + ih - 21, 5, 0, Math.PI * 2);
      ctx.arc(ix + iw - 46, iy + ih - 21, 5, 0, Math.PI * 2);
      ctx.fill();
      if (hiDetail) {
        ctx.fillStyle = '#fefce8';
        ctx.fillRect(ix + iw / 2 - 10, iy + ih - 26, 20, 10);
      }
      break;
    }

    case 'bakery': {
      // Warm pastry display case along right/front
      ctx.fillStyle = '#d97706';
      rRect(ctx, ix + 8, iy + 6, iw * 0.55, 18, 3);
      ctx.fill();
      ctx.fillStyle = 'rgba(254, 243, 199, 0.35)';
      ctx.fillRect(ix + 11, iy + 8, iw * 0.55 - 6, 14);
      // Croissants & loaves inside case
      ctx.fillStyle = '#f59e0b';
      for (let px = ix + 16; px < ix + iw * 0.55; px += 14) {
        ctx.beginPath();
        ctx.ellipse(px, iy + 15, 4.5, 3, 0.3, 0, Math.PI * 2);
        ctx.fill();
      }
      // Brick baking oven on far left
      ctx.fillStyle = '#9a3412';
      rRect(ctx, ix + iw - 34, iy + 5, 28, 22, 4);
      ctx.fill();
      ctx.fillStyle = '#fb923c';
      ctx.fillRect(ix + iw - 28, iy + 12, 16, 10);
      break;
    }

    case 'bistro': {
      // Backlit bottle bar along top wall
      ctx.fillStyle = '#7f1d1d';
      rRect(ctx, ix + 8, iy + 5, iw - 16, 15, 3);
      ctx.fill();
      // Bar stools + cozy candle tables
      ctx.fillStyle = '#be123c';
      for (let bx = ix + 24; bx < ix + iw - 20; bx += 28) {
        ctx.beginPath();
        ctx.arc(bx, iy + 25, 4.5, 0, Math.PI * 2);
        ctx.fill();
      }
      if (hiDetail || isNight) {
        ctx.fillStyle = '#fde047';
        ctx.beginPath();
        ctx.arc(ix + 34, iy + 12, 2.5, 0, Math.PI * 2);
        ctx.arc(ix + iw - 34, iy + 12, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }

    case 'home_oak': {
      // Warm rug in center
      ctx.fillStyle = 'rgba(245, 158, 11, 0.25)';
      rRect(ctx, ix + 34, iy + 16, iw - 68, ih - 28, 6);
      ctx.fill();
      // Linxia's bed (amber) & Suqing's bed (pink)
      drawBed(ctx, ix + 6, iy + 8, 24, 34, '#d97706');
      drawBed(ctx, ix + iw - 30, iy + 8, 24, 34, '#db2777');
      // Suqing's easel/desk
      ctx.fillStyle = '#92400e';
      rRect(ctx, ix + iw / 2 - 14, iy + 8, 28, 12, 2);
      ctx.fill();
      drawPlant(ctx, ix + iw / 2 + 24, iy + 14);
      break;
    }

    case 'home_pine': {
      // Chenmo's blue bed (left) + coding desk (top-right) + Lujiang's amber wooden cot (bottom-right)
      drawBed(ctx, ix + 6, iy + 6, 24, 34, '#2563eb');
      ctx.fillStyle = '#475569';
      rRect(ctx, ix + 36, iy + 6, 26, 16, 2);
      ctx.fill();
      ctx.fillStyle = isNight ? '#38bdf8' : '#0ea5e9';
      ctx.fillRect(ix + 40, iy + 9, 18, 5);
      drawBed(ctx, ix + 38, iy + 28, 24, 34, '#b45309');
      break;
    }

    case 'home_moss': {
      // Zhoubo's bed + tea table + bookshelf
      drawBed(ctx, ix + 6, iy + 8, 24, 34, '#6d28d9');
      ctx.fillStyle = '#78350f';
      rRect(ctx, ix + 37, iy + 8, 24, 10, 2);
      ctx.fill();
      // Tea table
      ctx.fillStyle = '#92400e';
      ctx.beginPath();
      ctx.arc(ix + 48, iy + 42, 11, 0, Math.PI * 2);
      ctx.fill();
      if (hiDetail) {
        ctx.fillStyle = '#d9f99d';
        ctx.beginPath();
        ctx.arc(ix + 48, iy + 42, 3, 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }

    case 'home_breeze': {
      // Ajie's bed (orange) & Xunuo's bed (emerald) + loft dining & writing table
      drawBed(ctx, ix + 6, iy + 8, 24, 34, '#ea580c');
      drawBed(ctx, ix + iw - 30, iy + 8, 24, 34, '#059669');
      ctx.fillStyle = '#78350f';
      rRect(ctx, ix + iw / 2 - 22, iy + 10, 44, 16, 3);
      ctx.fill();
      ctx.fillStyle = 'rgba(168, 85, 247, 0.25)';
      rRect(ctx, ix + iw / 2 - 24, iy + 34, 48, 22, 5);
      ctx.fill();
      drawPlant(ctx, ix + 38, iy + 14);
      break;
    }
  }
}

function drawParkProps(
  ctx: CanvasRenderingContext2D,
  place: Place,
  weather: WeatherType,
  season: SeasonType,
  hiDetail: boolean
): void {
  const T = WORLD_TILE_SIZE;
  const { x, y, w, h } = place.bounds;
  const px = x * T;
  const py = y * T;
  const pw = w * T;
  const ph = h * T;

  // Decorative plaza corner ginkgo/sakura trees reacting to season
  const leafColor =
    weather === 'snowy' || season === 'winter'
      ? '#e2e8f0'
      : season === 'spring'
      ? '#f472b6'
      : season === 'summer'
      ? '#22c55e'
      : '#f59e0b';
  drawTree(ctx, px + 14, py + 14, leafColor, 11);
  drawTree(ctx, px + pw - 14, py + 14, leafColor, 11);
  drawTree(ctx, px + 14, py + ph - 14, leafColor, 11);
  drawTree(ctx, px + pw - 14, py + ph - 14, leafColor, 11);

  // Wooden benches flanking the fountain
  ctx.fillStyle = '#92400e';
  rRect(ctx, px + 56, py + 12, 26, 8, 2);
  ctx.fill();
  rRect(ctx, px + pw - 82, py + 12, 26, 8, 2);
  ctx.fill();
  rRect(ctx, px + 56, py + ph - 20, 26, 8, 2);
  ctx.fill();
  rRect(ctx, px + pw - 82, py + ph - 20, 26, 8, 2);
  ctx.fill();

  if (hiDetail) {
    // Fountain stone rim
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 3;
    ctx.strokeRect(13 * T + 1, 9 * T + 1, 2 * T - 2, T - 2);
  }
}

function drawBed(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  blanketColor: string
): void {
  ctx.fillStyle = '#78350f';
  rRect(ctx, x, y, w, h, 3);
  ctx.fill();
  ctx.fillStyle = '#f8fafc';
  rRect(ctx, x + 3, y + 3, w - 6, 8, 2);
  ctx.fill();
  ctx.fillStyle = blanketColor;
  rRect(ctx, x + 2.5, y + 12, w - 5, h - 15, 2.5);
  ctx.fill();
}

function drawPlant(ctx: CanvasRenderingContext2D, cx: number, cy: number): void {
  ctx.fillStyle = '#b45309';
  ctx.beginPath();
  ctx.arc(cx, cy, 5.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#22c55e';
  ctx.beginPath();
  ctx.arc(cx - 2.5, cy - 2, 4.2, 0, Math.PI * 2);
  ctx.arc(cx + 2.5, cy - 1.5, 4, 0, Math.PI * 2);
  ctx.arc(cx, cy + 2, 4, 0, Math.PI * 2);
  ctx.fill();
}

function drawPlaceBadge(
  ctx: CanvasRenderingContext2D,
  place: Place,
  zoom: number,
  isFocused: boolean
): void {
  const T = WORLD_TILE_SIZE;
  const { x, y, w } = place.bounds;
  const px = x * T;
  const py = y * T;
  const pw = w * T;

  const label = `${place.icon} ${place.name}`;
  ctx.save();
  const compact = zoom >= 1.65;
  ctx.font = compact
    ? '600 10px "Microsoft YaHei", sans-serif'
    : '600 11.5px "Microsoft YaHei", sans-serif';
  const textW = ctx.measureText(label).width;
  const pillW = textW + 12;
  const pillH = compact ? 16 : 19;
  const bx = compact ? px + 6 : px + pw / 2 - pillW / 2;
  const by = py + 4;

  ctx.fillStyle = isFocused ? 'rgba(14, 116, 144, 0.92)' : 'rgba(15, 23, 42, 0.82)';
  rRect(ctx, bx, by, pillW, pillH, 5);
  ctx.fill();
  ctx.strokeStyle = isFocused ? '#38bdf8' : place.color;
  ctx.lineWidth = 1.2;
  ctx.stroke();

  ctx.fillStyle = '#f8fafc';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(label, bx + 6, by + pillH / 2 + 0.5);
  ctx.restore();
}


export interface FurnitureAnchor {
  wx: number;
  wy: number;
  pose: 'bed' | 'seated' | 'standing';
  blanketColor?: string;
}

/**
 * Maps a stationary resident inside a room to a real furniture spot (bed when resting,
 * café table / studio computer desk / library reading table / park bench when working).
 */
export function resolveFurnitureAnchor(
  place: Place | undefined,
  agentId: string,
  status: string,
  slotIndex: number
): FurnitureAnchor | null {
  if (!place) return null;
  const T = WORLD_TILE_SIZE;
  const { x, y, w, h } = place.bounds;
  const ix = (x + 1) * T;
  const iy = (y + 1) * T;
  const iw = (w - 2) * T;
  const ih = (h - 2) * T;

  // Sleeping at home -> tuck straight into their assigned bed!
  if (status === 'resting') {
    switch (place.id) {
      case 'home_oak':
        if (agentId === 'suqing' || slotIndex % 2 === 1) {
          return { wx: ix + iw - 18, wy: iy + 22, pose: 'bed', blanketColor: '#db2777' };
        }
        return { wx: ix + 18, wy: iy + 22, pose: 'bed', blanketColor: '#d97706' };
      case 'home_pine':
        if (agentId === 'lujiang' || slotIndex % 2 === 1) {
          return { wx: ix + 50, wy: iy + 42, pose: 'bed', blanketColor: '#b45309' };
        }
        return { wx: ix + 18, wy: iy + 20, pose: 'bed', blanketColor: '#2563eb' };
      case 'home_moss':
        return { wx: ix + 18, wy: iy + 22, pose: 'bed', blanketColor: '#6d28d9' };
      case 'home_breeze':
        if (agentId === 'xunuo' || slotIndex % 2 === 1) {
          return { wx: ix + iw - 18, wy: iy + 22, pose: 'bed', blanketColor: '#059669' };
        }
        return { wx: ix + 18, wy: iy + 22, pose: 'bed', blanketColor: '#ea580c' };
      default:
        return null;
    }
  }

  // Working / conversing inside furnished rooms -> snap gently to desks, café chairs, benches!
  if (status === 'working' || status === 'conversing') {
    const seats: Record<string, Array<{ wx: number; wy: number; pose: 'seated' | 'standing' }>> = {
      cafe: [
        { wx: ix + 44, wy: iy + 32, pose: 'standing' }, // behind pour-over bar
        { wx: ix + iw * 0.78 - 15, wy: iy + 26, pose: 'seated' },
        { wx: ix + iw * 0.42 - 15, wy: iy + ih - 24, pose: 'seated' },
        { wx: ix + iw * 0.78 + 15, wy: iy + ih - 24, pose: 'seated' },
      ],
      studio: [
        { wx: ix + 42, wy: iy + 48, pose: 'seated' },
        { wx: ix + 136, wy: iy + 48, pose: 'seated' },
        { wx: ix + 42, wy: iy + ih - 8, pose: 'seated' },
        { wx: ix + 136, wy: iy + ih - 14, pose: 'seated' },
      ],
      library: [
        { wx: ix + 52, wy: iy + ih - 12, pose: 'seated' },
        { wx: ix + iw / 2, wy: iy + ih - 12, pose: 'seated' },
        { wx: ix + iw - 52, wy: iy + ih - 12, pose: 'seated' },
      ],
      bakery: [
        { wx: ix + 44, wy: iy + 28, pose: 'standing' },
        { wx: ix + 86, wy: iy + 26, pose: 'standing' },
      ],
      bistro: [
        { wx: ix + 24, wy: iy + 26, pose: 'seated' },
        { wx: ix + 52, wy: iy + 26, pose: 'seated' },
        { wx: ix + 80, wy: iy + 26, pose: 'seated' },
      ],
      park: [
        { wx: x * T + 69, wy: y * T + 16, pose: 'seated' },
        { wx: (x + w) * T - 69, wy: y * T + 16, pose: 'seated' },
        { wx: x * T + 69, wy: (y + h) * T - 16, pose: 'seated' },
        { wx: (x + w) * T - 69, wy: (y + h) * T - 16, pose: 'seated' },
      ],
      home_pine: [{ wx: ix + 49, wy: iy + 32, pose: 'seated' }],
      home_moss: [{ wx: ix + 48, wy: iy + 42, pose: 'seated' }],
      home_oak: [{ wx: ix + iw / 2, wy: iy + 28, pose: 'seated' }],
      home_breeze: [{ wx: ix + iw / 2, wy: iy + 30, pose: 'seated' }],
    };
    const list = seats[place.id];
    if (list && list.length > 0) {
      if (place.id === 'cafe' && agentId === 'linxia') return list[0];
      return list[slotIndex % list.length];
    }
    // Dynamic custom rooms automatically provide clean quadrant seat anchors
    if (place.isCustom) {
      const customSeats: Array<{ wx: number; wy: number; pose: 'seated' | 'standing' }> = [
        { wx: ix + iw * 0.28, wy: iy + ih * 0.45, pose: 'seated' },
        { wx: ix + iw * 0.72, wy: iy + ih * 0.45, pose: 'seated' },
        { wx: ix + iw * 0.5, wy: iy + ih * 0.72, pose: 'seated' },
      ];
      return customSeats[slotIndex % customSeats.length];
    }
    return null;
  }

  return null;
}

/**
 * Renders active construction sites (wooden scaffolding, lumber planks, caution tape,
 * animated hammer sparks, and a live progress bar).
 */
export function drawConstructionSites(
  ctx: CanvasRenderingContext2D,
  projects: ConstructionProject[],
  animTime: number
): void {
  const T = WORLD_TILE_SIZE;
  for (const proj of projects) {
    if (proj.status !== 'building' || !proj.plotBounds) continue;
    const { x, y, w, h } = proj.plotBounds;
    const px = x * T;
    const py = y * T;
    const pw = w * T;
    const ph = h * T;

    ctx.save();
    // Dirt foundation pad
    ctx.fillStyle = '#5c4632';
    ctx.fillRect(px + 4, py + 4, pw - 8, ph - 8);

    // Caution dashed construction border
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 2.6;
    ctx.setLineDash([7, 5]);
    ctx.strokeRect(px + 3, py + 3, pw - 6, ph - 6);
    ctx.setLineDash([]);

    // Timber scaffolding beams & stacked wood planks
    ctx.strokeStyle = '#d97706';
    ctx.lineWidth = 3;
    ctx.strokeRect(px + 12, py + 12, pw - 24, ph - 24);
    ctx.fillStyle = '#b45309';
    rRect(ctx, px + 18, py + ph - 26, 36, 10, 2);
    ctx.fill();
    rRect(ctx, px + 22, py + ph - 32, 32, 7, 2);
    ctx.fill();

    // Animated hammering spark pulse
    const pulse = (Math.sin(animTime * 0.01) + 1) / 2;
    ctx.fillStyle = `rgba(253, 224, 71, ${(0.35 + pulse * 0.55).toFixed(2)})`;
    ctx.beginPath();
    ctx.arc(px + pw / 2, py + ph / 2, 4 + pulse * 4, 0, Math.PI * 2);
    ctx.fill();

    // Floating site title + live progress bar
    const label = `🚧 ${proj.blueprint.icon}${proj.blueprint.name} ${proj.progress}%`;
    ctx.font = '700 11px "Microsoft YaHei", sans-serif';
    const textW = ctx.measureText(label).width;
    const pillW = Math.max(textW + 14, 110);
    const pillH = 26;
    const bx = px + pw / 2 - pillW / 2;
    const by = py + 6;

    ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
    rRect(ctx, bx, by, pillW, pillH, 6);
    ctx.fill();
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.fillStyle = '#fef3c7';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(label, bx + pillW / 2, by + 4);

    // Mini progress track
    ctx.fillStyle = 'rgba(51, 65, 85, 0.9)';
    ctx.fillRect(bx + 8, by + 19, pillW - 16, 4);
    ctx.fillStyle = '#f59e0b';
    ctx.fillRect(bx + 8, by + 19, ((pillW - 16) * proj.progress) / 100, 4);
    ctx.restore();
  }
}

function drawModularFloor(
  ctx: CanvasRenderingContext2D,
  style: FloorStyle,
  bounds: { x: number; y: number; w: number; h: number },
  ix: number,
  iy: number,
  iw: number,
  ih: number
): void {
  const T = WORLD_TILE_SIZE;
  const isGarden = style === 'garden';
  const fx = isGarden ? bounds.x * T + 3 : ix;
  const fy = isGarden ? bounds.y * T + 3 : iy;
  const fw = isGarden ? bounds.w * T - 6 : iw;
  const fh = isGarden ? bounds.h * T - 6 : ih;

  const base: Record<FloorStyle, string> = {
    wood: '#4d3928',
    stone: '#3b4454',
    tile: '#4c3e35',
    tatami: '#4a5539',
    garden: '#2e5840',
  };
  ctx.fillStyle = base[style] ?? '#4d3928';
  ctx.fillRect(fx, fy, fw, fh);

  if (style === 'tile' || style === 'stone') {
    const step = 17;
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    for (let yy = fy; yy < fy + fh; yy += step) {
      for (let xx = fx; xx < fx + fw; xx += step) {
        if ((Math.floor((xx - fx) / step) + Math.floor((yy - fy) / step)) % 2 === 0) {
          ctx.fillRect(xx, yy, Math.min(step, fx + fw - xx), Math.min(step, fy + fh - yy));
        }
      }
    }
  } else if (style === 'tatami') {
    ctx.strokeStyle = 'rgba(20, 40, 20, 0.45)';
    ctx.lineWidth = 2;
    ctx.strokeRect(fx + 4, fy + 4, fw - 8, fh - 8);
    ctx.beginPath();
    ctx.moveTo(fx + fw / 2, fy + 4);
    ctx.lineTo(fx + fw / 2, fy + fh - 4);
    ctx.stroke();
  } else if (style === 'garden') {
    // Stepping stone path
    ctx.fillStyle = 'rgba(203, 213, 225, 0.35)';
    for (let px = fx + 18; px < fx + fw - 14; px += 22) {
      ctx.beginPath();
      ctx.ellipse(px, fy + fh / 2, 7, 5, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  } else {
    ctx.strokeStyle = 'rgba(0,0,0,0.16)';
    ctx.lineWidth = 1;
    for (let yy = fy + 11; yy < fy + fh; yy += 11) {
      ctx.beginPath();
      ctx.moveTo(fx, yy);
      ctx.lineTo(fx + fw, yy);
      ctx.stroke();
    }
  }
}

/**
 * Composes 3-4 procedural 2.5D furniture modules inside any dynamically invented room.
 */
function drawModularFurnitureSet(
  ctx: CanvasRenderingContext2D,
  modules: FurnitureModule[],
  ix: number,
  iy: number,
  iw: number,
  ih: number,
  hiDetail: boolean,
  isNight: boolean
): void {
  const slots = [
    { x: ix + 8, y: iy + 8, w: Math.max(26, iw * 0.42), h: Math.max(18, ih * 0.42) },
    { x: ix + iw * 0.54, y: iy + 8, w: Math.max(26, iw * 0.4), h: Math.max(18, ih * 0.42) },
    { x: ix + 8, y: iy + ih * 0.54, w: Math.max(26, iw * 0.42), h: Math.max(18, ih * 0.38) },
    { x: ix + iw * 0.54, y: iy + ih * 0.54, w: Math.max(26, iw * 0.4), h: Math.max(18, ih * 0.38) },
  ];

  modules.slice(0, 4).forEach((mod, idx) => {
    const s = slots[idx % slots.length];
    const cx = s.x + s.w / 2;
    const cy = s.y + s.h / 2;

    switch (mod) {
      case 'bookshelf': {
        ctx.fillStyle = '#5c3a21';
        rRect(ctx, s.x, s.y, s.w, Math.min(16, s.h), 2);
        ctx.fill();
        const cols = ['#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#a855f7'];
        for (let bx = s.x + 3, i = 0; bx < s.x + s.w - 5; bx += 6, i++) {
          ctx.fillStyle = cols[i % cols.length];
          ctx.fillRect(bx, s.y + 3, 4, Math.min(10, s.h - 6));
        }
        break;
      }
      case 'counter_bar': {
        ctx.fillStyle = '#92400e';
        rRect(ctx, s.x, s.y + 2, s.w, Math.min(16, s.h - 2), 3);
        ctx.fill();
        ctx.fillStyle = '#e2e8f0';
        ctx.fillRect(s.x + 8, s.y + 5, 12, 8);
        break;
      }
      case 'round_tables': {
        ctx.fillStyle = '#d97706';
        ctx.beginPath();
        ctx.arc(cx, cy, Math.min(10, s.h * 0.45), 0, Math.PI * 2);
        ctx.fill();
        if (hiDetail) {
          ctx.fillStyle = '#fffbeb';
          ctx.beginPath();
          ctx.arc(cx - 2.5, cy - 1, 2, 0, Math.PI * 2);
          ctx.fill();
        }
        break;
      }
      case 'workbench': {
        ctx.fillStyle = '#64748b';
        rRect(ctx, s.x + 2, s.y + 2, s.w - 4, Math.min(18, s.h - 2), 3);
        ctx.fill();
        ctx.fillStyle = '#fbbf24';
        ctx.fillRect(s.x + 8, s.y + 6, 12, 5);
        break;
      }
      case 'easel': {
        ctx.fillStyle = '#78350f';
        ctx.fillRect(cx - 8, cy - 6, 16, 12);
        ctx.fillStyle = '#fefce8';
        ctx.fillRect(cx - 6, cy - 5, 12, 9);
        ctx.fillStyle = '#ec4899';
        ctx.beginPath();
        ctx.arc(cx, cy, 2.5, 0, Math.PI * 2);
        ctx.fill();
        break;
      }
      case 'plant_garden': {
        drawPlant(ctx, cx - 8, cy);
        drawPlant(ctx, cx + 8, cy);
        break;
      }
      case 'tea_mat': {
        ctx.fillStyle = 'rgba(217, 249, 157, 0.25)';
        rRect(ctx, s.x + 2, s.y + 2, s.w - 4, s.h - 4, 4);
        ctx.fill();
        ctx.fillStyle = '#92400e';
        ctx.beginPath();
        ctx.arc(cx, cy, 8, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#86efac';
        ctx.beginPath();
        ctx.arc(cx, cy, 2.5, 0, Math.PI * 2);
        ctx.fill();
        break;
      }
      case 'sofa_lounge': {
        ctx.fillStyle = '#4f46e5';
        rRect(ctx, s.x + 3, s.y + 3, s.w - 6, Math.min(16, s.h - 4), 5);
        ctx.fill();
        ctx.fillStyle = '#818cf8';
        rRect(ctx, s.x + 6, s.y + 5, s.w - 12, 6, 3);
        ctx.fill();
        break;
      }
      case 'display_case': {
        ctx.fillStyle = '#b45309';
        rRect(ctx, s.x + 2, s.y + 3, s.w - 4, Math.min(15, s.h - 4), 3);
        ctx.fill();
        ctx.fillStyle = 'rgba(224, 242, 254, 0.45)';
        ctx.fillRect(s.x + 5, s.y + 5, s.w - 10, Math.min(11, s.h - 8));
        break;
      }
      case 'stage_mic': {
        ctx.fillStyle = '#312e81';
        rRect(ctx, s.x + 2, s.y + 2, s.w - 4, s.h - 4, 4);
        ctx.fill();
        ctx.fillStyle = '#fbbf24';
        ctx.beginPath();
        ctx.arc(cx, cy, 4, 0, Math.PI * 2);
        ctx.fill();
        break;
      }
      case 'bed': {
        drawBed(ctx, s.x + 4, s.y + 2, Math.min(22, s.w - 6), Math.min(28, s.h - 2), '#0ea5e9');
        break;
      }
      case 'lanterns': {
        ctx.fillStyle = isNight ? '#fde047' : '#f59e0b';
        ctx.beginPath();
        ctx.arc(cx - 8, cy, 4.5, 0, Math.PI * 2);
        ctx.arc(cx + 8, cy, 4.5, 0, Math.PI * 2);
        ctx.fill();
        break;
      }
      case 'fountain': {
        ctx.fillStyle = '#0284c7';
        ctx.beginPath();
        ctx.arc(cx, cy, 9, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#7dd3fc';
        ctx.beginPath();
        ctx.arc(cx, cy, 5, 0, Math.PI * 2);
        ctx.fill();
        break;
      }
      case 'vinyl_deck': {
        ctx.fillStyle = '#1e293b';
        rRect(ctx, s.x + 4, s.y + 3, s.w - 8, Math.min(16, s.h - 4), 3);
        ctx.fill();
        ctx.fillStyle = '#0f172a';
        ctx.beginPath();
        ctx.arc(cx, cy, 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#f43f5e';
        ctx.beginPath();
        ctx.arc(cx, cy, 2, 0, Math.PI * 2);
        ctx.fill();
        break;
      }
    }
  });
}

/** World-space bounds of the clickable Plaza Bulletin Board, anchored to the park's current bounds. */
export function getPlazaBoardWorldRect(state: Pick<WorldSnapshot, 'places'>): {
  x: number;
  y: number;
  w: number;
  h: number;
} {
  const park = state.places.find((p) => p.id === 'park');
  const px = park?.bounds.x ?? 10;
  const py = park?.bounds.y ?? 8;
  return {
    x: (px + 3) * WORLD_TILE_SIZE + 4, // originally x=13 => 446
    y: (py + 2) * WORLD_TILE_SIZE + 1, // originally y=10 => 341
    w: 2 * WORLD_TILE_SIZE - 8,
    h: 31,
  };
}

/** Tile anchor of the board, following the park as the town grows north. */
export function getPlazaBoardTile(state: Pick<WorldSnapshot, 'places'>): { x: number; y: number } {
  const park = state.places.find((p) => p.id === 'park');
  return { x: (park?.bounds.x ?? 10) + 3.5, y: (park?.bounds.y ?? 8) + 2 };
}

export function isPointOnPlazaBoard(
  wx: number,
  wy: number,
  state: Pick<WorldSnapshot, 'places'>
): boolean {
  const b = getPlazaBoardWorldRect(state);
  const pad = 5;
  return wx >= b.x - pad && wx <= b.x + b.w + pad && wy >= b.y - pad && wy <= b.y + b.h + 12;
}

/**
 * Draws the interactive wooden-roofed Plaza Bulletin & Newsstand Board (广场报刊栏)
 * directly below the central fountain, showing live miniature pinned papers & hover highlight.
 */
export function drawPlazaBulletinBoard(
  ctx: CanvasRenderingContext2D,
  state: WorldSnapshot,
  nowMs: number,
  isHovered: boolean
): void {
  const { x, y, w, h } = getPlazaBoardWorldRect(state);
  const posts = state.bulletinPosts ?? [];
  const hasActiveProposal = (state.projects ?? []).some(
    (p) => p.status === 'voting' && p.postedAtPlaza
  );

  ctx.save();

  // Soft ground shadow
  ctx.fillStyle = 'rgba(0, 0, 0, 0.34)';
  rRect(ctx, x + 3, y + h - 3, w - 4, 6, 3);
  ctx.fill();

  // Subtle pulsing outer glow when hovered or carrying a live proposal poster
  if (isHovered || hasActiveProposal) {
    const pulse = isHovered ? 0.92 : 0.45 + 0.35 * Math.sin(nowMs * 0.005);
    ctx.strokeStyle = isHovered
      ? `rgba(251, 191, 36, ${pulse.toFixed(2)})`
      : `rgba(56, 189, 248, ${pulse.toFixed(2)})`;
    ctx.lineWidth = isHovered ? 2.4 : 1.8;
    rRect(ctx, x - 3, y - 3, w + 6, h + 5, 5);
    ctx.stroke();
  }

  // Two wooden support legs
  ctx.fillStyle = '#451a03';
  ctx.fillRect(x + 7, y + h - 6, 4, 7);
  ctx.fillRect(x + w - 11, y + h - 6, 4, 7);

  // Main wooden display frame
  ctx.fillStyle = '#78350f';
  rRect(ctx, x + 2, y + 6, w - 4, h - 10, 3);
  ctx.fill();

  // Cork board interior backing
  ctx.fillStyle = '#9a6b39';
  ctx.fillRect(x + 5, y + 9, w - 10, h - 16);

  // Miniature pinned newspapers / notes reflecting real bulletin posts
  const sheetColors: Record<string, string> = {
    newspaper: '#fefce8',
    proposal: '#e0f2fe',
    wish: '#fef3c7',
    appeal: '#ffe4e6',
    notice: '#f1f5f9',
  };
  const miniCount = Math.min(4, Math.max(2, posts.length));
  const slotW = (w - 14) / 4;
  for (let i = 0; i < miniCount; i++) {
    const post = posts[i];
    const sx = x + 7 + i * slotW + 1;
    const sy = y + 10 + (i % 2 === 1 ? 1.5 : 0);
    const sw = slotW - 2.5;
    const sh = h - 20;
    ctx.fillStyle = post ? (sheetColors[post.kind] ?? '#fefce8') : '#fefce8';
    ctx.fillRect(sx, sy, sw, sh);
    // Tiny headline/text strokes
    ctx.fillStyle = post?.kind === 'proposal' ? '#0284c7' : post?.kind === 'appeal' ? '#e11d48' : '#78350f';
    ctx.fillRect(sx + 1.5, sy + 2, sw - 3, 1.5);
    ctx.fillStyle = 'rgba(30, 41, 59, 0.45)';
    ctx.fillRect(sx + 1.5, sy + 5, sw - 3, 1);
    ctx.fillRect(sx + 1.5, sy + 7.5, sw - 4, 1);
    // Tiny red/gold thumbtack pin
    ctx.fillStyle = post?.kind === 'proposal' ? '#38bdf8' : '#ef4444';
    ctx.beginPath();
    ctx.arc(sx + sw / 2, sy + 1, 1.2, 0, Math.PI * 2);
    ctx.fill();
  }

  // Pitched shingle roof awning
  ctx.fillStyle = isHovered ? '#d97706' : '#b45309';
  ctx.beginPath();
  ctx.moveTo(x - 2, y + 8);
  ctx.lineTo(x + 4, y);
  ctx.lineTo(x + w - 4, y);
  ctx.lineTo(x + w + 2, y + 8);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#fde68a';
  ctx.lineWidth = 0.9;
  ctx.stroke();

  // Crisp clickable pill label beneath the board
  const label = posts.length > 0 ? `📰 报刊栏 (${posts.length})` : '📰 报刊栏';
  ctx.font = '700 9.5px "Microsoft YaHei", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const tw = ctx.measureText(label).width + 10;
  const ly = y + h + 1;
  ctx.fillStyle = isHovered ? 'rgba(217, 119, 6, 0.96)' : 'rgba(15, 23, 42, 0.9)';
  rRect(ctx, x + w / 2 - tw / 2, ly, tw, 13, 6.5);
  ctx.fill();
  ctx.strokeStyle = isHovered ? '#fef08a' : hasActiveProposal ? '#38bdf8' : 'rgba(251, 191, 36, 0.55)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = isHovered ? '#fffbeb' : '#fde68a';
  ctx.fillText(label, x + w / 2, ly + 6.8);

  ctx.restore();
}
