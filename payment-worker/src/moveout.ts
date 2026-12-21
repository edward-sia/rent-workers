import { TABLES } from '@rent/airtable-client';
import type { Charge, Row } from '@rent/database';
import { chargesAfter, checkEndDate, endOfMonthISO, occupancy, owedThrough } from '@rent/tenancy';
import { Bot, InlineKeyboard, type Context } from 'grammy';
import { storeFor } from './airtable';
import { boundedRead, fitsSave } from './budget';
import { canStartMoveIn, readRooms } from './movein';
import { claimSave, confirmData, confirmPattern, newOpId } from './confirm';
import {
  escapeTelegramMarkdown as esc,
  escapeTelegramMarkdownUrl,
  formatAUD,
  httpStatusOf,
  logAirtableFailure,
  melbourneDateISO,
  parseDate,
} from './format';
import { clearSession, getSession, setSession } from './session';
import type { Env, SessionChoice, WizardSession } from './types';

interface ReplyOptions {
  parse_mode?: 'Markdown';
  reply_markup?: InlineKeyboard;
}

const EXPIRED = '⚠️ This move-out was already saved or has expired. Use /moveout to start again.';
/** Plain text. A Confirm still saving, or one cut off mid-save, leaves the session at `saving`. */
const saving = (env: Env) => env.rentalStore
  ? 'This operation has already started. Check your rental records before trying again.'
  : '⏳ This move-out is already being saved, or the save has finished. Check Airtable before you try again.';

/** `action` names the Airtable call, like `update Tenancies`. */
function logFailure(action: string, error: unknown): void {
  logAirtableFailure('moveout', action, error);
}

/** Edit the tapped message for button presses, reply for typed text. */
async function respond(ctx: Context, text: string, options: ReplyOptions = {}): Promise<void> {
  if (ctx.callbackQuery) {
    await ctx.editMessageText(text, options);
  } else {
    await ctx.reply(text, options);
  }
}

function link(env: Env, tableId: string, recordId: string, label: string): string {
  if (env.rentalStore) {
    const kind = tableId === TABLES.TENANCIES ? 'Tenancy' : tableId === TABLES.ROOMS ? 'Room' : 'Bill';
    return `${kind} ${esc(recordId)}`;
  }
  const url = `https://airtable.com/${env.AIRTABLE_BASE_ID}/${tableId}/${recordId}`;
  return `[${label}](${escapeTelegramMarkdownUrl(url)})`;
}

function dateKeyboard(today: string): InlineKeyboard {
  return new InlineKeyboard()
    .text(`Today (${today})`, 'mo:d:today').row()
    .text(`End of this month (${endOfMonthISO(today)})`, 'mo:d:eom').row()
    .text('✏️ Enter date', 'mo:d:manual').row();
}

function roomLine(session: WizardSession, today: string): string {
  const code = esc(String(session.roomCode));
  if (!session.roomId) return `🚪 No room is linked, so no room status changes.`;
  if (session.roomAction === 'preserve') return `🚪 Room ${code} keeps its current status.`;
  if (session.roomAction) return `🚪 Room ${code} today · *${session.roomAction}*.`;
  if (String(session.endDate) <= today) return `🚪 Room ${code} will be marked *Vacant*.`;
  return `🚪 Room ${code} stays *Occupied* until the end date.`;
}

function confirmText(
  env: Env,
  session: WizardSession,
  charges: Row<Charge>[],
  today: string,
): string {
  const endDate = String(session.endDate);
  const later = chargesAfter(charges, endDate);
  let text =
    `📋 *Confirm Move-Out*\n\n` +
    `👤 *Tenant:* ${esc(String(session.tenancyLabel))}\n` +
    `🚪 *Room:* ${esc(String(session.roomCode))}\n` +
    `📅 *End date:* ${esc(endDate)}\n` +
    `💰 *Owed through end date:* ${esc(formatAUD(owedThrough(charges, endDate)))}\n` +
    roomLine(session, today);

  if (later.length > 0) {
    text += `\n\n⚠️ *Charges due after the end date:*\n`;
    for (const charge of later) {
      text +=
        `• ${esc(charge.fields.Label)} — due ${esc(String(charge.fields['Due Date']))} — ` +
        `${esc(String(charge.fields.Status ?? 'no status'))} — ${link(env, TABLES.CHARGES, charge.id, 'Open')}\n`;
    }
    text += env.rentalStore ? 'Check these bills in the tenancy records.' : 'Fix these in Airtable.';
  }
  return text;
}


