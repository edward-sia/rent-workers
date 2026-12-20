import { ChargeSchema, PaymentSchema, TABLES, TenancySchema, TenantSchema } from '@rent/airtable-client';
import { Bot, InlineKeyboard, type Context } from 'grammy';
import { z } from 'zod';
import { portfolioEnabled, registerPortfolio } from './portfolio';
import { markUpdateStart, boundedRead, fitsSave } from './budget';
import { airtableFor } from './airtable';
import { claimSave, confirmData, confirmPattern, newOpId } from './confirm';
import {
  escapeTelegramMarkdown,
  escapeTelegramMarkdownUrl,
  formatAUD,
  httpStatusOf,
  logAirtableFailure,
  isPaymentAmount,
  parsePaymentAmount,
  parseDate,
  melbourneDateISO,
  melbourneYesterdayISO,
} from './format';
import { handleMoveInText, registerMoveIn } from './movein';
import { handleMoveOutText, registerMoveOut } from './moveout';
import { fetchReminderBuckets, listOutstandingChargesForTenancy, sortPaymentTenancies } from './outstanding';
import { formatReminderMessages } from './reminder';
import { ReminderTiming } from './reminder-timing';
import { clearSession, getSession, setSession } from './session';
import type { Env, WizardSession, WizardStep } from './types';

// A bad optional schedule must not hide anyone from the payment picker.
const PaymentTenancySchema = TenancySchema.extend({
  'Due Day': z.number().optional().transform(day => TenancySchema.shape['Due Day'].safeParse(day).data),
});

const PAY_EXPIRED = '❌ Session expired. Use /pay to start again.';
/** Plain text. */
const PAY_SAVING =
  '⏳ This payment is already being saved, or the save has finished. Check Airtable before you try again.';
const METHOD_CASH = 'Cash';
const METHOD_BANK_TRANSFER = 'Bank Transfer';
const HELP_TEXT =
  `🏠 *Newhaven Rent Bot*\n\n` +
  `/pay — Record a tenant payment\n` +
  `/reminder — Show overdue and next-14-day outstanding payments\n` +
  `/movein — Move a tenant into a room\n` +
  `/moveout — Record a tenant moving out\n` +
  `/cancel — Cancel current operation`;
const BOT_INFO = {
  id: 1,
  is_bot: true,
  first_name: 'Payment Bot',
  username: 'payment_bot',
  can_join_groups: false,
  can_read_all_group_messages: false,
  can_manage_bots: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
} as const;

function confirmationText(session: WizardSession): string {
  const remaining = Math.max(0, (session.chargeBalance ?? 0) - (session.amount ?? 0));
  return (
    `📋 *Confirm Payment*\n\n` +
    `👤 *Tenant:*   ${escapeTelegramMarkdown(String(session.tenancyLabel))}\n` +
    (session.tenantName ? `Linked renter · ${escapeTelegramMarkdown(session.tenantName)}\n` : '') +
    `🧾 *Charge:*   ${escapeTelegramMarkdown(String(session.chargeLabel))}\n` +
    `💰 *Amount:*   ${escapeTelegramMarkdown(formatAUD(session.amount ?? 0))}\n` +
    `💳 *Method:*   ${escapeTelegramMarkdown(String(session.method))}\n` +
    `📅 *Date:*     ${escapeTelegramMarkdown(String(session.date))}\n` +
    `📊 *Outstanding after:* ${escapeTelegramMarkdown(formatAUD(remaining))}`
  );
}

/**
 * The payment session when it is at `step`. Otherwise says "expired" and returns null.
 * Buttons that need to check the specific prompt as well as the step guard inline.
 */
async function paySessionAt(ctx: Context, env: Env, step: WizardStep): Promise<WizardSession | null> {
  const session = await getSession(ctx.from!.id, env.SESSION_KV);
  if (session.flow === 'pay' && session.step === step) return session;
  await ctx.editMessageText(PAY_EXPIRED);
  return null;
}

// Bind the shortcut to both the charge and the amount shown, even if another
// /pay is waiting for an amount when the operator taps an older button.
function fullBalance(chargeId?: string, balance?: number) {
  if (!chargeId || !isPaymentAmount(balance)) return null;
  return { amount: balance, data: `full:${chargeId}:${balance}` };
}

