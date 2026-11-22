/**
 * Synthetic answers for the catalog and knowledge tool tests: the class hierarchy of the tables
 * those tools touch (on top of `createItsmEnv`, whose built-in hierarchy covers only the ITSM
 * tables) and a few choice lists. All values are synthetic.
 */
import { json, queryOf, type Handler } from './itsm.js';

const HIERARCHY: Record<string, string> = {
  sc_req_item: 'task',
  task: '',
  sysapproval_approver: '',
  sc_item_option_mtom: '',
  kb_knowledge: '',
  kb_knowledge_base: '',
  kb_category: '',
};

export function catalogTables(): Handler {
  return ({ url }) => {
    if (url.pathname !== '/api/now/table/sys_db_object') return undefined;
    const name = /^name=(.+)$/.exec(queryOf(url))?.[1];
    if (name === undefined || !(name in HIERARCHY)) return undefined;
    return json({ result: [{ name, 'super_class.name': HIERARCHY[name] }] });
  };
}

const CHOICES: Record<string, Array<[string, string]>> = {
  'task.state': [
    ['Open', '1'],
    ['Work in Progress', '2'],
    ['Closed Complete', '3'],
  ],
  'sysapproval_approver.state': [
    ['Requested', 'requested'],
    ['Approved', 'approved'],
    ['Rejected', 'rejected'],
  ],
};

export function catalogChoices(): Handler {
  return ({ url }) => {
    if (url.pathname !== '/api/now/table/sys_choice') return undefined;
    const m = /name=([a-z_]+)\^element=([a-z_]+)\^/.exec(queryOf(url));
    const rows = CHOICES[`${m?.[1]}.${m?.[2]}`] ?? [];
    return json({ result: rows.map(([label, value]) => ({ label, value })) });
  };
}

export const SYN = {
  item: '1'.repeat(32),
  user: '2'.repeat(32),
  approval: '3'.repeat(32),
  ritm: '4'.repeat(32),
  kb: '5'.repeat(32),
  article: '6'.repeat(32),
  category: '7'.repeat(32),
};
