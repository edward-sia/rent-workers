import { expect } from 'vitest';
import { order, type startingRecords } from '../../../packages/database/test/records';

type Records = ReturnType<typeof startingRecords>;
type Action = { input: string; records: Records; writes: string[]; deliveries: unknown[] };
export type Capture = (event: Action, original: Records) => void;

export function recordJourney(backend: 'airtable' | 'd1') {
  const actions: Action[] = [];
  const generated = new Map<string, string>();
  const prompts = new Map<string, number>();
  function callback(data: string) {
    return ids(data).replace(/(^pf:|confirm:(?:yes:)?|cancel:)([a-f0-9]{12})(?=:|$)/g, (_, prefix, id) => {
      if (!prompts.has(id)) prompts.set(id, prompts.size + 1);
      return prefix + 'prompt' + prompts.get(id);
    });
  }
  function ids(text: string) {
    return text.replace(/rec[A-Za-z0-9_-]+/g, (id) => generated.get(id) ?? id);
  }
  function message(text: string) {
    return ids(text)
      .replace(/Airtable baseline/g, 'Monthly baseline')
      .replace(
        /🔗 \[View in Airtable\]\(https:\/\/airtable\.com\/appTEST\/tbl8Zl9C9fzBDPllu\/(rec\w+)\)/g,
        'Receipt $1',
      )
      .replace(
        /\[(Open|Tenancy in Airtable|Room in Airtable)\]\(https:\/\/airtable\.com\/appTEST\/\w+\/(rec\w+)\)/g,
        (_, label, id) => (label === 'Open' ? 'Reference ' + id : label.split(' ')[0] + ' ' + id),
      );
  }
  const capture: Capture = ({ input, records, writes, deliveries }, original) => {
    for (const table of order) {
      const created = records[table]!.slice(original[table]!.length);
      for (const [i, row] of created.entries()) {
        const key = 'recGenerated' + order.indexOf(table) + 'x' + i;
        if (generated.has(row.id)) expect(generated.get(row.id)).toBe(key);
        generated.set(row.id, key);
      }
    }
    const snapshot: Records = {};
    for (const table of order) {
      snapshot[table] = records[table]!.map(({ id, fields, createdTime }) => ({
        createdTime: generated.has(id) ? undefined : createdTime,
        id: generated.get(id) ?? id,
        fields: Object.fromEntries(
          Object.entries(fields)
            .filter(([, v]) => v !== undefined)
            .map(([key, v]) => [key, Array.isArray(v) ? v.map((value) => generated.get(value) ?? value) : v]),
        ),
      }));
    }
    const rendered = JSON.parse(
      JSON.stringify(deliveries, (key, value) => {
        if (key === 'callback_data') return callback(value);
        if (typeof value === 'string' && (key === 'text' || key === 'value')) return message(value);
        return value;
      }),
    );
    actions.push({ input: callback(input), records: snapshot, writes, deliveries: rendered });
  };
  return { backend, actions, capture };
}

export function compareJourneys(runs: ReturnType<typeof recordJourney>[]) {
  expect(runs.map((r) => r.backend)).toEqual(['airtable', 'd1']);
  const [a, b] = runs;
  expect(a!.actions.length).toBeGreaterThan(0);
  expect(b!.actions).toHaveLength(a!.actions.length);
  a!.actions.forEach((expected, i) => {
    const actual = b!.actions[i]!;
    for (const key of ['input', 'writes', 'deliveries', 'records'] as const)
      expect(actual[key], `Action ${i + 1} ${key}`).toEqual(expected[key]);
  });
}
