import {
  AgentState,
  ConversationRecord,
  DailyNewspaper,
  GiftEventRecord,
  NewspaperHighlight,
  PromiseRecord,
  RelationshipEdge,
  TownMessage,
  WeatherState,
  WeatherType,
} from './types.js';

export const WEATHER_META: Record<WeatherType, { label: string; icon: string; description: string }> = {
  sunny: {
    label: '晴朗微风',
    icon: '☀️',
    description: '阳光洒满银杏广场，适合散步写生和偶遇聊天',
  },
  rainy: {
    label: '绵绵细雨',
    icon: '🌧️',
    description: '居民出门会撑起小伞，户外活动自动改去咖啡馆或图书馆避雨',
  },
  breezy: {
    label: '秋风落叶',
    icon: '🍂',
    description: '银杏叶随风飘落，整座小镇弥漫着烘焙与手冲的暖意',
  },
  snowy: {
    label: '初冬微雪',
    icon: '❄️',
    description: '细雪轻轻飘落，适合躲进咖啡馆和小酒馆喝一杯热的',
  },
};

export function createWeatherState(type: WeatherType, day: number): WeatherState {
  const meta = WEATHER_META[type] ?? WEATHER_META.sunny;
  return {
    type: WEATHER_META[type] ? type : 'sunny',
    label: meta.label,
    icon: meta.icon,
    description: meta.description,
    changedDay: day,
  };
}

export function normalizeWeatherState(raw: unknown, currentDay: number): WeatherState {
  if (raw && typeof raw === 'object') {
    const w = raw as Partial<WeatherState>;
    if (typeof w.type === 'string' && w.type in WEATHER_META) {
      return createWeatherState(w.type as WeatherType, Number(w.changedDay) || currentDay);
    }
  }
  return createWeatherState('sunny', currentDay);
}

export function pickNextWeather(prev: WeatherType, rng: () => number = Math.random): WeatherType {
  // Weighted transition so sunny/breezy feel natural and rainy/snowy appear regularly
  const pool: WeatherType[] = ['sunny', 'sunny', 'breezy', 'breezy', 'rainy', 'rainy', 'snowy'];
  const filtered = pool.filter((w) => w !== prev || rng() < 0.35);
  return filtered[Math.floor(rng() * filtered.length) % filtered.length] ?? 'sunny';
}

export interface GenerateNewspaperParams {
  reportDay: number;
  publishedDay: number;
  publishedTimeStr: string;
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
  const subhead = `今日天气：${weather.icon} ${weather.label} · 共记录 ${dayConvs.length} 段对话、${dayGifts.length} 次送礼、${keptPromises.length} 次赴约`;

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
