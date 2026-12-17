import type {
  ResearchArtifact,
  ResearchJobSpec,
  ResearchResult
} from '../contracts.js';

export interface HttpFetchResponse {
  status: number;
  body: string;
  title?: string;
}

export type HttpFetcher = (url: string, timeoutMs: number) => Promise<HttpFetchResponse>;

export type AiProvider = (
  prompt: string,
  text: string,
  apiKey: string
) => Promise<{ summary: string }>;

export interface ResearchToolConfig {
  fetcher?: HttpFetcher;
  aiProvider?: AiProvider;
  aiApiKey?: string;
  cacheTtlMs?: number;
  minIntervalPerHostMs?: number;
  nowFn?: () => number;
}

interface CacheEntry {
  expiresAtMs: number;
  response: HttpFetchResponse;
}

/**
 * ResearchTool: Scoped Web Access & Optional AI Key.
 * Isolates external network fetches, caching, per-host rate limits,
 * content extraction, and optional AI key usage with clean fallbacks.
 */
export class ResearchTool {
  private readonly fetcher: HttpFetcher;
  private readonly aiProvider?: AiProvider;
  private readonly aiApiKey?: string;
  private readonly cacheTtlMs: number;
  private readonly minIntervalPerHostMs: number;
  private readonly nowFn: () => number;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly lastHostFetchMs = new Map<string, number>();

  constructor(config: ResearchToolConfig = {}) {
    this.fetcher = config.fetcher ?? ResearchTool.defaultFetcher;
    this.aiProvider = config.aiProvider;
    this.aiApiKey = config.aiApiKey;
    this.cacheTtlMs = config.cacheTtlMs ?? 60_000;
    this.minIntervalPerHostMs = config.minIntervalPerHostMs ?? 250;
    this.nowFn = config.nowFn ?? (() => Date.now());
  }

  private static async defaultFetcher(
    url: string,
    timeoutMs: number
  ): Promise<HttpFetchResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      const body = await res.text();
      return { status: res.status, body };
    } finally {
      clearTimeout(timer);
    }
  }

  public async execute(spec: ResearchJobSpec): Promise<ResearchResult> {
    const startMs = this.nowFn();
    const artifacts: ResearchArtifact[] = [];
    const warnings: string[] = [];
    let requestsMade = 0;
    let cacheHits = 0;
    let totalBytes = 0;
    let aiFallbackUsed = false;
    let rateLimited = false;

    for (const url of spec.urls) {
      if (requestsMade >= spec.maxRequests) {
        warnings.push(`Reached maxRequests limit (${spec.maxRequests}).`);
        break;
      }
      if (totalBytes >= spec.maxBytes) {
        warnings.push(`Reached maxBytes limit (${spec.maxBytes}).`);
        break;
      }

      const now = this.nowFn();
      const cached = this.cache.get(url);
      let response: HttpFetchResponse;
      let isCached = false;

      if (cached && cached.expiresAtMs > now) {
        response = cached.response;
        isCached = true;
        cacheHits += 1;
      } else {
        const host = this.extractHost(url);
        const lastFetch = this.lastHostFetchMs.get(host);
        if (lastFetch !== undefined && now - lastFetch < this.minIntervalPerHostMs) {
          rateLimited = true;
          warnings.push(`Rate-limited host ${host}; skipped ${url}.`);
          continue;
        }

        this.lastHostFetchMs.set(host, now);
        requestsMade += 1;
        response = await this.fetcher(url, spec.timeoutMs);
        this.cache.set(url, {
          expiresAtMs: now + this.cacheTtlMs,
          response
        });
      }

      const extractedText = this.extractText(response.body);
      const bytes = Buffer.byteLength(extractedText, 'utf8');
      if (totalBytes + bytes > spec.maxBytes) {
        warnings.push(`Truncated ${url} due to maxBytes limit (${spec.maxBytes}).`);
        break;
      }
      totalBytes += bytes;

      let aiSummary: string | undefined;
      if (spec.useAi) {
        if (this.aiApiKey && this.aiProvider) {
          try {
            const aiRes = await this.aiProvider(
              spec.aiPrompt ?? spec.query ?? 'Summarize',
              extractedText,
              this.aiApiKey
            );
            aiSummary = aiRes.summary;
          } catch (err) {
            aiFallbackUsed = true;
            warnings.push(
              `AI provider failed/rate-limited; used heuristic fallback: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
            aiSummary = this.heuristicSummary(extractedText);
          }
        } else {
          aiFallbackUsed = true;
          warnings.push('AI key absent; used heuristic fallback summary.');
          aiSummary = this.heuristicSummary(extractedText);
        }
      }

      artifacts.push({
        url,
        title: response.title,
        extractedText,
        bytes,
        cached: isCached,
        aiSummary
      });
    }

    const status: ResearchResult['status'] =
      artifacts.length === 0 && rateLimited
        ? 'rate_limited'
        : warnings.length > 0 && artifacts.length > 0
          ? 'partial'
          : artifacts.length > 0
            ? 'ok'
            : 'failed';

    return {
      jobId: spec.jobId,
      status,
      artifacts,
      metrics: {
        requestsMade,
        cacheHits,
        totalBytes,
        durationMs: Math.max(0, this.nowFn() - startMs),
        aiFallbackUsed
      },
      warnings
    };
  }

  private extractHost(url: string): string {
    try {
      return new URL(url).host || 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private extractText(raw: string): string {
    return raw
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private heuristicSummary(text: string): string {
    return text.length <= 160 ? text : `${text.slice(0, 157)}...`;
  }
}
