/** Synthetic records shared by the tasks. Invented names and sys_ids only (SPEC §15.1). */
import type { Row } from '../fake/instance.js';

export const IDS = {
  caller: 'a1000000000000000000000000000001',
  tech: 'a1000000000000000000000000000002',
  serviceDesk: 'b2000000000000000000000000000001',
  network: 'b2000000000000000000000000000002',
  kbBase: 'c3000000000000000000000000000001',
} as const;

export const PEOPLE: Readonly<Record<string, readonly Row[]>> = {
  sys_user: [
    {
      sys_id: IDS.caller,
      user_name: 'jordan.blake',
      name: 'Jordan Blake',
      email: 'jordan.blake@example.com',
      active: 'true',
    },
    {
      sys_id: IDS.tech,
      user_name: 'casey.morgan',
      name: 'Casey Morgan',
      email: 'casey.morgan@example.com',
      active: 'true',
    },
  ],
  sys_user_group: [
    { sys_id: IDS.serviceDesk, name: 'Service Desk', active: 'true' },
    { sys_id: IDS.network, name: 'Network', active: 'true' },
  ],
};

/** An incident row: sys_id derived from the number so tasks can refer to it. */
export function incident(number: string, fields: Row): Row {
  return {
    sys_id: incidentId(number),
    number,
    sys_class_name: 'incident',
    active: 'true',
    state: '2',
    priority: '3',
    impact: '2',
    urgency: '2',
    caller_id: IDS.caller,
    assignment_group: IDS.serviceDesk,
    opened_at: '2026-10-28 10:00:00',
    sys_created_on: '2026-10-28 10:00:00',
    sys_updated_on: '2026-10-28 10:00:00',
    ...fields,
  };
}

export function incidentId(number: string): string {
  return `d4${number.replace(/\D/g, '').padStart(30, '0')}`;
}

export function seedWith(extra: Readonly<Record<string, readonly Row[]>>): {
  tables: Record<string, readonly Row[]>;
} {
  return { tables: { ...PEOPLE, ...extra } };
}
