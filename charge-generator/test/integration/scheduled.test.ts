import { fetchMock } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRIVATE_DETAIL,
  db,
  failReads,
  insert,
  loseBatch,
  migrate,
  rejectWrites,
  runManually,
  runScheduled,
  snapshot,
  sql,
  stored,
  type Stored,
} from './d1-billing';

const DISCORD_ORIGIN = 'https://discord.test';
const GREEN = 0x00c851;
const YELLOW = 0xffbb33;
const RED = 0xff4444;
const APRIL = new Date(Date.UTC(2026, 3, 15));
const DECEMBER = new Date(Date.UTC(2026, 11, 15));
const JANUARY = new Date(Date.UTC(2027, 0, 15));

type Embed = { color: number; fields: { name: string; value: string }[] };

beforeEach(async () => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  await migrate();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  fetchMock.assertNoPendingInterceptors();
  fetchMock.deactivate();
});

function tenancy(
  id: string,
  label: string,
  monthlyCents: number | null,
  dueDay: number | null = null,
  dates: { start?: string; end?: string } = {},
) {
  return {
    id,
    label,
    monthly_cents: monthlyCents,
    due_day: dueDay,
    start_date: dates.start ?? null,
    end_date: dates.end ?? null,
  };
}

function issued(id: string, tenancyId: string, due: string, cents: number, changes: Stored = {}) {
  return {
    id,
    tenancy_id: tenancyId,
    label: 'Existing',
    kind: 'Rent',
    period: due.slice(0, 7),
    due_date: due,
    amount_cents: cents,
    ...changes,
  };
}

function generated(tenancyId: string, label: string, due: string, cents: number) {
  const period = due.slice(0, 7);
  return {
    tenancy_id: tenancyId,
    label: `${label} ${period} Rent`,
    kind: 'Rent',
    period,
    due_date: due,
    amount_cents: cents,
    paid_cents: 0,
  };
}

async function newBills(known: string[] = []) {
  return (await stored('charges'))
    .filter(({ id }) => !known.includes(String(id)))
    .map(({ tenancy_id, label, kind, period, due_date, amount_cents, paid_cents }) => ({
      tenancy_id, label, kind, period, due_date, amount_cents, paid_cents,
    }))
    .sort((a, b) => String(a.tenancy_id).localeCompare(String(b.tenancy_id)));
}

async function otherRecords() {
  const records = await snapshot();
  return {
    ...records,
    charges: [],
    tenancies: records.tenancies!.map((row: Stored) => ({ ...row, billing_revision: null })),
  };
}

function parseBody(body: unknown): { embeds: Embed[] } {
  if (typeof body === 'string') return JSON.parse(body);
  if (body instanceof ArrayBuffer || body instanceof Uint8Array) return JSON.parse(new TextDecoder().decode(body));
  throw new Error(`Unexpected mock request body: ${String(body)}`);
}

function mockDiscord(statusCode = 204): Embed[] {
  const embeds: Embed[] = [];
  fetchMock
    .get(DISCORD_ORIGIN)
    .intercept({ path: '/webhook', method: 'POST' })
    .reply((opts) => {
      embeds.push(parseBody(opts.body).embeds[0]!);
      return statusCode === 204 ? { statusCode } : { statusCode, data: 'bad gateway' };
    });
  return embeds;
}

function embedField(embed: Embed | undefined, prefix: string) {
  return embed?.fields.find((field) => field.name.startsWith(prefix));
}

function fieldNames(embed: Embed | undefined) {
  return embed?.fields.map((field) => field.name);
}

