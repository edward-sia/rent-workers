import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { TABLES } from '../../packages/airtable-client/src/tables';

const script = fileURLToPath(new URL('../check-airtable-schema.ts', import.meta.url));

function runCheck(fetchBody: string, token = 'test-token', actions = true, mappings: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'schema-check-'));
  try {
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const mock = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = async () => { ' + fetchBody + ' };');
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', '--import', mock, script, ...(actions ? ['--github-actions'] : []),
    ], {
      encoding: 'utf8',
      env: { ...process.env, AIRTABLE_TOKEN: token, AIRTABLE_BASE_ID: 'test-base', GITHUB_OUTPUT: output,
        PROPERTIES_TABLE_ID: undefined, RENT_CHANGES_TABLE_ID: undefined, ...mappings },
    });
    if (result.error) throw result.error;
    return { status: result.status, logs: result.stdout + result.stderr, output: readFileSync(output, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('schema-check reporting', () => {
  it.each([
    ['return new Response("PRIVATE_BODY", {status: 403, statusText: "PRIVATE_REASON"})', 2, 'HTTP 403: Airtable metadata request failed.'],
    ['return new Response("PRIVATE_JSON")', 2, 'HTTP 200: Invalid Airtable metadata.'],
    ['return Response.json({tables: "PRIVATE_SCHEMA"})', 2, 'HTTP 200: Invalid Airtable metadata.'],
    ['throw new Error("PRIVATE_NETWORK_ERROR")', 2, 'Could not reach Airtable.'],
    ['return Response.json({tables: []})', 1, 'HTTP 200: Airtable schema drift detected.'],
  ] as const)('publishes only the approved summary for %s', (mock, status, message) => {
    const result = runCheck(mock);
    expect(result.status).toBe(status);
    expect(result.output).toBe(`summary=${message}\n`);
    expect(result.logs).toBe('');
  });

  it('reports a configuration failure without an HTTP status', () => {
    const result = runCheck('throw new Error("fetch should not run")', '');
    expect(result).toEqual({ status: 2, logs: '', output: 'summary=Schema check configuration is missing.\n' });
  });

  it('preserves detailed drift diagnostics for local runs', () => {
    const result = runCheck('return Response.json({tables: []})', 'test-token', false);
    expect(result.status).toBe(1);
    expect(result.logs).toContain('Table missing:');
    expect(result.output).toBe('');
  });
});

const mappings = { PROPERTIES_TABLE_ID: 'tbl12345678901234', RENT_CHANGES_TABLE_ID: 'tbl12345678901235' };

function fixture() {
  const field = (name: string, type = 'singleLineText', options: Record<string, unknown> = {}) =>
    ({ id: 'fld' + name, name, type, options });
  const select = (name: string, ...choices: string[]) => field(name, 'singleSelect', { choices: choices.map(name => ({ name })) });
  const currency = (name: string) => field(name, 'currency', { precision: 2 });
  const table = (id: string, name: string, ...fields: ReturnType<typeof field>[]) =>
    ({ id, name, primaryFieldId: fields[0]!.id, fields });
  const properties = table(mappings.PROPERTIES_TABLE_ID, 'Properties', field('Name'),
    select('Rental Mode', 'Entire property', 'By room', 'By unit'));
  const rooms = table(TABLES.ROOMS, 'Rooms', field('Code'), currency('Default Rent'),
    select('Status', 'Occupied', 'Vacant', 'Maintenance', 'Archived'));
  const tenants = table(TABLES.TENANTS, 'Tenants', field('Name'), field('Notes', 'multilineText'));
  const tenancies = table(TABLES.TENANCIES, 'Tenancies', field('Label'), currency('Monthly Rent'),
    field('Start Date', 'date'), field('End Date', 'date'), field('Due Day', 'number'),
    field('Balance', 'rollup'), select('Frequency', 'Monthly'));
  const charges = table(TABLES.CHARGES, 'Charges', field('Label'), field('Period'), field('Due Date', 'date'),
    currency('Amount'), field('Balance', 'formula'), field('Status', 'formula'), select('Type', 'Rent', 'Bond'));
  const payments = table(TABLES.PAYMENTS, 'Payments', field('Label'), currency('Amount'),
    field('Paid Date', 'date'), select('Method'), field('Notes', 'multilineText'));
  const changes = table(mappings.RENT_CHANGES_TABLE_ID, 'Rent Changes', field('Effective Date', 'date'),
    select('Type', 'Ongoing', 'One-off', 'Cancel', 'Restore'), currency('Previous Amount'),
    currency('New Amount'), field('Reason', 'multilineText'));

  function link(from: typeof rooms, name: string, to: typeof rooms, inverse = from.name) {
    from.fields.push(field(name, 'multipleRecordLinks', {
      linkedTableId: to.id, inverseLinkFieldId: 'fld' + inverse, prefersSingleRecordLink: true,
    }));
    to.fields.push(field(inverse, 'multipleRecordLinks', { linkedTableId: from.id, inverseLinkFieldId: 'fld' + name }));
  }
  link(rooms, 'Property', properties);
  link(tenancies, 'Room', rooms);
  link(tenancies, 'Tenant', tenants);
  link(charges, 'Tenancy', tenancies);
  link(payments, 'Charge', charges);
  link(changes, 'Tenancy', tenancies, 'Decisions');
  link(changes, 'Charge', charges, 'Adjustments');
  return { properties, rooms, tenants, tenancies, charges, payments, changes };
}

function metadata(tables: unknown[]) {
  return 'return Response.json(' + JSON.stringify({ tables }) + ')';
}

describe('opt-in portfolio schema checks', () => {
  it('still accepts the five legacy tables without mappings', () => {
    const { rooms, tenants, tenancies, charges, payments } = fixture();
    rooms.fields = rooms.fields.filter(field => field.name !== 'Property');
    expect(runCheck(metadata([rooms, tenants, tenancies, charges, payments])).status).toBe(0);
  });

  it('accepts the upgraded base with reciprocal fields matched by ID', () => {
    const result = runCheck(metadata(Object.values(fixture())), 'test', false, mappings);
    expect(result.logs).toContain('schema OK');
    expect(result.status).toBe(0);
  });

  it('fails configuration before fetching when only one table is mapped', () => {
    const result = runCheck('throw new Error()', 'test', true, { PROPERTIES_TABLE_ID: mappings.PROPERTIES_TABLE_ID });
    expect(result.status).toBe(2);
    expect(result.output).toContain('configuration');
  });

  it('explains incorrect primary, fields, precision, options and links locally', () => {
    const tables = fixture();
    const get = (table: typeof tables.rooms, name: string) => table.fields.find(field => field.name === name)!;
    tables.changes.primaryFieldId = 'fldType';
    tables.changes.fields.push({ ...get(tables.properties, 'Name') });
    get(tables.changes, 'New Amount').options.precision = 0;
    get(tables.changes, 'Charge').options.prefersSingleRecordLink = false;
    get(tables.rooms, 'Property').options.linkedTableId = TABLES.TENANTS;
    get(tables.charges, 'Adjustments').options.inverseLinkFieldId = 'wrong';
    get(tables.rooms, 'Status').options.choices = [];
    get(tables.properties, 'Rental Mode').options.choices = [];
    get(tables.changes, 'Type').options.choices = [];
    const body = metadata(Object.values(tables));
    const result = runCheck(body, 'test', false, mappings);
    expect(result.status).toBe(1);
    for (const detail of ['primary', 'seven', 'New Amount', 'Charge', 'Property', 'reciprocal', 'Archived', 'By room', 'Restore']) {
      expect(result.logs).toContain(detail);
    }
    expect(runCheck(body, 'test', true, mappings)).toEqual({
      status: 1, logs: '', output: 'summary=HTTP 200: Airtable schema drift detected.\n',
    });
  });
});
