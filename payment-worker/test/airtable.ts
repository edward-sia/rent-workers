import { AirtableClient, TABLES } from '@rent/airtable-client';
import { createAirtableStore } from '@rent/database-airtable';
import { escapeTelegramMarkdownUrl } from '../src/format';
import type { Env as BotEnv } from '../src/types';

export type Env = BotEnv & {
  AIRTABLE_TOKEN: string;
  AIRTABLE_BASE_ID: string;
  PROPERTIES_TABLE_ID?: string;
  RENT_CHANGES_TABLE_ID?: string;
};
export function airtableFor(env: Env, beforeAttempt?: () => Promise<void>) {
  return new AirtableClient(env, { timeoutMs: 4000, beforeAttempt });
}
export function comparison(env: Env): Env {
  return {
    ...env,
    comparison: {
      properties: !!env.PROPERTIES_TABLE_ID,
      rentChanges: !!env.RENT_CHANGES_TABLE_ID,
      store: () => createAirtableStore(env, airtableFor(env), (before) => airtableFor(env, before)),
      link(table, id, label) {
        const path = TABLES[table] + (id ? '/' + id : '');
        return (
          '[' +
          label +
          '](' +
          escapeTelegramMarkdownUrl('https://airtable.com/' + env.AIRTABLE_BASE_ID + '/' + path) +
          ')'
        );
      },
    },
  };
}
