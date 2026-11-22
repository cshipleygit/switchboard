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

const KM = '/api/sn_km_api/knowledge/articles';
const KB_TABLE = '/api/now/table/kb_knowledge';
const MISSING_API = {
  status: 400,
  body: { error: { message: 'Requested URI does not represent any resource', detail: null } },
};

/** The KM API is absent, as on the owner PDI. */
function kmMissing(): void {
  env.on(({ url }) => (url.pathname.startsWith(KM) ? MISSING_API : undefined));
}

describe('kb_search', () => {
  it('uses the Knowledge REST API when it exists', async () => {
    env.on(({ url }) =>
      url.pathname === KM
        ? json({
            result: { meta: { count: 1 }, articles: [{ number: 'KB0000001', title: 'VPN' }] },
          })
        : undefined,
    );
    env.on(({ url }) =>
      url.pathname === '/api/now/table/kb_knowledge_base'
        ? json({ result: [{ sys_id: SYN.kb, title: 'IT' }] })
        : undefined,
    );
    const r = await env.call('kb_search', { text: 'vpn', kbId: 'IT', language: 'en', limit: 5 });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ source: 'km_api', count: 1 });
    expect(r.data['fallback']).toBeUndefined();
    const q = env.requests.find((x) => x.url.pathname === KM)!.url.searchParams;
    expect(Object.fromEntries(q)).toEqual({ query: 'vpn', kb: SYN.kb, language: 'en', limit: '5' });
  });

  it('falls back to published kb_knowledge rows when the API is missing, and says so', async () => {
    kmMissing();
    env.on(({ url }) =>
      url.pathname === KB_TABLE ? json({ result: [{ number: 'KB0000001' }] }) : undefined,
    );
    const r = await env.call('kb_search', { text: 'vpn', kbId: SYN.kb, language: 'en' });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      source: 'table',
      table: 'kb_knowledge',
      count: 1,
      fallback: { reason: 'SN_API_UNAVAILABLE' },
    });
    const search = env.requests.find((x) => x.url.pathname === KB_TABLE)!;
    expect(queryOf(search.url)).toBe(
      'short_descriptionLIKEvpn^ORtextLIKEvpn^workflow_state=published' +
        `^kb_knowledge_base=${SYN.kb}^language=en^ORDERBYDESCsys_updated_on`,
    );
  });

  it('stops trying the API after it was found missing', async () => {
    kmMissing();
    env.on(({ url }) => (url.pathname === KB_TABLE ? json({ result: [] }) : undefined));
    await env.call('kb_search', { text: 'a' });
    await env.call('kb_search', { text: 'b' });
    expect(env.requests.filter((x) => x.url.pathname === KM)).toHaveLength(1);
  });

  it('also falls back when the API rejects the request with another 400', async () => {
    env.on(({ url }) =>
      url.pathname === KM
        ? { status: 400, body: { error: { message: 'Bad parameter' } } }
        : undefined,
    );
    env.on(({ url }) => (url.pathname === KB_TABLE ? json({ result: [] }) : undefined));
    const r = await env.call('kb_search', { text: 'a' });
    expect(r.data).toMatchObject({ source: 'table', fallback: { reason: 'SN_BAD_REQUEST' } });
  });

  it('does not hide a 403 behind the fallback, and checks the language code', async () => {
    env.on(({ url }) => (url.pathname === KM ? { status: 403, body: {} } : undefined));
    expect((await env.error('kb_search', { text: 'a' }))['code']).toBe('SN_FORBIDDEN');
    expect((await env.error('kb_search', { text: 'a', language: 'English' }))['code']).toBe(
      'VALIDATION_ERROR',
    );
  });
});

describe('kb_article_get', () => {
  it('reads the table when the API is missing, with the whole text', async () => {
    kmMissing();
    env.on(({ url }) => {
      if (url.pathname === KB_TABLE && queryOf(url) === 'number=KB0000001') {
        return json({ result: [{ sys_id: SYN.article }] });
      }
      if (url.pathname === `${KB_TABLE}/${SYN.article}`) {
        return json({
          result: { sys_id: SYN.article, number: 'KB0000001', text: `<p>${'x'.repeat(6000)}</p>` },
        });
      }
      return undefined;
    });
    const r = await env.call('kb_article_get', { id: 'KB0000001' });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ source: 'table', fallback: { reason: 'SN_API_UNAVAILABLE' } });
    const article = r.data['article'] as Record<string, unknown>;
    expect(String(article['text'])).toHaveLength(6007); // not cut at maxFieldChars
    expect(article['textTruncated']).toBeUndefined();
  });

  it('cuts the text when the result would exceed maxResultBytes', async () => {
    kmMissing();
    env.on(({ url }) =>
      url.pathname === `${KB_TABLE}/${SYN.article}`
        ? json({ result: { sys_id: SYN.article, text: 'y'.repeat(400_000) } })
        : undefined,
    );
    const r = await env.call('kb_article_get', { id: SYN.article });
    const article = r.data['article'] as Record<string, unknown>;
    expect(article['textTruncated']).toBe(true);
    expect(String(article['text'])).toContain('…[truncated');
    expect(r.text.length).toBeLessThan(270_000);
  });

  it('uses the API answer when it exists', async () => {
    env.on(({ url }) =>
      url.pathname === `${KM}/${SYN.article}`
        ? json({ result: { number: 'KB0000001', text: '<p>hi</p>' } })
        : undefined,
    );
    const r = await env.call('kb_article_get', { id: SYN.article });
    expect(r.data).toMatchObject({
      source: 'km_api',
      article: { number: 'KB0000001', text: '<p>hi</p>' },
    });
  });

  it('maps an unknown article to NOT_FOUND', async () => {
    env.on(({ url }) => (url.pathname === KB_TABLE ? json({ result: [] }) : undefined));
    expect((await env.error('kb_article_get', { id: 'KB9999999' }))['code']).toBe('NOT_FOUND');
  });
});

