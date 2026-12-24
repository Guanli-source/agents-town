import {
  AccessoryType,
  AgentAppearance,
  AgentGender,
  EyeStyle,
  HairStyle,
  OutfitStyle,
  ScheduleItem,
} from './types.js';

export const MAX_RESIDENTS = 10;

export interface SwatchOption {
  value: string;
  label: string;
}

export interface EnumOption<T extends string> {
  value: T;
  label: string;
}

export const SKIN_TONES: SwatchOption[] = [
  { value: '#fde2cf', label: '瓷白' },
  { value: '#f6d0b1', label: '象牙暖肤' },
  { value: '#ebba94', label: '自然浅麦' },
  { value: '#d79e72', label: '阳光小麦' },
  { value: '#b87c52', label: '焦糖古铜' },
  { value: '#8c5838', label: '深棕' },
];

export const HAIR_COLORS: SwatchOption[] = [
  { value: '#1f2937', label: '墨黑' },
  { value: '#4a2e1f', label: '深栗棕' },
  { value: '#854d27', label: '焦糖棕' },
  { value: '#b45309', label: '琥珀橘' },
  { value: '#d97706', label: '蜂蜜金' },
  { value: '#9f1239', label: '酒红' },
  { value: '#4338ca', label: '雾蓝紫' },
  { value: '#0f766e', label: '森青' },
  { value: '#e2e8f0', label: '银白' },
];

export const OUTFIT_COLORS: SwatchOption[] = [
  { value: '#d97706', label: '焦糖琥珀' },
  { value: '#2563eb', label: '钴蓝' },
  { value: '#db2777', label: '玫瑰粉' },
  { value: '#6d28d9', label: '书卷紫' },
  { value: '#ea580c', label: '暖橙' },
  { value: '#059669', label: '翡翠绿' },
  { value: '#0d9488', label: '松石青' },
  { value: '#e11d48', label: '绯红' },
  { value: '#475569', label: '石墨灰' },
  { value: '#ca8a04', label: '芥末黄' },
];

export const HAIR_STYLES: EnumOption<HairStyle>[] = [
  { value: 'short', label: '利落短发' },
  { value: 'bob', label: '齐耳波波' },
  { value: 'long', label: '披肩长发' },
  { value: 'bun', label: '丸子头' },
  { value: 'ponytail', label: '高马尾' },
  { value: 'curly', label: '微卷蓬松' },
  { value: 'spiky', label: '凌乱刺头' },
  { value: 'parted', label: '儒雅偏分' },
];

export const EYE_STYLES: EnumOption<EyeStyle>[] = [
  { value: 'round', label: '圆润明亮' },
  { value: 'gentle', label: '温柔弯眼' },
  { value: 'happy', label: '笑眼盈盈' },
  { value: 'sharp', label: '锐利专注' },
  { value: 'sleepy', label: '慵懒半眯' },
];

export const OUTFIT_STYLES: EnumOption<OutfitStyle>[] = [
  { value: 'casual', label: '简约圆领' },
  { value: 'apron', label: '职人围裙' },
  { value: 'hoodie', label: '连帽卫衣' },
  { value: 'cardigan', label: '针织开衫' },
  { value: 'jacket', label: '风衣外套' },
  { value: 'vest', label: '学院马甲' },
];

export const ACCESSORY_OPTIONS: EnumOption<AccessoryType>[] = [
  { value: 'none', label: '无配饰' },
  { value: 'glasses', label: '方框眼镜' },
  { value: 'round_glasses', label: '圆框眼镜' },
  { value: 'beret', label: '画家贝雷帽' },
  { value: 'chef_hat', label: '烘焙厨师帽' },
  { value: 'beanie', label: '针织毛线帽' },
  { value: 'scarf', label: '温暖围巾' },
  { value: 'hairpin', label: '精致发卡' },
  { value: 'headphones', label: '头戴耳机' },
];

const VALID_HAIR = new Set<string>(HAIR_STYLES.map((x) => x.value));
const VALID_EYES = new Set<string>(EYE_STYLES.map((x) => x.value));
const VALID_OUTFITS = new Set<string>(OUTFIT_STYLES.map((x) => x.value));
const VALID_ACCESSORIES = new Set<string>(ACCESSORY_OPTIONS.map((x) => x.value));

