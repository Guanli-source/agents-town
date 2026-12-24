import {
  AgentState,
  ConversationRecord,
  DailyNewspaper,
  GiftEventRecord,
  NewspaperHighlight,
  PromiseRecord,
  RelationshipEdge,
  SeasonState,
  SeasonType,
  TownMessage,
  WeatherState,
  WeatherType,
} from './types.js';

export const DAYS_PER_SEASON = 7;
export const SEASON_ORDER: SeasonType[] = ['spring', 'summer', 'autumn', 'winter'];

export const SEASON_META: Record<SeasonType, { label: string; icon: string }> = {
  spring: { label: '春', icon: '🌸' },
  summer: { label: '夏', icon: '☀️' },
  autumn: { label: '秋', icon: '🍂' },
  winter: { label: '冬', icon: '❄️' },
};

/**
 * Computes current season deterministically from `day` plus optional manual `seasonOffset`
 * (0..3) so existing saves automatically map to a season with zero migration required.
 */
export function computeSeasonState(day: number, seasonOffset = 0): SeasonState {
  const safeDay = Math.max(1, Math.floor(day || 1));
  const zeroBased = safeDay - 1;
  const rawIdx = Math.floor(zeroBased / DAYS_PER_SEASON) + Math.max(0, Math.floor(seasonOffset || 0));
  const type = SEASON_ORDER[((rawIdx % 4) + 4) % 4];
  const meta = SEASON_META[type];
  return {
    type,
    label: meta.label,
    icon: meta.icon,
    dayInSeason: (zeroBased % DAYS_PER_SEASON) + 1,
    daysPerSeason: DAYS_PER_SEASON,
    year: Math.floor(zeroBased / (DAYS_PER_SEASON * 4)) + 1,
  };
}

/** Season-specific weather flavor labels & descriptions. */
export const SEASONAL_WEATHER_META: Record<
  SeasonType,
  Record<WeatherType, { label: string; icon: string; description: string }>
> = {
  spring: {
    sunny: { label: '春和景明', icon: '☀️', description: '暖阳与微风拂过草地，适合写生和咖啡馆外摆' },
    rainy: { label: '绵绵春雨', icon: '🌧️', description: '细雨润物，居民出门撑伞、户外活动自动改去室内避雨' },
    breezy: { label: '落樱春风', icon: '🌸', description: '粉色花瓣随风飘落，整个小镇洋溢着明媚春意' },
    snowy: { label: '倒春微雪', icon: '❄️', description: '罕见的春日细雪轻轻飘落' },
  },
  summer: {
    sunny: { label: '晴朗烈日', icon: '☀️', description: '盛夏白昼漫长，冰美式与广场树荫最受欢迎' },
    rainy: { label: '夏日阵雨', icon: '🌧️', description: '阵雨带来清凉，居民自动撑伞并躲进咖啡馆或图书馆' },
    breezy: { label: '清爽夏风', icon: '🍃', description: '凉风穿堂而过，吹散盛夏暑气，适合傍晚散步' },
    snowy: { label: '奇异夏雪', icon: '❄️', description: '罕见的清凉雪花飘过小镇' },
  },
  autumn: {
    sunny: { label: '秋高气爽', icon: '☀️', description: '金秋阳光正好，适合在银杏广场散步与聚会' },
    rainy: { label: '秋雨微凉', icon: '🌧️', description: '秋雨淅沥，居民出门打伞、改去室内喝一杯热的' },
    breezy: { label: '秋风落叶', icon: '🍂', description: '金黄银杏叶随风飞舞，烘焙与手冲香气格外迷人' },
    snowy: { label: '初霜微雪', icon: '❄️', description: '深秋偶见零星雪花，提醒大家添衣保暖' },
  },
  winter: {
    sunny: { label: '冬日暖阳', icon: '☀️', description: '寒冬难得的晴朗暖阳，适合晒太阳与喝热汤' },
    rainy: { label: '冬日冷雨', icon: '🌧️', description: '冷雨霏霏，居民撑伞赶路并早早躲进暖融融的室内' },
    breezy: { label: '凛冽寒风', icon: '🌬️', description: '寒风吹过街巷，路灯与暖黄窗户早早点亮' },
    snowy: { label: '冬日飘雪', icon: '❄️', description: '细雪静静覆满屋檐与广场，小酒馆和咖啡馆最温暖' },
  },
};

export const WEATHER_META: Record<WeatherType, { label: string; icon: string; description: string }> =
  SEASONAL_WEATHER_META.autumn;

