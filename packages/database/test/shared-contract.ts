import { expect, it } from 'vitest';
import type { RentalStore } from '../src';
import { previewGeneration } from '../src';

const review = { operationId: 'shared', expected: 'shown', current: 'shown' };

// One set of observable outcomes. Transport-specific errors and atomicity have separate tests.
export function sharedContract(open: () => RentalStore) {
  it('contract: resolves the renter, lease, receipt links and original bill without writes', async () => {
    const store = open();
    const data = store.readPortfolio('2026-12-09');
    expect(await Promise.all([data.rooms(), data.rooms()]).then(([a, b]) => a === b)).toBe(true);
    expect(await data.payments()).toHaveLength(4);
    expect(await data.changes()).toEqual([]);
    expect(await store.findTenants('Resident 2')).toEqual(['recPerson2']);
    expect((await store.getPaymentTenancy('recLease2'))?.Tenant).toEqual(['recPerson2']);
    expect((await store.getCharge('recBill2M12'))?.Tenancy).toEqual(['recLease2']);
  });
  it('contract: a changed review returns no effects', async () => {
    const store = open();
    const result = await store.moveOut({
      ...review,
      current: 'changed',
      tenancyId: 'recLease1',
      endDate: '2026-12-09',
    });
    expect(result).toMatchObject({ status: 'conflict', ids: [], amounts: [] });
    expect((await store.readPortfolio('2026-12-09').tenancies())[0]!.fields['End Date']).toBeUndefined();
  });
  it('contract: one confirmed payment reports the reviewed cents and the exact charge link', async () => {
    const store = open();
    const result = await store.recordPayment({
      ...review,
      chargeId: 'recBill1M12',
      expectedBalanceCents: 70000,
      amountCents: 29999,
      paidDate: '2026-12-09',
      method: 'Cash',
      label: 'Demo',
      notes: 'Demo',
    });
    expect(result.status).toBe('committed');
    expect(result.amounts).toEqual([{ id: result.ids[0], cents: 29999 }]);
    const receipts = await store.readPortfolio('2026-12-09').payments();
    expect(receipts.find((r) => r.id === result.ids[0])?.fields).toMatchObject({
      Amount: 299.99,
      Charge: ['recBill1M12'],
    });
  });
  it('contract: preview keeps history intact, then one issued bill reports the exact amount', async () => {
    const store = open();
    const preview = await previewGeneration(store, new Date('2026-12-15T00:00:00Z'));
    expect(await store.readPortfolio('2026-12-09').charges()).toHaveLength(15);
    expect(preview.bills.map((b) => b.tenancyId)).toEqual(['recLease1', 'recLease2', 'recLease3']);
    const result = await store.generateRent(preview.bills[0]!);
    expect(result.status).toBe('committed');
    expect(result.amounts).toEqual([{ id: result.ids[0], cents: 70000 }]);
  });
}
