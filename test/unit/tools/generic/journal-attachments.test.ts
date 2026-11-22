import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGenericEnv, json, queryOf, type GenericEnv } from '../../../helpers/generic.js';

const ID = 'e'.repeat(32);
const ATT = 'f'.repeat(32);
let env: GenericEnv;
beforeEach(async () => {
  env = await createGenericEnv();
});
afterEach(async () => {
  await env.close();
});

describe('journal_list', () => {
  const rows = [
    {
      element: 'work_notes',
      value: 'second note',
      sys_created_by: 'agent.one',
      sys_created_on: '2026-01-02 10:00:00',
    },
    {
      element: 'comments',
      value: 'first comment',
      sys_created_by: 'caller.two',
      sys_created_on: '2026-01-01 09:00:00',
    },
  ];

  it('lists entries newest first from sys_journal_field', async () => {
    env.on((u) =>
      u.pathname === '/api/now/table/sys_journal_field'
        ? json({ result: rows }, { 'x-total-count': '2' })
        : undefined,
    );
    const r = await env.call('journal_list', { table: 'incident', sysId: ID });
    expect(r.data).toMatchObject({ table: 'incident', sysId: ID, count: 2, total: 2 });
    expect(r.data['entries']).toEqual([
      {
        type: 'work_notes',
        value: 'second note',
        createdBy: 'agent.one',
        createdOn: '2026-01-02 10:00:00',
      },
      {
        type: 'comments',
        value: 'first comment',
        createdBy: 'caller.two',
        createdOn: '2026-01-01 09:00:00',
      },
    ]);
    const call = env.requests.find((u) => u.pathname === '/api/now/table/sys_journal_field');
    expect(queryOf(call as URL)).toBe(
      `name=incident^element_id=${ID}^elementINcomments,work_notes^ORDERBYDESCsys_created_on`,
    );
  });

  it('filters by type, pages, and cuts long entries', async () => {
    env.on((u) =>
      u.pathname === '/api/now/table/sys_journal_field'
        ? json({ result: [{ ...rows[0], value: 'n'.repeat(5000) }] }, { 'x-total-count': '9' })
        : undefined,
    );
    const r = await env.call('journal_list', {
      table: 'incident',
      sysId: ID,
      type: 'work_notes',
      limit: 1,
      offset: 3,
    });
    expect(r.data['nextOffset']).toBe(4);
    expect((r.data['entries'] as Array<{ value: string }>)[0]?.value).toMatch(
      /…\[truncated 1000 chars\]$/,
    );
    const call = env.requests.find((u) => u.pathname === '/api/now/table/sys_journal_field');
    expect(queryOf(call as URL)).toContain('elementINwork_notes');
    expect(call?.searchParams.get('sysparm_offset')).toBe('3');
  });

  it('maps a read the identity may not do to SN_FORBIDDEN', async () => {
    env.on((u) =>
      u.pathname === '/api/now/table/sys_journal_field'
        ? { status: 403, body: { error: { message: 'User Not Authorized' } } }
        : undefined,
    );
    const e = await env.error('journal_list', { table: 'incident', sysId: ID });
    expect(e['code']).toBe('SN_FORBIDDEN');
  });
});

const attRow = {
  sys_id: ATT,
  file_name: 'notes.txt',
  content_type: 'text/plain',
  size_bytes: '11',
  table_name: 'incident',
  table_sys_id: ID,
  sys_created_on: '2026-01-01 09:00:00',
  sys_created_by: 'agent.one',
  download_link: 'https://example1.service-now.com/api/now/attachment/x/file',
};

