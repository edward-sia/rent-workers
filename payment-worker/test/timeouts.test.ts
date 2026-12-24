import {comparison,type Env} from './airtable';
import { AirtableClient, worstCaseCallMs } from '@rent/airtable-client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { webhookCallback } = vi.hoisted(() => ({
  webhookCallback: vi.fn(() => async () => new Response('ok')),
}));

vi.mock('grammy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('grammy')>()),
  webhookCallback,
}));

const SECRET = 'a'.repeat(32);
const env = {
  TELEGRAM_BOT_TOKEN: 'test:bot:token',
  TELEGRAM_WEBHOOK_SECRET: SECRET,
  AIRTABLE_TOKEN: 'test-token',
  AIRTABLE_BASE_ID: 'appTEST',
  AUTHORIZED_USER_ID: '1234',
  SESSION_KV: {} as KVNamespace,
  CONFIRM_LOCK: {} as Env['CONFIRM_LOCK'],
} satisfies Env;

afterEach(() => {
  vi.restoreAllMocks();
});

it('shares a store within a Telegram update and isolates the next update', async () => {
  const { storeFor } = await import('../src/store');
  const first = {} as Parameters<typeof storeFor>[0];
  const next = {} as Parameters<typeof storeFor>[0];
  expect(storeFor(first, comparison(env))).toBe(storeFor(first, comparison(env)));
  expect(storeFor(next, comparison(env))).not.toBe(storeFor(first, comparison(env)));
});

describe('timeouts', () => {
  it('retains the conservative create and update allowances for both stores', async () => {
    const { saveDuration } = await import('../src/budget');
    expect(saveDuration(1, 0)).toBe(worstCaseCallMs('POST', { timeoutMs: 4000 }));
    expect(saveDuration(0, 1)).toBe(worstCaseCallMs('PATCH', { timeoutMs: 4000 }));
  });
  // A move-in Confirm makes up to eight Airtable calls, so grammY's 10 s default could cut it off.
  it('gives the webhook handler 50 seconds', async () => {
    const { default: worker } = await import('./index');

    const res = await worker.fetch(new Request('https://worker.test/', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET },
      body: '{}',
    }), env);

    expect(res.status).toBe(200);
    expect(webhookCallback).toHaveBeenCalledWith(
      expect.anything(),
      'cloudflare-mod',
      { timeoutMilliseconds: 50_000 },
    );
  });

  it('builds the Airtable client with a 4 second request timeout', async () => {
    const { airtableFor } = await import('./airtable');

    const client = airtableFor(env);

    expect(client).toBeInstanceOf(AirtableClient);
    expect(client).toEqual(new AirtableClient(env, { timeoutMs: 4000 }));
    expect(client).not.toEqual(new AirtableClient(env));
  });

  // The longest Confirm is a move-in with the most rent charges and a bond. If every Airtable
  // call runs to its timeout, grammY must still not give up before the writes finish.
  it('the slowest move-in Confirm fits in the webhook timeout', async () => {
    const { MOVE_IN_CONFIRM_WORST_CASE_MS, OTHER_CALLS_ALLOWANCE_MS, WEBHOOK_TIMEOUT_MS } = await import('../src/budget');

    expect(MOVE_IN_CONFIRM_WORST_CASE_MS + OTHER_CALLS_ALLOWANCE_MS).toBeLessThanOrEqual(WEBHOOK_TIMEOUT_MS);
  });
});

it('charges elapsed time, each create and each retried patch against the same update', async () => {
  const { markUpdateStart, fitsSave, boundedRead, ReadDeadlineError } = await import('../src/budget');
  const ctx = {} as import('grammy').Context;
  vi.useFakeTimers();
  try {
    markUpdateStart(ctx);
    vi.advanceTimersByTime(1000);
    expect(fitsSave(ctx, 7, 1)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(fitsSave(ctx, 7, 1)).toBe(false);
    expect(fitsSave(ctx, 0, 2)).toBe(true);
    vi.advanceTimersByTime(15_000);
    expect(fitsSave(ctx, 0, 2)).toBe(false);
    const timeout = expect(boundedRead(ctx, () => new Promise(() => {}))).rejects.toBeInstanceOf(ReadDeadlineError);
    await vi.advanceTimersByTimeAsync(26_000);
    await timeout;
  } finally {
    vi.useRealTimers();
  }
});
