type Fields = Record<string, unknown>;
const today = '2026-12-09';
// Only model the Airtable formulas used in these journeys. Unknown filters fail the test.
export function matches(f: Fields, formula: string, id: string) {
  const active = !f['End Date'] || String(f['End Date']) > today;
  if (!formula) return true;
  if (formula.startsWith('RECORD_ID() = ')) return formula === 'RECORD_ID() = "' + id + '"';
  if (formula.startsWith('{Name} = ')) return formula === '{Name} = ' + JSON.stringify(f.Name);
  if (formula === 'NOT({Status} = "Paid")') return f.Status !== 'Paid';
  if (formula === 'OR({End Date} = BLANK(), IS_AFTER({End Date}, TODAY()), {Balance} > 0)')
    return active || Number(f.Balance) > 0;
  if (formula === 'OR({End Date} = BLANK(), IS_AFTER({End Date}, TODAY()))') return active;
  const departure = formula.match(
    /^OR\(NOT\(\{Status\} = "Paid"\), IS_AFTER\(\{Due Date\}, "(\d{4}-\d\d-\d\d)"\)\)$/,
  );
  if (departure) return f.Status !== 'Paid' || String(f['Due Date']) > departure[1]!;
  throw new Error('Unsupported walkthrough filter ' + formula);
}
