import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from 'cloudflare:test';
import { createD1Store } from '@rent/database-d1';
import { db } from '../../../packages/database-d1/test/local';
import worker, { type Env } from '../index';

export { db, migrate, sql } from '../../../packages/database-d1/test/local';
export * from '../../../packages/database-d1/test/rental';

export function billingEnv(now: Date): Env {
  return { ...(env as Env), rentalStore: () => createD1Store(db, now.toISOString().slice(0, 10)) };
}

export async function runScheduled(scheduledTime: Date): Promise<void> {
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ scheduledTime }), billingEnv(scheduledTime), ctx);
  await waitOnExecutionContext(ctx);
}

export function runManually(now = new Date()): Promise<Response> {
  const config = billingEnv(now);
  const request = new Request('https://worker.test/run', {
    headers: { Authorization: `Bearer ${config.RUN_TOKEN}` },
  });
  return worker.fetch(request, config);
}
