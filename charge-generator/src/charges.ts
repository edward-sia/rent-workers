import { createAirtableStore } from '@rent/database-airtable';
import { previewGeneration, type RentalStore, type SaveResult } from '@rent/database';
import { notifyDiscord } from './discord';

export interface ChargesEnv {
  observeSave?: (result: SaveResult) => void;
  rentalStore?: () => RentalStore;
  RENT_CHANGES_TABLE_ID?: string;
  AIRTABLE_TOKEN: string;
  AIRTABLE_BASE_ID: string;
  DISCORD_WEBHOOK_URL: string;
}

export async function generateCharges(
  env: ChargesEnv, now = new Date(), store: RentalStore = env.rentalStore ? env.rentalStore() : createAirtableStore(env),
): Promise<void> {
  let preview;
  try {
    preview = await previewGeneration(store, now);
  } catch (e) {
    const period = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 7);
    const reason = summarizeAirtableFailure(e);
    const msg = `${env.rentalStore ? 'Database' : 'Airtable'} read failed${reason ? ` (${reason})` : ''}`;
    console.error(`[${period}] ${msg}`);
    await notifyDiscord(env.DISCORD_WEBHOOK_URL, period, { created: [], existed: [], outside: [], errors: [msg] });
    throw new Error(msg);
  }

  const { period } = preview;
  const created: string[] = [];
  const existed = preview.existed.map(id => `tenancy ${id}`);
  const outside = preview.outside.map(id => `tenancy ${id}`);
  const errors: string[] = [];
  const outcomes = store.generateRents ? await store.generateRents(preview.bills) : undefined;
  let index = 0;
  for (const item of preview.pending) {
    if ('conflict' in item) {
      errors.push(`tenancy ${item.conflict}: check rent history, dates and bill links`);
      continue;
    }
    const { tenancyId, dueDate } = item.bill;
    const result = outcomes ? outcomes[index++]! : await store.generateRent(item.bill);
    env.observeSave?.(result);
    if (result.status === 'committed') {
      created.push(`tenancy ${tenancyId} → charge ${result.ids[0]} due ${dueDate}`);
    } else {
      const reason = summarizeAirtableFailure(result.error);
      const uncertain = env.rentalStore && result.status === 'unknown';
      const failure = uncertain
        ? 'Database save uncertain. Check existing bills before retrying.'
        : `${env.rentalStore ? 'Database' : 'Airtable'} create failed${reason ? ` (${reason})` : ''}`;
      errors.push(`tenancy ${tenancyId}: ${failure}`);
      console.error(`[charge error] period=${period} tenancy=${tenancyId} status=${uncertain ? 'uncertain' : reason ?? 'failed'}`);
    }
  }

  const discordOk = await notifyDiscord(env.DISCORD_WEBHOOK_URL, period, { created, existed, outside, errors });

  if (errors.length > 0) {
    console.error(`[${period}] ERRORS:\n${errors.join('\n')}`);
  }
  console.log(
    `[${period}] created=${created.length} skipped=${existed.length} outside=${outside.length} ` +
      `errors=${errors.length} discord=${discordOk}`,
  );
}

function summarizeAirtableFailure(e: unknown): string | undefined {
  const message = e instanceof Error ? e.message : String(e);
  return message.match(/\bHTTP\s+\d{3}\b/)?.[0]
    ?? (message.includes('Airtable schema mismatch') ? 'schema mismatch' : undefined);
}
