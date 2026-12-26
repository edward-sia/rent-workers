import { fetchMock } from 'cloudflare:test';
import { addDaysISO, endOfMonthISO } from '@rent/tenancy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { melbourneDateISO } from '../../src/format';
import type { Env } from '../../src/types';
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
  telegramUpdate,
  texts,
} from './d1-bot';
import {
  OP_ID,
  USER_ID,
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
  await insert('properties', { id: 'recP1', name: 'Main', mode: 'By room' });
  await insert('rooms', { id: 'recR1', property_id: 'recP1', code: '6B-R6', status: 'Occupied' });
  await insert('tenancies', { id: 'recT1', label: '6B-R6 Sun Peng', room_id: 'recR1', start_date: '2026-01-01' });
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
  fetchMock.deactivate();
  vi.restoreAllMocks();
});

const SAVING = 'This operation has already started. Check your rental records before trying again.';
const CONFIRM_SESSION = {
  flow: 'moveout',
  step: 'mo_confirm',
  tenancyId: 'recT1',
  tenancyLabel: '6B-R6 Sun Peng',
  startDate: '2026-01-01',
  roomId: 'recR1',
  roomCode: '6B-R6',
  opId: OP_ID,
};
const CONFIRM = `mo:confirm:${OP_ID}`;

async function insertSecondTenancy(tenancy: Record<string, string> = {}): Promise<void> {
  await insert('rooms', { id: 'recR2', property_id: 'recP1', code: '7A', status: 'Occupied' });
  await insert('tenancies', {
    id: 'recT2', label: '7A Li Wei', room_id: 'recR2', start_date: '2026-01-01', ...tenancy,
  });
}

function rentCharge(id: string, label: string, dueDate: string, cents: number, tenancyId = 'recT1') {
  return { id, label, tenancy_id: tenancyId, kind: 'Rent', due_date: dueDate, amount_cents: cents };
}

async function reachConfirm(updateId: number, tenancyId = 'recT1'): Promise<void> {
  await telegramUpdate(messageUpdate(updateId, '/moveout'));
  await telegramUpdate(callbackUpdate(updateId + 1, `mo:t:${tenancyId}`));
  await telegramUpdate(callbackUpdate(updateId + 2, 'mo:d:today'));
}

function movedOut(before: Awaited<ReturnType<typeof snapshot>>, endDate: string, roomStatus: string) {
  return {
    ...before,
    tenancies: [{ ...before.tenancies![0], end_date: endDate, billing_revision: expect.any(Number) }],
    rooms: [{ ...before.rooms![0], status: roomStatus }],
  };
}

