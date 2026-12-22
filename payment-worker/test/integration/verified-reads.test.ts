import { env } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createD1Store, initialReads } from '@rent/database-d1';
import { selector, verifyDataset, type Staging } from '@rent/database/selection';
import { db, migrate, sql, today } from '../../../packages/database-d1/test/local';
import { seed } from '../../../packages/database-d1/test/seed';
import { tagButton } from '../../src/session';
import staging from '../../src/staging';
import { callbackUpdate, messageUpdate, SECRET, testEnv, USER_ID } from './helpers';

const release = 'a'.repeat(40);
const config = {
  ...testEnv,
  PORTFOLIO_ENABLED: 'true',
  TELEGRAM_BOT_USERNAME: 'ChwqueudciBot',
  RENT_BOT_URL: 'https://bot.invalid',
  AIRTABLE_BASE_ID: 'appzRYFa1yW5pQDEW',
  RENT_SELECTOR: (env as unknown as { TEST_SELECTOR: Staging['RENT_SELECTOR'] }).TEST_SELECTOR,
  RENT_DB: db,
  RENT_RELEASE: release,
  RENT_D1_ID: '12345678-1234-4123-8123-123456789abc',
  RENT_MANIFEST: 'b'.repeat(64),
  RENT_CONTROL_TOKEN: 'c'.repeat(40),
  APP_VERSION: { id: 'test' },
};
const sessionKey = 'session:2:' + USER_ID;
const replies: string[] = [];
const owner = selector(config);

async function send(text: string, id = 1, chat = 'private') {
  const update = text.startsWith('/') ? messageUpdate(id, text) : callbackUpdate(id, tagButton(2, text));
  if ('message' in update) {
    const message = update.message as { date: number; chat: { type: string } };
    message.date = Math.floor(Date.now() / 1000) + 1;
    message.chat.type = chat;
  }
  return staging.fetch(
    new Request(config.RENT_BOT_URL, {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET },
      body: JSON.stringify(update),
    }),
    config,
  );
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(today + 'T01:00:00Z') });
  await migrate();
  await sql(
    'CREATE TABLE rehearsal(singleton INTEGER,manifest TEXT,sealed INTEGER,schema_version INTEGER,schema_json TEXT)',
  ).run();
  await sql(
    `INSERT INTO rehearsal SELECT 1,?,1,2,json_group_array(sql) FROM
    (SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
      AND name NOT GLOB '_cf_*' ORDER BY type,name)`,
    config.RENT_MANIFEST,
  ).run();
  await owner.command({ action: 'init', generation: 0, release });
  await owner.command({ action: 'select', generation: 1, release, backend: 'd1' });
  await owner.command({ action: 'resume', generation: 2, release });
  replies.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (new URL(url).hostname !== 'api.telegram.org') throw Error('Unexpected provider');
    replies.push(String(init.body));
    return Response.json({ ok: true, result: { message_id: 10 } });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ['/reminder', 'Resident 4'],
  ['/reminder@ChwqueudciBot', 'Resident 4'],
  ['/pay@CHWQUEUDCIBOT', 'Resident 4'],
  ['/portfolio@ChwqueudciBot', 'Example House'],
  ['/pay', 'Resident 4'],
  ['charge:recBill1M12', 'Resident 1 2026-12'],
  ['/portfolio', 'Example House'],
] as const)('uses a single verified D1 statement for %s', async (input, label) => {
  await seed();
  if (input.startsWith('charge:'))
    await config.SESSION_KV.put(
      sessionKey,
      JSON.stringify({ flow: 'pay', step: 'select_charge', tenancyId: 'recLease1' }),
    );
  const prepare = vi.spyOn(db, 'prepare');
  expect((await send(input)).status).toBe(200);
  expect(replies.join()).toContain(label);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(prepare.mock.calls[0]![0]).toContain('schema_json');
});

it('distinguishes empty verified data from a failed check and refreshes on the next update', async () => {
  const prepare = vi.spyOn(db, 'prepare');
  expect((await send('/pay')).status).toBe(200);
  expect(replies.join()).toContain('No active tenancies');
  expect(prepare).toHaveBeenCalledTimes(1);
  await seed();
  expect((await send('/pay', 2)).status).toBe(200);
  expect(replies.join()).toContain('Resident 4');
});

it.each([
  "UPDATE rehearsal SET manifest='other'",
  'UPDATE rehearsal SET sealed=0',
  'UPDATE rehearsal SET schema_version=1',
  'UPDATE rental_meta SET version=1',
  'CREATE TABLE unexpected (id INTEGER)',
])('blocks the combined read before dispatch on %s', async (change) => {
  await seed();
  await sql(change).run();
  expect((await send('/pay')).status).toBe(503);
  expect(replies).toEqual([]);
  expect(await config.SESSION_KV.get(sessionKey)).toBeNull();
  expect(await owner.command({ action: 'status' })).toMatchObject({ active: 0, uncertain: 0 });
});

