import { sql } from '../../../packages/database-d1/test/local';
import { afterEach, expect, it, vi } from 'vitest';
import { CHARGES, TENANCIES, TENANTS, ROOMS } from './helpers';
import { walkthrough, useWalkthroughClock } from './portfolio-lifecycle-fixture';
import { localRental } from './local-rental';
import { through } from './portfolio-scenarios';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('P04 confirms the maximum four rent bills and bond', async () => {
  useWalkthroughClock();
  vi.setSystemTime(new Date('2026-12-15T01:00:00Z'));
  const t = walkthrough(await localRental());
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
}, 30000);

it('B05 keeps a room occupied for a future move-out', async () => {
  useWalkthroughClock();
  const t = walkthrough(await localRental());
  await t.say('/moveout');
  await t.tap('EX-R1 Resident 1');
  await t.tap('End of this month');
  await t.tap('Confirm', ['PATCH ' + TENANCIES]);
  expect(t.text()).toContain('Move-out saved');
  expect(t.records(TENANCIES)[0]!.fields['End Date']).toBe('2026-12-31');
  expect(t.records(ROOMS)[0]!.fields.Status).toBe('Occupied');
});

it('C05 rolls back the whole move-in when the room update fails', async () => {
  useWalkthroughClock();
  const t = walkthrough(await localRental());
  await through(t, 3);
  await t.say('/movein');
  await t.tap('DEMO-R1');
  await t.say('Fictional Resident');
  await t.tap('Skip');
  await t.tap('Use $900.00');
  await t.tap('Today');
  await t.tap('Regular monthly');
  await t.tap('No bond');
  await sql(
    'CREATE TRIGGER reject_room BEFORE UPDATE ON rooms BEGIN INSERT INTO write_guard VALUES(0); END',
  ).run();
  await t.tap('Confirm');
  expect(t.text()).toContain('Move-in not saved');
  expect(t.row(ROOMS).fields.Status).toBe('Vacant');
  for (const table of [TENANTS, TENANCIES, CHARGES]) expect(t.added(table)).toHaveLength(0);
  expect(await sql('SELECT count(*) AS total FROM charges').first('total')).toBe(15);
  await t.replay();
  expect(t.added(CHARGES)).toHaveLength(0);
});
