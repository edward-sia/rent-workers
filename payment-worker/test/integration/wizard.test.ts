import { fetchMock } from 'cloudflare:test';
import { addDaysISO } from '@rent/tenancy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { melbourneDateISO } from '../../src/format';
import {
  PRIVATE_DETAIL,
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
  sql,
  stored,
  telegramUpdate,
  texts,
} from './d1-bot';
import {
  OP_ID,
  TELEGRAM_ORIGIN,
  buttonData,
  callbackUpdate,
  confirmButton,
  loggedText,
  messageUpdate,
  stubTelegram,
  testEnv,
} from './helpers';

beforeEach(async () => {
  await migrate();
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
  fetchMock.deactivate();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const BILL = {
  id: 'recC1', tenancy_id: 'recT1', label: '6B Sun Peng 2026-05 Rent', kind: 'Rent',
  period: '2026-05', due_date: '2026-05-01', amount_cents: 165_000,
};

async function seedRental({ tenancy = '6B Sun Peng', tenant = 'Sun Peng', bill = {} } = {}): Promise<void> {
  await insert('properties', { id: 'recH1', name: '6B House', mode: 'By room' });
  await insert('rooms', { id: 'recR1', property_id: 'recH1', code: '6B-R6', default_cents: 165_000, status: 'Occupied' });
  await insert('tenants', { id: 'recN1', name: tenant });
  await insert('tenancies', {
    id: 'recT1', label: tenancy, room_id: 'recR1', tenant_id: 'recN1',
    start_date: '2026-01-01', due_day: 1, monthly_cents: 165_000,
  });
  await insert('charges', { ...BILL, ...bill });
}

const receipt = (id: string, chargeId: string, cents: number) =>
  ({ id, charge_id: chargeId, label: 'Earlier receipt', amount_cents: cents });

const PAY_CONFIRM_SESSION = {
  flow: 'pay', step: 'confirm', tenancyId: 'recT1', tenancyLabel: '6B Sun Peng',
  tenantId: 'recN1', tenantName: 'Sun Peng',
  chargeId: 'recC1', chargeLabel: '6B Sun Peng 2026-05 Rent', chargeBalance: 1650,
  amount: 1650, method: 'Cash', date: '2026-05-01', opId: OP_ID,
};

const SAVED_PAYMENT = {
  charge_id: 'recC1', amount_cents: 165_000, paid_date: '2026-05-01', method: 'Cash',
  label: 'Sun Peng 2026-05-01 $1,650.00',
};

function holdBatch() {
  const batch = db.batch.bind(db);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const save = vi.spyOn(db, 'batch').mockImplementation(async (statements) => {
    await held;
    return batch(statements);
  });
  return { save, release };
}

describe('payment wizard', () => {
  it('replies to non-authorized Telegram users without writing session state', async () => {
    const telegramPayloads = stubTelegram(1);

    const res = await telegramUpdate(messageUpdate(1, '/pay', 999));

    expect(res.status).toBe(200);
    expect(await testEnv.SESSION_KV.get('session:999')).toBeNull();
    expect(telegramPayloads.some(payload => String(payload.text).includes('Unauthorised'))).toBe(true);
  });

  it.each([
    { input: 'button', amount: 1520.25, cents: 152_025, shown: '$1,520.25' },
    { input: 'typed', amount: 500, cents: 50_000, shown: '$500.00' },
  ])('records the $input amount only after confirmation', async ({ input, amount, cents, shown }) => {
    const telegramPayloads = stubTelegram(input === 'button' ? 13 : 12);
    await seedRental({ bill: { label: 'May rent', amount_cents: 202_025 } });
    await insert('payments', receipt('recP0', 'recC1', 50_000));
    const before = await snapshot();

    await telegramUpdate(messageUpdate(1, '/pay'));
    await telegramUpdate(callbackUpdate(2, 'tenancy:recT1'));
    await telegramUpdate(callbackUpdate(3, 'charge:recC1'));
    const prompt = telegramPayloads.at(-1);
    expect(prompt.text).toContain('$1,520.25');
    expect(prompt.text).toContain('type');
    expect(JSON.stringify(prompt.reply_markup)).toContain('Use $1,520.25');
    const [full] = buttonData([prompt]);
    expect(full).toBeDefined();
    await telegramUpdate(input === 'button' ? callbackUpdate(4, full!) : messageUpdate(4, String(amount)));
    expect(buttonData([telegramPayloads.at(-1)])).toEqual(['method:Cash', 'method:Bank Transfer']);
    await telegramUpdate(callbackUpdate(5, 'method:Cash'));
    const today = melbourneDateISO();
    await telegramUpdate(callbackUpdate(6, `date:${today}`));
    expect(await snapshot()).toEqual(before);
    expect(telegramPayloads.at(-1).text).toContain(input === 'button' ? '$0.00' : '$1,020.25');
    await telegramUpdate(callbackUpdate(7, confirmButton(telegramPayloads, 'confirm:yes')));

    const payments = await stored('payments');
    expect(payments).toHaveLength(2);
    expect(payments[1]).toMatchObject({
      charge_id: 'recC1',
      amount_cents: cents,
      paid_date: today,
      method: 'Cash',
      label: `Sun Peng ${today} ${shown}`,
      notes: expect.stringContaining('Recorded via payment-bot'),
    });
    expect(await stored('charges')).toEqual([{ ...before.charges![0], paid_cents: 50_000 + cents }]);
    expect(telegramPayloads.at(-1).text).toContain('Payment recorded');
    expect(telegramPayloads.at(-1).text).toContain(`Receipt ${payments[1]!.id}`);
    expect(await readSession()).toBeNull();
  });

  it.each(['full:recOld:1650', 'full:recC1:1500'])('ignores an outdated balance button %s', async (data) => {
    const telegram = stubTelegram(1);
    const session = { flow: 'pay', step: 'enter_amount', chargeId: 'recC1', chargeBalance: 1650 };
    await seedSession(session);

    await telegramUpdate(callbackUpdate(10, data));

    expect(telegram.at(-1).text).toContain('expired');
    expect(await readSession()).toEqual(session);
  });

  it('omits the shortcut if the charge has been paid since it was listed', async () => {
    const telegram = stubTelegram(2);
    await seedRental();
    await seedSession({ flow: 'pay', step: 'select_charge', tenancyId: 'recT1' });
    await insert('payments', receipt('recP0', 'recC1', 165_000));

    await telegramUpdate(callbackUpdate(11, 'charge:recC1'));

    expect(telegram.at(-1).text).toContain('$0.00');
    expect(buttonData(telegram)).toEqual([]);
  });

  it('keeps the session unchanged for an invalid amount', async () => {
    const telegramPayloads = stubTelegram(1);
    const seeded = {
      flow: 'pay',
      step: 'enter_amount',
      tenancyId: 'recT1',
      tenancyLabel: '6B Sun Peng',
      chargeId: 'recC1',
      chargeLabel: '6B Sun Peng 2026-05 Rent',
      chargeBalance: 1650,
    };
    await seedSession(seeded);

    await telegramUpdate(messageUpdate(20, 'abc'));

    expect(await readSession()).toEqual(seeded);
    expect(telegramPayloads.some(payload => String(payload.text).includes('Invalid amount'))).toBe(true);
  });

  it('keeps the session unchanged for an invalid manual date', async () => {
    const telegramPayloads = stubTelegram(1);
    const seeded = {
      flow: 'pay',
      step: 'enter_date',
      tenancyId: 'recT1',
      tenancyLabel: '6B Sun Peng',
      chargeId: 'recC1',
      chargeLabel: '6B Sun Peng 2026-05 Rent',
      chargeBalance: 1650,
      amount: 1650,
      method: 'Cash',
    };
    await seedSession(seeded);

    await telegramUpdate(messageUpdate(30, '2026-13-01'));

    expect(await readSession()).toEqual(seeded);
    expect(telegramPayloads.some(payload => String(payload.text).includes('Invalid date'))).toBe(true);
  });

  it('/pay orders the actual buttons by balance group and earliest outstanding charge', async () => {
    const replies = stubTelegram(1);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-10T00:00:00Z') });
    await insert(
      'tenancies',
      { id: 'recLater', label: 'Abe', start_date: '2026-05-01', due_day: 1 },
      { id: 'recA', label: 'Anne', start_date: '2026-01-01', due_day: 28 },
      { id: 'recB', label: 'Ben' },
      { id: 'recC', label: 'Cal', end_date: '2025-12-31' },
      { id: 'recSooner', label: 'Zoe', start_date: '2026-01-01', due_day: 12 },
    );
    await insert(
      'charges',
      { id: 'rec1', tenancy_id: 'recB', label: 'Rent', kind: 'Rent', due_date: '2026-01-01', amount_cents: 10_000 },
      { id: 'rec2', tenancy_id: 'recC', label: 'Rent', kind: 'Rent', due_date: '2026-02-01', amount_cents: 2_500 },
      { id: 'rec3', tenancy_id: 'recC', label: 'Bond', kind: 'Bond', due_date: '2025-12-01', amount_cents: 5_000 },
    );
    await insert('payments', receipt('recP0', 'rec3', 2_500));

    await telegramUpdate(messageUpdate(69, '/pay'));

    expect(buttonData(replies)).toEqual([
      'tenancy:recC', 'tenancy:recB', 'tenancy:recSooner', 'tenancy:recA', 'tenancy:recLater',
    ]);
    expect(JSON.stringify(replies)).toContain('Cal 🔴 $50.00');
    expect(JSON.stringify(replies)).toContain('Anne ✅');
  });

  it('keeps the picker usable when the extra charge read fails', async () => {
    const replies = stubTelegram(1);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await insert(
      'tenancies',
      { id: 'recA', label: 'Anne' },
      { id: 'recC', label: 'Cal' },
      { id: 'recB', label: 'Ben' },
    );
    await insert(
      'charges',
      { id: 'rec1', tenancy_id: 'recC', label: 'Rent', due_date: '2026-01-01', amount_cents: 5_000 },
      { id: 'rec2', tenancy_id: 'recB', label: 'Rent', due_date: '2026-02-01', amount_cents: 10_000 },
    );
    failReads(/^SELECT \* FROM charges WHERE amount_cents/);

    await telegramUpdate(messageUpdate(68, '/pay'));

    expect(buttonData(replies)).toEqual(['tenancy:recB', 'tenancy:recC', 'tenancy:recA']);
    expect(error).toHaveBeenCalledWith('[payment-bot] pay failed: sort by outstanding charges: request failed');
    expect(JSON.stringify(replies) + loggedText(error)).not.toContain(PRIVATE_DETAIL);
  });

  it('/pay lists active tenancies and ended ones that still owe', async () => {
    const replies = stubTelegram(1);
    const today = melbourneDateISO();
    await insert(
      'tenancies',
      { id: 'recOpen', label: 'A no end date' },
      { id: 'recTomorrow', label: 'B ends tomorrow', end_date: addDaysISO(today, 1) },
      { id: 'recToday', label: 'C ended today', end_date: today },
      { id: 'recSettled', label: 'D ended and paid', end_date: addDaysISO(today, -30) },
      { id: 'recTodayOwing', label: 'E ended today owing', end_date: today },
      { id: 'recOwing', label: 'F ended owing', end_date: addDaysISO(today, -30) },
    );
    await insert(
      'charges',
      { id: 'rec1', tenancy_id: 'recSettled', label: 'Rent', due_date: '2026-01-01', amount_cents: 10_000 },
      { id: 'rec2', tenancy_id: 'recTodayOwing', label: 'Rent', due_date: '2026-01-01', amount_cents: 10_000 },
      { id: 'rec3', tenancy_id: 'recOwing', label: 'Rent', due_date: '2026-02-01', amount_cents: 10_000 },
    );
    await insert('payments', receipt('recP0', 'rec1', 10_000), receipt('recP1', 'rec3', 9_999));

    await telegramUpdate(messageUpdate(70, '/pay'));

    expect(buttonData(replies)).toEqual([
      'tenancy:recTodayOwing', 'tenancy:recOwing', 'tenancy:recOpen', 'tenancy:recTomorrow',
    ]);
    expect(JSON.stringify(replies)).toContain('F ended owing 🔴 $0.01');
  });

  it('/cancel lists all commands', async () => {
    const telegramPayloads = stubTelegram(1);

    await telegramUpdate(messageUpdate(71, '/cancel'));

    const text = String(telegramPayloads[0]?.text);
    expect(text).toContain('/movein');
    expect(text).toContain('/moveout');
  });

  it('clears the session on /cancel', async () => {
    const telegramPayloads = stubTelegram(1);
    await seedSession({ step: 'confirm' });

    await telegramUpdate(messageUpdate(40, '/cancel'));

    expect(await readSession()).toBeNull();
    expect(telegramPayloads.some(payload => String(payload.text).includes('Cancelled'))).toBe(true);
  });

  it('says nothing was saved, without the database error, when the payment is refused', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegramPayloads = stubTelegram(2);
    await seedRental();
    await seedSession(PAY_CONFIRM_SESSION);
    await rejectWrites('payments', 'INSERT');
    const before = await snapshot();

    await telegramUpdate(callbackUpdate(45, `confirm:yes:${OP_ID}`));

    expect(lastReply(telegramPayloads).text)
      .toBe('The payment could not be applied. Nothing was saved. Review the bill with /pay.');
    expect(error.mock.calls).toEqual([['[payment-bot] pay failed: create Payments: request failed']]);
    expect(JSON.stringify(telegramPayloads) + loggedText(error)).not.toContain(PRIVATE_DETAIL);
    expect(await snapshot()).toEqual(before);
    expect((await sql('SELECT * FROM operations').all()).results).toEqual([]);
    expect(await readSession()).toBeNull();
  });

  it('rejects an old Confirm with fractional cents before submitting any payment', async () => {
    const telegram = stubTelegram(2);
    await seedRental();
    await seedSession({ ...PAY_CONFIRM_SESSION, amount: 1.005 });
    const before = await snapshot();
    const batch = vi.spyOn(db, 'batch');

    await telegramUpdate(callbackUpdate(51, `confirm:yes:${OP_ID}`));

    expect(telegram.at(-1).text).toContain('Session expired. Use /pay');
    expect(batch).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
    expect(await readSession()).toBeNull();
  });

  it.each([
    { moment: 'before commit', saved: 0 },
    { moment: 'after commit', saved: 1 },
  ] as const)('requires a manual check when the reply is lost $moment and the outcome cannot be read', async ({ moment, saved }) => {
    const telegram = stubTelegram(4);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await seedRental();
    await seedSession(PAY_CONFIRM_SESSION);
    const batch = loseBatch(moment);
    const reads = failReads(/FROM operations/);

    await telegramUpdate(callbackUpdate(52, `confirm:yes:${OP_ID}`));

    const reply = telegram.at(-1);
    expect(reply.text).toBe(`Payment status uncertain. Check the receipts before retrying. Reference ${OP_ID}.`);
    expect(reply.reply_markup).toBeUndefined();
    expect(JSON.stringify(telegram) + loggedText(error)).not.toContain(PRIVATE_DETAIL);
    expect(await readSession()).toBeNull();
    await telegramUpdate(callbackUpdate(53, `confirm:yes:${OP_ID}`));
    expect(telegram.at(-1).text).toContain('Session expired. Check the receipts');
    expect(batch).toHaveBeenCalledTimes(1);
    reads.mockRestore();
    expect(await stored('payments')).toHaveLength(saved);
    expect((await stored('charges'))[0]!.paid_cents).toBe(saved * 165_000);
  });

  it('leaves a payment lost before it was saved for manual verification without exposing the error', async () => {
    const telegram = stubTelegram(2);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await seedRental();
    await seedSession(PAY_CONFIRM_SESSION);
    const before = await snapshot();
    const batch = loseBatch('before commit');

    await telegramUpdate(callbackUpdate(54, `confirm:yes:${OP_ID}`));

    expect(telegram.at(-1).text).toContain('Payment status uncertain');
    expect(telegram.at(-1).text).toContain('Check the receipts before retrying');
    expect(JSON.stringify(telegram) + loggedText(error)).not.toContain(PRIVATE_DETAIL);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toEqual(before);
    expect(await readSession()).toBeNull();
  });

  it('reports one saved payment when only the reply to the save is lost', async () => {
    const telegram = stubTelegram(2);
    await seedRental();
    await seedSession(PAY_CONFIRM_SESSION);
    const batch = loseBatch('after commit');

    await telegramUpdate(callbackUpdate(55, `confirm:yes:${OP_ID}`));

    const payments = await stored('payments');
    expect(payments).toEqual([expect.objectContaining(SAVED_PAYMENT)]);
    expect(telegram.at(-1).text).toContain('Payment recorded');
    expect(telegram.at(-1).text).toContain(`Receipt ${payments[0]!.id}`);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await readSession()).toBeNull();
  });

  it('does not report a failed payment when Telegram cannot edit the saved receipt', async () => {
    await seedRental();
    await seedSession(PAY_CONFIRM_SESSION);
    const api = fetchMock.get(TELEGRAM_ORIGIN);
    api.intercept({ path: /answerCallbackQuery$/, method: 'POST' }).reply(200, { ok: true, result: true });
    api.intercept({ path: /editMessageText$/, method: 'POST' })
      .reply(400, { ok: false, error_code: 400, description: 'Cannot edit' });
    const fallback = stubTelegram(1);

    await telegramUpdate(callbackUpdate(53, `confirm:yes:${OP_ID}`));

    const payments = await stored('payments');
    expect(payments).toEqual([expect.objectContaining(SAVED_PAYMENT)]);
    expect(fallback[0].text).toContain('Payment recorded');
    expect(fallback[0].text).toContain(payments[0]!.id);
    expect(await readSession()).toBeNull();
  });

  it('two Confirm taps at the same time record one payment', async () => {
    const telegramPayloads = stubTelegram(4);
    await seedRental();
    await seedSession(PAY_CONFIRM_SESSION);

    const { save, release } = holdBatch();

    const taps = Promise.all([
      telegramUpdate(callbackUpdate(70, `confirm:yes:${OP_ID}`)),
      telegramUpdate(callbackUpdate(71, `confirm:yes:${OP_ID}`)),
    ]);
    try {
      await vi.waitFor(() => expect(texts(telegramPayloads)).toEqual([expect.stringContaining('already being saved')]));
    } finally {
      release();
      await taps;
    }

    expect(save).toHaveBeenCalledTimes(1);
    expect(await stored('payments')).toEqual([expect.objectContaining(SAVED_PAYMENT)]);
    expect((await stored('charges'))[0]!.paid_cents).toBe(165_000);
    const replies = texts(telegramPayloads);
    expect(replies.filter((text) => text.includes('Payment recorded'))).toHaveLength(1);
    expect(replies.filter((text) => text.includes('already being saved'))).toHaveLength(1);
    expect(await readSession()).toBeNull();
  });

  it('points to the receipts when a used Confirm still finds its old session', async () => {
    const telegram = stubTelegram(4);
    await seedRental();
    const session = { ...PAY_CONFIRM_SESSION, amount: 500 };
    await seedSession(session);
    await telegramUpdate(callbackUpdate(74, `confirm:yes:${OP_ID}`));
    const saved = await snapshot();
    expect(saved.payments).toHaveLength(1);
    await seedSession(session);

    await telegramUpdate(callbackUpdate(75, `confirm:yes:${OP_ID}`));

    const reply = lastReply(telegram);
    expect(reply.text).toBe(
      '⏳ This payment is already being saved, or the save has finished. Check the receipts before you try again.',
    );
    expect(reply.message_id).toBeUndefined();
    expect(await snapshot()).toEqual(saved);
    expect(await readSession()).toEqual(session);
  });

  it('a Confirm from an older screen does not record the current payment', async () => {
    const telegramPayloads = stubTelegram(4);
    await seedRental();
    const current = { ...PAY_CONFIRM_SESSION, opId: 'bbbbbbbbbbbb' };
    await seedSession(current);
    const before = await snapshot();

    await telegramUpdate(callbackUpdate(72, 'confirm:yes:aaaaaaaaaaaa'));
    await telegramUpdate(callbackUpdate(73, 'confirm:yes'));

    const replies = texts(telegramPayloads);
    expect(replies).toHaveLength(2);
    expect(replies.every((text) => text.includes('Session expired'))).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect(await readSession()).toEqual(current);
  });

  it('does not write a payment when confirm runs after the session expires', async () => {
    const telegramPayloads = stubTelegram(2);
    await seedRental();
    const before = await snapshot();

    await telegramUpdate(callbackUpdate(50, `confirm:yes:${OP_ID}`));

    expect(await snapshot()).toEqual(before);
    expect(await readSession()).toBeNull();
    expect(telegramPayloads.some(payload => String(payload.text).includes('Session expired'))).toBe(true);
  });

  it('does not advance to charge selection when the tenant has no outstanding charges', async () => {
    const telegramPayloads = stubTelegram(3);
    await seedRental();

    await telegramUpdate(messageUpdate(60, '/pay'));
    expect(buttonData(telegramPayloads)).toEqual(['tenancy:recT1']);
    // The charge was settled after the picker opened.
    await insert('payments', receipt('recP0', 'recC1', 165_000));
    await telegramUpdate(callbackUpdate(61, 'tenancy:recT1'));

    expect(await readSession()).toBeNull();
    expect(telegramPayloads.some(payload => String(payload.text).includes('no outstanding charges'))).toBe(true);
  });

  it('escapes stored labels interpolated into Telegram Markdown messages', async () => {
    const telegramPayloads = stubTelegram(10);
    await seedRental({
      tenancy: '6B A_B [Tenant](One) *VIP* `code`',
      tenant: 'Linked_[Renter] *One*',
      bill: { label: 'Rent_[May] (unit) *due* `soon`' },
    });

    await telegramUpdate(messageUpdate(70, '/pay'));
    await telegramUpdate(callbackUpdate(71, 'tenancy:recT1'));
    await telegramUpdate(callbackUpdate(72, 'charge:recC1'));
    await telegramUpdate(messageUpdate(73, '1650'));
    await telegramUpdate(callbackUpdate(74, 'method:Cash'));
    await telegramUpdate(callbackUpdate(75, 'date:2026-04-26'));

    const markdownPayloads = telegramPayloads
      .filter(payload => payload.parse_mode === 'Markdown')
      .map(payload => String(payload.text));

    expect(markdownPayloads.some(text =>
      text.includes('6B A\\_B \\[Tenant\\]\\(One\\) \\*VIP\\* \\`code\\`'),
    )).toBe(true);
    expect(markdownPayloads.some(text =>
      text.includes('Rent\\_\\[May\\] \\(unit\\) \\*due\\* \\`soon\\`'),
    )).toBe(true);
    expect(markdownPayloads.some(text => text.includes('Linked\\_\\[Renter\\] \\*One\\*'))).toBe(true);
    expect(markdownPayloads.some(text => text.includes('📋 *Confirm Payment*'))).toBe(true);
  });

  it('saves nothing when the linked renter changed after the review', async () => {
    const telegram = stubTelegram(2);
    await seedRental();
    await seedSession(PAY_CONFIRM_SESSION);
    await insert('tenants', { id: 'recN2', name: 'Sun Peng' });
    await sql('UPDATE tenancies SET tenant_id=? WHERE id=?', 'recN2', 'recT1').run();
    const before = await snapshot();

    await telegramUpdate(callbackUpdate(80, `confirm:yes:${OP_ID}`));

    expect(telegram.at(-1).text).toContain('The linked renter or agreement changed. Nothing was saved.');
    expect(await snapshot()).toEqual(before);
    expect(await readSession()).toBeNull();
  });
});
