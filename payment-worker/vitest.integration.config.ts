import { fileURLToPath } from 'node:url';
import { defineWorkersProject, readD1Migrations } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersProject(async () => ({
  test: {
    name: 'payment-worker-integration',
    include: ['test/integration/**/*.test.ts'],
    poolOptions: {
      workers: {
        main: './test/integration/worker.ts',
        singleWorker: true,
        miniflare: {
          compatibilityDate: '2026-04-26',
          compatibilityFlags: ['nodejs_compat'],
          d1Databases: ['LOCAL_RENT'],
          kvNamespaces: ['SESSION_KV'],
          durableObjects: {
            CONFIRM_LOCK: 'ConfirmLock',
            TEST_FICTIONAL_GATE: { className: 'FictionalGate', useSQLite: true },
            TEST_PRODUCTION_GATE: { className: 'ProductionGate', useSQLite: true },
          },
          bindings: {
            MIGRATIONS: await readD1Migrations(fileURLToPath(new URL('../packages/database-d1/migrations/', import.meta.url))),
            TELEGRAM_BOT_TOKEN: 'test:bot:token',
            TELEGRAM_WEBHOOK_SECRET: 'a'.repeat(32),
            AIRTABLE_TOKEN: 'test-token',
            AIRTABLE_BASE_ID: 'appTEST',
            AUTHORIZED_USER_ID: '1234',
          },
        },
      },
    },
  },
}));
