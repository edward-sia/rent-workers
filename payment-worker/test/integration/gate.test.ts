import { env, runInDurableObject } from 'cloudflare:test';
import { createD1Store } from '@rent/database-d1';
import { production, type Production } from '@rent/database/production-admission';
import { withAdmission, type TrackStore } from '@rent/database/selection';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db, migrate, sealProduction, sql, today } from '../../../packages/database-d1/test/local';
import { paymentWorker } from '../../src/production';
import { tagButton } from '../../src/session';
import { SECRET, USER_ID, callbackUpdate, messageUpdate, testEnv } from './helpers';

const release = 'f'.repeat(40);
const gate = (env as unknown as { TEST_PRODUCTION_GATE: DurableObjectNamespace }).TEST_PRODUCTION_GATE;
const versions = {
  bot: '11111111-1111-4111-8111-111111111111',
  billing: '22222222-2222-4222-8222-222222222222',
};
const config = {
  TELEGRAM_BOT_TOKEN: testEnv.TELEGRAM_BOT_TOKEN,
  TELEGRAM_WEBHOOK_SECRET: SECRET,
  AUTHORIZED_USER_ID: String(USER_ID),
  SESSION_KV: testEnv.SESSION_KV,
  CONFIRM_LOCK: testEnv.CONFIRM_LOCK,
  PRODUCTION_GATE: gate,
  PRODUCTION_RELEASE: release,
  PRODUCTION_IMPORT_RELEASE: release,
  PRODUCTION_BACKUP: 'd'.repeat(64),
  PRODUCTION_CONTROL: 'c'.repeat(40),
  PRODUCTION_ACCOUNT: 'e'.repeat(32),
  PRODUCTION_DATABASE: '12345678-1234-4123-8123-123456789abc',
  PRODUCTION_MANIFEST: 'b'.repeat(64),
  PRODUCTION_DB: db,
  APP_VERSION: { id: versions.bot },
};
const worker = paymentWorker('journal');
const url = 'https://bot.invalid';
const bot = production(config, 'journal');
const billing = production({ ...config, APP_VERSION: { id: versions.billing } }, 'journal');

const status = () => bot.command({ action: 'status' });
const beginBot = (update: number) =>
  bot.command({ action: 'begin', role: 'bot', release, update, token: crypto.randomUUID() });
const beginBilling = (reference?: string) =>
  billing.command({ action: 'begin', role: 'billing', release, token: crypto.randomUUID(), reference });
const finish = (token: string, uncertain = false) => bot.command({ action: 'finish', token, uncertain });
const close = (generation: number) => bot.command({ action: 'pause', generation, release });
const reopen = (generation: number) => bot.command({ action: 'resume', generation, release }, versions);

async function open() {
  const { generation } = await reopen((await status()).generation);
  await bot.command({ action: 'enable-billing', generation, release }, versions);
  return generation;
}

function send(body: object, settings: object = config) {
  const request = new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify(body),
  });
  return worker.fetch(request, settings as Parameters<typeof worker.fetch>[1]);
}

function freshMessage(id: number, text: string) {
  const update = messageUpdate(id, text) as { message: { date: number } };
  update.message.date = Math.floor(Date.now() / 1000) + 1;
  return update;
}

function operate(body?: object, key = config.PRODUCTION_CONTROL) {
  const request = new Request(url + '/__maintenance', {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + key },
    body: body && JSON.stringify(body),
  });
  return worker.fetch(request, config as unknown as Parameters<typeof worker.fetch>[1]);
}

const messages: { text: string }[] = [];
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
const refused = () =>
  Response.json({ ok: false, error_code: 403, description: 'unavailable' }, { status: 403 });

function disconnect(action: string, timing: 'before' | 'after' | 'always' = 'after') {
  type Gate = { command(input: { action: string }, fixed: unknown): Promise<unknown> };
  let failed = false;
  const unreliable = {
    idFromName: (name: string) => gate.idFromName(name),
    get(id: DurableObjectId) {
      const owner = gate.get(id) as unknown as Gate;
      let disconnected = false;
      return {
        async command(input: { action: string }, fixed: unknown) {
          if (disconnected) throw Error('disconnected stub');
          if (input.action !== action || (failed && timing !== 'always')) return owner.command(input, fixed);
          if (timing === 'after') await owner.command(input, fixed);
          failed = disconnected = true;
          throw Error('simulated response loss');
        },
      };
    },
  };
  return { ...config, PRODUCTION_GATE: unreliable as unknown as DurableObjectNamespace };
}
const unreliable = (...args: Parameters<typeof disconnect>) =>
  production(disconnect(...args) as Production, 'journal');

