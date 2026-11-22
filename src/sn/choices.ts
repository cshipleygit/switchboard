/**
 * Choice label → value mapping from `sys_choice` (SPEC §7.6), cached per instance for an hour.
 */
import { fieldName, tableName } from '../validation/identifiers.js';
import type { SnClient } from './client.js';
import { SnError } from './errors.js';
import { listRecords } from './paging.js';

export interface Choice {
  readonly label: string;
  readonly value: string;
}

export const CHOICE_TTL_MS = 60 * 60 * 1000;
/** Upper bound on choices read for one field. */
const MAX_CHOICES = 500;

interface Entry {
  readonly expires: number;
  readonly choices: Promise<readonly Choice[]>;
}

export class ChoiceCache {
  readonly #client: SnClient;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, Entry>();

  constructor(client: SnClient, options: { ttlMs?: number; now?: () => number } = {}) {
    this.#client = client;
    this.#ttlMs = options.ttlMs ?? CHOICE_TTL_MS;
    this.#now = options.now ?? Date.now;
  }

  /** Active choices for `table.field`, in sequence order. Concurrent callers share one fetch. */
  choices(table: string, field: string): Promise<readonly Choice[]> {
    const t = tableName(table);
    const f = fieldName(field);
    const key = `${t}.${f}`;
    const now = this.#now();
    const hit = this.#entries.get(key);
    if (hit !== undefined && hit.expires > now) return hit.choices;

    const choices = this.#fetch(t, f);
    this.#entries.set(key, { expires: now + this.#ttlMs, choices });
    // Failures are not cached.
    choices.catch(() => {
      if (this.#entries.get(key)?.choices === choices) this.#entries.delete(key);
    });
    return choices;
  }

  /**
   * Maps a label (case-insensitive) or an exact value to the stored value.
   * Unknown → `CHOICE_UNKNOWN` listing the valid labels.
   */
  async resolve(table: string, field: string, input: string): Promise<string> {
    const list = await this.choices(table, field);
    const exactValue = list.find((c) => c.value === input);
    if (exactValue !== undefined) return exactValue.value;
    const wanted = input.trim().toLowerCase();
    const byLabel = list.find((c) => c.label.toLowerCase() === wanted);
    if (byLabel !== undefined) return byLabel.value;
    throw new SnError('CHOICE_UNKNOWN', `Unknown value for ${table}.${field}`, {
      hint: `Valid labels: ${list.map((c) => c.label).join(', ')}`,
      data: { validLabels: list.map((c) => c.label) },
    });
  }

  async #fetch(table: string, field: string): Promise<readonly Choice[]> {
    const { records } = await listRecords(this.#client, 'sys_choice', {
      query: `name=${table}^element=${field}^inactive=false^ORDERBYsequence`,
      fields: ['label', 'value'],
      limit: MAX_CHOICES,
    });
    const seen = new Set<string>();
    const out: Choice[] = [];
    for (const r of records) {
      const value = typeof r['value'] === 'string' ? r['value'] : undefined;
      const label = typeof r['label'] === 'string' ? r['label'] : undefined;
      if (value === undefined || label === undefined || seen.has(value)) continue;
      seen.add(value);
      out.push({ label, value });
    }
    return out;
  }
}
