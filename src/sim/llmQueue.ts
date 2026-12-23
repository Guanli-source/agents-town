import {
  AgentState,
  DialogueTone,
  LLMConfig,
  LLMStatus,
  MemoryEntry,
  RelationshipEdge,
} from './types.js';

export interface DialogueInput {
  agentA: AgentState;
  agentB: AgentState;
  relAToB: RelationshipEdge;
  relBToA: RelationshipEdge;
  memoriesA: MemoryEntry[];
  memoriesB: MemoryEntry[];
  tone: DialogueTone;
  toneReasons: string[];
  placeName: string;
  timeStr: string;
  day: number;
}

export const TONE_RANGE: Record<DialogueTone, { min: number; max: number }> = {
  warm: { min: 1, max: 3 },
  neutral: { min: -1, max: 1 },
  tense: { min: -3, max: 0 },
  clash: { min: -5, max: -2 },
};

export const TONE_DIRECTIVE: Record<DialogueTone, string> = {
  warm: '气氛轻松融洽，可以有玩笑和互相关心',
  neutral: '气氛平淡客套，话不多，各忙各的，没有明显热络，不要互相夸奖',
  tense:
    '气氛有些别扭：至少一方态度冷淡、敲衍、带刺或不耐烦，另一方会感到不舒服；不要强行和解，结尾可以尴尬或不欢而散',
  clash:
    '发生明显争执或互相顶撞，语气可以尖锐，直接指出对方让自己不满的具体行为，不要强行和好，结尾可以拂袖而去',
};

export interface DialogueResult {
  source: 'llm' | 'fallback';
  turns: Array<{ speakerId: string; speakerName: string; text: string }>;
  summaryForA: string;
  summaryForB: string;
  affinityDelta: number;
  impressionAToB: string;
  impressionBToA: string;
}

export interface ReflectionInput {
  agent: AgentState;
  day: number;
  timeStr: string;
  recentMemories: MemoryEntry[];
  relationships: RelationshipEdge[];
}

export interface ReflectionResult {
  source: 'llm' | 'fallback';
  insights: string[];
}

const CANDIDATE_ENDPOINTS = [
  'http://127.0.0.1:1234/v1', // LM Studio default
  'http://127.0.0.1:11434/v1', // Ollama default
];

export class SerialLLMQueue {
  private config: LLMConfig = {
    baseUrl: process.env.LLM_BASE_URL || 'http://127.0.0.1:1234/v1',
    model: process.env.LLM_MODEL || 'qwen/qwen3-4b',
    embeddingModel:
      process.env.LLM_EMBEDDING_MODEL || 'text-embedding-nomic-embed-text-v1.5',
    maxTokens: 560,
    temperature: 0.75,
    disableThinking: true,
  };

  private connected = false;
  private embeddingReady = false;
  private detectedEmbeddingModel: string | null = null;
  private availableModels: string[] = [];
  private lastLatencyMs: number | null = null;
  private lastError: string | null = null;
  private busy = false;
  private queue: Array<() => Promise<void>> = [];
  private readonly maxQueueSize = 8;

  public getConfig(): LLMConfig {
    return { ...this.config };
  }

  public getStatus(): LLMStatus {
    return {
      connected: this.connected,
      mode: this.connected ? 'local-llm' : 'mock-fallback',
      activeUrl: this.config.baseUrl,
      activeModel: this.config.model,
      embeddingModel: this.embeddingReady ? this.detectedEmbeddingModel : null,
      embeddingReady: this.embeddingReady,
      queueLength: this.queue.length,
      busy: this.busy,
      lastLatencyMs: this.lastLatencyMs,
      lastError: this.lastError,
      availableModels: [...this.availableModels],
    };
  }

  public canEnqueueEncounter(): boolean {
    return this.queue.length < 3;
  }

  public isIdle(): boolean {
    return !this.busy && this.queue.length === 0;
  }

  public async updateConfig(partial: Partial<LLMConfig>): Promise<LLMStatus> {
    this.config = {
      ...this.config,
      ...partial,
      baseUrl: (partial.baseUrl ?? this.config.baseUrl).replace(/\/+$/, ''),
    };
    await this.probe(false);
    return this.getStatus();
  }

