import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { catalogChoices, catalogTables, SYN } from '../../../helpers/catalog.js';
import { createItsmEnv, json, queryOf, writesOf, type ItsmEnv } from '../../../helpers/itsm.js';

let env: ItsmEnv;
beforeEach(async () => {
  env = await createItsmEnv();
  env.on(catalogTables());
  env.on(catalogChoices());
});
afterEach(async () => {
  await env.close();
});

const SC = '/api/sn_sc/servicecatalog/items';

describe('catalog_search', () => {
  it('sends the SN-SC parameters and returns slim items with the total', async () => {
    env.on(({ url }) => {
      if (url.pathname !== SC) return undefined;
      return json(
        {
          result: [
            {
              sys_id: SYN.item,
              name: 'Standard Laptop',
              short_description: 'A laptop',
              description: '<p>long html</p>',
              price: '$1,100.00',
              category: { sys_id: SYN.category, title: 'Hardware' },
              catalogs: [{ sys_id: 'x', title: 'Tech' }],
            },
          ],
        },
        { 'x-total-count': '12' },
      );
    });
    const r = await env.call('catalog_search', {
      text: 'laptop',
      catalogId: SYN.kb,
      categoryId: SYN.category,
      limit: 1,
      offset: 3,
    });
    expect(r.isError).toBe(false);
    const q = env.requests.find((x) => x.url.pathname === SC)!.url.searchParams;
    expect(Object.fromEntries(q)).toEqual({
      sysparm_text: 'laptop',
      sysparm_catalog: SYN.kb,
      sysparm_category: SYN.category,
      sysparm_limit: '1',
      sysparm_offset: '3',
    });
    expect(r.data).toMatchObject({ count: 1, total: 12, nextOffset: 4 });
    expect((r.data['records'] as unknown[])[0]).toEqual({
      sysId: SYN.item,
      name: 'Standard Laptop',
      shortDescription: 'A laptop',
      price: '$1,100.00',
      category: { sysId: SYN.category, name: 'Hardware' },
    });
  });

  it('narrows the columns with fields and rejects a bad catalog id', async () => {
    env.on(({ url }) =>
      url.pathname === SC
        ? json({ result: [{ sys_id: SYN.item, name: 'A', price: '1' }] })
        : undefined,
    );
    const r = await env.call('catalog_search', { text: 'a', fields: ['name'] });
    expect((r.data['records'] as unknown[])[0]).toEqual({ name: 'A' });
    const e = await env.error('catalog_search', { text: 'a', catalogId: 'nope' });
    expect(e['code']).toBe('VALIDATION_ERROR');
  });

  it('reports a missing catalog API as SN_API_UNAVAILABLE', async () => {
    env.on(({ url }) => (url.pathname === SC ? { status: 404, body: {} } : undefined));
    const e = await env.error('catalog_search', { text: 'a' });
    expect(e['code']).toBe('SN_API_UNAVAILABLE');
  });
});

describe('catalog_item_get', () => {
  it('returns the item with its input variables, without layout or inactive ones', async () => {
    env.on(({ url }) =>
      url.pathname === `${SC}/${SYN.item}`
        ? json({
            result: {
              sys_id: SYN.item,
              name: 'Backup',
              description: 'd',
              variables: [
                { name: 'box_start', friendly_type: 'container_start', label: 'Box' },
                {
                  name: 'what',
                  label: 'What',
                  friendly_type: 'select_box',
                  mandatory: true,
                  active: true,
                  choices: [{ label: 'Computer', value: 'Computer', price: 0 }],
                },
                { name: 'old', label: 'Old', friendly_type: 'string', active: false },
                { name: 'notes', label: 'Notes', friendly_type: 'multi_line_text', active: true },
              ],
            },
          })
        : undefined,
    );
    const r = await env.call('catalog_item_get', { itemId: SYN.item });
    const item = r.data['item'] as Record<string, unknown>;
    expect(item['variableCount']).toBe(2);
    expect(item['variables']).toEqual([
      {
        name: 'what',
        label: 'What',
        type: 'select_box',
        mandatory: true,
        choices: [{ label: 'Computer', value: 'Computer' }],
      },
      { name: 'notes', label: 'Notes', type: 'multi_line_text' },
    ]);
  });

  it('maps a missing item to NOT_FOUND', async () => {
    env.on(({ url }) =>
      url.pathname === `${SC}/${SYN.item}` ? { status: 404, body: {} } : undefined,
    );
    expect((await env.error('catalog_item_get', { itemId: SYN.item }))['code']).toBe('NOT_FOUND');
  });
});

