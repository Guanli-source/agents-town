import { ConstructionProject, Place, Point, TileType } from './types.js';

export const MAP_WIDTH = 28;
export const MAP_HEIGHT = 18;
export const VERTICAL_BLOCK_ROWS = 8;
export const MAX_CUSTOM_BUILDINGS = 12;

export interface TownMap {
  width: number;
  height: number;
  tiles: TileType[][];
  places: Place[];
  /** Rows ever prepended north (multiple of VERTICAL_BLOCK_ROWS). */
  northShift: number;
  /** Rows appended south (multiple of VERTICAL_BLOCK_ROWS). */
  southRows: number;
}

export function buildTownMap(): TownMap {
  const tiles: TileType[][] = Array.from({ length: MAP_HEIGHT }, () =>
    Array.from({ length: MAP_WIDTH }, () => 'grass' as TileType)
  );

  const fillRect = (x: number, y: number, w: number, h: number, type: TileType) => {
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) {
        if (yy >= 0 && yy < MAP_HEIGHT && xx >= 0 && xx < MAP_WIDTH) {
          tiles[yy][xx] = type;
        }
      }
    }
  };

  // Main horizontal & vertical roads
  fillRect(1, 6, 26, 2, 'road');   // North-mid avenue
  fillRect(1, 11, 26, 2, 'road');  // South avenue
  fillRect(8, 1, 2, 16, 'road');   // West cross street
  fillRect(18, 1, 2, 16, 'road');  // East cross street

  // Central Park Plaza (between roads: x=10..17, y=8..10)
  fillRect(10, 8, 8, 3, 'plaza');
  // Small fountain in the center of the plaza
  tiles[9][13] = 'water';
  tiles[9][14] = 'water';

  const makeBuilding = (
    id: string,
    name: string,
    icon: string,
    category: Place['category'],
    x: number,
    y: number,
    w: number,
    h: number,
    door: Point,
    color: string
  ): Place => {
    // Walls & floor
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) {
        const isEdge = xx === x || xx === x + w - 1 || yy === y || yy === y + h - 1;
        tiles[yy][xx] = isEdge ? 'wall' : 'floor';
      }
    }
    tiles[door.y][door.x] = 'floor';

    const spots: Point[] = [];
    for (let yy = y + 1; yy < y + h - 1; yy++) {
      for (let xx = x + 1; xx < x + w - 1; xx++) {
        spots.push({ x: xx, y: yy });
      }
    }

    return {
      id,
      name,
      icon,
      category,
      bounds: { x, y, w, h },
      door,
      spots,
      color,
    };
  };

  const places: Place[] = [
    // Top row: Cafe (NW), Co-working Studio (N), Library (NE) — doors on bottom wall
    makeBuilding('cafe', '晨光咖啡馆', '☕', 'cafe', 1, 1, 7, 5, { x: 4, y: 5 }, '#d97706'),
    makeBuilding('studio', '创客工坊', '💻', 'work', 10, 1, 8, 5, { x: 14, y: 5 }, '#2563eb'),
    makeBuilding('library', '静谧图书馆', '📚', 'library', 20, 1, 7, 5, { x: 23, y: 5 }, '#7c3aed'),

    // Middle flanks: Bakery (W), Bistro (E) — doors on bottom wall facing south avenue (y=11)
    makeBuilding('bakery', '麦香面包铺', '🥐', 'shop', 2, 8, 6, 3, { x: 5, y: 10 }, '#ea580c'),
    makeBuilding('park', '中心银杏广场', '🌳', 'park', 10, 8, 8, 3, { x: 12, y: 8 }, '#16a34a'),
    makeBuilding('bistro', '晚风小酒馆', '🍲', 'cafe', 20, 8, 6, 3, { x: 23, y: 10 }, '#e11d48'),

    // Note: restore park plaza tiles (makeBuilding turned park edges into walls, override park as open plaza!)
  ];

  // Re-open central park as an open-air plaza without walls
  fillRect(10, 8, 8, 3, 'plaza');
  tiles[9][13] = 'water';
  tiles[9][14] = 'water';
  const parkPlace = places.find((p) => p.id === 'park')!;
  parkPlace.spots = [
    { x: 10, y: 8 }, { x: 11, y: 8 }, { x: 12, y: 8 }, { x: 15, y: 8 }, { x: 16, y: 8 }, { x: 17, y: 8 },
    { x: 10, y: 9 }, { x: 11, y: 9 }, { x: 12, y: 9 }, { x: 15, y: 9 }, { x: 16, y: 9 }, { x: 17, y: 9 },
    { x: 10, y: 10 }, { x: 11, y: 10 }, { x: 12, y: 10 }, { x: 15, y: 10 }, { x: 16, y: 10 }, { x: 17, y: 10 },
  ];

  // Bottom row: 4 Residential Homes along South Avenue (y=13..16) — doors uniformly on bottom wall (y=16)
  places.push(
    makeBuilding('home_oak', '橡木合租屋', '🏡', 'home', 1, 13, 6, 4, { x: 4, y: 16 }, '#059669'),
    makeBuilding('home_pine', '松果极客屋', '🏠', 'home', 10, 13, 4, 4, { x: 12, y: 16 }, '#0284c7'),
    makeBuilding('home_moss', '青苔书院', '🏡', 'home', 14, 13, 4, 4, { x: 16, y: 16 }, '#65a30d'),
    makeBuilding('home_breeze', '晚风阁楼', '🏠', 'home', 20, 13, 7, 4, { x: 23, y: 16 }, '#9333ea')
  );

  return { width: MAP_WIDTH, height: MAP_HEIGHT, tiles, places, northShift: 0, southRows: 0 };
}