function captureLogs() {
  const lines: string[] = [];
  for (const method of ['log', 'error', 'warn'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
  }
  return lines;
}

function changeBeforeSave(change: () => Promise<unknown>) {
  const batch = db.batch.bind(db);
  return vi.spyOn(db, 'batch').mockImplementationOnce(async (statements) => {
    await change();
    return batch(statements);
  });
}

function expectPrivate(...output: unknown[]) {
  const text = JSON.stringify(output).replace(/rec[0-9a-f]{24}/g, 'generated-id');
  const amounts = ['1000', '1500', '2000', '1234.56', '987.65', '123456', '98765'];
  for (const detail of ['Alice', 'Bob', 'Carol', PRIVATE_DETAIL, 'constraint', ...amounts]) {
    expect(text).not.toContain(detail);
  }
}

const threeTenancies = [
  tenancy('rec1', 'Alice', 100000, 5),
  tenancy('rec2', 'Bob', 150000, 10),
  tenancy('rec3', 'Carol', 200000, 15),
];

describe('scheduled handler', () => {
  it('happy path: creates charges for all active tenancies and posts a green summary', async () => {
    await insert(
      'tenancies',
      tenancy('rec1', 'A', 100000, 5),
      tenancy('rec2', 'B', 150000, 10),
      tenancy('rec3', 'C', 200000, 28),
    );
    const others = await otherRecords();
    const embeds = mockDiscord();

    await runScheduled(APRIL);

    expect(await newBills()).toEqual([
      generated('rec1', 'A', '2026-05-05', 100000),
      generated('rec2', 'B', '2026-05-10', 150000),
      generated('rec3', 'C', '2026-05-28', 200000),
    ]);
    expect(await otherRecords()).toEqual(others);
    expect(embeds[0]?.color).toBe(GREEN);
    expect(fieldNames(embeds[0])).toEqual(['✅ Created (3)', '⏭ Already existed (0)']);
    const ids = Object.fromEntries((await stored('charges')).map((charge) => [charge.tenancy_id, charge.id]));
    expect(embedField(embeds[0], '✅')?.value.split('\n')).toEqual([
      `tenancy rec1 → charge ${ids.rec1} due 2026-05-05`,
      `tenancy rec2 → charge ${ids.rec2} due 2026-05-10`,
      `tenancy rec3 → charge ${ids.rec3} due 2026-05-28`,
    ]);
  });

  it('considers only tenancies with no End Date or an End Date after the run date', async () => {
    await insert(
      'tenancies',
      tenancy('recOpen', 'Open', 100000, 5),
      tenancy('recLater', 'Later', 110000, 5, { end: '2026-12-31' }),
      tenancy('recTomorrow', 'Tomorrow', 120000, 5, { end: '2026-04-16' }),
      tenancy('recToday', 'Today', 130000, 5, { end: '2026-04-15' }),
      tenancy('recPast', 'Past', 140000, 5, { end: '2026-04-14' }),
    );
    const embeds = mockDiscord();

    await runScheduled(APRIL);

    expect(await newBills()).toEqual([
      generated('recLater', 'Later', '2026-05-05', 110000),
      generated('recOpen', 'Open', '2026-05-05', 100000),
    ]);
    expect(fieldNames(embeds[0])).toEqual([
      '✅ Created (2)',
      '⏭ Already existed (0)',
      '⏭ Skipped: outside tenancy dates (1)',
    ]);
    expect(embedField(embeds[0], '⏭ Skipped')?.value).toBe('tenancy recTomorrow');
  });

  describe('tenancy date window', () => {
    it('skips a tenancy whose due date is before Start Date', async () => {
      await insert('tenancies', tenancy('rec1', 'Alice', 100000, 5, { start: '2026-06-10' }));
      const before = await snapshot();
      const embeds = mockDiscord();

      await runScheduled(APRIL);

      expect(await snapshot()).toEqual(before);
      const outside = embedField(embeds[0], '⏭ Skipped: outside tenancy dates');
      expect(outside?.name).toBe('⏭ Skipped: outside tenancy dates (1)');
      expect(outside?.value).toBe('tenancy rec1');
      const existed = embedField(embeds[0], '⏭ Already existed');
      expect(existed?.name).toBe('⏭ Already existed (0)');
      expect(existed?.value).not.toContain('rec1');
      expectPrivate(embeds);
    });

    it('skips a tenancy whose due date is after End Date', async () => {
      await insert('tenancies', tenancy('rec1', 'Alice', 100000, 20, { end: '2026-05-15' }));
      const before = await snapshot();
      const embeds = mockDiscord();

      await runScheduled(APRIL);

      expect(await snapshot()).toEqual(before);
      expect(embedField(embeds[0], '⏭ Skipped: outside tenancy dates')).toEqual(
        expect.objectContaining({ name: '⏭ Skipped: outside tenancy dates (1)', value: 'tenancy rec1' }),
      );
      expect(embedField(embeds[0], '⏭ Already existed')?.value).not.toContain('rec1');
    });

    it('logs the outside count with the other counts', async () => {
      await insert('tenancies', tenancy('rec1', 'Alice', 100000, 20, { end: '2026-05-15' }));
      mockDiscord();
      const logs = captureLogs();

      await runScheduled(APRIL);

      expect(logs).toEqual(['[2026-05] created=0 skipped=0 outside=1 errors=0 discord=true']);
      expect(await stored('charges')).toEqual([]);
    });

    it('creates the charge when the due date equals End Date', async () => {
      await insert('tenancies', tenancy('rec1', 'Alice', 100000, 15, { end: '2026-05-15' }));
      const embeds = mockDiscord();

      await runScheduled(APRIL);

      expect(await newBills()).toEqual([generated('rec1', 'Alice', '2026-05-15', 100000)]);
      expect(fieldNames(embeds[0])).toEqual(['✅ Created (1)', '⏭ Already existed (0)']);
    });

    it('creates the charge when the due date equals Start Date', async () => {
      await insert('tenancies', tenancy('rec1', 'Alice', 100000, null, { start: '2026-05-10' }));
      const embeds = mockDiscord();

      await runScheduled(APRIL);

      expect(await newBills()).toEqual([generated('rec1', 'Alice', '2026-05-10', 100000)]);
      expect(fieldNames(embeds[0])).toEqual(['✅ Created (1)', '⏭ Already existed (0)']);
    });
  });

  it('idempotency: skips tenancies already covered for the period', async () => {
    await insert('tenancies', ...threeTenancies);
    await insert(
      'charges',
      issued('recExisting1', 'rec1', '2026-05-05', 100000),
      issued('recExisting2', 'rec2', '2026-05-10', 150000),
    );
    const existing = await stored('charges');
    const embeds = mockDiscord();

    await runScheduled(APRIL);

    expect((await stored('charges')).slice(0, 2)).toEqual(existing);
    expect(await newBills(['recExisting1', 'recExisting2'])).toEqual([
      generated('rec3', 'Carol', '2026-05-15', 200000),
    ]);
    expect(embeds[0]?.color).toBe(GREEN);
    expect(fieldNames(embeds[0])).toEqual(['✅ Created (1)', '⏭ Already existed (2)']);
    expect(embedField(embeds[0], '⏭ Already existed')?.value).toBe('tenancy rec1\ntenancy rec2');
    expectPrivate(embeds);
  });

  it('all-covered idempotency posts yellow and creates nothing', async () => {
    await insert('tenancies', tenancy('rec1', 'A', 100000, 5), tenancy('rec2', 'B', 150000, 10));
    await insert(
      'charges',
      issued('recExisting1', 'rec1', '2026-05-05', 100000),
      issued('recExisting2', 'rec2', '2026-05-10', 150000),
    );
    const before = await snapshot();
    const embeds = mockDiscord();

    await runScheduled(APRIL);

    expect(await snapshot()).toEqual(before);
    expect(embeds[0]?.color).toBe(YELLOW);
    expect(fieldNames(embeds[0])).toEqual(['✅ Created (0)', '⏭ Already existed (2)']);
  });

  it('refused insert: saves none of the run, reports every tenancy, and posts red', async () => {
    await insert('tenancies', ...threeTenancies);
    await rejectWrites('charges', 'INSERT', "NEW.tenancy_id='rec2'");
    const before = await snapshot();
    const batch = vi.spyOn(db, 'batch');
    const logs = captureLogs();
    const embeds = mockDiscord();

    await runScheduled(APRIL);

    expect(batch).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toEqual(before);
    expect(embeds[0]?.color).toBe(RED);
    expect(fieldNames(embeds[0])).toEqual(['✅ Created (0)', '⏭ Already existed (0)', '❌ Errors (3)']);
    expect(embedField(embeds[0], '❌')?.value.split('\n')).toEqual([
      'tenancy rec1: Database create failed',
      'tenancy rec2: Database create failed',
      'tenancy rec3: Database create failed',
    ]);
    expect(logs).toContain('[charge error] period=2026-05 tenancy=rec2 status=failed');
    expect(logs).toContain('[2026-05] created=0 skipped=0 outside=0 errors=3 discord=true');
    expectPrivate(embeds, logs);
  });

  it.each([
    [
      'has its rent changed',
      () => sql("UPDATE tenancies SET monthly_cents=123456 WHERE id='rec1'").run(),
      [],
    ],
    [
      'is billed by someone else',
      () => insert('charges', issued('recOther', 'rec1', '2026-05-05', 98765)),
      [expect.objectContaining({ id: 'recOther', tenancy_id: 'rec1', period: '2026-05', amount_cents: 98765 })],
    ],
  ])(
    'partial failure: skips a tenancy that %s during the run, creates the rest, and posts red',
    async (_, change, rec1Bills) => {
      await insert('tenancies', ...threeTenancies);
      changeBeforeSave(change);
      const logs = captureLogs();
      const embeds = mockDiscord();

      await runScheduled(APRIL);

      const charges = await stored('charges');
      expect(charges.filter((charge) => charge.tenancy_id === 'rec1')).toEqual(rec1Bills);
      expect(charges).toHaveLength(2 + rec1Bills.length);
      expect(await newBills(['recOther'])).toEqual([
        generated('rec2', 'Bob', '2026-05-10', 150000),
        generated('rec3', 'Carol', '2026-05-15', 200000),
      ]);
      expect(embeds[0]?.color).toBe(RED);
      expect(fieldNames(embeds[0])).toEqual(['✅ Created (2)', '⏭ Already existed (0)', '❌ Errors (1)']);
      expect(embedField(embeds[0], '❌')?.value).toBe('tenancy rec1: Database create failed');
      expect(logs).toContain('[charge error] period=2026-05 tenancy=rec1 status=failed');
      expect(logs).toContain('[2026-05] created=2 skipped=0 outside=0 errors=1 discord=true');
      expectPrivate(embeds, logs);
    },
  );

  it('lost save reply with nothing saved: reports every bill as uncertain and does not retry', async () => {
    await insert('tenancies', ...threeTenancies);
    const before = await snapshot();
    const batch = loseBatch('before commit');
    const logs = captureLogs();
    const embeds = mockDiscord();

    await runScheduled(APRIL);

    expect(batch).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toEqual(before);
    expect(embeds[0]?.color).toBe(RED);
    expect(fieldNames(embeds[0])).toEqual(['✅ Created (0)', '⏭ Already existed (0)', '❌ Errors (3)']);
    expect(embedField(embeds[0], '❌')?.value.split('\n')).toEqual(
      ['rec1', 'rec2', 'rec3'].map(
        (id) => `tenancy ${id}: Database save uncertain. Check existing bills before retrying.`,
      ),
    );
    expect(logs).toContain('[charge error] period=2026-05 tenancy=rec1 status=uncertain');
    expectPrivate(embeds, logs);
  });

  it('lost save reply after saving: reports each saved bill once and a rerun creates nothing', async () => {
    await insert('tenancies', ...threeTenancies);
    const batch = loseBatch('after commit');
    const logs = captureLogs();
    const first = mockDiscord();

    await runScheduled(APRIL);

    const saved = await stored('charges');
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await newBills()).toEqual([
      generated('rec1', 'Alice', '2026-05-05', 100000),
      generated('rec2', 'Bob', '2026-05-10', 150000),
      generated('rec3', 'Carol', '2026-05-15', 200000),
    ]);
    expect(first[0]?.color).toBe(GREEN);
    expect(fieldNames(first[0])).toEqual(['✅ Created (3)', '⏭ Already existed (0)']);

    const second = mockDiscord();
    await runScheduled(APRIL);

    expect(await stored('charges')).toEqual(saved);
    expect(fieldNames(second[0])).toEqual(['✅ Created (0)', '⏭ Already existed (3)']);
    expectPrivate(first, second, logs);
  });

  it('Discord webhook 502 does not throw after charges are created', async () => {
    await insert('tenancies', tenancy('rec1', 'A', 100000, 5));
    const logs = captureLogs();
    mockDiscord(502);

    await expect(runScheduled(APRIL)).resolves.not.toThrow();

    expect(await newBills()).toEqual([generated('rec1', 'A', '2026-05-05', 100000)]);
    expect(logs).toContain('[2026-05] created=1 skipped=0 outside=0 errors=0 discord=false');
  });

  it('failed database read: posts red, creates nothing, and a later run issues the rent', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: APRIL });
    await insert('tenancies', tenancy('rec1', 'Alice', 100000, 5));
    const before = await snapshot();
    const logs = captureLogs();
    const failed = mockDiscord();
    const reads = failReads();

    await expect(runManually(APRIL)).rejects.toThrow(/^Database read failed$/);

    reads.mockRestore();
    expect(await snapshot()).toEqual(before);
    expect(failed[0]?.color).toBe(RED);
    expect(fieldNames(failed[0])).toEqual(['✅ Created (0)', '⏭ Already existed (0)', '❌ Errors (1)']);
    expect(embedField(failed[0], '❌')?.value).toBe('Database read failed');
    expectPrivate(failed, logs);

    const recovered = mockDiscord();
    expect((await runManually(APRIL)).status).toBe(200);
    expect(await newBills()).toEqual([generated('rec1', 'Alice', '2026-05-05', 100000)]);
    expect(fieldNames(recovered[0])).toEqual(['✅ Created (1)', '⏭ Already existed (0)']);
  });
});