describe('catalog_order', () => {
  it('posts quantity, variables and the resolved requester, and returns the request', async () => {
    env.on(({ method, url }) => {
      if (method === 'POST' && url.pathname === `${SC}/${SYN.item}/order_now`) {
        return json({ result: { sys_id: SYN.ritm, number: 'REQ0000001', table: 'sc_request' } });
      }
      if (url.pathname === '/api/now/table/sys_user') {
        return json({ result: [{ sys_id: SYN.user, name: 'Pat Example' }] });
      }
      return undefined;
    });
    const r = await env.call('catalog_order', {
      itemId: SYN.item,
      variables: { Additional_software_requirements: 'none' },
      quantity: 2,
      requestedFor: 'pat.example',
    });
    expect(r.isError).toBe(false);
    expect(writesOf(env)).toHaveLength(1);
    expect(writesOf(env)[0]!.body).toEqual({
      sysparm_quantity: '2',
      variables: { Additional_software_requirements: 'none' },
      sysparm_requested_for: SYN.user,
    });
    expect(r.data).toMatchObject({
      ordered: true,
      request: { sys_id: SYN.ritm, number: 'REQ0000001' },
    });
  });

  it('refuses a variable name that is not a name, before any write', async () => {
    const e = await env.error('catalog_order', {
      itemId: SYN.item,
      variables: { 'bad name': 'x' },
    });
    expect(e['code']).toBe('VALIDATION_ERROR');
    expect(writesOf(env)).toHaveLength(0);
  });

  it('passes ServiceNow rejections through (a mandatory variable is missing)', async () => {
    env.on(({ method }) =>
      method === 'POST'
        ? {
            status: 400,
            body: { error: { message: 'Mandatory variable missing' }, status: 'failure' },
          }
        : undefined,
    );
    const e = await env.error('catalog_order', { itemId: SYN.item, variables: {} });
    expect(e['code']).toBe('SN_BAD_REQUEST');
  });

  it('asks for confirmation on a production instance without ordering', async () => {
    const prod = await createItsmEnv({ environment: 'production' });
    try {
      const r = await prod.call('catalog_order', { itemId: SYN.item, variables: {} });
      expect(JSON.stringify(r.data)).toContain('confirm');
      expect(writesOf(prod)).toHaveLength(0);
    } finally {
      await prod.close();
    }
  });
});

describe('request_search', () => {
  it('builds one query: text group first, then requester and state', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/sc_req_item'
        ? json({ result: [{ number: 'RITM0000001' }] })
        : undefined,
    );
    const r = await env.call('request_search', {
      text: 'laptop',
      requestedForMe: true,
      state: 'open',
    });
    expect(r.data).toMatchObject({ table: 'sc_req_item', count: 1 });
    const search = env.requests.find((x) => x.url.pathname === '/api/now/table/sc_req_item')!;
    expect(queryOf(search.url)).toBe(
      'numberLIKElaptop^ORshort_descriptionLIKElaptop^ORcat_item.nameLIKElaptop^ORrequest.numberLIKElaptop' +
        '^requested_for=javascript:gs.getUserID()^state=1^ORDERBYDESCsys_created_on',
    );
  });

  it('resolves requestedFor and refuses an unknown state label', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/sys_user'
        ? json({ result: [{ sys_id: SYN.user, name: 'Pat' }] })
        : undefined,
    );
    env.on(({ url }) =>
      url.pathname === '/api/now/table/sc_req_item' ? json({ result: [] }) : undefined,
    );
    await env.call('request_search', { requestedFor: 'pat' });
    const search = env.requests.find((x) => x.url.pathname === '/api/now/table/sc_req_item')!;
    expect(queryOf(search.url)).toContain(`requested_for=${SYN.user}`);
    const e = await env.error('request_search', { state: 'Nope' });
    expect(e['code']).toBe('CHOICE_UNKNOWN');
  });
});

