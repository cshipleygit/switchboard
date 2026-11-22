/**
 * Pieces shared by the update-set and CI/CD tools (SPEC §8.10): inputs, the CI/CD API URLs and
 * the progress shape every CI/CD call answers with.
 *
 * From the CI/CD and CI/CD Update Set API docs (SN-CICD, SN-CICDUS): the operations take query
 * parameters (commit's `force_commit` goes in the JSON body) and answer with
 * `{ result: { links: { progress: { id, url }, … }, status, status_label, status_message,
 * status_detail, error, percent_complete } }`, `status` as text "0"–"4".
 */
import * as z from 'zod/v4';
import type { SnClient } from '../../sn/client.js';
import { SnError, type EndpointKind } from '../../sn/errors.js';
import { apiUrl, type QueryParams } from '../../sn/urls.js';
import { SYS_ID } from '../../validation/identifiers.js';

export const updateSetIdInput = z
  .string()
  .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
  .describe('The update set sys_id (32 hex characters). See update_set_list.');

export const progressIdInput = z
  .string()
  .regex(SYS_ID, 'must be a progress id (32 lowercase hex characters)')
  .describe('The progressId returned by a CI/CD call.');

const STATUS_LABELS: Record<string, string> = {
  '0': 'Pending',
  '1': 'Running',
  '2': 'Successful',
  '3': 'Failed',
  '4': 'Canceled',
};

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

function link(value: unknown): { id: string; url: string } | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const o = value as Record<string, unknown>;
  const id = text(o['id']);
  return id === '' ? undefined : { id, url: text(o['url']) };
}

/** The compact form of a CI/CD progress object. */
export interface Progress {
  readonly progressId: string;
  readonly status: number | null;
  readonly statusLabel: string;
  readonly statusMessage: string;
  readonly statusDetail: string;
  readonly error: string;
  readonly percentComplete: number | null;
  readonly done: boolean;
  readonly links: Readonly<Record<string, { id: string; url: string }>>;
}

/** Reads a CI/CD response body into `Progress`. `SN_UNAVAILABLE` when the shape is wrong. */
export function progressOf(body: unknown, status: number): Progress {
  const result = (body as { result?: unknown } | null | undefined)?.result;
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape', {
      httpStatus: status,
    });
  }
  const r = result as Record<string, unknown>;
  const rawLinks =
    r['links'] !== null && typeof r['links'] === 'object'
      ? (r['links'] as Record<string, unknown>)
      : {};
  const links: Record<string, { id: string; url: string }> = {};
  for (const [key, value] of Object.entries(rawLinks)) {
    const l = link(value);
    if (l !== undefined && /^[a-z_]{1,40}$/.test(key)) links[key] = l;
  }
  const rawStatus = String(r['status'] ?? '');
  const statusNumber = /^[0-4]$/.test(rawStatus) ? Number(rawStatus) : null;
  const pct = r['percent_complete'];
  const percent =
    typeof pct === 'number' ? pct : typeof pct === 'string' && pct !== '' ? Number(pct) : null;
  return {
    progressId: links['progress']?.id ?? '',
    status: statusNumber,
    statusLabel: text(r['status_label']) || (STATUS_LABELS[rawStatus] ?? ''),
    statusMessage: text(r['status_message']),
    statusDetail: text(r['status_detail']),
    error: text(r['error']),
    percentComplete: percent === null || Number.isNaN(percent) ? null : percent,
    done: statusNumber !== null && statusNumber >= 2,
    links,
  };
}

/**
 * POSTs to a CI/CD operation and returns its progress. Never retried (non-idempotent). `kind`
 * says how a 404 reads: `plugin` (API missing) or `record` (the named update set is missing).
 */
export async function cicdPost(
  client: SnClient,
  segments: readonly string[],
  params: QueryParams,
  kind: EndpointKind,
  json?: Readonly<Record<string, unknown>>,
): Promise<{ progress: Progress; body: unknown }> {
  const res = await client.request<{ result?: unknown }>(
    'POST',
    apiUrl(client.origin, 'sn_cicd', segments, params),
    { kind, ...(json === undefined ? {} : { body: { json } }) },
  );
  return { progress: progressOf(res.body, res.status), body: res.body };
}

/** The hint every CI/CD call adds when it starts something. */
export const PROGRESS_NOTE = 'Poll cicd_progress_get with progressId until done is true.';
