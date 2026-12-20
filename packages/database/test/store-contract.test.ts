import { sharedContract } from './shared-contract';
import { afterEach, expect, it, vi } from 'vitest';
import { TABLES } from '@rent/airtable-client';
import { createAirtableStore } from '@rent/database-airtable';
import { previewGeneration, type RentalStore } from '../src';
import { CHANGES, PROPERTIES, startingRecords } from './records';

afterEach(() => vi.unstubAllGlobals());

const request = { operationId: 'demo', expected: 'review', current: 'review' };
function fixture() {
  const rows = startingRecords();
  const calls: string[] = [];
  const writes: Record<string, unknown>[] = [];
  let failAt = 0;
  let failureStatus = 504;
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const [, , base, table, id] = url.pathname.split('/');
    if (url.origin !== 'https://api.airtable.com' || base !== 'appTEST' || !table || !rows[table]) throw Error('Unexpected request');
    const method = init.method ?? 'GET';
    calls.push(method + ' ' + table);
    if (method === 'GET') {
      const columns = url.searchParams.getAll('fields[]');
      const records = rows[table].map(row => ({
        ...row,
        fields: Object.fromEntries(Object.entries(row.fields).filter(([key]) => !columns.length || columns.includes(key))),
      }));
      return Response.json({ records });
    }
    const { fields } = JSON.parse(String(init.body));
    writes.push(fields);
    const failure = writes.length === failAt;
    if (failure && failureStatus < 500) return new Response('private response', { status: failureStatus });
    const record = id ? rows[table].find(row => row.id === id) : {
      id: 'recNew' + writes.length, fields: {}, createdTime: '2026-12-09T01:00:00.000Z',
    };
    if (!record) throw Error('Unknown record');
    Object.assign(record.fields, fields);
    if (table === TABLES.CHARGES) Object.assign(record.fields, { Balance: fields.Amount });
    if (!id) rows[table].push(record);
    // Simulate a committed write whose response was lost.
    if (failure) return new Response('private response', { status: failureStatus });
    return Response.json(record);
  });
  const store: RentalStore = createAirtableStore({
    AIRTABLE_BASE_ID: 'appTEST', AIRTABLE_TOKEN: 'fake', PROPERTIES_TABLE_ID: PROPERTIES,
    RENT_CHANGES_TABLE_ID: CHANGES,
  });
  return { store, rows, calls, writes, fail: (n: number, status = 504) => { failAt = n; failureStatus = status; } };
}

it('reads a fresh portfolio per review, sharing each requested page within the review', async () => {
  const { store, calls } = fixture();
  const portfolio = store.readPortfolio('2026-12-09');
  expect(calls).toEqual([]);
  const [first, second] = await Promise.all([portfolio.rooms(), portfolio.rooms()]);
  expect(first).toBe(second);
  expect(first).toHaveLength(3);
  expect(calls).toEqual(['GET ' + TABLES.ROOMS]);
  expect(await portfolio.payments()).toHaveLength(4);
  expect(await portfolio.changes()).toEqual([]);
  await store.readPortfolio('2026-12-10').rooms();
  expect(calls.filter(x => x.endsWith(TABLES.ROOMS))).toHaveLength(2);
});

it('finds the exact tenant and returns fresh payment data without creating a receipt', async () => {
  const { store, writes } = fixture();
  expect(await store.findTenants('resident 2')).toEqual(['recPerson2']);
  expect((await store.getPaymentTenancy('recLease2'))?.Tenant).toEqual(['recPerson2']);
  expect(await store.getCharge('recBill2M12')).toEqual({ Tenancy: ['recLease2'], Label: 'Resident 2 2026-12' });
  expect(writes).toEqual([]);
});

it('keeps payment amounts in cents and reports a lost response without retrying', async () => {
  const { store, fail, writes, rows } = fixture();
  fail(1);
  const outcome = await store.recordPayment({ ...request, chargeId: 'recBill1M12', amountCents: 29999,
    paidDate: '2026-12-09', method: 'Cash', label: 'Demo receipt', notes: 'Demo' });
  expect(writes).toMatchObject([{ Charge: ['recBill1M12'], Amount: 299.99 }]);
  expect(rows[TABLES.PAYMENTS]!.at(-1)?.fields.Amount).toBe(299.99);
  expect(outcome).toMatchObject({ status: 'unknown', ids: [], error: { message: 'HTTP 504' } });
  expect(JSON.stringify(outcome)).not.toContain('private response');
});

it('reports the committed prefix after an interrupted move-in', async () => {
  const { store, fail, writes } = fixture();
  fail(3);
  const outcome = await store.moveIn({ ...request, name: 'Demo', roomId: 'recRoom1', label: 'Demo room',
    monthlyRent: 900, start: '2026-12-09', dueDay: 9, roomStatus: 'Occupied', bond: 500,
    bills: [{ period: '2026-12', dueDate: '2026-12-09', amount: 900 }] });
  expect(outcome).toMatchObject({ status: 'partial', ids: ['recNew1', 'recNew2'] });
  expect(writes).toMatchObject([{ Name: 'Demo' }, { Tenant: ['recNew1'] }, { Tenancy: ['recNew2'], Amount: 900 }]);
});