describe('kb_list_bases', () => {
  it('filters on title or description and sorts by title', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/kb_knowledge_base'
        ? json({ result: [{ sys_id: SYN.kb, title: 'IT' }] })
        : undefined,
    );
    const r = await env.call('kb_list_bases', { text: 'it' });
    expect(r.data).toMatchObject({ table: 'kb_knowledge_base', count: 1 });
    const q = env.requests.find((x) => x.url.pathname === '/api/now/table/kb_knowledge_base')!;
    expect(queryOf(q.url)).toBe('titleLIKEit^ORdescriptionLIKEit^ORDERBYtitle');
  });
});

describe('kb_article_create', () => {
  function references(): void {
    env.on(({ url }) => {
      if (url.pathname === '/api/now/table/kb_knowledge_base') {
        return json({ result: [{ sys_id: SYN.kb, title: 'IT' }] });
      }
      if (url.pathname === '/api/now/table/kb_category') {
        return json({ result: [{ sys_id: SYN.category, label: 'News' }] });
      }
      return undefined;
    });
  }

  it('creates a draft: references resolved, no workflow_state sent', async () => {
    references();
    env.on(({ method }) =>
      method === 'POST'
        ? json({
            result: {
              sys_id: SYN.article,
              number: 'KB0000009',
              workflow_state: { value: 'draft', display_value: 'Draft' },
            },
          })
        : undefined,
    );
    const r = await env.call('kb_article_create', {
      kbId: 'IT',
      shortDescription: 'How to X',
      text: '<p>steps</p>',
      category: 'News',
      fields: { valid_to: '2027-01-01' },
    });
    expect(r.isError).toBe(false);
    expect(writesOf(env)).toHaveLength(1);
    expect(writesOf(env)[0]!.body).toEqual({
      valid_to: '2027-01-01',
      kb_knowledge_base: SYN.kb,
      kb_category: SYN.category,
      short_description: 'How to X',
      text: '<p>steps</p>',
    });
    expect(r.data).toMatchObject({ created: true, record: { number: 'KB0000009' } });
  });

  it('refuses workflow_state, system fields and password fields before writing', async () => {
    references();
    const base = { kbId: 'IT', shortDescription: 'x', text: 'y' };
    expect(
      (await env.error('kb_article_create', { ...base, fields: { workflow_state: 'published' } }))[
        'code'
      ],
    ).toBe('VALIDATION_ERROR');
    expect(
      (await env.error('kb_article_create', { ...base, fields: { sys_created_by: 'x' } }))['code'],
    ).toBe('FIELD_FORBIDDEN');
    expect(
      (await env.error('kb_article_create', { ...base, fields: { u_secret: 'x' } }))['code'],
    ).toBe('FIELD_FORBIDDEN');
    expect(writesOf(env)).toHaveLength(0);
  });

  it('refuses an unknown knowledge base', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/kb_knowledge_base' ? json({ result: [] }) : undefined,
    );
    const e = await env.error('kb_article_create', {
      kbId: 'Nope',
      shortDescription: 'x',
      text: 'y',
    });
    expect(e['code']).toBe('REFERENCE_NOT_FOUND');
    expect(writesOf(env)).toHaveLength(0);
  });
});

describe('kb_article_update', () => {
  it('patches the named fields on an article found by number', async () => {
    env.on(({ method, url }) => {
      if (method === 'GET' && url.pathname === KB_TABLE)
        return json({ result: [{ sys_id: SYN.article }] });
      if (method === 'PATCH' && url.pathname === `${KB_TABLE}/${SYN.article}`) {
        return json({ result: { sys_id: SYN.article, short_description: 'New' } });
      }
      return undefined;
    });
    const r = await env.call('kb_article_update', {
      id: 'KB0000001',
      fields: { short_description: 'New' },
    });
    expect(r.isError).toBe(false);
    expect(writesOf(env)[0]).toMatchObject({ method: 'PATCH', body: { short_description: 'New' } });
    expect(r.data).toMatchObject({ updated: true });
  });

  it('refuses an empty field map and a password field', async () => {
    expect((await env.error('kb_article_update', { id: SYN.article, fields: {} }))['code']).toBe(
      'VALIDATION_ERROR',
    );
    expect(
      (await env.error('kb_article_update', { id: SYN.article, fields: { u_secret: 'x' } }))[
        'code'
      ],
    ).toBe('FIELD_FORBIDDEN');
    expect(writesOf(env)).toHaveLength(0);
  });
});
