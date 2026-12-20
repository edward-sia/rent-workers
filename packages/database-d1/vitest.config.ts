import { defineWorkersProject, readD1Migrations } from '@cloudflare/vitest-pool-workers/config';
import { fileURLToPath } from 'node:url';

export default defineWorkersProject(async () => {
  const migrations = await readD1Migrations(fileURLToPath(new URL('./migrations/', import.meta.url)));
  return {
    test: {
      name: 'database-d1',
      include: ['test/**/*.test.ts'],
      poolOptions: {
        workers: {
          singleWorker: true,
          miniflare: {
            compatibilityDate: '2026-04-26',
            compatibilityFlags: ['nodejs_compat'],
            d1Databases: ['LOCAL_RENT'],
            bindings: { MIGRATIONS: migrations },
          },
        },
      },
    },
  };
});