describe('/moveout', () => {
  it('full move-out with end date today', async () => {
    const today = melbourneDateISO();
    const telegram = stubTelegram(7);
    const before = await snapshot();

    await reachConfirm(1);
    expect(await snapshot()).toEqual(before);
    await telegramUpdate(callbackUpdate(4, confirmButton(telegram, 'mo:confirm')));

    expect(await snapshot()).toEqual(movedOut(before, today, 'Vacant'));
    expect(await readSession()).toBeNull();

    const last = lastReply(telegram);
    expect(buttonData([last])).toContain('mi:r:recR1');
    expect(String(last.text)).toContain('Move-out saved');
    expect(String(last.text)).toContain('Vacant');
    expect(String(last.text)).toContain('Tenancy recT1');
    expect(String(last.text)).toContain('Room recR1');
    expect(JSON.stringify(last.reply_markup)).toContain('Start new tenant in 6B-R6');
  });

  it('future end date leaves the room alone', async () => {
    const future = addDaysISO(melbourneDateISO(), 30);
    const telegram = stubTelegram(8);
    const before = await snapshot();

    await telegramUpdate(messageUpdate(10, '/moveout'));
    await telegramUpdate(callbackUpdate(11, 'mo:t:recT1'));
    await telegramUpdate(callbackUpdate(12, 'mo:d:manual'));
    await telegramUpdate(messageUpdate(13, future));
    const review = String(lastReply(telegram).text);
    await telegramUpdate(callbackUpdate(14, confirmButton(telegram, 'mo:confirm')));

    expect(await snapshot()).toEqual(movedOut(before, future, 'Occupied'));
    expect(review).toContain('Room 6B-R6 keeps its current status');
    expect(review).toContain('Occupied');
    const last = String(lastReply(telegram).text);
    expect(last).toContain('Move-out saved');
    expect(last).toContain('Room 6B-R6 status unchanged');
    expect(last).not.toContain('Vacant');
    expect(last).not.toContain('not updated');
    expect(await readSession()).toBeNull();
  });

  it('confirm screen lists charges due after the end date', async () => {
    const today = melbourneDateISO();
    const later = addDaysISO(today, 10);
    const telegram = stubTelegram(5);
    await insertSecondTenancy();
    await insert(
      'charges',
      rentCharge('recC1', '6B-R6 Sun Peng Old Rent', addDaysISO(today, -20), 20_000),
      rentCharge('recC2', '6B-R6 Sun Peng Next Rent', later, 165_000),
      rentCharge('recC3', '6B-R6 Sun Peng Settled Rent', addDaysISO(today, -5), 30_000),
      rentCharge('recC4', '6B-R6 Sun Peng Prepaid Rent', addDaysISO(today, 40), 40_000),
      rentCharge('recC9', '7A Someone Else Rent', later, 90_000, 'recT2'),
    );
    await insert(
      'payments',
      { id: 'recPay3', charge_id: 'recC3', label: 'Full', amount_cents: 30_000 },
      { id: 'recPay4', charge_id: 'recC4', label: 'Full', amount_cents: 40_000 },
    );

    await reachConfirm(20);

    const confirm = lastReply(telegram);
    const text = String(confirm.text);
    expect(text).toContain('6B-R6 Sun Peng Next Rent');
    expect(text).toContain('Bill recC2');
    expect(text).toMatch(/Prepaid Rent .*Paid — Bill recC4/);
    expect(text).not.toContain('Someone Else');
    expect(text).not.toContain('Old Rent');
    expect(text).not.toContain('Settled Rent');
    expect(text).toContain('$200.00');
    expect(buttonData([confirm])).toEqual([expect.stringMatching(/^mo:confirm:[0-9a-f]{12}$/), expect.stringMatching(/^mo:cancel:[0-9a-f]{12}$/)]);
    expect((await readSession()).step).toBe('mo_confirm');
  });

  it('end date before start date is rejected', async () => {
    const telegram = stubTelegram(6);
    await sql('UPDATE tenancies SET start_date=?', '2026-11-05').run();
    const before = await snapshot();

    await telegramUpdate(messageUpdate(30, '/moveout'));
    await telegramUpdate(callbackUpdate(31, 'mo:t:recT1'));
    await telegramUpdate(callbackUpdate(32, 'mo:d:manual'));
    await telegramUpdate(messageUpdate(33, '2026-11-01'));

    expect(String(lastReply(telegram).text)).toContain("can't be before the start date, 2026-11-05");
    expect((await readSession()).step).toBe('mo_enter_date');
    expect(await snapshot()).toEqual(before);
  });

  it('stale confirm writes nothing', async () => {
    const telegram = stubTelegram(4);
    const before = await snapshot();
    const paySession = { flow: 'pay', step: 'enter_amount', tenancyId: 'recT1' };
    await seedSession(paySession);

    await telegramUpdate(callbackUpdate(40, CONFIRM));

    expect(String(lastReply(telegram).text)).toContain('expired');
    expect(await readSession()).toEqual(paySession);

    await testEnv.SESSION_KV.delete(`session:${USER_ID}`);
    await telegramUpdate(callbackUpdate(41, CONFIRM));

    expect(texts(telegram)).toHaveLength(2);
    expect(String(lastReply(telegram).text)).toContain('expired');
    expect(await readSession()).toBeNull();
    expect(await snapshot()).toEqual(before);
  });

  it('second confirm writes nothing and says to check the rental records', async () => {
    const telegram = stubTelegram(2);
    const before = await snapshot();
    const saving = { ...CONFIRM_SESSION, step: 'saving', endDate: melbourneDateISO() };
    await seedSession(saving);

    await telegramUpdate(callbackUpdate(50, CONFIRM));

    const reply = lastReply(telegram);
    expect(String(reply.text)).toBe(SAVING);
    expect(reply.parse_mode).toBeUndefined();
    expect(await readSession()).toEqual(saving);
    expect(await snapshot()).toEqual(before);
  });

  it('two Confirm taps at the same time save once', async () => {
    const telegram = stubTelegram(9);
    const before = await snapshot();
    await reachConfirm(57);
    const confirm = confirmButton(telegram, 'mo:confirm');
    const batch = vi.spyOn(db, 'batch');
    const locks = testEnv.CONFIRM_LOCK;
    let waiting = 0;
    let release = () => {};
    const bothArrived = new Promise<void>((resolve) => { release = resolve; });
    const CONFIRM_LOCK = {
      idFromName: (name: string) => locks.idFromName(name),
      get: (id: DurableObjectId) => ({
        isClaimed: (opId: string) => locks.get(id).isClaimed(opId),
        claim: async (opId: string) => {
          if (++waiting === 2) release();
          await bothArrived;
          return locks.get(id).claim(opId);
        },
      }),
    } as unknown as Env['CONFIRM_LOCK'];

    await Promise.all([
      telegramUpdate(callbackUpdate(60, confirm), { CONFIRM_LOCK }),
      telegramUpdate(callbackUpdate(61, confirm), { CONFIRM_LOCK }),
    ]);

    expect(batch).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toEqual(movedOut(before, melbourneDateISO(), 'Vacant'));
    const replies = texts(telegram);
    expect(replies.filter((text) => text.includes('Move-out saved'))).toHaveLength(1);
    expect(replies.filter((text) => text === SAVING)).toHaveLength(1);
  });

  it('points to the records when a used Confirm still finds its old session', async () => {
    const telegram = stubTelegram(9);
    await reachConfirm(62);
    const confirm = confirmButton(telegram, 'mo:confirm');
    const session = await readSession();
    await telegramUpdate(callbackUpdate(65, confirm));
    const saved = await snapshot();
    expect(saved.tenancies![0]!.end_date).toBe(melbourneDateISO());
    await seedSession(session);

    await telegramUpdate(callbackUpdate(66, confirm));

    const reply = lastReply(telegram);
    expect(reply.text).toBe(SAVING);
    expect(reply.message_id).toBeUndefined();
    expect(await snapshot()).toEqual(saved);
    expect(await readSession()).toEqual(session);
  });

  it('a Confirm from an older screen does not end a different tenancy', async () => {
    const telegram = stubTelegram(14);
    await insertSecondTenancy();
    const before = await snapshot();
    await reachConfirm(62);
    const older = confirmButton(telegram, 'mo:confirm');
    await reachConfirm(65, 'recT2');
    const current = await readSession();
    expect(current).toMatchObject({ step: 'mo_confirm', tenancyId: 'recT2' });
    const shown = texts(telegram).length;

    await telegramUpdate(callbackUpdate(68, older));
    await telegramUpdate(callbackUpdate(69, 'mo:confirm'));

    const replies = texts(telegram).slice(shown);
    expect(replies).toHaveLength(2);
    expect(replies.every((text) => text.includes('expired'))).toBe(true);
    expect(await readSession()).toEqual(current);
    expect(await snapshot()).toEqual(before);
  });

  it('cancel during a save says the save may have finished', async () => {
    const telegram = stubTelegram(2);
    const saving = { ...CONFIRM_SESSION, step: 'saving', endDate: melbourneDateISO() };
    await seedSession(saving);

    await telegramUpdate(callbackUpdate(51, 'mo:cancel'));

    expect(String(lastReply(telegram).text)).toBe(SAVING);
    expect(await readSession()).toEqual(saving);
  });

  it('lists tenancies by label with balance and end-date tags', async () => {
    const today = melbourneDateISO();
    const future = addDaysISO(today, 1);
    const telegram = stubTelegram(1);
    await sql('DELETE FROM tenancies').run();
    await insertSecondTenancy({ end_date: future });
    await insert(
      'tenancies',
      { id: 'recT1', label: '6B-R6 Sun Peng', room_id: 'recR1', start_date: '2026-01-01' },
      { id: 'recT3', label: '5C Left Today', start_date: '2026-01-01', end_date: today },
      { id: 'recT4', label: '5D Left Earlier', start_date: '2026-01-01', end_date: addDaysISO(today, -1) },
    );
    await insert('charges', rentCharge('recC2', 'Rent', today, 165_000, 'recT2'));

    await telegramUpdate(messageUpdate(60, '/moveout'));

    const rows = lastReply(telegram).reply_markup.inline_keyboard.flat();
    expect(rows.map((b: any) => b.callback_data)).toEqual(['mo:t:recT1', 'mo:t:recT2']);
    expect(rows[0].text).toBe('6B-R6 Sun Peng ✅');
    expect(rows[1].text).toBe(`7A Li Wei 🔴 $1,650.00 · ends ${future}`);
    expect((await readSession()).flow).toBe('moveout');
  });

  it('reports a tenancy read failure without the database error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(1);
    failReads();

    await telegramUpdate(messageUpdate(70, '/moveout'));

    const text = String(lastReply(telegram).text);
    expect(text).toContain('Failed to load tenancies');
    expect(text).not.toContain(PRIVATE_DETAIL);
    expect(error).toHaveBeenCalledWith('[payment-bot] moveout failed: read Tenancies: request failed');
    expect(loggedText(error)).not.toContain(PRIVATE_DETAIL);
  });

  it('shows only that nothing was saved when the tenancy update is refused', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(7);
    await rejectWrites('tenancies', 'UPDATE', 'NEW.end_date IS NOT NULL');
    const before = await snapshot();
    await reachConfirm(78);

    await telegramUpdate(callbackUpdate(81, confirmButton(telegram, 'mo:confirm')));

    expect(String(lastReply(telegram).text)).toBe('Move-out not saved. Review the tenancy again.');
    expect(await snapshot()).toEqual(before);
    expect(error.mock.calls).toEqual([['[payment-bot] moveout failed: update Tenancies: request failed']]);
    expect(JSON.stringify(telegram) + loggedText(error)).not.toContain(PRIVATE_DETAIL);
    expect(await readSession()).toBeNull();
  });

  it('says the move-out is uncertain when the connection drops before the save commits', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(7);
    const before = await snapshot();
    await reachConfirm(79);
    const { opId } = await readSession();
    const batch = loseBatch('before commit');

    await telegramUpdate(callbackUpdate(82, confirmButton(telegram, 'mo:confirm')));

    expect(String(lastReply(telegram).text)).toBe(
      `Move-out status uncertain. Check the end date and room before retrying. Reference ${opId}.`,
    );
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toEqual(before);
    expect(JSON.stringify(telegram) + loggedText(error)).not.toContain(PRIVATE_DETAIL);
    expect(await readSession()).toBeNull();
  });

  it('says the move-out is uncertain when it saved but the result cannot be read', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(7);
    const before = await snapshot();
    await reachConfirm(80);
    const batch = loseBatch('after commit');
    const reads = failReads(/FROM operations/);

    await telegramUpdate(callbackUpdate(83, confirmButton(telegram, 'mo:confirm')));

    const text = String(lastReply(telegram).text);
    expect(text).toContain('Move-out status uncertain');
    expect(text).not.toContain('not saved');
    expect(batch).toHaveBeenCalledTimes(1);
    reads.mockRestore();
    expect(await snapshot()).toEqual(movedOut(before, melbourneDateISO(), 'Vacant'));
    expect(JSON.stringify(telegram) + loggedText(error)).not.toContain(PRIVATE_DETAIL);
    expect(await readSession()).toBeNull();
  });

  it('reports the move-out as saved once when only the save reply is lost', async () => {
    const telegram = stubTelegram(7);
    const before = await snapshot();
    await reachConfirm(84);
    const batch = loseBatch('after commit');

    await telegramUpdate(callbackUpdate(87, confirmButton(telegram, 'mo:confirm')));

    expect(String(lastReply(telegram).text)).toContain('Move-out saved');
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toEqual(movedOut(before, melbourneDateISO(), 'Vacant'));
    expect(await readSession()).toBeNull();
  });

  it('keeps the end date unsaved when only the room update is refused', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(7);
    await rejectWrites('rooms', 'UPDATE', "NEW.status='Vacant'");
    const before = await snapshot();
    await reachConfirm(85);

    await telegramUpdate(callbackUpdate(88, confirmButton(telegram, 'mo:confirm')));

    expect(String(lastReply(telegram).text)).toBe('Move-out not saved. Review the tenancy again.');
    expect(await snapshot()).toEqual(before);
    expect(error).toHaveBeenCalledTimes(1);
    expect(loggedText(error)).toMatch(/^\[payment-bot\] moveout failed: .+: request failed$/);
    expect(JSON.stringify(telegram) + loggedText(error)).not.toContain(PRIVATE_DETAIL);
    expect(await readSession()).toBeNull();
  });

  it('end of month picks the last day of the Melbourne month', async () => {
    const eom = endOfMonthISO(melbourneDateISO());
    const telegram = stubTelegram(5);
    await insert(
      'charges',
      rentCharge('recC1', 'Last Day Rent', eom, 10_000),
      rentCharge('recC2', 'Following Rent', addDaysISO(eom, 1), 20_000),
    );
    await telegramUpdate(messageUpdate(88, '/moveout'));
    await telegramUpdate(callbackUpdate(89, 'mo:t:recT1'));

    await telegramUpdate(callbackUpdate(90, 'mo:d:eom'));

    const text = String(lastReply(telegram).text);
    expect(text).toContain('Following Rent');
    expect(text).not.toContain('Last Day Rent');
    expect(text).toContain('$100.00');
    expect(await readSession()).toEqual(expect.objectContaining({ step: 'mo_confirm', endDate: eom }));
  });

  it('escapes database values on the confirm screen', async () => {
    const telegram = stubTelegram(5);
    await sql('UPDATE tenancies SET label=?', '6B A_B *VIP*').run();
    await sql('UPDATE rooms SET code=?', '6B_x').run();
    await sql('UPDATE properties SET name=?', 'Main_[St]').run();
    await insert('charges', rentCharge('recC2', 'Rent_[Dec] `x`', addDaysISO(melbourneDateISO(), 5), 100));

    await reachConfirm(91);

    const confirm = lastReply(telegram);
    expect(confirm.parse_mode).toBe('Markdown');
    expect(String(confirm.text)).toContain('6B A\\_B \\*VIP\\*');
    expect(String(confirm.text)).toContain('Rent\\_\\[Dec\\] \\`x\\`');
    expect(String(confirm.text)).toContain('6B\\_x');
    expect(String(confirm.text)).toContain('Main\\_\\[St\\]');
  });

  it('cancel clears a move-out session', async () => {
    const telegram = stubTelegram(7);
    const before = await snapshot();
    await reachConfirm(92);

    await telegramUpdate(callbackUpdate(95, confirmButton(telegram, 'mo:cancel')));

    expect(String(lastReply(telegram).text)).toContain('cancelled');
    expect(await readSession()).toBeNull();
    expect(await snapshot()).toEqual(before);
  });
});
