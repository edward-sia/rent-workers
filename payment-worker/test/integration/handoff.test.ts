import { fetchMock } from 'cloudflare:test';
import type { Context } from 'grammy';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createD1Store } from '@rent/database-d1';
import { markUpdateStart } from '../../src/budget';
import { melbourneDateISO } from '../../src/format';
import { startMoveInForRoom } from '../../src/movein';
import type { Env, WizardSession } from '../../src/types';
import {
  PRIVATE_DETAIL,
  allowWrites,
  db,
  insert,
  migrate,
  readSession,
  rejectWrites,
  seedSession,
  snapshot,
  sql,
  stored,
  telegramUpdate,
} from './d1-bot';
import {
  TELEGRAM_ORIGIN,
  USER_ID,
  buttonData,
  callbackUpdate,
  loggedText,
  messageUpdate,
  parseBody,
  testEnv,
} from './helpers';

const today = '2026-03-16';
const start = '2026-01-20';
const periods = ['2026-01', '2026-02', '2026-03', '2026-04'];
const answers: WizardSession = {
  flow: 'movein', step: 'mi_enter_bond', roomId: 'recR1', roomCode: 'A', tenantName: 'Alex',
  startDate: start, monthlyRent: 1200, firstOption: 'regular', firstAmount: 1200,
};
const outgoing = {
  id: 'recOld', label: 'Old code Pat', room_id: 'recR1', start_date: '2025-01-01', end_date: start,
};
const laterRent = {
  id: 'bill', label: 'Later rent', tenancy_id: 'recOld', kind: 'Rent', due_date: '2026-04-01', amount_cents: 120_000,
};

const replies: any[] = [];
const history: WizardSession[] = [];
const claim = vi.fn();
let updateId = 0;