function tileCost(tile: TileType): number {
  switch (tile) {
    case 'road':
    case 'plaza':
    case 'floor':
      return 1.0;
    case 'grass':
      return 2.6; // Agents prefer walking on roads and plazas
    case 'wall':
    case 'water':
    default:
      return Infinity;
  }
}

export function isWalkable(tiles: TileType[][], x: number, y: number): boolean {
  if (y < 0 || y >= tiles.length || x < 0 || x >= tiles[0].length) return false;
  return tileCost(tiles[y][x]) < Infinity;
}

/**
 * Weighted A* pathfinding on the 2D grid so agents follow sidewalks/roads and enter doors naturally.
 */
export function findPath(tiles: TileType[][], start: Point, goal: Point): Point[] {
  if (start.x === goal.x && start.y === goal.y) return [];
  if (!isWalkable(tiles, goal.x, goal.y)) return [];

  const key = (x: number, y: number) => `${x},${y}`;
  const open: Array<{ x: number; y: number; g: number; f: number }> = [];
  const gScore = new Map<string, number>();
  const cameFrom = new Map<string, Point>();
  const closed = new Set<string>();

  const h = (x: number, y: number) => Math.abs(x - goal.x) + Math.abs(y - goal.y);

  const startKey = key(start.x, start.y);
  gScore.set(startKey, 0);
  open.push({ x: start.x, y: start.y, g: 0, f: h(start.x, start.y) });

  const dirs = [
    { dx: 1, dy: 0 },
    { dx: -1, dy: 0 },
    { dx: 0, dy: 1 },
    { dx: 0, dy: -1 },
  ];

  while (open.length > 0) {
    open.sort((a, b) => a.f - b.f);
    const current = open.shift()!;
    const cKey = key(current.x, current.y);

    if (current.x === goal.x && current.y === goal.y) {
      const path: Point[] = [];
      let curr: Point | undefined = { x: goal.x, y: goal.y };
      while (curr && !(curr.x === start.x && curr.y === start.y)) {
        path.push(curr);
        curr = cameFrom.get(key(curr.x, curr.y));
      }
      path.reverse();
      return path;
    }

    if (closed.has(cKey)) continue;
    closed.add(cKey);

    for (const { dx, dy } of dirs) {
      const nx = current.x + dx;
      const ny = current.y + dy;
      if (!isWalkable(tiles, nx, ny)) continue;
      const nKey = key(nx, ny);
      if (closed.has(nKey)) continue;

      const tentativeG = current.g + tileCost(tiles[ny][nx]);
      const prevG = gScore.get(nKey) ?? Infinity;
      if (tentativeG < prevG) {
        cameFrom.set(nKey, { x: current.x, y: current.y });
        gScore.set(nKey, tentativeG);
        open.push({ x: nx, y: ny, g: tentativeG, f: tentativeG + h(nx, ny) });
      }
    }
  }

  return [];
}

export function findPlaceAt(places: Place[], x: number, y: number): Place | null {
  for (const p of places) {
    const { x: bx, y: by, w, h } = p.bounds;
    if (x >= bx && x < bx + w && y >= by && y < by + h) {
      return p;
    }
  }
  return null;
}


