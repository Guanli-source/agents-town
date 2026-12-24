import { FurnitureModule, Place, RoomObject, RoomObjectKind } from './types.js';

export const INTERIOR_W = 10;
export const INTERIOR_H = 8;
/** Interior door entry cells on the bottom wall (y = INTERIOR_H - 1). */
export const INTERIOR_DOOR_CELLS = [
  { x: 4, y: INTERIOR_H - 1 },
  { x: 5, y: INTERIOR_H - 1 },
] as const;

export interface RoomObjectCatalogEntry {
  kind: RoomObjectKind;
  name: string;
  icon: string;
  w: number;
  h: number;
  solid: boolean;
  defaultColor: string;
  category: 'furniture' | 'decor' | 'utility';
}

export const ROOM_OBJECT_CATALOG: RoomObjectCatalogEntry[] = [
  { kind: 'bed', name: '单人木床', icon: '🛏️', w: 2, h: 2, solid: true, defaultColor: '#b45309', category: 'furniture' },
  { kind: 'desk', name: '书桌工位', icon: '🖥️', w: 2, h: 1, solid: true, defaultColor: '#475569', category: 'furniture' },
  { kind: 'workbench', name: '手作工作台', icon: '🔨', w: 2, h: 1, solid: true, defaultColor: '#92400e', category: 'furniture' },
  { kind: 'bookshelf', name: '实木书架', icon: '📚', w: 2, h: 1, solid: true, defaultColor: '#78350f', category: 'furniture' },
  { kind: 'table', name: '木质圆桌', icon: '🪑', w: 2, h: 1, solid: true, defaultColor: '#a16207', category: 'furniture' },
  { kind: 'chair', name: '靠背木椅', icon: '🪑', w: 1, h: 1, solid: true, defaultColor: '#b45309', category: 'furniture' },
  { kind: 'sofa', name: '软垫沙发', icon: '🛋️', w: 2, h: 1, solid: true, defaultColor: '#0f766e', category: 'furniture' },
  { kind: 'counter', name: '吧台柜台', icon: '☕', w: 3, h: 1, solid: true, defaultColor: '#9a3412', category: 'furniture' },
  { kind: 'display_case', name: '玻璃展柜', icon: '🏺', w: 2, h: 1, solid: true, defaultColor: '#0369a1', category: 'furniture' },
  { kind: 'easel', name: '木质画架', icon: '🎨', w: 1, h: 1, solid: true, defaultColor: '#ca8a04', category: 'decor' },
  { kind: 'tea_mat', name: '品茶席', icon: '🍵', w: 2, h: 2, solid: false, defaultColor: '#15803d', category: 'decor' },
  { kind: 'vinyl_deck', name: '黑胶唱机', icon: '💿', w: 1, h: 1, solid: true, defaultColor: '#581c87', category: 'decor' },
  { kind: 'plant', name: '盆栽绿植', icon: '🪴', w: 1, h: 1, solid: true, defaultColor: '#16a34a', category: 'decor' },
  { kind: 'lamp', name: '暖光落地灯', icon: '💡', w: 1, h: 1, solid: true, defaultColor: '#eab308', category: 'decor' },
  { kind: 'rug', name: '编织地毯', icon: '🧶', w: 3, h: 2, solid: false, defaultColor: '#d97706', category: 'decor' },
  { kind: 'box', name: '收纳木箱', icon: '📦', w: 1, h: 1, solid: true, defaultColor: '#a16207', category: 'utility' },
  { kind: 'trash_can', name: '垃圾桶', icon: '🗑️', w: 1, h: 1, solid: true, defaultColor: '#64748b', category: 'utility' },
];

export function getObjectCatalogEntry(kind: RoomObjectKind): RoomObjectCatalogEntry {
  return ROOM_OBJECT_CATALOG.find((e) => e.kind === kind) ?? ROOM_OBJECT_CATALOG[ROOM_OBJECT_CATALOG.length - 1];
}

export function isIndoorPlace(place: Place | undefined | null): boolean {
  if (!place) return false;
  if (place.id === 'park') return false;
  if (place.isCustom && (place.category === 'park' || place.floorStyle === 'garden')) return false;
  return true;
}

export function clampObjectPosition(
  x: number,
  y: number,
  w: number,
  h: number
): { x: number; y: number } {
  const safeW = Math.max(1, Math.min(INTERIOR_W, Math.round(w)));
  const safeH = Math.max(1, Math.min(INTERIOR_H, Math.round(h)));
  return {
    x: Math.max(0, Math.min(INTERIOR_W - safeW, Math.round(x))),
    y: Math.max(0, Math.min(INTERIOR_H - safeH, Math.round(y))),
  };
}

