import { SELF, fetchMock } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index';
import { billingEnv, insert, migrate, runManually, snapshot, stored } from './d1-billing';

const DISCORD_ORIGIN = 'https://discord.test';
const NOW = new Date(Date.UTC(2026, 11, 15));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  fetchMock.activate();
  fetchMock.disableNetConnect();
  await migrate();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  fetchMock.assertNoPendingInterceptors();
  fetchMock.deactivate();
});

function mockDiscord() {
  fetchMock.get(DISCORD_ORIGIN).intercept({ path: '/webhook', method: 'POST' }).reply(204);
}

async function expectRunRefused(headers: Record<string, string>) {
  await insert('tenancies', { id: 'recT', label: 'Example', monthly_cents: 90000 });
  const before = await snapshot();
  const config = billingEnv(NOW);
  const rentalStore = vi.fn(config.rentalStore!);
  const network = vi.spyOn(globalThis, 'fetch');

  const res = await worker.fetch(new Request('https://worker.test/run', { headers }), { ...config, rentalStore });

  expect(res.status).toBe(401);
  expect(await res.text()).toBe('Unauthorized');
  expect(rentalStore).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
  expect(await snapshot()).toEqual(before);
}

describe('fetch handler', () => {
  it('GET / returns banner', async () => {
    const res = await SELF.fetch('https://worker.test/');

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('charge-generator is running');
  });

  it('GET /health returns a non-mutating health payload', async () => {
    await insert('tenancies', { id: 'recT', label: 'Example', monthly_cents: 90000 });
    const before = await snapshot();

    const res = await worker.fetch(new Request('https://worker.test/health'), billingEnv(NOW));

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({
      ok: true,
      service: 'charge-generator',
    });
    expect(await snapshot()).toEqual(before);
  });

  it('GET /run without bearer returns 401', async () => {
    await expectRunRefused({});
  });

  it.each([
    ['wrong bearer', 'Bearer wrong'],
    ['wrong bearer of the right length', `Bearer ${'b'.repeat(32)}`],
  ])('GET /run with %s returns 401', async (_, authorization) => {
    await expectRunRefused({ Authorization: authorization });
  });

  it('authenticated manual generation also uses the dated rate', async () => {
    await insert('tenancies', { id: 'recT', label: 'Example', monthly_cents: 90000 });
    await insert('rent_changes', {
      id: 'recChange',
      tenancy_id: 'recT',
      kind: 'Ongoing',
      effective_date: '2027-01-01',
      previous_cents: 90000,
      new_cents: 95000,
      created_at: '2026-01-01T00:00:00.000Z',
    });
    mockDiscord();

    expect((await runManually(NOW)).status).toBe(200);

    expect(await stored('charges')).toEqual([
      expect.objectContaining({
        tenancy_id: 'recT',
        label: 'Example 2027-01 Rent',
        kind: 'Rent',
        period: '2027-01',
        due_date: '2027-01-01',
        amount_cents: 95000,
        paid_cents: 0,
      }),
    ]);
  });

  it('GET /run with correct bearer triggers generateCharges', async () => {
    await insert('tenancies', { id: 'recT', label: 'Example', monthly_cents: 90000 });
    mockDiscord();

    const res = await runManually(NOW);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('Done — check Discord');
    expect(await stored('charges')).toEqual([
      expect.objectContaining({
        tenancy_id: 'recT',
        kind: 'Rent',
        period: '2027-01',
        due_date: '2027-01-01',
        amount_cents: 90000,
      }),
    ]);
  });
});