/** Rebuild exactly what the owner reviews, including later bills and any successor. */
async function reviewMoveOut(ctx: Context, env: Env, session: WizardSession, endDate: string) {
  const [data, all] = await boundedRead(ctx, () => Promise.all([readRooms(ctx, env), storeFor(ctx, env).listMoveOutCharges(endDate, String(session.tenancyId))]));
  const today = melbourneDateISO();
  const current = data.agreements.find(a => a.id === session.tenancyId);
  if (!current) return;
  const fields = current.fields;
  if (fields.Room?.[0] !== session.roomId || (fields.Room?.length ?? 0) > 1 ||
      (fields['End Date'] && fields['End Date'] <= today) || checkEndDate(endDate, fields['Start Date'])) return;
  const updated: WizardSession = { ...session, tenancyLabel: fields.Label, startDate: fields['Start Date'], endDate };
  const charges = all.sort((a, b) => a.id.localeCompare(b.id));
  let details = '';
  let snapshot: unknown;
  if (session.roomId) {
    const room = data.rooms.find(r => r.id === session.roomId);
    const property = data.properties.find(p => p.id === room?.fields.Property?.[0]);
    if (!room || !property || (session.roomPropertyId && property.id !== session.roomPropertyId)) return;
    updated.roomCode = room.fields.Code;
    updated.roomPropertyId = property.id;
    const others = data.agreements.filter(a => a.id !== current.id && a.fields.Room?.includes(room.id))
      .sort((a, b) => a.id.localeCompare(b.id));
    const start = fields['Start Date'];
    if (!start) return;
    let occupied = occupancy(start, endDate, today) === 'occupied';
    let sameDay = false;
    for (const other of others) {
      const from = other.fields['Start Date'];
      const end = other.fields['End Date'];
      if (!from || other.fields.Room?.length !== 1) return;
      if (from < endDate && (!end || end > start)) return;
      if (from === endDate) sameDay = true;
      if (occupancy(from, end, today) === 'occupied') occupied = true;
    }
    const status = room.fields.Status;
    const next = occupied ? 'Occupied' : 'Vacant';
    const protectedRoom = status === 'Maintenance' || status === 'Archived';
    updated.roomAction = protectedRoom || status === next ? 'preserve' : next;
    updated.handoverAllowed = canStartMoveIn(status, others);
    details = `\nProperty ${esc(property.fields.Name)} · ${esc(protectedRoom ? status : next)}`;
    if (sameDay) details += '\n⚠️ Same-day handover. Resolve overlapping rent manually before confirming.';
    snapshot = [room, property, others];
  }
  const text = confirmText(env, updated, charges, today) + details;
  updated.roomReview = JSON.stringify([current, snapshot, charges, text, updated.roomAction]);
  return { updated, text };
}

async function showReview(ctx: Context, env: Env, session: WizardSession, text: string) {
  const opId = newOpId();
  await setSession(ctx.from!.id, { ...session, flow: 'moveout', step: 'mo_confirm', opId }, env.SESSION_KV);
  await respond(ctx, text, {
    parse_mode: 'Markdown',
    reply_markup: new InlineKeyboard()
      .text('✅ Confirm', confirmData('mo:confirm', opId))
      .text('❌ Cancel', confirmData('mo:cancel', opId)),
  });
}

async function freshReview(ctx: Context, env: Env, session: WizardSession, endDate: string) {
  try {
    const review = await reviewMoveOut(ctx, env, session, endDate);
    if (review) return review;
  } catch (e) {
    logFailure('verify move-out', e);
  }
  await ctx.reply('Could not verify this move-out. Check the room, dates and any overlapping agreements. Nothing was written.');
  return undefined;
}

