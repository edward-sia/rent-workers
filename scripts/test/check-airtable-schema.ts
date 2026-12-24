import { appendFileSync } from 'node:fs';
import { portfolioTables, TABLES } from '../../packages/airtable-client/src/tables';
import { RENTAL_MODES, RENT_CHANGE_TYPES } from '../../packages/airtable-client/src/schemas';

type PortfolioTables = NonNullable<ReturnType<typeof portfolioTables>>;
type Requirements = Record<string, Record<string, readonly string[]>>;

interface AirtableField {
  id: string;
  name: string;
  type: string;
  options?: {
    choices?: { name: string }[];
    linkedTableId?: string;
    inverseLinkFieldId?: string;
    prefersSingleRecordLink?: boolean;
    precision?: number;
  };
}

interface AirtableTable {
  id: string;
  name: string;
  primaryFieldId?: string;
  fields: AirtableField[];
}

interface AirtableMetadataResponse {
  tables: AirtableTable[];
}

const REQUIRED_FIELDS = {
  [TABLES.TENANCIES]: {
    Label: ['singleLineText', 'formula'],
    'Monthly Rent': ['number', 'currency'],
    'Start Date': ['date'],
    'End Date': ['date'],
    'Due Day': ['number'],
    Balance: ['number', 'currency', 'rollup', 'formula'],
    Room: ['multipleRecordLinks'],
    Tenant: ['multipleRecordLinks'],
    Frequency: ['singleSelect'],
  },
  [TABLES.CHARGES]: {
    Label: ['singleLineText'],
    Period: ['singleLineText'],
    'Due Date': ['date'],
    Amount: ['number', 'currency'],
    Balance: ['number', 'currency', 'formula', 'rollup'],
    Status: ['singleSelect', 'formula'],
    Type: ['singleSelect', 'singleLineText'],
    Tenancy: ['multipleRecordLinks'],
  },
  [TABLES.PAYMENTS]: {
    Label: ['singleLineText'],
    Charge: ['multipleRecordLinks'],
    Amount: ['number', 'currency'],
    'Paid Date': ['date'],
    Method: ['singleSelect'],
    Notes: ['multilineText', 'singleLineText'],
  },
  [TABLES.ROOMS]: {
    Code: ['singleLineText'],
    'Default Rent': ['currency', 'number'],
    Status: ['singleSelect'],
  },
  [TABLES.TENANTS]: {
    Name: ['singleLineText'],
    Notes: ['multilineText', 'richText'],
  },
} as const satisfies Requirements;

// Options the workers write. A single select rejects a value it has no option for.
const REQUIRED_CHOICES: Requirements = {
  [TABLES.ROOMS]: { Status: ['Occupied', 'Vacant'] },
  [TABLES.TENANCIES]: { Frequency: ['Monthly'] },
  [TABLES.CHARGES]: { Type: ['Rent', 'Bond'] },
};

function isAirtableField(value: unknown): value is AirtableField {
  return Boolean(
    value &&
      typeof value === 'object' &&
      'id' in value &&
      'name' in value &&
      'type' in value &&
      typeof value.id === 'string' &&
      typeof value.name === 'string' &&
      typeof value.type === 'string',
  );
}

function isAirtableTable(value: unknown): value is AirtableTable {
  return Boolean(
    value &&
      typeof value === 'object' &&
      'id' in value &&
      'name' in value &&
      'fields' in value &&
      typeof value.id === 'string' &&
      typeof value.name === 'string' &&
      Array.isArray(value.fields) &&
      value.fields.every(isAirtableField),
  );
}

function isAirtableMetadataResponse(value: unknown): value is AirtableMetadataResponse {
  if (!value || typeof value !== 'object' || !('tables' in value)) {
    return false;
  }

  const { tables } = value;
  return Array.isArray(tables) && tables.every(isAirtableTable);
}

function checkPortfolioLinks(
  tables: Map<string, AirtableTable>, ids: PortfolioTables, problems: string[],
): void {
  const changes = tables.get(ids.RENT_CHANGES);
  if (changes) {
    const date = changes.fields.find(field => field.name === 'Effective Date');
    if (!date || changes.primaryFieldId !== date.id) problems.push('[Rent Changes] Effective Date must be primary');
    if (changes.fields.length !== 7) problems.push('[Rent Changes] expected exactly seven fields');
    for (const field of changes.fields) {
      if (['Previous Amount', 'New Amount'].includes(field.name) && field.options?.precision !== 2) {
        problems.push(`[Rent Changes] ${field.name} must use two decimal places`);
      }
    }
  }

  function link(fromId: string, name: string, toId: string, inverseName?: string) {
    const from = tables.get(fromId);
    const field = from?.fields.find(candidate => candidate.name === name);
    if (!from || !field) return; // Missing tables and fields are reported by the common checks.
    const label = `[${from.name}] ${name}`;
    if (field.options?.linkedTableId !== toId) problems.push(`${label} links to the wrong table`);
    if (fromId === ids.RENT_CHANGES && !field.options?.prefersSingleRecordLink) {
      problems.push(`${label} must select one record`);
    }
    const inverse = tables.get(toId)?.fields.find(candidate => candidate.id === field.options?.inverseLinkFieldId);
    if (inverse?.type !== 'multipleRecordLinks' || inverse.options?.linkedTableId !== fromId ||
        inverse.options.inverseLinkFieldId !== field.id || (inverseName && inverse.name !== inverseName)) {
      problems.push(`${label} missing or incorrect reciprocal link${inverseName ? ' ' + inverseName : ''}`);
    }
  }
  link(TABLES.ROOMS, 'Property', ids.PROPERTIES);
  link(TABLES.TENANCIES, 'Room', TABLES.ROOMS);
  link(TABLES.TENANCIES, 'Tenant', TABLES.TENANTS);
  link(TABLES.CHARGES, 'Tenancy', TABLES.TENANCIES);
  link(TABLES.PAYMENTS, 'Charge', TABLES.CHARGES, 'Payments');
  link(ids.RENT_CHANGES, 'Tenancy', TABLES.TENANCIES);
  link(ids.RENT_CHANGES, 'Charge', TABLES.CHARGES);
}

