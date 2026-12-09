import {
  createExecutionContext,
  createScheduledController,
  env,
  fetchMock,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker from '../../src/index';
import type { Env } from '../../src/index';

const AT_ORIGIN = 'https://api.airtable.com';
const DISCORD_ORIGIN = 'https://discord.test';
const TENANCIES = 'tblvVmo12VikITRH6';
const CHARGES = 'tblNCw6ZxspNxiKCu';

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
  fetchMock.deactivate();
});

function tenancyRec(
  id: string,
  label: string,
  rent: number,
  dueDay?: number,
  dates: { start?: string; end?: string } = {},
) {
  const fields: Record<string, unknown> = { Label: label, 'Monthly Rent': rent };
  if (dueDay !== undefined) fields['Due Day'] = dueDay;
  if (dates.start !== undefined) fields['Start Date'] = dates.start;
  if (dates.end !== undefined) fields['End Date'] = dates.end;
  return { id, fields };
}

function chargeRec(id: string, label: string, tenancyIds: string[]) {
  return { id, fields: { Label: label, Tenancy: tenancyIds } };
}

function parseBody(body: unknown): any {
  if (typeof body === 'string') return JSON.parse(body);
  if (body instanceof ArrayBuffer) return JSON.parse(new TextDecoder().decode(body));
  if (body instanceof Uint8Array) return JSON.parse(new TextDecoder().decode(body));
  throw new Error(`Unexpected mock request body: ${String(body)}`);
}

