import { SELF, env, fetchMock } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import worker, { type Env } from '../../src/index';

const AT_ORIGIN = 'https://api.airtable.com';
const DISCORD_ORIGIN = 'https://discord.test';
const TOKEN = 'a'.repeat(32);

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
  fetchMock.deactivate();
});

describe('fetch handler', () => {
  it('GET / returns banner', async () => {
    const res = await SELF.fetch('https://worker.test/');

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('charge-generator is running');
  });

  it('GET /health returns a non-mutating health payload', async () => {
    const res = await SELF.fetch('https://worker.test/health');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({
      ok: true,
      service: 'charge-generator',
    });
  });

  it('GET /run without bearer returns 401', async () => {
    const res = await SELF.fetch('https://worker.test/run');

    expect(res.status).toBe(401);
  });

  it('GET /run with wrong bearer returns 401', async () => {
    const res = await SELF.fetch('https://worker.test/run', {
      headers: { Authorization: 'Bearer wrong' },
    });

    expect(res.status).toBe(401);
  });

  it('authenticated manual generation also uses the dated rate when configured', async () => {
    const now = new Date();
    const due = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    const table = 'tbl12345678901234';
    const api = fetchMock.get(AT_ORIGIN);
    api.intercept({ path: /tblvVmo12VikITRH6/ }).reply(200, {
      records: [{ id: 'recT', fields: { Label: 'Example', 'Monthly Rent': 900 } }],
    });
    api.intercept({ path: /tblNCw6ZxspNxiKCu/ }).reply(200, { records: [] });
    api.intercept({ path: new RegExp(table) }).reply(200, { records: [{
      id: 'recChange', createdTime: '2026-01-01T00:00:00.000Z',
      fields: { Tenancy: ['recT'], Type: 'Ongoing', 'Effective Date': due, 'Previous Amount': 900, 'New Amount': 950 },
    }] });
    api.intercept({ path: /tblNCw6ZxspNxiKCu/, method: 'POST', body: /"Amount":950/ })
      .reply(200, { id: 'recBill', fields: { Label: 'Example' } });
    fetchMock.get(DISCORD_ORIGIN).intercept({ path: '/webhook', method: 'POST' }).reply(204);
    const request = new Request('https://worker.test/run', { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect((await worker.fetch(request, { ...env as Env, RENT_CHANGES_TABLE_ID: table })).status).toBe(200);
  });

  it('GET /run with correct bearer triggers generateCharges', async () => {
    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: /\/v0\/appTEST\/.*/ })
      .reply(200, { records: [] })
      .times(2);
    fetchMock
      .get(DISCORD_ORIGIN)
      .intercept({ path: '/webhook', method: 'POST' })
      .reply(204);

    const res = await SELF.fetch('https://worker.test/run', {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('Done — check Discord');
  });
});
