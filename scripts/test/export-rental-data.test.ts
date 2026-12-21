import { expect, it, vi } from 'vitest';
import { capture, validateSnapshot, stagingBase, readSnapshot } from '../export-rental-data';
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

it.each([
  'cycle',
  'truncated',
  'drift',
  'schema',
  'duplicate',
  'link',
  'extra',
  'money',
  'attachment',
] as const)('M02 fails closed on %s', async (problem) => {
  await expect(
    capture(stagingBase, source(problem).read, stamp).then((x) => validateSnapshot(x, stamp)),
  ).rejects.toThrow();
});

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
  const { verifyFresh } = await import('../export-rental-data');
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
