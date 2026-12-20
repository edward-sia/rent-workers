// Fictional PR 1 base shared with the Telegram walkthrough. No Worker runtime or billing helpers.
import { TABLES } from '@rent/airtable-client';
const { ROOMS, TENANTS, TENANCIES, CHARGES, PAYMENTS } = TABLES;
export const PROPERTIES = 'tblProperties0001';
export const CHANGES = 'tblRentChanges001';
export const order = [PROPERTIES, ROOMS, TENANTS, TENANCIES, CHARGES, PAYMENTS, CHANGES];
type Fields = Record<string, string | number | string[] | undefined>;
type Row = { id: string; fields: Fields; createdTime?: string };
export function startingRecords(): Record<string, Row[]> {
  const rows: Record<string, Row[]> = Object.fromEntries(order.map(table => [table, []]));
  rows[PROPERTIES]!.push({ id: 'recHouse', fields: { Name: 'Example House', 'Rental Mode': 'By room' } });
  for (let i = 1; i <= 4; i++) {
    const room = i === 4 ? 1 : i;
    if (i < 4)
      rows[ROOMS]!.push({
        id: 'recRoom' + i,
        fields: { Code: 'EX-R' + i, Property: ['recHouse'], Status: 'Occupied', 'Default Rent': 700 },
      });
    rows[TENANTS]!.push({ id: 'recPerson' + i, fields: { Name: 'Resident ' + i } });
    rows[TENANCIES]!.push({
      id: 'recLease' + i,
      fields: {
        Label: 'EX-R' + room + ' Resident ' + i,
        Tenant: ['recPerson' + i],
        Room: ['recRoom' + room],
        'Monthly Rent': 700,
        Frequency: 'Monthly',
        'Due Day': 1,
        'Start Date': i === 4 ? '2026-01-01' : '2026-09-01',
        ...(i === 4 ? { 'End Date': '2026-03-31' } : {}),
      },
    });
    const start = i === 4 ? 1 : 9;
    for (let month = start; month <= (i === 4 ? 3 : 12); month++) {
      const period = '2026-' + String(month).padStart(2, '0');
      const id = 'recBill' + i + 'M' + month;
      rows[CHARGES]!.push({
        id,
        fields: {
          Label: 'Resident ' + i + ' ' + period,
          Tenancy: ['recLease' + i],
          Type: 'Rent',
          Period: period,
          'Due Date': period + '-01',
          Amount: 700,
        },
      });
      if (month === start)
        rows[PAYMENTS]!.push({
          id: 'recReceipt' + i,
          fields: { Label: 'Receipt ' + i, Charge: [id], Amount: 700, 'Paid Date': period + '-01' },
        });
    }
  }
  return rows;
}
