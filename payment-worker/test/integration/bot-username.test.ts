import { expect, it } from 'vitest';
import type { Update } from 'grammy/types';
import { createBot } from '../../src/bot';
import { messageUpdate, testEnv, USER_ID } from './helpers';

it.each([
  ['ChwqueudciBot', '/cancel@ChwqueudciBot', true],
  ['ChwqueudciBot', '/cancel@payment_bot', false],
  ['ChwqueudciBot', '/cancel', true],
  [undefined, '/cancel@Payment_Bot', true],
  [undefined, '/cancel@ChwqueudciBot', false],
] as const)('bot %s handles %s only when addressed to it', async (username, command, cancel) => {
  const config = { ...testEnv, TELEGRAM_BOT_USERNAME: username };
  const bot = createBot(config);
  bot.api.config.use(async () => ({ ok: true, result: { message_id: 1 } } as never));
  const key = 'session:' + USER_ID;
  const session = JSON.stringify({ flow: 'pay', step: 'select_charge' });
  await testEnv.SESSION_KV.put(key, session);
  await bot.handleUpdate(messageUpdate(1, command) as Update);
  expect(await testEnv.SESSION_KV.get(key)).toBe(cancel ? null : session);
});
