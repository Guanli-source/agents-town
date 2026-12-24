export type TileType = 'grass' | 'road' | 'floor' | 'wall' | 'water' | 'plaza';

export interface Point {
  x: number;
  y: number;
}

export type FloorStyle = 'wood' | 'stone' | 'tile' | 'tatami' | 'garden';

export type FurnitureModule =
  | 'bookshelf'
  | 'counter_bar'
  | 'round_tables'
  | 'workbench'
  | 'easel'
  | 'plant_garden'
  | 'tea_mat'
  | 'sofa_lounge'
  | 'display_case'
  | 'stage_mic'
  | 'bed'
  | 'lanterns'
  | 'fountain'
  | 'vinyl_deck';

export type RoomObjectKind =
  | 'bed'
  | 'desk'
  | 'bookshelf'
  | 'table'
  | 'chair'
  | 'sofa'
  | 'workbench'
  | 'easel'
  | 'plant'
  | 'lamp'
  | 'rug'
  | 'trash_can'
  | 'box'
  | 'counter'
  | 'tea_mat'
  | 'vinyl_deck'
  | 'display_case';

export interface TrashedItemEntry {
  name: string;
  emoji: string;
  fromName?: string;
  byName?: string;
  timeStr: string;
}

export interface RoomObject {
  id: string;
  kind: RoomObjectKind;
  name: string;
  icon: string;
  placeId: string;
  /** Interior room grid coordinates (0..INTERIOR_W-1, 0..INTERIOR_H-1). */
  x: number;
  y: number;
  /** Footprint width & height in interior tiles. */
  w: number;
  h: number;
  color?: string;
  /** False for flat decor like rugs that never collide with residents. */
  solid: boolean;
  movable: boolean;
  ownerId?: string;
  ownerName?: string;
  lastMovedById?: string;
  lastMovedByName?: string;
  trashedItems?: TrashedItemEntry[];
}

export interface CustomShopItem {
  itemId: string;
  name: string;
  emoji: string;
  price: number;
  placeId: string;
}

export interface DynamicRoomBlueprint {
  id: string;
  name: string;
  icon: string;
  category: Place['category'];
  color: string;
  floorStyle: FloorStyle;
  furniture: FurnitureModule[];
  description: string;
  proposerName: string;
  specialtyItem?: {
    itemId: string;
    name: string;
    emoji: string;
    price: number;
  };
}

export type ConstructionVoteVia = 'proposer' | 'craftsman_chat' | 'plaza_board' | 'gossip' | 'player';

export interface ConstructionVote {
  voterId: string;
  voterName: string;
  choice: 'approve' | 'reject';
  reason: string;
  timeStr: string;
  via?: ConstructionVoteVia;
}

export interface ConstructionProject {
  id: string;
  blueprint: DynamicRoomBlueprint;
  status: 'voting' | 'building' | 'completed' | 'rejected';
  createdDay: number;
  createdMinute: number;
  createdTimeStr: string;
  votes: ConstructionVote[];
  /** True once 陆匠 physically walked to the plaza bulletin board and pinned the proposal poster. */
  postedAtPlaza?: boolean;
  /** Linked TownMessage id so physical outreach + plaza reading + gossip share one propagation chain. */
  proposalMessageId?: string;
  plotBounds?: { x: number; y: number; w: number; h: number };
  door?: Point;
  progress: number;
  completedDay?: number;
  completedTimeStr?: string;
}

export type BulletinKind = 'proposal' | 'wish' | 'appeal' | 'newspaper' | 'notice';

export interface BulletinPost {
  id: string;
  kind: BulletinKind;
  title: string;
  content: string;
  authorId: string;
  authorName: string;
  authorRole?: string;
  day: number;
  timeStr: string;
  projectId?: string;
  newspaperDay?: number;
  readByIds: string[];
  supporters: Array<{ id: string; name: string }>;
  paperColor?: 'cream' | 'sky' | 'amber' | 'rose';
}

export interface Place {
  id: string;
  name: string;
  icon: string;
  category: 'home' | 'cafe' | 'work' | 'park' | 'library' | 'shop';
  bounds: { x: number; y: number; w: number; h: number };
  door?: Point;
  spots: Point[];
  color: string;
  isCustom?: boolean;
  floorStyle?: FloorStyle;
  furniture?: FurnitureModule[];
  description?: string;
  proposerName?: string;
}

export interface ScheduleItem {
  startHour: number;
  endHour: number;
  placeId: string;
  activity: string;
  emoji: string;
}

export type MemoryType = 'schedule' | 'conversation' | 'intervention' | 'reflection';

