/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted in spirit from NoOne-hub/JSReverser-MCP src/aiAnalyzer.ts (MIT).
 *
 * Provider-agnostic LLM gateway. Disabled by default: returns NullLLMService
 * unless --enableAI is passed AND a matching API key is available in env.
 *
 * SDKs are dynamic-imported so that the npx start path does not have to load
 * any of them when AI is disabled (which is the default).
 */

export type LLMProvider = 'openai' | 'anthropic' | 'gemini';

export interface LLMConfig {
  enabled: boolean;
  provider?: LLMProvider;
  // Per-provider env keys checked in order: explicit, then per-provider default.
  apiKeys: Partial<Record<LLMProvider, string | undefined>>;
  modelOverrides?: Partial<Record<LLMProvider, string>>;
}

export interface ChatOpts {
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
}

export interface LLMService {
  available(): boolean;
  providerLabel(): string;
  chat(prompt: string, opts?: ChatOpts): Promise<string>;
}

class NullLLMService implements LLMService {
  constructor(private reason: string) {}
  available(): boolean {
    return false;
  }
  providerLabel(): string {
    return `disabled (${this.reason})`;
  }
  async chat(): Promise<string> {
    return `AI disabled: ${this.reason}. Pass --enableAI and set the matching API key (OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY).`;
  }
}

class OpenAIService implements LLMService {
  private client: unknown;
  private model: string;
  constructor(client: unknown, model: string) {
    this.client = client;
    this.model = model;
  }
  available(): boolean {
    return true;
  }
  providerLabel(): string {
    return `openai/${this.model}`;
  }
  async chat(prompt: string, opts: ChatOpts = {}): Promise<string> {
    const c = this.client as {
      chat: {
        completions: {
          create: (req: unknown) => Promise<{
            choices: Array<{message?: {content?: string | null}}>;
          }>;
        };
      };
    };
    const messages: Array<{role: string; content: string}> = [];
    if (opts.systemPrompt) {
      messages.push({role: 'system', content: opts.systemPrompt});
    }
    messages.push({role: 'user', content: prompt});
    const resp = await c.chat.completions.create({
      model: this.model,
      messages,
      max_tokens: opts.maxTokens ?? 2048,
      temperature: opts.temperature ?? 0.2,
    });
    return resp.choices?.[0]?.message?.content ?? '';
  }
}

class AnthropicService implements LLMService {
  private client: unknown;
  private model: string;
  constructor(client: unknown, model: string) {
    this.client = client;
    this.model = model;
  }
  available(): boolean {
    return true;
  }
  providerLabel(): string {
    return `anthropic/${this.model}`;
  }
  async chat(prompt: string, opts: ChatOpts = {}): Promise<string> {
    const c = this.client as {
      messages: {
        create: (req: unknown) => Promise<{
          content: Array<{type: string; text?: string}>;
        }>;
      };
    };
    const resp = await c.messages.create({
      model: this.model,
      max_tokens: opts.maxTokens ?? 2048,
      temperature: opts.temperature ?? 0.2,
      system: opts.systemPrompt,
      messages: [{role: 'user', content: prompt}],
    });
    const text: string[] = [];
    for (const block of resp.content) {
      if (block.type === 'text' && block.text) text.push(block.text);
    }
    return text.join('\n');
  }
}

class GeminiService implements LLMService {
  private client: unknown;
  private model: string;
  constructor(client: unknown, model: string) {
    this.client = client;
    this.model = model;
  }
  available(): boolean {
    return true;
  }
  providerLabel(): string {
    return `gemini/${this.model}`;
  }
  async chat(prompt: string, opts: ChatOpts = {}): Promise<string> {
    const c = this.client as {
      getGenerativeModel: (req: {model: string; systemInstruction?: string}) => {
        generateContent: (
          input: string,
        ) => Promise<{response: {text: () => string}}>;
      };
    };
    const m = c.getGenerativeModel({
      model: this.model,
      systemInstruction: opts.systemPrompt,
    });
    const r = await m.generateContent(prompt);
    return r.response.text();
  }
}

let svcSingleton: LLMService | undefined;

export async function initLLMService(cfg: LLMConfig): Promise<LLMService> {
  if (svcSingleton) return svcSingleton;
  if (!cfg.enabled) {
    svcSingleton = new NullLLMService('--enableAI not set');
    return svcSingleton;
  }
  const provider = cfg.provider ?? 'openai';
  const key = cfg.apiKeys[provider];
  if (!key) {
    svcSingleton = new NullLLMService(
      `no API key for provider "${provider}" (set ${envNameForProvider(provider)})`,
    );
    return svcSingleton;
  }
  try {
    if (provider === 'openai') {
      const mod = (await import('openai')) as {
        default?: new (cfg: {apiKey: string}) => unknown;
        OpenAI?: new (cfg: {apiKey: string}) => unknown;
      };
      const Ctor = mod.default ?? mod.OpenAI;
      if (!Ctor) throw new Error('openai SDK missing default export');
      const client = new Ctor({apiKey: key});
      const model = cfg.modelOverrides?.openai ?? 'gpt-4o-mini';
      svcSingleton = new OpenAIService(client, model);
    } else if (provider === 'anthropic') {
      const mod = (await import('@anthropic-ai/sdk')) as {
        default?: new (cfg: {apiKey: string}) => unknown;
        Anthropic?: new (cfg: {apiKey: string}) => unknown;
      };
      const Ctor = mod.default ?? mod.Anthropic;
      if (!Ctor) throw new Error('anthropic SDK missing default export');
      const client = new Ctor({apiKey: key});
      const model = cfg.modelOverrides?.anthropic ?? 'claude-haiku-4-5-20251001';
      svcSingleton = new AnthropicService(client, model);
    } else if (provider === 'gemini') {
      const mod = (await import('@google/generative-ai')) as {
        GoogleGenerativeAI?: new (key: string) => unknown;
      };
      const Ctor = mod.GoogleGenerativeAI;
      if (!Ctor) throw new Error('@google/generative-ai SDK missing GoogleGenerativeAI export');
      const client = new Ctor(key);
      const model = cfg.modelOverrides?.gemini ?? 'gemini-1.5-flash';
      svcSingleton = new GeminiService(client, model);
    } else {
      svcSingleton = new NullLLMService(`unknown provider "${provider}"`);
    }
  } catch (err) {
    svcSingleton = new NullLLMService(
      `provider "${provider}" SDK load failed: ${err instanceof Error ? err.message : String(err)}. Run npm install --save-optional <sdk-name>.`,
    );
  }
  return svcSingleton;
}

export function getLLMService(): LLMService {
  if (!svcSingleton) {
    return new NullLLMService('LLM service not initialized; check main.ts startup order');
  }
  return svcSingleton;
}

export function envNameForProvider(p: LLMProvider): string {
  switch (p) {
    case 'openai':
      return 'OPENAI_API_KEY';
    case 'anthropic':
      return 'ANTHROPIC_API_KEY';
    case 'gemini':
      return 'GEMINI_API_KEY';
  }
}
