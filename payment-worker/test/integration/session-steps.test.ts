import { fetchMock } from 'cloudflare:test';
import { addMonths } from '@rent/tenancy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { melbourneDateISO } from '../../src/format';
import {
  db,
  insert,
  migrate,
  readSession,
  seedSession,
  snapshot,
  stored,
  telegramUpdate,
  texts,
} from './d1-bot';
import { OP_ID, buttonData, callbackUpdate, confirmButton, stubTelegram, testEnv } from './helpers';

beforeEach(async () => {
  await migrate();
  await seedRentals();
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
  fetchMock.deactivate();
  vi.restoreAllMocks();
});

async function seedRentals(): Promise<void> {
  await insert('properties', { id: 'recH1', name: '6B House', mode: 'By room' });
  await insert(
    'rooms',
    { id: 'recR1', property_id: 'recH1', code: '6B-R6', default_cents: 165_000, status: 'Occupied' },
    { id: 'recR2', property_id: 'recH1', code: '6B-R7', default_cents: 150_000, status: 'Vacant' },
  );
  await insert('tenants', { id: 'recN1', name: 'Sun Peng' }, { id: 'recN2', name: 'Other' });
  await insert(
    'tenancies',
    { id: 'recT1', label: '6B Sun Peng', room_id: 'recR1', tenant_id: 'recN1', start_date: '2026-01-01', due_day: 1 },
    { id: 'recT2', label: '7A Other', tenant_id: 'recN2', start_date: '2026-01-01', due_day: 1 },
  );
  const rent = { kind: 'Rent', period: '2026-05', due_date: '2026-05-01' };
  await insert(
    'charges',
    { ...rent, id: 'recC1', tenancy_id: 'recT1', label: '6B Sun Peng 2026-05 Rent', amount_cents: 165_000 },
    { ...rent, id: 'recC9', tenancy_id: 'recT2', label: '7A Other 2026-05 Rent', amount_cents: 90_000 },
  );
}