export interface MemoryEntry {
  id: string;
  day: number;
  timeStr: string;
  type: MemoryType;
  content: string;
  importance: number; // 1 ~ 10
  partnerName?: string;
  embedded?: boolean;
}

export type RelationshipStage = 'normal' | 'close_friend' | 'cold_war';

export interface RelationshipEdge {
  fromId: string;
  toId: string;
  fromName: string;
  toName: string;
  affinity: number; // 0 ~ 100
  relationLabel: string;
  stage?: RelationshipStage;
  impression: string;
  interactionCount: number;
  lastDelta: number;
  updatedTimeStr: string;
}

export interface AgentGoal {
  id: string;
  /** Short goal statement shown on the resident card and used by the daily planner. */
  title: string;
  /** Why this matters to the resident and what a good day looks like. */
  detail: string;
  /** 0 ~ 100 completion progress. */
  progress?: number;
  /** 2-3 stage milestone labels along the journey. */
  milestones?: string[];
  /** Number of completed lifetime goals. */
  completedCount?: number;
}

export interface WorldEffect {
  id: string;
  agentId: string;
  x: number;
  y: number;
  text: string;
  color: string;
  createdTick: number;
}

export type PlanSource = 'routine' | 'goal' | 'promise' | 'message' | 'need';

export interface DailyPlanItem {
  id: string;
  /** Minutes from 00:00, inclusive. */
  startMinute: number;
  /** Minutes from 00:00, exclusive (can be 1440). */
  endMinute: number;
  placeId: string;
  activity: string;
  emoji: string;
  source: PlanSource;
  reason: string;
  promiseId?: string;
  messageId?: string;
}

export interface DailyPlan {
  day: number;
  generatedAt: string;
  source: 'llm' | 'fallback';
  summary: string;
  items: DailyPlanItem[];
}

export type PromiseStatus = 'pending' | 'kept' | 'broken';

export interface PromiseRecord {
  id: string;
  makerId: string;
  makerName: string;
  partnerId: string;
  partnerName: string;
  /** Target day of the appointment. */
  day: number;
  startMinute: number;
  endMinute: number;
  placeId: string;
  placeName: string;
  activity: string;
  status: PromiseStatus;
  createdDay: number;
  createdTimeStr: string;
  sourceConversationId?: string;
  resolvedTimeStr?: string;
}

export type TownMessageKind = 'event' | 'rumor' | 'notice' | 'incident';
export type TownMessageSource = 'whisper' | 'post' | 'broadcast';
export type MessageVia = 'seed' | 'gossip' | 'poster' | 'broadcast';

export interface MessageKnownBy {
  agentId: string;
  agentName: string;
  learnedDay: number;
  learnedTimeStr: string;
  via: MessageVia;
  fromAgentId?: string;
  fromAgentName?: string;
}

export interface MessageSpreadEdge {
  fromAgentId: string;
  fromAgentName: string;
  toAgentId: string;
  toAgentName: string;
  day: number;
  timeStr: string;
}

export interface MessageAction {
  agentId: string;
  agentName: string;
  description: string;
  day: number;
  timeStr: string;
}

export interface TownMessage {
  id: string;
  title: string;
  content: string;
  kind: TownMessageKind;
  source: TownMessageSource;
  /** 1-10. Important town news travels faster than small talk. */
  importance: number;
  createdAtDay: number;
  createdAtMinute: number;
  createdTimeStr: string;
  createdBy: 'player' | 'system';
  targetAgentId?: string;
  targetAgentName?: string;
  targetPlaceId?: string;
  targetPlaceName?: string;
  knownBy: MessageKnownBy[];
  edges: MessageSpreadEdge[];
  actions: MessageAction[];
  status: 'active' | 'cold';
}

export interface MoodState {
  energy: number; // 0 ~ 100
  stress: number; // 0 ~ 100
  satiety: number; // 0 ~ 100 饱腹
  social: number; // 0 ~ 100 社交欲
  happiness: number; // 0 ~ 100 心情
}

export type AgentGender = 'female' | 'male' | 'non-binary' | 'unspecified';

export type HairStyle =
  | 'short'
  | 'bob'
  | 'long'
  | 'bun'
  | 'curly'
  | 'spiky'
  | 'parted'
  | 'ponytail';

export type EyeStyle = 'round' | 'gentle' | 'sharp' | 'happy' | 'sleepy';

export type OutfitStyle = 'casual' | 'apron' | 'hoodie' | 'cardigan' | 'jacket' | 'vest';

export type AccessoryType =
  | 'none'
  | 'glasses'
  | 'round_glasses'
  | 'beret'
  | 'chef_hat'
  | 'beanie'
  | 'scarf'
  | 'hairpin'
  | 'headphones';

