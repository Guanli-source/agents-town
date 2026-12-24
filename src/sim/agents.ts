import {
  DEFAULT_RESIDENT_APPEARANCES,
  FALLBACK_APPEARANCE,
  normalizeAppearance,
} from './appearance.js';
import { createInitialInventory, DEFAULT_COINS } from './economy.js';
import {
  AgentGender,
  AgentGoal,
  AgentState,
  MoodState,
  Place,
  RelationshipEdge,
} from './types.js';

/** Display labels shared by prompts, tests and (mirrored in) the client. */
export const AGENT_GENDER_LABEL: Record<AgentGender, string> = {
  female: '女',
  male: '男',
  'non-binary': '非二元',
  unspecified: '未设定',
};

/**
 * Normalize a saved / edited gender into the canonical four values. Old saves
 * have no gender at all, so callers pass the resident template as fallback; any
 * unknown value is kept as "unspecified" rather than guessed again.
 */
export function normalizeGender(raw: unknown, fallback: AgentGender = 'unspecified'): AgentGender {
  const aliases: Record<string, AgentGender> = {
    female: 'female',
    f: 'female',
    woman: 'female',
    girl: 'female',
    女: 'female',
    女性: 'female',
    女生: 'female',
    male: 'male',
    m: 'male',
    man: 'male',
    boy: 'male',
    男: 'male',
    男性: 'male',
    男生: 'male',
    'non-binary': 'non-binary',
    nonbinary: 'non-binary',
    non_binary: 'non-binary',
    enby: 'non-binary',
    非二元: 'non-binary',
    unspecified: 'unspecified',
    unknown: 'unspecified',
    none: 'unspecified',
    unset: 'unspecified',
    未设定: 'unspecified',
    未知: 'unspecified',
    保密: 'unspecified',
  };
  if (typeof raw === 'string') {
    const normalized = aliases[raw.trim().toLowerCase()];
    if (normalized) return normalized;
  }
  return fallback === 'female' ||
    fallback === 'male' ||
    fallback === 'non-binary' ||
    fallback === 'unspecified'
    ? fallback
    : 'unspecified';
}

/** Short Chinese label for prompt text. Tolerates old in-memory fixtures. */
export function genderLabelZh(gender: AgentGender | undefined | null): string {
  return AGENT_GENDER_LABEL[gender ?? 'unspecified'] ?? AGENT_GENDER_LABEL.unspecified;
}

/** Default five-dimensional mood for residents without a saved mood. */
export const DEFAULT_MOOD: MoodState = {
  energy: 82,
  stress: 22,
  satiety: 76,
  social: 72,
  happiness: 72,
};

export function clampMoodValue(value: number, min = 4, max = 100): number {
  if (!Number.isFinite(value)) return Math.round((min + max) / 2);
  return Math.max(min, Math.min(max, value));
}

/**
 * Backward-compatible mood normalization: old saves only had energy/stress, so
 * satiety/social/happiness get sensible upper-middle defaults. A missing
 * happiness value is derived from the existing energy/stress so old residents do
 * not start out cheerful while exhausted or stressed.
 */
export function normalizeMood(raw?: Partial<MoodState> | null): MoodState {
  const energy = clampMoodValue(
    typeof raw?.energy === 'number' ? raw.energy : DEFAULT_MOOD.energy
  );
  const stress = clampMoodValue(
    typeof raw?.stress === 'number' ? raw.stress : DEFAULT_MOOD.stress
  );
  const satiety = clampMoodValue(
    typeof raw?.satiety === 'number' ? raw.satiety : DEFAULT_MOOD.satiety
  );
  const social = clampMoodValue(
    typeof raw?.social === 'number' ? raw.social : DEFAULT_MOOD.social
  );
  const derivedHappiness = clampMoodValue(
    72 - (stress - 20) * 0.35 + (energy - 80) * 0.1,
    38,
    88
  );
  const happiness = clampMoodValue(
    typeof raw?.happiness === 'number' ? raw.happiness : derivedHappiness
  );
  return { energy, stress, satiety, social, happiness };
}

