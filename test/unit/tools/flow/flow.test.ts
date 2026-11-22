import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGenericEnv, json, queryOf, type GenericEnv } from '../../../helpers/generic.js';

const FLOW = 'a'.repeat(32);
const CTX = 'b'.repeat(32);

const TABLES: Record<string, string> = {
  sys_db_object: '',
  sys_dictionary: '',
  sys_hub_flow: '',
  sys_hub_trigger_instance_v2: '',
  sys_hub_action_instance_v2: '',
  sys_hub_flow_logic_instance_v2: '',
  sys_hub_sub_flow_instance_v2: '',
  sys_hub_flow_input: '',
  sys_hub_flow_output: '',
  sys_flow_context: '',
  sys_flow_log: '',
  sys_hub_action_type_definition: '',
};

let env: GenericEnv;
beforeEach(async () => {
  env = await createGenericEnv({ tables: TABLES, passwords: {}, profiles: ['developer'] });
});
afterEach(async () => {
  await env.close();
});

const pair = (value: string, display: string) => ({ value, display });
const notFound = { status: 404, body: { error: { message: 'No Record found' } } };

/** The query sent to one table, from the most recent request. */
function lastQuery(table: string): string {
  const url = [...env.requests].reverse().find((u) => u.pathname === `/api/now/table/${table}`);
  return url === undefined ? '' : queryOf(url);
}

describe('flow_list', () => {
  it('builds the query from text, active, kind and scope', async () => {
    env.on((url) =>
      url.pathname === '/api/now/table/sys_hub_flow'
        ? json({ result: [{ sys_id: FLOW, name: 'Approve' }] })
        : undefined,
    );
    const r = await env.call('flow_list', {
      text: 'approve',
      active: true,
      kind: 'subflow',
      scope: 'x_acme_app',
    });
    expect(r.isError).toBe(false);
    expect(r.data['count']).toBe(1);
    const q = lastQuery('sys_hub_flow');
    expect(q).toContain('nameLIKEapprove^ORinternal_nameLIKEapprove^ORdescriptionLIKEapprove');
    expect(q).toContain('active=true^type=subflow^sys_scope.scope=x_acme_app');
    expect(q).toContain('ORDERBYname');
  });

  it('refuses a scope that is neither a name nor a sys_id', async () => {
    const e = await env.error('flow_list', { scope: 'x acme^active=true' });
    expect(e['code']).toBe('VALIDATION_ERROR');
  });
});

describe('flow_get', () => {
  function flowTables(): void {
    env.on((url) => {
      const q = queryOf(url);
      switch (url.pathname) {
        case `/api/now/table/sys_hub_flow/${FLOW}`:
          return json({ result: { sys_id: FLOW, name: 'My flow', type: 'flow' } });
        case '/api/now/table/sys_hub_trigger_instance_v2':
          return json({
            result: [
              {
                name: 'Created',
                trigger_type: 'record_create',
                trigger_definition: pair('t', 'Created'),
              },
            ],
          });
        case '/api/now/table/sys_hub_action_instance_v2':
          return json({
            result: [
              {
                order: '3',
                ui_id: 'u3',
                parent_ui_id: 'u2',
                action_type: pair('x', 'Update Record'),
              },
            ],
          });
        case '/api/now/table/sys_hub_flow_logic_instance_v2':
          return json({
            result: [
              { order: '2', ui_id: 'u2', parent_ui_id: '', logic_definition: pair('y', 'If') },
            ],
          });
        case '/api/now/table/sys_hub_sub_flow_instance_v2':
          return json({
            result: [{ order: '1', ui_id: 'u1', parent_ui_id: '', subflow: pair('z', 'Helper') }],
          });
        case '/api/now/table/sys_hub_flow_input':
          return q === `model=${FLOW}`
            ? json({
                result: [
                  {
                    element: 'b',
                    label: 'B',
                    internal_type: pair('string', 'String'),
                    order: '2',
                    mandatory: 'true',
                  },
                  {
                    element: 'a',
                    label: 'A',
                    internal_type: pair('string', 'String'),
                    order: '1',
                    mandatory: 'false',
                  },
                ],
              })
            : undefined;
        case '/api/now/table/sys_hub_flow_output':
          return json({ result: [] });
        default:
          return undefined;
      }
    });
  }

  it('merges components into ordered steps with nesting, inputs and outputs', async () => {
    flowTables();
    const r = await env.call('flow_get', { id: FLOW });
    expect(r.isError).toBe(false);
    const steps = r.data['steps'] as Array<Record<string, unknown>>;
    expect(steps.map((s) => [s['kind'], s['name'], s['order']])).toEqual([
      ['subflow', 'Helper', 1],
      ['logic', 'If', 2],
      ['action', 'Update Record', 3],
    ]);
    expect(steps[2]?.['parentUiId']).toBe('u2');
    expect((r.data['triggers'] as unknown[]).length).toBe(1);
    expect((r.data['inputs'] as Array<{ name: string }>).map((i) => i.name)).toEqual(['a', 'b']);
    expect(r.data['outputs']).toEqual([]);
    expect(lastQuery('sys_hub_action_instance_v2')).toBe(`flow=${FLOW}`);
  });

  it('resolves an internal name to the flow sys_id', async () => {
    flowTables();
    env.on((url) =>
      url.pathname === '/api/now/table/sys_hub_flow' && queryOf(url) === 'internal_name=my_flow'
        ? json({ result: [{ sys_id: FLOW }] })
        : undefined,
    );
    const r = await env.call('flow_get', { id: 'my_flow' });
    expect(r.data['sysId']).toBe(FLOW);
  });

  it('reports NOT_FOUND for an unknown flow', async () => {
    env.on((url) =>
      url.pathname === `/api/now/table/sys_hub_flow/${FLOW}` ? notFound : undefined,
    );
    expect((await env.error('flow_get', { id: FLOW }))['code']).toBe('NOT_FOUND');
  });

  it('reports NOT_FOUND for an unknown internal name and rejects bad names', async () => {
    env.on((url) =>
      url.pathname === '/api/now/table/sys_hub_flow' ? json({ result: [] }) : undefined,
    );
    expect((await env.error('flow_get', { id: 'nope' }))['code']).toBe('NOT_FOUND');
    expect((await env.error('flow_get', { id: 'a b;c' }))['code']).toBe('VALIDATION_ERROR');
  });
});