export const FALLBACK_APPEARANCE: AgentAppearance = {
  skinTone: '#f6d0b1',
  hairStyle: 'short',
  hairColor: '#1f2937',
  eyeStyle: 'round',
  outfitStyle: 'casual',
  outfitColor: '#2563eb',
  accessory: 'none',
};

/** Tailored default appearances for the 6 built-in residents. */
export const DEFAULT_RESIDENT_APPEARANCES: Record<string, AgentAppearance> = {
  linxia: {
    skinTone: '#f6d0b1',
    hairStyle: 'bun',
    hairColor: '#4a2e1f',
    eyeStyle: 'happy',
    outfitStyle: 'apron',
    outfitColor: '#d97706',
    accessory: 'hairpin',
  },
  chenmo: {
    skinTone: '#fde2cf',
    hairStyle: 'spiky',
    hairColor: '#1f2937',
    eyeStyle: 'sleepy',
    outfitStyle: 'hoodie',
    outfitColor: '#2563eb',
    accessory: 'headphones',
  },
  suqing: {
    skinTone: '#fde2cf',
    hairStyle: 'long',
    hairColor: '#854d27',
    eyeStyle: 'gentle',
    outfitStyle: 'cardigan',
    outfitColor: '#db2777',
    accessory: 'beret',
  },
  zhoubo: {
    skinTone: '#ebba94',
    hairStyle: 'parted',
    hairColor: '#e2e8f0',
    eyeStyle: 'gentle',
    outfitStyle: 'vest',
    outfitColor: '#6d28d9',
    accessory: 'round_glasses',
  },
  ajie: {
    skinTone: '#d79e72',
    hairStyle: 'short',
    hairColor: '#4a2e1f',
    eyeStyle: 'happy',
    outfitStyle: 'apron',
    outfitColor: '#ea580c',
    accessory: 'chef_hat',
  },
  xunuo: {
    skinTone: '#f6d0b1',
    hairStyle: 'bob',
    hairColor: '#1f2937',
    eyeStyle: 'round',
    outfitStyle: 'jacket',
    outfitColor: '#059669',
    accessory: 'scarf',
  },
  lujiang: {
    skinTone: '#d79e72',
    hairStyle: 'short',
    hairColor: '#4a2e1f',
    eyeStyle: 'sharp',
    outfitStyle: 'apron',
    outfitColor: '#b45309',
    accessory: 'beanie',
  },
};

function isHexColor(v: unknown): v is string {
  return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim());
}

export function normalizeAppearance(
  raw?: Partial<AgentAppearance> | null,
  fallback?: AgentAppearance | null
): AgentAppearance {
  const base = fallback ?? FALLBACK_APPEARANCE;
  if (!raw || typeof raw !== 'object') {
    return { ...base };
  }
  return {
    skinTone: isHexColor(raw.skinTone) ? raw.skinTone.trim() : base.skinTone,
    hairStyle:
      typeof raw.hairStyle === 'string' && VALID_HAIR.has(raw.hairStyle)
        ? (raw.hairStyle as HairStyle)
        : base.hairStyle,
    hairColor: isHexColor(raw.hairColor) ? raw.hairColor.trim() : base.hairColor,
    eyeStyle:
      typeof raw.eyeStyle === 'string' && VALID_EYES.has(raw.eyeStyle)
        ? (raw.eyeStyle as EyeStyle)
        : base.eyeStyle,
    outfitStyle:
      typeof raw.outfitStyle === 'string' && VALID_OUTFITS.has(raw.outfitStyle)
        ? (raw.outfitStyle as OutfitStyle)
        : base.outfitStyle,
    outfitColor: isHexColor(raw.outfitColor) ? raw.outfitColor.trim() : base.outfitColor,
    accessory:
      typeof raw.accessory === 'string' && VALID_ACCESSORIES.has(raw.accessory)
        ? (raw.accessory as AccessoryType)
        : base.accessory,
  };
}

export function randomAppearance(rng: () => number = Math.random): AgentAppearance {
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length) % arr.length];
  return {
    skinTone: pick(SKIN_TONES).value,
    hairStyle: pick(HAIR_STYLES).value,
    hairColor: pick(HAIR_COLORS).value,
    eyeStyle: pick(EYE_STYLES).value,
    outfitStyle: pick(OUTFIT_STYLES).value,
    outfitColor: pick(OUTFIT_COLORS).value,
    accessory: pick(ACCESSORY_OPTIONS).value,
  };
}

