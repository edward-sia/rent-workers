import { sql } from '../../../packages/database-d1/test/local';
import { afterEach, expect, it, vi } from 'vitest';
import { testEnv, USER_ID, CHARGES, PAYMENTS, TENANCIES, TENANTS, ROOMS } from './helpers';
import { walkthrough, useWalkthroughClock } from './portfolio-lifecycle-fixture';
import { localRental } from './local-rental';
import { steps, through, januaryCases, generateJanuary } from './portfolio-scenarios';
import { compareJourneys, recordJourney } from './parity';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([11, 6, 7, 9])(
  'compares both stores after every action through step %i',
  async (end) => {
    useWalkthroughClock();
    const runs = [];
    for (const backend of ['airtable', 'd1'] as const) {
      await testEnv.SESSION_KV.delete('session:' + USER_ID);
      const record = recordJourney(backend);
      const t = walkthrough(backend === 'd1' ? await localRental() : undefined, record.capture);
      await through(t, end);
      const branch = januaryCases.find((item) => item.step === end);
      if (branch) await generateJanuary(t, branch.amount);
      runs.push(record);
    }
    expect(steps).toHaveLength(11);
    expect(januaryCases.map((x) => x.step)).toEqual([6, 7, 9]);
    expect(runs[0]!.actions.length).toBeGreaterThan(end);
    compareJourneys(runs);
  },
  30000,
);

it('rejects missing stores, skipped actions, extra writes and a planted receipt swap', async () => {
  useWalkthroughClock();
  const a = recordJourney('airtable'),
    b = recordJourney('d1');
  const left = walkthrough(undefined, a.capture);
  await left.say('/reminder');
  expect(() => compareJourneys([a])).toThrow();
  expect(() => compareJourneys([a, b])).toThrow();
  const right = walkthrough(await localRental(), b.capture);
  await right.say('/reminder');
  compareJourneys([a, b]);
  const event = b.actions[0]!;
  const history = event.records[PAYMENTS]![0]!;
  expect(history.createdTime).toBeTruthy();
  const originalTime = history.createdTime;
  history.createdTime = '2000-01-01T00:00:00.000Z';
  expect(() => compareJourneys([a, b])).toThrow();
  history.createdTime = originalTime;
  event.writes.push('POST ' + PAYMENTS);
  expect(() => compareJourneys([a, b])).toThrow();
  event.writes.pop();
  const [one, two] = event.records[PAYMENTS]!;
  const total = event.records[CHARGES]!.reduce((sum, c) => sum + Number(c.fields.Balance), 0);
  [one!.fields.Charge, two!.fields.Charge] = [two!.fields.Charge, one!.fields.Charge];
  expect(event.records[CHARGES]!.reduce((sum, c) => sum + Number(c.fields.Balance), 0)).toBe(total);
  expect(() => compareJourneys([a, b])).toThrow();
});

it('P04 confirms the maximum four rent bills and bond on both stores', async () => {
  useWalkthroughClock();
  vi.setSystemTime(new Date('2026-12-15T01:00:00Z'));
  const runs = [];
  for (const backend of ['airtable', 'd1'] as const) {
    await testEnv.SESSION_KV.delete('session:' + USER_ID);
    const record = recordJourney(backend);
    const t = walkthrough(backend === 'd1' ? await localRental() : undefined, record.capture);
    await through(t, 3);
    await t.say('/movein');
    await t.tap('DEMO-R1');
    await t.say('Fictional Resident');
    await t.tap('Skip');
    await t.tap('Use $900.00');
    await t.tap('Enter date');
    await t.say('2026-10-20');
    await t.tap('Regular monthly');
    await t.tap('Use $900.00');
    const rent = 'POST ' + CHARGES;
    await t.tap('Confirm', [
      'POST ' + TENANTS,
      'POST ' + TENANCIES,
      rent,
      rent,
      rent,
      rent,
      'PATCH ' + ROOMS,
      rent,
    ]);
    expect(t.text()).toContain('Move-in saved');
    expect(t.added(CHARGES).map((r) => [r.fields.Type, r.fields.Period, r.fields.Amount])).toEqual([
      ['Rent', '2026-10', 900],
      ['Rent', '2026-11', 900],
      ['Rent', '2026-12', 900],
      ['Rent', '2027-01', 900],
      ['Bond', undefined, 900],
    ]);
    runs.push(record);
  }
  compareJourneys(runs);
}, 30000);

it('B05 keeps a room occupied for a future move-out on both stores', async () => {
  useWalkthroughClock();
  const runs = [];
  for (const backend of ['airtable', 'd1'] as const) {
    await testEnv.SESSION_KV.delete('session:' + USER_ID);
    const record = recordJourney(backend);
    const t = walkthrough(backend === 'd1' ? await localRental() : undefined, record.capture);
    await t.say('/moveout');
    await t.tap('EX-R1 Resident 1');
    await t.tap('End of this month');
    await t.tap('Confirm', ['PATCH ' + TENANCIES]);
    expect(t.text()).toContain('Move-out saved');
    expect(t.records(TENANCIES)[0]!.fields['End Date']).toBe('2026-12-31');
    expect(t.records(ROOMS)[0]!.fields.Status).toBe('Occupied');
    runs.push(record);
  }
  compareJourneys(runs);
});

it('C05 distinguishes confirmed partial writes from an atomic rollback on the same room failure', async () => {
  useWalkthroughClock();
  for (const backend of ['airtable', 'd1'] as const) {
    await testEnv.SESSION_KV.delete('session:' + USER_ID);
    const t = walkthrough(backend === 'd1' ? await localRental() : undefined);
    await through(t, 3);
    await t.say('/movein');
    await t.tap('DEMO-R1');
    await t.say('Fictional Resident');
    await t.tap('Skip');
    await t.tap('Use $900.00');
    await t.tap('Today');
    await t.tap('Regular monthly');
    await t.tap('No bond');
    if (backend === 'd1')
      await sql(
        'CREATE TRIGGER reject_room BEFORE UPDATE ON rooms BEGIN INSERT INTO write_guard VALUES(0); END',
      ).run();
    else t.rejectRoomUpdate();
    const written = backend === 'airtable' ? 1 : 0;
    await t.tap('Confirm', written ? ['POST ' + TENANTS, 'POST ' + TENANCIES, 'POST ' + CHARGES] : []);
    expect(t.text()).toContain(written ? 'Move-in not finished' : 'Move-in not saved');
    expect(t.row(ROOMS).fields.Status).toBe('Vacant');
    for (const table of [TENANTS, TENANCIES, CHARGES]) expect(t.added(table)).toHaveLength(written);
    if (written) {
      expect(t.row(CHARGES).fields.Tenancy).toEqual([t.createdId(TENANCIES)]);
      expect(t.row(TENANCIES).fields.Tenant).toEqual([t.createdId(TENANTS)]);
    }
    if (!written) {
      const count = await sql('SELECT count(*) AS total FROM charges').first('total');
      expect(count).toBe(15);
    }
    await t.replay();
    expect(t.added(CHARGES)).toHaveLength(written);
  }
});