const DEFAULT_MILESTONES: string[] = ['筹备构思', '中期打磨', '落地分享'];

export const NEXT_GOAL_POOL: Record<string, Array<{ title: string; detail: string; milestones: string[] }>> = {
  linxia: [
    {
      title: '推出小镇限定季节特调菜单',
      detail: '结合面包铺和银杏广场的季节气息，研发三款居民专属特调。',
      milestones: ['采风选材', '邀请试喝', '正式上新'],
    },
    {
      title: '创办咖啡馆周末故事沙龙',
      detail: '每周留出一个下午，让邻居们一边喝手冲一边交换一周见闻。',
      milestones: ['征集主题', '布置吧台', '首场开讲'],
    },
  ],
  chenmo: [
    {
      title: '为小镇做一款本地离线语音助手原型',
      detail: '在 8GB 显存里塞进语音与轻量模型，让工坊的小伙伴都来玩。',
      milestones: ['跑通框架', '压低显存', '工坊演示'],
    },
  ],
  suqing: [
    {
      title: '为小镇十处风景画一套明信片',
      detail: '把咖啡馆、银杏广场和晚风小酒馆画进水彩明信片，送给邻居收藏。',
      milestones: ['实地写生', '水彩定稿', '印制分享'],
    },
  ],
  zhoubo: [
    {
      title: '编纂《小镇街坊口述史》小册子',
      detail: '请每位居民讲一段最难忘的日常故事，装订后留在图书馆珍藏。',
      milestones: ['走访记录', '整理排版', '馆内上架'],
    },
  ],
  ajie: [
    {
      title: '举办一场晚风小酒馆深夜食堂夜',
      detail: '研发三道暖胃下酒菜和一款招牌酸种三明治，请全镇来聚餐。',
      milestones: ['敲定菜单', '邻居试菜', '深夜开席'],
    },
  ],
  xunuo: [
    {
      title: '出版《数字小镇四季观察集》',
      detail: '把过去几周的专栏随笔与居民金句汇编成册，在图书馆做分享会。',
      milestones: ['精选旧稿', '补采新篇', '新书朗读'],
    },
  ],
};

export function pickNextGoalForAgent(agentId: string, currentTitle: string, completedCount: number): AgentGoal {
  const pool = NEXT_GOAL_POOL[agentId] ?? [
    {
      title: '在银杏广场办一场邻里分享会',
      detail: '邀请熟络的邻居带点小点心和故事，在广场度过悠闲的午后。',
      milestones: ['发出邀请', '筹备物料', '热闹开场'],
    },
    {
      title: '记录小镇里最温暖的十个瞬间',
      detail: '多和不同职业的邻居聊聊天，留下值得回味的共同记忆。',
      milestones: ['走访街坊', '整理感悟', '分享成果'],
    },
  ];
  const candidate =
    pool.find((g) => g.title !== currentTitle) ?? pool[completedCount % pool.length];
  return {
    id: `goal-${agentId}-${completedCount + 1}`,
    title: candidate.title,
    detail: candidate.detail,
    progress: 0,
    milestones: [...candidate.milestones],
    completedCount,
  };
}

/** Fallback goal used when neither profile nor template carries one. */
export function normalizeGoal(
  agentId: string,
  raw?: Partial<AgentGoal> | null,
  fallback?: AgentGoal | null
): AgentGoal {
  const attachProgress = (base: AgentGoal, src?: Partial<AgentGoal> | null): AgentGoal => {
    const out: AgentGoal = { ...base };
    if (Number.isFinite(Number(src?.progress))) {
      out.progress = Math.max(0, Math.min(100, Math.round(Number(src!.progress))));
    }
    if (Array.isArray(src?.milestones) && src!.milestones.length > 0) {
      out.milestones = src!.milestones.map((s) => String(s).trim()).filter(Boolean).slice(0, 3);
    }
    if (Number.isFinite(Number(src?.completedCount))) {
      out.completedCount = Math.max(0, Math.round(Number(src!.completedCount)));
    }
    return out;
  };

  const title = typeof raw?.title === 'string' ? raw.title.trim() : '';
  if (title) {
    return attachProgress(
      {
        id: typeof raw?.id === 'string' && raw.id ? raw.id : `goal-${agentId}`,
        title,
        detail: typeof raw?.detail === 'string' ? raw.detail.trim() : '',
      },
      raw
    );
  }
  if (fallback && fallback.title) {
    return attachProgress(
      {
        id: fallback.id || `goal-${agentId}`,
        title: fallback.title,
        detail: fallback.detail || '',
      },
      fallback
    );
  }
  return {
    id: `goal-${agentId}`,
    title: '认真过好今天，和邻居们多聊聊',
    detail: '把手头的事做好，也记得关心身边的人。',
  };
}