export interface SchedulePreset {
  id: string;
  label: string;
  summary: string;
  workPlaceIds: string[];
  emoji: string;
  build: (homeId: string, role: string) => ScheduleItem[];
}

export const SCHEDULE_PRESETS: SchedulePreset[] = [
  {
    id: 'creator',
    label: '🎨 自由创作者',
    summary: '上午咖啡馆找灵感，下午创客工坊创作，傍晚广场散步',
    workPlaceIds: ['studio', 'cafe'],
    emoji: '✨',
    build: (homeId, role) => [
      { startHour: 0, endHour: 8, placeId: homeId, activity: '在家安睡休息', emoji: '💤' },
      { startHour: 8, endHour: 11, placeId: 'cafe', activity: `喝杯咖啡整理${role}灵感`, emoji: '☕' },
      { startHour: 11, endHour: 13, placeId: 'bakery', activity: '去面包铺买点心吃午餐', emoji: '🥐' },
      { startHour: 13, endHour: 17, placeId: 'studio', activity: `在创客工坊专注投入${role}工作`, emoji: '💻' },
      { startHour: 17, endHour: 19, placeId: 'park', activity: '在银杏广场散步吹风采风', emoji: '🌿' },
      { startHour: 19, endHour: 21, placeId: 'bistro', activity: '在小酒馆吃晚餐和邻居聊天', emoji: '🍲' },
      { startHour: 21, endHour: 24, placeId: homeId, activity: '整理今日收获准备休息', emoji: '📔' },
    ],
  },
  {
    id: 'scholar',
    label: '📚 书香慢生活',
    summary: '早起广场晨练，白天泡图书馆与咖啡馆，早睡早起',
    workPlaceIds: ['library'],
    emoji: '📖',
    build: (homeId, role) => [
      { startHour: 0, endHour: 7, placeId: homeId, activity: '在家早睡休息', emoji: '💤' },
      { startHour: 7, endHour: 9, placeId: 'park', activity: '在银杏广场晨练散步', emoji: '🍃' },
      { startHour: 9, endHour: 13, placeId: 'library', activity: `在图书馆查阅资料、推进${role}研究`, emoji: '📚' },
      { startHour: 13, endHour: 15, placeId: 'cafe', activity: '喝午后热茶翻看笔记', emoji: '☕' },
      { startHour: 15, endHour: 18, placeId: 'library', activity: '继续安静阅读与整理文稿', emoji: '🖋️' },
      { startHour: 18, endHour: 20, placeId: 'bakery', activity: '买些新鲜面包带回家', emoji: '🥖' },
      { startHour: 20, endHour: 24, placeId: homeId, activity: '在家泡茶看书并熄灯休息', emoji: '🍵' },
    ],
  },
  {
    id: 'social',
    label: '🥂 社区社交达人',
    summary: '咖啡馆、面包铺、广场、小酒馆全天串门，爱凑热闹',
    workPlaceIds: ['cafe', 'bistro'],
    emoji: '🌟',
    build: (homeId, role) => [
      { startHour: 0, endHour: 8, placeId: homeId, activity: '在家补觉', emoji: '💤' },
      { startHour: 8, endHour: 11, placeId: 'bakery', activity: '去面包铺买早点顺便打听新鲜事', emoji: '🥐' },
      { startHour: 11, endHour: 14, placeId: 'cafe', activity: `在咖啡馆和熟人聊${role}近况`, emoji: '☕' },
      { startHour: 14, endHour: 17, placeId: 'park', activity: '在中心银杏广场晒太阳逗留', emoji: '🌳' },
      { startHour: 17, endHour: 22, placeId: 'bistro', activity: '在晚风小酒馆聚餐畅聊', emoji: '🍲' },
      { startHour: 22, endHour: 24, placeId: homeId, activity: '心满意足回家休息', emoji: '🌙' },
    ],
  },
  {
    id: 'night_owl',
    label: '🦉 夜猫子极客',
    summary: '晚起，下午到傍晚驻扎工坊，晚上小酒馆与深夜宅家',
    workPlaceIds: ['studio'],
    emoji: '🎧',
    build: (homeId, role) => [
      { startHour: 0, endHour: 9, placeId: homeId, activity: '在房间深度补觉', emoji: '💤' },
      { startHour: 9, endHour: 11, placeId: 'cafe', activity: '买冰美式强行开机', emoji: '☕' },
      { startHour: 11, endHour: 15, placeId: 'studio', activity: `在创客工坊埋头折腾${role}项目`, emoji: '⌨️' },
      { startHour: 15, endHour: 16, placeId: 'park', activity: '出来透透气放空大脑', emoji: '☀️' },
      { startHour: 16, endHour: 20, placeId: 'studio', activity: '继续冲刺手头任务', emoji: '🛠️' },
      { startHour: 20, endHour: 22, placeId: 'bistro', activity: '去小酒馆吃顿热乎晚饭', emoji: '🍲' },
      { startHour: 22, endHour: 24, placeId: homeId, activity: '深夜在家继续研究新点子', emoji: '🖥️' },
    ],
  },
];

