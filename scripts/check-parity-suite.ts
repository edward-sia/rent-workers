import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deepStrictEqual, ok } from 'node:assert/strict';

type Suite = { name: string; assertionResults: { fullName: string; status: string }[] };

export function checkCoverage({ testResults }: { testResults: Suite[] }) {
  function required(file: string, minimum: number) {
    const matches = testResults.filter((s) => basename(s.name) === file + '.test.ts');
    ok(matches.length === 1, file);
    const cases = matches[0]!.assertionResults;
    ok(cases.length >= minimum && cases.every((c) => c.status === 'passed'), file);
    return cases.map((c) => c.fullName);
  }
  function both(file: string, count: number, a: string, b: string) {
    const titles = required(file, count * 2);
    const left = titles.filter((t) => !t.startsWith(b));
    const right = titles.filter((t) => t.startsWith(b));
    ok(left.every((t) => t.startsWith(a)) && left.length >= count, file);
    deepStrictEqual(
      left.map((t) => t.slice(a.length)).sort(),
      right.map((t) => t.slice(b.length)).sort(),
      file,
    );
  }
  both('portfolio-lifecycle', 14, 'Telegram portfolio walkthrough ', 'Local D1 portfolio walkthrough ');
  both('financial-parity', 18, '', 'Local D1 ');
  required('database-parity', 8);
  required('history-scale', 5);
  required('compare-staging-runs', 19);
  required('local-performance', 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkCoverage(JSON.parse(readFileSync(process.argv[2]!, 'utf8')));
  console.log('Paired rental tests and performance checks verified.');
}
