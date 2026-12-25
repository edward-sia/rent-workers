import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');
it('keeps the addressed bot username in the fictional environment only', () => {
  const [local, staging] = read('payment-worker/wrangler.toml').split('[env.fictional]');
  expect(local).not.toContain('TELEGRAM_BOT_USERNAME');
  expect(staging).toContain('TELEGRAM_BOT_USERNAME = "ChwqueudciBot"');
});
it('T12 M07 configures a staging-only shared gate, D1 and ordered SQLite migrations', () => {
  const bot = read('payment-worker/wrangler.toml');
  const generator = JSON.parse(read('charge-generator/wrangler.jsonc'));
  expect(generator.d1_databases).toBeUndefined();
  expect(generator.durable_objects).toBeUndefined();
  expect(generator.env.fictional.durable_objects.bindings).toContainEqual({
    name: 'RENT_SELECTOR',
    class_name: 'FictionalGate',
    script_name: 'payment-bot-staging',
  });
  expect(bot).toMatch(
    /env\.fictional\.migrations[\s\S]*ConfirmLock[\s\S]*env\.fictional\.migrations[\s\S]*FictionalGate/,
  );
});
it('M07 preserves pending updates on push and manual dispatch', () => {
  const workflow = read('.github/workflows/deploy-staging.yml');
  expect(workflow).toContain('workflow_dispatch');
  expect(workflow).toContain('cancel-in-progress: false');
  expect(read('scripts/deploy-fictional.ts')).not.toMatch(/drop_pending_updates|setWebhook/);
});

it('M07 offers no switch back to a legacy deployment', () => {
  expect(Object.keys(JSON.parse(read('charge-generator/wrangler.jsonc')).env)).toEqual(['fictional']);
  expect(read('payment-worker/wrangler.toml')).not.toMatch(/env\.(staging|airtable)/);
});