it('ignores charge taps outside the picker without loading charge data', async () => {
  const prepare = vi.spyOn(db, 'prepare');
  expect((await send('charge:recBill1M12')).status).toBe(200);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(prepare.mock.calls[0]![0]).not.toMatch(/from charges/i);
  expect(await config.SESSION_KV.get(sessionKey)).toBeNull();
});

it('opens and reopens the private portfolio with one session lookup and one verified query each', async () => {
  await seed();
  const get = vi.spyOn(config.SESSION_KV, 'get');
  const prepare = vi.spyOn(db, 'prepare');
  for (const id of [1, 2]) {
    expect((await send('/portfolio', id)).status).toBe(200);
    expect(replies.at(-1)).toContain('Example House');
    expect(get).toHaveBeenCalledTimes(id);
    expect(prepare).toHaveBeenCalledTimes(id);
  }
});

it('does not load portfolio rows in a group', async () => {
  const prepare = vi.spyOn(db, 'prepare');
  expect((await send('/portfolio', 100, 'group')).status).toBe(200);
  expect(replies.join()).toMatch(/private chat/);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(prepare.mock.calls[0]![0]).not.toMatch(/from rooms|from properties/i);
});

it('uses the verified row once for its exact charge and rejects a stale save', async () => {
  await seed();
  const chargeId = 'recBill1M12';
  const snapshot = await verifyDataset(config, initialReads.charge(chargeId));
  const store = createD1Store(db, today, snapshot);
  expect((await store.getCharge('recBill2M12'))?.Tenancy).toEqual(['recLease2']);
  await sql('UPDATE charges SET amount_cents=50000 WHERE id=?', chargeId).run();
  expect((await store.getCharge(chargeId))?.Balance).toBe(700);
  expect((await store.getCharge(chargeId))?.Balance).toBe(500);
  const result = await store.recordPayment({
    operationId: 'stale',
    expected: 'review',
    current: 'review',
    chargeId,
    amountCents: 100,
    expectedBalanceCents: 50000,
    paidDate: today,
    method: 'Cash',
    label: 'Test',
    notes: 'Test',
  });
  expect(result.status).toBe('conflict');
  expect(await sql('SELECT count(*) AS n FROM payments').first('n')).toBe(4);
});

it.each([
  ['/portfolio', { flow: 'pay', step: 'idle' }, 'Finish the current task'],
  [
    '/pay',
    {
      flow: 'portfolio',
      step: 'portfolio',
      privateChatId: USER_ID,
      portfolio: { screen: 'date', draft: { kind: 'rent' } },
    },
    'Finish this task',
  ],
  ['/pay@another_bot', { flow: 'pay', step: 'idle' }, ''],
  ['/pay@payment_bot', { flow: 'pay', step: 'idle' }, ''],
] as const)('verifies only the dataset for a blocked %s', async (command, session, guidance) => {
  await seed();
  const original = JSON.stringify(session);
  await config.SESSION_KV.put(sessionKey, original);
  const prepare = vi.spyOn(db, 'prepare');
  expect((await send(command)).status).toBe(200);
  if (guidance) expect(replies.join()).toContain(guidance);
  expect(replies.join()).not.toMatch(/Resident|Example House/);
  expect(await config.SESSION_KV.get(sessionKey)).toBe(original);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(prepare.mock.calls[0]![0]).toContain('schema_json');
  expect(prepare.mock.calls[0]![0]).not.toMatch(/from (charges|tenancies|rooms|properties)/i);
});

it.each([
  [3999, 0, false],
  [3500, 500, false],
  [5000, 0, false],
  [5000, 0, true],
] as const)(
  'times a %i ms verified reminder read and %i ms delivery once (failure %s)',
  async (readMs, deliveryMs, fail) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const prepare = db.prepare.bind(db);
    const get = config.RENT_SELECTOR.get.bind(config.RENT_SELECTOR);
    vi.spyOn(db, 'prepare').mockImplementationOnce((query) => {
      vi.setSystemTime(Date.now() + readMs);
      if (fail) {
        vi.spyOn(config.RENT_SELECTOR, 'get').mockImplementationOnce((id) => {
          vi.setSystemTime(Date.now() + 800);
          return get(id);
        });
        throw Error('private database detail');
      }
      return prepare(query);
    });
    vi.stubGlobal('fetch', async () => {
      vi.setSystemTime(Date.now() + deliveryMs);
      return Response.json({ ok: true, result: { message_id: 10 } });
    });
    expect((await send('/reminder')).status).toBe(fail ? 503 : 200);
    const events = info.mock.calls.map(([record]) => record).filter((r) => r.event === 'reminder_slow');
    const totalMs = readMs + deliveryMs;
    expect(events).toEqual(
      totalMs < 4000
        ? []
        : [
            {
              event: 'reminder_slow',
              outcome: fail ? 'error' : 'success',
              totalMs,
              d1ReadMs: readMs,
              telegramMs: deliveryMs,
            },
          ],
    );
  },
);