const payment = {
  operationId: 'op',
  expected: 'review',
  current: 'review',
  chargeId: 'rec1',
  amountCents: 101,
  paidDate: '2026-12-08',
  label: 'Fictional tenant',
  method: 'Cash' as const,
  notes: '',
};
const departure = {
  operationId: 'op',
  expected: 'review',
  current: 'review',
  tenancyId: 'rec1',
  endDate: '2026-12-09',
};
const bill = {
  tenancyId: 'rec1',
  tenancyLabel: 'Test',
  period: '2027-01',
  dueDate: '2027-01-01',
  amountCents: 90000,
};
const saved = async () => ({ status: 'committed' as const, ids: ['rec1'], amounts: [] });
const store = () => createD1Store(db, today);

beforeEach(async () => {
  await migrate();
  await sealProduction({
    account: config.PRODUCTION_ACCOUNT,
    database: config.PRODUCTION_DATABASE,
    release,
    manifest: config.PRODUCTION_MANIFEST,
    backup: config.PRODUCTION_BACKUP,
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('T01 T02 T03 opens explicitly and starts a new generation each time it reopens', async () => {
  await expect(beginBot(0)).rejects.toThrow();
  const generations: number[] = [];
  for (const update of [10, 11]) {
    generations.push(await open());
    const ticket = await beginBot(update);
    expect(ticket).toMatchObject({ backend: 'd1', generation: generations.at(-1) });
    await finish(ticket.token!);
    await close(ticket.generation);
  }
  expect(generations[1]).toBeGreaterThan(generations[0]!);
  await open();
  expect((await beginBot(10)).duplicate).toBe(true);
});

it('T04 T11 refuses work while closed and lets only one of two openings win', async () => {
  const generation = await open();
  await close(generation);
  await expect(beginBot(5)).rejects.toThrow();
  const results = await Promise.allSettled([reopen(generation), reopen(generation)]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
});

it('T07 M07 keeps an unfinished or uncertain claim through a close', async () => {
  const generation = await open();
  const ticket = await beginBot(20);
  await close(generation);
  await expect(reopen(generation)).rejects.toThrow();
  await expect(finish('wrong')).rejects.toThrow();
  await finish(ticket.token!, true);
  const blocked = await status();
  expect(blocked).toMatchObject({ paused: true, active: 1, uncertain: 1 });
  await expect(reopen(blocked.generation)).rejects.toThrow();
});

it('T08 T10 rejects overlapping billing and a mismatched release', async () => {
  await open();
  const ticket = await beginBilling();
  await expect(beginBilling()).rejects.toThrow();
  await expect(
    bot.command({ action: 'begin', role: 'bot', release: 'x', update: 6 }),
  ).rejects.toThrow();
  await finish(ticket.token!);
  expect((await status()).active).toBe(0);
});

it('T09 T10 refuses work from another database or another installed version', async () => {
  await open();
  const begin = { action: 'begin', role: 'bot', release, update: 42 } as const;
  for (const change of [
    { PRODUCTION_DATABASE: '98765432-1234-4123-8123-123456789abc' },
    { APP_VERSION: { id: '33333333-3333-4333-8333-333333333333' } },
  ])
    await expect(production({ ...config, ...change }, 'journal').command(begin)).rejects.toThrow();
  expect((await status()).active).toBe(0);
});

it('T04 T05 T12 fails closed when the gate or database is missing or the gate is closed', async () => {
  const calls = telegram();
  const update = freshMessage(1, '/pay');
  expect((await send(update, { ...config, PRODUCTION_GATE: undefined })).status).toBe(503);
  expect((await send(update, { ...config, PRODUCTION_DB: undefined })).status).toBe(503);
  expect((await send(update)).status).toBe(503);
  expect(calls).not.toHaveBeenCalled();
});

it('T06 T09 rejects stale reviews, entry buttons, handoffs and delayed text after a reopening', async () => {
  telegram();
  const before = await open();
  await close(before);
  const current = await open();
  const key = 'session:' + current + ':' + USER_ID;
  const session = JSON.stringify({ flow: 'pay', step: 'enter_amount' });
  await config.SESSION_KV.put(key, session);
  let id = 100;
  for (const data of [
    'tenancy:rec1',
    'mi:r:rec1',
    'pf:0123456789ab:0',
    'confirm:yes:123456789abc',
    'mo:t:rec1',
    'confirm:no',
  ])
    expect((await send(callbackUpdate(id++, tagButton(before, data)))).status).toBe(200);
  await send(messageUpdate(id++, '123'));
  expect(await config.SESSION_KV.get(key)).toBe(session);
  expect(messages.filter((m) => /expired/i.test(m.text))).toHaveLength(7);
  expect(() => tagButton(123, '東'.repeat(22))).toThrow();
});

it('M09 protects status and controls, hides secrets and checks the Telegram user before admission', async () => {
  const calls = telegram();
  await open();
  expect((await operate(undefined, 'x'.repeat(40))).status).toBe(401);
  expect((await operate({ action: 'close', generation: 1 }, 'x'.repeat(40))).status).toBe(401);
  const read = await operate();
  expect(read.status).toBe(200);
  const shown = await read.text();
  for (const secret of [config.PRODUCTION_CONTROL, SECRET, config.TELEGRAM_BOT_TOKEN])
    expect(shown).not.toContain(secret);
  expect((await operate({ action: 'begin' })).status).toBe(400);
  expect((await send(messageUpdate(10, '/pay', 777))).status).toBe(200);
  expect(calls).not.toHaveBeenCalled();
  expect(await status()).toMatchObject({ active: 0, paused: false });
});

it('M07 blocks after a lost operation response until an operator inspects it', async () => {
  await open();
  const run = async (_: unknown, track: TrackStore) => {
    const generateRent = async () => {
      throw Error('unconfirmed');
    };
    await track({ ...store(), generateRent }).generateRent(bill);
  };
  await expect(withAdmission(billing, 'billing', run)).rejects.toThrow('unconfirmed');
  expect(await status()).toMatchObject({ active: 1, paused: true, uncertain: 1 });
});

it('T07 requires the exact claim to resolve an inspected operation', async () => {
  const generation = await open();
  const claim = await beginBot(7);
  await finish(claim.token!, true);
  const resolve = { action: 'resolve', generation, inspected: true };
  expect((await operate({ ...resolve, token: crypto.randomUUID() })).ok).toBe(false);
  expect((await operate({ ...resolve, token: claim.token })).ok).toBe(true);
  expect(await status()).toMatchObject({ paused: true, active: 0 });
});

it('M07 holds deliveries while closed, then acknowledges duplicates and expires old input', async () => {
  const calls = telegram();
  const generation = await open();
  const claim = await beginBot(10);
  await finish(claim.token!, true);
  for (const update of [10, 11]) expect((await send(messageUpdate(update, '/pay'))).status).toBe(503);
  expect(calls).not.toHaveBeenCalled();
  expect(await status()).toMatchObject({ active: 1, paused: true });
  await bot.command({ action: 'resolve', generation, token: claim.token!, inspected: true });
  await open();
  expect((await send(messageUpdate(10, '/pay'))).status).toBe(200);
  expect(calls).not.toHaveBeenCalled();
  expect((await send(messageUpdate(11, '/pay'))).status).toBe(200);
  expect(messages).toEqual([expect.objectContaining({ text: expect.stringMatching(/expired/i) })]);
});

it('M07 a failed help reply cannot freeze billing or leave an uncertain save', async () => {
  await open();
  telegram().mockResolvedValueOnce(refused());
  expect((await send(freshMessage(20, '/help'))).status).toBe(503);
  expect(await status()).toMatchObject({ active: 0, uncertain: 0, paused: false });
  await finish((await beginBilling()).token!);
});

it('M07 a failed D1 preflight retries just the restart notice, even if notification fails', async () => {
  await open();
  await sql('UPDATE rehearsal SET sealed=0').run();
  const calls = telegram();
  const deliver = () => send(freshMessage(40, '/pay'));
  expect((await deliver()).status).toBe(503);
  expect(calls).not.toHaveBeenCalled();
  calls.mockResolvedValueOnce(refused());
  expect((await deliver()).status).toBe(503);
  expect((await deliver()).status).toBe(200);
  expect(messages[0]!.text).toMatch(/nothing was saved/i);
  expect(messages[0]!.text).toContain('/pay');
  expect((await deliver()).status).toBe(200);
  expect(calls).toHaveBeenCalledTimes(2);
  expect(await status()).toMatchObject({ active: 0, paused: false, uncertain: 0 });
});

it('M07 a lost begin reply leaves a restart notice without a stuck claim', async () => {
  await open();
  telegram();
  expect((await send(freshMessage(41, '/pay'), disconnect('begin'))).status).toBe(503);
  expect((await send(freshMessage(41, '/pay'))).status).toBe(200);
  expect(messages[0]?.text).toMatch(/nothing was saved/i);
  expect(await status()).toMatchObject({ active: 0, paused: false });
});

it.each(['after', 'before'] as const)(
  'M07 losing the finish reply %s it lands never dispatches a completed operation twice',
  async (timing) => {
    await open();
    const run = vi.fn(async () => {});
    await withAdmission(unreliable('finish', timing), 'bot', run, 42);
    await withAdmission(bot, 'bot', run, 42);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await status()).toMatchObject({ active: 0, paused: false });
  },
);

it.each([true, false])(
  'T07 identifies and resolves only the uncertain claim, billing first %s',
  async (billingFirst) => {
    const generation = await open();
    const first = billingFirst ? await beginBilling() : await beginBot(50);
    const second = billingFirst ? await beginBot(50) : await beginBilling();
    const [job, request] = billingFirst ? [first, second] : [second, first];
    await finish(request.token!, true);
    const resolve = (token: string) =>
      bot.command({ action: 'resolve', generation, token, inspected: true });
    const pending = (role: string, token: string, uncertain: boolean) =>
      expect.objectContaining({ role, token, uncertain, startedAt: expect.any(Number) });
    expect((await status()).pending).toEqual(
      expect.arrayContaining([
        pending('bot', request.token!, true),
        pending('billing', job.token!, false),
      ]),
    );
    await expect(resolve(job.token!)).rejects.toThrow();
    await resolve(request.token!);
    expect(await status()).toMatchObject({ paused: true, active: 1, uncertain: 0 });
    await expect(reopen(generation)).rejects.toThrow();
    await finish(job.token!);
    await reopen(generation);
  },
);

it('T07 an operator cannot clear live billing while the pair is closed', async () => {
  const generation = await open();
  const job = await beginBilling();
  await close(generation);
  expect((await operate({ action: 'resolve', generation, token: job.token, inspected: true })).ok).toBe(
    false,
  );
  await finish(job.token!);
});

it('M07 identifies an ambiguous payment before the write and retries only its notice', async () => {
  const generation = await open();
  const recordPayment = vi.fn(async () => {
    await close(generation);
    expect((await status()).pending).toEqual([
      expect.objectContaining({ operation: 'payment', uncertain: false }),
    ]);
    throw Error('lost receipt');
  });
  const run = async (_: unknown, track: TrackStore) => {
    await track({ ...store(), recordPayment }).recordPayment(payment);
  };
  await expect(withAdmission(bot, 'bot', run, 60)).rejects.toThrow('lost receipt');
  const held = await status();
  expect(held).toMatchObject({ paused: true, active: 1, uncertain: 1 });
  await bot.command({ action: 'resolve', generation, token: held.pending[0]!.token, inspected: true });
  await open();
  telegram();
  const deliver = () => send(callbackUpdate(60, tagButton(generation, 'confirm:yes:123456789abc')));
  expect((await deliver()).status).toBe(200);
  expect(messages[0]!.text).toMatch(/check.*receipt/i);
  expect(messages[0]!.text).not.toMatch(/nothing was saved/i);
  expect((await deliver()).status).toBe(200);
  expect(messages).toHaveLength(1);
  expect(recordPayment).toHaveBeenCalledTimes(1);
});

it('M07 an unacknowledged write checkpoint stops the save before it starts', async () => {
  await open();
  const moveOut = vi.fn(saved);
  const run = async (_: unknown, track: TrackStore) => {
    await track({ ...store(), moveOut }).moveOut(departure);
  };
  await expect(withAdmission(unreliable('writing'), 'bot', run, 61)).rejects.toThrow(
    'simulated response loss',
  );
  expect(moveOut).not.toHaveBeenCalled();
  expect(await status()).toMatchObject({ active: 0, paused: false });
});

it('M07 keeps an unknown billing write blocked even when a later bill succeeds', async () => {
  await open();
  await withAdmission(billing, 'billing', async (_, track) => {
    const generateRents = async () => [
      { status: 'unknown' as const, error: Error('lost response'), ids: [], amounts: [] },
      await saved(),
    ];
    await track({ ...store(), generateRents }).generateRents!([bill, { ...bill, tenancyId: 'rec2' }]);
  });
  expect(await status()).toMatchObject({
    paused: true,
    active: 1,
    uncertain: 1,
    pending: [expect.objectContaining({ operation: 'billing', role: 'billing', uncertain: true })],
  });
});

it('M07 a billing read failure before a write releases the slot', async () => {
  await open();
  const run = async () => {
    throw Error('read failed');
  };
  await expect(withAdmission(billing, 'billing', run)).rejects.toThrow('read failed');
  expect(await status()).toMatchObject({ paused: false, active: 0, uncertain: 0 });
});

it('M07 a confirmed write followed by a delivery failure stays committed and is never replayed', async () => {
  await open();
  const moveOut = vi.fn(saved);
  const run = async (_: unknown, track: TrackStore) => {
    await track({ ...store(), moveOut }).moveOut(departure);
    throw Error('reply failed');
  };
  await expect(withAdmission(bot, 'bot', run, 62)).rejects.toThrow('reply failed');
  expect(await status()).toMatchObject({ active: 0, uncertain: 0, paused: false });
  telegram();
  await send(freshMessage(62, '/moveout'));
  expect(messages[0]!.text).toMatch(/check/i);
  expect(messages[0]!.text).not.toMatch(/nothing was saved/i);
  expect(moveOut).toHaveBeenCalledTimes(1);
});

it.each([false, true])('M07 recovers a terminated payment request, write checkpoint %s', async (wrote) => {
  const generation = await open();
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const recordPayment = vi.fn(saved);
  const run = vi.fn(async (_: unknown, track: TrackStore) => {
    if (wrote) await track({ ...store(), recordPayment }).recordPayment(payment);
  });
  await expect(withAdmission(unreliable('finish', 'always'), 'bot', run, 90)).rejects.toThrow();
  const job = await beginBilling();
  const closed = await close(generation);
  expect(closed.active).toBe(2);
  const claim = closed.pending.find((c) => c.role === 'bot')!;
  const notice = log.mock.calls.find(([item]) => item?.event === 'rental-invocation')?.[0];
  expect(notice).toMatchObject({ role: 'bot', reference: expect.any(String) });
  expect(JSON.stringify(log.mock.calls)).not.toContain(claim.token);
  expect(JSON.stringify(log.mock.calls)).not.toContain('Fictional tenant');
  expect(JSON.stringify(closed)).not.toContain(notice.reference);
  const command = {
    action: 'confirm-termination',
    generation,
    role: 'bot',
    token: claim.token,
    reference: notice.reference,
    terminated: true,
  };
  for (const invalid of [
    { token: job.token },
    { role: 'billing' },
    { generation: 0 },
    { reference: crypto.randomUUID() },
    { reference: claim.token },
    { terminated: false },
  ])
    expect((await operate({ ...command, ...invalid })).ok).toBe(false);
  const resolve = { action: 'resolve', token: claim.token, generation, inspected: true };
  expect((await operate(resolve)).ok).toBe(false);
  expect((await operate(command)).ok).toBe(true);
  expect((await operate(command)).ok).toBe(false);
  const held = await status();
  expect(held).toMatchObject({ paused: true, active: 2, uncertain: 1 });
  expect(held.pending.find((c) => c.role === 'billing')?.uncertain).toBe(false);
  expect(held.history.at(-1)?.action).toBe('confirm-termination');
  expect(JSON.stringify(held)).not.toContain(notice.reference);
  await expect(finish(claim.token)).rejects.toThrow();
  await expect(reopen(generation)).rejects.toThrow();
  expect((await operate(resolve)).ok).toBe(true);
  expect(await status()).toMatchObject({ active: 1, paused: true });
  await finish(job.token!);
  await open();
  const notify = vi.fn(async () => {});
  await withAdmission(bot, 'bot', run, 90, notify);
  await withAdmission(bot, 'bot', run, 90, notify);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith(wrote ? 'inspect' : 'restart');
  expect(run).toHaveBeenCalledTimes(1);
  expect(recordPayment).toHaveBeenCalledTimes(wrote ? 1 : 0);
});

it('M07 confirms only a terminated billing invocation while closed and leaves the gate closed', async () => {
  const generation = await open();
  const reference = crypto.randomUUID();
  const job = await beginBilling(reference);
  const claim = { generation, token: job.token };
  const command = { ...claim, action: 'confirm-termination', role: 'billing', reference, terminated: true };
  expect((await operate(command)).ok).toBe(false);
  expect((await operate({ action: 'close', generation })).ok).toBe(true);
  expect((await operate(command)).ok).toBe(true);
  await expect(finish(job.token!)).rejects.toThrow();
  await expect(reopen(generation)).rejects.toThrow();
  expect((await operate({ ...claim, action: 'resolve', inspected: true })).ok).toBe(true);
  expect(await status()).toMatchObject({ active: 0, paused: true });
});

it('M07 preserves a closed gate saved before completion acknowledgements were tracked', async () => {
  const generation = await open();
  await close(generation);
  await runInDurableObject(gate.get(gate.idFromName('production')), (_, state) => {
    state.storage.sql.exec("UPDATE selection SET state=json_remove(state,'$.lastFinished')");
  });
  await reopen(generation);
  const job = await beginBot(99);
  await finish(job.token!);
  expect(await status()).toMatchObject({ backend: 'd1', generation: generation + 1, active: 0 });
});