export function objectCoversCell(obj: RoomObject, cx: number, cy: number): boolean {
  return cx >= obj.x && cx < obj.x + obj.w && cy >= obj.y && cy < obj.y + obj.h;
}

export function isDoorwayCell(cx: number, cy: number): boolean {
  return INTERIOR_DOOR_CELLS.some((d) => d.x === cx && d.y === cy);
}

export function objectBlocksDoorway(obj: RoomObject): boolean {
  if (!obj.solid) return false;
  return INTERIOR_DOOR_CELLS.some((d) => objectCoversCell(obj, d.x, d.y));
}

export function findOpenSpotInRoom(
  objects: RoomObject[],
  placeId: string,
  w: number,
  h: number,
  preferDoorClear = true
): { x: number; y: number } | null {
  const solids = objects.filter((o) => o.placeId === placeId && o.solid);
  const candidates: Array<{ x: number; y: number; score: number }> = [];
  for (let y = 0; y <= INTERIOR_H - h; y++) {
    for (let x = 0; x <= INTERIOR_W - w; x++) {
      let overlaps = false;
      for (const s of solids) {
        if (x < s.x + s.w && x + w > s.x && y < s.y + s.h && y + h > s.y) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;
      let blocksDoor = false;
      for (const d of INTERIOR_DOOR_CELLS) {
        if (d.x >= x && d.x < x + w && d.y >= y && d.y < y + h) {
          blocksDoor = true;
          break;
        }
      }
      if (preferDoorClear && blocksDoor) continue;
      // Prefer tidy wall-hugging spots slightly away from center
      const wallScore = (y === 0 ? -3 : 0) + (x === 0 || x + w === INTERIOR_W ? -2 : 0) + (blocksDoor ? 20 : 0);
      candidates.push({ x, y, score: wallScore + y * 0.2 });
    }
  }
  if (candidates.length === 0) {
    return preferDoorClear ? findOpenSpotInRoom(objects, placeId, w, h, false) : null;
  }
  candidates.sort((a, b) => a.score - b.score);
  return { x: candidates[0].x, y: candidates[0].y };
}

function makeObj(
  id: string,
  kind: RoomObjectKind,
  placeId: string,
  x: number,
  y: number,
  overrides?: Partial<RoomObject>
): RoomObject {
  const entry = getObjectCatalogEntry(kind);
  const w = overrides?.w ?? entry.w;
  const h = overrides?.h ?? entry.h;
  const pos = clampObjectPosition(x, y, w, h);
  return {
    id,
    kind,
    name: overrides?.name ?? entry.name,
    icon: overrides?.icon ?? entry.icon,
    placeId,
    x: pos.x,
    y: pos.y,
    w,
    h,
    color: overrides?.color ?? entry.defaultColor,
    solid: overrides?.solid ?? entry.solid,
    movable: overrides?.movable ?? true,
    ...(overrides?.ownerId ? { ownerId: overrides.ownerId } : {}),
    ...(overrides?.ownerName ? { ownerName: overrides.ownerName } : {}),
    ...(kind === 'trash_can' ? { trashedItems: overrides?.trashedItems ?? [] } : {}),
  };
}

export function createStarterObjectsForCustomPlace(
  place: Place,
  opts?: { omitBed?: boolean }
): RoomObject[] {
  const mods: FurnitureModule[] = place.furniture ?? ['round_tables', 'plant_garden'];
  const out: RoomObject[] = [];
  const slots: Array<{ x: number; y: number }> = [
    { x: 1, y: 0 },
    { x: 7, y: 0 },
    { x: 1, y: 3 },
    { x: 6, y: 3 },
  ];
  let idx = 0;

  // Cozy rug in the middle by default
  out.push(makeObj(`obj_${place.id}_rug`, 'rug', place.id, 3, 3, { color: place.color || '#d97706' }));

  const mapMod = (m: FurnitureModule): RoomObjectKind | null => {
    switch (m) {
      case 'bed':
        return opts?.omitBed ? null : 'bed';
      case 'bookshelf':
        return 'bookshelf';
      case 'counter_bar':
        return 'counter';
      case 'round_tables':
        return 'table';
      case 'workbench':
        return 'workbench';
      case 'easel':
        return 'easel';
      case 'plant_garden':
        return 'plant';
      case 'tea_mat':
        return 'tea_mat';
      case 'sofa_lounge':
        return 'sofa';
      case 'display_case':
        return 'display_case';
      case 'vinyl_deck':
        return 'vinyl_deck';
      case 'lanterns':
        return 'lamp';
      default:
        return null;
    }
  };

  for (const mod of mods) {
    const kind = mapMod(mod);
    if (!kind) continue;
    const slot = slots[idx % slots.length];
    idx++;
    out.push(makeObj(`obj_${place.id}_${kind}_${idx}`, kind, place.id, slot.x, slot.y));
  }

  out.push(makeObj(`obj_${place.id}_plant_extra`, 'plant', place.id, 9, 6));
  out.push(makeObj(`obj_${place.id}_trash`, 'trash_can', place.id, 0, 6));
  return out;
}

/**
 * Seeds spacious, richly furnished 10x8 starter interiors for all indoor buildings.
 * Notably, 松果极客屋 (home_pine) starts with TWO beds: 陈默's blue bed and 陆匠's amber wooden cot,
 * so 陆匠 (or the player) can move his wooden cot right into 匠心木屋!
 */
export function seedInitialRoomObjects(places: Place[]): RoomObject[] {
  const out: RoomObject[] = [];
  const hasPlace = (id: string) => places.some((p) => p.id === id);

  if (hasPlace('home_pine')) {
    out.push(
      makeObj('obj_pine_rug', 'rug', 'home_pine', 3, 3, { name: '深蓝编织地毯', color: '#3b82f6' }),
      makeObj('obj_pine_bed_chenmo', 'bed', 'home_pine', 1, 0, {
        name: '陈默的蓝床',
        color: '#2563eb',
        ownerId: 'chenmo',
        ownerName: '陈默',
      }),
      makeObj('obj_pine_bed_lujiang', 'bed', 'home_pine', 7, 0, {
        name: '陆匠的木床',
        color: '#b45309',
        ownerId: 'lujiang',
        ownerName: '陆匠',
      }),
      makeObj('obj_pine_desk', 'desk', 'home_pine', 1, 3, { name: '陈默代码桌', color: '#334155' }),
      makeObj('obj_pine_chair', 'chair', 'home_pine', 1, 4, { name: '工学椅', color: '#475569' }),
      makeObj('obj_pine_bookshelf', 'bookshelf', 'home_pine', 4, 0, { name: '技术书架', color: '#78350f' }),
      makeObj('obj_pine_box', 'box', 'home_pine', 8, 3, { name: '木工工具箱', color: '#a16207' }),
      makeObj('obj_pine_lamp', 'lamp', 'home_pine', 9, 0, { name: '暖光台灯', color: '#f59e0b' }),
      makeObj('obj_pine_plant', 'plant', 'home_pine', 9, 6, { name: '绿萝盆栽', color: '#16a34a' }),
      makeObj('obj_pine_trash', 'trash_can', 'home_pine', 0, 6, { name: '垃圾桶', color: '#64748b' })
    );
  }

  if (hasPlace('home_oak')) {
    out.push(
      makeObj('obj_oak_rug', 'rug', 'home_oak', 3, 3, { name: '暖米地毯', color: '#f59e0b' }),
      makeObj('obj_oak_bed_linxia', 'bed', 'home_oak', 1, 0, {
        name: '林夏的暖黄床',
        color: '#d97706',
        ownerId: 'linxia',
        ownerName: '林夏',
      }),
      makeObj('obj_oak_bed_suqing', 'bed', 'home_oak', 7, 0, {
        name: '苏晴的樱粉床',
        color: '#db2777',
        ownerId: 'suqing',
        ownerName: '苏晴',
      }),
      makeObj('obj_oak_easel', 'easel', 'home_oak', 7, 3, { name: '苏晴画架', color: '#ca8a04' }),
      makeObj('obj_oak_table', 'table', 'home_oak', 3, 3, { name: '茶歇小桌', color: '#b45309' }),
      makeObj('obj_oak_plant', 'plant', 'home_oak', 9, 6, { name: '琴叶榕', color: '#16a34a' }),
      makeObj('obj_oak_lamp', 'lamp', 'home_oak', 0, 3, { name: '暖黄落地灯', color: '#facc15' }),
      makeObj('obj_oak_trash', 'trash_can', 'home_oak', 0, 6)
    );
  }

  if (hasPlace('home_moss')) {
    out.push(
      makeObj('obj_moss_rug', 'rug', 'home_moss', 3, 3, { name: '青苔茶毯', color: '#65a30d' }),
      makeObj('obj_moss_bed_zhoubo', 'bed', 'home_moss', 1, 0, {
        name: '周伯的紫檀床',
        color: '#6d28d9',
        ownerId: 'zhoubo',
        ownerName: '周伯',
      }),
      makeObj('obj_moss_bookshelf', 'bookshelf', 'home_moss', 5, 0, { name: '地方志书架', color: '#78350f' }),
      makeObj('obj_moss_tea', 'tea_mat', 'home_moss', 4, 3, { name: '竹编品茶席', color: '#15803d' }),
      makeObj('obj_moss_plant', 'plant', 'home_moss', 8, 1, { name: '文竹盆景', color: '#16a34a' }),
      makeObj('obj_moss_trash', 'trash_can', 'home_moss', 0, 6)
    );
  }

  if (hasPlace('home_breeze')) {
    out.push(
      makeObj('obj_breeze_rug', 'rug', 'home_breeze', 3, 3, { name: '紫雾地毯', color: '#9333ea' }),
      makeObj('obj_breeze_bed_ajie', 'bed', 'home_breeze', 1, 0, {
        name: '阿杰的暖橙床',
        color: '#ea580c',
        ownerId: 'ajie',
        ownerName: '阿杰',
      }),
      makeObj('obj_breeze_bed_xunuo', 'bed', 'home_breeze', 7, 0, {
        name: '许诺的松绿床',
        color: '#059669',
        ownerId: 'xunuo',
        ownerName: '许诺',
      }),
      makeObj('obj_breeze_desk', 'desk', 'home_breeze', 6, 3, { name: '写作书桌', color: '#6d28d9' }),
      makeObj('obj_breeze_table', 'table', 'home_breeze', 1, 3, { name: '阁楼餐桌', color: '#c2410c' }),
      makeObj('obj_breeze_plant', 'plant', 'home_breeze', 9, 6),
      makeObj('obj_breeze_trash', 'trash_can', 'home_breeze', 0, 6)
    );
  }

  if (hasPlace('cafe')) {
    out.push(
      makeObj('obj_cafe_rug', 'rug', 'cafe', 3, 4, { name: '复古格纹毯', color: '#d97706' }),
      makeObj('obj_cafe_counter', 'counter', 'cafe', 3, 0, { name: '手冲吧台', color: '#92400e' }),
      makeObj('obj_cafe_table1', 'table', 'cafe', 1, 3, { name: '靠窗圆桌', color: '#b45309' }),
      makeObj('obj_cafe_table2', 'table', 'cafe', 6, 3, { name: '角落圆桌', color: '#b45309' }),
      makeObj('obj_cafe_sofa', 'sofa', 'cafe', 3, 5, { name: '焦糖沙发', color: '#b45309' }),
      makeObj('obj_cafe_plant', 'plant', 'cafe', 9, 0, { name: '龟背竹', color: '#16a34a' }),
      makeObj('obj_cafe_lamp', 'lamp', 'cafe', 0, 0),
      makeObj('obj_cafe_trash', 'trash_can', 'cafe', 0, 6)
    );
  }

  if (hasPlace('studio')) {
    out.push(
      makeObj('obj_studio_desk1', 'desk', 'studio', 1, 0, { name: '开发主工位', color: '#2563eb' }),
      makeObj('obj_studio_workbench', 'workbench', 'studio', 6, 0, { name: '木工打样台', color: '#92400e' }),
      makeObj('obj_studio_table', 'table', 'studio', 4, 3, { name: '头脑风暴桌', color: '#475569' }),
      makeObj('obj_studio_box', 'box', 'studio', 8, 3, { name: '零件收纳箱' }),
      makeObj('obj_studio_plant', 'plant', 'studio', 9, 6),
      makeObj('obj_studio_trash', 'trash_can', 'studio', 0, 6)
    );
  }

  if (hasPlace('library')) {
    out.push(
      makeObj('obj_lib_rug', 'rug', 'library', 3, 3, { name: '静音绒毯', color: '#7c3aed' }),
      makeObj('obj_lib_shelf1', 'bookshelf', 'library', 1, 0, { name: '文史书架', color: '#6d28d9' }),
      makeObj('obj_lib_shelf2', 'bookshelf', 'library', 6, 0, { name: '建筑图集架', color: '#78350f' }),
      makeObj('obj_lib_table', 'table', 'library', 4, 3, { name: '长条阅览桌', color: '#78350f' }),
      makeObj('obj_lib_sofa', 'sofa', 'library', 1, 4, { name: '读书沙发', color: '#5b21b6' }),
      makeObj('obj_lib_lamp', 'lamp', 'library', 9, 0),
      makeObj('obj_lib_trash', 'trash_can', 'library', 0, 6)
    );
  }

  if (hasPlace('bakery')) {
    out.push(
      makeObj('obj_bakery_counter', 'counter', 'bakery', 3, 0, { name: '烘焙展示柜', color: '#ea580c' }),
      makeObj('obj_bakery_table', 'table', 'bakery', 2, 3, { name: '麦香小桌', color: '#c2410c' }),
      makeObj('obj_bakery_display', 'display_case', 'bakery', 6, 3, { name: '面包货架', color: '#d97706' }),
      makeObj('obj_bakery_plant', 'plant', 'bakery', 9, 6),
      makeObj('obj_bakery_trash', 'trash_can', 'bakery', 0, 6)
    );
  }

  if (hasPlace('bistro')) {
    out.push(
      makeObj('obj_bistro_rug', 'rug', 'bistro', 3, 3, { name: '酒红地毯', color: '#e11d48' }),
      makeObj('obj_bistro_counter', 'counter', 'bistro', 3, 0, { name: '酒馆吧台', color: '#9f1239' }),
      makeObj('obj_bistro_table1', 'table', 'bistro', 1, 3, { name: '晚风双人桌', color: '#881337' }),
      makeObj('obj_bistro_table2', 'table', 'bistro', 6, 3, { name: '暖灯四人桌', color: '#881337' }),
      makeObj('obj_bistro_vinyl', 'vinyl_deck', 'bistro', 8, 0, { name: '酒馆黑胶机' }),
      makeObj('obj_bistro_trash', 'trash_can', 'bistro', 0, 6)
    );
  }

  // Also seed any custom indoor rooms (e.g. 匠心木屋, 春日灵感角, 雨韵茶室, 冬日手作角)
  const lujiangBedAlreadySeeded = out.some((o) => o.ownerId === 'lujiang' && o.kind === 'bed');
  for (const place of places) {
    if (!place.isCustom || !isIndoorPlace(place)) continue;
    const isCraftsmanHome =
      place.category === 'home' &&
      (place.name.includes('匠心') || place.name.includes('陆匠') || place.description?.includes('陆匠'));
    out.push(
      ...createStarterObjectsForCustomPlace(place, {
        omitBed: isCraftsmanHome && lujiangBedAlreadySeeded,
      })
    );
  }

  return out;
}

export function normalizeRoomObjects(raw: unknown, places: Place[]): RoomObject[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return seedInitialRoomObjects(places);
  }
  const validPlaces = new Set(places.filter(isIndoorPlace).map((p) => p.id));
  const out: RoomObject[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Partial<RoomObject>;
    if (!r.id || !r.kind || !r.placeId || !validPlaces.has(r.placeId)) continue;
    const entry = getObjectCatalogEntry(r.kind);
    const w = Number.isFinite(Number(r.w)) ? Math.max(1, Math.min(4, Math.round(Number(r.w)))) : entry.w;
    const h = Number.isFinite(Number(r.h)) ? Math.max(1, Math.min(3, Math.round(Number(r.h)))) : entry.h;
    const pos = clampObjectPosition(Number(r.x) || 0, Number(r.y) || 0, w, h);
    out.push({
      id: String(r.id),
      kind: r.kind,
      name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 14) : entry.name,
      icon: typeof r.icon === 'string' && r.icon.trim() ? r.icon.trim() : entry.icon,
      placeId: r.placeId,
      x: pos.x,
      y: pos.y,
      w,
      h,
      color: typeof r.color === 'string' ? r.color : entry.defaultColor,
      solid: typeof r.solid === 'boolean' ? r.solid : entry.solid,
      movable: typeof r.movable === 'boolean' ? r.movable : true,
      ...(typeof r.ownerId === 'string' ? { ownerId: r.ownerId } : {}),
      ...(typeof r.ownerName === 'string' ? { ownerName: r.ownerName } : {}),
      ...(typeof r.lastMovedById === 'string' ? { lastMovedById: r.lastMovedById } : {}),
      ...(typeof r.lastMovedByName === 'string' ? { lastMovedByName: r.lastMovedByName } : {}),
      ...(r.kind === 'trash_can'
        ? { trashedItems: Array.isArray(r.trashedItems) ? r.trashedItems.slice(0, 12) : [] }
        : {}),
    });
  }
  return out.length > 0 ? out : seedInitialRoomObjects(places);
}