describe('attachment_list', () => {
  it('lists metadata (not content) for a record', async () => {
    env.on((u) =>
      u.pathname === '/api/now/attachment'
        ? json({ result: [attRow] }, { 'x-total-count': '1' })
        : undefined,
    );
    const r = await env.call('attachment_list', {
      table: 'incident',
      sysId: ID,
      fileName: 'notes.txt',
    });
    expect(r.data).toMatchObject({ count: 1, total: 1 });
    expect(r.data['attachments']).toEqual([
      {
        sysId: ATT,
        fileName: 'notes.txt',
        contentType: 'text/plain',
        sizeBytes: 11,
        table: 'incident',
        tableSysId: ID,
        createdOn: '2026-01-01 09:00:00',
        createdBy: 'agent.one',
      },
    ]);
    const call = env.requests.find((u) => u.pathname === '/api/now/attachment');
    expect(call?.searchParams.get('sysparm_query')).toBe(
      `table_name=incident^table_sys_id=${ID}^file_name=notes.txt`,
    );
  });

  it('needs a table when a sys_id is given', async () => {
    const e = await env.error('attachment_list', { sysId: ID });
    expect(e['code']).toBe('VALIDATION_ERROR');
  });

  it('rejects a file name that would split the query', async () => {
    const e = await env.error('attachment_list', { fileName: 'a^b' });
    expect(e['code']).toBe('VALIDATION_ERROR');
  });

  it('pages when more attachments remain', async () => {
    env.on((u) =>
      u.pathname === '/api/now/attachment'
        ? json({ result: [attRow] }, { 'x-total-count': '5' })
        : undefined,
    );
    const r = await env.call('attachment_list', { limit: 1 });
    expect(r.data['nextOffset']).toBe(1);
  });
});

describe('attachment_download', () => {
  function serve(size: string, contentType: string, bytes: Buffer): void {
    env.on((u) =>
      u.pathname === `/api/now/attachment/${ATT}`
        ? json({ result: { ...attRow, size_bytes: size, content_type: contentType } })
        : undefined,
    );
    env.on((u) =>
      u.pathname === `/api/now/attachment/${ATT}/file`
        ? { raw: bytes, headers: { 'content-type': contentType } }
        : undefined,
    );
  }

  it('returns text content for a text type', async () => {
    serve('11', 'text/plain', Buffer.from('hello world'));
    const r = await env.call('attachment_download', { attachmentId: ATT });
    expect(r.data).toMatchObject({
      attachmentId: ATT,
      fileName: 'notes.txt',
      contentType: 'text/plain',
      sizeBytes: 11,
      encoding: 'text',
      content: 'hello world',
    });
  });

  it('returns base64 for binary types, or when asked', async () => {
    const bytes = Buffer.from([0, 1, 2, 250]);
    serve('4', 'application/octet-stream', bytes);
    const binary = await env.call('attachment_download', { attachmentId: ATT });
    expect(binary.data).toMatchObject({ encoding: 'base64', content: bytes.toString('base64') });
    serve('11', 'text/plain', Buffer.from('hello world'));
    const asked = await env.call('attachment_download', { attachmentId: ATT, as: 'base64' });
    expect(asked.data['content']).toBe(Buffer.from('hello world').toString('base64'));
  });

  it('refuses invalid UTF-8 as text', async () => {
    serve('2', 'text/plain', Buffer.from([0xff, 0xfe]));
    const e = await env.error('attachment_download', { attachmentId: ATT });
    expect(e['code']).toBe('VALIDATION_ERROR');
  });

  it('refuses a file over maxBytes without downloading it (RESULT_TOO_LARGE)', async () => {
    serve('2000000', 'text/plain', Buffer.from('x'));
    const e = await env.error('attachment_download', { attachmentId: ATT });
    expect(e['code']).toBe('RESULT_TOO_LARGE');
    expect(env.requests.some((u) => u.pathname.endsWith('/file'))).toBe(false);
  });

  it('defaults maxBytes to 262144 (256 KiB)', async () => {
    serve('262145', 'text/plain', Buffer.from('x'));
    const e = await env.error('attachment_download', { attachmentId: ATT });
    expect(e['code']).toBe('RESULT_TOO_LARGE');
    expect(String(e['message'])).toContain('maxBytes is 262144');
    expect(env.requests.some((u) => u.pathname.endsWith('/file'))).toBe(false);
  });

  it('explains when the content fits maxBytes but not limits.maxResultBytes', async () => {
    serve('300000', 'text/plain', Buffer.alloc(300_000, 0x61));
    const e = await env.error('attachment_download', { attachmentId: ATT, maxBytes: 1_000_000 });
    expect(e['code']).toBe('RESULT_TOO_LARGE');
    expect(String(e['hint'])).toContain('maxResultBytes');
  });

  it('answers NOT_FOUND for an unknown attachment', async () => {
    env.on((u) =>
      u.pathname === `/api/now/attachment/${ATT}`
        ? { status: 404, body: { error: { message: 'No Record found' } } }
        : undefined,
    );
    const e = await env.error('attachment_download', { attachmentId: ATT });
    expect(e['code']).toBe('NOT_FOUND');
  });
});