it('blocks changed reviews before any save', async () => {
  const { store, calls } = fixture();
  expect(await store.moveOut({ ...request, current: 'changed', tenancyId: 'recLease2', endDate: '2026-12-10' }))
    .toMatchObject({ status: 'conflict', ids: [] });
  expect(calls).toEqual([]);
});

it('previews the three eligible January bills without creating or notifying, then saves one', async () => {
  const { store, writes } = fixture();
  const preview = await previewGeneration(store, new Date('2026-12-15T00:00:00Z'));
  expect(preview.period).toBe('2027-01');
  expect(preview.bills).toHaveLength(3);
  expect(preview.bills[0]).toMatchObject({ amountCents: 70000, tenancyId: 'recLease1', dueDate: '2027-01-01' });
  expect(writes).toEqual([]);
  const result = await store.generateRent(preview.bills[0]!);
  expect(result).toMatchObject({ status: 'committed', ids: ['recNew1'], amounts: [{ id: 'recNew1', cents: 70000 }] });
  expect(writes).toMatchObject([{ Type: 'Rent', Period: '2027-01', Amount: 700 }]);
});

it('exposes only a safe status to callers on read failure', async () => {
  const { store } = fixture();
  vi.stubGlobal('fetch', async () => new Response('private response', { status: 403 }));
  await expect(store.listRooms()).rejects.toThrow(/^HTTP 403$/);
});

it('distinguishes a definite rejection from a save whose response was lost', async () => {
  const { store, fail } = fixture();
  fail(1, 422);
  expect(await store.moveOut({ ...request, tenancyId: 'recLease2', endDate: '2026-12-10' }))
    .toMatchObject({ status: 'unchanged', ids: [], error: { message: 'HTTP 422' } });
});

it('matches payment reviews and move-out bills by ID even with unrelated rows', async () => {
  const { store } = fixture();
  const { tenancy, charge } = await store.reviewPayment('recBill2M12', 'recLease2');
  expect(tenancy?.Tenant).toEqual(['recPerson2']);
  expect(charge?.Tenancy).toEqual(['recLease2']);
  expect(await store.getTenantName('recPerson2')).toBe('Resident 2');
  const bills = await store.listMoveOutCharges('2026-12-09', 'recLease2');
  expect(bills.map(b => b.id)).toEqual(['recBill2M9', 'recBill2M10', 'recBill2M11', 'recBill2M12']);
});

it('links a whole-property space to the returned property ID and retains both IDs', async () => {
  const { store, writes } = fixture();
  const result = await store.saveProperty({ ...request, kind: 'addProperty', name: 'Demo Lane',
    mode: 'Entire property', room: { code: 'DEMO', rentCents: 90050 } });
  expect(result).toEqual({ status: 'committed', ids: ['recNew1', 'recNew2'], amounts: [{ id: 'recNew2', cents: 90050 }] });
  expect(writes[1]).toEqual({ Property: ['recNew1'], Code: 'DEMO', Status: 'Vacant', 'Default Rent': 900.50 });
});

it('returns only the decision ID when the revised bill belongs to another tenancy', async () => {
  const { store, rows, writes } = fixture();
  const result = await store.applyRentDecision({
    ...request, change: { type: 'Ongoing', effectiveDate: '2026-12-01', tenancyId: 'recLease2',
      previousCents: 70000, newCents: 80000 },
    updates: [{ id: rows[TABLES.CHARGES]![0]!.id, due: '2026-12-01', newCents: 80000 }], missing: [],
  });
  expect(result).toMatchObject({ status: 'partial', ids: ['recNew1'] });
  expect(writes).toHaveLength(2);
});

it('keeps a committed PATCH uncertain if its response is lost and the retry is rejected', async () => {
  const { store, rows } = fixture();
  const tenancy = rows[TABLES.TENANCIES]![1]!;
  let attempts = 0;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (++attempts === 1) {
      Object.assign(tenancy.fields, JSON.parse(String(init.body)).fields);
      throw new TypeError('response lost');
    }
    return new Response('private', { status: 422 });
  });
  const result = await store.moveOut({ ...request, tenancyId: tenancy.id, endDate: '2026-12-10' });
  expect(attempts).toBe(2);
  expect(tenancy.fields['End Date']).toBe('2026-12-10');
  expect(result).toMatchObject({ status: 'unknown', ids: [], error: { message: 'HTTP 422' } });
});

it('returns confirmed receipt identity and the reviewed number of cents', async () => {
  const { store } = fixture();
  const result = await store.recordPayment({
    ...request, chargeId: 'recBill1M12', amountCents: 29, paidDate: '2026-12-09',
    method: 'Cash', label: 'Receipt', notes: 'Fictional',
  });
  expect(result).toEqual({ status: 'committed', ids: ['recNew1'], amounts: [{ id: 'recNew1', cents: 29 }] });
});

sharedContract(() => fixture().store);