export function buildScheduleFromPreset(
  presetId: string,
  homeId: string,
  role: string
): { schedule: ScheduleItem[]; workPlaceIds: string[]; defaultEmoji: string } {
  const preset = SCHEDULE_PRESETS.find((p) => p.id === presetId) ?? SCHEDULE_PRESETS[0];
  return {
    schedule: preset.build(homeId, role || '日常'),
    workPlaceIds: [...preset.workPlaceIds],
    defaultEmoji: preset.emoji,
  };
}

export interface PersonaInspiration {
  name: string;
  gender: AgentGender;
  role: string;
  emoji: string;
  bio: string;
  traits: string[];
  speechStyle: string;
  flaw: string;
  goalTitle: string;
  goalDetail: string;
  schedulePresetId: string;
}

export const PERSONA_INSPIRATIONS: PersonaInspiration[] = [
  {
    name: '顾清禾',
    gender: 'female',
    role: '植物标本师',
    emoji: '🌿',
    bio: '刚搬来小镇的自然观察者，随身带着压花本，喜欢在银杏广场收集落叶。',
    traits: ['细腻温柔', '自然系', '慢热'],
    speechStyle: '轻声细语，常拿花草季节和阳光作比喻',
    flaw: '容易沉浸在自己的世界里忘掉时间，被催促时会手足无措',
    goalTitle: '制作一本《小镇四季植物图鉴》',
    goalDetail: '收集镇上各处的花叶做成标本，想请苏晴帮忙画封面、请周伯写序言。',
    schedulePresetId: 'scholar',
  },
  {
    name: '陆远',
    gender: 'male',
    role: '独立音乐制作人',
    emoji: '🎸',
    bio: '背着便携合成器游历各地的编曲人，打算用小镇的环境音做一张 Lo-fi 专辑。',
    traits: ['随性浪漫', '听觉敏锐', '夜猫子'],
    speechStyle: '松弛带点节奏感，聊着聊着就爱哼两句旋律',
    flaw: '作息颠倒常迟到，对噪音和走音特别挑剔',
    goalTitle: '录一张《银杏与咖啡》小镇环境音专辑',
    goalDetail: '采集清晨面包铺、咖啡机、广场喷泉和晚风酒馆的声音，晚上在工坊混音。',
    schedulePresetId: 'night_owl',
  },
  {
    name: '沈小满',
    gender: 'non-binary',
    role: '复古胶片摄影师',
    emoji: '📷',
    bio: '脖子上永远挂着胶片机的街拍达人，热衷抓拍小镇居民最真实的瞬间。',
    traits: ['自来熟', '古灵精怪', '行动派'],
    speechStyle: '明快活泼，爱用镜头感、光圈和胶片颗粒形容生活',
    flaw: '好奇心过剩，有时拍完才想起来问对方介不介意',
    goalTitle: '在咖啡馆办一场小镇人物胶片展',
    goalDetail: '给每位邻居拍一张自然光肖像，冲印出来挂在晨光咖啡馆的墙上。',
    schedulePresetId: 'social',
  },
  {
    name: '唐知夏',
    gender: 'female',
    role: '手工陶艺师',
    emoji: '🏺',
    bio: '擅长拉坯与釉色实验的手艺人，刚把小窑炉安顿好，正在为咖啡馆设计联名杯。',
    traits: ['专注踏实', '直爽', '完美主义'],
    speechStyle: '干脆坦诚，带着泥土与窑火般的暖意',
    flaw: '对作品过于较真，烧坏一窑釉色会闷闷不乐一整天',
    goalTitle: '烧出一套专属小镇的手冲咖啡杯',
    goalDetail: '和林夏敲定杯型手感，再请阿杰试试配甜点的小碟子。',
    schedulePresetId: 'creator',
  },
];
