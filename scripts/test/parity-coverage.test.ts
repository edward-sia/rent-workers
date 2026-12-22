import { expect, it } from 'vitest';
import { checkCoverage } from '../check-parity-suite';

const results = (name: string, titles: string[]) => ({
  name,
  assertionResults: titles.map((fullName) => ({ fullName, status: 'passed' })),
});
const paired = (titles: string[], a = '', b = 'Local D1 ') => [
  ...titles.map((t) => a + t),
  ...titles.map((t) => b + t),
];
const names = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1));
const complete = () => ({
  testResults: [
    results(
      'portfolio-lifecycle.test.ts',
      paired(names(14), 'Telegram portfolio walkthrough ', 'Local D1 portfolio walkthrough '),
    ),
    results('financial-parity.test.ts', paired(names(18))),
    results('database-parity.test.ts', names(8)),
    results('history-scale.test.ts', names(5)),
    results('compare-staging-runs.test.ts', names(19)),
    results('local-performance.test.ts', names(1)),
  ],
});

it('rejects an omitted backend, missing suite, skipped case or different paired name', () => {
  expect(() => checkCoverage(complete())).not.toThrow();
  const data = complete();
  data.testResults.pop();
  expect(() => checkCoverage(data)).toThrow();
  const financial = complete();
  financial.testResults[1]!.assertionResults.splice(18);
  expect(() => checkCoverage(financial)).toThrow();
  const altered = complete();
  altered.testResults[0]!.assertionResults[0]!.fullName += ' drift';
  expect(() => checkCoverage(altered)).toThrow();
  const skipped = complete();
  skipped.testResults[2]!.assertionResults[3]!.status = 'pending';
  expect(() => checkCoverage(skipped)).toThrow();
});
