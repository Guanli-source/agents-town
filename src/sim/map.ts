import { Place, Point, TileType } from './types.js';

export const MAP_WIDTH = 28;
export const MAP_HEIGHT = 18;

export interface TownMap {
  width: number;
  height: number;
  tiles: TileType[][];
  places: Place[];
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
    // Top row: Cafe (NW), Co-working Studio (N), Library (NE)
    makeBuilding('cafe', '晨光咖啡馆', '☕', 'cafe', 1, 1, 7, 5, { x: 4, y: 5 }, '#d97706'),
    makeBuilding('studio', '创客工坊', '💻', 'work', 10, 1, 8, 5, { x: 14, y: 5 }, '#2563eb'),
    makeBuilding('library', '静谧图书馆', '📚', 'library', 20, 1, 7, 5, { x: 23, y: 5 }, '#7c3aed'),

    // Middle flanks: Bakery (W), Convenience Grocery (E)
    makeBuilding('bakery', '麦香面包铺', '🥐', 'shop', 2, 8, 6, 3, { x: 7, y: 9 }, '#ea580c'),
    makeBuilding('park', '中心银杏广场', '🌳', 'park', 10, 8, 8, 3, { x: 12, y: 8 }, '#16a34a'),
    makeBuilding('bistro', '晚风小酒馆', '🍲', 'cafe', 20, 8, 6, 3, { x: 20, y: 9 }, '#e11d48'),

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

  // Bottom row: 4 Residential Homes along South Avenue (y=13..16, doors at y=13 facing road y=12)
  places.push(
    makeBuilding('home_oak', '橡木合租屋', '🏡', 'home', 1, 13, 6, 4, { x: 4, y: 13 }, '#059669'),
    makeBuilding('home_pine', '松果极客屋', '🏠', 'home', 10, 13, 4, 4, { x: 11, y: 13 }, '#0284c7'),
    makeBuilding('home_moss', '青苔书院', '🏡', 'home', 14, 13, 4, 4, { x: 16, y: 13 }, '#65a30d'),
    makeBuilding('home_breeze', '晚风阁楼', '🏠', 'home', 20, 13, 7, 4, { x: 23, y: 13 }, '#9333ea')
  );

  return { width: MAP_WIDTH, height: MAP_HEIGHT, tiles, places };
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