/** Check the end date, read this tenancy's charges once, and show the confirm screen. */
async function showConfirm(
  ctx: Context,
  env: Env,
  session: WizardSession,
  endDate: string,
): Promise<void> {
  const today = melbourneDateISO();
  const problem = checkEndDate(endDate, session.startDate);
  if (problem) {
    if (ctx.callbackQuery) {
      await ctx.editMessageText(`❌ ${problem}\n\nPick the end date:`, { reply_markup: dateKeyboard(today) });
    } else {
      await ctx.reply(`❌ ${problem}\n\nEnter the end date again:`);
    }
    return;
  }

  if ((env.rentalStore || env.PROPERTIES_TABLE_ID)) {
    const review = await freshReview(ctx, env, session, endDate);
    if (review) await showReview(ctx, env, review.updated, review.text);
    return;
  }
  let charges: Row<Charge>[];
  try {
    charges = await storeFor(ctx, env).listMoveOutCharges(endDate, String(session.tenancyId));
  } catch (e) {
    logFailure('read Charges', e);
    await clearSession(ctx.from!.id, env.SESSION_KV);
    await respond(ctx, 'Failed to load charges. Check Worker logs, then use /moveout to try again.');
    return;
  }

  const updated = { ...session, endDate };
  await showReview(ctx, env, updated, confirmText(env, updated, charges, today));
}