const SEASON_WEATHER_WEIGHTS: Record<SeasonType, Record<WeatherType, number>> = {
  spring: { sunny: 40, rainy: 35, breezy: 25, snowy: 0 },
  summer: { sunny: 55, rainy: 30, breezy: 15, snowy: 0 },
  autumn: { sunny: 35, rainy: 20, breezy: 40, snowy: 5 },
  winter: { sunny: 25, rainy: 10, breezy: 20, snowy: 45 },
};

export function createWeatherState(
  type: WeatherType,
  day: number,
  season: SeasonType = 'autumn'
): WeatherState {
  const table = SEASONAL_WEATHER_META[season] ?? SEASONAL_WEATHER_META.autumn;
  const safeType: WeatherType = type in table ? type : 'sunny';
  const meta = table[safeType];
  return {
    type: safeType,
    label: meta.label,
    icon: meta.icon,
    description: meta.description,
    changedDay: day,
  };
}

export function normalizeWeatherState(
  raw: unknown,
  currentDay: number,
  season: SeasonType = 'autumn'
): WeatherState {
  if (raw && typeof raw === 'object') {
    const w = raw as Partial<WeatherState>;
    if (typeof w.type === 'string' && w.type in WEATHER_META) {
      return createWeatherState(w.type as WeatherType, Number(w.changedDay) || currentDay, season);
    }
  }
  return createWeatherState('sunny', currentDay, season);
}

/**
 * Picks next day's weather from the current season's probability matrix,
 * adding gentle cross-day continuity (inertia) while strictly respecting 0% snow in spring/summer.
 */
export function pickNextWeather(
  prev: WeatherType,
  season: SeasonType = 'autumn',
  rng: () => number = Math.random
): WeatherType {
  const weights = SEASON_WEATHER_WEIGHTS[season] ?? SEASON_WEATHER_WEIGHTS.autumn;
  const entries = (Object.entries(weights) as Array<[WeatherType, number]>).filter(([, w]) => w > 0);
  // Gentle continuity: 22% chance to keep previous weather if it's valid in this season
  if ((weights[prev] ?? 0) > 0 && rng() < 0.22) {
    return prev;
  }
  const total = entries.reduce((sum, [, w]) => sum + w, 0);
  let r = rng() * total;
  for (const [type, w] of entries) {
    r -= w;
    if (r <= 0) return type;
  }
  return entries[0]?.[0] ?? 'sunny';
}

export interface GenerateNewspaperParams {
  reportDay: number;
  publishedDay: number;
  publishedTimeStr: string;
  season?: SeasonState;
  weather: WeatherState;
  agents: AgentState[];
  conversations: ConversationRecord[];
  relationships: RelationshipEdge[];
  promises: PromiseRecord[];
  messages: TownMessage[];
  gifts: GiftEventRecord[];
}