function verticalRoadColumns(map: TownMap): number[] {
  const cols = [8, 9, 18, 19];
  for (let blockX = MAP_WIDTH; blockX + 6 <= map.width; blockX += 8) {
    if (blockX + 6 < map.width) cols.push(blockX + 6);
    if (blockX + 7 < map.width) cols.push(blockX + 7);
  }
  return cols;
}

/**
 * Expands the town map eastward by 8 columns. Horizontal avenues are continued from the
 * existing grid (not hardcoded y rows), and new north-south cross streets connect to every
 * avenue — so east expansion still works after the town has grown north/south.
 */
export function expandMapEast(map: TownMap): number {
  const startX = map.width;
  const addCols = 8;
  // This base-grid column is 'road' exactly on every east-west avenue row.
  const avenueCol = Math.min(4, startX - 1);
  for (let y = 0; y < map.height; y++) {
    const isAvenue = map.tiles[y][avenueCol] === 'road';
    for (let dx = 0; dx < addCols; dx++) {
      let tile: TileType = isAvenue ? 'road' : 'grass';
      if ((dx === 6 || dx === 7) && y >= 1 && y <= map.height - 2) {
        tile = 'road';
      }
      map.tiles[y].push(tile);
    }
  }
  map.width += addCols;
  return startX;
}

/**
 * Grows the town upward by one 8-row block: new north plots (y=1..5) face a new avenue
 * (y=6..7). All existing map places shift down; the caller must shift world entities too
 * (see TownWorld.expandTownNorth).
 */
export function expandMapNorth(map: TownMap, rows = VERTICAL_BLOCK_ROWS): void {
  const cols = new Set(verticalRoadColumns(map));
  const newRows: TileType[][] = Array.from({ length: rows }, (_, y) =>
    Array.from({ length: map.width }, (_, x): TileType => {
      if (y === rows - 2 || y === rows - 1) return 'road';
      if (y >= 1 && cols.has(x)) return 'road';
      return 'grass';
    })
  );
  map.tiles = [...newRows, ...map.tiles];
  map.height += rows;
  map.northShift += rows;
  // The old top border row sits at y=rows now; vertical streets must cross it.
  if (rows >= 1 && rows < map.height) {
    for (const x of cols) map.tiles[rows][x] = 'road';
  }
  for (const place of map.places) {
    place.bounds.y += rows;
    if (place.door) place.door.y += rows;
    place.spots = place.spots.map((s) => ({ x: s.x, y: s.y + rows }));
  }
}

/** Grows the town downward by one 8-row block: new south avenue (first 2 rows), plots below it. */
export function expandMapSouth(map: TownMap, rows = VERTICAL_BLOCK_ROWS): void {
  const cols = new Set(verticalRoadColumns(map));
  const newRows: TileType[][] = Array.from({ length: rows }, (_, dy) =>
    Array.from({ length: map.width }, (_, x): TileType => {
      if (dy === 0 || dy === 1) return 'road';
      if (dy < rows - 1 && cols.has(x)) return 'road';
      return 'grass';
    })
  );
  map.tiles.push(...newRows);
  map.height += rows;
  map.southRows += rows;
}

export type BuildingPlotKind = 'north' | 'south' | 'east';

export interface BuildingPlotCandidate {
  kind: BuildingPlotKind;
  bounds: { x: number; y: number; w: number; h: number };
  door: Point;
}

/**
 * Lists every road-connected plot in the current map, regardless of whether it is already
 * occupied: north blocks, south blocks, and the legacy east blocks (whose y rows shift along
 * with north growth). Callers filter out occupied bounds and decide which direction to grow.
 */
