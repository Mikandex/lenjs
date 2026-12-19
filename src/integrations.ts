import './runtime.js';
import { createRequire } from 'node:module';
import type { Faker as FakerEngine } from '@faker-js/faker';
import type { LocaleDefinition } from '@faker-js/faker';
export class Faker {
  readonly provider: FakerEngine;
  constructor(locale = 'en', seed?: number) {
    const {
      Faker: Engine,
      allLocales,
      en,
    } = createRequire(import.meta.url)(
      '@faker-js/faker',
    ) as typeof import('@faker-js/faker');
    const definition = (allLocales as Record<string, LocaleDefinition>)[
      locale.replace('-', '_')
    ];
    if (!definition) throw new Error(`Unknown Faker locale ${locale}`);
    this.provider = new Engine({ locale: [definition, en] });
    if (seed !== undefined) this.provider.seed(seed);
  }
  name(): string {
    return this.provider.person.fullName();
  }
  email(): string {
    return this.provider.internet.email();
  }
  address(): string {
    return this.provider.location.streetAddress();
  }
  phone(): string {
    return this.provider.phone.number();
  }
  uuid(): string {
    return this.provider.string.uuid();
  }
}
async function providerRequest(
  url: string,
  options: RequestInit,
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });
  if (!response.ok)
    throw new Error(`Provider request failed with HTTP ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}
export class OpenAI {
  private readonly base: string;
  private readonly key: string;
  constructor(
    private readonly options: {
      model?: string;
      apiKey?: string;
      baseUrl?: string;
    } = {},
  ) {
    this.base = (options.baseUrl ?? 'https://api.openai.com/v1').replace(
      /\/$/,
      '',
    );
    this.key = options.apiKey ?? process.env.OPENAI_API_KEY ?? '';
    if (!this.key) throw new Error('Configure OPENAI_API_KEY');
  }
  private request(path: string, data: Record<string, unknown>) {
    return providerRequest(this.base + path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(data),
    });
  }
  responses(input: unknown, options: Record<string, unknown> = {}) {
    return this.request('/responses', {
      model: this.options.model ?? 'gpt-4.1-mini',
      input,
      ...options,
    });
  }
  chat(messages: unknown[], options: Record<string, unknown> = {}) {
    return this.request('/chat/completions', {
      model: this.options.model ?? 'gpt-4.1-mini',
      messages,
      ...options,
    });
  }
  embeddings(input: unknown, options: Record<string, unknown> = {}) {
    return this.request('/embeddings', {
      model: 'text-embedding-3-small',
      input,
      ...options,
    });
  }
}
export class Ollama {
  private readonly base: string;
  constructor(
    private readonly options: { model?: string; baseUrl?: string } = {},
  ) {
    this.base = (options.baseUrl ?? 'http://127.0.0.1:11434').replace(
      /\/$/,
      '',
    );
  }
  private request(path: string, data: Record<string, unknown>) {
    return providerRequest(this.base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
  }
  chat(messages: unknown[], options: Record<string, unknown> = {}) {
    return this.request('/api/chat', {
      model: this.options.model ?? 'llama3.2',
      messages,
      stream: false,
      ...options,
    });
  }
  generate(prompt: string, options: Record<string, unknown> = {}) {
    return this.request('/api/generate', {
      model: this.options.model ?? 'llama3.2',
      prompt,
      stream: false,
      ...options,
    });
  }
  embeddings(input: unknown, options: Record<string, unknown> = {}) {
    return this.request('/api/embed', {
      model: this.options.model ?? 'llama3.2',
      input,
      ...options,
    });
  }
}
export function getLogger(name = 'lenjs') {
  return {
    debug: (message: string, ...data: unknown[]) => {
      if (process.env.LENJS_LOG_LEVEL === 'debug')
        console.debug(`[${name}] ${message}`, ...data);
    },
    info: (message: string, ...data: unknown[]) =>
      console.info(`[${name}] ${message}`, ...data),
    warn: (message: string, ...data: unknown[]) =>
      console.warn(`[${name}] ${message}`, ...data),
    error: (message: string, ...data: unknown[]) =>
      console.error(`[${name}] ${message}`, ...data),
  };
}
export const logger = getLogger();