export function generateDailyNewspaper(params: GenerateNewspaperParams): DailyNewspaper {
  const {
    reportDay,
    publishedDay,
    publishedTimeStr,
    season,
    weather,
    agents,
    conversations,
    relationships,
    promises,
    messages,
    gifts,
  } = params;

  const dayConvs = conversations.filter((c) => c.day === reportDay);
  const dayPromises = promises.filter((p) => p.day === reportDay);
  const keptPromises = dayPromises.filter((p) => p.status === 'kept');
  const brokenPromises = dayPromises.filter((p) => p.status === 'broken');
  const dayGifts = gifts.filter((g) => g.day === reportDay);
  const activeRumors = messages.filter((m) => m.status === 'active');

  const highlights: NewspaperHighlight[] = [];

  // 1. Hottest rumor / town message
  const topMsg = [...messages].sort(
    (a, b) => (b.knownBy?.length ?? 0) + (b.edges?.length ?? 0) - ((a.knownBy?.length ?? 0) + (a.edges?.length ?? 0))
  )[0];
  if (topMsg && (topMsg.knownBy?.length ?? 0) > 0) {
    highlights.push({
      icon: '📡',
      category: 'rumor',
      title: `热议话题：「${topMsg.title}」`,
      detail: `目前已有 ${topMsg.knownBy.length}/${agents.length} 位居民听说，经过 ${topMsg.edges.length} 次口耳相传，引发 ${topMsg.actions.length} 条居民行动。`,
    });
  }

  // 2. Warmest / sharpest conversation of the day
  const warmest = [...dayConvs]
    .filter((c) => typeof c.affinityDelta === 'number' && c.affinityDelta > 0)
    .sort((a, b) => (b.affinityDelta ?? 0) - (a.affinityDelta ?? 0))[0];
  if (warmest) {
    highlights.push({
      icon: '💗',
      category: 'relation',
      title: `关系升温：${warmest.participantNames[0]} × ${warmest.participantNames[1]}`,
      detail: `两人在${warmest.placeName}相谈甚欢（好感 +${warmest.affinityDelta}）${
        warmest.impressionAToB ? `，留下了「${warmest.impressionAToB}」的新印象` : ''
      }。`,
    });
  }

  const clash = [...dayConvs]
    .filter((c) => c.tone === 'clash' || (typeof c.affinityDelta === 'number' && c.affinityDelta <= -2))
    .sort((a, b) => (a.affinityDelta ?? 0) - (b.affinityDelta ?? 0))[0];
  if (clash) {
    highlights.push({
      icon: '⚡',
      category: 'relation',
      title: `小风波：${clash.participantNames[0]} 与 ${clash.participantNames[1]}`,
      detail: `两人在${clash.placeName}气氛有些紧绷（好感 ${clash.affinityDelta ?? 0}），街坊们都在关心他们什么时候和好。`,
    });
  }

  // 3. Promises kept / broken
  if (keptPromises.length > 0) {
    const p = keptPromises[0];
    highlights.push({
      icon: '🤝',
      category: 'promise',
      title: `如约相聚：${p.makerName} 与 ${p.partnerName}`,
      detail: `两人准时在${p.placeName}兑现了「${p.activity}」的约定，全镇第 ${reportDay} 天共兑现 ${keptPromises.length} 桩约定。`,
    });
  }
  if (brokenPromises.length > 0) {
    const p = brokenPromises[0];
    highlights.push({
      icon: '💔',
      category: 'promise',
      title: `遗憾爽约：${p.makerName} × ${p.partnerName}`,
      detail: `原定在${p.placeName}的「${p.activity}」未能成行，似乎让双方心情都低落了一些。`,
    });
  }

  // 4. Gifts & economy
  if (dayGifts.length > 0) {
    const g = dayGifts[0];
    highlights.push({
      icon: g.itemEmoji || '🎁',
      category: 'economy',
      title: `暖心互赠：${g.fromName} 送给 ${g.toName}「${g.itemName}」`,
      detail: `这份心意让彼此好感提升 +${g.affinityBonus}；第 ${reportDay} 天全镇共发生 ${dayGifts.length} 次礼物往来。`,
    });
  }

  // 5. Fallback highlight if it was a peaceful day
  if (highlights.length === 0) {
    const richest = [...agents].sort((a, b) => (b.coins ?? 0) - (a.coins ?? 0))[0];
    const bestPair = [...relationships].sort((a, b) => b.affinity - a.affinity)[0];
    if (bestPair) {
      highlights.push({
        icon: '🌿',
        category: 'relation',
        title: `小镇日常：${bestPair.fromName} 与 ${bestPair.toName} 情谊最深`,
        detail: `目前两人好感度达到 ${bestPair.affinity}/100（${bestPair.relationLabel}），整座小镇度过了平静惬意的一天。`,
      });
    }
    if (richest) {
      highlights.push({
        icon: '🎯',
        category: 'goal',
        title: `居民近况：${richest.name} 正在推进个人目标`,
        detail: `目标「${richest.goal?.title || '认真过好今天'}」，当前零钱 ${richest.coins ?? 0} 枚、随身携带 ${richest.inventory?.length ?? 0} 件物品。`,
      });
    }
  }

  const headline =
    highlights[0]?.title ??
    `第 ${reportDay} 天小镇平稳运转，${agents.length} 位居民各忙各的`;
  const seasonTag = season ? `${season.icon}${season.label}季 · ` : '';
  const subhead = `${seasonTag}${weather.icon} ${weather.label} · 共记录 ${dayConvs.length} 段对话、${dayGifts.length} 次送礼、${keptPromises.length} 次赴约`;

  return {
    id: `news_day${reportDay}_${Date.now().toString(36)}`,
    day: reportDay,
    publishedDay,
    publishedTimeStr,
    weatherIcon: weather.icon,
    weatherLabel: weather.label,
    headline,
    subhead,
    highlights: highlights.slice(0, 6),
    stats: {
      conversations: dayConvs.length,
      promisesKept: keptPromises.length,
      promisesBroken: brokenPromises.length,
      giftsExchanged: dayGifts.length,
      activeRumors: activeRumors.length,
    },
  };
}
