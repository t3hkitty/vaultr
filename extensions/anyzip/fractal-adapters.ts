import os from 'node:os';
import type { FractalModelAdapter } from './fractal-orchestrator.js';

export type FractalProviderMode = 'deterministic' | 'ollama' | 'api';

export interface FractalAdminPolicy {
  lockOllamaToLocalPort?: boolean;
  allowedLocalPorts?: number[];
}

export interface FractalSettingsConfig {
  mode: FractalProviderMode;
  adminPolicy?: FractalAdminPolicy;
  ollama?: {
    port?: number;
    baseUrl?: string;
    model?: string;
  };
  api?: {
    baseUrl?: string;
    model?: string;
    apiKeyRef?: string;
    apiKey?: string;
  };
  timeoutMs?: number;
}

export interface FractalAdapterConfig {
  mode: FractalProviderMode;
  baseUrl?: string;
  port?: number;
  model?: string;
  apiKey?: string;
  adminPolicy?: FractalAdminPolicy;
  lowRamThresholdGb?: number;
  timeoutMs?: number;
}

export interface RecommendedModelInfo {
  model: string;
  license: string;
  minRamGb: number;
  ollamaPullCmd: string;
  modelCardUrl: string;
}

export interface OllamaDetectionResult {
  available: boolean;
  models: string[];
  latencyMs: number;
}

export function selectRecommendedLocalModel(
  availableRamGb?: number,
  lowRamThresholdGb = 6
): RecommendedModelInfo {
  const detectedGb =
    availableRamGb ??
    (os.freemem() > 0 ? os.freemem() : os.totalmem()) / (1024 * 1024 * 1024);

  if (detectedGb >= lowRamThresholdGb) {
    return {
      model: 'qwen2.5-coder:1.5b',
      license: 'Apache-2.0',
      minRamGb: 4,
      ollamaPullCmd: 'ollama pull qwen2.5-coder:1.5b',
      modelCardUrl: 'https://ollama.com/library/qwen2.5-coder'
    };
  }

  return {
    model: 'qwen2.5-coder:0.5b',
    license: 'Apache-2.0',
    minRamGb: 2,
    ollamaPullCmd: 'ollama pull qwen2.5-coder:0.5b',
    modelCardUrl: 'https://ollama.com/library/qwen2.5-coder'
  };
}

export function resolveOllamaBaseUrl(
  config: Pick<FractalAdapterConfig, 'baseUrl' | 'port' | 'adminPolicy'>
): string {
  const port = config.port ?? 11434;
  if (config.adminPolicy?.lockOllamaToLocalPort !== false) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid local Ollama port: ${port}`);
    }
    const allowed = config.adminPolicy?.allowedLocalPorts;
    if (allowed && allowed.length > 0 && !allowed.includes(port)) {
      throw new Error(`Ollama port ${port} is not in allowedLocalPorts [${allowed.join(', ')}]`);
    }
    return `http://127.0.0.1:${port}`;
  }
  return (config.baseUrl ?? `http://127.0.0.1:${port}`).replace(/\/+$/, '');
}

export async function detectOllamaModels(
  target: string | Pick<FractalAdapterConfig, 'baseUrl' | 'port' | 'adminPolicy'> = 'http://127.0.0.1:11434',
  timeoutMs = 1500
): Promise<OllamaDetectionResult> {
  const startMs = performance.now();
  const cleanBase =
    typeof target === 'string'
      ? target.replace(/\/+$/, '')
      : resolveOllamaBaseUrl(target);
  try {
    const res = await fetch(`${cleanBase}/api/tags`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs)
    });
    const latencyMs = Number((performance.now() - startMs).toFixed(3));
    if (!res.ok) {
      return { available: false, models: [], latencyMs };
    }
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    const models = (data.models ?? [])
      .map((m) => m.name)
      .filter((n): n is string => Boolean(n));
    return { available: true, models, latencyMs };
  } catch {
    return {
      available: false,
      models: [],
      latencyMs: Number((performance.now() - startMs).toFixed(3))
    };
  }
}

