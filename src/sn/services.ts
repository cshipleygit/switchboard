/**
 * Per-instance helpers that keep caches: the table classifier (class hierarchy, password
 * fields) and the choice cache. Built lazily for a client and shared by every tool, so each
 * cache fills once per instance. Tools reach them through `servicesFor(await instance.client())`.
 */
import { TableClassifier } from '../permissions/classifier.js';
import type { SnClient } from './client.js';
import { ChoiceCache } from './choices.js';

export interface InstanceServices {
  readonly classifier: TableClassifier;
  /** Choices inherit along the class hierarchy (an `incident` field can use `task` choices). */
  readonly choices: ChoiceCache;
}

const services = new WeakMap<SnClient, InstanceServices>();

export function servicesFor(client: SnClient): InstanceServices {
  const hit = services.get(client);
  if (hit !== undefined) return hit;
  const classifier = new TableClassifier(client);
  const created: InstanceServices = {
    classifier,
    choices: new ChoiceCache(client, { ancestors: (table) => classifier.hierarchy(table) }),
  };
  services.set(client, created);
  return created;
}
