import { fetchMock } from 'cloudflare:test';
import { addDaysISO, addMonths, partMonthAmount, periodOf } from '@rent/tenancy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { melbourneDateISO } from '../../src/format';
import {
  PRIVATE_DETAIL,
  allowWrites,
  db,
  failReads,
  insert,
  lastReply,
  loseBatch,
  migrate,
  readSession,
  rejectWrites,
  seedSession,
  snapshot,
  stored,
  telegramUpdate,
  texts,
} from './d1-bot';
import {
  OP_ID,
  buttonData,
  callbackUpdate,
  confirmButton,
  loggedText,
  messageUpdate,
  stubTelegram,
} from './helpers';

beforeEach(async () => {
  await migrate();
  await insert('properties', { id: 'recH1', name: 'Fictional House', mode: 'By room' });
  await insert('rooms', {
    id: 'recR1', property_id: 'recH1', code: '6B-R6', default_cents: 150_000, status: 'Vacant',
  });
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
  fetchMock.deactivate();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The 1st of the month three months ahead: the plan then holds exactly one charge. */
function futureFirst(): string {
  return `${addMonths(periodOf(melbourneDateISO()), 3)}-01`;
}

const BASE_SESSION = {
  flow: 'movein',
  roomId: 'recR1',
  roomCode: '6B-R6',
  roomOccupied: false,
  defaultRent: 1500,
  roomPropertyId: 'recH1',
};

const CONFIRM = `mi:confirm:${OP_ID}`;
const STARTED = 'This operation has already started. Check your rental records before trying again.';

function bondSession(startDate: string, overrides: object = {}): object {
  return {
    ...BASE_SESSION, step: 'mi_enter_bond', tenantName: 'Sun Peng', monthlyRent: 1500, startDate,
    firstOption: 'regular', firstAmount: 1500, ...overrides,
  };
}

async function showConfirm(
  telegram: any[], startDate: string, bond: 'none' | 'suggested' = 'none', overrides: object = {},
): Promise<string> {
  await seedSession(bondSession(startDate, overrides));
  await telegramUpdate(callbackUpdate(1000, `mi:bond:${bond}`));
  return confirmButton(telegram, 'mi:confirm');
}

async function showSaving(telegram: any[]): Promise<{ button: string; session: object }> {
  const button = await showConfirm(telegram, futureFirst());
  const session = { ...await readSession(), step: 'saving' };
  await seedSession(session);
  return { button, session };
}

describe('/movein', () => {
  it('full move-in with a new tenant', async () => {
    const start = futureFirst();
    const today = melbourneDateISO();
    const room = { property_id: 'recH1', default_cents: 120_000, status: 'Vacant' };
    await insert(
      'rooms',
      { ...room, id: 'recR2', code: '1A' },
      { ...room, id: 'recR3', code: '2C', status: 'Occupied' },
      { ...room, id: 'recOngoing', code: '3A' },
      { ...room, id: 'recRepair', code: '3B', status: 'Maintenance' },
      { ...room, id: 'recLoose', code: '3C', property_id: null },
    );
    await insert(
      'tenancies',
      { id: 'recEnding', label: 'Ending', room_id: 'recR2', start_date: addDaysISO(today, -90), end_date: addDaysISO(today, 10) },
      { id: 'recOpen', label: 'Open', room_id: 'recOngoing', start_date: addDaysISO(today, -90) },
    );
    await insert('tenants', { id: 'recN8', name: 'SunXPeng*' }, { id: 'recN9', name: 'Sun_Peng* Junior' });
    const before = await snapshot();
    const telegram = stubTelegram(17);

    await telegramUpdate(messageUpdate(1, '/movein'));
    expect(buttonData([lastReply(telegram)])).toEqual(['mi:r:recR3', 'mi:r:recR1', 'mi:r:recR2']);

    await telegramUpdate(callbackUpdate(2, 'mi:r:recR1'));
    await telegramUpdate(messageUpdate(3, 'Sun_Peng*'));
    expect(buttonData([lastReply(telegram)])).toEqual(['mi:notes:skip']);

    await telegramUpdate(callbackUpdate(4, 'mi:notes:skip'));
    expect(buttonData([lastReply(telegram)])).toEqual(['mi:rent:default']);

    await telegramUpdate(callbackUpdate(5, 'mi:rent:default'));
    await telegramUpdate(callbackUpdate(6, 'mi:s:manual'));
    await telegramUpdate(messageUpdate(7, start));
    // The part-month option is hidden for a start on the 1st.
    expect(buttonData([lastReply(telegram)])).toEqual(['mi:f:regular']);

    await telegramUpdate(callbackUpdate(8, 'mi:f:regular'));
    const bondAsk = String(lastReply(telegram).text);
    expect(bondAsk).toContain(`due ${start}`);
    expect(bondAsk).toContain('Suggested: $1,500.00 (one month of rent)');
    expect(buttonData([lastReply(telegram)])).toEqual(['mi:bond:suggested', 'mi:bond:none']);

    await telegramUpdate(callbackUpdate(81, 'mi:bond:suggested'));
    const confirm = String(lastReply(telegram).text);
    expect(confirm).toContain(`${periodOf(start)} · ${start} · $1,500.00`);
    expect(confirm).toContain(`• Bond · ${start} · $1,500.00`);
    expect(confirm).toContain('Room 6B-R6 today · *Vacant*');
    expect(confirm).not.toContain('Last move-out');
    expect(buttonData([lastReply(telegram)])).toEqual([expect.stringMatching(/^mi:confirm:[0-9a-f]{12}$/), expect.stringMatching(/^mi:cancel:[0-9a-f]{12}$/)]);
    expect(await snapshot()).toEqual(before);

    await telegramUpdate(callbackUpdate(9, confirmButton(telegram, 'mi:confirm')));

    const after = await snapshot();
    const tenant = after.tenants!.at(-1)!;
    const tenancy = after.tenancies!.at(-1)!;
    const [rent, bond] = after.charges!;
    expect(after).toEqual({
      ...before,
      tenants: [...before.tenants!, expect.objectContaining({ name: 'Sun_Peng*', notes: null })],
      tenancies: [...before.tenancies!, expect.objectContaining({
        label: '6B-R6 Sun_Peng*', room_id: 'recR1', tenant_id: tenant.id, start_date: start, end_date: null,
        due_day: 1, monthly_cents: 150_000, frequency: 'Monthly',
      })],
      charges: [
        expect.objectContaining({
          label: `6B-R6 Sun_Peng* ${periodOf(start)} Rent`, tenancy_id: tenancy.id, kind: 'Rent',
          period: periodOf(start), due_date: start, amount_cents: 150_000, paid_cents: 0,
        }),
        // No period: the charge generator would count a bond with one as that month's rent.
        expect.objectContaining({
          label: '6B-R6 Sun_Peng* Bond', tenancy_id: tenancy.id, kind: 'Bond',
          period: null, due_date: start, amount_cents: 150_000, paid_cents: 0,
        }),
      ],
    });
    expect(await readSession()).toBeNull();

    const done = String(lastReply(telegram).text);
    expect(done).toContain('Move-in saved');
    expect(done).toContain(`Tenant Sun\\_Peng\\*: Reference ${tenant.id}`);
    expect(done).toContain(`Tenancy 6B-R6 Sun\\_Peng\\*: Reference ${tenancy.id}`);
    expect(done).toContain(`${periodOf(start)} rent charge, $1,500.00 due ${start}: Reference ${rent!.id}`);
    expect(done).toContain(`Bond charge, $1,500.00 due ${start}: Reference ${bond!.id}`);
    expect(done).not.toContain('Room 6B-R6 marked');

    const markdown = telegram.filter((payload) => payload.parse_mode === 'Markdown').map((p) => String(p.text));
    const withName = markdown.filter((text) => text.includes('Sun\\_Peng\\*'));
    // Notes prompt, confirm screen and the saved reply.
    expect(withName).toHaveLength(3);
    for (const text of markdown) expect(text).not.toContain('Sun_Peng*');
    for (const text of texts(telegram)) expect(text.includes('Sun_Peng*')).toBe(false);
  });

  it('reuses an existing tenant', async () => {
    const start = futureFirst();
    const telegram = stubTelegram(14);
    await seedSession({ ...BASE_SESSION, step: 'mi_enter_name' });
    await insert('tenants', { id: 'recN8', name: 'Sun Peng Junior' }, { id: 'recN9', name: 'Sun Peng' });
    const tenants = await stored('tenants');

    await telegramUpdate(messageUpdate(10, 'Sun Peng'));
    expect(buttonData([lastReply(telegram)])).toEqual(['mi:tenant:existing', 'mi:tenant:new']);
    expect(String(lastReply(telegram).text)).toContain('Reference recN9');

    await telegramUpdate(callbackUpdate(11, 'mi:tenant:existing'));
    expect(buttonData([lastReply(telegram)])).toEqual(['mi:rent:default']);

    await telegramUpdate(callbackUpdate(12, 'mi:rent:default'));
    await telegramUpdate(callbackUpdate(13, 'mi:s:manual'));
    await telegramUpdate(messageUpdate(14, start));
    await telegramUpdate(callbackUpdate(15, 'mi:f:regular'));
    await telegramUpdate(callbackUpdate(151, 'mi:bond:none'));
    expect(String(lastReply(telegram).text)).toContain('existing tenant Reference recN9');
    expect(String(lastReply(telegram).text)).toContain('*Bond:* none');
    await telegramUpdate(callbackUpdate(16, confirmButton(telegram, 'mi:confirm')));

    expect(await stored('tenants')).toEqual(tenants);
    expect(await stored('tenancies')).toMatchObject([{ room_id: 'recR1', tenant_id: 'recN9', start_date: start }]);
    expect(String(lastReply(telegram).text)).toContain('Move-in saved');
    expect(buttonData(telegram)).not.toContain('mi:notes:skip');
    expect(texts(telegram).some((text) => /notes/i.test(text))).toBe(false);
    expect(await readSession()).toBeNull();
  });

  it('create new after a name match asks for notes', async () => {
    const telegram = stubTelegram(2);
    await seedSession({ ...BASE_SESSION, step: 'mi_choose_tenant', tenantName: 'Sun Peng', tenantId: 'recN9', tenantMatches: ['recN9'] });

    await telegramUpdate(callbackUpdate(17, 'mi:tenant:new'));

    expect(buttonData([lastReply(telegram)])).toEqual(['mi:notes:skip']);
    const session = await readSession();
    expect(session.step).toBe('mi_enter_notes');
    expect(session.tenantId).toBeUndefined();
  });

  it('typed notes are saved on the new tenant', async () => {
    const telegram = stubTelegram(5);
    await seedSession({ ...BASE_SESSION, step: 'mi_enter_notes', tenantName: 'Sun Peng' });

    await telegramUpdate(messageUpdate(18, 'Pays by WeChat_Pay'));

    expect((await readSession()).tenantNotes).toBe('Pays by WeChat_Pay');
    expect((await readSession()).step).toBe('mi_enter_rent');
    expect(buttonData([lastReply(telegram)])).toEqual(['mi:rent:default']);

    const { tenantNotes } = await readSession();
    const confirm = await showConfirm(telegram, futureFirst(), 'none', { tenantNotes });
    expect(String(lastReply(telegram).text)).toContain('*Notes:* Pays by WeChat\\_Pay');
    await telegramUpdate(callbackUpdate(19, confirm));

    expect(await stored('tenants')).toMatchObject([{ name: 'Sun Peng', notes: 'Pays by WeChat_Pay' }]);
  });

  it('handover button starts with the room set', async () => {
    const telegram = stubTelegram(2);
    await insert('rooms', { id: 'recR2', property_id: 'recH1', code: '1A', default_cents: 120_000, status: 'Vacant' });

    await telegramUpdate(callbackUpdate(20, 'mi:r:recR1'));

    expect(String(lastReply(telegram).text)).toContain("tenant's name");
    expect(await readSession()).toEqual({
      ...BASE_SESSION,
      step: 'mi_enter_name',
    });
  });

  it('handover button for a missing room says so', async () => {
    const telegram = stubTelegram(2);

    await telegramUpdate(callbackUpdate(21, 'mi:r:recGONE'));

    expect(String(lastReply(telegram).text)).toContain('This room is unavailable');
    expect(await readSession()).toBeNull();
  });

  it('rent text goes to move-in, not /pay', async () => {
    const telegram = stubTelegram(1);
    await seedSession({ ...BASE_SESSION, step: 'mi_enter_rent', tenantName: 'Sun Peng' });

    await telegramUpdate(messageUpdate(30, '1650'));

    const session = await readSession();
    expect(session.monthlyRent).toBe(1650);
    expect(session.step).toBe('mi_select_start');
    expect(buttonData(telegram).some((data) => data.startsWith('method:'))).toBe(false);
    expect(buttonData([lastReply(telegram)])).toEqual(['mi:s:today', 'mi:s:next1', 'mi:s:manual']);
  });

  it('bad rent is rejected and nothing is written', async () => {
    const telegram = stubTelegram(1);
    await seedSession({ ...BASE_SESSION, step: 'mi_enter_rent', tenantName: 'Sun Peng' });
    const before = await snapshot();

    await telegramUpdate(messageUpdate(31, 'lots'));

    expect(String(lastReply(telegram).text)).toContain('Invalid amount');
    expect((await readSession()).step).toBe('mi_enter_rent');
    expect(await snapshot()).toEqual(before);
  });

  it('1st of next month and today buttons set the start date', async () => {
    const today = melbourneDateISO();
    const next1 = `${addMonths(periodOf(today), 1)}-01`;
    const telegram = stubTelegram(4);
    const selectStart = { ...BASE_SESSION, step: 'mi_select_start', tenantName: 'Sun Peng', monthlyRent: 1500 };
    await seedSession(selectStart);

    await telegramUpdate(callbackUpdate(32, 'mi:s:next1'));
    expect((await readSession()).startDate).toBe(next1);
    expect(buttonData([lastReply(telegram)])).toEqual(['mi:f:regular']);

    await seedSession(selectStart);
    await telegramUpdate(callbackUpdate(33, 'mi:s:today'));
    expect((await readSession()).startDate).toBe(today);
    expect((await readSession()).step).toBe('mi_select_first');
  });

  it('part month with the suggested amount', async () => {
    const start = `${addMonths(periodOf(melbourneDateISO()), 3)}-20`;
    const suggested = partMonthAmount(1500, start);
    const telegram = stubTelegram(8);
    await seedSession({ ...BASE_SESSION, step: 'mi_select_first', tenantName: 'Sun Peng', monthlyRent: 1500, startDate: start });

    await telegramUpdate(callbackUpdate(40, 'mi:f:part'));
    expect(buttonData([lastReply(telegram)])).toEqual(['mi:amt:suggested']);

    await telegramUpdate(callbackUpdate(41, 'mi:amt:suggested'));
    await telegramUpdate(callbackUpdate(411, 'mi:bond:none'));
    await telegramUpdate(callbackUpdate(42, confirmButton(telegram, 'mi:confirm')));

    const [tenancy] = await stored('tenancies');
    expect(tenancy).toMatchObject({ start_date: start, due_day: 1, monthly_cents: 150_000 });
    expect(await stored('charges')).toMatchObject([{
      label: `6B-R6 Sun Peng ${periodOf(start)} Rent`, tenancy_id: tenancy!.id, kind: 'Rent',
      period: periodOf(start), due_date: start, amount_cents: Math.round(suggested * 100),
    }]);
  });

  it('part month with a typed amount', async () => {
    const start = `${addMonths(periodOf(melbourneDateISO()), 3)}-20`;
    const telegram = stubTelegram(3);
    await seedSession({
      ...BASE_SESSION, step: 'mi_enter_first_amount', tenantName: 'Sun Peng', monthlyRent: 1500,
      startDate: start, firstOption: 'part_month',
    });

    await telegramUpdate(messageUpdate(43, '600'));

    const session = await readSession();
    expect(session.step).toBe('mi_enter_bond');
    expect(session.firstAmount).toBe(600);
    expect(buttonData([lastReply(telegram)])).toEqual(['mi:bond:suggested', 'mi:bond:none']);

    await telegramUpdate(callbackUpdate(431, 'mi:bond:none'));
    expect((await readSession()).step).toBe('mi_confirm');
    expect(String(lastReply(telegram).text)).toContain(`${periodOf(start)} · ${start} · $600.00`);
  });

  it('a start this month confirmed on or after the 15th UTC saves this month and next month', async () => {
    // The 20th in both UTC and Melbourne: the generator has already made next month's charges.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-20T01:00:00Z'));
    const telegram = stubTelegram(6);
    await seedSession({
      ...BASE_SESSION, step: 'mi_select_first', tenantName: 'Sun Peng', monthlyRent: 1500, startDate: '2026-11-18',
    });

    await telegramUpdate(callbackUpdate(45, 'mi:f:regular'));
    await telegramUpdate(callbackUpdate(451, 'mi:bond:none'));
    const confirm = String(lastReply(telegram).text);
    expect(confirm).toContain('2026-11 · 2026-11-18 · $1,500.00');
    expect(confirm).toContain('2026-12 · 2026-12-18 · $1,500.00');

    await telegramUpdate(callbackUpdate(46, confirmButton(telegram, 'mi:confirm')));

    const [tenancy] = await stored('tenancies');
    const charges = await stored('charges');
    expect(charges).toMatchObject([
      {
        label: '6B-R6 Sun Peng 2026-11 Rent', tenancy_id: tenancy!.id, kind: 'Rent',
        period: '2026-11', due_date: '2026-11-18', amount_cents: 150_000,
      },
      {
        label: '6B-R6 Sun Peng 2026-12 Rent', tenancy_id: tenancy!.id, kind: 'Rent',
        period: '2026-12', due_date: '2026-12-18', amount_cents: 150_000,
      },
    ]);
    expect(await stored('rooms')).toMatchObject([{ id: 'recR1', status: 'Occupied' }]);
    const done = String(lastReply(telegram).text);
    expect(done).toContain('Move-in saved');
    expect(done).toContain(`2026-11 rent charge, $1,500.00 due 2026-11-18: Reference ${charges[0]!.id}`);
    expect(done).toContain(`2026-12 rent charge, $1,500.00 due 2026-12-18: Reference ${charges[1]!.id}`);
    expect(done).toContain('Room 6B-R6 marked Occupied: Reference recR1');
    expect(await readSession()).toBeNull();
  });

  it.each([
    ['tenancy', 'tenancies', 'INSERT'],
    ['rent charge', 'charges', 'INSERT'],
    ['room status', 'rooms', 'UPDATE'],
  ] as const)('saves nothing, not even the tenant, when the %s write is refused', async (_, table, method) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(8);
    const today = melbourneDateISO();
    const before = await snapshot();
    const confirm = await showConfirm(telegram, today);
    await rejectWrites(table, method);

    await telegramUpdate(callbackUpdate(50, confirm));

    expect(await snapshot()).toEqual(before);
    expect(lastReply(telegram).text).toBe('Move-in not saved. Review the room and agreements again.');
    expect(error.mock.calls).toEqual([['[payment-bot] movein failed: create Tenants: request failed']]);
    expect(JSON.stringify(telegram) + loggedText(error)).not.toContain(PRIVATE_DETAIL);
    expect(await readSession()).toBeNull();

    await allowWrites(table, method);
    await telegramUpdate(callbackUpdate(501, await showConfirm(telegram, today)));
    expect(String(lastReply(telegram).text)).toContain('Move-in saved');
  });

  it('says the move-in may have saved when the reply is lost, and does not try again', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(6);
    const before = await snapshot();
    const confirm = await showConfirm(telegram, futureFirst());
    const batch = loseBatch('before commit');

    await telegramUpdate(callbackUpdate(51, confirm));

    expect(lastReply(telegram).text).toBe(
      `Move-in status uncertain. Check your rental records before retrying. Reference ${confirm.split(':')[2]}.`,
    );
    expect(error.mock.calls).toEqual([['[payment-bot] movein failed: create Tenants: request failed']]);
    expect(JSON.stringify(telegram) + loggedText(error)).not.toContain(PRIVATE_DETAIL);
    expect(await readSession()).toBeNull();

    await telegramUpdate(callbackUpdate(511, confirm));
    expect(String(lastReply(telegram).text)).toContain('expired');
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toEqual(before);
  });

  it('reports the move-in as saved once when the reply is lost after the save', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(4);
    const confirm = await showConfirm(telegram, futureFirst(), 'suggested');
    const batch = loseBatch('after commit');

    await telegramUpdate(callbackUpdate(512, confirm));

    const [tenant] = await stored('tenants');
    const [tenancy] = await stored('tenancies');
    const charges = await stored('charges');
    expect(await stored('tenants')).toHaveLength(1);
    expect(await stored('tenancies')).toHaveLength(1);
    expect(charges.map((charge) => charge.kind)).toEqual(['Rent', 'Bond']);
    const done = String(lastReply(telegram).text);
    expect(done).toContain('Move-in saved');
    for (const saved of [tenant!, tenancy!, ...charges]) expect(done).toContain(`Reference ${saved.id}`);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    expect(await readSession()).toBeNull();
  });

  it('a refused first write says nothing was saved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(4);
    const before = await snapshot();
    const confirm = await showConfirm(telegram, futureFirst());
    await rejectWrites('tenants', 'INSERT');

    await telegramUpdate(callbackUpdate(52, confirm));

    expect(String(lastReply(telegram).text)).toContain('Move-in not saved');
    expect(await snapshot()).toEqual(before);
    expect(await readSession()).toBeNull();
  });

  it('occupied room warning', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-03T01:00:00Z'));
    await insert('tenancies', {
      id: 'recT0', label: 'Last tenant', room_id: 'recR1', start_date: '2026-01-01', end_date: '2026-11-20',
    });
    const telegram = stubTelegram(6);
    await seedSession({
      ...BASE_SESSION, roomOccupied: true, step: 'mi_select_first', tenantName: 'Sun Peng',
      monthlyRent: 1500, startDate: '2026-12-01',
    });

    await telegramUpdate(callbackUpdate(60, 'mi:f:regular'));
    await telegramUpdate(callbackUpdate(601, 'mi:bond:none'));

    const text = String(lastReply(telegram).text);
    expect(text).toContain('Last move-out 2026-11-20 · 10 full vacant days');
    expect(text).toContain('Room 6B-R6 today · *Occupied*');
    expect(text).not.toContain('Same-day handover');
    expect((await readSession()).step).toBe('mi_confirm');

    await showConfirm(telegram, '2026-11-20');
    expect(String(lastReply(telegram).text)).toContain('⚠️ *Same-day handover.*');
    expect((await readSession()).step).toBe('mi_confirm');
  });

  it('start date too far in the past is rejected', async () => {
    const telegram = stubTelegram(1);
    await seedSession({ ...BASE_SESSION, step: 'mi_enter_start', tenantName: 'Sun Peng', monthlyRent: 1500 });

    await telegramUpdate(messageUpdate(70, addDaysISO(melbourneDateISO(), -61)));

    expect(String(lastReply(telegram).text)).toContain('❌');
    expect(String(lastReply(telegram).text)).toContain('60 days');
    expect((await readSession()).step).toBe('mi_enter_start');
  });

  it('/cancel mid-flow writes nothing', async () => {
    const telegram = stubTelegram(3);
    const before = await snapshot();
    await showConfirm(telegram, futureFirst());

    await telegramUpdate(messageUpdate(80, '/cancel'));

    expect(String(lastReply(telegram).text)).toContain('Cancelled');
    expect(await readSession()).toBeNull();
    expect(await snapshot()).toEqual(before);
  });

  it('cancel button clears a move-in session', async () => {
    const telegram = stubTelegram(4);
    const before = await snapshot();
    await showConfirm(telegram, futureFirst());

    await telegramUpdate(callbackUpdate(81, confirmButton(telegram, 'mi:cancel')));

    expect(String(lastReply(telegram).text)).toContain('Move-in cancelled');
    expect(await readSession()).toBeNull();
    expect(await snapshot()).toEqual(before);
  });

  it('second confirm writes nothing and says to check the rental records', async () => {
    const telegram = stubTelegram(4);
    const before = await snapshot();
    const { button, session } = await showSaving(telegram);

    await telegramUpdate(callbackUpdate(90, button));

    const reply = lastReply(telegram);
    expect(String(reply.text)).toBe(STARTED);
    expect(reply.parse_mode).toBeUndefined();
    expect(await readSession()).toEqual(session);
    expect(await snapshot()).toEqual(before);
  });

  it('cancel during a save says the save may have finished', async () => {
    const telegram = stubTelegram(4);
    const { session } = await showSaving(telegram);

    await telegramUpdate(callbackUpdate(92, 'mi:cancel'));

    expect(String(lastReply(telegram).text)).toBe(STARTED);
    expect(await readSession()).toEqual(session);
  });

  it('two Confirm taps at the same time save once', async () => {
    const telegram = stubTelegram(6);
    const confirm = await showConfirm(telegram, futureFirst());
    const batch = db.batch.bind(db);
    const taps: Promise<Response>[] = [];
    const otherTapAnswered = () => Promise.race(taps);
    const saves = vi.spyOn(db, 'batch').mockImplementation(async (statements) => {
      await otherTapAnswered();
      return batch(statements);
    });

    taps.push(telegramUpdate(callbackUpdate(100, confirm)), telegramUpdate(callbackUpdate(101, confirm)));
    await Promise.all(taps);

    expect(saves).toHaveBeenCalledTimes(1);
    expect(await stored('tenants')).toHaveLength(1);
    expect(await stored('tenancies')).toHaveLength(1);
    expect(await stored('charges')).toHaveLength(1);
    const replies = texts(telegram);
    expect(replies.filter((text) => text.includes('Move-in saved'))).toHaveLength(1);
    expect(replies.filter((text) => text === STARTED)).toHaveLength(1);
    expect(await readSession()).toBeNull();
  });

  it('points to the records when a used Confirm still finds its old session', async () => {
    const telegram = stubTelegram(6);
    const confirm = await showConfirm(telegram, futureFirst());
    const session = await readSession();
    await telegramUpdate(callbackUpdate(104, confirm));
    const saved = await snapshot();
    expect(saved.tenancies).toHaveLength(1);
    await seedSession(session);

    await telegramUpdate(callbackUpdate(105, confirm));

    const reply = lastReply(telegram);
    expect(reply.text).toBe(STARTED);
    expect(reply.message_id).toBeUndefined();
    expect(await snapshot()).toEqual(saved);
    expect(await readSession()).toEqual(session);
  });

  it('a Confirm from an older screen does not save the current move-in', async () => {
    const telegram = stubTelegram(7);
    const before = await snapshot();
    const older = await showConfirm(telegram, futureFirst(), 'none', { tenantName: 'Tenant A' });
    await telegramUpdate(messageUpdate(1021, '/cancel'));
    await showConfirm(telegram, futureFirst(), 'none', { tenantName: 'Tenant B' });
    const current = await readSession();

    await telegramUpdate(callbackUpdate(102, older));

    expect(String(lastReply(telegram).text)).toContain('expired');
    expect(current.tenantName).toBe('Tenant B');
    expect(await readSession()).toEqual(current);
    expect(await snapshot()).toEqual(before);
  });

  it('a Confirm button with no operation ID is out of date', async () => {
    // Buttons sent before operation IDs were added carry plain `mi:confirm`.
    const telegram = stubTelegram(4);
    const before = await snapshot();
    await showConfirm(telegram, futureFirst());

    await telegramUpdate(callbackUpdate(103, 'mi:confirm'));

    expect(String(lastReply(telegram).text)).toContain('expired');
    expect((await readSession()).step).toBe('mi_confirm');
    expect(await snapshot()).toEqual(before);
  });

  it('shows the confirm screen again when the charges changed since it was shown', async () => {
    // Shown just before the charge run at 00:00 UTC on the 15th, confirmed just after it.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-14T23:59:00Z'));
    const before = await snapshot();
    const telegram = stubTelegram(10);
    await seedSession({
      ...BASE_SESSION, step: 'mi_select_first', tenantName: 'Sun Peng', monthlyRent: 1500, startDate: '2026-11-18',
    });
    await telegramUpdate(callbackUpdate(104, 'mi:f:regular'));
    await telegramUpdate(callbackUpdate(1041, 'mi:bond:none'));
    const shown = String(lastReply(telegram).text);
    expect(shown).toContain('2026-11 · 2026-11-18 · $1,500.00');
    expect(shown).not.toContain('2026-12');
    const firstConfirm = confirmButton(telegram, 'mi:confirm');

    vi.setSystemTime(new Date('2026-11-15T00:01:00Z'));
    await telegramUpdate(callbackUpdate(105, firstConfirm));

    expect(await snapshot()).toEqual(before);
    const again = String(lastReply(telegram).text);
    expect(again).toContain('The charges changed since you saw this screen');
    expect(again).toContain('2026-11 · 2026-11-18 · $1,500.00');
    expect(again).toContain('2026-12 · 2026-12-18 · $1,500.00');
    const secondConfirm = confirmButton(telegram, 'mi:confirm');
    expect(secondConfirm).not.toBe(firstConfirm);
    expect((await readSession()).step).toBe('mi_confirm');

    // The old screen's button no longer saves anything.
    await telegramUpdate(callbackUpdate(106, firstConfirm));
    expect(String(lastReply(telegram).text)).toContain('expired');
    expect(await snapshot()).toEqual(before);

    await telegramUpdate(callbackUpdate(107, secondConfirm));

    expect((await stored('charges')).map((charge) => charge.period)).toEqual(['2026-11', '2026-12']);
    expect(String(lastReply(telegram).text)).toContain('Move-in saved');
  });

  it('a typed bond amount goes on the confirm screen and is saved', async () => {
    const start = futureFirst();
    const telegram = stubTelegram(3);
    await seedSession(bondSession(start));

    await telegramUpdate(messageUpdate(110, '$1,200'));
    expect((await readSession()).bond).toBe(1200);
    expect(String(lastReply(telegram).text)).toContain(`• Bond · ${start} · $1,200.00`);

    await telegramUpdate(callbackUpdate(111, confirmButton(telegram, 'mi:confirm')));

    expect(await stored('charges')).toMatchObject([
      { kind: 'Rent', amount_cents: 150_000 },
      { kind: 'Bond', period: null, due_date: start, amount_cents: 120_000 },
    ]);
    expect(String(lastReply(telegram).text)).toContain('Move-in saved');
  });

  it('a bad bond amount is rejected and the bond step stays', async () => {
    const telegram = stubTelegram(1);
    const session = bondSession(futureFirst());
    await seedSession(session);

    await telegramUpdate(messageUpdate(112, 'one month'));

    expect(String(lastReply(telegram).text)).toContain('Invalid amount');
    expect(await readSession()).toEqual(session);
  });

  it('No bond saves no Bond charge', async () => {
    const telegram = stubTelegram(4);
    const confirm = await showConfirm(telegram, futureFirst());

    await telegramUpdate(callbackUpdate(113, confirm));

    expect((await stored('charges')).map((charge) => charge.kind)).toEqual(['Rent']);
    const done = String(lastReply(telegram).text);
    expect(done).toContain('Move-in saved');
    expect(done).not.toContain('Bond');
  });

  it('a refused bond write comes last and undoes the rest of the move-in', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(4);
    const before = await snapshot();
    const confirm = await showConfirm(telegram, melbourneDateISO(), 'suggested');
    await rejectWrites('charges', 'INSERT', `NEW.kind='Bond'
      AND EXISTS (SELECT 1 FROM tenants)
      AND EXISTS (SELECT 1 FROM charges WHERE kind='Rent' AND tenancy_id=NEW.tenancy_id)
      AND EXISTS (SELECT 1 FROM rooms WHERE id='recR1' AND status='Occupied')`);

    await telegramUpdate(callbackUpdate(114, confirm));

    expect(lastReply(telegram).text).toBe('Move-in not saved. Review the room and agreements again.');
    expect(await snapshot()).toEqual(before);
    expect(await readSession()).toBeNull();
  });

  it('a confirm screen saved before the bond step existed has expired', async () => {
    const telegram = stubTelegram(4);
    const before = await snapshot();
    const confirm = await showConfirm(telegram, futureFirst());
    await seedSession({ ...await readSession(), bond: undefined });

    await telegramUpdate(callbackUpdate(115, confirm));

    expect(String(lastReply(telegram).text)).toContain('expired');
    expect(await snapshot()).toEqual(before);
  });

  it('stale confirm during /pay writes nothing', async () => {
    const telegram = stubTelegram(2);
    const paySession = { flow: 'pay', step: 'enter_amount', tenancyId: 'recT1' };
    await seedSession(paySession);
    const before = await snapshot();

    await telegramUpdate(callbackUpdate(91, CONFIRM));

    expect(String(lastReply(telegram).text)).toContain('expired');
    expect(await readSession()).toEqual(paySession);
    expect(await snapshot()).toEqual(before);
  });

  it('reports a rooms read failure without the database error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(1);
    failReads();

    await telegramUpdate(messageUpdate(95, '/movein'));

    const text = String(lastReply(telegram).text);
    expect(text).toContain('Failed to load rooms');
    expect(text).not.toContain(PRIVATE_DETAIL);
    expect(error).toHaveBeenCalledWith('[payment-bot] movein failed: read Rooms: request failed');
    expect(loggedText(error)).not.toContain(PRIVATE_DETAIL);
  });

  it('reports a name lookup failure and ends the flow', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(1);
    await seedSession({ ...BASE_SESSION, step: 'mi_enter_name' });
    failReads();

    await telegramUpdate(messageUpdate(96, 'Sun Peng'));

    const text = String(lastReply(telegram).text);
    expect(text).toContain('Failed to look up tenants');
    expect(text).not.toContain(PRIVATE_DETAIL);
    expect(error).toHaveBeenCalledWith('[payment-bot] movein failed: read Tenants: request failed');
    expect(loggedText(error)).not.toContain(PRIVATE_DETAIL);
    expect(await readSession()).toBeNull();
  });
});