  public async probe(autoScanPorts = true): Promise<LLMStatus> {
    const urlsToTry = autoScanPorts
      ? Array.from(new Set([this.config.baseUrl, ...CANDIDATE_ENDPOINTS]))
      : [this.config.baseUrl];

    for (const url of urlsToTry) {
      try {
        const res = await fetch(`${url}/models`, {
          method: 'GET',
          signal: AbortSignal.timeout(1800),
        });
        if (!res.ok) continue;

        const data = (await res.json()) as { data?: Array<{ id: string }> };
        const allIds = (data.data ?? []).map((m) => m.id);
        const chatModels = allIds.filter((id) => !/embed|bge-|nomic-embed/i.test(id));
        const embedModels = allIds.filter((id) => /embed|bge-|nomic-embed/i.test(id));

        this.config.baseUrl = url;
        this.availableModels = chatModels;

        if (embedModels.length > 0) {
          this.detectedEmbeddingModel = embedModels.includes(this.config.embeddingModel)
            ? this.config.embeddingModel
            : embedModels[0];
          this.config.embeddingModel = this.detectedEmbeddingModel;
          this.embeddingReady = true;
        } else {
          this.embeddingReady = false;
          this.detectedEmbeddingModel = null;
        }

        if (chatModels.length > 0) {
          if (!chatModels.includes(this.config.model)) {
            this.config.model = chatModels[0];
          }
          this.connected = true;
          this.lastError = null;
          return this.getStatus();
        } else {
          this.connected = false;
          this.lastError = `已连接 ${url}，但尚未加载或拉取对话模型`;
          return this.getStatus();
        }
      } catch {
        // Try next candidate
      }
    }

    this.connected = false;
    this.embeddingReady = false;
    this.detectedEmbeddingModel = null;
    this.availableModels = [];
    this.lastError = '未检测到本地 LM Studio (1234) 或 Ollama (11434)，当前使用规则降级模式';
    return this.getStatus();
  }