const PAY_CONFIRM = {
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

describe('a payment that is saving', () => {
  it('an earlier date button cannot reopen a payment while its write is still running', async () => {
    const telegram = stubTelegram(4);
    await seedSession(PAY_CONFIRM);
    const { save, release } = holdBatch();

    const confirm = telegramUpdate(callbackUpdate(1, `confirm:yes:${OP_ID}`));
    try {
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      expect(await readSession()).toEqual({ ...PAY_CONFIRM, step: 'saving' });
      await telegramUpdate(callbackUpdate(2, 'date:2026-05-01'));
      expect(await readSession()).toEqual({ ...PAY_CONFIRM, step: 'saving' });
      expect(await stored('payments')).toEqual([]);
    } finally {
      release();
      await confirm;
    }

    // Before the fix, the date button showed a new confirm screen with a new operation ID,
    // and that screen's Confirm recorded the same payment again.
    expect(buttonData(telegram)).toEqual([]);

    expect(save).toHaveBeenCalledTimes(1);
    expect(await stored('payments')).toEqual([expect.objectContaining(SAVED_PAYMENT)]);
    expect(texts(telegram).filter((text) => text.includes('Payment recorded'))).toHaveLength(1);
    expect(texts(telegram).filter((text) => text.includes('Session expired'))).toHaveLength(1);
  });
});

describe('/pay steps', () => {
  it('a charge button from another tenant\'s list is rejected', async () => {
    const telegram = stubTelegram(2);
    const session = { flow: 'pay', step: 'select_charge', tenancyId: 'recT1', tenancyLabel: '6B Sun Peng' };
    await seedSession(session);

    await telegramUpdate(callbackUpdate(1, 'charge:recC9'));

    expect(await readSession()).toEqual(session);
    expect(telegram.some((payload) => String(payload.text).includes('Session expired'))).toBe(true);
  });
});

describe('when the Confirm lock cannot be reached', () => {
  const flows = [
    {
      flow: 'pay', prefix: 'confirm:yes', lastStep: 'date:2026-05-01',
      session: () => ({ ...PAY_CONFIRM, step: 'select_date', date: undefined, opId: undefined }),
    },
    {
      flow: 'movein', prefix: 'mi:confirm', lastStep: 'mi:bond:none',
      session: () => ({
        flow: 'movein', step: 'mi_enter_bond', roomId: 'recR2', roomCode: '6B-R7', roomOccupied: false,
        defaultRent: 1500, tenantName: 'New Renter', monthlyRent: 1500,
        startDate: `${addMonths(melbourneDateISO().slice(0, 7), 1)}-01`, firstOption: 'regular', firstAmount: 1500,
      }),
    },
    {
      flow: 'moveout', prefix: 'mo:confirm', lastStep: 'mo:d:today',
      session: () => ({
        flow: 'moveout', step: 'mo_select_date', tenancyId: 'recT1', tenancyLabel: '6B Sun Peng',
        startDate: '2026-01-01', roomId: 'recR1', roomCode: '6B-R6',
      }),
    },
  ];

  it.each(flows)('$flow keeps the confirm screen and its buttons', async ({ prefix, lastStep, session }) => {
    const telegram = stubTelegram(4);
    await seedSession(session());
    await telegramUpdate(callbackUpdate(1, lastStep));
    const button = confirmButton(telegram, prefix);
    const reviewed = await readSession();
    const before = await snapshot();
    telegram.length = 0;
    const lock = vi.spyOn(testEnv.CONFIRM_LOCK, 'get').mockImplementation(() => {
      throw new Error('lock down');
    });
    const batch = vi.spyOn(db, 'batch');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await telegramUpdate(callbackUpdate(2, button));

    // The error is a new message. An edit would replace the confirm screen and drop its buttons.
    const notice = telegram.find((payload) => String(payload.text ?? '').includes('Could not start the save'));
    expect(notice).toBeDefined();
    expect(notice.message_id).toBeUndefined();
    expect(telegram.filter((payload) => payload.message_id !== undefined)).toEqual([]);
    expect(await readSession()).toEqual(reviewed);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(batch).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it('/pay keeps the confirm screen when only the claim fails', async () => {
    const telegram = stubTelegram(2);
    await seedSession(PAY_CONFIRM);
    const before = await snapshot();
    const claim = vi.fn(async () => {
      throw new Error('lock down');
    });
    vi.spyOn(testEnv.CONFIRM_LOCK, 'get').mockReturnValue(
      { isClaimed: async () => false, claim } as unknown as ReturnType<typeof testEnv.CONFIRM_LOCK.get>,
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await telegramUpdate(callbackUpdate(1, `confirm:yes:${OP_ID}`));

    expect(claim).toHaveBeenCalledTimes(1);
    expect(telegram.at(-1).text).toContain('Could not start the save');
    expect(telegram.at(-1).message_id).toBeUndefined();
    expect(await readSession()).toEqual(PAY_CONFIRM);
    expect(await snapshot()).toEqual(before);
  });

  it('the same /pay Confirm button saves once the lock is back', async () => {
    const telegram = stubTelegram(4);
    await seedSession(PAY_CONFIRM);
    const lock = vi.spyOn(testEnv.CONFIRM_LOCK, 'get').mockImplementationOnce(() => {
      throw new Error('lock down');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await telegramUpdate(callbackUpdate(1, `confirm:yes:${OP_ID}`));
    expect(await stored('payments')).toEqual([]);
    await telegramUpdate(callbackUpdate(2, `confirm:yes:${OP_ID}`));

    expect(lock).toHaveBeenCalledTimes(3);
    expect(await stored('payments')).toEqual([expect.objectContaining(SAVED_PAYMENT)]);
    expect(telegram.some((payload) => String(payload.text).includes('Payment recorded'))).toBe(true);
  });
});
