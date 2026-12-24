import { DEFAULT_MOOD } from './agents.js';
import { DEFAULT_RESIDENT_APPEARANCES, FALLBACK_APPEARANCE, normalizeAppearance } from './appearance.js';
import { createInitialInventory, DEFAULT_COINS } from './economy.js';
import {
  AgentState,
  BulletinPost,
  ConstructionProject,
  ConstructionVote,
  ConstructionVoteVia,
  DynamicRoomBlueprint,
  FloorStyle,
  FurnitureModule,
  Place,
  RelationshipEdge,
  TownMessage,
} from './types.js';

export const CRAFTSMAN_ID = 'lujiang';

export const VALID_FLOOR_STYLES: FloorStyle[] = ['wood', 'stone', 'tile', 'tatami', 'garden'];
export const VALID_FURNITURE_MODULES: FurnitureModule[] = [
  'bookshelf',
  'counter_bar',
  'round_tables',
  'workbench',
  'easel',
  'plant_garden',
  'tea_mat',
  'sofa_lounge',
  'display_case',
  'stage_mic',
  'bed',
  'lanterns',
  'fountain',
  'vinyl_deck',
];

export const FURNITURE_LABEL_ZH: Record<FurnitureModule, string> = {
  bookshelf: '实木书架',
  counter_bar: '吧台柜台',
  round_tables: '休闲圆桌',
  workbench: '手作工位',
  easel: '画架展区',
  plant_garden: '绿植花圃',
  tea_mat: '品茶席',
  sofa_lounge: '软沙发区',
  display_case: '玻璃展柜',
  stage_mic: '迷你舞台',
  bed: '休憩床榻',
  lanterns: '暖光灯笼',
  fountain: '水景小池',
  vinyl_deck: '黑胶唱机',
};

const VALID_CATEGORIES = new Set<Place['category']>(['home', 'cafe', 'work', 'park', 'library', 'shop']);
const VALID_FLOORS = new Set<string>(VALID_FLOOR_STYLES);
const VALID_FURNITURE = new Set<string>(VALID_FURNITURE_MODULES);

const SAFE_THEME_COLORS = [
  '#0d9488',
  '#d97706',
  '#db2777',
  '#7c3aed',
  '#0284c7',
  '#16a34a',
  '#e11d48',
  '#ca8a04',
];

export function createCraftsmanAgent(places: Place[], currentDay = 1, currentTimeStr = '08:00'): AgentState {
  const home = places.find((p) => p.id === 'home_pine') ?? places.find((p) => p.category === 'home') ?? places[0];
  const spot = home.spots[home.spots.length - 1] ?? { x: home.bounds.x + 1, y: home.bounds.y + 1 };

  return {
    id: CRAFTSMAN_ID,
    name: '陆匠',
    role: '小镇建筑木工',
    gender: 'male',
    isCraftsman: true,
    avatarColor: '#b45309',
    emoji: '🔨',
    appearance: normalizeAppearance(DEFAULT_RESIDENT_APPEARANCES.lujiang, FALLBACK_APPEARANCE),
    bio: '手艺扎实的青年木工建筑师，爱逛小镇听大家聊心愿，只要大伙儿点点头，他就敢把脑洞里的空间亲手盖出来。',
    traits: ['实干派', '倾听者', '空间美学控'],
    speechStyle: '朴实利落，总爱比划尺寸、光线和木料纹理',
    flaw: '看到好点子就手痒想立刻动工，偶尔忽略预算和工期',
    workPlaceIds: ['studio', 'park'],
    interruptSensitivity: 0.35,
    mood: { ...DEFAULT_MOOD },
    homeId: home.id,
    x: spot.x,
    y: spot.y,
    targetX: spot.x,
    targetY: spot.y,
    path: [],
    currentPlaceId: home.id,
    targetPlaceId: home.id,
    status: 'idle',
    currentActivity: '背着工具箱四处勘测，听邻居聊小镇新点子',
    activityEmoji: '🔨',
    bubbleText: '大家好，我是木工陆匠！镇上缺什么好去处尽管跟我聊！',
    bubbleExpiresAtTick: 10,
    conversationId: null,
    socialCooldownUntilTick: 0,
    lastReflectionDay: 0,
    overrideGoal: null,
    goal: {
      id: 'goal-lujiang',
      title: '倾听大家心愿，亲手盖出小镇新地标',
      detail: '多和邻居聊聊生活里缺什么空间，把大家的奇思妙想画成蓝图、一起投票、亲手建起来。',
      progress: 15,
      milestones: ['采风画蓝图', '动工搭木架', '竣工剪彩开业'],
      completedCount: 0,
    },
    dailyPlan: null,
    coins: DEFAULT_COINS + 30,
    inventory: createInitialInventory('chenmo'),
    schedule: [
      { startHour: 0, endHour: 7, placeId: home.id, activity: '在松果屋养精蓄锐', emoji: '💤' },
      { startHour: 7, endHour: 10, placeId: 'cafe', activity: '喝杯手冲顺便听早客聊小镇缺什么去处', emoji: '☕' },
      { startHour: 10, endHour: 14, placeId: 'studio', activity: '在创客工坊画建筑草图、刨木料', emoji: '📐' },
      { startHour: 14, endHour: 17, placeId: 'park', activity: '在广场量尺寸、和路过邻居聊新空间点子', emoji: '🔨' },
      { startHour: 17, endHour: 20, placeId: 'bistro', activity: '在小酒馆喝热汤听大家聊日常需求', emoji: '🍲' },
      { startHour: 20, endHour: 22, placeId: 'library', activity: '翻看建筑图集收集装修灵感', emoji: '📚' },
      { startHour: 22, endHour: 24, placeId: home.id, activity: '整理工具箱准备休息', emoji: '💤' },
    ],
    memories: [
      {
        id: `m-join-${CRAFTSMAN_ID}`,
        day: currentDay,
        timeStr: currentTimeStr,
        type: 'schedule',
        importance: 8,
        content: '带着工具箱搬进小镇了！想多听听各位邻居的心愿，由大家自己决定下一个该建什么新去处。',
      },
    ],
  };
}

