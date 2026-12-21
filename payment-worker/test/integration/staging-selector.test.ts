import { env } from 'cloudflare:test';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { admission, selector, type Staging } from '@rent/database/selection';
import staging from '../../src/staging';
import { tagButton } from '../../src/session';
import production from '../../src/index';
import { testEnv, SECRET, messageUpdate, callbackUpdate } from './helpers';

const release = 'a'.repeat(40);
const manifest = 'b'.repeat(64);
const config = {
  ...testEnv,
  RENT_BOT_URL: 'https://payment-bot-staging.demo.workers.dev',
  AIRTABLE_BASE_ID: 'appzRYFa1yW5pQDEW',
  RENT_SELECTOR: (env as unknown as { TEST_SELECTOR: Staging['RENT_SELECTOR'] }).TEST_SELECTOR,
  RENT_DB: (env as unknown as { LOCAL_RENT: D1Database }).LOCAL_RENT,
  RENT_RELEASE: release,
  RENT_D1_ID: '12345678-1234-4123-8123-123456789abc',
  RENT_MANIFEST: manifest,
  RENT_CONTROL_TOKEN: 'c'.repeat(40),
  APP_VERSION: { id: 'bot-version' },
};
const url = 'https://payment-bot-staging.demo.workers.dev';
const coordinator = () => selector(config);
const control = (action: string, generation: number, backend?: string) =>
  coordinator().command({ action, generation, backend, release });
const begin = (id: number) => coordinator().command({ action: 'begin', role: 'bot', release, update: id });
const status = () => coordinator().command({ action: 'status' });
const finish = (token: string, uncertain = false) =>
  coordinator().command({ action: 'finish', token, uncertain });
async function open() {
  await control('init', 0);
  await control('resume', 1);
}
async function switchTo(backend: string) {
  const { generation } = await status();
  await control('pause', generation);
  const paused = await status();
  const selected = await control('select', paused.generation, backend);
  await control('resume', selected.generation);
}
afterEach(() => vi.unstubAllGlobals());

describe('staging coordinator', () => {
  it('T01–T03 opens explicitly on A, isolates B and returns to a new generation of A', async () => {
    await expect(begin(0)).rejects.toThrow();
    await open();
    for (const [i, backend] of ['airtable', 'd1', 'airtable'].entries()) {
      if (i) await switchTo(backend);
      const ticket = await begin(10 + i);
      expect(ticket.backend).toBe(backend);
      expect(ticket.generation).toBeGreaterThan(i);
      await finish(ticket.token!);
    }
    expect((await begin(10)).duplicate).toBe(true);
  });

  it('T04 T11 refuses an invalid backend and serializes concurrent switches and admissions', async () => {
    await open();
    const pause = await control('pause', 1);
    await expect(begin(5)).rejects.toThrow();
    await expect(control('select', pause.generation, 'typo')).rejects.toThrow();
    const results = await Promise.allSettled(
      ['airtable', 'd1'].map((b) => control('select', pause.generation, b)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await status()).paused).toBe(true);
  });

  it('T07 M07 keeps an unfinished or uncertain claim through pause and a new stub', async () => {
    await open();
    const ticket = await begin(20);
    const pause = await control('pause', 1);
    await expect(control('select', pause.generation, 'd1')).rejects.toThrow();
    await expect(finish('wrong')).rejects.toThrow();
    await finish(ticket.token!, true);
    const blocked = await status();
    expect(blocked).toMatchObject({ paused: true, active: 1, uncertain: 1 });
    await expect(control('resume', blocked.generation)).rejects.toThrow();
    await expect(control('select', blocked.generation, 'd1')).rejects.toThrow();
  });

  it('T08 T10 rejects overlapping generators and a mismatched release', async () => {
    await open();
    const billing = { action: 'begin', role: 'billing', release } as const;
    const ticket = await coordinator().command(billing);
    await expect(coordinator().command(billing)).rejects.toThrow();
    await expect(
      coordinator().command({ ...billing, role: 'bot', release: 'x', update: 6 }),
    ).rejects.toThrow();
    await finish(ticket.token!);
    expect((await status()).active).toBe(0);
  });

  it('M07 blocks after a lost operation response until an operator inspects it', async () => {
    await open();
    await expect(
      admission(config, 'billing', async () => {
        throw Error('unconfirmed');
      }),
    ).rejects.toThrow();
    expect(await status()).toMatchObject({ active: 1, paused: true, uncertain: 1 });
  });
});

