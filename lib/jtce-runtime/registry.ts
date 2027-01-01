/**
 * Provider registry + fallback chain. Order = preference; a provider
 * that throws falls through to the next, and the chain reports which
 * provider actually served (diag line), never the configured one.
 * Quota (429) is NOT a fallback trigger here — the caller's queue +
 * backoff owns quota so a throttled free leg is not hammered by
 * every provider in turn; non-quota failures fall through at once.
 */
import { ProviderError, providerStatus } from "./types";

export class ProviderRegistry<T extends { id: string }> {
  private providers: T[] = [];
  register(provider: T): this {
    this.providers = this.providers.filter((p) => p.id !== provider.id);
    this.providers.push(provider);
    return this;
  }
  list(): T[] { return [...this.providers]; }
  ids(): string[] { return this.providers.map((p) => p.id); }
}

export interface ChainResult<R> {
  value: R;
  providerId: string;
  attempts: string[];
}

export async function runWithFallback<T extends { id: string }, R>(
  providers: T[],
  run: (provider: T) => Promise<R>,
): Promise<ChainResult<R>> {
  const attempts: string[] = [];
  let lastErr: unknown = new ProviderError(0, "no provider registered");
  for (const provider of providers) {
    attempts.push(provider.id);
    try {
      return { value: await run(provider), providerId: provider.id, attempts };
    } catch (err) {
      lastErr = err;
      if (providerStatus(err) === 429) throw err; // quota: caller queues
    }
  }
  throw lastErr;
}

/** Default free-provider order per leg (config, not code paths). */
export const DEFAULT_RUNTIME_CONFIG = {
  asr: ["groq-whisper"],
  translate: ["groq-translate-chain"],
  tts: ["groq-tts-en", "browser-tts"],
} as const;
