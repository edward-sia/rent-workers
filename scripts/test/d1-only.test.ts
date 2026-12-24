import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { closedConfigs } from '../production-release';
import { target } from './production-fixture';

const read = (path: string) => readFileSync(path, 'utf8');
it('has no provider deployment, scheduled polling or fallback configuration', () => {
  expect(read('scripts/export-rental-data.ts')).not.toMatch(/STAGING_RENT_READ_TOKEN|api\.airtable\.com/);
  expect(read('scripts/test/check-airtable-schema.ts')).not.toContain('api.airtable.com');
  for (const file of ['deploy-production', 'schema-check'])
    expect(existsSync('.github/workflows/' + file + '.yml')).toBe(false);
  for (const file of ['payment-worker/wrangler.toml', 'charge-generator/wrangler.jsonc', 'package.json']) {
    expect(read(file)).not.toMatch(/airtable|TABLE_ID|deploy:production|src\/index.ts/i);
  }
  expect(() =>
    closedConfigs('airtable' as never, {
      ...target,
      manifest: '1'.repeat(64),
      username: 'ExampleBot',
      portfolio: true,
      webhook: 'https://payment-bot.demo.workers.dev/',
    }),
  ).toThrow();
});

for (const cwd of ['payment-worker', 'charge-generator']) {
  it(
    cwd + ' ships no legacy API, token, record URLs or table variables in either D1 bundle',
    () => {
      const out = mkdtempSync(join(tmpdir(), 'd1-bundle-'));
      try {
        for (const env of ['', 'fictional']) {
          execFileSync(
            './node_modules/.bin/wrangler',
            ['deploy', '--env', env, '--dry-run', '--outdir', out],
            { cwd, stdio: 'pipe' },
          );
          const script = read(join(out, env === 'fictional' ? 'fictional.js' : 'production-journal.js'));
          expect(script.includes('rental_meta')).toBe(true);
          const legacy = script.match(
            /https:\/\/(?:api\.)?airtable.com|AIRTABLE_TOKEN|AIRTABLE_BASE_ID|PROPERTIES_TABLE_ID|RENT_CHANGES_TABLE_ID|Check Airtable|in Airtable|Airtable baseline|recover-airtable|airtable-client|database-airtable/g,
          );
          expect(legacy).toBeNull();
        }
        const files = readdirSync(cwd + '/src');
        expect(files).not.toContain('production-airtable.ts');
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    },
    20000,
  );
}