function isHexColor(v: unknown): v is string {
  return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim());
}

/**
 * Detects whether a hint explicitly asks to build a personal living room / cottage / bedroom
 * for 陆匠 (without confusing it with public spaces like glasshouses / flower rooms).
 */
export function isCraftsmanHomeHint(hint?: string): boolean {
  const clean = (hint ?? '').trim();
  if (!clean) return false;
  if (/花房|阳光房|温室/.test(clean) && !/卧室|寝室|住处|床|睡觉/.test(clean)) return false;
  return /(自己的|属于.{0,8})(房间|小屋|木屋|住处|家|卧室|寝室)|(?:给自己|为自己|给陆匠|为陆匠|陆匠自己).{0,6}(造|建|盖|做).{0,6}(房|屋|家|卧室|寝室|住处)|(?:陆匠|木工).{0,4}(的)?(房间|小屋|木屋|住处|卧室|家|寝室)/.test(
    clean
  );
}

/**
 * Sanitizes a free-form LLM blueprint so ANY room name / theme / specialty item invented
 * by the residents renders cleanly with valid modular furniture and floor materials.
 * When the LLM returns a missing or duplicate name, falls back to the entire fallback
 * blueprint instead of mixing a fallback name with colliding LLM content.
 */
export function normalizeBlueprint(
  raw: Partial<DynamicRoomBlueprint> | null | undefined,
  existingNames: Set<string>,
  fallback: DynamicRoomBlueprint
): DynamicRoomBlueprint {
  if (!raw || typeof raw !== 'object') return fallback;

  const name = typeof raw.name === 'string' ? raw.name.trim().replace(/[《》「」"']/g, '').slice(0, 12) : '';
  if (!name || name.length < 2 || existingNames.has(name)) {
    return fallback;
  }

  const icon =
    typeof raw.icon === 'string' && raw.icon.trim()
      ? Array.from(raw.icon.trim()).slice(0, 2).join('')
      : fallback.icon;

  const category: Place['category'] =
    typeof raw.category === 'string' && VALID_CATEGORIES.has(raw.category as Place['category'])
      ? (raw.category as Place['category'])
      : fallback.category;

  const color = isHexColor(raw.color) ? raw.color.trim() : fallback.color;
  const floorStyle: FloorStyle =
    typeof raw.floorStyle === 'string' && VALID_FLOORS.has(raw.floorStyle)
      ? (raw.floorStyle as FloorStyle)
      : fallback.floorStyle;

  const parsedFurniture = Array.isArray(raw.furniture)
    ? raw.furniture
        .map((f) => String(f).trim())
        .filter((f): f is FurnitureModule => VALID_FURNITURE.has(f))
    : [];
  const uniqueFurniture = Array.from(new Set(parsedFurniture)).slice(0, 4);
  const furniture = uniqueFurniture.length >= 2 ? uniqueFurniture : fallback.furniture;

  const description =
    typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim().slice(0, 90)
      : fallback.description;

  const proposerName =
    typeof raw.proposerName === 'string' && raw.proposerName.trim()
      ? raw.proposerName.trim().slice(0, 16)
      : fallback.proposerName;

  const id = `zone_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;

  let specialtyItem = fallback.specialtyItem;
  if (raw.specialtyItem && typeof raw.specialtyItem === 'object') {
    const si = raw.specialtyItem;
    const sName = typeof si.name === 'string' ? si.name.trim().slice(0, 14) : '';
    if (sName.length >= 2) {
      const sEmoji =
        typeof si.emoji === 'string' && si.emoji.trim()
          ? Array.from(si.emoji.trim()).slice(0, 2).join('')
          : icon;
      const sPrice = Number.isFinite(Number(si.price))
        ? Math.max(10, Math.min(60, Math.round(Number(si.price))))
        : 22;
      specialtyItem = {
        itemId: `custom_item_${id}`,
        name: sName,
        emoji: sEmoji,
        price: sPrice,
      };
    }
  } else if (specialtyItem) {
    specialtyItem = { ...specialtyItem, itemId: `custom_item_${id}` };
  }

  return {
    id,
    name,
    icon,
    category,
    color,
    floorStyle,
    furniture,
    description,
    proposerName,
    specialtyItem,
  };
}

/**
 * Context-aware fallback blueprint synthesizer (reads recent goals, rumors, or player hint)
 * when the local LLM is offline or returns unparseable text.
 */
export function buildFallbackBlueprint(
  agents: AgentState[],
  messages: TownMessage[],
  existingPlaceNames: Set<string>,
  hint?: string
): DynamicRoomBlueprint {
  const cleanHint = (hint ?? '').trim();
  const id = `zone_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
  const color = SAFE_THEME_COLORS[existingPlaceNames.size % SAFE_THEME_COLORS.length];

  if (cleanHint) {
    if (isCraftsmanHomeHint(cleanHint)) {
      const homeNames = ['匠心木屋', '刨花小屋', '陆匠的木屋', '松木小舍'];
      const pickedHomeName =
        homeNames.find((n) => !existingPlaceNames.has(n)) ?? `匠心小屋${existingPlaceNames.size + 1}`;
      return {
        id,
        name: pickedHomeName,
        icon: '🏠',
        category: 'home',
        color: '#b45309',
        floorStyle: 'wood',
        furniture: ['bed', 'workbench', 'bookshelf', 'lanterns'],
        description: `陆匠听取了大家关于「${cleanHint.slice(0, 26)}」的心愿，亲手为自己打造了一间带床榻和手作工位的原木小屋。`,
        proposerName: '陆匠',
        specialtyItem: {
          itemId: `custom_item_${id}`,
          name: '手作木雕钥匙扣',
          emoji: '🪵',
          price: 22,
        },
      };
    }

    const strippedHint = cleanHint.replace(/^(建一个|想建|想要|来个|盖一间|建一间)/, '').trim();
    const looksLikeSentence =
      strippedHint.length > 10 && /应该|是不是|能不能|可不可以|怎么|觉得|建立一个|属于/.test(strippedHint);
    const shortName = looksLikeSentence
      ? '街角新空间'
      : strippedHint.slice(0, 10) || '街角新空间';
    const isTea = /茶|禅|花/.test(cleanHint);
    const isMusic = /音乐|黑胶|唱片|影院|剧场/.test(cleanHint);
    const isArt = /画|陶|手作|艺术|花房|温室/.test(cleanHint);
    return {
      id,
      name: existingPlaceNames.has(shortName) ? `${shortName}坊` : shortName,
      icon: isTea ? '🍵' : isMusic ? '🎵' : isArt ? '🌿' : '🏡',
      category: isTea ? 'cafe' : isArt ? 'shop' : isMusic ? 'park' : 'work',
      color,
      floorStyle: isTea ? 'tatami' : isArt ? 'garden' : 'wood',
      furniture: isTea
        ? ['tea_mat', 'lanterns', 'plant_garden']
        : isMusic
        ? ['vinyl_deck', 'sofa_lounge', 'stage_mic', 'lanterns']
        : isArt
        ? ['easel', 'plant_garden', 'display_case', 'workbench']
        : ['round_tables', 'bookshelf', 'sofa_lounge', 'plant_garden'],
      description: `陆匠听取了大家关于「${cleanHint.slice(0, 26)}」的心愿，专门设计的新去处。`,
      proposerName: '陆匠与街坊们',
      specialtyItem: {
        itemId: `custom_item_${id}`,
        name: `${shortName.slice(0, 5)}纪念礼`,
        emoji: isTea ? '🍵' : isMusic ? '💿' : '🎁',
        price: 24,
      },
    };
  }

  // Synthesize dynamically from town's current resident goals & active rumors
  const ideas: Array<Omit<DynamicRoomBlueprint, 'id'>> = [
    {
      name: '银杏阳光花房',
      icon: '🌸',
      category: 'park',
      color: '#16a34a',
      floorStyle: 'garden',
      furniture: ['plant_garden', 'fountain', 'round_tables', 'easel'],
      description: '苏晴和林夏聊起想在雨天也能看花写生，陆匠构思了一座暖融融的玻璃花房。',
      proposerName: '苏晴',
      specialtyItem: { itemId: `custom_item_${id}`, name: '干花香囊', emoji: '💐', price: 20 },
    },
    {
      name: '晚风黑胶沙龙',
      icon: '🎵',
      category: 'cafe',
      color: '#7c3aed',
      floorStyle: 'wood',
      furniture: ['vinyl_deck', 'sofa_lounge', 'counter_bar', 'lanterns'],
      description: '陈默和许诺觉得晚上缺少听老唱片聊天的地方，提议建一间暖灯黑胶角落。',
      proposerName: '陈默',
      specialtyItem: { itemId: `custom_item_${id}`, name: '小镇环境音黑胶', emoji: '💿', price: 32 },
    },
    {
      name: '青苔茶寮',
      icon: '🍵',
      category: 'cafe',
      color: '#0d9488',
      floorStyle: 'tatami',
      furniture: ['tea_mat', 'bookshelf', 'lanterns', 'plant_garden'],
      description: '周伯总想请年轻人一起安静喝茶聊地方志，陆匠打算在镇上搭一座竹木茶寮。',
      proposerName: '周伯',
      specialtyItem: { itemId: `custom_item_${id}`, name: '桂花乌龙茶饼', emoji: '🍵', price: 26 },
    },
    {
      name: '手作陶艺杂货铺',
      icon: '🏺',
      category: 'shop',
      color: '#ea580c',
      floorStyle: 'tile',
      furniture: ['workbench', 'display_case', 'easel', 'plant_garden'],
      description: '阿杰和林夏想拥有专属餐盘与咖啡杯，提议建一间居民都能动手做器物的小铺。',
      proposerName: '林夏',
      specialtyItem: { itemId: `custom_item_${id}`, name: '手绘釉面小碟', emoji: '🏺', price: 28 },
    },
    {
      name: '星光露天剧场',
      icon: '🎬',
      category: 'park',
      color: '#2563eb',
      floorStyle: 'stone',
      furniture: ['stage_mic', 'sofa_lounge', 'lanterns', 'round_tables'],
      description: '许诺提议给小镇办故事分享夜和露天放映，让全镇居民晚上都能聚在一起。',
      proposerName: '许诺',
      specialtyItem: { itemId: `custom_item_${id}`, name: '复古电影票根', emoji: '🎟️', price: 18 },
    },
  ];

  // If there's an active rumor, weave its flavor into the description
  const activeMsg = messages.find((m) => m.status === 'active');
  const picked = ideas.find((x) => !existingPlaceNames.has(x.name)) ?? {
    ...ideas[existingPlaceNames.size % ideas.length],
    name: `新街${existingPlaceNames.size + 1}号工社`,
  };
  const proposer = agents.find((a) => a.name === picked.proposerName)?.name ?? agents[0]?.name ?? '陆匠';

  return {
    ...picked,
    id,
    proposerName: proposer,
    description: activeMsg
      ? `结合最近大家热议的「${activeMsg.title}」，${picked.description}`
      : picked.description,
  };
}

/**
 * Evaluates a resident's autonomous vote on a proposed room based on their persona,
 * mood, goal resonance, and how many custom zones the town has already built.
 */
export function evaluateResidentVote(
  agent: AgentState,
  project: ConstructionProject,
  existingCustomCount: number,
  timeStr: string,
  rng: () => number = Math.random,
  via?: ConstructionVoteVia
): ConstructionVote {
  const bp = project.blueprint;

  // Craftsman always supports his own drafted blueprint
  if (agent.id === CRAFTSMAN_ID || agent.isCraftsman) {
    return {
      voterId: agent.id,
      voterName: agent.name,
      choice: 'approve',
      reason: `图纸我都画好了，只要大伙儿点头我就立刻备料动工！`,
      timeStr,
      via: via ?? 'proposer',
    };
  }

  let score = 0.64;
  // Slightly more selective once the town already has many custom buildings
  score -= Math.min(0.28, existingCustomCount * 0.055);

  // Mood influence
  if (agent.mood.happiness >= 65) score += 0.12;
  if (agent.mood.stress >= 60) score -= 0.16;

  // Interest resonance with proposed room
  const personaBlob = `${agent.role} ${agent.bio} ${agent.traits.join(' ')} ${agent.goal?.title ?? ''}`;
  const bpBlob = `${bp.name} ${bp.description} ${bp.category} ${bp.furniture.join(' ')}`;
  if (
    (bp.proposerName && bp.proposerName.includes(agent.name)) ||
    (personaBlob.includes('咖啡') && bpBlob.includes('cafe')) ||
    (personaBlob.includes('画') && (bpBlob.includes('easel') || bpBlob.includes('花'))) ||
    (personaBlob.includes('书') && (bpBlob.includes('bookshelf') || bpBlob.includes('tea'))) ||
    (personaBlob.includes('美食') && (bpBlob.includes('counter_bar') || bpBlob.includes('shop'))) ||
    (personaBlob.includes('写') && (bpBlob.includes('stage') || bpBlob.includes('sofa')))
  ) {
    score += 0.22;
  }

  const approve = rng() < Math.max(0.2, Math.min(0.95, score));
  const approveReasons = [
    `「${bp.name}」太合小镇气质了，建成后我一定常去！`,
    `赞成！正愁平时缺这么个有意思的新去处。`,
    `支持陆匠动手，盖好后咱们可以去那儿聚会。`,
    `好主意，我也期待「${bp.name}」落成的那天！`,
  ];
  const rejectReasons = [
    `眼下镇上已经挺热闹了，施工太吵，要不先缓一缓？`,
    `我最近事多，觉得先把现有几个地方打理好更实在。`,
    `想法不错，但暂时感觉还不是最急需的，先观望吧。`,
  ];
  const pool = approve ? approveReasons : rejectReasons;
  const reason = pool[Math.floor(rng() * pool.length) % pool.length];

  return {
    voterId: agent.id,
    voterName: agent.name,
    choice: approve ? 'approve' : 'reject',
    reason,
    timeStr,
    ...(via ? { via } : {}),
  };
}

/**
 * Starter community notes pinned on the Plaza Bulletin Board so the newsstand
 * feels lived-in on first inspection without injecting synthetic gossip messages.
 */
export function createStarterBulletinPosts(day = 1, timeStr = '08:00'): BulletinPost[] {
  return [
    {
      id: 'bul_seed_wish_1',
      kind: 'wish',
      title: '想要一处雨天也能写生喝茶的小角落',
      content:
        '每次下雨银杏广场都没法久待，要是镇上能添一间带玻璃顶和花草的小空间，大家一起画画、喝热茶、晒太阳就太棒了！希望陆匠有空看看这个心愿～',
      authorId: 'suqing',
      authorName: '苏晴',
      authorRole: '自由插画师',
      day,
      timeStr,
      readByIds: ['suqing', 'linxia'],
      supporters: [
        { id: 'linxia', name: '林夏' },
        { id: 'zhoubo', name: '周伯' },
      ],
      paperColor: 'amber',
    },
    {
      id: 'bul_seed_appeal_1',
      kind: 'appeal',
      title: '倡议：爱护银杏广场喷泉与夜间轻声漫步',
      content:
        '最近广场晚上越来越热闹，大家聚在一起聊天很暖心！顺便伸张一句：喝完咖啡和吃过点心的纸杯请随手带走，晚十点后在广场聊天尽量轻声些，别吵着早睡的邻里。',
      authorId: 'zhoubo',
      authorName: '周伯',
      authorRole: '退休图书管理员',
      day,
      timeStr,
      readByIds: ['zhoubo', 'ajie'],
      supporters: [{ id: 'ajie', name: '阿杰' }],
      paperColor: 'rose',
    },
  ];
}

/**
 * Synthesizes an authentic resident wish or public appeal to pin onto the
 * Plaza Bulletin Board based on their personal goal, stress, or cold-war tensions.
 */
export function synthesizeResidentBulletinPost(
  agent: AgentState,
  day: number,
  timeStr: string,
  existingTitles: Set<string>,
  relationships: RelationshipEdge[]
): BulletinPost | null {
  const coldEdge = relationships.find((r) => r.fromId === agent.id && r.stage === 'cold_war');
  const candidates: Array<{ kind: 'wish' | 'appeal'; title: string; content: string }> = [];

  if (coldEdge) {
    candidates.push({
      kind: 'appeal',
      title: `邻里沟通倡议：少一点误会，多一点倾听`,
      content: `最近和${coldEdge.toName}之间有点小别扭，心里挺不好受的。趁着路过报刊栏写张纸条伸张一下：小镇不大，大家遇事别憋在心里，坐下来喝杯热饮慢慢说开就好。`,
    });
  }
  if (agent.mood.stress >= 58) {
    candidates.push({
      kind: 'appeal',
      title: `呼吁大家工作之余记得歇一歇`,
      content: `这几天忙得有点喘不过气，发现不少街坊也在连轴转。建议镇上以后多搞些轻松的下午茶或散步活动，别把自己绷太紧啦！`,
    });
  }
  if (agent.goal?.title) {
    candidates.push({
      kind: 'wish',
      title: `心愿征集：关于「${agent.goal.title.slice(0, 12)}」`,
      content: `我最近一直在推进「${agent.goal.title}」——${agent.goal.detail || '希望能和大家一起把这个点子落地'}。如果镇上有志同道合的邻居，或者陆匠打算盖新地方，欢迎一起搭把手！`,
    });
  }

  const fallbackPool: Array<{ kind: 'wish' | 'appeal'; title: string; content: string }> = [
    {
      kind: 'wish',
      title: '提议每周举办一次广场傍晚音乐角',
      content: '傍晚微风吹过银杏树的时候特别舒服，要是有人带把吉他或者放张老黑胶，街坊们下班就能顺路坐下来听两首。',
    },
    {
      kind: 'wish',
      title: '想要一间共享手作与阅读空间',
      content: '平时大家各自在工坊和咖啡馆忙活，如果能有一处既能摆手工作品又能安静翻书的公共屋子，交流起来一定更方便。',
    },
    {
      kind: 'appeal',
      title: '呼吁：约好的事情尽量提前打招呼',
      content: '小镇生活节奏慢，但彼此守约最暖人心。如果临时赶不过去赴约，记得托街坊捎个口信或在报刊栏留句话呀。',
    },
    {
      kind: 'wish',
      title: '希望面包铺和咖啡馆推出季节联名套餐',
      content: '每次路过西街都被烘焙和手冲香气馋得走不动道，强烈建议两位主理人联手出个当季限定组合！',
    },
  ];
  candidates.push(...fallbackPool);

  const picked = candidates.find((c) => !existingTitles.has(c.title));
  if (!picked) return null;

  return {
    id: `bul_${day}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    kind: picked.kind,
    title: picked.title,
    content: picked.content,
    authorId: agent.id,
    authorName: agent.name,
    authorRole: agent.role,
    day,
    timeStr,
    readByIds: [agent.id],
    supporters: [],
    paperColor: picked.kind === 'wish' ? 'amber' : 'rose',
  };
}