export function listBuildingPlotCandidates(map: TownMap): BuildingPlotCandidate[] {
  const out: BuildingPlotCandidate[] = [];
  const plotColumns = [1, 10, 20];

  const northBlocks = Math.floor(map.northShift / VERTICAL_BLOCK_ROWS);
  for (let k = 0; k < northBlocks; k++) {
    const top = k * VERTICAL_BLOCK_ROWS;
    for (const x of plotColumns) {
      out.push({
        kind: 'north',
        bounds: { x, y: top + 1, w: 6, h: 5 },
        door: { x: x + 3, y: top + 5 },
      });
    }
  }

  const southBlocks = Math.floor(map.southRows / VERTICAL_BLOCK_ROWS);
  const southStart = MAP_HEIGHT + map.northShift;
  for (let k = 0; k < southBlocks; k++) {
    const top = southStart + k * VERTICAL_BLOCK_ROWS;
    for (const x of plotColumns) {
      out.push({
        kind: 'south',
        bounds: { x, y: top + 2, w: 6, h: 5 },
        door: { x: x + 3, y: top + 6 },
      });
    }
  }

  const shift = map.northShift;
  for (let blockX = MAP_WIDTH; blockX + 6 <= map.width; blockX += 8) {
    out.push({
      kind: 'east',
      bounds: { x: blockX, y: 1 + shift, w: 6, h: 5 },
      door: { x: blockX + 3, y: 5 + shift },
    });
    out.push({
      kind: 'east',
      bounds: { x: blockX, y: 8 + shift, w: 6, h: 3 },
      door: { x: blockX + 3, y: 10 + shift },
    });
    out.push({
      kind: 'east',
      bounds: { x: blockX, y: 13 + shift, w: 6, h: 4 },
      door: { x: blockX + 3, y: 16 + shift },
    });
  }
  return out;
}

export function markConstructionSiteOnMap(
  map: TownMap,
  bounds: { x: number; y: number; w: number; h: number }
): void {
  while (map.height < bounds.y + bounds.h + 1) {
    expandMapSouth(map);
  }
  while (map.width < bounds.x + bounds.w + 2) {
    expandMapEast(map);
  }
  for (let yy = bounds.y; yy < bounds.y + bounds.h; yy++) {
    for (let xx = bounds.x; xx < bounds.x + bounds.w; xx++) {
      if (yy >= 0 && yy < map.height && xx >= 0 && xx < map.width) {
        map.tiles[yy][xx] = 'plaza';
      }
    }
  }
}

/**
 * Converts a completed ConstructionProject into a real furnished Place with walls,
 * door, walkable interior floor tiles, and spots so all residents can visit & route inside.
 */
export function applyCompletedBuildingToMap(
  map: TownMap,
  project: ConstructionProject
): Place | null {
  const bounds = project.plotBounds;
  const door = project.door;
  if (!bounds || !door) return null;

  while (map.height < bounds.y + bounds.h + 1) {
    expandMapSouth(map);
  }
  while (map.width < bounds.x + bounds.w + 2) {
    expandMapEast(map);
  }

  const { x, y, w, h } = bounds;
  const bp = project.blueprint;
  const isOpenAir = bp.category === 'park' || bp.floorStyle === 'garden';
  // Keep every indoor cottage's real doorway uniformly on the bottom (south) facade wall
  const effectiveDoor: Point = isOpenAir
    ? { ...door }
    : { x: x + Math.floor(w / 2), y: y + h - 1 };

  const spots: Point[] = [];
  if (isOpenAir) {
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) {
        map.tiles[yy][xx] = 'plaza';
        if (xx > x && xx < x + w - 1 && yy > y && yy < y + h - 1) {
          spots.push({ x: xx, y: yy });
        }
      }
    }
  } else {
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) {
        const isEdge = xx === x || xx === x + w - 1 || yy === y || yy === y + h - 1;
        map.tiles[yy][xx] = isEdge ? 'wall' : 'floor';
      }
    }
    map.tiles[effectiveDoor.y][effectiveDoor.x] = 'floor';
    for (let yy = y + 1; yy < y + h - 1; yy++) {
      for (let xx = x + 1; xx < x + w - 1; xx++) {
        spots.push({ x: xx, y: yy });
      }
    }
  }
  if (spots.length === 0) {
    spots.push({ x: Math.min(x + 1, x + w - 1), y: Math.min(y + 1, y + h - 1) });
  }

  const place: Place = {
    id: bp.id,
    name: bp.name,
    icon: bp.icon,
    category: bp.category,
    bounds: { ...bounds },
    door: effectiveDoor,
    spots,
    color: bp.color,
    isCustom: true,
    floorStyle: bp.floorStyle,
    furniture: [...bp.furniture],
    description: bp.description,
    proposerName: bp.proposerName,
  };

  const existingIdx = map.places.findIndex((p) => p.id === place.id);
  if (existingIdx >= 0) {
    map.places[existingIdx] = place;
  } else {
    map.places.push(place);
  }
  return place;
}
