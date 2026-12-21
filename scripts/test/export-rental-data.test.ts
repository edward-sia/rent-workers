import { expect, it, vi } from 'vitest';
import { capture, validateSnapshot, stagingBase, readSnapshot, verifyFresh } from '../export-rental-data';
import { digest, entities, names } from '../rental-snapshot';
import { source, stamp } from './rental-fixtures';

it('M02 captures both passes in stable order and verifies counts and checksums', async () => {
  const api = source();
  const bundle = await capture(stagingBase, api.read, stamp);
  expect(api.pages()).toBeGreaterThan(14);
  expect(bundle.manifest.tables.Charges.count).toBe(15);
  expect(validateSnapshot(bundle, stamp).length).toBe(32);
  const copy = structuredClone(bundle);
  copy.records.Tenants![0]!.fields.Name = 'private change';
  expect(() => validateSnapshot(copy, stamp)).toThrow('checksum');
  expect(() => validateSnapshot(bundle, new Date('2027-01-01'))).toThrow('stale');
  expect(() => readSnapshot('/absent/snapshot.json')).toThrow();
});

it('M02 refuses production and arbitrary URLs before calling the transport', async () => {
  const read = vi.fn();
  await expect(capture('app6He8xRaUzNBTDl', read, stamp)).rejects.toThrow();
  await expect(capture('https://example.invalid', read, stamp)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it.each(['cycle', 'truncated', 'drift', 'schema', 'duplicate', 'link', 'extra', 'money'] as const)(
  'M02 fails closed on %s',
  async (problem) => {
    await expect(
      capture(stagingBase, source(problem).read, stamp).then((x) => validateSnapshot(x, stamp)),
    ).rejects.toThrow();
  },
);

it('rejects an incompatible format before importing', async () => {
  const snapshot = await capture(stagingBase, source().read, stamp);
  expect(() => validateSnapshot({ ...snapshot, version: 2 }, stamp)).toThrow();
});

it('M02 rejects an unexpected computed field in metadata', async () => {
  const api = source();
  await expect(
    capture(
      stagingBase,
      async (path) => {
        const result = await api.read(path);
        if ('tables' in result)
          result
            .tables!.find((t) => t.name === 'Charges')!
            .fields.push({ name: 'Unexpected', type: 'formula' });
        return result;
      },
      stamp,
    ),
  ).rejects.toThrow('schema');
});

it('M02 expires an otherwise valid rehearsal when the source changes after capture', async () => {
  const snapshot = await capture(stagingBase, source().read, stamp);
  await expect(verifyFresh(snapshot, source('swapped').read, stamp)).rejects.toThrow('source changed');
});

it('rejects a stable but incompatible amount field type', async () => {
  const api = source();
  await expect(
    capture(
      stagingBase,
      async (path) => {
        const result = await api.read(path);
        if ('tables' in result)
          result.tables!.find((t) => t.name === 'Charges')!.fields.find((f) => f.name === 'Amount')!.type =
            'singleLineText';
        return result;
      },
      stamp,
    ),
  ).rejects.toThrow('schema');
});

it('requests only supported fields on both passes and every page, even when the source returns extras', async () => {
  const api = source('attachment');
  api.rows.Payments[0]!.fields.Notes = 'Payment note';
  api.rows.Tenants[0]!.fields.Notes = 'Tenant note';
  api.rows.Rooms[0]!.fields.Notes = 'private room note';
  api.rows.Tenancies[0]!.fields.Bond = 123;
  api.rows.Properties[0]!.fields.Gas = 'Gas supply';
  const schema = (await api.read('/meta/bases/' + stagingBase + '/tables')).tables!;
  let pages = 0;
  const snapshot = await capture(
    stagingBase,
    async (path) => {
      const response = await api.read(path);
      if (!path.startsWith('/meta/')) {
        pages++;
        const url = new URL(path, 'https://example.invalid');
        const fields = url.searchParams.getAll('fields[]');
        const name = names.find((n) =>
          schema.some((t) => t.name === n && t.id === url.pathname.split('/').at(-1)),
        )!;
        expect(fields).toEqual([...Object.keys(entities[name].fields), ...entities[name].derived]);
        for (const excluded of entities[name].airtableOnly) expect(fields).not.toContain(excluded);
      }
      return response;
    },
    stamp,
  );
  expect(pages).toBe(16);
  expect(JSON.stringify(snapshot)).not.toMatch(/attFake|private room note/);
  expect(snapshot.records.Payments[0]!.fields.Notes).toBe('Payment note');
  expect(snapshot.records.Tenants[0]!.fields.Notes).toBe('Tenant note');
  expect(snapshot.records.Properties[0]!.fields.Gas).toBe('Gas supply');
  expect(snapshot.records.Charges[0]!.fields.Status).toBeDefined();
});

it('does not expire a supported snapshot for Airtable-only edits but still detects utility changes', async () => {
  const api = source();
  const snapshot = await capture(stagingBase, api.read, stamp);
  api.rows.Tenants[0]!.fields.Phone = 'private';
  await verifyFresh(snapshot, api.read, stamp);
  api.rows.Properties[0]!.fields.Gas = 'new supplier';
  await expect(verifyFresh(snapshot, api.read, stamp)).rejects.toThrow('source changed');
});

it('validates previous snapshot checksums before omitting only the agreed Airtable fields', async () => {
  const original = await capture(stagingBase, source().read, stamp);
  const expected = validateSnapshot(original, stamp);
  const { checksum, ...older } = structuredClone(original);
  older.records.Tenancies[0]!.fields.Bond = 900;
  older.manifest.tables.Tenancies.checksum = digest(older.records.Tenancies);
  expect(() => validateSnapshot({ ...older, checksum }, stamp)).toThrow('checksum');
  expect(validateSnapshot({ ...older, checksum: digest(older) }, stamp)).toEqual(expected);
  older.records.Tenancies[0]!.fields.Unapproved = 'unknown';
  older.manifest.tables.Tenancies.checksum = digest(older.records.Tenancies);
  expect(() => validateSnapshot({ ...older, checksum: digest(older) }, stamp)).toThrow('unexpected field');
});