  /**
   * Computes a 768-d semantic embedding vector using local nomic-embed-text-v1.5 (takes ~15-30ms).
   */
  public async embedText(
    text: string,
    kind: 'document' | 'query' = 'document'
  ): Promise<number[] | null> {
    if (!this.embeddingReady || !this.detectedEmbeddingModel) return null;
    try {
      const isNomic = /nomic/i.test(this.detectedEmbeddingModel);
      const prefixed = isNomic
        ? `${kind === 'query' ? 'search_query' : 'search_document'}: ${text}`
        : text;

      const res = await fetch(`${this.config.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.detectedEmbeddingModel,
          input: prefixed,
        }),
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        data?: Array<{ embedding?: number[] }>;
      };
      const vec = json.data?.[0]?.embedding;
      return Array.isArray(vec) && vec.length > 0 ? vec : null;
    } catch {
      return null;
    }
  }

  public enqueueDialogue(input: DialogueInput): Promise<DialogueResult> {
    return new Promise<DialogueResult>((resolve) => {
      this.queue.push(async () => {
        const result = await this.runDialogueTask(input);
        resolve(result);
      });
      void this.drain();
    });
  }

  public enqueueReflection(input: ReflectionInput): Promise<ReflectionResult> {
    return new Promise<ReflectionResult>((resolve) => {
      this.queue.push(async () => {
        const result = await this.runReflectionTask(input);
        resolve(result);
      });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      try {
        await next();
      } catch {
        // Task handles its own fallback safely
      }
    }
    this.busy = false;
  }

  private formatRetrievedMemories(memories: MemoryEntry[]): string {
    if (memories.length === 0) return '无';
    return memories
      .map((m) => {
        const tag = m.type === 'reflection' ? '[深度反思]' : `[第${m.day}天 ${m.timeStr}]`;
        return `${tag} ${m.content}`;
      })
      .join('；');
  }

  private async runDialogueTask(input: DialogueInput): Promise<DialogueResult> {
    if (!this.connected) {
      return this.generateFallbackDialogue(input);
    }

    const startedAt = Date.now();
    try {
      const {
        agentA,
        agentB,
        relAToB,
        relBToA,
        memoriesA,
        memoriesB,
        tone,
        toneReasons,
        placeName,
        timeStr,
        day,
      } = input;

      const memA = this.formatRetrievedMemories(memoriesA);
      const memB = this.formatRetrievedMemories(memoriesB);

      const systemPrompt = `你是微缩虚拟小镇的叙事与社交演化引擎。请根据两位居民的人设、说话口癖、当前好感度关系以及向量检索出的相关记忆，生成一段自然生动、贴合关系的4句偶遇对话（每人各说2句，每句不超过28字，不要带括号动作描写），并评估此次对话带来的好感度变化与彼此印象更新。
【本次对话基调】${TONE_DIRECTIVE[tone]}
基调成因：${toneReasons.join('；') || '双方状态平稳'}
硬性要求：不得互相空洞夸奖；必须体现各自口癖与缺点；气氛必须与基调一致。
严格按以下8行格式输出，不要输出多余内容：
${agentA.name}: 第一句话
${agentB.name}: 第二句话
${agentA.name}: 第三句话
${agentB.name}: 第四句话
摘要: 一句话概括两人聊了什么（26字以内）
好感变化: ${TONE_RANGE[tone].min}到${TONE_RANGE[tone].max}之间的整数（按本次对话实际气氛打分，负数表示关系变差）
${agentA.name}印象: ${agentA.name}对${agentB.name}的最新看法（18字以内）
${agentB.name}印象: ${agentB.name}对${agentA.name}的最新看法（18字以内）`;

      const thinkSuffix = this.config.disableThinking ? '\n/no_think' : '';
      const userPrompt = `时间：第${day}天 ${timeStr}，地点：${placeName}
【两人关系】${relAToB.relationLabel}（当前好感度 ${relAToB.affinity}/100，已互动 ${relAToB.interactionCount} 次）
- ${agentA.name}此前对${agentB.name}印象：${relAToB.impression}
- ${agentB.name}此前对${agentA.name}印象：${relBToA.impression}

【${agentA.name}】${agentA.role}（${agentA.bio}）| 性格：${agentA.traits.join('、')} | 口癖：${agentA.speechStyle}
当前动作：${agentA.currentActivity} | 状态：精力${Math.round(agentA.mood.energy)} 压力${Math.round(agentA.mood.stress)} | 缺点：${agentA.flaw} | 检索到的相关记忆：${memA}

【${agentB.name}】${agentB.role}（${agentB.bio}）| 性格：${agentB.traits.join('、')} | 口癖：${agentB.speechStyle}
当前动作：${agentB.currentActivity} | 状态：精力${Math.round(agentB.mood.energy)} 压力${Math.round(agentB.mood.stress)} | 缺点：${agentB.flaw} | 检索到的相关记忆：${memB}${thinkSuffix}`;

      const res = await fetch(`${this.config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.config.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: this.config.temperature,
          max_tokens: this.config.maxTokens,
          stream: false,
        }),
        signal: AbortSignal.timeout(28000),
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      let raw = json.choices?.[0]?.message?.content ?? '';
      raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

      const parsed = this.parseDialogueOutput(raw, input);
      this.lastLatencyMs = Date.now() - startedAt;
      this.lastError = null;
      return parsed;
    } catch (err) {
      this.lastError = `推理请求失败 (${err instanceof Error ? err.message : '未知错误'})，本次使用规则模板`;
      return this.generateFallbackDialogue(input);
    }
  }