function deterministicEcho(params: {
  nodeId: string;
  depth: number;
  prompt: string;
  boundaryHints: string[];
}): string {
  const hints = params.boundaryHints.length > 0 ? params.boundaryHints.join(',') : 'none';
  return `[deterministic:${params.nodeId}@d${params.depth}] ${params.prompt} (hints=${hints})`;
}

export function validateOllamaEndpointPolicy(
  baseUrl: string,
  policy?: FractalAdminPolicy
): { allowed: boolean; reason?: string } {
  if (!policy?.lockOllamaToLocalPort) {
    return { allowed: true };
  }
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.toLowerCase();
    const isLocalHost = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    if (!isLocalHost) {
      return {
        allowed: false,
        reason: `Ollama host "${host}" blocked by lockOllamaToLocalPort policy.`
      };
    }
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    const allowedPorts = policy.allowedLocalPorts ?? [11434];
    if (!allowedPorts.includes(port)) {
      return {
        allowed: false,
        reason: `Ollama port ${port} not in allowedLocalPorts [${allowedPorts.join(', ')}].`
      };
    }
    return { allowed: true };
  } catch {
    return { allowed: false, reason: `Invalid Ollama baseUrl "${baseUrl}".` };
  }
}

export function createFractalModelAdapter(
  config: FractalAdapterConfig
): FractalModelAdapter {
  const timeoutMs = Math.max(50, config.timeoutMs ?? 5_000);

  if (config.mode === 'deterministic') {
    return async (params) => deterministicEcho(params);
  }

  if (config.mode === 'ollama') {
    const baseUrl = resolveOllamaBaseUrl(config);
    const model =
      config.model ?? selectRecommendedLocalModel(undefined, config.lowRamThresholdGb).model;

    return async (params) => {
      const fullPrompt = `${params.prompt}\nContext: ${params.localContext}\nBoundaryHints: ${params.boundaryHints.join(', ')}`;
      try {
        const res = await fetch(`${baseUrl}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, prompt: fullPrompt, stream: false }),
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (!res.ok) {
          return deterministicEcho(params);
        }
        const data = (await res.json()) as { response?: string };
        return data.response?.trim() || deterministicEcho(params);
      } catch {
        return deterministicEcho(params);
      }
    };
  }

  // 'api' mode: OpenAI-compatible /v1/chat/completions
  const baseUrl = (config.baseUrl ?? 'https://api.openai.com').replace(/\/+$/, '');
  const model = config.model ?? 'gpt-4o-mini';

  return async (params) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.apiKey) {
      headers.Authorization = `Bearer ${config.apiKey}`;
    }
    try {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: `Fractal depth ${params.depth}; hints: ${params.boundaryHints.join(', ')}` },
            { role: 'user', content: `${params.prompt}\n\nContext:\n${params.localContext}` }
          ]
        }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!res.ok) {
        return deterministicEcho(params);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return data.choices?.[0]?.message?.content?.trim() || deterministicEcho(params);
    } catch {
      return deterministicEcho(params);
    }
  };
}

export function createFractalModelAdapterFromSettings(
  settings: FractalSettingsConfig,
  resolveApiKey?: (apiKeyRef: string) => string | undefined
): FractalModelAdapter {
  if (settings.mode === 'ollama') {
    const port = settings.ollama?.port ?? 11434;
    return createFractalModelAdapter({
      mode: 'ollama',
      baseUrl: settings.ollama?.baseUrl,
      port,
      model: settings.ollama?.model,
      adminPolicy: settings.adminPolicy,
      timeoutMs: settings.timeoutMs
    });
  }
  if (settings.mode === 'api') {
    const apiKey =
      settings.api?.apiKey ??
      (settings.api?.apiKeyRef && resolveApiKey ? resolveApiKey(settings.api.apiKeyRef) : undefined);
    return createFractalModelAdapter({
      mode: 'api',
      baseUrl: settings.api?.baseUrl || undefined,
      model: settings.api?.model || undefined,
      apiKey,
      timeoutMs: settings.timeoutMs
    });
  }
  return createFractalModelAdapter({ mode: 'deterministic', timeoutMs: settings.timeoutMs });
}