function webhook(body: object) {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify(body),
  });
}
const messages: any[] = [];
function telegram() {
  messages.length = 0;
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).hostname !== 'api.telegram.org') throw Error('unexpected provider');
    messages.push(await request.json());
    return Response.json({ ok: true, result: { message_id: 10 } });
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

it('T04 T05 T12 fails closed on missing control, unavailable B or production injection', async () => {
  const calls = telegram();
  const request = () => webhook(messageUpdate(1, '/pay'));
  expect((await staging.fetch(request(), { ...config, RENT_SELECTOR: undefined } as any)).status).toBe(503);
  expect((await production.fetch(request(), config)).status).toBe(503);
  await open();
  await switchTo('d1');
  expect((await staging.fetch(request(), config)).status).toBe(503);
  expect(calls).not.toHaveBeenCalled();
});

it('T06 T09 rejects stale reviews, entry buttons, handoffs and delayed text after A B A', async () => {
  const calls = telegram();
  await open();
  const before = await status();
  await switchTo('d1');
  await switchTo('airtable');
  const current = await status();
  const key = 'session:' + current.generation + ':1234';
  const saved = JSON.stringify({ flow: 'pay', step: 'enter_amount' });
  await config.SESSION_KV.put(key, saved);
  let id = 100;
  for (const data of [
    'tenancy:rec1',
    'mi:r:rec1',
    'pf:0123456789ab:0',
    'confirm:yes:123456789abc',
    'mo:t:rec1',
    'confirm:no',
  ]) {
    const r = await staging.fetch(webhook(callbackUpdate(id++, tagButton(before.generation, data))), config);
    expect(r.status).toBe(200);
  }
  await staging.fetch(webhook(messageUpdate(id++, '123')), config);
  expect(await config.SESSION_KV.get(key)).toBe(saved);
  expect(
    calls.mock.calls.every(
      ([input]) =>
        String(input).includes('telegram') || (input instanceof Request && input.url.includes('telegram')),
    ),
  ).toBe(true);
  expect(messages.filter((m) => /expired/i.test(m.text))).toHaveLength(7);
  expect(() => tagButton(123, '東'.repeat(22))).toThrow();
});

it('M09 protects status and mutations, hides configuration and validates the Telegram user before admission', async () => {
  const fetcher = telegram();
  const endpoint = url + '/__rental';
  expect((await staging.fetch(new Request(endpoint), config)).status).toBe(401);
  expect((await production.fetch(new Request(endpoint), testEnv)).status).toBe(404);
  const headers = { Authorization: 'Bearer ' + config.RENT_CONTROL_TOKEN };
  const read = await staging.fetch(new Request(endpoint, { headers }), config);
  expect(read.status).toBe(200);
  expect(await read.text()).not.toContain(config.RENT_CONTROL_TOKEN);
  expect(
    (
      await staging.fetch(
        new Request(endpoint, { headers, method: 'POST', body: '{"action":"begin"}' }),
        config,
      )
    ).ok,
  ).toBe(false);
  expect(await (await staging.fetch(new Request(url + '/health'), config)).json()).toEqual({
    ok: true,
    service: 'payment-bot',
  });
  expect((await staging.fetch(webhook(messageUpdate(10, '/pay', 777)), config)).status).toBe(200);
  expect(fetcher).not.toHaveBeenCalled();
  expect((await status()).active).toBe(0);
});

