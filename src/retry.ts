/**
 * Retry helper for transient Notion failures.
 *
 * The Notion SDK does not retry anything on its own, and it only wraps HTTP
 * *responses* — a dropped socket propagates as a raw FetchError. So a single
 * ECONNRESET on the runner's network fails an entire scheduled run:
 *
 *   FetchError: request to https://api.notion.com/v1/databases/.../query
 *   failed, reason: read ECONNRESET
 *
 * Only wrap idempotent calls (reads and property updates). A retried create
 * could duplicate a row if the request landed but the response was lost.
 */

import { APIErrorCode, ClientErrorCode, isNotionClientError } from "@notionhq/client";

/** Socket/DNS failures that a second attempt usually clears. */
const RETRYABLE_SYSTEM_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** Notion-side failures worth another attempt (not auth/validation/404 — those are deterministic). */
const RETRYABLE_NOTION_CODES = new Set<string>([
  APIErrorCode.RateLimited,
  APIErrorCode.InternalServerError,
  APIErrorCode.ServiceUnavailable,
  APIErrorCode.ConflictError,
  ClientErrorCode.RequestTimeout,
  ClientErrorCode.ResponseError,
]);

function isTransient(err: unknown): boolean {
  const e = err as any;
  if (!e) return false;
  if (isNotionClientError(e)) return RETRYABLE_NOTION_CODES.has(e.code);
  // node-fetch puts the code on the error; undici nests it under `cause`.
  return RETRYABLE_SYSTEM_CODES.has(e.code) || RETRYABLE_SYSTEM_CODES.has(e.cause?.code);
}

/** Honor Notion's Retry-After on a 429 rather than guessing. */
function retryAfterMs(err: unknown): number | undefined {
  const seconds = Number((err as any)?.headers?.get?.("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Total attempts, i.e. the first try plus 3 retries (~0.5s + 1s + 2s of backoff). */
export const MAX_ATTEMPTS = 4;

export async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      if (attempt >= MAX_ATTEMPTS || !isTransient(err)) throw err;
      const backoff = 500 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250); // jitter
      const wait = retryAfterMs(err) ?? backoff;
      const reason = err?.code ?? err?.cause?.code ?? err?.message ?? String(err);
      console.warn(
        `  notion ${label}: ${reason} — retrying (${attempt}/${MAX_ATTEMPTS - 1}) in ${wait}ms`,
      );
      await sleep(wait);
    }
  }
}