  private parseDialogueOutput(raw: string, input: DialogueInput): DialogueResult {
    const { agentA, agentB, relAToB, relBToA, placeName } = input;
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/^[-*•\d.)\s]+/, '').trim())
      .filter(Boolean);

    const turns: Array<{ speakerId: string; speakerName: string; text: string }> = [];
    let summary = '';
    const range = TONE_RANGE[input.tone];
    let affinityDelta = Math.round((range.min + range.max) / 2);
    let impAB = relAToB.impression;
    let impBA = relBToA.impression;

    for (const line of lines) {
      const colonIdx = line.search(/[:：]/);
      if (colonIdx <= 0) continue;
      const key = line.slice(0, colonIdx).trim();
      const val = line
        .slice(colonIdx + 1)
        .trim()
        .replace(/^[“"「]|[”"」]$/g, '');
      if (!val) continue;

      if (/^(?:摘要|总结|Summary)$/i.test(key)) {
        summary = val;
      } else if (/好感|关系变化|delta/i.test(key)) {
        const m = val.match(/[+-]?\d+/);
        if (m) {
          affinityDelta = Math.max(range.min, Math.min(range.max, parseInt(m[0], 10)));
        }
      } else if (key.includes(agentA.name) && key.includes('印象')) {
        impAB = val.slice(0, 26);
      } else if (key.includes(agentB.name) && key.includes('印象')) {
        impBA = val.slice(0, 26);
      } else if (key === agentA.name || (key.includes(agentA.name) && !key.includes('印象'))) {
        turns.push({ speakerId: agentA.id, speakerName: agentA.name, text: val });
      } else if (key === agentB.name || (key.includes(agentB.name) && !key.includes('印象'))) {
        turns.push({ speakerId: agentB.id, speakerName: agentB.name, text: val });
      }
    }

    if (turns.length < 2) {
      return this.generateFallbackDialogue(input);
    }

    const clippedTurns = turns.slice(0, 4);
    const cleanSummary =
      summary || `在${placeName}聊了“${clippedTurns[0].text.slice(0, 16)}”等话题。`;

    return {
      source: 'llm',
      turns: clippedTurns,
      summaryForA: `在${placeName}与${agentB.name}交谈：${cleanSummary}`,
      summaryForB: `在${placeName}与${agentA.name}交谈：${cleanSummary}`,
      affinityDelta,
      impressionAToB: impAB,
      impressionBToA: impBA,
    };
  }

  private async runReflectionTask(input: ReflectionInput): Promise<ReflectionResult> {
    const { agent, day, recentMemories, relationships } = input;
    if (!this.connected) {
      return {
        source: 'fallback',
        insights: [
          `回顾第${day}天，作为${agent.role}在小镇与邻居们的每次交流都让我更有归属感，明天想继续把创作推进下去。`,
        ],
      };
    }

    const startedAt = Date.now();
    try {
      const memLines = recentMemories
        .slice(0, 12)
        .map((m) => `- [第${m.day}天 ${m.timeStr}] ${m.content}`)
        .join('\n');

      const relLines = relationships
        .sort((a, b) => b.affinity - a.affinity)
        .slice(0, 4)
        .map((r) => `- 对${r.toName}（${r.relationLabel}，好感${r.affinity}）：${r.impression}`)
        .join('\n');

      const thinkSuffix = this.config.disableThinking ? '\n/no_think' : '';
      const systemPrompt = `你是虚拟小镇居民的内心独白与记忆反思模块（Stanford Generative Agents Reflection）。请以第一人称“我”的口吻，结合今天经历的记忆片段与人际关系，提炼出 2 条有深度的高阶洞察或明日打算（每条 30～48 字，体现人物性格与人际羁绊）。
严格只输出2行，格式如下：
洞察1: ...
洞察2: ...`;

      const userPrompt = `我是${agent.name}（${agent.role}，${agent.bio}，性格：${agent.traits.join('、')}）。
今天是第${day}天夜晚，我近期的经历：
${memLines || '- 平静充实的一天'}

我与身边人的关系：
${relLines}${thinkSuffix}`;

      const res = await fetch(`${this.config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.config.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.72,
          max_tokens: 320,
          stream: false,
        }),
        signal: AbortSignal.timeout(25000),
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      let raw = json.choices?.[0]?.message?.content ?? '';
      raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

      const insights = raw
        .split(/\r?\n/)
        .map((l) => l.replace(/^(?:洞察\d*|[-*•\d.)]+)\s*[:：]?\s*/, '').trim())
        .filter((l) => l.length >= 8)
        .slice(0, 2);

      this.lastLatencyMs = Date.now() - startedAt;
      if (insights.length === 0) {
        throw new Error('Empty reflection');
      }
      return { source: 'llm', insights };
    } catch {
      return {
        source: 'fallback',
        insights: [
          `第${day}天夜深了，回想今天在小镇遇到的朋友们，明天想带着新灵感继续和大家交流。`,
        ],
      };
    }
  }

  private generateFallbackDialogue(input: DialogueInput): DialogueResult {
    const { agentA, agentB, relAToB, relBToA, placeName } = input;
    const actA = agentA.currentActivity.replace(/^在.+?(?:里|中)?/, '');
    const actB = agentB.currentActivity.replace(/^在.+?(?:里|中)?/, '');
    const closeFriend = relAToB.affinity >= 75;

    if (input.tone !== 'warm') {
      const range = TONE_RANGE[input.tone];
      const scripts: Record<'neutral' | 'tense' | 'clash', string[]> = {
        neutral: [
          `哦，${agentB.name}，你也在${placeName}啊。`,
          `嗯，我还在${actB || '忙'}，先不聊了。`,
          `行，那你先忙。`,
          `好。`,
        ],
        tense: [
          `${agentB.name}，能不能别在我忙的时候来打岁？`,
          `我就问一句，你至于这么冲吗？`,
          `我这边${actA || '事情'}一堆，真没心情闲聊。`,
          `行，那我走，不打扰了。`,
        ],
        clash: [
          `又是你？我正${actA || '忙着'}，你非要现在来说这个吗！`,
          `我说两句怎么了？你每次都这种态度！`,
          `你根本没听我说完，别再来烦我了。`,
          `随便你，我也懒得跟你吵！`,
        ],
      };
      const lines = scripts[input.tone as 'neutral' | 'tense' | 'clash'];
      const speakers = [agentA, agentB, agentA, agentB];
      const bad = input.tone !== 'neutral';
      return {
        source: 'fallback',
        turns: lines.map((text, i) => ({
          speakerId: speakers[i].id,
          speakerName: speakers[i].name,
          text,
        })),
        summaryForA: `在${placeName}和${agentB.name}${bad ? '发生了不愉快' : '客套寒暄了几句'}。`,
        summaryForB: `在${placeName}和${agentA.name}${bad ? '发生了不愉快' : '客套寒暄了几句'}。`,
        affinityDelta: Math.round((range.min + range.max) / 2),
        impressionAToB: bad ? `${agentB.name}最近有点让人不耐烦` : relAToB.impression,
        impressionBToA: bad ? `${agentA.name}说话太冲了` : relBToA.impression,
      };
    }

    const turns = closeFriend
      ? [
          {
            speakerId: agentA.id,
            speakerName: agentA.name,
            text: `${agentB.name}！咱俩还真是默契，在${placeName}又碰上啦。`,
          },
          {
            speakerId: agentB.id,
            speakerName: agentB.name,
            text: `哈哈是呀，我正${actB || '忙着呢'}，你那边${actA || '进展'}怎么样？`,
          },
          {
            speakerId: agentA.id,
            speakerName: agentA.name,
            text: `挺顺利的！等晚上空了咱们再好好细聊。`,
          },
          {
            speakerId: agentB.id,
            speakerName: agentB.name,
            text: `一言为定，到时候给你带点好东西！`,
          },
        ]
      : [
          {
            speakerId: agentA.id,
            speakerName: agentA.name,
            text: `嗨${agentB.name}，真巧在${placeName}碰到你！`,
          },
          {
            speakerId: agentB.id,
            speakerName: agentB.name,
            text: `你好呀${agentA.name}，我正准备${actB || '待一会儿'}呢。`,
          },
          {
            speakerId: agentA.id,
            speakerName: agentA.name,
            text: `我刚在${actA || '忙手头的事'}，今天小镇氛围真不错。`,
          },
          {
            speakerId: agentB.id,
            speakerName: agentB.name,
            text: `是呀，有空常来聊聊！`,
          },
        ];

    return {
      source: 'fallback',
      turns,
      summaryForA: `在${placeName}偶遇${agentB.name}，愉快寒暄并聊了各自近况。`,
      summaryForB: `在${placeName}偶遇${agentA.name}，愉快寒暄并聊了各自近况。`,
      affinityDelta: 1,
      impressionAToB: relAToB.impression,
      impressionBToA: relBToA.impression,
    };
  }
}