function findSchemaDrift(tables: AirtableTable[], ids?: PortfolioTables): string[] {
  const tablesById = new Map(tables.map((table) => [table.id, table]));
  const problems: string[] = [];

  const fields: Requirements = { ...REQUIRED_FIELDS };
  const choices: Requirements = { ...REQUIRED_CHOICES };
  if (ids) {
    fields[TABLES.ROOMS] = { ...REQUIRED_FIELDS[TABLES.ROOMS], Property: ['multipleRecordLinks'] };
    fields[ids.PROPERTIES] = { Name: ['singleLineText'], 'Rental Mode': ['singleSelect'] };
    fields[ids.RENT_CHANGES] = {
      'Effective Date': ['date'], Tenancy: ['multipleRecordLinks'], Type: ['singleSelect'],
      'Previous Amount': ['currency'], 'New Amount': ['currency'], Charge: ['multipleRecordLinks'],
      Reason: ['singleLineText', 'multilineText'],
    };
    choices[TABLES.ROOMS] = { Status: ['Occupied', 'Vacant', 'Maintenance', 'Archived'] };
    choices[ids.PROPERTIES] = { 'Rental Mode': RENTAL_MODES };
    choices[ids.RENT_CHANGES] = { Type: RENT_CHANGE_TYPES };
    checkPortfolioLinks(tablesById, ids, problems);
  }

  for (const [tableId, requiredFields] of Object.entries(fields)) {
    const table = tablesById.get(tableId);
    if (!table) {
      problems.push(`Table missing: ${tableId}`);
      continue;
    }

    const fieldsByName = new Map(table.fields.map((field) => [field.name, field]));
    for (const [fieldName, allowedTypes] of Object.entries(requiredFields)) {
      const field = fieldsByName.get(fieldName);
      if (!field) {
        problems.push(`[${table.name}] field missing: ${fieldName}`);
        continue;
      }

      if (!allowedTypes.includes(field.type)) {
        problems.push(
          `[${table.name}] field "${fieldName}" is type "${field.type}", expected one of: ${allowedTypes.join(', ')}`,
        );
      }

      // A text field takes any value, so only a single select needs its options checked.
      const requiredChoices = choices[tableId]?.[fieldName];
      if (requiredChoices && field.type === 'singleSelect') {
        const present = new Set((field.options?.choices ?? []).map((choice) => choice.name));
        for (const choice of requiredChoices) {
          if (!present.has(choice)) {
            problems.push(`[${table.name}] field "${fieldName}" missing option: ${choice}`);
          }
        }
      }
    }
  }

  return problems;
}

interface CheckResult {
  exitCode: 0 | 1 | 2;
  summary: string;
  problems?: string[];
}

async function checkSchema(): Promise<CheckResult> {
  const token = process.env.AIRTABLE_TOKEN;
  const baseId = process.env.AIRTABLE_BASE_ID;
  if (!token || !baseId) {
    return { exitCode: 2, summary: 'Schema check configuration is missing.' };
  }

  let ids: PortfolioTables | undefined;
  try {
    ids = portfolioTables({
      PROPERTIES_TABLE_ID: process.env.PROPERTIES_TABLE_ID || undefined,
      RENT_CHANGES_TABLE_ID: process.env.RENT_CHANGES_TABLE_ID || undefined,
    });
  } catch {
    return { exitCode: 2, summary: 'Invalid portfolio table configuration.' };
  }

  let response: Response;
  try {
    response = await fetch(
      `https://metadata.invalid/v0/meta/bases/${baseId}/tables`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
  } catch {
    return { exitCode: 2, summary: 'Could not reach Airtable.' };
  }

  const status = `HTTP ${response.status}`;
  if (!response.ok) {
    return { exitCode: 2, summary: `${status}: Airtable metadata request failed.` };
  }

  try {
    const metadata: unknown = await response.json();
    if (isAirtableMetadataResponse(metadata)) {
      const problems = findSchemaDrift(metadata.tables, ids);
      if (problems.length > 0) {
        return { exitCode: 1, summary: `${status}: Airtable schema drift detected.`, problems };
      }
      return { exitCode: 0, summary: `${status}: Airtable schema OK.` };
    }
  } catch {
    // Parsing and validation errors can contain upstream data.
  }
  return { exitCode: 2, summary: `${status}: Invalid Airtable metadata.` };
}

async function main(): Promise<void> {
  const result = await checkSchema();
  if (process.argv.includes('--github-actions')) {
    const output = process.env.GITHUB_OUTPUT;
    if (!output) throw new Error('GitHub Actions output is unavailable.');
    appendFileSync(output, `summary=${result.summary}\n`);
  } else {
    console.log(result.summary);
    for (const problem of result.problems ?? []) console.log(`  - ${problem}`);
  }
  process.exitCode = result.exitCode;
}

void main();