async function saveMoveOut(ctx: Context, env: Env, session: WizardSession, currentReview?: string): Promise<void> {
  const userId = ctx.from!.id;
  const tenancyId = String(session.tenancyId);
  const endDate = String(session.endDate);
  const label = esc(String(session.tenancyLabel));
  const code = esc(String(session.roomCode));

  const updateRoom = session.roomId && session.roomAction !== 'preserve'
    && (session.roomAction || endDate <= melbourneDateISO());
  const next = session.roomAction === 'Occupied' ? 'Occupied' : 'Vacant';
  const result = await storeFor(ctx, env).moveOut({
    operationId: session.opId!, expected: session.roomReview ?? endDate, current: currentReview ?? endDate,
    tenancyId, endDate, room: updateRoom ? { id: session.roomId!, status: next } : undefined,
  });
  env.observeSave?.(result);
  if (result.status !== 'committed' && result.status !== 'partial') {
    const e = result.error;
    logFailure('update Tenancies', e);
    await clearSession(userId, env.SESSION_KV);
    if (env.rentalStore) {
      await ctx.editMessageText(result.status === 'unknown'
        ? `Move-out status uncertain. Check the end date and room before retrying. Reference ${session.opId}.`
        : 'Move-out not saved. Review the tenancy again.');
      return;
    }
    const status = httpStatusOf(e);
    if (/^HTTP 4\d\d$/.test(status)) {
      await ctx.editMessageText(`❌ Move-out not saved: ${status}. Nothing was changed. Check Worker logs.`);
      return;
    }
    // A timeout, 5xx or unreadable response can come after Airtable applied the write.
    const room = session.roomId ? ` and the ${link(env, TABLES.ROOMS, session.roomId, 'room status')}` : '';
    await ctx.editMessageText(
      `⚠️ Move-out may have saved: ${esc(status)}. Check the End Date on the ` +
      `${link(env, TABLES.TENANCIES, tenancyId, 'tenancy in Airtable')}${room}.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  const lines = [`✅ *Move-out saved*`, '', `👤 ${label}`, `📅 End date: ${esc(endDate)}`];
  if (session.roomId && session.roomAction === 'preserve') {
    lines.push(`🚪 Room ${code} status unchanged.`);
  } else if (updateRoom) {
    if (result.status === 'committed') {
      lines.push(`🚪 Room ${code} marked *${next}*.`);
    } else {
      const e = result.error;
      logFailure('update Rooms', e);
      if ((env.rentalStore || env.PROPERTIES_TABLE_ID)) {
        lines[0] = '⚠️ *End date saved. Check the room status in Airtable.*';
        lines.push(`Room update unconfirmed (${httpStatusOf(e)}). Expected ${next}.`);
      } else {
        lines[0] = '⚠️ *End date saved, but the room was not updated*';
        lines.push(`🚪 Room status update failed: ${httpStatusOf(e)}. Set ${code} to *Vacant* in Airtable.`);
      }
    }
  } else if (session.roomId) {
    lines.push(env.rentalStore ? `🚪 Room ${code} stays *Occupied* until departure.`
      : `🚪 Room ${code} stays *Occupied*. Set it to Vacant in Airtable after the tenant leaves.`);
  } else {
    lines.push('🚪 No room is linked, so no room status changed.');
  }

  lines.push('', `🔗 ${link(env, TABLES.TENANCIES, tenancyId, 'Tenancy in Airtable')}`);
  if (session.roomId) lines.push(`🔗 ${link(env, TABLES.ROOMS, session.roomId, 'Room in Airtable')}`);
  const handover = session.roomId && session.handoverAllowed !== false
    ? new InlineKeyboard().text(`Start new tenant in ${String(session.roomCode)}`, `mi:r:${session.roomId}`)
    : undefined;

  await clearSession(userId, env.SESSION_KV);
  await ctx.editMessageText(lines.join('\n'), { parse_mode: 'Markdown', reply_markup: handover });
}

export function registerMoveOut(bot: Bot, env: Env): void {
  bot.command('moveout', async (ctx) => {
    const userId = ctx.from!.id;
    await clearSession(userId, env.SESSION_KV);

    let tenancies;
    const codes = new Map<string, string>();
    try {
      if ((env.rentalStore || env.PROPERTIES_TABLE_ID)) {
        const data = await boundedRead(ctx, () => readRooms(ctx, env));
        for (const room of data.rooms) codes.set(room.id, room.fields.Code);
        const today = melbourneDateISO();
        tenancies = data.agreements.filter(({ fields }) => !fields['End Date'] || fields['End Date'] > today);
      } else tenancies = await storeFor(ctx, env).listActiveTenancies(melbourneDateISO());
    } catch (e) {
      logFailure('read Tenancies', e);
      await ctx.reply('Failed to load tenancies. Check Worker logs.');
      return;
    }

    if (tenancies.length === 0) {
      await ctx.reply('No active tenancies found.');
      return;
    }

    tenancies.sort((a, b) => a.fields.Label.localeCompare(b.fields.Label));
    const keyboard = new InlineKeyboard();
    const choices: Record<string, SessionChoice> = {};
    for (const tenancy of tenancies) {
      const { Label, Balance = 0, 'Start Date': startDate, 'End Date': endDate, Room } = tenancy.fields;
      const tag = Balance > 0 ? ` 🔴 ${formatAUD(Balance)}` : ' ✅';
      const ends = endDate ? ` · ends ${endDate}` : '';
      const roomCode = codes.get(Room?.[0] ?? '');
      const prefix = roomCode && !Label.startsWith(roomCode + ' ') ? `${roomCode} · ` : '';
      keyboard.text(`${prefix}${Label}${tag}${ends}`, `mo:t:${tenancy.id}`).row();
      choices[tenancy.id] = { label: Label, startDate, roomId: Room?.[0], roomCode };
    }

    await setSession(userId, { flow: 'moveout', step: 'idle', choices }, env.SESSION_KV);
    await ctx.reply('🚪 *Who is moving out?*', { parse_mode: 'Markdown', reply_markup: keyboard });
  });

  bot.callbackQuery(/^mo:t:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const userId = ctx.from.id;
    const session = await getSession(userId, env.SESSION_KV);
    const choice = session.flow === 'moveout' ? session.choices?.[ctx.match[1] ?? ''] : undefined;
    if (!choice) {
      await ctx.editMessageText(EXPIRED);
      return;
    }

    await setSession(userId, {
      flow: 'moveout',
      step: 'mo_select_date',
      tenancyId: ctx.match[1],
      tenancyLabel: choice.label,
      startDate: choice.startDate,
      roomId: choice.roomId,
      roomCode: (env.rentalStore || env.PROPERTIES_TABLE_ID) ? choice.roomCode ?? 'unlinked' : choice.label.split(' ')[0],
    }, env.SESSION_KV);

    await ctx.editMessageText(
      `📅 *${esc(choice.label)}* — when does the tenancy end?`,
      { parse_mode: 'Markdown', reply_markup: dateKeyboard(melbourneDateISO()) },
    );
  });

  bot.callbackQuery(/^mo:d:(today|eom|manual)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const userId = ctx.from.id;
    const session = await getSession(userId, env.SESSION_KV);
    if (session.flow !== 'moveout' || session.step !== 'mo_select_date') {
      await ctx.editMessageText(EXPIRED);
      return;
    }

    const today = melbourneDateISO();
    if (ctx.match[1] === 'manual') {
      await setSession(userId, { ...session, step: 'mo_enter_date' }, env.SESSION_KV);
      await ctx.editMessageText('Enter the end date in `YYYY-MM-DD` or `DD/MM/YYYY` format:', {
        parse_mode: 'Markdown',
      });
      return;
    }

    await showConfirm(ctx, env, session, ctx.match[1] === 'eom' ? endOfMonthISO(today) : today);
  });

  bot.callbackQuery(confirmPattern('mo:confirm'), async (ctx) => {
    await ctx.answerCallbackQuery();
    const userId = ctx.from.id;
    const opId = ctx.match[1];
    const session = await getSession(userId, env.SESSION_KV);
    // The button must belong to the screen the session is on, so an older screen's
    // Confirm can't end a different tenancy.
    const ours = opId !== undefined && session.flow === 'moveout' && session.opId === opId;
    if (ours && session.step === 'saving') {
      await ctx.editMessageText(saving(env));
      return;
    }
    if (!opId || !ours || session.step !== 'mo_confirm' || !session.tenancyId || !session.endDate) {
      await ctx.reply(EXPIRED);
      return;
    }

    let currentReview: string | undefined;
    if (session.roomReview && !(env.rentalStore || env.PROPERTIES_TABLE_ID)) {
      await ctx.reply(EXPIRED);
      return;
    }
    if ((env.rentalStore || env.PROPERTIES_TABLE_ID)) {
      const review = await freshReview(ctx, env, session, session.endDate);
      if (!review) return;
      currentReview = review.updated.roomReview;
      if (currentReview !== session.roomReview) {
        await showReview(ctx, env, review.updated, 'The details changed. Review and confirm again.\n\n' + review.text);
        return;
      }
      const patches = session.roomId && session.roomAction !== 'preserve' ? 2 : 1;
      if (!fitsSave(ctx, 0, patches)) {
        await ctx.reply('Too little time to save safely. Nothing was written. Tap Confirm again.');
        return;
      }
    }

    // Only one tap per operation gets past this, even when two arrive at once.
    if (!(await claimSave(ctx, env, opId, 'moveout', saving(env)))) return;
    // `saving` makes Cancel and typed text say "already saving" while the writes run.
    await setSession(userId, { ...session, step: 'saving' }, env.SESSION_KV);
    await saveMoveOut(ctx, env, session, currentReview);
  });

  bot.callbackQuery(confirmPattern('mo:cancel'), async (ctx) => {
    await ctx.answerCallbackQuery();
    const session = await getSession(ctx.from.id, env.SESSION_KV);
    if (session.step === 'saving') {
      await ctx.editMessageText(session.flow === 'moveout' ? saving(env) : EXPIRED);
      return;
    }
    if (session.flow !== 'moveout' || session.step !== 'mo_confirm' ||
        !ctx.match[1] || ctx.match[1] !== session.opId) {
      await ctx.reply(EXPIRED);
      return;
    }
    await clearSession(ctx.from.id, env.SESSION_KV);
    await ctx.editMessageText('❌ Move-out cancelled. Nothing was changed.');
  });
}

/** Handles typed text for the move-out flow. Returns true when it handled the text. */
export async function handleMoveOutText(
  ctx: Context,
  env: Env,
  session: WizardSession,
  text: string,
): Promise<boolean> {
  if (session.flow !== 'moveout' || session.step !== 'mo_enter_date') return false;

  const endDate = parseDate(text);
  if (!endDate) {
    await ctx.reply('❌ Invalid date. Use `YYYY-MM-DD` or `DD/MM/YYYY`', { parse_mode: 'Markdown' });
    return true;
  }

  await showConfirm(ctx, env, session, endDate);
  return true;
}
