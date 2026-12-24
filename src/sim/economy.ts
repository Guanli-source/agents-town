import { InventoryItem } from './types.js';

export const MAX_INVENTORY_SIZE = 5;
export const DEFAULT_COINS = 120;
export const VISITOR_DEFAULT_COINS = 200;
export const VISITOR_INTERACT_RADIUS = 3.2;

/**
 * Spatial proximity rule for visitor <-> resident interaction:
 * - Same named place is always talkable, for indoor rooms AND the open-air park.
 *   The plaza is one shared social space: residents sit at benches/furniture anchors around
 *   it, so their logical tile may be several tiles from the visitor even though they are
 *   visibly together in 银杏广场. (Same holds for rooms with multiple seats.)
 * - Between different places (or one side is on the street), visitors can only talk to
 *   someone standing face-to-face at a doorway (<= 1.6 tiles), so walls still block chat.
 * - Outdoors on the street (different/absent places), the reach is 3.2 tiles.
 */
export function isAgentNearVisitor(
  visitor: { active: boolean; x: number; y: number; currentPlaceId: string | null },
  agent: { x: number; y: number; currentPlaceId: string | null }
): boolean {
  if (!visitor.active) return false;
  const vPlace = visitor.currentPlaceId;
  const aPlace = agent.currentPlaceId;
  // Same room / same plaza = same social space, regardless of individual seat anchors.
  if (vPlace && vPlace === aPlace) return true;
  const vIndoor = vPlace && vPlace !== 'park' ? vPlace : null;
  const aIndoor = aPlace && aPlace !== 'park' ? aPlace : null;
  if (vIndoor || aIndoor) {
    return Math.hypot(agent.x - visitor.x, agent.y - visitor.y) <= 1.6;
  }
  return Math.hypot(agent.x - visitor.x, agent.y - visitor.y) <= VISITOR_INTERACT_RADIUS;
}

export interface CatalogItem {
  itemId: string;
  name: string;
  emoji: string;
  price: number;
  placeId: string;
  /** Tags help match gifts to resident tastes. */
  tags: string[];
}

export const ITEM_CATALOG: CatalogItem[] = [
  { itemId: 'pour_over_beans', name: '日晒手冲豆', emoji: '🫘', price: 28, placeId: 'cafe', tags: ['coffee', 'craft'] },
  { itemId: 'osmanthus_latte', name: '桂花燕麦拿铁', emoji: '☕', price: 18, placeId: 'cafe', tags: ['coffee', 'warm'] },
  { itemId: 'cinnamon_roll', name: '焦糖肉桂卷', emoji: '🥐', price: 16, placeId: 'bakery', tags: ['food', 'sweet'] },
  { itemId: 'sourdough_loaf', name: '现烤酸种面包', emoji: '🥖', price: 20, placeId: 'bakery', tags: ['food', 'warm'] },
  { itemId: 'warm_stew', name: '小酒馆主厨浓汤', emoji: '🍲', price: 26, placeId: 'bistro', tags: ['food', 'warm'] },
  { itemId: 'vintage_book', name: '小镇地方志手抄本', emoji: '📖', price: 24, placeId: 'library', tags: ['book', 'culture'] },
  { itemId: 'sketchbook', name: '水彩便携速写本', emoji: '🎨', price: 30, placeId: 'studio', tags: ['art', 'craft'] },
  { itemId: 'handmade_mug', name: '手作陶土咖啡杯', emoji: '🏺', price: 32, placeId: 'studio', tags: ['craft', 'coffee'] },
  { itemId: 'ginkgo_bouquet', name: '银杏叶小花束', emoji: '💐', price: 15, placeId: 'park', tags: ['nature', 'gift'] },
];

export const DEFAULT_RESIDENT_ITEMS: Record<string, string[]> = {
  linxia: ['pour_over_beans', 'handmade_mug'],
  chenmo: ['osmanthus_latte'],
  suqing: ['sketchbook', 'ginkgo_bouquet'],
  zhoubo: ['vintage_book'],
  ajie: ['cinnamon_roll', 'sourdough_loaf'],
  xunuo: ['vintage_book', 'osmanthus_latte'],
};

export function findCatalogItem(itemId: string): CatalogItem | undefined {
  return ITEM_CATALOG.find((x) => x.itemId === itemId);
}

export function createInventoryItem(
  catalog: CatalogItem,
  source: InventoryItem['source'],
  fromName?: string
): InventoryItem {
  return {
    id: `inv_${catalog.itemId}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    itemId: catalog.itemId,
    name: catalog.name,
    emoji: catalog.emoji,
    price: catalog.price,
    source,
    fromName,
  };
}

export function createInitialInventory(agentId: string): InventoryItem[] {
  const ids = DEFAULT_RESIDENT_ITEMS[agentId] ?? ['osmanthus_latte'];
  const items: InventoryItem[] = [];
  for (const itemId of ids) {
    const cat = findCatalogItem(itemId);
    if (cat) items.push(createInventoryItem(cat, 'initial'));
  }
  return items;
}

export function normalizeCoins(raw: unknown, fallback = DEFAULT_COINS): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(9999, Math.round(n)));
}

export function normalizeInventory(
  raw: unknown,
  fallbackAgentId?: string
): InventoryItem[] {
  if (!Array.isArray(raw)) {
    return fallbackAgentId ? createInitialInventory(fallbackAgentId) : [];
  }
  const out: InventoryItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Partial<InventoryItem>;
    const cat = typeof e.itemId === 'string' ? findCatalogItem(e.itemId) : undefined;
    const name = typeof e.name === 'string' && e.name.trim() ? e.name.trim() : cat?.name;
    if (!name) continue;
    out.push({
      id: typeof e.id === 'string' && e.id ? e.id : `inv_${out.length}_${Date.now().toString(36)}`,
      itemId: cat?.itemId ?? (typeof e.itemId === 'string' ? e.itemId : 'custom'),
      name,
      emoji: typeof e.emoji === 'string' && e.emoji ? e.emoji : (cat?.emoji ?? '🎁'),
      price: normalizeCoins(e.price ?? cat?.price ?? 15, 15),
      source:
        e.source === 'shop' || e.source === 'craft' || e.source === 'gift' || e.source === 'initial'
          ? e.source
          : 'initial',
      fromName: typeof e.fromName === 'string' && e.fromName.trim() ? e.fromName.trim() : undefined,
    });
    if (out.length >= MAX_INVENTORY_SIZE) break;
  }
  return out;
}

export function pickShopItemAtPlace(placeId: string, rng: () => number = Math.random): CatalogItem | null {
  const candidates = ITEM_CATALOG.filter((c) => c.placeId === placeId);
  if (candidates.length === 0) return null;
  return candidates[Math.floor(rng() * candidates.length) % candidates.length];
}