async function runScheduled() {
  const ctx = createExecutionContext();
  await worker.scheduled(
    createScheduledController({
      scheduledTime: Date.UTC(2026, 3, 15),
    }),
    env as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
}

/** The Discord embed field whose name starts with `prefix`. */
function embedField(payload: any, prefix: string): { name: string; value: string } | undefined {
  return payload.embeds[0].fields.find((field: { name: string }) => field.name.startsWith(prefix));
}

function mockDiscord(statusCode = 204): any[] {
  const payloads: any[] = [];
  fetchMock
    .get(DISCORD_ORIGIN)
    .intercept({ path: '/webhook', method: 'POST' })
    .reply((opts) => {
      payloads.push(parseBody(opts.body));
      return statusCode === 204
        ? { statusCode }
        : { statusCode, data: 'bad gateway' };
    });
  return payloads;
}

describe('scheduled handler', () => {
  it('happy path: creates charges for all active tenancies and posts a green summary', async () => {
    let tenancyPath = '';
    fetchMock
      .get(AT_ORIGIN)
      .intercept({
        path: (path) => {
          tenancyPath = path;
          return path.startsWith(`/v0/appTEST/${TENANCIES}?`);
        },
      })
      .reply(200, {
        records: [
          tenancyRec('rec1', 'A', 1000, 5),
          tenancyRec('rec2', 'B', 1500, 10),
          tenancyRec('rec3', 'C', 2000, 28),
        ],
      });

    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: new RegExp(`/v0/appTEST/${CHARGES}\\?.*`) })
      .reply(200, { records: [] });

    const createBodies: any[] = [];
    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: `/v0/appTEST/${CHARGES}`, method: 'POST' })
      .reply((opts) => {
        createBodies.push(parseBody(opts.body));
        return {
          statusCode: 200,
          data: { id: `recCharge${createBodies.length}`, fields: { Label: `Charge ${createBodies.length}` } },
        };
      })
      .times(3);

    const discordPayloads = mockDiscord();

    await runScheduled();

    const tenancyUrl = new URL(`https://airtable.test${tenancyPath}`);
    expect(tenancyUrl.searchParams.get('filterByFormula')).toBe(
      'OR({End Date} = BLANK(), IS_AFTER({End Date}, TODAY()))',
    );
    expect(createBodies).toHaveLength(3);
    expect(createBodies.map(body => body.fields)).toEqual([
      expect.objectContaining({ Label: 'A 2026-05 Rent', Tenancy: ['rec1'], Amount: 1000, 'Due Date': '2026-05-05' }),
      expect.objectContaining({ Label: 'B 2026-05 Rent', Tenancy: ['rec2'], Amount: 1500, 'Due Date': '2026-05-10' }),
      expect.objectContaining({ Label: 'C 2026-05 Rent', Tenancy: ['rec3'], Amount: 2000, 'Due Date': '2026-05-28' }),
    ]);
    expect(discordPayloads[0].embeds[0].color).toBe(0x00c851);
    expect(discordPayloads[0].embeds[0].fields[0].name).toBe('✅ Created (3)');
  });

  describe('tenancy date window', () => {
    function mockReads(tenancy: ReturnType<typeof tenancyRec>) {
      fetchMock
        .get(AT_ORIGIN)
        .intercept({ path: new RegExp(`/v0/appTEST/${TENANCIES}\\?.*`) })
        .reply(200, { records: [tenancy] });
      fetchMock
        .get(AT_ORIGIN)
        .intercept({ path: new RegExp(`/v0/appTEST/${CHARGES}\\?.*`) })
        .reply(200, { records: [] });
    }

    it('skips a tenancy whose due date is before Start Date', async () => {
      mockReads(tenancyRec('rec1', 'Alice', 1000, 5, { start: '2026-06-10' }));
      const discordPayloads = mockDiscord();

      await runScheduled();

      const outside = embedField(discordPayloads[0], '⏭ Skipped: outside tenancy dates');
      expect(outside?.name).toBe('⏭ Skipped: outside tenancy dates (1)');
      expect(outside?.value).toBe('tenancy rec1');
      expect(outside?.value).not.toContain('Alice');
      const existed = embedField(discordPayloads[0], '⏭ Already existed');
      expect(existed?.name).toBe('⏭ Already existed (0)');
      expect(existed?.value).not.toContain('rec1');
    });

    it('skips a tenancy whose due date is after End Date', async () => {
      mockReads(tenancyRec('rec1', 'Alice', 1000, 20, { end: '2026-05-15' }));
      const discordPayloads = mockDiscord();

      await runScheduled();

      expect(embedField(discordPayloads[0], '⏭ Skipped: outside tenancy dates')).toEqual(
        expect.objectContaining({ name: '⏭ Skipped: outside tenancy dates (1)', value: 'tenancy rec1' }),
      );
      expect(embedField(discordPayloads[0], '⏭ Already existed')?.value).not.toContain('rec1');
    });

    it('logs the outside count with the other counts', async () => {
      mockReads(tenancyRec('rec1', 'Alice', 1000, 20, { end: '2026-05-15' }));
      mockDiscord();
      const logs: string[] = [];
      const originalLog = console.log;
      console.log = (...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      };

      try {
        await runScheduled();
      } finally {
        console.log = originalLog;
      }

      expect(logs).toContain('[2026-05] created=0 skipped=0 outside=1 errors=0 discord=true');
    });

    it('creates the charge when the due date equals End Date', async () => {
      mockReads(tenancyRec('rec1', 'Alice', 1000, 15, { end: '2026-05-15' }));
      const createBodies: any[] = [];
      fetchMock
        .get(AT_ORIGIN)
        .intercept({ path: `/v0/appTEST/${CHARGES}`, method: 'POST' })
        .reply((opts) => {
          createBodies.push(parseBody(opts.body));
          return { statusCode: 200, data: { id: 'recNew', fields: { Label: 'New' } } };
        });
      const discordPayloads = mockDiscord();

      await runScheduled();

      expect(createBodies).toHaveLength(1);
      expect(createBodies[0].fields['Due Date']).toBe('2026-05-15');
      expect(embedField(discordPayloads[0], '⏭ Skipped: outside tenancy dates')).toBeUndefined();
    });

    it('creates the charge when the due date equals Start Date', async () => {
      mockReads(tenancyRec('rec1', 'Alice', 1000, undefined, { start: '2026-05-10' }));
      const createBodies: any[] = [];
      fetchMock
        .get(AT_ORIGIN)
        .intercept({ path: `/v0/appTEST/${CHARGES}`, method: 'POST' })
        .reply((opts) => {
          createBodies.push(parseBody(opts.body));
          return { statusCode: 200, data: { id: 'recNew', fields: { Label: 'New' } } };
        });
      mockDiscord();

      await runScheduled();

      expect(createBodies).toHaveLength(1);
      expect(createBodies[0].fields['Due Date']).toBe('2026-05-10');
    });
  });

  it('idempotency: skips tenancies already covered for the period', async () => {
    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: new RegExp(`/v0/appTEST/${TENANCIES}\\?.*`) })
      .reply(200, {
        records: [
          tenancyRec('rec1', 'Alice', 1000, 5),
          tenancyRec('rec2', 'Bob', 1500, 10),
          tenancyRec('rec3', 'Carol', 2000, 15),
        ],
      });

    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: new RegExp(`/v0/appTEST/${CHARGES}\\?.*`) })
      .reply(200, {
        records: [
          chargeRec('recExisting1', 'Existing 1', ['rec1']),
          chargeRec('recExisting2', 'Existing 2', ['rec2']),
        ],
      });

    let postCount = 0;
    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: `/v0/appTEST/${CHARGES}`, method: 'POST' })
      .reply(() => {
        postCount++;
        return {
          statusCode: 200,
          data: { id: 'recNew', fields: { Label: 'New' } },
        };
      });

    const discordPayloads = mockDiscord();

    await runScheduled();

    expect(postCount).toBe(1);
    expect(discordPayloads[0].embeds[0].color).toBe(0x00c851);
    expect(discordPayloads[0].embeds[0].fields[1].name).toBe('⏭ Already existed (2)');
    expect(discordPayloads[0].embeds[0].fields[1].value).toContain('tenancy rec1');
    expect(discordPayloads[0].embeds[0].fields[1].value).toContain('tenancy rec2');
    expect(discordPayloads[0].embeds[0].fields[1].value).not.toContain('Alice');
    expect(discordPayloads[0].embeds[0].fields[1].value).not.toContain('Bob');
  });

  it('all-covered idempotency posts yellow and creates nothing', async () => {
    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: new RegExp(`/v0/appTEST/${TENANCIES}\\?.*`) })
      .reply(200, {
        records: [
          tenancyRec('rec1', 'A', 1000, 5),
          tenancyRec('rec2', 'B', 1500, 10),
        ],
      });

    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: new RegExp(`/v0/appTEST/${CHARGES}\\?.*`) })
      .reply(200, {
        records: [
          chargeRec('recExisting1', 'Existing 1', ['rec1']),
          chargeRec('recExisting2', 'Existing 2', ['rec2']),
        ],
      });

    const discordPayloads = mockDiscord();

    await runScheduled();

    expect(discordPayloads[0].embeds[0].color).toBe(0xffbb33);
    expect(discordPayloads[0].embeds[0].fields[0].name).toBe('✅ Created (0)');
    expect(discordPayloads[0].embeds[0].fields[1].name).toBe('⏭ Already existed (2)');
  });

  it('partial failure: records one create error, creates the rest, and posts red', async () => {
    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: new RegExp(`/v0/appTEST/${TENANCIES}\\?.*`) })
      .reply(200, {
        records: [
          tenancyRec('rec1', 'Alice', 1000, 5),
          tenancyRec('rec2', 'Bob', 1500, 10),
          tenancyRec('rec3', 'Carol', 2000, 15),
        ],
      });

    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: new RegExp(`/v0/appTEST/${CHARGES}\\?.*`) })
      .reply(200, { records: [] });

    let attempts = 0;
    const errorMessages: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errorMessages.push(args.map(String).join(' '));
    };
    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: `/v0/appTEST/${CHARGES}`, method: 'POST' })
      .reply(() => {
        attempts++;
        return { statusCode: 422, data: { error: 'bad fields for tenant Alice amount 1000' } };
      });
    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: `/v0/appTEST/${CHARGES}`, method: 'POST' })
      .reply(() => {
        attempts++;
        return {
          statusCode: 200,
          data: { id: 'recCharge2', fields: { Label: 'Charge 2' } },
        };
      });

    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: `/v0/appTEST/${CHARGES}`, method: 'POST' })
      .reply(() => {
        attempts++;
        return {
          statusCode: 200,
          data: { id: 'recCharge3', fields: { Label: 'Charge 3' } },
        };
      });

    const discordPayloads = mockDiscord();

    try {
      await runScheduled();
    } finally {
      console.error = originalError;
    }

    expect(attempts).toBe(3);
    expect(discordPayloads[0].embeds[0].color).toBe(0xff4444);
    expect(discordPayloads[0].embeds[0].fields[0].name).toBe('✅ Created (2)');
    expect(discordPayloads[0].embeds[0].fields[2].name).toBe('❌ Errors (1)');
    expect(discordPayloads[0].embeds[0].fields[2].value).toContain('tenancy rec1');
    expect(discordPayloads[0].embeds[0].fields[2].value).toContain('HTTP 422');
    expect(discordPayloads[0].embeds[0].fields[2].value).not.toContain('Alice');
    expect(discordPayloads[0].embeds[0].fields[2].value).not.toContain('bad fields');
    expect(discordPayloads[0].embeds[0].fields[2].value).not.toContain('1000');
    const logText = errorMessages.join('\n');
    expect(logText).toContain('tenancy=rec1');
    expect(logText).toContain('HTTP 422');
    expect(logText).not.toContain('Alice');
    expect(logText).not.toContain('bad fields');
    expect(logText).not.toContain('1000');
  });

  it('Discord webhook 502 does not throw after charges are created', async () => {
    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: new RegExp(`/v0/appTEST/${TENANCIES}\\?.*`) })
      .reply(200, { records: [tenancyRec('rec1', 'A', 1000, 5)] });
    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: new RegExp(`/v0/appTEST/${CHARGES}\\?.*`) })
      .reply(200, { records: [] });
    let postCount = 0;
    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: `/v0/appTEST/${CHARGES}`, method: 'POST' })
      .reply(() => {
        postCount++;
        return { statusCode: 200, data: { id: 'recCharge1', fields: { Label: 'Charge 1' } } };
      });
    mockDiscord(502);

    await expect(runScheduled()).resolves.not.toThrow();
    expect(postCount).toBe(1);
  });

  it('Airtable 503 on read retries and succeeds', async () => {
    let tenAttempts = 0;
    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: new RegExp(`/v0/appTEST/${TENANCIES}\\?.*`) })
      .reply(() => {
        tenAttempts++;
        if (tenAttempts === 1) return { statusCode: 503, data: 'busy' };
        return { statusCode: 200, data: { records: [] } };
      })
      .times(2);

    fetchMock
      .get(AT_ORIGIN)
      .intercept({ path: new RegExp(`/v0/appTEST/${CHARGES}\\?.*`) })
      .reply(200, { records: [] });
    mockDiscord();

    await runScheduled();

    expect(tenAttempts).toBe(2);
  });
});

