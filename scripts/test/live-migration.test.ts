import { expect, it, vi } from 'vitest';
import { input, approval } from './production-fixture';
import { rehearsal } from './rental-fixtures';
import { stageProduction, limitedReads } from '../live-migration';
import { digest } from '../rental-snapshot';
import { stagingBase } from '../export-rental-data';

it('counts failed attempts and refuses reads beyond the limit or after rate limiting', async () => {
  const send = vi.fn(async () => ({ status: 200 }));
  const read = limitedReads(1, send);
  await read();
  await expect(read()).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  const limited = vi.fn(async () => ({ status: 429 }));
  const request = limitedReads(5, limited);
  await expect(request()).rejects.toThrow();
  await expect(request()).rejects.toThrow();
  expect(limited).toHaveBeenCalledTimes(1);
  expect(() => limitedReads(-1, send)).toThrow();
});
it.each([
  'source',
  'staging',
  'candidate',
  'account',
  'release',
  'signature',
  'age',
  'missing',
  'cent',
  'swap',
])('rejects %s before installing any data', async (issue) => {
  await rehearsal(async (db) => {
    const f = await input();
    const charges = f.data.entries.filter((e) => e.name === 'Charges');
    const payments = f.data.entries.filter((e) => e.name === 'Payments');
    if (issue === 'source') f.target.source = 'appOther';
    if (issue === 'staging') f.target.source = stagingBase;
    if (issue === 'candidate') f.target.name = 'rent-candidate-test';
    if (issue === 'account') f.target.account = 'c'.repeat(32);
    if (issue === 'release') f.target.release = 'b'.repeat(40);
    if (issue === 'signature') f.approval.signature = '';
    if (issue === 'age') f.now = new Date('2026-12-09T15:00:00Z');
    if (issue === 'missing') {
      f.data.entries.pop();
      f.approval = approval({ ...f.approval.run, manifest: digest(f.data) });
    }
    if (issue === 'cent') charges[0]!.row.amount_cents = 70001;
    if (issue === 'swap')
      [payments[0]!.row.charge_id, payments[1]!.row.charge_id] = [
        payments[1]!.row.charge_id!,
        payments[0]!.row.charge_id!,
      ];
    await expect(stageProduction(db, f)).rejects.toThrow();
    expect(
      (await db.prepare("SELECT name FROM sqlite_schema WHERE name='rental_meta'").all()).results,
    ).toHaveLength(0);
  });
});
it('resumes a matching import, rejects drift and seals only after reconciliation', async () => {
  await rehearsal(async (db) => {
    const f = await input();
    await expect(
      stageProduction(db, f, () => {
        throw Error('interrupted');
      }),
    ).rejects.toThrow('interrupted');
    expect(await db.prepare('SELECT version FROM rental_meta').first('version')).toBe(0);
    await db.prepare("UPDATE properties SET name='drift'").run();
    await expect(stageProduction(db, f)).rejects.toThrow();
    expect(await db.prepare('SELECT version FROM rental_meta').first('version')).toBe(0);
  });
  await rehearsal(async (db) => {
    const f = await input();
    await expect(
      stageProduction(db, f, () => {
        throw Error('interrupted');
      }),
    ).rejects.toThrow('interrupted');
    expect(await stageProduction(db, f)).toMatchObject({ verified: true, records: 32 });
    expect(await stageProduction(db, f)).toMatchObject({ inserted: 0 });
    expect(await db.prepare('SELECT sealed FROM rehearsal').first('sealed')).toBe(1);
  });
});
it('leaves an occupied destination alone', async () =>
  rehearsal(async (db) => {
    await db.prepare('CREATE TABLE prior(id TEXT)').run();
    await expect(stageProduction(db, await input())).rejects.toThrow();
    expect(await db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='prior'").first('n')).toBe(1);
  }));

it('refuses even signed malformed rental data before creating tables', async () =>
  rehearsal(async (db) => {
    const f = await input();
    f.data.entries.find((e) => e.name === 'Rooms')!.row.code = 'bad code';
    f.approval = approval({ ...f.approval.run, manifest: digest(f.data) });
    await expect(stageProduction(db, f)).rejects.toThrow('room code');
    expect(await db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='rental_meta'").first('n')).toBe(
      0,
    );
  }));
it('retains approved historical zero rows without accepting a new zero', async () =>
  rehearsal(async (db) => {
    const f = await input();
    for (const id of ['recBill4M1', 'recReceipt4']) {
      f.data.entries.find((e) => e.row.id === id)!.row.amount_cents = 0;
      f.data.exceptions.push(id);
    }
    f.approval = approval({ ...f.approval.run, manifest: digest(f.data) });
    expect((await stageProduction(db, f)).verified).toBe(true);
    expect(await db.prepare('SELECT count(*) n FROM payments WHERE amount_cents=0').first('n')).toBe(1);
    await expect(
      db.prepare("UPDATE charges SET amount_cents=0 WHERE id='recBill1M12'").run(),
    ).rejects.toThrow();
  }));

it('requires an independent destination match and reports the sealed revision and per-table counts', async () =>
  rehearsal(async (db) => {
    const f = await input();
    for (const other of [
      { account: 'c'.repeat(32) },
      { database: '87654321-1234-4123-8123-123456789abc' },
      { name: 'rent-production-other' },
      { bindings: 1 },
    ]) {
      await expect(
        stageProduction(db, { ...f, destination: { ...f.destination, ...other } }),
      ).rejects.toThrow('destination');
    }
    const result = await stageProduction(db, f);
    expect(result).toMatchObject({
      manifest: digest(f.data),
      counts: { Payments: 4, Charges: 15 },
      revision: expect.any(Number),
      differences: {},
    });
  }));

it('loads only the signed values if the caller edits a later batch', async () =>
  rehearsal(async (db) => {
    const f = await input();
    const receipt = f.data.entries.find((e) => e.name === 'Payments')!.row;
    const note = receipt.notes;
    await stageProduction(db, f, () => {
      receipt.notes = 'changed after validation';
    });
    expect(await db.prepare('SELECT notes FROM payments WHERE id=?').bind(receipt.id).first('notes')).toBe(
      note,
    );
  }));
it.each([
  "INSERT INTO write_context VALUES(1,'orphan')",
  "INSERT INTO recovery_changes VALUES(1,'orphan','payments','recMissing',null,'{}')",
])('refuses to seal over orphan recovery state %s', async (sql) =>
  rehearsal(async (db) => {
    const f = await input();
    await expect(
      stageProduction(db, f, () => {
        throw Error('stop');
      }),
    ).rejects.toThrow('stop');
    await db.prepare(sql).run();
    await expect(stageProduction(db, f)).rejects.toThrow();
    expect(await db.prepare('SELECT sealed FROM rehearsal').first('sealed')).toBe(0);
  }),
);
