import { InlineKeyboard } from 'grammy';
import type { Property } from '@rent/airtable-client';
import type { RentIntent } from '@rent/tenancy';
import { formatAUD, parseAmount } from './format';

export type Mode = Property['Rental Mode'];
export const modes: Mode[] = ['Entire property', 'By room', 'By unit'];
export type Screen =
  | 'home'
  | 'property'
  | 'archived'
  | 'room'
  | 'settings'
  | 'former'
  | 'lease'
  | 'records'
  | 'history'
  | 'change'
  | 'dates'
  | 'bills'
  | 'bill'
  | 'name'
  | 'mode'
  | 'code'
  | 'default'
  | 'date'
  | 'amount'
  | 'reason'
  | 'review'
  | 'saved';
export type Draft = {
  kind: 'addProperty' | 'rename' | 'addRoom' | 'code' | 'default' | 'archive' | 'restore' | 'rent';
  name?: string;
  mode?: Mode;
  code?: string;
  cents?: number;
  intent?: RentIntent;
};
export interface PortfolioState {
  screen: Screen;
  propertyId?: string;
  roomId?: string;
  tenancyId?: string;
  chargeId?: string;
  effectiveDate?: string;
  draft?: Draft;
  review?: string;
  page: number;
  nonce: string;
  buttons: string[];
  promptId?: number;
  lastUpdate: number;
}
export type Button = [label: string, action: string];
export type Panel = { text: string; choices?: Button[]; footer?: Button[]; lines?: string[] };
export const money = (cents: number) => formatAUD(cents / 100);
export const dateLabel = (iso: string) =>
  new Date(iso + 'T12:00:00Z').toLocaleDateString('en-AU', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
export class InputError extends Error {}
export function requireInput(ok: unknown, message: string): asserts ok {
  if (!ok) throw new InputError(message);
}
export function amount(text: string): number {
  const value = parseAmount(text);
  requireInput(
    value &&
      /^\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text) &&
      Number.isSafeInteger(Math.round(value * 100)),
    'Enter a positive amount with up to two decimal places.',
  );
  return Math.round(value * 100);
}
export const back = (target: Screen): Button => ['‹ Back', target];
export const cancel: Button = ['Cancel', 'cancel'];
export const home: Button = ['My Portfolio', 'home'];

// Only send an expiring menu token and an index. Record IDs and input stay in the session.
export function keyboard(panel: Panel, state: PortfolioState) {
  const pages: { lines: string[]; choices: Button[] }[] = [{ lines: [], choices: [] }];
  for (const line of panel.lines ?? []) {
    requireInput(line.length <= 3000, 'This entry is too long. Check it in Airtable.');
    if (pages.at(-1)!.lines.join('\n').length + line.length + panel.text.length > 3700)
      pages.push({ lines: [], choices: [] });
    pages.at(-1)!.lines.push(line);
  }
  for (const choice of panel.choices ?? []) {
    if (pages.at(-1)!.choices.length === 7) pages.push({ lines: [], choices: [] });
    pages.at(-1)!.choices.push(choice);
  }
  state.page = Math.max(0, Math.min(state.page, pages.length - 1));
  const page = pages[state.page]!;
  const buttons = new InlineKeyboard();
  state.buttons = [];
  const add = ([label, action]: Button) => {
    const i = state.buttons.push(action) - 1;
    buttons.text(label, 'pf:' + state.nonce + ':' + i);
  };
  for (const choice of page.choices) {
    add(choice);
    buttons.row();
  }
  if (state.page) add(['‹ Previous', 'prev']);
  if (state.page < pages.length - 1) add(['Next ›', 'next']);
  buttons.row();
  for (const choice of panel.footer ?? []) {
    if (choice[1] === 'confirm' && state.page !== pages.length - 1) continue;
    add(choice);
    buttons.row();
  }
  const text = [panel.text, ...page.lines, pages.length > 1 ? state.page + 1 + ' / ' + pages.length : '']
    .filter(Boolean)
    .join('\n');
  requireInput(text.length <= 4096, 'This message is too long. Check the records in Airtable.');
  return { text, reply_markup: buttons };
}
