import { expect, it } from 'vitest';
import { loadRecords } from '../load-records';
import { normalize } from '../rental-records';
import { checked, day, rehearsal, rentals, stamp } from './rental-fixtures';

it('M03 resumes only the same manifest and makes repeat import a no-op', async () => {
  await rehearsal(async (db) => {
    const bundle = await checked();
    const options = { batchSize: 4 };
    await expect(
      loadRecords(db, bundle, {
        ...options,
        afterBatch: () => {
          throw Error('interrupted');
        },
      }),
    ).rejects.toThrow('interrupted');
    expect(await db.prepare('SELECT version FROM rental_meta').first('version')).toBe(0);
    const another = await checked(rentals(), new Date(stamp.getTime() + 100));
    await expect(loadRecords(db, another)).rejects.toThrow('manifest');
    expect((await loadRecords(db, bundle, options)).verified).toBe(true);
    const revision = await db.prepare('SELECT revision FROM rental_meta').first('revision');
    expect((await loadRecords(db, bundle, options)).inserted).toBe(0);
    expect(await db.prepare('SELECT revision FROM rental_meta').first('revision')).toBe(revision);
    expect(await db.prepare('SELECT version FROM rental_meta').first('version')).toBe(2);
  });
});

it('M03 resumes at each of the seven entity boundaries without replaying prior writes', async () => {
  await rehearsal(async (db) => {
    const bundle = await checked();
    let progress = 0;
    for (const count of [1, 4, 3, 4, 15, 4, 1]) {
      progress += count;
      await expect(
        loadRecords(db, bundle, {
            batchSize: count,
          afterBatch: () => {
            throw Error('pause');
          },
        }),
      ).rejects.toThrow('pause');
      expect(await db.prepare('SELECT cursor FROM rehearsal').first('cursor')).toBe(progress);
      expect(await db.prepare('SELECT version FROM rental_meta').first('version')).toBe(0);
    }
    expect(await loadRecords(db, bundle)).toMatchObject({
      verified: true,
      inserted: 0,
      records: 32,
    });
  });
});

it('M03 keeps a modified partial load unselectable', async () => {
  await rehearsal(async (db) => {
    const bundle = await checked();
    await expect(
      loadRecords(db, bundle, {
        batchSize: 8,
        afterBatch: () => {
          throw Error('pause');
        },
      }),
    ).rejects.toThrow('pause');
    await db.prepare("UPDATE tenants SET notes='manual tamper' WHERE id='recPerson2'").run();
    await expect(loadRecords(db, bundle)).rejects.toThrow();
    expect(await db.prepare('SELECT version FROM rental_meta').first('version')).toBe(0);
  });
});

it('M02 refuses an existing database before any schema or record mutation', async () => {
  await rehearsal(async (db) => {
    const bundle = await checked();
    await db.prepare('CREATE TABLE existing(id INTEGER)').run();
    await expect(loadRecords(db, bundle)).rejects.toThrow('non-rehearsal');
    expect(await db.prepare("SELECT name FROM sqlite_schema WHERE name='properties'").first()).toBeNull();
  });
});

it.each([
  ['duplicate', (rows) => rows.Tenants.push(rows.Tenants[0]!)],
  ['link', (rows) => (rows.Payments[0]!.fields.Charge = ['recBad'])],
  ['money', (rows) => (rows.Payments[0]!.fields.Amount = 2.001)],
] as [string, (rows: ReturnType<typeof rentals>) => void][])('M02 fails closed on %s', (problem, spoil) => {
  const rows = rentals();
  spoil(rows);
  expect(() => normalize(rows, day)).toThrow(problem);
});
