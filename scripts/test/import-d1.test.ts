import { mkdtempSync, realpathSync, rmSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withRehearsal } from '../local-rehearsal';
import { expect, it } from 'vitest';
import { importSnapshot, localTarget } from '../import-d1';
import { capture, stagingBase } from '../export-rental-data';
import { source, stamp, rehearsal } from './rental-fixtures';

it('M03 resumes only the same manifest and makes repeat import a no-op', async () => {
  await rehearsal(async (db) => {
    const bundle = await capture(stagingBase, source().read, stamp);
    const options = { now: stamp, batchSize: 4 };
    await expect(
      importSnapshot(db, bundle, {
        ...options,
        afterBatch: () => {
          throw Error('interrupted');
        },
      }),
    ).rejects.toThrow('interrupted');
    expect(await db.prepare('SELECT version FROM rental_meta').first('version')).toBe(0);
    const another = await capture(stagingBase, source().read, new Date(stamp.getTime() + 100));
    await expect(importSnapshot(db, another, { now: new Date(stamp.getTime() + 100) })).rejects.toThrow(
      'manifest',
    );
    expect((await importSnapshot(db, bundle, options)).verified).toBe(true);
    const revision = await db.prepare('SELECT revision FROM rental_meta').first('revision');
    expect((await importSnapshot(db, bundle, options)).inserted).toBe(0);
    expect(await db.prepare('SELECT revision FROM rental_meta').first('revision')).toBe(revision);
    expect(await db.prepare('SELECT version FROM rental_meta').first('version')).toBe(1);
  });
});

it.each(['production', '../rehearsal-test', 'staging', 'https://example.invalid'])(
  'rejects target %s',
  (name) => {
    expect(() => localTarget(name)).toThrow();
  },
);

it('M03 resumes at each of the seven entity boundaries without replaying prior writes', async () => {
  await rehearsal(async (db) => {
    const bundle = await capture(stagingBase, source().read, stamp);
    let progress = 0;
    for (const count of [1, 4, 3, 4, 15, 4, 1]) {
      progress += count;
      await expect(
        importSnapshot(db, bundle, {
          now: stamp,
          batchSize: count,
          afterBatch: () => {
            throw Error('pause');
          },
        }),
      ).rejects.toThrow('pause');
      expect(await db.prepare('SELECT cursor FROM rehearsal').first('cursor')).toBe(progress);
      expect(await db.prepare('SELECT version FROM rental_meta').first('version')).toBe(0);
    }
    expect(await importSnapshot(db, bundle, { now: stamp })).toMatchObject({
      verified: true,
      inserted: 0,
      records: 32,
    });
  });
});

it('M03 keeps a modified partial load unselectable', async () => {
  await rehearsal(async (db) => {
    const bundle = await capture(stagingBase, source().read, stamp);
    await expect(
      importSnapshot(db, bundle, {
        now: stamp,
        batchSize: 8,
        afterBatch: () => {
          throw Error('pause');
        },
      }),
    ).rejects.toThrow('pause');
    await db.prepare("UPDATE tenants SET notes='manual tamper' WHERE id='recPerson2'").run();
    await expect(importSnapshot(db, bundle, { now: stamp })).rejects.toThrow();
    expect(await db.prepare('SELECT version FROM rental_meta').first('version')).toBe(0);
  });
});

it('M02 refuses an existing database before any schema or record mutation', async () => {
  await rehearsal(async (db) => {
    const bundle = await capture(stagingBase, source().read, stamp);
    await db.prepare('CREATE TABLE existing(id INTEGER)').run();
    await expect(importSnapshot(db, bundle, { now: stamp })).rejects.toThrow('non-rehearsal');
    expect(await db.prepare("SELECT name FROM sqlite_schema WHERE name='properties'").first()).toBeNull();
  });
});

it('refuses a link to a different target before starting local D1', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'rental-check-'));
  try {
    const dest = join(dir, 'rehearsal-a');
    mkdirSync(dest, { mode: 0o700 });
    writeFileSync(join(dest, '.rental-rehearsal'), 'rehearsal-a', { mode: 0o600 });
    symlinkSync(dir, join(dest, 'storage'));
    await expect(withRehearsal(dir, 'rehearsal-a', true, async () => true)).rejects.toThrow('target link');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('reopens a persisted disposable D1 rehearsal with its original manifest', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'rental-local-'));
  try {
    const snapshot = await capture(stagingBase, source().read, stamp);
    for (const first of [true, false]) {
      const result = await withRehearsal(dir, 'rehearsal-repeat', first, (db) =>
        importSnapshot(db, snapshot, { now: stamp }),
      );
      expect(result).toMatchObject({ verified: true, inserted: first ? 32 : 0 });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