describe('adopted rent schedule', () => {
  const changesTable = 'tbl12345678901234';
  const adopted = { ...env as Env, RENT_CHANGES_TABLE_ID: changesTable };
  const run = async () => {
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ scheduledTime: Date.UTC(2027, 0, 15) }), adopted, ctx);
    await waitOnExecutionContext(ctx);
  };
  const change = (id: string, order: number, amount: number, date = '2027-02-12', type = 'Ongoing') => ({
    id: `rec${id}${order}`, createdTime: `2027-01-10T00:00:0${order}.000Z`,
    fields: { Tenancy: [id], Type: type, 'Effective Date': date, 'Previous Amount': 900, 'New Amount': amount },
  });
  function read(table: string, records: unknown[]) {
    fetchMock.get(AT_ORIGIN).intercept({ path: new RegExp(`/v0/appTEST/${table}(?:\\?.*)?$`), method: 'GET' })
      .reply(200, { records });
  }
  const issued = (id: string, tenancy: string, due: string, amount: number) => ({
    id, fields: { Label: 'Existing', Period: '2027-02', Tenancy: [tenancy], Type: 'Rent', 'Due Date': due, Amount: amount },
  });

  it.each(['2026-08', undefined])('generates January exactly once with a paid historical bond (period %s)', async period => {
    const rent = { ...issued('recOldRent', 'recA', '2026-08-03', 900).fields,
      Period: '2026-08', Status: 'Paid', Balance: 0, Payments: ['recRentReceipt'] };
    const history = [
      { id: 'recOldBond', fields: { ...rent, Type: 'Bond', Period: period, Payments: ['recBondReceipt'] } },
      { id: 'recOldRent', fields: rent },
    ];
    const bills: unknown[] = structuredClone(history);
    fetchMock.get(AT_ORIGIN).intercept({ path: `/v0/appTEST/${CHARGES}`, method: 'POST' })
      .reply(opts => {
        const data = { id: 'recJanuary', fields: parseBody(opts.body).fields };
        bills.push(data);
        return { statusCode: 200, data };
      });
    for (const pass of [1, 2]) {
      read(TENANCIES, [tenancyRec('recA', 'Example', 900, 3, { start: '2026-08-03' })]);
      read(CHARGES, bills);
      read(changesTable, []);
      const sent = mockDiscord();
      const ctx = createExecutionContext();
      await worker.scheduled(createScheduledController({ scheduledTime: Date.UTC(2026, 11, 15) }), adopted, ctx);
      await waitOnExecutionContext(ctx);
      expect(embedField(sent[0], '❌')).toBeUndefined();
      expect(embedField(sent[0], '✅')?.name).toBe(`✅ Created (${pass === 1 ? 1 : 0})`);
      expect(bills).toHaveLength(3);
      expect(bills[2]).toMatchObject({ fields: {
        Type: 'Rent', Tenancy: ['recA'], Period: '2027-01', 'Due Date': '2027-01-03', Amount: 900,
      } });
    }
    expect(bills.slice(0, 2)).toEqual(history);
  });

  it('blocks a bond touching the generated month, ambiguous ownership and duplicate historical rent', async () => {
    const ids = ['recPeriod', 'recDue', 'recLinked', 'recOther', 'recDuplicate'];
    read(TENANCIES, ids.map(id => tenancyRec(id, 'Example', 900, 1)));
    const bond = { Type: 'Bond', Label: 'Bond', Period: '2026-08', 'Due Date': '2026-08-01' };
    read(CHARGES, [
      { id: 'recB1', fields: { ...bond, Tenancy: ['recPeriod'], Period: '2027-02' } },
      { id: 'recB2', fields: { ...bond, Tenancy: ['recDue'], 'Due Date': '2027-02-01' } },
      { id: 'recB3', fields: { ...bond, Tenancy: ['recLinked', 'recOther'] } },
      ...['recR1', 'recR2'].map(id => ({ id, fields: { ...bond, Type: 'Rent', Tenancy: ['recDuplicate'] } })),
    ]);
    read(changesTable, []);
    const sent = mockDiscord();
    await run();
    expect(embedField(sent[0], '✅')?.name).toBe('✅ Created (0)');
    expect(embedField(sent[0], '❌')?.name).toBe('❌ Errors (5)');
    expect(embedField(sent[0], '❌')?.value).not.toContain('create failed');
  });

  it('generates January despite a historical mismatch but blocks either date overlapping January', async () => {
    const ids = ['recOld', 'recPeriod', 'recDue'];
    const old = issued('recHistorical', ids[0]!, '2026-05-31', 900);
    old.fields.Period = '2026-06';
    const byPeriod = issued('recByPeriod', ids[1]!, '2026-12-31', 900);
    byPeriod.fields.Period = '2027-01';
    const byDue = issued('recByDue', ids[2]!, '2027-01-01', 900);
    byDue.fields.Period = '2026-12';
    read(TENANCIES, ids.map(id => tenancyRec(id, 'Example', 900, 1, { start: '2026-01-01' })));
    read(CHARGES, [old, byPeriod, byDue]);
    read(changesTable, [change(ids[0]!, 1, 950, '2027-01-01')]);
    const posted: unknown[] = [];
    fetchMock.get(AT_ORIGIN).intercept({ path: `/v0/appTEST/${CHARGES}`, method: 'POST' })
      .reply(opts => {
        const { fields } = parseBody(opts.body);
        posted.push(fields);
        return { statusCode: 200, data: { id: 'recNew', fields } };
      });
    const sent = mockDiscord();
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ scheduledTime: Date.UTC(2026, 11, 15) }), adopted, ctx);
    await waitOnExecutionContext(ctx);
    expect(posted).toMatchObject([{ Tenancy: ['recOld'], Period: '2027-01', 'Due Date': '2027-01-01', Amount: 950 }]);
    expect(embedField(sent[0], '❌')?.name).toContain('(2)');
  });

  it('prices February in January, respects an inclusive end, cancellation and replacement, and skips a sequential rerun', async () => {
    const agreements = [
      tenancyRec('recA', 'Private', 900, 12, { start: '2026-06-12', end: '2027-02-12' }),
      tenancyRec('recB', 'B', 900, 12, { start: '2027-02-12' }),
      tenancyRec('recC', 'C', 900, 1, { start: '2027-02-15' }),
      tenancyRec('recD', 'D', 900, 12, { end: '2027-02-11' }),
    ];
    const bills: unknown[] = [
      issued('recPartial', 'recC', '2027-02-15', 420),
      { id: 'recBond', fields: { Type: 'Bond', Tenancy: ['recA'], Label: 'Bond' } },
    ];
    const decisions = [
      change('recA', 2, 810.05), change('recA', 1, 950), change('recA', 3, 999, '2027-03-12'),
      change('recB', 1, 910), change('recB', 2, 925, '2027-02-12', 'Cancel'),
    ];
    const posted: any[] = [];
    fetchMock.get(AT_ORIGIN).intercept({ path: `/v0/appTEST/${CHARGES}`, method: 'POST' })
      .reply(opts => {
        const { fields } = parseBody(opts.body);
        posted.push(fields);
        const data = { id: `recBill${posted.length}`, fields };
        bills.push(data);
        return { statusCode: 200, data };
      }).times(2);
    for (const pass of [1, 2]) {
      read(TENANCIES, agreements);
      read(CHARGES, bills);
      read(changesTable, decisions);
      const sent = mockDiscord();
      await run();
      expect(embedField(sent[0], '✅')?.name).toBe(`✅ Created (${pass === 1 ? 2 : 0})`);
      expect(JSON.stringify(sent)).not.toContain('Private');
    }
    expect(posted).toMatchObject([
      { Tenancy: ['recA'], 'Due Date': '2027-02-12', Amount: 810.05 },
      { Tenancy: ['recB'], 'Due Date': '2027-02-12', Amount: 900 },
    ]);
  });

  it('preserves a reviewed one-off and flags ambiguous periods, invalid baselines, foreign links and tied decisions', async () => {
    read(TENANCIES, ['recA', 'recB', 'recC', 'recD', 'recE'].map(id => tenancyRec(id, 'Private', id === 'recC' ? 0 : 900, 12)));
    const adjusted = issued('recAdjusted', 'recA', '2027-02-12', 850);
    const unclear = issued('recUnclear', 'recB', '2027-02-12', 900);
    unclear.fields.Period = '';
    read(CHARGES, [adjusted, unclear]);
    const override = (id: string) => {
      const row = change(id, 1, 850, '2027-02-12', 'One-off');
      return { ...row, fields: { ...row.fields, Charge: ['recAdjusted'], Reason: 'Private discount' } };
    };
    read(changesTable, [override('recA'), override('recD'), change('recE', 1, 910), { ...change('recE', 1, 920), id: 'recTie' }]);
    const sent = mockDiscord();
    await run();
    expect(embedField(sent[0], '⏭ Already')?.name).toContain('(1)');
    expect(embedField(sent[0], '❌')?.name).toContain('(4)');
    expect(JSON.stringify(sent)).not.toContain('Private');
  });

  it('fails closed before writing if change metadata is missing', async () => {
    read(TENANCIES, [tenancyRec('recA', 'Private', 900, 12)]);
    read(CHARGES, []);
    read(changesTable, [{ ...change('recA', 1, 920), createdTime: undefined }]);
    const sent = mockDiscord();
    // Await the manual handler directly. A rejected waitUntil also fails the Workers test context.
    const request = new Request('https://worker.test/run', { headers: { Authorization: 'Bearer ' + adopted.RUN_TOKEN } });
    await expect(worker.fetch(request, adopted)).rejects.toThrow('Airtable read failed');
    expect(JSON.stringify(sent)).not.toContain('Private');
  });
});