async function askPaymentMethod(ctx: Context, env: Env, session: WizardSession, amount: number): Promise<void> {
  await setSession(ctx.from!.id, { ...session, step: 'select_method', amount }, env.SESSION_KV);
  const keyboard = new InlineKeyboard()
    .text('💵 Cash', `method:${METHOD_CASH}`)
    .text('🏦 Bank Transfer', `method:${METHOD_BANK_TRANSFER}`);
  const text = `Amount: *${escapeTelegramMarkdown(formatAUD(amount))}*\n\nHow was it paid?`;
  const options = { parse_mode: 'Markdown', reply_markup: keyboard } as const;
  if (ctx.callbackQuery) await ctx.editMessageText(text, options);
  else await ctx.reply(text, options);
}

/** Telegram delivery can fail after a successful create. Never classify that as a failed save. */
async function showPaymentResult(ctx: Context, text: string, markdown = false): Promise<void> {
  const options = markdown ? { parse_mode: 'Markdown' as const } : undefined;
  try {
    await ctx.editMessageText(text, options);
  } catch {
    await ctx.reply(text, options);
  }
}

export function createBot(env: Env, startedAt?: number): Bot {
  const bot = new Bot(env.TELEGRAM_BOT_TOKEN, {
    botInfo: BOT_INFO,
    client: { fetch },
  });
  const airtable = airtableFor(env);

  bot.use(async (ctx, next) => {
    markUpdateStart(ctx, startedAt);
    if (String(ctx.from?.id) !== env.AUTHORIZED_USER_ID) {
      if (ctx.callbackQuery && !ctx.chat) await ctx.answerCallbackQuery({ text: 'Unauthorised' });
      else if (ctx.chat) await ctx.reply('⛔ Unauthorised');
      return;
    }
    await next();
  });

  registerPortfolio(bot, env);
  const help = HELP_TEXT + (portfolioEnabled(env) ? '\n/portfolio — Manage properties, rooms and rent in private chat' : '');

  bot.command(['start', 'help'], async (ctx) => {
    await ctx.reply(help, { parse_mode: 'Markdown' });
  });

  bot.command('cancel', async (ctx) => {
    await clearSession(ctx.from!.id, env.SESSION_KV);
    await ctx.reply(`❌ Cancelled.\n\n${help}`, { parse_mode: 'Markdown' });
  });

  bot.command('reminder', async (ctx) => {
    const timing = new ReminderTiming();
    let outcome: 'success' | 'error' = 'success';
    try {
      const buckets = await fetchReminderBuckets(env, undefined, undefined, timing);
      for (const message of formatReminderMessages(buckets)) {
        await timing.send(() => ctx.reply(message, { parse_mode: 'Markdown' }));
      }
    } catch (e) {
      outcome = 'error';
      logAirtableFailure('reminder', 'read Tenancies and Charges', e);
      await timing.send(() => ctx.reply('Failed to load reminders. Check Worker logs for the HTTP status.'));
    } finally {
      timing.logIfSlow(outcome);
    }
  });

  registerMoveIn(bot, env);
  registerMoveOut(bot, env);

  const readPaymentCharges = () => airtable.fetchAll(TABLES.CHARGES, ChargeSchema, {
    fields: ['Label', 'Balance', 'Status', 'Due Date', 'Tenancy'],
    filterByFormula: 'NOT({Status} = "Paid")',
  });

  bot.command('pay', async (ctx) => {
    if (!portfolioEnabled(env)) await clearSession(ctx.from!.id, env.SESSION_KV);

    const [tenancies, charges] = await Promise.all([
      airtable.fetchAll(TABLES.TENANCIES, PaymentTenancySchema, {
        fields: ['Label', 'Balance', 'Due Day', 'Start Date', 'End Date'],
        filterByFormula: 'OR({End Date} = BLANK(), IS_AFTER({End Date}, TODAY()), {Balance} > 0)',
      }),
      readPaymentCharges().catch(error => {
        // Ordering is optional. Selecting a tenant still reads fresh charges.
        logAirtableFailure('pay', 'sort by outstanding charges', error);
        return [];
      }),
    ]);

    if (tenancies.length === 0) {
      if (portfolioEnabled(env)) await clearSession(ctx.from!.id, env.SESSION_KV);
      await ctx.reply('No active tenancies found.');
      return;
    }

    const keyboard = new InlineKeyboard();
    for (const tenancy of sortPaymentTenancies(tenancies, charges, melbourneDateISO())) {
      const balance = tenancy.fields.Balance ?? 0;
      const tag = balance > 0 ? ` 🔴 ${formatAUD(balance)}` : ' ✅';
      keyboard.text(`${tenancy.fields.Label}${tag}`, `tenancy:${tenancy.id}`).row();
    }

    if (portfolioEnabled(env)) await setSession(ctx.from!.id, { flow: 'pay', step: 'idle' }, env.SESSION_KV);
    await ctx.reply('💰 *Which tenant is paying?*', {
      parse_mode: 'Markdown',
      reply_markup: keyboard,
    });
  });

  bot.callbackQuery(/^tenancy:(rec[A-Za-z0-9_-]+)$/, async (ctx) => {
    const tenancyId = ctx.match[1];
    if (!tenancyId) return;
    await ctx.answerCallbackQuery();

    const tenancyRecords = await airtable.fetchAll(
      TABLES.TENANCIES,
      TenancySchema,
      {
        fields: env.RENT_CHANGES_TABLE_ID ? ['Label', 'Tenant'] : ['Label'],
        filterByFormula: `RECORD_ID() = "${tenancyId}"`,
      },
    );
    const selected = tenancyRecords.find(row => row.id === tenancyId)?.fields;
    const tenancyLabel = selected?.Label ?? tenancyId;
    let tenantId: string | undefined;
    let tenantName: string | undefined;
    if (env.RENT_CHANGES_TABLE_ID) {
      const links = selected?.Tenant;
      tenantId = links?.length === 1 ? links[0] : undefined;
      if (tenantId && /^rec[A-Za-z0-9_-]+$/.test(tenantId)) {
        const tenants = await airtable.fetchAll(TABLES.TENANTS, TenantSchema, {
          fields: ['Name'], filterByFormula: `RECORD_ID() = "${tenantId}"`,
        });
        tenantName = tenants.find(row => row.id === tenantId)?.fields.Name;
      }
      if (!tenantName) {
        await ctx.reply('Check the linked tenant in Airtable before using /pay.');
        return;
      }
    }

    const allCharges = await readPaymentCharges();
    const charges = listOutstandingChargesForTenancy(allCharges, tenancyId);

    if (charges.length === 0) {
      await ctx.editMessageText(
        `✅ *${escapeTelegramMarkdown(tenancyLabel)}* has no outstanding charges.`,
        { parse_mode: 'Markdown' },
      );
      return;
    }

    const keyboard = new InlineKeyboard();
    for (const charge of charges) {
      const balance = charge.fields.Balance ?? 0;
      const status = charge.fields.Status;
      const icon = status === 'Overdue' ? '🔴' : status === 'Partial' ? '🟡' : '🟠';
      keyboard.text(`${icon} ${charge.fields.Label} — ${formatAUD(balance)}`, `charge:${charge.id}`).row();
    }
    keyboard.text('↩ Back', 'back:pay').row();

    await setSession(ctx.from!.id, {
      flow: 'pay',
      step: 'select_charge',
      tenancyId,
      tenancyLabel,
      tenantId, tenantName,
    }, env.SESSION_KV);

    await ctx.editMessageText(
      `💳 *${escapeTelegramMarkdown(tenancyLabel)}* — select charge to pay:`,
      { parse_mode: 'Markdown', reply_markup: keyboard },
    );
  });

  bot.callbackQuery('back:pay', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!(await paySessionAt(ctx, env, 'select_charge'))) return;
    await clearSession(ctx.from!.id, env.SESSION_KV);
    await ctx.editMessageText('Use /pay to start again.');
  });

  bot.callbackQuery(/^charge:(.+)$/, async (ctx) => {
    const chargeId = ctx.match[1];
    if (!chargeId) return;
    await ctx.answerCallbackQuery();

    const session = await paySessionAt(ctx, env, 'select_charge');
    if (!session) return;
    const chargeRecords = await airtable.fetchAll(
      TABLES.CHARGES,
      ChargeSchema,
      {
        fields: ['Label', 'Balance', 'Tenancy'],
        filterByFormula: `RECORD_ID() = "${chargeId}"`,
      },
    );
    const charge = chargeRecords[0]?.fields;
    // A charge list left over from another tenant's /pay must not attach its charge here.
    if (!charge || !session.tenancyId || !charge.Tenancy?.includes(session.tenancyId)) {
      await ctx.editMessageText(PAY_EXPIRED);
      return;
    }
    const chargeLabel = charge.Label;
    const chargeBalance = charge.Balance ?? 0;

    await setSession(ctx.from!.id, {
      ...session,
      flow: 'pay',
      step: 'enter_amount',
      chargeId,
      chargeLabel,
      chargeBalance,
    }, env.SESSION_KV);

    const full = fullBalance(chargeId, chargeBalance);
    const prompt = full ? 'Tap the full amount or type the amount paid.' : 'Reply with the amount paid:';
    await ctx.editMessageText(
      `💰 *${escapeTelegramMarkdown(chargeLabel)}*\n` +
      `Outstanding: *${escapeTelegramMarkdown(formatAUD(chargeBalance))}*\n\n${prompt}`,
      {
        parse_mode: 'Markdown',
        reply_markup: full ? new InlineKeyboard().text(`Use ${formatAUD(full.amount)}`, full.data) : undefined,
      },
    );
  });

  bot.callbackQuery(/^full:/, async (ctx) => {
    const session = await getSession(ctx.from.id, env.SESSION_KV);
    const full = fullBalance(session.chargeId, session.chargeBalance);
    if (session.flow !== 'pay' || session.step !== 'enter_amount' || !full || full.data !== ctx.callbackQuery.data) {
      await ctx.answerCallbackQuery({ text: PAY_EXPIRED });
      return;
    }
    await ctx.answerCallbackQuery();
    await askPaymentMethod(ctx, env, session, full.amount);
  });

  bot.callbackQuery(/^method:(.+)$/, async (ctx) => {
    const method = ctx.match[1];
    if (!method) return;
    await ctx.answerCallbackQuery();

    const session = await paySessionAt(ctx, env, 'select_method');
    if (!session) return;
    await setSession(ctx.from!.id, { ...session, step: 'select_date', method }, env.SESSION_KV);

    const today = melbourneDateISO();
    const yesterday = melbourneYesterdayISO();
    const keyboard = new InlineKeyboard()
      .text(`Today (${today})`, `date:${today}`).row()
      .text(`Yesterday (${yesterday})`, `date:${yesterday}`).row()
      .text('✏️ Enter date manually', 'date:manual').row();

    await ctx.editMessageText(
      `Method: *${escapeTelegramMarkdown(method)}*\n\nPayment date?`,
      { parse_mode: 'Markdown', reply_markup: keyboard },
    );
  });

  bot.callbackQuery(/^date:(.+)$/, async (ctx) => {
    const value = ctx.match[1];
    if (!value) return;
    await ctx.answerCallbackQuery();

    // The date buttons stay on screen under the confirm screen. Only `select_date` takes them,
    // so they can't reopen a payment that is already being saved.
    const session = await paySessionAt(ctx, env, 'select_date');
    if (!session) return;
    if (value === 'manual') {
      await setSession(ctx.from!.id, { ...session, step: 'enter_date' }, env.SESSION_KV);
      await ctx.editMessageText(
        'Enter date in `YYYY-MM-DD` or `DD/MM/YYYY` format:',
        { parse_mode: 'Markdown' },
      );
      return;
    }

    await sendConfirmation(ctx, env, { ...session, step: 'confirm', date: value });
  });

  bot.callbackQuery(confirmPattern('confirm:yes'), async (ctx) => {
    await ctx.answerCallbackQuery();
    const userId = ctx.from!.id;
    const opId = ctx.match[1];
    const session = await getSession(userId, env.SESSION_KV);
    // The button must belong to the screen the session is on. Anything else is an older
    // screen, and it must not save the current payment or clear the current session.
    const ours = opId !== undefined && session.flow === 'pay' && session.opId === opId;
    if (ours && session.step === 'saving') {
      await ctx.editMessageText(PAY_SAVING);
      return;
    }
    if (!opId || !ours || session.step !== 'confirm') {
      // A redelivered Confirm must not overwrite the original receipt or uncertainty warning.
      await ctx.reply('Session expired. Check Airtable before starting another /pay.');
      return;
    }
    if (!session.chargeId || !isPaymentAmount(session.amount) || !session.method || !session.date) {
      await ctx.editMessageText(PAY_EXPIRED);
      await clearSession(userId, env.SESSION_KV);
      return;
    }

    // A portfolio adjustment may have changed the selected bill since the preview.
    // Keep this check active even when new management actions are switched off.
    let linkedName: string | undefined;
    if (env.RENT_CHANGES_TABLE_ID) {
      try {
        const chargeId = session.chargeId;
        const tenancyId = session.tenancyId;
        if (!tenancyId || !/^rec[a-zA-Z0-9_-]+$/.test(chargeId) || !/^rec[a-zA-Z0-9_-]+$/.test(tenancyId)) {
          await ctx.editMessageText(PAY_EXPIRED);
          return;
        }
        const [charges, tenancies] = await boundedRead(ctx, () => Promise.all([
          airtable.fetchAll(TABLES.CHARGES, ChargeSchema, {
            fields: ['Label', 'Balance', 'Tenancy', 'Status'], filterByFormula: `RECORD_ID() = "${chargeId}"`,
          }),
          airtable.fetchAll(TABLES.TENANCIES, TenancySchema, {
            fields: ['Label', 'Tenant'], filterByFormula: `RECORD_ID() = "${tenancyId}"`,
          }),
        ]));
        const charge = charges.find(row => row.id === chargeId)?.fields;
        if (charge?.Tenancy?.length !== 1 || charge.Tenancy[0] !== tenancyId ||
            charge.Status === 'Paid' || !(charge.Balance && charge.Balance > 0) ||
            charge.Balance !== session.chargeBalance || charge.Label !== session.chargeLabel) {
          await clearSession(userId, env.SESSION_KV);
          await ctx.editMessageText('This bill changed. Nothing was saved. Use /pay to review the current balance.');
          return;
        }
        const links = tenancies.find(row => row.id === tenancyId)?.fields.Tenant;
        if (links?.length !== 1 || !/^rec[a-zA-Z0-9_-]+$/.test(links[0]!)) throw Error('Invalid tenant link');
        const tenants = await boundedRead(ctx, () => airtable.fetchAll(TABLES.TENANTS, TenantSchema, {
          fields: ['Name'], filterByFormula: `RECORD_ID() = "${links[0]}"`,
        }));
        linkedName = tenants.find(row => row.id === links[0])?.fields.Name;
        if (links[0] !== session.tenantId || linkedName !== session.tenantName ||
            tenancies.find(row => row.id === tenancyId)?.fields.Label !== session.tenancyLabel) {
          await clearSession(userId, env.SESSION_KV);
          await ctx.editMessageText('The linked renter or agreement changed. Nothing was saved. Review it with /pay.');
          return;
        }
        if (!linkedName || !fitsSave(ctx, 1, 0)) throw Error('Cannot verify payment');
      } catch (error) {
        logAirtableFailure('pay', 'verify payment', error);
        await ctx.reply('Could not verify this payment. Nothing was saved. Check Airtable or try Confirm again.');
        return;
      }
    }

    // Only one tap per operation gets past this, even when two arrive at once.
    if (!(await claimSave(ctx, env, opId, 'pay', PAY_SAVING))) return;
    await setSession(userId, { ...session, step: 'saving' }, env.SESSION_KV);

    const namePart = linkedName ?? session.tenancyLabel?.split(' ').slice(1).join(' ')
      ?? session.tenancyLabel
      ?? '';
    const label = `${namePart} ${session.date} ${formatAUD(session.amount)}`;
    let record;
    try {
      record = await airtable.create(
        TABLES.PAYMENTS,
        PaymentSchema,
        {
          Label: label,
          Charge: [session.chargeId],
          Amount: session.amount,
          'Paid Date': session.date,
          Method: session.method,
          Notes: `Recorded via payment-bot on ${new Date().toLocaleString()}`,
        },
      );
    } catch (e) {
      logAirtableFailure('pay', 'create Payments', e);
      const status = httpStatusOf(e);
      // Only an explicit Airtable rejection is definitive. A timeout or unreadable body can follow a commit.
      const rejected = e instanceof Error && e.message.startsWith(`Airtable create [${TABLES.PAYMENTS}]: ${status}:`)
        && /^HTTP 4\d\d$/.test(status) && status !== 'HTTP 408';
      const message = rejected
        ? `❌ Failed to save payment: ${status}. Check Worker logs.`
        : `⚠️ Payment status uncertain (${status}). This payment may have been saved.\n\n` +
          `${session.chargeLabel ?? session.chargeId} · ${formatAUD(session.amount)} · ${session.method} · ${session.date}\n\n` +
          'Check Airtable Payments for this receipt. Only retry with /pay if you confirm it is missing.';
      await showPaymentResult(ctx, message);
      await clearSession(userId, env.SESSION_KV);
      return;
    }

    const remaining = Math.max(0, (session.chargeBalance ?? 0) - session.amount);
    const airtableUrl = `https://airtable.com/${env.AIRTABLE_BASE_ID}/${TABLES.PAYMENTS}/${record.id}`;

    await showPaymentResult(ctx,
      `✅ *Payment recorded!*\n\n` +
      `👤 ${escapeTelegramMarkdown(String(session.tenancyLabel))}\n` +
      `🧾 ${escapeTelegramMarkdown(String(session.chargeLabel))}\n` +
      `💰 ${escapeTelegramMarkdown(formatAUD(session.amount))} — ${escapeTelegramMarkdown(session.method)}\n` +
      `📅 ${escapeTelegramMarkdown(session.date)}\n` +
      `📊 Charge outstanding after: *${escapeTelegramMarkdown(formatAUD(remaining))}*\n\n` +
      `🔗 [View in Airtable](${escapeTelegramMarkdownUrl(airtableUrl)})`,
      true,
    );
    await clearSession(userId, env.SESSION_KV);
  });

  bot.callbackQuery('confirm:no', async (ctx) => {
    await ctx.answerCallbackQuery();
    const session = await getSession(ctx.from!.id, env.SESSION_KV);
    if (session.step === 'saving') {
      await ctx.editMessageText(session.flow === 'pay' ? PAY_SAVING : PAY_EXPIRED);
      return;
    }
    // An old payment's Cancel must not clear a move-in or move-out.
    if (session.flow === 'pay') await clearSession(ctx.from!.id, env.SESSION_KV);
    await ctx.editMessageText('❌ Cancelled. Use /pay to start again.');
  });

  bot.on('message:text', async (ctx) => {
    const userId = ctx.from!.id;
    const text = ctx.message.text.trim();
    const session = await getSession(userId, env.SESSION_KV);

    if (await handleMoveInText(ctx, env, session, text)) return;
    if (await handleMoveOutText(ctx, env, session, text)) return;

    if (session.flow === 'pay' && session.step === 'enter_amount') {
      const amount = parsePaymentAmount(text);
      if (amount === null) {
        await ctx.reply(
          '❌ Invalid amount. Use up to two decimal places, like `1650` or `1650.00`',
          { parse_mode: 'Markdown' },
        );
        return;
      }

      await askPaymentMethod(ctx, env, session, amount);
      return;
    }

    if (session.flow === 'pay' && session.step === 'enter_date') {
      const date = parseDate(text);
      if (!date) {
        await ctx.reply(
          '❌ Invalid date. Use `YYYY-MM-DD` or `DD/MM/YYYY`',
          { parse_mode: 'Markdown' },
        );
        return;
      }

      await sendConfirmation(ctx, env, { ...session, flow: 'pay', step: 'confirm', date });
      return;
    }

    await ctx.reply(help, { parse_mode: 'Markdown' });
  });

  return bot;
}

/** Save the session with a new operation ID, then send the confirm screen. */
async function sendConfirmation(
  ctx: Context,
  env: Env,
  session: WizardSession,
): Promise<void> {
  const opId = newOpId();
  await setSession(ctx.from!.id, { ...session, opId }, env.SESSION_KV);
  const keyboard = new InlineKeyboard()
    .text('✅ Confirm', confirmData('confirm:yes', opId))
    .text('❌ Cancel', 'confirm:no');

  await ctx.reply(confirmationText(session), {
    parse_mode: 'Markdown',
    reply_markup: keyboard,
  });
}