describe('adopted rent schedule', () => {
  const change = (
    tenancyId: string,
    order: number,
    cents: number,
    date = '2027-02-12',
    kind = 'Ongoing',
    changes: Stored = {},
  ) => ({
    id: `${tenancyId}Change${order}`,
    tenancy_id: tenancyId,
    kind,
    effective_date: date,
    previous_cents: 90000,
    new_cents: cents,
    created_at: `2027-01-10T00:00:0${order}.000Z`,
    ...changes,
  });

  it.each(['2026-08', null])('generates January exactly once with a paid historical bond (period %s)', async (period) => {
    await insert('tenancies', tenancy('recA', 'Example', 90000, 3, { start: '2026-08-03' }));
    await insert(
      'charges',
      issued('recOldBond', 'recA', '2026-08-03', 90000, { kind: 'Bond', period }),
      issued('recOldRent', 'recA', '2026-08-03', 90000),
    );
    await insert(
      'payments',
      { id: 'recBondReceipt', charge_id: 'recOldBond', label: 'Bond', amount_cents: 90000, paid_date: '2026-08-03' },
      { id: 'recRentReceipt', charge_id: 'recOldRent', label: 'Rent', amount_cents: 90000, paid_date: '2026-08-03' },
    );
    const history = await stored('charges');
    const others = await otherRecords();
    expect(history.map((charge) => charge.paid_cents)).toEqual([90000, 90000]);

    for (const pass of [1, 2]) {
      const embeds = mockDiscord();
      await runScheduled(DECEMBER);
      expect(fieldNames(embeds[0])).toEqual(
        pass === 1
          ? ['✅ Created (1)', '⏭ Already existed (0)']
          : ['✅ Created (0)', '⏭ Already existed (1)'],
      );
      expect((await stored('charges')).slice(0, 2)).toEqual(history);
      expect(await newBills(['recOldBond', 'recOldRent'])).toEqual([
        generated('recA', 'Example', '2027-01-03', 90000),
      ]);
      expect(await otherRecords()).toEqual(others);
    }
  });

  it('blocks a bond touching the generated month and an untyped duplicate of historical rent', async () => {
    const ids = ['recPeriod', 'recDue', 'recDuplicate'];
    await insert('tenancies', ...ids.map((id) => tenancy(id, 'Example', 90000, 1)));
    const bond = { kind: 'Bond', period: '2026-08' };
    await insert(
      'charges',
      issued('recB1', 'recPeriod', '2026-08-01', 90000, { ...bond, period: '2027-02' }),
      issued('recB2', 'recDue', '2027-02-01', 90000, bond),
      issued('recR1', 'recDuplicate', '2026-08-01', 90000),
      issued('recR2', 'recDuplicate', '2026-08-01', 90000, { kind: null }),
    );
    const before = await snapshot();
    const embeds = mockDiscord();

    await runScheduled(JANUARY);

    expect(await snapshot()).toEqual(before);
    expect(embeds[0]?.color).toBe(RED);
    expect(fieldNames(embeds[0])).toEqual(['✅ Created (0)', '⏭ Already existed (0)', '❌ Errors (3)']);
    expect(embedField(embeds[0], '❌')?.value.split('\n')).toEqual(
      ids.map((id) => `tenancy ${id}: check rent history, dates and bill links`),
    );
  });

  it('the database refuses duplicate rent for a period and a bill without exactly one tenancy', async () => {
    await insert('tenancies', tenancy('recA', 'A', 90000, 1), tenancy('recB', 'B', 90000, 1));
    await insert('charges', issued('recR1', 'recA', '2026-08-01', 90000));
    const before = await snapshot();

    await expect(insert('charges', issued('recR2', 'recA', '2026-08-01', 90000))).rejects.toThrow(
      'UNIQUE constraint failed: charges.tenancy_id, charges.period',
    );
    await expect(
      insert('charges', issued('recBoth', 'recA,recB', '2026-08-01', 90000, { kind: 'Bond' })),
    ).rejects.toThrow('FOREIGN KEY constraint failed');
    await expect(
      insert('charges', issued('recNone', 'recA', '2026-08-01', 90000, { tenancy_id: null })),
    ).rejects.toThrow('NOT NULL constraint failed: charges.tenancy_id');

    expect(await snapshot()).toEqual(before);
  });

  it('generates January despite a historical mismatch but blocks either date overlapping January', async () => {
    const known = ['recHistorical', 'recByPeriod', 'recByDue'];
    await insert(
      'tenancies',
      ...['recOld', 'recPeriod', 'recDue'].map((id) => tenancy(id, 'Example', 90000, 1, { start: '2026-01-01' })),
    );
    await insert(
      'charges',
      issued('recHistorical', 'recOld', '2026-05-31', 90000, { period: '2026-06' }),
      issued('recByPeriod', 'recPeriod', '2026-12-31', 90000, { period: '2027-01' }),
      issued('recByDue', 'recDue', '2027-01-01', 90000, { period: '2026-12' }),
    );
    await insert('rent_changes', change('recOld', 1, 95000, '2027-01-01'));
    const history = await stored('charges');
    const embeds = mockDiscord();

    await runScheduled(DECEMBER);

    expect((await stored('charges')).slice(0, 3)).toEqual(history);
    expect(await newBills(known)).toEqual([generated('recOld', 'Example', '2027-01-01', 95000)]);
    expect(fieldNames(embeds[0])).toEqual(['✅ Created (1)', '⏭ Already existed (0)', '❌ Errors (2)']);
    expect(embedField(embeds[0], '❌')?.value.split('\n')).toEqual([
      'tenancy recPeriod: check rent history, dates and bill links',
      'tenancy recDue: check rent history, dates and bill links',
    ]);
  });

  it('prices February in January, respects an inclusive end, cancellation and replacement, and skips a sequential rerun', async () => {
    await insert(
      'tenancies',
      tenancy('recA', 'Private', 90000, 12, { start: '2026-06-12', end: '2027-02-12' }),
      tenancy('recB', 'B', 90000, 12, { start: '2027-02-12' }),
      tenancy('recC', 'C', 90000, 1, { start: '2027-02-15' }),
      tenancy('recD', 'D', 90000, 12, { end: '2027-02-11' }),
    );
    await insert(
      'charges',
      issued('recPartial', 'recC', '2027-02-15', 42000),
      issued('recBond', 'recA', '2026-06-12', 90000, { kind: 'Bond', period: null, due_date: null }),
    );
    await insert(
      'rent_changes',
      change('recA', 2, 81005),
      change('recA', 1, 95000),
      change('recA', 3, 99900, '2027-03-12'),
      change('recB', 1, 91000),
      change('recB', 2, 92500, '2027-02-12', 'Cancel'),
    );
    const history = await stored('charges');
    const others = await otherRecords();

    for (const pass of [1, 2]) {
      const embeds = mockDiscord();
      await runScheduled(JANUARY);
      expect(fieldNames(embeds[0])).toEqual([
        `✅ Created (${pass === 1 ? 2 : 0})`,
        `⏭ Already existed (${pass === 1 ? 1 : 3})`,
        '⏭ Skipped: outside tenancy dates (1)',
      ]);
      expect(embedField(embeds[0], '⏭ Skipped')?.value).toBe('tenancy recD');
      expect(JSON.stringify(embeds)).not.toContain('Private');
      expect((await stored('charges')).slice(0, 2)).toEqual(history);
      expect(await newBills(['recPartial', 'recBond'])).toEqual([
        generated('recA', 'Private', '2027-02-12', 81005),
        generated('recB', 'B', '2027-02-12', 90000),
      ]);
      expect(await otherRecords()).toEqual(others);
    }
  });

  it('preserves a reviewed one-off and flags ambiguous periods, invalid baselines, misdated links and tied decisions', async () => {
    await insert(
      'tenancies',
      ...['recA', 'recB', 'recC', 'recD', 'recE'].map((id) =>
        tenancy(id, 'Private', id === 'recC' ? null : 90000, 12),
      ),
    );
    await insert(
      'charges',
      issued('recAdjusted', 'recA', '2027-02-12', 85000),
      issued('recUnclear', 'recB', '2027-02-12', 90000, { period: null }),
      issued('recEarlier', 'recD', '2027-01-12', 90000),
    );
    const override = (id: string, chargeId: string) =>
      change(id, 1, 85000, '2027-02-12', 'One-off', { charge_id: chargeId, reason: 'Private discount' });
    await insert(
      'rent_changes',
      override('recA', 'recAdjusted'),
      override('recD', 'recEarlier'),
      change('recE', 1, 91000),
      change('recE', 1, 92000, '2027-02-12', 'Ongoing', { id: 'recTie' }),
    );
    const before = await snapshot();
    const embeds = mockDiscord();

    await runScheduled(JANUARY);

    expect(await snapshot()).toEqual(before);
    expect(fieldNames(embeds[0])).toEqual(['✅ Created (0)', '⏭ Already existed (1)', '❌ Errors (4)']);
    expect(embedField(embeds[0], '⏭ Already')?.value).toBe('tenancy recA');
    expect(embedField(embeds[0], '❌')?.value.split('\n')).toEqual(
      ['recB', 'recC', 'recD', 'recE'].map((id) => `tenancy ${id}: check rent history, dates and bill links`),
    );
    expect(JSON.stringify(embeds)).not.toContain('Private');
  });

  it.each(['One-off', 'Restore'])(
    'the database refuses a %s decision linked to another tenancy, without a bill or without a reason',
    async (kind) => {
      await insert('tenancies', tenancy('recA', 'A', 90000, 12), tenancy('recD', 'D', 90000, 12));
      await insert('charges', issued('recAdjusted', 'recA', '2027-02-12', 85000));
      const before = await snapshot();
      const decide = (tenancyId: string, link: Stored) =>
        insert('rent_changes', change(tenancyId, 1, 85000, '2027-02-12', kind, link));

      await expect(decide('recD', { charge_id: 'recAdjusted', reason: 'Discount' })).rejects.toThrow(
        'FOREIGN KEY constraint failed',
      );
      await expect(decide('recA', { reason: 'Discount' })).rejects.toThrow('CHECK constraint failed');
      await expect(decide('recA', { charge_id: 'recAdjusted', reason: ' ' })).rejects.toThrow(
        'CHECK constraint failed',
      );

      expect(await snapshot()).toEqual(before);
      await decide('recA', { charge_id: 'recAdjusted', reason: 'Discount' });
      expect(await stored('rent_changes')).toHaveLength(1);
    },
  );

  it('the database refuses a zero rent and an empty bill period', async () => {
    await expect(insert('tenancies', tenancy('recC', 'C', 0, 12))).rejects.toThrow('CHECK constraint failed');
    await insert('tenancies', tenancy('recB', 'B', 90000, 12));
    await expect(
      insert('charges', issued('recUnclear', 'recB', '2027-02-12', 90000, { period: '' })),
    ).rejects.toThrow('CHECK constraint failed');
    expect(await stored('tenancies')).toHaveLength(1);
    expect(await stored('charges')).toEqual([]);
  });

  it('refuses a rent change without a creation time and issues no rent when that time is unreadable', async () => {
    await insert('tenancies', tenancy('recA', 'Private', 90000, 12));
    await expect(
      insert('rent_changes', change('recA', 1, 92000, '2027-02-12', 'Ongoing', { created_at: null })),
    ).rejects.toThrow('NOT NULL constraint failed: rent_changes.created_at');
    await insert('rent_changes', change('recA', 1, 92000, '2027-02-12', 'Ongoing', { created_at: 'unknown' }));
    const before = await snapshot();
    const embeds = mockDiscord();

    await runScheduled(JANUARY);

    expect(await snapshot()).toEqual(before);
    expect(embeds[0]?.color).toBe(RED);
    expect(fieldNames(embeds[0])).toEqual(['✅ Created (0)', '⏭ Already existed (0)', '❌ Errors (1)']);
    expect(embedField(embeds[0], '❌')?.value).toBe('tenancy recA: check rent history, dates and bill links');
    expect(JSON.stringify(embeds)).not.toContain('Private');
  });
});