const env = {
  PORTFOLIO_ENABLED: 'true',
  SESSION_KV: {
    get: (key) => testEnv.SESSION_KV.get(key),
    put: (key, value, options) => {
      history.push(JSON.parse(value));
      return testEnv.SESSION_KV.put(key, value, options);
    },
    delete: (key) => testEnv.SESSION_KV.delete(key),
  },
  CONFIRM_LOCK: {
    idFromName: (name: string) => testEnv.CONFIRM_LOCK.idFromName(name),
    get: (id: DurableObjectId) => ({
      isClaimed: (opId: string) => testEnv.CONFIRM_LOCK.get(id).isClaimed(opId),
      claim: (opId: string) => {
        claim(opId);
        return testEnv.CONFIRM_LOCK.get(id).claim(opId);
      },
    }),
  } as unknown as Env['CONFIRM_LOCK'],
} satisfies Partial<Env>;

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock.get(TELEGRAM_ORIGIN).intercept({ path: /.*/, method: 'POST' }).reply((opts) => {
    const payload = parseBody(opts.body);
    if (payload.text !== undefined) replies.push(payload);
    return { statusCode: 200, data: { ok: true, result: {} } };
  }).persist();
});
afterAll(() => fetchMock.deactivate());

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(today + 'T01:00:00Z'));
  replies.length = 0;
  history.length = 0;
  claim.mockClear();
  await migrate();
  await insert('properties', { id: 'recP1', name: 'Main', mode: 'By room' });
  await insert('rooms', {
    id: 'recR1', property_id: 'recP1', code: 'A', status: 'Vacant', default_cents: 120_000,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function send(value: string, button = true): Promise<string> {
  const id = ++updateId;
  const shown = replies.length;
  const response = await telegramUpdate(button ? callbackUpdate(id, value) : messageUpdate(id, value), env);
  expect(response.status).toBe(200);
  expect(replies).toHaveLength(shown + 1);
  return String(replies.at(-1).text);
}

async function confirm(prefix: 'mi' | 'mo'): Promise<string> {
  return send(`${prefix}:confirm:${(await readSession()).opId}`);
}

function slowReads(matching: RegExp, ms: number) {
  const prepare = db.prepare.bind(db);
  return vi.spyOn(db, 'prepare').mockImplementation((query) => {
    if (query.startsWith('SELECT') && matching.test(query)) vi.setSystemTime(Date.now() + ms);
    return prepare(query);
  });
}

function rentAndBond(tenancyId: string) {
  return [
    ...periods.map((period) => expect.objectContaining({
      tenancy_id: tenancyId, kind: 'Rent', period, due_date: `${period}-20`, amount_cents: 120_000, paid_cents: 0,
    })),
    expect.objectContaining({
      tenancy_id: tenancyId, kind: 'Bond', period: null, due_date: start, amount_cents: 120_000, paid_cents: 0,
    }),
  ];
}

it('saves a maximum move-in completely in one batch when reads leave just enough time', async () => {
  await seedSession(answers);
  await send('mi:bond:suggested');
  const { opId } = await readSession();
  const batch = vi.spyOn(db, 'batch');
  slowReads(/FROM (rooms|tenants)\b/, 500);
  const before = Date.now();

  const text = await confirm('mi');

  expect(Date.now() - before).toBe(1000);
  expect(text).toContain('Move-in saved');
  expect(batch).toHaveBeenCalledTimes(1);
  expect(claim.mock.calls).toEqual([[opId]]);
  const [tenants, tenancies, charges, rooms] = await Promise.all([
    stored('tenants'), stored('tenancies'), stored('charges'), stored('rooms'),
  ]);
  expect(tenants).toEqual([expect.objectContaining({ name: 'Alex' })]);
  expect(tenancies).toEqual([expect.objectContaining({
    label: 'A Alex', room_id: 'recR1', tenant_id: tenants[0]!.id, start_date: start, end_date: null,
    due_day: 20, monthly_cents: 120_000,
  })]);
  expect(charges).toEqual(rentAndBond(String(tenancies[0]!.id)));
  expect(rooms).toEqual([expect.objectContaining({ id: 'recR1', status: 'Occupied' })]);
  expect(Array.from(text.matchAll(/Reference (rec\w+)/g), (match) => match[1])).toEqual([
    tenants[0]!.id, tenancies[0]!.id, ...charges.slice(0, 4).map(({ id }) => id), 'recR1', charges[4]!.id,
  ]);
  expect(await readSession()).toBeNull();
});

it('uses current room details on a direct pick, and distinguishes duplicate people by record', async () => {
  await send('/movein', false);
  await sql('UPDATE rooms SET code=?', 'Renamed').run();
  expect(await send('mi:r:recR1')).toContain('Renamed');
  await insert('tenants', { id: 'n1', name: 'Alex' }, { id: 'n2', name: 'Alex' });
  const prompt = await send('Alex', false);
  expect(prompt).toContain('Tenant 1 · n1');
  expect(prompt).toContain('Tenant 2 · n2');
  expect(await send('mi:tenant:id:n3')).toContain('expired');
  expect((await readSession()).step).toBe('mi_choose_tenant');
  await send('mi:tenant:id:n2');
  expect(await readSession()).toMatchObject({ tenantId: 'n2', step: 'mi_enter_rent', defaultRent: 1200 });
});

it.each(['Maintenance', 'Archived'])('rejects a stale handover for %s', async (status) => {
  await sql('UPDATE rooms SET status=?', status).run();
  expect(await send('mi:r:recR1')).toContain('This room is unavailable');
  expect(await readSession()).toBeNull();
});

it('blocks an open reservation, and withdraws confirmation when one appears after review', async () => {
  await seedSession(answers);
  await send('mi:bond:suggested');
  await insert('tenancies', { id: 'future', label: 'Reserved', room_id: 'recR1', start_date: '2027-01-01' });
  const before = await snapshot();
  expect(await confirm('mi')).toContain('This room is unavailable');
  expect(claim).not.toHaveBeenCalled();
  expect(await snapshot()).toEqual(before);
  expect(await readSession()).toBeNull();
  expect(await send('mi:r:recR1')).toContain('This room is unavailable');
  expect(await readSession()).toBeNull();
});

it('requires fresh review for a changed gap, then preserves previous debt on same-day handover', async () => {
  await insert('tenancies', { ...outgoing, end_date: '2026-01-10' });
  await insert('charges', {
    id: 'recDebt', label: 'Old rent', tenancy_id: 'recOld', kind: 'Rent', period: '2026-01',
    due_date: '2026-01-01', amount_cents: 40_000,
  });
  await seedSession(answers);
  expect(await send('mi:bond:suggested')).toContain('9 full vacant days');
  const first = (await readSession()).opId;
  await sql('UPDATE tenancies SET end_date=?', start).run();
  const before = await snapshot();
  const changed = await confirm('mi');
  expect(changed).toContain('0 full vacant days');
  expect(changed).toMatch(/overlapping rent/i);
  expect(claim).not.toHaveBeenCalled();
  expect(await snapshot()).toEqual(before);
  expect((await readSession()).opId).not.toBe(first);
  slowReads(/FROM (rooms|tenants)\b/, 450);
  const startedAt = Date.now();
  expect(await confirm('mi')).toContain('Move-in saved');
  expect(Date.now() - startedAt).toBe(900);
  const tenancies = await stored('tenancies');
  expect(tenancies).toEqual([before.tenancies![0], expect.objectContaining({ label: 'A Alex', start_date: start })]);
  expect(await stored('charges')).toEqual([before.charges![0], ...rentAndBond(String(tenancies[1]!.id))]);
  expect(await stored('rooms')).toEqual([{ ...before.rooms![0], status: 'Occupied' }]);
});

it('leaves the review retryable when a second slow read consumes the last second', async () => {
  await seedSession(answers);
  await send('mi:bond:suggested');
  const before = await snapshot();
  const review = await readSession();
  const slow = slowReads(/FROM (rooms|tenants)\b/, 501);
  expect(await confirm('mi')).toBe('Too little time to save safely. Nothing was written. Tap Confirm again.');
  expect(await readSession()).toEqual(review);
  expect(review.step).toBe('mi_confirm');
  expect(claim).not.toHaveBeenCalled();
  expect(await snapshot()).toEqual(before);
  slow.mockRestore();
  expect(await confirm('mi')).toContain('Move-in saved');
  expect(claim.mock.calls).toEqual([[review.opId]]);
  expect(await stored('charges')).toHaveLength(5);
});

it('keeps a vacant room vacant for a future reservation', async () => {
  await seedSession({ ...answers, startDate: '2026-04-01' });
  await send('mi:bond:none');
  const { rooms } = await snapshot();
  expect(await confirm('mi')).toContain('Move-in saved');
  expect(await stored('tenancies')).toEqual([
    expect.objectContaining({ room_id: 'recR1', start_date: '2026-04-01' }),
  ]);
  expect(await stored('rooms')).toEqual(rooms);
  expect(rooms![0]!.status).toBe('Vacant');
});

it('uses the linked room on move-out, preserves Maintenance, and keeps the later-bill warning', async () => {
  await sql('UPDATE rooms SET status=?', 'Maintenance').run();
  await insert('tenancies', { ...outgoing, end_date: '2026-05-01' });
  await insert('charges', laterRent);
  const before = await snapshot();
  await send('/moveout', false);
  await send('mo:t:recOld');
  const prompt = await send('mo:d:today');
  expect(prompt).toContain('Later rent');
  expect(prompt).toContain('Maintenance');
  expect((await readSession()).roomCode).toBe('A');
  expect(await confirm('mo')).toContain('Move-out saved');
  expect(await snapshot()).toEqual({
    ...before,
    tenancies: [{ ...before.tenancies![0], end_date: today, billing_revision: expect.any(Number) }],
  });
  expect(buttonData([replies.at(-1)])).toEqual([]);
});

function privateContext() {
  const ctx = {
    from: { id: USER_ID }, chat: { id: USER_ID, type: 'private' }, reply: vi.fn(), editMessageText: vi.fn(),
  };
  markUpdateStart(ctx as unknown as Context);
  return ctx;
}

const startFromPortfolio = (ctx: ReturnType<typeof privateContext>) => startMoveInForRoom(
  ctx as unknown as Context,
  { ...testEnv, rentalStore: () => createD1Store(db, melbourneDateISO()), ...env },
  'recR1',
);

const portfolio: WizardSession = {
  flow: 'portfolio', step: 'portfolio', privateChatId: USER_ID,
  portfolio: { screen: 'room', roomId: 'recR1', propertyId: 'recP1', page: 0, nonce: 'test', buttons: [], lastUpdate: 0 },
};

it('keeps private ownership at every handoff step including duplicate matches, review and saving', async () => {
  await seedSession(portfolio);
  const ctx = privateContext();
  await startFromPortfolio(ctx);
  expect(ctx.editMessageText).toHaveBeenCalledTimes(1);
  await insert('tenants', { id: 'recOne', name: 'Alex' }, { id: 'recTwo', name: 'Alex' });
  await send('Alex', false);
  await send('mi:tenant:id:recTwo');
  await send('mi:rent:default');
  await send('mi:s:today');
  await send('mi:f:regular');
  await send('mi:bond:none');
  expect(await confirm('mi')).toContain('Move-in saved');
  expect(history.map((session) => session.step)).toEqual([
    'mi_enter_name', 'mi_choose_tenant', 'mi_enter_rent', 'mi_select_start',
    'mi_select_first', 'mi_enter_bond', 'mi_confirm', 'saving',
  ]);
  expect(history.every((session) => session.privateChatId === USER_ID)).toBe(true);
  expect(await stored('tenancies')).toEqual([expect.objectContaining({ tenant_id: 'recTwo' })]);
  expect(await stored('tenants')).toHaveLength(2);
  expect(await readSession()).toBeNull();
});

it('rejects a portfolio handoff if its session disappeared or the selected property changed', async () => {
  const missing = privateContext();
  await startFromPortfolio(missing);
  expect(missing.reply).toHaveBeenCalledWith(expect.stringContaining('expired'));
  expect(history).toEqual([]);
  const moved = { ...portfolio, portfolio: { ...portfolio.portfolio!, propertyId: 'recOther' } };
  await seedSession(moved);
  const changed = privateContext();
  await startFromPortfolio(changed);
  expect(changed.reply).toHaveBeenCalledWith(expect.stringContaining('This room is unavailable'));
  expect(history).toEqual([]);
  expect(await readSession()).toEqual(moved);
});

it('rechecks move-out changes and rejects slow reads that leave too little time for two updates', async () => {
  await sql('UPDATE rooms SET status=?', 'Occupied').run();
  await insert('tenancies', { ...outgoing, end_date: '2026-05-01' });
  await send('/moveout', false);
  await send('mo:t:recOld');
  await send('mo:d:today');
  const old = (await readSession()).opId;
  await insert('charges', laterRent);
  const before = await snapshot();
  expect(await confirm('mo')).toContain('Later rent');
  const review = await readSession();
  expect(review.opId).not.toBe(old);
  const slow = slowReads(/FROM (rooms|properties)\b/, 8001);
  expect(await confirm('mo')).toBe('Too little time to save safely. Nothing was written. Tap Confirm again.');
  expect(claim).not.toHaveBeenCalled();
  expect(await snapshot()).toEqual(before);
  expect(await readSession()).toEqual(review);
  slow.mockRestore();
  slowReads(/FROM (rooms|properties)\b/, 8000);
  expect(await confirm('mo')).toContain('Move-out saved');
  expect(claim.mock.calls).toEqual([[review.opId]]);
  expect(await stored('tenancies')).toEqual([expect.objectContaining({ id: 'recOld', end_date: today })]);
  expect(await stored('rooms')).toEqual([expect.objectContaining({ id: 'recR1', status: 'Vacant' })]);
});

it('asks again if a matching renter appears before saving and pages all matches', async () => {
  await seedSession(answers);
  await send('mi:bond:none');
  await insert('tenants', ...Array.from({ length: 12 }, (_, i) => ({ id: 'recMatch' + i, name: 'Alex' })));
  const before = await snapshot();
  await confirm('mi');
  expect(claim).not.toHaveBeenCalled();
  expect(await snapshot()).toEqual(before);
  expect((await readSession()).step).toBe('mi_choose_tenant');
  expect(buttonData([replies.at(-1)])).toContain('mi:matches:1');
  expect(await send('mi:matches:1')).toContain('recMatch11');
  await send('mi:tenant:id:recMatch11');
  expect((await readSession()).tenantId).toBe('recMatch11');
});

it('keeps renter and rent while correcting a conflicting start before review', async () => {
  await insert('tenancies', { ...outgoing, end_date: '2026-01-25' });
  await seedSession({ ...answers, privateChatId: USER_ID });
  expect(await send('mi:bond:none')).toContain('2026-01-25');
  expect(await readSession()).toMatchObject({
    step: 'mi_select_start', privateChatId: USER_ID, tenantName: 'Alex', monthlyRent: 1200,
  });
  expect(claim).not.toHaveBeenCalled();
});

it.each(['Archived', 'Maintenance'])('refuses a room that changed to %s after review', async (status) => {
  await seedSession(answers);
  await send('mi:bond:none');
  await sql('UPDATE rooms SET status=?', status).run();
  const before = await snapshot();
  expect(await confirm('mi')).toContain('This room is unavailable');
  expect(claim).not.toHaveBeenCalled();
  expect(await snapshot()).toEqual(before);
});

it.each([
  [1, 'tenants', 'INSERT', '1'],
  [2, 'tenancies', 'INSERT', '1'],
  ...periods.map((period, i) => [i + 3, 'charges', 'INSERT', `NEW.kind='Rent' AND NEW.period='${period}'`] as const),
  [7, 'rooms', 'UPDATE', "NEW.status='Occupied'"],
  [8, 'charges', 'INSERT', "NEW.kind='Bond'"],
] as const)(
  'C05 C08 refuses write %i (%s %s when %s) and saves no part of a maximum move-in',
  async (_step, table, method, condition) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await seedSession(answers);
    await send('mi:bond:suggested');
    const { opId } = await readSession();
    const before = await snapshot();
    await rejectWrites(table, method, condition);
    const batch = db.batch.bind(db);
    const refusals: string[] = [];
    const attempts = vi.spyOn(db, 'batch').mockImplementation((statements) => batch(statements).catch((e) => {
      refusals.push(String(e));
      throw e;
    }) as never);

    const text = await send('mi:confirm:' + opId);

    expect(refusals).toEqual([expect.stringContaining(PRIVATE_DETAIL)]);
    expect(text).toBe('Move-in not saved. Review the room and agreements again.');
    expect(await snapshot()).toEqual(before);
    expect(await readSession()).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(loggedText(error)).toMatch(/^\[payment-bot\] movein failed: .+: request failed$/);
    expect(JSON.stringify(replies) + loggedText(error)).not.toContain(PRIVATE_DETAIL);

    await allowWrites(table, method);
    expect(await send('mi:confirm:' + opId)).toContain('expired');
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toEqual(before);
  },
);