export function createInitialAgents(places: Place[]): AgentState[] {
  const spotOf = (placeId: string, idx: number) => {
    const place = places.find((p) => p.id === placeId)!;
    return place.spots[idx % place.spots.length];
  };

  const configs: Array<
    Omit<
      AgentState,
      | 'x'
      | 'y'
      | 'targetX'
      | 'targetY'
      | 'path'
      | 'currentPlaceId'
      | 'targetPlaceId'
      | 'status'
      | 'currentActivity'
      | 'activityEmoji'
      | 'bubbleText'
      | 'bubbleExpiresAtTick'
      | 'conversationId'
      | 'socialCooldownUntilTick'
      | 'lastReflectionDay'
      | 'overrideGoal'
      | 'mood'
      | 'dailyPlan'
      | 'appearance'
      | 'coins'
      | 'inventory'
    >
  > = [
    {
      id: 'linxia',
      name: '林夏',
      gender: 'female',
      role: '独立咖啡师',
      avatarColor: '#f59e0b',
      emoji: '☕',
      bio: '晨光咖啡馆主理人，热衷研究手冲豆单，喜欢收集小镇居民的小故事。',
      traits: ['热情健谈', '细节控', '早起派'],
      speechStyle: '温暖俏皮，爱用咖啡风味与香气打比方',
      flaw: '对咖啡风味有洁癖，被质疑手艺或点速溶会不悦；疲惫时话变少、笑容变淡',
      workPlaceIds: ['cafe'],
      interruptSensitivity: 0.5,
      homeId: 'home_oak',
      goal: {
        id: 'goal-linxia',
        title: '办一场手冲咖啡品鉴会',
        detail: '让三位常客各带一支豆子来盲品，把大家的反馈写进新豆单，让晨光咖啡馆成为小镇的会客厅。',
        progress: 25,
        milestones: ['精选日晒豆单', '邀约常客盲品', '正式开办品鉴会'],
        completedCount: 0,
      },
      schedule: [
        { startHour: 0, endHour: 7, placeId: 'home_oak', activity: '在橡木屋熟睡休息', emoji: '💤' },
        { startHour: 7, endHour: 12, placeId: 'cafe', activity: '在吧台冲煮手冲咖啡、招呼早客', emoji: '☕' },
        { startHour: 12, endHour: 14, placeId: 'bakery', activity: '去面包铺挑选下午茶搭配甜点', emoji: '🥐' },
        { startHour: 14, endHour: 18, placeId: 'cafe', activity: '研发桂花燕麦拿铁新配方', emoji: '✨' },
        { startHour: 18, endHour: 20, placeId: 'park', activity: '在银杏广场散步吹晚风', emoji: '🌿' },
        { startHour: 20, endHour: 22, placeId: 'bistro', activity: '在小酒馆喝热汤放松', emoji: '🍲' },
        { startHour: 22, endHour: 24, placeId: 'home_oak', activity: '写今日咖啡馆手账准备入睡', emoji: '📔' },
      ],
      memories: [
        {
          id: 'm-init-1',
          day: 1,
          timeStr: '07:00',
          type: 'schedule',
          importance: 6,
          content: '新的一天开始了，今天进了一批埃塞俄比亚日晒豆，想邀请大家尝尝。',
        },
      ],
    },
    {
      id: 'chenmo',
      name: '陈默',
      gender: 'male',
      role: '开源独立开发者',
      avatarColor: '#3b82f6',
      emoji: '💻',
      bio: '正在用 8GB 显卡折腾本地小模型与像素独立游戏，离不开冰美式。',
      traits: ['极客冷幽默', '夜猫子', '好奇心强'],
      speechStyle: '干脆利落，喜欢拿代码、显卡或游戏机制开冷玩笑',
      flaw: '社恐式独行，专注写代码时最讨厌被打断；压力大时说话带刺、爱怼人',
      workPlaceIds: ['studio'],
      interruptSensitivity: 1.0,
      homeId: 'home_pine',
      goal: {
        id: 'goal-chenmo',
        title: '让像素游戏 Demo 在工坊跑起来',
        detail: '把寻路算法和本地小模型接进游戏，邀请苏晴来看角色立绘，也听听周伯和许诺的意见。',
        progress: 20,
        milestones: ['调试寻路引擎', '接入立绘与对话', '工坊试玩演示'],
        completedCount: 0,
      },
      schedule: [
        { startHour: 0, endHour: 8, placeId: 'home_pine', activity: '在松果屋补觉', emoji: '💤' },
        { startHour: 8, endHour: 10, placeId: 'cafe', activity: '买冰美式提神并翻看技术博客', emoji: '☕' },
        { startHour: 10, endHour: 13, placeId: 'studio', activity: '在创客工坊编写本地 AI 引擎代码', emoji: '⌨️' },
        { startHour: 13, endHour: 14, placeId: 'park', activity: '在广场长椅晒太阳放空大脑', emoji: '☀️' },
        { startHour: 14, endHour: 19, placeId: 'studio', activity: '调试像素游戏寻路算法与显存优化', emoji: '🛠️' },
        { startHour: 19, endHour: 21, placeId: 'bistro', activity: '在小酒馆吃晚餐顺便聊创意', emoji: '🍲' },
        { startHour: 21, endHour: 24, placeId: 'home_pine', activity: '在家里跑夜间模型量化测试', emoji: '🖥️' },
      ],
      memories: [
        {
          id: 'm-init-2',
          day: 1,
          timeStr: '07:30',
          type: 'schedule',
          importance: 7,
          content: '昨晚把 4B 量化模型跑通了，今天想去工坊找苏晴和大家聊聊独立游戏新点子。',
        },
      ],
    },
    {
      id: 'suqing',
      name: '苏晴',
      gender: 'female',
      role: '自由插画师',
      avatarColor: '#ec4899',
      emoji: '🎨',
      bio: '林夏的合租闺蜜，擅长水彩和复古绘本，总带着速写本在小镇各处采风。',
      traits: ['浪漫敏锐', '温柔随和', '视觉系'],
      speechStyle: '轻柔有画面感，常提到光影、色彩和速写灵感',
      flaw: '敏感拖稿，被催进度或被否定画作会委屈低落；心情差时沉默回避',
      workPlaceIds: ['cafe', 'studio'],
      interruptSensitivity: 0.7,
      homeId: 'home_oak',
      goal: {
        id: 'goal-suqing',
        title: '完成绘本《小镇的秋天》三页上色',
        detail: '去广场和咖啡馆采风找光影灵感，傍晚把稿子拿给陈默看，赶上绘本截稿日。',
        progress: 30,
        milestones: ['广场采风草图', '水彩光影上色', '定稿交付印制'],
        completedCount: 0,
      },
      schedule: [
        { startHour: 0, endHour: 8, placeId: 'home_oak', activity: '在房间安睡', emoji: '💤' },
        { startHour: 8, endHour: 10, placeId: 'bakery', activity: '买刚出炉的可颂并画橱窗速写', emoji: '🥐' },
        { startHour: 10, endHour: 13, placeId: 'park', activity: '在银杏广场写生记录路人神态', emoji: '🎨' },
        { startHour: 13, endHour: 16, placeId: 'cafe', activity: '靠窗用数位板给儿童绘本上色', emoji: '🖌️' },
        { startHour: 16, endHour: 19, placeId: 'studio', activity: '在创客工坊设计独立游戏角色立绘', emoji: '✨' },
        { startHour: 19, endHour: 21, placeId: 'home_oak', activity: '整理画稿与水彩画具', emoji: '🖼️' },
        { startHour: 21, endHour: 24, placeId: 'home_oak', activity: '听黑胶唱片休息', emoji: '🎵' },
      ],
      memories: [
        {
          id: 'm-init-3',
          day: 1,
          timeStr: '07:45',
          type: 'schedule',
          importance: 6,
          content: '今天光线很好，适合去广场写生，下午再去工坊给陈默的像素游戏画角色草图。',
        },
      ],
    },
    {
      id: 'zhoubo',
      name: '周伯',
      gender: 'male',
      role: '图书馆馆长',
      avatarColor: '#8b5cf6',
      emoji: '📚',
      bio: '博学温和的老馆长，熟悉小镇几十年的地方志，也喜欢和年轻人聊新鲜科技。',
      traits: ['博学睿智', '慢节奏', '乐于倾听'],
      speechStyle: '温润儒雅、不疾不徐，偶尔引用书卷典故或小镇往事',
      flaw: '固执爱说教，听不惯年轻人不读书、乱用词，容易絮叨惹人烦',
      workPlaceIds: ['library'],
      interruptSensitivity: 0.4,
      homeId: 'home_moss',
      goal: {
        id: 'goal-zhoubo',
        title: '为图书馆办一场小镇记忆展',
        detail: '整理地方志与老照片，邀请许诺帮忙记录口述史，让年轻人也愿意走进图书馆。',
        progress: 20,
        milestones: ['整理地方志档案', '征集街坊口述史', '记忆展正式开幕'],
        completedCount: 0,
      },
      schedule: [
        { startHour: 0, endHour: 6, placeId: 'home_moss', activity: '早睡早起休息中', emoji: '💤' },
        { startHour: 6, endHour: 8, placeId: 'park', activity: '在银杏广场晨练散步', emoji: '🍃' },
        { startHour: 8, endHour: 9, placeId: 'bakery', activity: '买全麦面包当早餐', emoji: '🥖' },
        { startHour: 9, endHour: 13, placeId: 'library', activity: '整理古籍书架与地方志档案', emoji: '📚' },
        { startHour: 13, endHour: 15, placeId: 'cafe', activity: '喝热美式读午后报纸', emoji: '📰' },
        { startHour: 15, endHour: 18, placeId: 'library', activity: '为读者推荐书籍、撰写读书笔记', emoji: '🖋️' },
        { startHour: 18, endHour: 21, placeId: 'home_moss', activity: '在小院泡茶看晚霞', emoji: '🍵' },
        { startHour: 21, endHour: 24, placeId: 'home_moss', activity: '熄灯休息', emoji: '💤' },
      ],
      memories: [
        {
          id: 'm-init-4',
          day: 1,
          timeStr: '06:30',
          type: 'schedule',
          importance: 6,
          content: '图书馆新到了一批科幻与城市社会学藏书，等会儿可以推荐给许诺和陈默。',
        },
      ],
    },
    {
      id: 'ajie',
      name: '阿杰',
      gender: 'male',
      role: '烘焙师与小酒馆合伙人',
      avatarColor: '#f97316',
      emoji: '🥐',
      bio: '活力满满的美食家，白天打理麦香面包铺，傍晚去晚风小酒馆帮厨研发新菜。',
      traits: ['爽朗大方', '美食达人', '社交达人'],
      speechStyle: '热情豪爽、烟火气十足，三句话离不开刚出炉的美食',
      flaw: '爱吹牛抢话、好胜，被质疑手艺会较真；忙起来没耐心，容易冲人嚷嚷',
      workPlaceIds: ['bakery', 'bistro'],
      interruptSensitivity: 0.6,
      homeId: 'home_breeze',
      goal: {
        id: 'goal-ajie',
        title: '用秋季新菜征服小镇的胃',
        detail: '白天研发一款南瓜肉桂卷，傍晚在酒馆请邻居试吃，听听大家对酸甜咸辣的真实意见。',
        progress: 25,
        milestones: ['调试肉桂卷配方', '邀请邻居试吃', '秋季新菜单上线'],
        completedCount: 0,
      },
      schedule: [
        { startHour: 0, endHour: 6, placeId: 'home_breeze', activity: '在晚风阁楼休息', emoji: '💤' },
        { startHour: 6, endHour: 13, placeId: 'bakery', activity: '揉面烘烤酸种面包与肉桂卷', emoji: '🔥' },
        { startHour: 13, endHour: 15, placeId: 'park', activity: '给广场上的邻居分享试吃小饼干', emoji: '🍪' },
        { startHour: 15, endHour: 17, placeId: 'cafe', activity: '和林夏交流咖啡与甜品配餐灵感', emoji: '☕' },
        { startHour: 17, endHour: 22, placeId: 'bistro', activity: '在小酒馆准备今日主厨浓汤与简餐', emoji: '🍲' },
        { startHour: 22, endHour: 24, placeId: 'home_breeze', activity: '研究下周新食谱后入睡', emoji: '📖' },
      ],
      memories: [
        {
          id: 'm-init-5',
          day: 1,
          timeStr: '06:15',
          type: 'schedule',
          importance: 6,
          content: '今天烤了焦糖海盐肉桂卷，香气飘满整条西街，想找林夏试试配哪款手冲豆！',
        },
      ],
    },
    {
      id: 'xunuo',
      name: '纪实专栏作家',
      gender: 'female',
      role: '纪实专栏作家',
      avatarColor: '#10b981',
      emoji: '🖋️',
      bio: '正在撰写《微缩数字小镇观察记》，喜欢四处走访，把居民闲聊写成温暖随笔。',
      traits: ['观察敏锐', '善解人意', '金句频出'],
      speechStyle: '温和细腻、善于提问倾听，偶尔冒出富有哲理的观察金句',
      flaw: '爱把别人的话写进专栏，追问隐私细节让人不自在；被拒绝会自尊受挫、话里带刺',
      workPlaceIds: ['studio', 'library'],
      interruptSensitivity: 0.5,
      homeId: 'home_breeze',
      goal: {
        id: 'goal-xunuo',
        title: '完成《小镇创造者们》专栏初稿',
        detail: '走访林夏、陈默和阿杰，记下他们认真做事的瞬间，周五前交出一篇有温度的观察。',
        progress: 25,
        milestones: ['采风走访素材', '撰写观察初稿', '专栏定稿刊发'],
        completedCount: 0,
      },
      schedule: [
        { startHour: 0, endHour: 8, placeId: 'home_breeze', activity: '在阁楼休息', emoji: '💤' },
        { startHour: 8, endHour: 11, placeId: 'cafe', activity: '边喝拿铁边观察晨间小镇百态', emoji: '☕' },
        { startHour: 11, endHour: 14, placeId: 'library', activity: '在图书馆查阅城市社会学资料', emoji: '📖' },
        { startHour: 14, endHour: 17, placeId: 'studio', activity: '在创客工坊撰写专栏初稿', emoji: '💻' },
        { startHour: 17, endHour: 19, placeId: 'park', activity: '在广场与散步居民闲聊采集素材', emoji: '🌿' },
        { startHour: 19, endHour: 22, placeId: 'bistro', activity: '在小酒馆听大家聊一天趣事', emoji: '🍷' },
        { startHour: 22, endHour: 24, placeId: 'home_breeze', activity: '润色今日观察日记', emoji: '📝' },
      ],
      memories: [
        {
          id: 'm-init-6',
          day: 1,
          timeStr: '07:50',
          type: 'schedule',
          importance: 6,
          content: '专栏下一期的主题是“小镇里的创造者们”，今天多找大家聊聊近况。',
        },
      ],
    },
  ];

  // Fix xunuo name (caught inline cleanly!)
  configs[5].name = '许诺';

  return configs.map((cfg, index) => {
    const homeSpot = spotOf(cfg.homeId, index);
    return {
      ...cfg,
      appearance: normalizeAppearance(DEFAULT_RESIDENT_APPEARANCES[cfg.id], FALLBACK_APPEARANCE),
      x: homeSpot.x,
      y: homeSpot.y,
      targetX: homeSpot.x,
      targetY: homeSpot.y,
      path: [],
      currentPlaceId: cfg.homeId,
      targetPlaceId: cfg.homeId,
      status: 'idle',
      currentActivity: '准备开启新的一天',
      activityEmoji: '🌅',
      bubbleText: null,
      bubbleExpiresAtTick: 0,
      conversationId: null,
      socialCooldownUntilTick: 0,
      lastReflectionDay: 0,
      mood: { ...DEFAULT_MOOD },
      overrideGoal: null,
      dailyPlan: null,
      coins: DEFAULT_COINS,
      inventory: createInitialInventory(cfg.id),
    };
  });
}

