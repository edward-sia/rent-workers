import { createAirtableStore } from '@rent/database-airtable';
import type { RentalStore } from '@rent/database';
import type { Context } from 'grammy';
import { AirtableClient } from '@rent/airtable-client';
import type { Env } from './types';

/**
 * Per-request Airtable timeout for the bot. A move-in Confirm makes up to eight calls one
 * after another, and they must all finish inside the webhook timeout. `budget.ts` works
 * out the worst case, and `test/timeouts.test.ts` checks that it fits.
 */
export const AIRTABLE_TIMEOUT_MS = 4000;

/** The Airtable client every bot handler uses. */
export function airtableFor(env: Env, beforeAttempt?: () => Promise<void>): AirtableClient {
  return new AirtableClient(env, { timeoutMs: AIRTABLE_TIMEOUT_MS, beforeAttempt });
}

// A bot can handle many updates in tests. Each grammY context owns exactly one store.
const stores = new WeakMap<Context, RentalStore>();
export function storeFor(ctx: Context, env: Env): RentalStore {
  let store = stores.get(ctx);
  if (!store) {
    store = env.rentalStore ? env.rentalStore() : createAirtableStore(env, airtableFor(env), before => airtableFor(env, before));
    if (env.trackStore) store = env.trackStore(store);
    stores.set(ctx, store);
  }
  return store;
}
