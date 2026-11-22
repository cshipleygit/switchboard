/**
 * The Knowledge REST API (SN-KM, `/api/sn_km_api/knowledge/…`) with the Table API fallback
 * (SPEC §8.7). The API is provided by a plugin that is missing on some instances (the owner PDI
 * answers HTTP 400 "Requested URI does not represent any resource", which `mapHttpError` reports
 * as `SN_API_UNAVAILABLE`). Once an instance has answered that way, the API is not tried again
 * for ten minutes.
 */
import type { SnClient } from '../../sn/client.js';
import { SnError } from '../../sn/errors.js';
import type { ReferenceTarget } from '../../sn/references.js';

const RETRY_AFTER_MS = 10 * 60 * 1000;
const unavailableSince = new WeakMap<SnClient, number>();

export const KB_REFERENCE: ReferenceTarget = {
  table: 'kb_knowledge_base',
  matchFields: ['title'],
};
export const KB_CATEGORY_REFERENCE: ReferenceTarget = {
  table: 'kb_category',
  matchFields: ['label'],
};

export interface KmFallback {
  readonly reason: string;
  readonly note: string;
}

export const FALLBACK_NOTE =
  'The Knowledge REST API is not available on this instance (its plugin is probably not installed), so this answer comes from the kb_knowledge table instead.';

/**
 * Runs `call` against the KM API. Returns `undefined` (and remembers it) when the API is not
 * there (`SN_API_UNAVAILABLE`), or when it rejects the request with HTTP 400 (`SN_BAD_REQUEST`),
 * so the caller falls back to the Table API. Every other error is passed on.
 */
export async function tryKm<T>(
  client: SnClient,
  call: () => Promise<T>,
  now: () => number = Date.now,
): Promise<{ value: T } | { fallback: KmFallback }> {
  const since = unavailableSince.get(client);
  if (since !== undefined && now() - since < RETRY_AFTER_MS) {
    return { fallback: { reason: 'SN_API_UNAVAILABLE', note: FALLBACK_NOTE } };
  }
  try {
    return { value: await call() };
  } catch (error) {
    if (error instanceof SnError && error.code === 'SN_API_UNAVAILABLE') {
      unavailableSince.set(client, now());
      return { fallback: { reason: error.code, note: FALLBACK_NOTE } };
    }
    if (error instanceof SnError && error.code === 'SN_BAD_REQUEST') {
      return {
        fallback: {
          reason: error.code,
          note: 'The Knowledge REST API rejected the request, so this answer comes from the kb_knowledge table instead.',
        },
      };
    }
    throw error;
  }
}