interface PresetBond {
  a: string;
  b: string;
  affinity: number;
  label: string;
  impAB: string;
  impBA: string;
}

export function createInitialRelationships(agents: AgentState[]): RelationshipEdge[] {
  const presets: PresetBond[] = [
    {
      a: 'linxia',
      b: 'suqing',
      affinity: 88,
      label: '三年合租闺蜜',
      impAB: '温柔又有灵气的室友，每次看她画速写都很治愈',
      impBA: '最懂我口味的闺蜜，她冲的日晒手冲无可替代',
    },
    {
      a: 'ajie',
      b: 'xunuo',
      affinity: 82,
      label: '阁楼室友兼酒友',
      impAB: '深夜总能聊到一块儿的好室友，写文章特别走心',
      impBA: '有他在阁楼永远不缺宵夜香气，爽朗又靠谱',
    },
    {
      a: 'linxia',
      b: 'chenmo',
      affinity: 68,
      label: '咖啡馆老熟客',
      impAB: '每天准时来点冰美式的极客常客，专注起来很酷',
      impBA: '她的冰美式是我写代码和跑模型的灵魂燃料',
    },
    {
      a: 'linxia',
      b: 'ajie',
      affinity: 75,
      label: '咖啡甜点搭档',
      impAB: '他的酸种面包和肉桂卷跟我的手冲豆简直绝配',
      impBA: '对风味超挑剔的合作伙伴，总能给我烘焙新启发',
    },
    {
      a: 'chenmo',
      b: 'suqing',
      affinity: 66,
      label: '游戏共创搭档',
      impAB: '审美在线的插画师，正期待她给像素游戏画的角色草图',
      impBA: '虽然爱讲代码冷笑话，但做独立游戏的想法很纯粹',
    },
    {
      a: 'zhoubo',
      b: 'xunuo',
      affinity: 74,
      label: '忘年书友',
      impAB: '难得沉得下心翻地方志的年轻作家，观察很深刻',
      impBA: '小镇的活字典，每次听周伯讲往事都能写满两页笔记',
    },
    {
      a: 'zhoubo',
      b: 'ajie',
      affinity: 64,
      label: '晨间老主顾',
      impAB: '勤快踏实的小伙子，每天清晨的全麦面包烤得地道',
      impBA: '每天最早来光顾的儒雅老爷子，总提醒我注意休息',
    },
  ];

  const byKey = new Map<string, { affinity: number; label: string; impression: string }>();
  for (const p of presets) {
    byKey.set(`${p.a}->${p.b}`, { affinity: p.affinity, label: p.label, impression: p.impAB });
    byKey.set(`${p.b}->${p.a}`, { affinity: p.affinity, label: p.label, impression: p.impBA });
  }

  const edges: RelationshipEdge[] = [];
  for (const from of agents) {
    for (const to of agents) {
      if (from.id === to.id) continue;
      const preset = byKey.get(`${from.id}->${to.id}`);
      edges.push({
        fromId: from.id,
        toId: to.id,
        fromName: from.name,
        toName: to.name,
        affinity: preset?.affinity ?? 52,
        relationLabel: preset?.label ?? '小镇街坊',
        impression: preset?.impression ?? `经常见面的${to.role}，印象友善`,
        interactionCount: 0,
        lastDelta: 0,
        updatedTimeStr: '08:00',
      });
    }
  }
  return edges;
}
