import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TABLES } from '@rent/airtable-client';
import worker, { type Env } from '../../src/index';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Bill = { id: string; fields: { Tenancy: string[]; Period: string; Amount: number } };

function billingFixture(overlap: boolean) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 15) });
  const config = env as Env;
  const bills: Bill[] = [];
  const calls: string[] = [];
  const unexpected: string[] = [];
  const base = 'https://api.airtable.com/v0/appTEST/';
  let reads = 0;
  let release!: () => void;
  const bothRead = new Promise<void>(resolve => { release = resolve; });

  vi.stubGlobal('fetch', async (input: RequestInfo, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const path = url.origin + url.pathname;
    if (path === base + TABLES.TENANCIES && req.method === 'GET') {
      return Response.json({ records: [{ id: 'recLease', fields: { Label: 'Demo', 'Monthly Rent': 900 } }] });
    }
    if (path === base + TABLES.CHARGES && req.method === 'GET') {
      // Snapshot each read before either caller can commit its January bill.
      const result = Response.json({ records: bills });
      calls.push('read');
      if (++reads === 2) release();
      if (overlap && reads === 1) {
        // A future single-writer guard could refuse or serialize the second call before its read.
        const timer = setTimeout(release, 1000);
        await bothRead;
        clearTimeout(timer);
      }
      return result;
    }
    if (path === base + TABLES.CHARGES && req.method === 'POST') {
      const { fields } = await req.json<Bill>();
      const bill = { id: 'recBill' + bills.length, fields };
      bills.push(bill);
      calls.push('write');
      return Response.json(bill);
    }
    if (req.url === config.DISCORD_WEBHOOK_URL && req.method === 'POST') {
      calls.push('notify');
      return new Response(null, { status: overlap ? 204 : 502 });
    }
    unexpected.push(req.method + ' ' + path);
    return new Response(null, { status: 400 });
  });

  async function scheduled() {
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now() }), config, ctx);
    await waitOnExecutionContext(ctx);
  }
  async function manual() {
    const request = new Request('https://worker.test/run', { headers: { Authorization: 'Bearer ' + config.RUN_TOKEN } });
    const response = await worker.fetch(request, config);
    expect(overlap ? [200, 409] : [200]).toContain(response.status);
  }
  return { scheduled, manual, bills, calls, unexpected };
}

const january = { Tenancy: ['recLease'], Period: '2027-01', Amount: 900 };

it('C07 B02 keeps one January rent after Discord fails and an operator reruns the job', async () => {
  const t = billingFixture(false);
  await t.scheduled();
  await t.manual();
  expect(t.unexpected).toEqual([]);
  expect(t.calls).toEqual(['read', 'write', 'notify', 'read', 'notify']);
  expect(t.bills).toMatchObject([{ fields: january }]);
});

describe('C03 concurrent cron and manual generation', () => {
  let trial: ReturnType<typeof billingFixture>;

  beforeAll(async () => {
    trial = billingFixture(true);
    await Promise.all([trial.scheduled(), trial.manual()]);
  });

  // Keep harness, routing and bill-content failures outside the expected failure.
  it('runs both handlers and issues valid January rent for the selected tenancy', () => {
    expect(trial.unexpected).toEqual([]);
    expect(trial.bills.length).toBeGreaterThan(0);
    expect(trial.bills.length).toBeLessThanOrEqual(2);
    for (const bill of trial.bills) expect(bill.fields).toMatchObject(january);
  });

  // Deferred until the generator coordinates overlapping runs. A fix must remove .fails.
  it.fails('KNOWN FAILURE: overlapping runs should issue just one bill', () => {
    console.warn('C03 known failure: simultaneous manual and scheduled runs can duplicate rent.');
    expect(trial.bills).toHaveLength(1);
  });
});
