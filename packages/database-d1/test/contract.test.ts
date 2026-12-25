import { beforeEach, expect, it, vi } from 'vitest';
import { createD1Store } from '../src';
import { db, migrate, today } from './local';
import { failReads, insert, loseBatch, snapshot, stored } from './rental';
import { seed } from './seed';

const store = () => createD1Store(db, today);
const review = { operationId: 'demo', expected: 'review', current: 'review' };
const receipt = {
  ...review,
  chargeId: 'recBill1M12',
  amountCents: 29999,
  expectedBalanceCents: 70000,
  paidDate: today,
  method: 'Cash',
  label: 'Demo receipt',
  notes: 'Demo',
};

beforeEach(async () => {
  vi.restoreAllMocks();
  await migrate();
  await seed();
});

it('reads a portfolio only when asked, shares it within a review and reads again for the next', async () => {
  const prepare = vi.spyOn(db, 'prepare');
  const portfolio = store().readPortfolio(today);
  expect(prepare).not.toHaveBeenCalled();
  const [first, second] = await Promise.all([portfolio.rooms(), portfolio.rooms()]);
  expect(first).toBe(second);
  expect(prepare.mock.calls.filter(([query]) => query.includes('FROM rooms'))).toHaveLength(1);
  await insert('rooms', { id: 'recRoom9', code: 'EX-R9' });
  expect(await portfolio.rooms()).toHaveLength(3);
  expect(await store().readPortfolio(today).rooms()).toHaveLength(4);
});

it('reports a payment whose reply was lost before it was saved as uncertain, and does not retry it', async () => {
  const before = await snapshot();
  const batch = loseBatch('before commit');
  const outcome = await store().recordPayment(receipt);
  expect(outcome).toMatchObject({
    status: 'unknown',
    ids: [],
    amounts: [],
    error: { message: 'Rental database unavailable' },
  });
  expect(batch).toHaveBeenCalledTimes(1);
  expect(await snapshot()).toEqual(before);
});

it('refuses a changed review without reading or writing the database', async () => {
  const prepare = vi.spyOn(db, 'prepare');
  const batch = vi.spyOn(db, 'batch');
  const outcome = await store().moveOut({
    ...review,
    current: 'changed',
    tenancyId: 'recLease2',
    endDate: '2026-12-10',
  });
  expect(outcome).toMatchObject({ status: 'conflict', ids: [] });
  expect(prepare).not.toHaveBeenCalled();
  expect(batch).not.toHaveBeenCalled();
});

it('gives callers only a safe message when a read fails', async () => {
  failReads();
  await expect(store().listRooms()).rejects.toThrow(/^Rental database unavailable$/);
});

it('lists every open bill for the tenancy moving out and none from other tenancies', async () => {
  const bills = await store().listMoveOutCharges(today, 'recLease2');
  expect(bills.map((bill) => bill.id)).toEqual(['recBill2M10', 'recBill2M11', 'recBill2M12']);
});

it('links a whole-property room to its new property and returns both IDs and the exact rent', async () => {
  const result = await store().saveProperty({
    ...review,
    kind: 'addProperty',
    name: 'Demo Lane',
    mode: 'Entire property',
    room: { code: 'DEMO', rentCents: 90050 },
  });
  const [property, room] = result.ids;
  expect(result).toEqual({
    status: 'committed',
    ids: [property, room],
    amounts: [{ id: room, cents: 90050 }],
  });
  expect((await stored('rooms')).at(-1)).toMatchObject({
    id: room,
    property_id: property,
    code: 'DEMO',
    status: 'Vacant',
    default_cents: 90050,
  });
});

it('saves nothing when a rent decision names a bill from another tenancy', async () => {
  const before = await snapshot();
  const result = await store().applyRentDecision({
    ...review,
    change: {
      type: 'Ongoing',
      effectiveDate: '2026-12-01',
      tenancyId: 'recLease2',
      previousCents: 70000,
      newCents: 80000,
    },
    updates: [{ id: 'recBill1M12', due: '2026-12-01', previousCents: 70000, newCents: 80000 }],
    missing: [],
  });
  expect(result).toMatchObject({ status: 'conflict', ids: [] });
  expect(await snapshot()).toEqual(before);
});

it('records a 29-cent payment as exactly 29 cents', async () => {
  const result = await store().recordPayment({ ...receipt, amountCents: 29 });
  expect(result).toEqual({
    status: 'committed',
    ids: [result.ids[0]],
    amounts: [{ id: result.ids[0], cents: 29 }],
  });
  expect((await stored('payments')).at(-1)).toMatchObject({
    id: result.ids[0],
    charge_id: 'recBill1M12',
    amount_cents: 29,
  });
});
