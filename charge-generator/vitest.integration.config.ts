import { fileURLToPath } from 'node:url';
import { defineWorkersProject, readD1Migrations } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersProject(async () => ({
  test: {
    name: 'charge-generator-integration',
    include: ['test/integration/**/*.test.ts'],
    poolOptions: {
      workers: {
        main: './test/index.ts',
        singleWorker: true,
        miniflare: {
          compatibilityDate: '2026-04-26',
          compatibilityFlags: ['nodejs_compat'],
          d1Databases: ['LOCAL_RENT'],
          bindings: {
            MIGRATIONS: await readD1Migrations(fileURLToPath(new URL('../packages/database-d1/migrations/', import.meta.url))),
            AIRTABLE_TOKEN: 'test-token',
            AIRTABLE_BASE_ID: 'appTEST',
            DISCORD_WEBHOOK_URL: 'https://discord.test/webhook',
            RUN_TOKEN: 'a'.repeat(32),
          },
        },
      },
    },
  },
}));