it('M07 reserves a paused pair for deployment and refuses a stale release', async () => {
  await open();
  const next = 'd'.repeat(40);
  const reserve = { action: 'reserve', generation: 1, release: next };
  await expect(coordinator().command(reserve)).rejects.toThrow();
  await control('pause', 1);
  await coordinator().command(reserve);
  await expect(control('resume', 1)).rejects.toThrow();
  await expect(control('select', 1, 'd1')).rejects.toThrow();
  await expect(control('complete', 1)).rejects.toThrow();
  const state = await coordinator().command({ action: 'complete', generation: 1, release: next });
  expect(state).toMatchObject({ release: next, paused: true, generation: 1, backend: 'airtable' });
  await expect(control('resume', 1)).rejects.toThrow();
});

it('T07 requires an exact paused claim to resolve an inspected operation', async () => {
  await open();
  const claim = await begin(7);
  await finish(claim.token!, true);
  await expect(
    coordinator().command({ action: 'resolve', generation: 1, token: 'not-the-ticket' }),
  ).rejects.toThrow();
  await coordinator().command({ action: 'resolve', generation: 1, token: claim.token });
  expect(await status()).toMatchObject({ paused: true, active: 0 });
});

it('T04 rejects a missing selector even for an authenticated staging control', async () => {
  const headers = { authorization: 'Bearer ' + config.RENT_CONTROL_TOKEN };
  const result = await staging.fetch(new Request(url + '/__rental', { headers }), {
    ...config,
    RENT_SELECTOR: undefined,
  } as any);
  expect(result.status).toBe(503);
});

it('M07 acknowledges duplicate deliveries and expires new input while paused without booking work', async () => {
  const calls = telegram();
  await open();
  const claim = await begin(10);
  await finish(claim.token!, true);
  expect((await staging.fetch(webhook(messageUpdate(10, '/pay')), config)).status).toBe(200);
  expect(calls).not.toHaveBeenCalled();
  expect((await staging.fetch(webhook(messageUpdate(11, '/pay')), config)).status).toBe(200);
  expect(messages[0].text).toMatch(/paused/i);
  expect(await status()).toMatchObject({ active: 1, paused: true });
  await coordinator().command({ action: 'resolve', generation: 1, token: claim.token });
  await control('resume', 1);
  expect((await begin(11)).duplicate).toBe(true);
});

it('T09 T10 cannot replace B in an active generation or accept its buttons on another dataset', async () => {
  await open();
  await switchTo('d1');
  const replacement = { ...config, RENT_D1_ID: '98765432-1234-4123-8123-123456789abc' };
  const incoming = selector(replacement);
  await expect(incoming.command({ action: 'begin', role: 'bot', release, update: 42 })).rejects.toThrow();
  await control('pause', 2);
  await control('reserve', 2);
  await expect(incoming.command({ action: 'complete', generation: 2, release })).rejects.toThrow();
  expect(await status()).toMatchObject({ generation: 2, backend: 'd1', paused: true });
  await control('complete', 2);
  await control('select', 2, 'airtable');
  await control('reserve', 3);
  await incoming.command({ action: 'complete', generation: 3, release });
  await incoming.command({ action: 'resume', generation: 3, release });
  telegram();
  await staging.fetch(webhook(callbackUpdate(50, tagButton(2, 'tenancy:rec1'))), replacement);
  expect(messages[0].text).toMatch(/expired/i);
});

it('M07 allows only an exact reservation replacement while paused and drained', async () => {
  await open();
  await control('pause', 1);
  const broken = 'e'.repeat(40),
    fixed = 'd'.repeat(40);
  await coordinator().command({ action: 'reserve', generation: 1, release: broken });
  const reserve = { action: 'reserve', generation: 1, release: fixed };
  await expect(coordinator().command(reserve)).rejects.toThrow();
  await expect(coordinator().command({ ...reserve, replace: release })).rejects.toThrow();
  await coordinator().command({ ...reserve, replace: broken });
  await expect(coordinator().command({ ...reserve, replace: broken })).rejects.toThrow();
  await expect(
    coordinator().command({ action: 'complete', generation: 1, release: broken }),
  ).rejects.toThrow();
  await coordinator().command({ action: 'complete', generation: 1, release: fixed });
  expect(await status()).toMatchObject({ release: fixed, paused: true, active: 0 });
});