export interface AgentAppearance {
  skinTone: string;
  hairStyle: HairStyle;
  hairColor: string;
  eyeStyle: EyeStyle;
  outfitStyle: OutfitStyle;
  outfitColor: string;
  accessory: AccessoryType;
}

export interface CreateResidentPayload {
  name: string;
  gender: AgentGender;
  role: string;
  emoji?: string;
  bio: string;
  traits: string[];
  speechStyle: string;
  flaw: string;
  homeId: string;
  schedulePresetId: string;
  goalTitle: string;
  goalDetail?: string;
  appearance: AgentAppearance;
}

export type SeasonType = 'spring' | 'summer' | 'autumn' | 'winter';

export interface SeasonState {
  type: SeasonType;
  label: string;
  icon: string;
  dayInSeason: number; // 1..7
  daysPerSeason: number;
  year: number;
}

export type WeatherType = 'sunny' | 'rainy' | 'breezy' | 'snowy';

export interface WeatherState {
  type: WeatherType;
  label: string;
  icon: string;
  description: string;
  changedDay: number;
}

export interface InventoryItem {
  id: string;
  itemId: string;
  name: string;
  emoji: string;
  price: number;
  source: 'shop' | 'craft' | 'gift' | 'initial';
  fromName?: string;
}

export interface GiftEventRecord {
  id: string;
  day: number;
  timeStr: string;
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  itemName: string;
  itemEmoji: string;
  affinityBonus: number;
}

export interface VisitorChatMessage {
  id: string;
  day: number;
  timeStr: string;
  sender: 'visitor' | 'agent';
  senderName: string;
  text: string;
  giftItemName?: string;
}

export interface VisitorState {
  active: boolean;
  name: string;
  appearance: AgentAppearance;
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  path: Point[];
  currentPlaceId: string | null;
  coins: number;
  inventory: InventoryItem[];
  bubbleText: string | null;
  bubbleExpiresAtTick: number;
  /** Affinity (0~100) from each resident toward the player visitor. */
  affinities: Record<string, number>;
  /** Recent 1-on-1 chat history keyed by resident agentId. */
  chats: Record<string, VisitorChatMessage[]>;
  /** Resident currently replying to the visitor, if any. */
  chattingWithId: string | null;
}

export interface NewspaperHighlight {
  icon: string;
  category: 'rumor' | 'relation' | 'promise' | 'economy' | 'goal' | 'visitor';
  title: string;
  detail: string;
}

export interface DailyNewspaper {
  id: string;
  /** The day being reported on (e.g. Day 13's events published on Day 14 morning, or live edition). */
  day: number;
  publishedDay: number;
  publishedTimeStr: string;
  weatherIcon: string;
  weatherLabel: string;
  headline: string;
  subhead: string;
  highlights: NewspaperHighlight[];
  stats: {
    conversations: number;
    promisesKept: number;
    promisesBroken: number;
    giftsExchanged: number;
    activeRumors: number;
  };
}

export type DialogueTone = 'warm' | 'neutral' | 'tense' | 'clash';

export interface AgentState {
  id: string;
  name: string;
  role: string;
  gender: AgentGender;
  isCraftsman?: boolean;
  avatarColor: string;
  emoji: string;
  appearance: AgentAppearance;
  bio: string;
  traits: string[];
  speechStyle: string;
  flaw: string;
  workPlaceIds: string[];
  interruptSensitivity: number; // 0 ~ 1, how much being interrupted at work irritates this person
  mood: MoodState;
  homeId: string;
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  path: Point[];
  currentPlaceId: string | null;
  targetPlaceId: string | null;
  status: 'idle' | 'walking' | 'working' | 'conversing' | 'resting' | 'reflecting';
  currentActivity: string;
  activityEmoji: string;
  bubbleText: string | null;
  bubbleExpiresAtTick: number;
  conversationId: string | null;
  socialCooldownUntilTick: number;
  lastReflectionDay: number;
  overrideGoal: {
    placeId: string;
    activity: string;
    emoji: string;
    expiresAtMinute: number;
  } | null;
  goal: AgentGoal;
  dailyPlan: DailyPlan | null;
  coins: number;
  inventory: InventoryItem[];
  schedule: ScheduleItem[];
  memories: MemoryEntry[];
}

export interface ConversationTurn {
  speakerId: string;
  speakerName: string;
  text: string;
  timeStr: string;
}