describe('request_item_get', () => {
  it('returns the item with variable values and hides masked ones', async () => {
    env.on(({ url }) => {
      if (url.pathname === `/api/now/table/sc_req_item/${SYN.ritm}`) {
        return json({ result: { sys_id: SYN.ritm, number: 'RITM0000001' } });
      }
      if (url.pathname === '/api/now/table/sc_item_option_mtom') {
        const row = (name: string, label: string, type: string, value: string, shown = value) => ({
          'sc_item_option.item_option_new.name': { value: name, display_value: name },
          'sc_item_option.item_option_new.question_text': { value: label, display_value: label },
          'sc_item_option.item_option_new.type': { value: type, display_value: type },
          'sc_item_option.value': { value, display_value: shown },
        });
        return json({
          result: [
            row('notes', 'Notes', '2', 'hello'),
            row('secret', 'Secret', '24', 'hunter2'),
            row('boss', 'Boss', '8', SYN.user, 'Pat'),
          ],
        });
      }
      return undefined;
    });
    const r = await env.call('request_item_get', { id: SYN.ritm });
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain('hunter2');
    expect(r.data['variables']).toEqual({
      count: 3,
      items: [
        { name: 'notes', label: 'Notes', value: 'hello' },
        { name: 'secret', label: 'Secret', value: '[masked]' },
        { name: 'boss', label: 'Boss', value: SYN.user, display: 'Pat' },
      ],
    });
    const mtom = env.requests.find((x) => x.url.pathname === '/api/now/table/sc_item_option_mtom')!;
    expect(queryOf(mtom.url)).toBe(`request_item=${SYN.ritm}^ORDERBYsc_item_option.order`);
  });

  it('looks a number up and reports an unknown one as NOT_FOUND', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/sc_req_item' ? json({ result: [] }) : undefined,
    );
    expect((await env.error('request_item_get', { id: 'RITM9999999' }))['code']).toBe('NOT_FOUND');
  });
});

describe('approval_list', () => {
  it("lists the caller's pending approvals by default", async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/sysapproval_approver'
        ? json({ result: [{ sys_id: SYN.approval, state: 'requested' }] })
        : undefined,
    );
    const r = await env.call('approval_list', {});
    expect(r.data).toMatchObject({ count: 1 });
    const q = env.requests.find((x) => x.url.pathname === '/api/now/table/sysapproval_approver')!;
    expect(queryOf(q.url)).toBe(
      'state=requested^approver=javascript:gs.getUserID()^ORDERBYDESCsys_created_on',
    );
  });

  it("can list everyone's approvals of one source table in another state", async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/sysapproval_approver' ? json({ result: [] }) : undefined,
    );
    await env.call('approval_list', {
      mine: false,
      state: 'Approved',
      sourceTable: 'change_request',
    });
    const q = env.requests.find((x) => x.url.pathname === '/api/now/table/sysapproval_approver')!;
    expect(queryOf(q.url)).toBe(
      'state=approved^source_table=change_request^ORDERBYDESCsys_created_on',
    );
    expect((await env.error('approval_list', { sourceTable: 'bad table' }))['code']).toBe(
      'VALIDATION_ERROR',
    );
  });
});

describe('approval_decide', () => {
  const path = `/api/now/table/sysapproval_approver/${SYN.approval}`;

  it('patches state and comments on a pending approval', async () => {
    env.on(({ method, url }) => {
      if (url.pathname !== path) return undefined;
      return method === 'GET'
        ? json({ result: { state: 'requested' } })
        : json({
            result: {
              sys_id: SYN.approval,
              state: { value: 'approved', display_value: 'Approved' },
            },
          });
    });
    const r = await env.call('approval_decide', {
      approvalId: SYN.approval,
      decision: 'approved',
      comments: 'ok',
    });
    expect(r.isError).toBe(false);
    expect(writesOf(env)[0]).toMatchObject({
      method: 'PATCH',
      body: { state: 'approved', comments: 'ok' },
    });
    expect(r.data).toMatchObject({ decided: 'approved' });
  });

  it('refuses an approval that was already decided, without writing', async () => {
    env.on(({ url }) =>
      url.pathname === path ? json({ result: { state: 'approved' } }) : undefined,
    );
    const e = await env.error('approval_decide', {
      approvalId: SYN.approval,
      decision: 'rejected',
    });
    expect(e['code']).toBe('VALIDATION_ERROR');
    expect(String(e['message'])).toContain('already approved');
    expect(writesOf(env)).toHaveLength(0);
  });

  it('maps an unknown approval to NOT_FOUND', async () => {
    env.on(({ url }) => (url.pathname === path ? { status: 404, body: {} } : undefined));
    expect(
      (await env.error('approval_decide', { approvalId: SYN.approval, decision: 'approved' }))[
        'code'
      ],
    ).toBe('NOT_FOUND');
  });
});
