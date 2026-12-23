import { createD1Store, initialReads } from '@rent/database-d1';
import {
  admission,
  type Staging,
  type Admission,
  type Status,
  type VerifiedReads,
} from '@rent/database/selection';
import type { Update } from 'grammy/types';

import { requireWebhookSecret } from './auth';
import { botUsername, createBot } from './bot';
import { portfolioEntry } from './portfolio';
import { ReminderTiming } from './reminder-timing';
import { melbourneDateISO } from './format';
import { getSession, sessionsFor, type SessionStore, buttonPrefix, tagButton } from './session';
import type { Env } from './types';

type Config = Env & { RENT_DB?: D1Database };
function expiredMessage(message: NonNullable<Update['message']>, opened: number) {
  return message.date <= opened || (message.reply_to_message && message.reply_to_message.date <= opened);
}

function sessionPreview(kv: SessionStore) {
  const pending = new Map<string, string | null>();
  const preview = {
    ...kv,
    async get(key: string) {
      const value = await kv.get(key);
      pending.set(key, value);
      return value;
    },
  };
  const consume: SessionStore = {
    get(key) {
      const value = pending.get(key);
      pending.delete(key);
      return value === undefined ? kv.get(key) : Promise.resolve(value);
    },
    put(key, value, options) {
      pending.delete(key);
      return kv.put(key, value, options);
    },
    delete(key) {
      pending.delete(key);
      return kv.delete(key);
    },
  };
  return { preview, consume };
}

function commandForBot(message: Update['message'], username: string) {
  const entity = message?.entities?.find((e) => e.type === 'bot_command' && e.offset === 0);
  if (!entity) return;
  const match = message?.text?.slice(0, entity.length).match(/^(\/\w+)(?:@(\w+))?$/);
  if (match?.[2] && match[2].toLowerCase() !== username.toLowerCase()) return;
  return match?.[1];
}

async function firstReads(update: Update, env: Config, generation: number, command?: string) {
  const { message, callback_query: callback } = update;
  const prefix = buttonPrefix(generation) + 'charge:';
  const charge = callback?.data?.startsWith(prefix) ? callback.data.slice(prefix.length) : undefined;
  if (!charge && command !== '/pay' && command !== '/portfolio') return [];
  const session = await getSession(Number(env.AUTHORIZED_USER_ID), sessionsFor(env.SESSION_KV, generation));
  if (session.step === 'saving') return [];
  if (
    session.privateChatId !== undefined &&
    (session.flow !== 'portfolio' || message?.chat.id !== session.privateChatId)
  )
    return [];
  if (charge)
    return session.flow === 'pay' && session.step === 'select_charge' ? initialReads.charge(charge) : [];
  const entry = portfolioEntry(session);
  if (command === '/pay') {
    if (session.flow === 'portfolio' && entry !== 'home') return [];
    return initialReads.tenants(melbourneDateISO());
  }
  return env.PORTFOLIO_ENABLED === 'true' &&
    message?.chat.type === 'private' &&
    message.chat.id === message.from?.id &&
    entry === 'home'
    ? initialReads.portfolio()
    : [];
}

async function dispatch(
  update: Update,
  env: Config,
  ticket: Status,
  trackStore: Env['trackStore'],
  started: number,
  verified?: VerifiedReads,
  reminder?: ReminderTiming,
  store = createD1Store,
) {
  const { generation, backend, opened } = ticket;
  const rentalStore = backend === 'd1' ? () => store(env.RENT_DB!, melbourneDateISO(), verified) : undefined;
  const bot = createBot(
    { ...env, generation, rentalStore, trackStore, SESSION_KV: sessionsFor(env.SESSION_KV, generation) },
    started,
    reminder,
  );
  bot.api.config.use((prev, method, payload, signal) => {
    const keyboard = 'reply_markup' in payload && payload.reply_markup;
    if (keyboard && 'inline_keyboard' in keyboard) {
      for (const button of keyboard.inline_keyboard.flat())
        if ('callback_data' in button) button.callback_data = tagButton(generation, button.callback_data);
    }
    return prev(method, payload, signal);
  });
  const callback = update.callback_query;
  const expired = 'Session expired. Start again with a fresh command.';
  if (callback) {
    if (!callback.data?.startsWith(buttonPrefix(generation))) {
      await bot.api.answerCallbackQuery(callback.id, { text: expired });
      return;
    }
    callback.data = callback.data.slice(buttonPrefix(generation).length);
  }
  if (update.message && expiredMessage(update.message, opened)) {
    await bot.api.sendMessage(update.message.chat.id, expired);
    return;
  }
  await bot.handleUpdate(update);
}

export async function guardedBot(
  request: Request,
  env: Config,
  started: number,
  owner: Admission | Staging,
  store = createD1Store,
) {
  if (request.method !== 'POST') return new Response('payment-bot is running');
  const denied = requireWebhookSecret(request, env.TELEGRAM_WEBHOOK_SECRET);
  if (denied) return denied;
  const update = await request.json<Update>();
  const actor = update.callback_query?.from ?? update.message?.from;
  if (!actor || String(actor.id) !== env.AUTHORIZED_USER_ID) return new Response('OK');
  const { preview, consume } = sessionPreview(env.SESSION_KV);
  let reminder: ReminderTiming | undefined;
  await admission(
    owner,
    'bot',
    (ticket, track, verified) =>
      dispatch(update, { ...env, SESSION_KV: consume }, ticket, track, started, verified, reminder, store),
    update.update_id,
    async (notice) => {
      const api = createBot(env).api;
      const text = {
        paused: 'Staging is paused. This request was not processed. Start again after maintenance.',
        restart:
          'This request could not be completed. Nothing was saved. Start again when available' +
          (update.message?.text?.startsWith('/pay') ? ' with /pay.' : '.'),
        inspect:
          'The save may have completed. Check receipts and rental records before retrying. No automatic retry was made.',
      }[notice];
      const chat = update.message?.chat ?? update.callback_query?.message?.chat;
      if (chat) await api.sendMessage(chat.id, text);
      else if (update.callback_query) await api.answerCallbackQuery(update.callback_query.id, { text });
    },
    async ({ generation, opened }) => {
      if (update.message && expiredMessage(update.message, opened)) return { queries: [] };
      const command = commandForBot(update.message, botUsername(env));
      if (command === '/reminder') {
        reminder = new ReminderTiming();
        return {
          queries: initialReads.reminder(),
          onComplete: (success) => reminder?.finishD1Read(success),
        };
      }
      const queries = await firstReads(update, { ...env, SESSION_KV: preview }, generation, command);
      return { queries };
    },
  );
  return new Response('OK');
}