export interface ConversationRecord {
  id: string;
  day: number;
  participantIds: [string, string];
  participantNames: [string, string];
  /** Present on 3-4 person roundtable group gatherings. */
  allParticipantIds?: string[];
  allParticipantNames?: string[];
  isGroup?: boolean;
  placeName: string;
  startTimeStr: string;
  status: 'generating' | 'playing' | 'finished';
  source: 'llm' | 'fallback';
  affinityDelta?: number;
  impressionAToB?: string;
  impressionBToA?: string;
  retrievedCount?: number;
  tone?: DialogueTone;
  toneReasons?: string[];
  turns: ConversationTurn[];
}

export interface LLMConfig {
  baseUrl: string;
  model: string;
  embeddingModel: string;
  maxTokens: number;
  temperature: number;
  disableThinking: boolean;
}

export interface LLMStatus {
  connected: boolean;
  mode: 'local-llm' | 'mock-fallback';
  activeUrl: string;
  activeModel: string;
  embeddingModel: string | null;
  embeddingReady: boolean;
  queueLength: number;
  busy: boolean;
  lastLatencyMs: number | null;
  lastError: string | null;
  availableModels: string[];
}

export interface PersistenceInfo {
  dbFile: string;
  totalMemories: number;
  embeddedMemories: number;
  totalReflections: number;
  totalConversations: number;
  lastSavedTimeStr: string;
}

export interface WorldSnapshot {
  tick: number;
  day: number;
  minuteOfDay: number;
  timeStr: string;
  speed: number;
  paused: boolean;
  mapWidth: number;
  mapHeight: number;
  tiles: TileType[][];
  places: Place[];
  agents: AgentState[];
  relationships: RelationshipEdge[];
  conversations: ConversationRecord[];
  promises: PromiseRecord[];
  messages: TownMessage[];
  /** Agent ids whose today plan is currently being generated by the local LLM. */
  planningAgentIds: string[];
  season: SeasonState;
  weather: WeatherState;
  visitor: VisitorState;
  newspapers: DailyNewspaper[];
  recentGifts: GiftEventRecord[];
  effects: WorldEffect[];
  projects: ConstructionProject[];
  customItems: CustomShopItem[];
  bulletinPosts: BulletinPost[];
  objects: RoomObject[];
  llmStatus: LLMStatus;
  llmConfig: LLMConfig;
  persistence: PersistenceInfo;
}

export type ClientCommand =
  | { type: 'set_speed'; speed: number; paused?: boolean }
  | { type: 'toggle_pause' }
  | { type: 'direct_agent'; agentId: string; placeId: string; activity: string; durationMinutes?: number }
  | { type: 'trigger_chat'; agentAId: string; agentBId: string }
  | { type: 'trigger_reflection'; agentId: string }
  | {
      type: 'inject_message';
      title?: string;
      content: string;
      kind?: TownMessageKind;
      mode: TownMessageSource;
      targetAgentId?: string;
      targetPlaceId?: string;
      importance?: number;
    }
  | { type: 'create_resident'; resident: CreateResidentPayload }
  | { type: 'update_agent_appearance'; agentId: string; appearance: AgentAppearance; avatarColor?: string }
  | { type: 'set_weather'; weather: WeatherType }
  | { type: 'set_season'; season: SeasonType }
  | { type: 'spawn_visitor'; name: string; appearance: AgentAppearance }
  | { type: 'update_visitor_profile'; name?: string; appearance?: AgentAppearance }
  | { type: 'despawn_visitor' }
  | { type: 'move_visitor'; x: number; y: number }
  | { type: 'step_visitor'; dx: number; dy: number }
  | { type: 'visitor_chat'; agentId: string; text: string; giftItemId?: string; spreadAsRumor?: boolean }
  | { type: 'visitor_buy_item'; itemId: string }
  | { type: 'generate_newspaper' }
  | { type: 'recruit_craftsman' }
  | { type: 'trigger_blueprint_proposal'; hint?: string }
  | { type: 'vote_construction'; projectId: string; choice: 'approve' | 'reject'; reason?: string }
  | { type: 'post_bulletin'; kind: 'wish' | 'appeal'; title: string; content: string }
  | { type: 'support_bulletin'; postId: string }
  | { type: 'move_room_object'; objectId: string; targetPlaceId: string; x: number; y: number }
  | { type: 'add_room_object'; placeId: string; kind: RoomObjectKind; x: number; y: number; name?: string; color?: string }
  | { type: 'trash_room_object'; objectId: string; trashCanId?: string }
  | { type: 'trash_inventory_item'; ownerType: 'visitor' | 'agent'; agentId?: string; itemId: string; trashCanId?: string }
  | { type: 'empty_trash_can'; trashCanId: string }
  | { type: 'update_llm_config'; config: Partial<LLMConfig> }
  | { type: 'probe_llm' }
  | { type: 'reset_world' };
