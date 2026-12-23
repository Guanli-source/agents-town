export type TileType = 'grass' | 'road' | 'floor' | 'wall' | 'water' | 'plaza';

export interface Point {
  x: number;
  y: number;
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

export interface RelationshipEdge {
  fromId: string;
  toId: string;
  fromName: string;
  toName: string;
  affinity: number; // 0 ~ 100
  relationLabel: string;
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

export type DialogueTone = 'warm' | 'neutral' | 'tense' | 'clash';

export interface AgentState {
  id: string;
  name: string;
  role: string;
  gender: AgentGender;
  avatarColor: string;
  emoji: string;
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
  | { type: 'update_llm_config'; config: Partial<LLMConfig> }
  | { type: 'probe_llm' }
  | { type: 'reset_world' };
