import { previewGeneration } from '@rent/database';
import { journalStore } from '@rent/database-d1';
import { expect, it } from 'vitest';
import { input, approval } from './production-fixture';
import { rehearsal } from './rental-fixtures';
import { stageProduction } from '../production-database';
import { readRecovery, reconstruct } from '../recover-live';
import { digest, names } from '../rental-records';

it.each([
  'source',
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
    if (issue === 'source') f.target.source = 'other-records';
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

it('M08 rebuilds a lost database from its backup and journal', async () => {
  const f = await input();
  const { backup, frozen } = await rehearsal(async (db) => {
    await stageProduction(db, f);
    const backup = await readRecovery(db);
    const store = () => journalStore(db, f.approval.run.day);
    const { bills } = await previewGeneration(store(), f.now);
    const saved = await store().generateRents(bills);
    expect(saved.map((r) => r.status)).toEqual(['committed', 'committed', 'committed']);
    const paid = await store().recordPayment({
      operationId: 'receipt',
      expected: 'ok',
      current: 'ok',
      chargeId: saved[0]!.ids[0]!,
      expectedBalanceCents: bills[0]!.amountCents,
      amountCents: 101,
      paidDate: f.approval.run.day,
      method: 'Cash',
      label: 'Demo',
      notes: '',
    });
    expect(paid.status).toBe('committed');
    return { backup, frozen: await readRecovery(db) };
  });
  const { rows } = reconstruct(backup, frozen.changes);
  const inventory = Object.fromEntries(
    names.map((n) => [n, rows.filter((e) => e.name === n).map((e) => e.row.id)]),
  );
  const data = { ...f.data, entries: rows, inventory };
  const rebuilt = { ...f, data, approval: approval({ ...f.approval.run, manifest: digest(data) }) };
  await rehearsal(async (db) => {
    expect(await stageProduction(db, rebuilt)).toMatchObject({ verified: true, records: 36 });
    expect((await readRecovery(db)).rows).toEqual(frozen.rows);
  });
});