describe('flow_execution_list', () => {
  it('filters by flow, state, errorsOnly and since', async () => {
    env.on((url) =>
      url.pathname === '/api/now/table/sys_flow_context'
        ? json({ result: [{ sys_id: CTX }] })
        : undefined,
    );
    await env.call('flow_execution_list', { flowId: FLOW, state: 'complete', since: '2026-11-01' });
    expect(lastQuery('sys_flow_context')).toBe(
      `flow=${FLOW}^state=COMPLETE^sys_created_on>=2026-11-01 00:00:00^ORDERBYDESCsys_created_on`,
    );
    await env.call('flow_execution_list', { errorsOnly: true });
    expect(lastQuery('sys_flow_context')).toBe('state=ERROR^ORDERBYDESCsys_created_on');
  });

  it('rejects a bad since, a conflicting state and a bad flow id', async () => {
    expect((await env.error('flow_execution_list', { since: 'yesterday' }))['code']).toBe(
      'VALIDATION_ERROR',
    );
    expect(
      (await env.error('flow_execution_list', { errorsOnly: true, state: 'COMPLETE' }))['code'],
    ).toBe('VALIDATION_ERROR');
    expect((await env.call('flow_execution_list', { flowId: 'x' })).isError).toBe(true);
  });
});

describe('flow_execution_get', () => {
  it('returns the execution with its log lines in order', async () => {
    env.on((url) => {
      if (url.pathname === `/api/now/table/sys_flow_context/${CTX}`) {
        return json({ result: { sys_id: CTX, name: 'F', state: 'ERROR', error_message: 'boom' } });
      }
      if (url.pathname === '/api/now/table/sys_flow_log') {
        return json({ result: [{ order: '1', level: '2', message: 'failed' }] });
      }
      return undefined;
    });
    const r = await env.call('flow_execution_get', { contextId: CTX });
    expect(r.isError).toBe(false);
    expect((r.data['execution'] as Record<string, unknown>)['error_message']).toBe('boom');
    expect(r.data['logCount']).toBe(1);
    expect(lastQuery('sys_flow_log')).toBe(`context=${CTX}^ORDERBYorder`);
  });

  it('reports NOT_FOUND and validates the id', async () => {
    env.on((url) =>
      url.pathname === `/api/now/table/sys_flow_context/${CTX}` ? notFound : undefined,
    );
    expect((await env.error('flow_execution_get', { contextId: CTX }))['code']).toBe('NOT_FOUND');
    expect((await env.call('flow_execution_get', { contextId: 'short' })).isError).toBe(true);
  });
});

describe('flow_action_list', () => {
  it('lists active action types matching the text and scope', async () => {
    env.on((url) =>
      url.pathname === '/api/now/table/sys_hub_action_type_definition'
        ? json({ result: [{ sys_id: FLOW, name: 'Create Record' }] })
        : undefined,
    );
    const r = await env.call('flow_action_list', { text: 'record', scope: 'global' });
    expect(r.data['count']).toBe(1);
    const q = lastQuery('sys_hub_action_type_definition');
    expect(q).toContain('active=true^nameLIKErecord^ORinternal_nameLIKErecord');
    expect(q).toContain('sys_scope.scope=global');
  });

  it('turns a 403 into SN_FORBIDDEN', async () => {
    env.on((url) =>
      url.pathname === '/api/now/table/sys_hub_action_type_definition'
        ? { status: 403, body: { error: { message: 'denied' } } }
        : undefined,
    );
    expect((await env.error('flow_action_list'))['code']).toBe('SN_FORBIDDEN');
  });
});
