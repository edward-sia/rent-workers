import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AirtableClient, ChargeSchema, PropertySchema, RentChangeSchema, RoomSchema, TABLES,
  portfolioTables, rentChangesTable, toRentChange,
} from '../src';

const env = { AIRTABLE_BASE_ID: 'app1', AIRTABLE_TOKEN: 'test' };
const ids = { PROPERTIES_TABLE_ID: 'tbl12345678901234', RENT_CHANGES_TABLE_ID: 'tbl12345678901235' };
const fields = {
  'Effective Date': '2027-02-01', Tenancy: ['recT'], Type: 'Ongoing' as const,
  'Previous Amount': 900, 'New Amount': 950.07,
};
const record = { id: 'recChange', createdTime: '2026-12-20T01:02:03.000Z', fields };

afterEach(() => vi.unstubAllGlobals());

describe('portfolio table mappings', () => {
  it('keeps legacy environments optional and the generator independent of Properties', () => {
    expect(portfolioTables({})).toBeUndefined();
    expect(rentChangesTable({})).toBeUndefined();
    expect(rentChangesTable({ RENT_CHANGES_TABLE_ID: ids.RENT_CHANGES_TABLE_ID })).toBe(ids.RENT_CHANGES_TABLE_ID);
    expect(portfolioTables(ids)).toEqual({ PROPERTIES: ids.PROPERTIES_TABLE_ID, RENT_CHANGES: ids.RENT_CHANGES_TABLE_ID });
  });

  it.each([
    { PROPERTIES_TABLE_ID: ids.PROPERTIES_TABLE_ID },
    { RENT_CHANGES_TABLE_ID: ids.RENT_CHANGES_TABLE_ID },
    { ...ids, PROPERTIES_TABLE_ID: TABLES.ROOMS },
    { ...ids, RENT_CHANGES_TABLE_ID: TABLES.PAYMENTS },
    { ...ids, RENT_CHANGES_TABLE_ID: ids.PROPERTIES_TABLE_ID },
    { ...ids, RENT_CHANGES_TABLE_ID: '../another-base' },
  ])('rejects incomplete, unsafe or overlapping mappings', (config) => {
    expect(() => portfolioTables(config)).toThrow();
  });

  it('rejects paths that could address a different base or record before sending', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const client = new AirtableClient(env);
    await expect(client.fetchAll('../app2/tbl1', RoomSchema)).rejects.toThrow();
    await expect(client.create('tbl1?x', RoomSchema, {})).rejects.toThrow();
    await expect(client.update('tbl1', RoomSchema, '../recX', {})).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('portfolio records', () => {
  it('preserves parent and payment IDs and distinguishes unavailable room statuses', () => {
    const property = { Name: 'Example', 'Rental Mode': 'By unit' };
    expect(PropertySchema.parse(property)).toEqual(property);
    expect(PropertySchema.safeParse({ ...property, Name: ' ' }).success).toBe(false);
    expect(PropertySchema.safeParse({ ...property, 'Rental Mode': 'Unknown' }).success).toBe(false);
    for (const Status of ['Maintenance', 'Archived']) {
      const room = { Code: 'A/1', Status, Property: ['recP'], 'Default Rent': 800 };
      expect(RoomSchema.parse(room)).toEqual(room);
    }
    expect(RoomSchema.parse({ Code: ' A ' })).toEqual({ Code: 'A' });
    expect(RoomSchema.safeParse({ Code: 'A B' }).success).toBe(false);
    expect(RoomSchema.safeParse({ Code: 'A', Property: ['recP', 'recQ'] }).success).toBe(false);
    expect(ChargeSchema.parse({ Label: 'A', Payments: ['rec1', 'rec2'] }).Payments).toEqual(['rec1', 'rec2']);
  });

  it('maps schedule rows and optional blanks without rounding or inventing a timestamp', () => {
    expect(toRentChange(record)).toEqual({
      id: record.id, createdTime: record.createdTime, effectiveDate: '2027-02-01',
      tenancyId: 'recT', type: 'Ongoing', previousCents: 90000, newCents: 95007,
    });
    expect(toRentChange({ ...record, fields: { ...fields, Type: 'Cancel', Charge: [], Reason: ' ' } }).reason).toBeUndefined();
    expect(() => toRentChange({ ...record, createdTime: undefined })).toThrow();
    expect(() => toRentChange({ ...record, createdTime: 'yesterday' })).toThrow();
  });

  it.each(['One-off', 'Restore'] as const)('requires a reason and exactly one bill for %s', (Type) => {
    const bill = { ...fields, Type, Charge: ['recBill'], Reason: 'Discount' };
    expect(toRentChange({ ...record, fields: bill })).toMatchObject({ chargeId: 'recBill', reason: 'Discount' });
    for (const invalid of [{ Charge: [] }, { Charge: ['rec1', 'rec2'] }, { Reason: ' ' }]) {
      expect(RentChangeSchema.safeParse({ ...bill, ...invalid }).success).toBe(false);
    }
  });

  it.each([
    { 'Effective Date': '2027-02-29' }, { Tenancy: [] }, { Tenancy: ['recA', 'recB'] },
    { Tenancy: [' '] }, { Type: 'Delete' }, { Charge: ['recBill'] },
    { 'New Amount': 1.001 }, { 'Previous Amount': 0 }, { 'New Amount': Number.MAX_VALUE },
  ])('rejects malformed history', (invalid) => {
    expect(RentChangeSchema.safeParse({ ...fields, ...invalid }).success).toBe(false);
  });

  it('retains creation metadata across pages and write responses', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ records: [record], offset: 'more' }))
      .mockResolvedValueOnce(Response.json({ records: [{ ...record, id: 'recNext' }] }))
      .mockResolvedValueOnce(Response.json(record))
      .mockResolvedValueOnce(Response.json(record));
    vi.stubGlobal('fetch', fetch);
    const client = new AirtableClient(env);
    const table = ids.RENT_CHANGES_TABLE_ID;
    const rows = await client.fetchAll(table, RentChangeSchema);
    expect(rows.map(toRentChange).map(row => row.id)).toEqual(['recChange', 'recNext']);
    expect(await client.create(table, RentChangeSchema, fields)).toEqual(record);
    expect(await client.update(table, RentChangeSchema, record.id, fields)).toEqual(record);
  });

  it('treats a missing create ID as an uncertain result and never retries', async () => {
    const fetch = vi.fn(async () => Response.json({ fields }));
    vi.stubGlobal('fetch', fetch);
    await expect(new AirtableClient(env).create(ids.RENT_CHANGES_TABLE_ID, RentChangeSchema, fields)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('ambiguous Airtable responses', () => {
  it('rejects a duplicate record across pages', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ records: [record], offset: 'more' }))
      .mockResolvedValueOnce(Response.json({ records: [record] })));
    await expect(new AirtableClient(env).fetchAll(ids.RENT_CHANGES_TABLE_ID, RentChangeSchema))
      .rejects.toThrow(/duplicate/i);
  });

  it('rejects an update response for a different record', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: 'recOther', fields: { Code: 'R1' } })));
    await expect(new AirtableClient(env).update(TABLES.ROOMS, RoomSchema, 'recRoom', { Code: 'R1' }))
      .rejects.toThrow(/record ID/);
  });
});
