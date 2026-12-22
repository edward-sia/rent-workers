import type { Bot, Context } from 'grammy';
import { effectiveRent, resolveSchedule, hasOverride, nextDueDates } from '@rent/tenancy';
import {
  boundedRead,
  fitsSave,
  ReadDeadlineError,
  saveDuration,
  WEBHOOK_TIMEOUT_MS,
  OTHER_CALLS_ALLOWANCE_MS,
} from './budget';
import { storeFor } from './airtable';
import { claimSave, newOpId } from './confirm';
import { logAirtableFailure, parseDate } from './format';
import { startMoveInForRoom } from './movein';
import {
  canBook,
  linked,
  manualStatus,
  phase,
  portfolioData,
  propertyReview,
  reviewKey,
  roomState,
  selected,
  single,
  suggestCode,
  writeReviewed,
  type Data,
  type Review,
} from './portfolio-data';
import {
  amount,
  back,
  cancel,
  dateLabel,
  home,
  InputError,
  keyboard,
  modes,
  money,
  requireInput,
  type Button,
  type Mode,
  type Panel,
  type PortfolioState,
  type Screen,
} from './portfolio-view';
import { rentReview, selectedBill, tenancyPanel } from './rent-changes';
import { clearSession, getSession, setSession } from './session';
import type { Env, WizardSession } from './types';

const expired = 'This step has expired. Open /portfolio again.';
const savingMessage = (env: Env) => env.rentalStore
  ? 'This save is already in progress or finished. Check the rental records before trying again.'
  : 'This save is already in progress or finished. Check Airtable before trying again.';
const privateOnly = 'Open /portfolio in your private chat with the bot.';
const textScreens: Screen[] = ['name', 'code', 'default', 'date', 'amount', 'reason'];
const editing = (s: PortfolioState) =>
  !!s.draft || ['dates', 'date', 'bills', 'bill', 'change'].includes(s.screen);

export function portfolioEntry(session: WizardSession) {
  if (session.step === 'saving') return 'blocked';
  if (session.flow === 'portfolio' && session.portfolio) return editing(session.portfolio) ? 'resume' : 'home';
  return session.step === 'idle' && session.flow === undefined ? 'home' : 'blocked';
}

const isPrivate = (ctx: Context) => ctx.chat?.type === 'private' && ctx.chat.id === ctx.from?.id;
const noun = (mode: Mode) => (mode === 'By unit' ? 'unit' : mode === 'By room' ? 'room' : 'space');

async function browse(data: Data, s: PortfolioState): Promise<Panel> {
  if (s.screen === 'home') {
    const rooms = await data.rooms();
    const properties = await data.properties();
    const choices: Button[] = properties
      .sort((a, b) => a.fields.Name.localeCompare(b.fields.Name))
      .map(p => {
        const n = rooms.filter(r => r.fields.Property?.[0] === p.id && r.fields.Status !== 'Archived').length;
        const duplicate = properties.some(
          other => other.id !== p.id && other.fields.Name.toLowerCase() === p.fields.Name.toLowerCase(),
        );
        return [
          (duplicate ? p.id.slice(-6) + ' · ' : '') +
            p.fields.Name +
            ' · ' +
            n +
            ' ' +
            noun(p.fields['Rental Mode']) +
            (n === 1 ? '' : 's'),
          'property:' + p.id,
        ];
      });
    return {
      text: 'My Portfolio\n' + (choices.length ? 'Choose a property.' : 'Add your first property.'),
      choices,
      footer: [['＋ Add property', 'addProperty']],
    };
  }
  const p = selected(await data.properties(), s.propertyId);
  const mode = p.fields['Rental Mode'],
    unit = noun(mode);
  if (s.screen === 'property' || s.screen === 'archived') {
    const all = (await data.rooms()).filter(r => r.fields.Property?.[0] === p.id);
    if (mode === 'Entire property' && all.length) {
      requireInput(all.length === 1, 'Check this whole-property rental in Airtable.');
      s.roomId = all[0]!.id;
      s.screen = 'room';
      return browse(data, s);
    }
    const archived = s.screen === 'archived';
    const rooms = all
      .filter(r => (r.fields.Status === 'Archived') === archived)
      .sort((a, b) => a.fields.Code.localeCompare(b.fields.Code));
    const choices: Button[] = [];
    const tenancies = await data.tenancies();
    for (const r of rooms) {
      const leases = linked(tenancies, r.id);
      const active = leases.filter(t => phase(t.fields, data.today) === 'occupied');
      requireInput(active.length <= 1, 'Conflicting room dates. Check Airtable.');
      const current = active[0];
      let detail = roomState(r.fields, leases, data.today);
      if (current && !manualStatus(r.fields)) {
        const renter = selected(await data.renters(), single(current.fields.Tenant));
        const changes = (await data.changes()).filter(c => c.tenancyId === current.id);
        const base = current.fields['Monthly Rent'];
        requireInput(base !== undefined, 'Check the monthly rent in Airtable.');
        detail =
          renter.fields.Name +
          ' · ' +
          money(effectiveRent(Math.round(base * 100), resolveSchedule(changes), data.today)) +
          '/mo';
      }
      if (leases.some(t => phase(t.fields, data.today) === 'upcoming')) detail += ' · Reserved';
      choices.push([
        r.fields.Code + ' · ' + detail,
        (current && !manualStatus(r.fields) ? 'current:' + current.id + ':' : 'room:') + r.id,
      ]);
    }
    const footer: Button[] = archived
      ? [back('property')]
      : [
          ['＋ Add ' + unit, 'addRoom'],
          ['Edit property', 'rename'],
        ];
    if (!archived && all.some(r => r.fields.Status === 'Archived'))
      footer.push(['Archived ' + unit + 's', 'archived']);
    if (!archived) footer.push(home);
    return {
      text:
        p.fields.Name +
        '\n' +
        (archived ? 'Archived' : mode) +
        (rooms.length ? '' : ' · No ' + unit + 's yet.'),
      choices,
      footer,
    };
  }
  if (['room', 'settings', 'former'].includes(s.screen)) {
    const { r, leases } = await data.room(s);
    const state = roomState(r.fields, leases, data.today);
    const text =
      p.fields.Name +
      ' · ' +
      r.fields.Code +
      '\n' +
      state +
      '\nDefault rent · ' +
      (r.fields['Default Rent'] === undefined
        ? 'Unset'
        : money(Math.round(r.fields['Default Rent'] * 100)) + '/month');
    const choices: Button[] = [];
    if (s.screen === 'former') {
      for (const t of leases
        .filter(x => phase(x.fields, data.today) === 'former')
        .sort((a, b) => b.fields['Start Date']!.localeCompare(a.fields['Start Date']!))) {
        const who = selected(await data.renters(), single(t.fields.Tenant)).fields.Name;
        choices.push([
          who +
            ' · ' +
            phase(t.fields, data.today) +
            ' · ' +
            t.fields['Start Date'] +
            (t.fields['End Date'] ? ' – ' + t.fields['End Date'] : ''),
          'lease:' + t.id,
        ]);
      }
      return { text, choices, footer: [back('room')] };
    }
    if (s.screen === 'settings') {
      choices.push(['Edit code', 'codeEdit'], ['Edit default rent', 'defaultEdit']);
      if (
        mode !== 'Entire property' &&
        state === 'Vacant' &&
        leases.every(t => phase(t.fields, data.today) === 'former')
      )
        choices.push(['Archive ' + unit, 'archive']);
      return { text, choices, footer: [back('room')] };
    }
    if (state === 'Archived') choices.push(['Restore ' + unit, 'restore']);
    else {
      if (canBook(r.fields, leases)) choices.push(['Move tenant in', 'movein']);
      choices.push(['Room settings', 'settings']);
    }
    for (const t of leases.filter(x => phase(x.fields, data.today) !== 'former')) {
      choices.push([phase(t.fields, data.today) + ' · ' + t.fields['Start Date'], 'lease:' + t.id]);
    }
    if (leases.some(t => phase(t.fields, data.today) === 'former'))
      choices.push(['Former tenancies', 'former']);
    if (mode === 'Entire property') choices.push(['Edit property', 'rename']);
    return { text, choices, footer: [mode === 'Entire property' ? home : back('property')] };
  }
  return tenancyPanel(data, s);
}

function parent(s: PortfolioState): Screen {
  if (s.draft?.kind === 'rent' || ['dates', 'bills', 'bill', 'change'].includes(s.screen)) return 'lease';
  if (s.draft?.kind === 'addProperty') return 'home';
  if (s.draft?.kind === 'addRoom' || s.draft?.kind === 'rename') return 'property';
  return 'room';
}
function firstInput(s: PortfolioState): Screen {
  switch (s.draft!.kind) {
    case 'addProperty':
    case 'rename':
      return 'name';
    case 'addRoom':
    case 'code':
      return 'code';
    case 'default':
      return 'default';
    case 'rent':
      return s.draft!.intent!.type === 'Cancel' ? 'change' : s.draft!.intent!.chargeId ? 'bill' : 'dates';
    default:
      return 'room';
  }
}
async function prompt(data: Data, s: PortfolioState): Promise<Panel> {
  const d = s.draft!;
  const footer: Button[] = [['‹ Back', 'cancel'], cancel];
  switch (s.screen) {
    case 'name':
      return {
        text: 'What property name or address do you use?',
        choices: d.name ? [[d.name, 'keepName']] : [],
        footer,
      };
    case 'mode':
      return {
        text: d.name + '\nHow do you rent it?',
        choices: modes.map((m): Button => [m, 'mode:' + m]),
        footer: [back('name'), cancel],
      };
    case 'code': {
      const existing = d.kind === 'addProperty' ? undefined : selected(await data.properties(), s.propertyId);
      const name = existing?.fields.Name ?? d.name!;
      const mode = existing?.fields['Rental Mode'] ?? d.mode!;
      const code = d.code ?? suggestCode(name, mode, await data.rooms(), existing?.id);
      return {
        text: name + '\nEnter a unique ' + noun(mode) + ' code without spaces.',
        choices: d.kind === 'code' ? [] : [['Use ' + code, 'useCode:' + code]],
        footer: existing ? footer : [back('mode'), cancel],
      };
    }
    case 'default':
      return {
        text: 'Default monthly rent in AUD? This suggestion applies only to future tenancies.',
        choices: d.cents ? [[money(d.cents), 'keepDefault']] : [],
        footer: d.kind === 'default' ? footer : [back('code'), cancel],
      };
    case 'date':
      return {
        text: 'Enter a regular due date (DD/MM/YYYY or YYYY-MM-DD).',
        footer: [back('dates'), cancel],
      };
    case 'amount':
      return {
        text:
          (d.intent!.chargeId ? 'Replacement total for this one bill' : 'New monthly rent') +
          ' · ' +
          dateLabel(d.intent!.effectiveDate) +
          '\nEnter the amount in AUD.',
        choices: d.intent!.newCents ? [[money(d.intent!.newCents), 'keepAmount']] : [],
        footer: [back(d.intent!.chargeId ? 'bill' : 'dates'), cancel],
      };
    case 'reason':
      return {
        text: d.intent!.chargeId ? 'Why are you adjusting this bill?' : 'Reason for this change?',
        choices: [
          ...(d.intent!.reason ? [[d.intent!.reason, 'keepReason'] as Button] : []),
          ...(d.intent!.chargeId ? [] : [['Skip', 'skip'] as Button]),
        ],
        footer: [back(d.intent!.type === 'Restore' ? 'bill' : 'amount'), cancel],
      };
    default:
      throw Error('Invalid prompt');
  }
}
const reviewFor = (data: Data, s: PortfolioState) =>
  s.draft?.kind === 'rent' ? rentReview(data, s) : propertyReview(data, s);
function reviewPanel(s: PortfolioState, review: Review): Panel {
  const key = reviewKey(review);
  const changed = s.review !== undefined && s.review !== key;
  if (changed) s.page = 0;
  s.review = key;
  const footer: Button[] = [[review.confirm, 'confirm']];
  if (review.duplicate) footer.push(['View existing properties', 'home']);
  if (!['archive', 'restore'].includes(s.draft!.kind)) footer.push(['Edit', 'edit']);
  footer.push(cancel);
  return {
    text: (changed ? 'The details changed. Review again.\n' : '') + review.title,
    lines: review.lines,
    footer,
  };
}
async function panel(data: Data, s: PortfolioState): Promise<Panel> {
  if (s.screen === 'review') return reviewPanel(s, await reviewFor(data, s));
  if (textScreens.includes(s.screen) || s.screen === 'mode') return prompt(data, s);
  return browse(data, s);
}

function acceptText(s: PortfolioState, raw: string): Screen {
  const text = raw.trim();
  requireInput(
    text.length > 0 && text.length <= 180 && !/[\r\n]/.test(text),
    'Use a single line of up to 180 characters.',
  );
  const d = s.draft!;
  switch (s.screen) {
    case 'name':
      d.name = text;
      return d.kind === 'rename' ? 'review' : 'mode';
    case 'code':
      requireInput(!/\s/.test(text) && text.length <= 36, 'Use a short code without spaces.');
      d.code = text;
      return d.kind === 'code' ? 'review' : 'default';
    case 'default':
      d.cents = amount(text);
      return 'review';
    case 'date': {
      const date = parseDate(text);
      requireInput(date, 'Enter a date in DD/MM/YYYY or YYYY-MM-DD format.');
      if (d.intent?.type !== 'Ongoing' || d.intent.effectiveDate !== date)
        d.intent = { type: 'Ongoing', effectiveDate: date };
      return 'amount';
    }
    case 'amount':
      d.intent!.newCents = amount(text);
      return 'reason';
    case 'reason':
      d.intent!.reason = text;
      return 'review';
    default:
      throw new InputError('Choose a button or open /portfolio.');
  }
}

async function navigate(data: Data, s: PortfolioState, action: string): Promise<Screen> {
  const [cmd, arg, id] = action.split(':');
  const old = s.draft;
  if (cmd === 'edit') {
    s.review = undefined;
    return firstInput(s);
  }
  if (cmd === 'cancel') {
    const target = parent(s);
    delete s.draft;
    delete s.review;
    return target;
  }
  if (cmd === 'keepName') return old!.kind === 'rename' ? 'review' : 'mode';
  if (cmd === 'keepDefault' || cmd === 'keepReason') return 'review';
  if (cmd === 'keepAmount') return 'reason';
  if (cmd === 'skip') {
    delete old!.intent!.reason;
    return 'review';
  }
  if (cmd === 'mode' && arg) {
    old!.mode = arg as Mode;
    return arg === 'Entire property' ? 'code' : 'review';
  }
  if (cmd === 'useCode') return acceptText(s, action.slice(8));
  if (cmd === 'addProperty' || cmd === 'rename') {
    s.draft = { kind: cmd };
    return 'name';
  }
  if (cmd === 'codeEdit') {
    s.draft = { kind: 'code' };
    return 'code';
  }
  if (cmd === 'defaultEdit') {
    s.draft = { kind: 'default' };
    return 'default';
  }
  if (cmd === 'archive' || cmd === 'restore') {
    s.draft = { kind: cmd };
    return 'review';
  }
  if (cmd === 'date') {
    s.draft ??= { kind: 'rent' };
    return 'date';
  }
  if (cmd === 'ongoing' || cmd === 'cancelRate') {
    if (cmd === 'ongoing' && old?.intent?.type === 'Ongoing' && old.intent.effectiveDate === arg)
      return 'amount';
    s.draft = {
      kind: 'rent',
      intent: { type: cmd === 'ongoing' ? 'Ongoing' : 'Cancel', effectiveDate: arg! },
    };
    return cmd === 'ongoing' ? 'amount' : 'review';
  }
  if (cmd === 'one' || cmd === 'restoreBill') {
    const { snapshot } = await data.tenancy(s);
    const bill = selectedBill(snapshot, s.chargeId!, data.today);
    if (old?.intent?.chargeId === bill.id && old?.intent?.type === (cmd === 'one' ? 'One-off' : 'Restore'))
      return cmd === 'one' ? 'amount' : 'reason';
    s.draft = {
      kind: 'rent',
      intent: { type: cmd === 'one' ? 'One-off' : 'Restore', chargeId: bill.id, effectiveDate: bill.due! },
    };
    return cmd === 'one' ? 'amount' : 'reason';
  }
  // Every navigation token came from the current server-side button list.
  if (!['name', 'mode', 'code', 'amount', 'dates', 'bill', 'change'].includes(cmd!)) {
    delete s.draft;
    delete s.review;
  }
  if (cmd === 'home') {
    delete s.propertyId;
    delete s.roomId;
    delete s.tenancyId;
  }
  if (cmd === 'property' || cmd === 'archived') {
    if (arg) s.propertyId = arg;
    delete s.roomId;
    delete s.tenancyId;
  }
  if (cmd === 'room') {
    if (arg) s.roomId = arg;
    delete s.tenancyId;
  }
  if (cmd === 'current') {
    s.roomId = id;
    s.tenancyId = arg;
    return 'lease';
  }
  if (cmd === 'lease' && arg) s.tenancyId = arg;
  if (cmd === 'change' && arg) s.effectiveDate = arg;
  if (cmd === 'bill' && arg) {
    s.chargeId = arg;
    const { snapshot } = await data.tenancy(s);
    const bill = selectedBill(snapshot, arg!, data.today);
    if (!hasOverride(snapshot.changes, bill.id)) {
      s.draft = { kind: 'rent', intent: { type: 'One-off', chargeId: bill.id, effectiveDate: bill.due! } };
      return 'amount';
    }
  }
  return cmd as Screen;
}

async function show(ctx: Context, env: Env, s: PortfolioState, view: Panel, opId?: string) {
  s.nonce = newOpId();
  s.lastUpdate = ctx.update.update_id;
  const { text, reply_markup } = keyboard(view, s);
  const msg =
    ctx.callbackQuery && !textScreens.includes(s.screen)
      ? await ctx.editMessageText(text, { reply_markup })
      : await ctx.reply(text, { reply_markup });
  s.promptId = typeof msg === 'object' ? msg.message_id : ctx.callbackQuery?.message?.message_id;
  await setSession(
    ctx.from!.id,
    { flow: 'portfolio', step: 'portfolio', privateChatId: ctx.chat!.id, portfolio: s, opId },
    env.SESSION_KV,
  );
}

async function confirm(ctx: Context, env: Env, session: WizardSession, s: PortfolioState, data: Data) {
  requireInput(s.screen === 'review' && session.opId && s.review, expired);
  const review = await boundedRead(ctx, () => reviewFor(data, s));
  const current = reviewKey(review);
  if (current !== s.review) return show(ctx, env, s, reviewPanel(s, review), newOpId());
  const creates = review.steps.filter(x => x.method === 'POST').length;
  requireInput(
    saveDuration(creates, review.steps.length - creates) <= WEBHOOK_TIMEOUT_MS - OTHER_CALLS_ALLOWANCE_MS,
    'This change needs too many writes for one confirmation. Nothing was saved. Review the affected bills manually in Airtable.',
  );
  requireInput(
    fitsSave(ctx, creates, review.steps.length - creates),
    'Too little time to save this safely. Nothing was written. Try again or check the records in Airtable.',
  );
  if (!(await claimSave(ctx, env, session.opId, 'portfolio', savingMessage(env)))) return;
  await setSession(ctx.from!.id, { ...session, step: 'saving' }, env.SESSION_KV);
  const savedAt = Date.now();
  const result = await writeReviewed(review, { operationId: session.opId, expected: s.review, current }, data.local);
  // KV limits writes to the same key. Space the receipt or cleanup after saving.
  const wait = 1050 - (Date.now() - savedAt);
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  if (!result.ok) {
    await clearSession(ctx.from!.id, env.SESSION_KV);
    await ctx.reply(result.message);
    return;
  }
  const d = s.draft!;
  const buttons: Button[] = [];
  if (d.kind === 'addProperty') {
    s.propertyId = result.done[0];
    s.roomId = result.done[1];
  }
  if (d.kind === 'addRoom') s.roomId = result.done[0];
  if (d.kind === 'addRoom' || (d.kind === 'addProperty' && s.roomId))
    buttons.push(['Move tenant in', 'movein']);
  if ((d.kind === 'addProperty' || d.kind === 'addRoom') && d.mode !== 'Entire property') {
    const unit = noun(d.mode!);
    buttons.push([s.roomId ? '＋ Add another ' + unit : '＋ Add ' + unit, 'addRoom']);
  }
  if (d.kind === 'rent') buttons.push(['View tenancy', 'lease']);
  buttons.push(['Finish · View property', 'property']);
  const receipt = ['Saved · ' + review.title.replace(/\?$/, ''), ...review.lines].join('\n');
  s.screen = 'saved';
  s.page = 0;
  delete s.draft;
  delete s.review;
  // Replace saving directly. An interrupted acknowledgement leaves the guard in place.
  await show(ctx, env, s, {
    text: receipt.length <= 3500 ? receipt : 'Saved. Open the property to review the updated records.',
    choices: buttons,
    footer: [home],
  });
}

function fresh(): PortfolioState {
  return { screen: 'home', nonce: '', page: 0, buttons: [], lastUpdate: 0 };
}
export function portfolioEnabled(env: Env) {
  return env.PORTFOLIO_ENABLED === 'true' && (!!env.rentalStore || (!!env.PROPERTIES_TABLE_ID && !!env.RENT_CHANGES_TABLE_ID));
}

async function interact(ctx: Context, env: Env, session: WizardSession, kind: 'open' | 'tap' | 'text') {
  const callback = ctx.callbackQuery;
  if (!isPrivate(ctx)) {
    if (callback) await ctx.answerCallbackQuery({ text: privateOnly });
    else if (ctx.chat) await ctx.reply(privateOnly);
    return;
  }
  if (!portfolioEnabled(env)) {
    if (callback) await ctx.answerCallbackQuery({ text: expired });
    else await ctx.reply('Portfolio management is unavailable.');
    return;
  }
  if (session.step === 'saving') {
    if (callback) await ctx.answerCallbackQuery({ text: savingMessage(env) });
    else await ctx.reply(savingMessage(env));
    return;
  }
  const existing = session.flow === 'portfolio' ? session.portfolio : undefined;
  const entry = kind === 'open' ? portfolioEntry(session) : 'resume';
  if (entry === 'blocked') {
    await ctx.reply('Finish the current task or use /cancel before opening /portfolio.');
    return;
  }
  const s = existing && entry === 'resume' ? structuredClone(existing) : fresh();
  let action: string | undefined;
  if (kind === 'tap') {
    const match = /^pf:([0-9a-f]{12}):(\d+)$/.exec(callback?.data ?? '');
    if (
      match &&
      existing &&
      match[1] === s.nonce &&
      ctx.update.update_id > s.lastUpdate &&
      callback?.message?.message_id === s.promptId
    )
      action = s.buttons[Number(match[2])];
    await ctx.answerCallbackQuery(action ? undefined : { text: expired });
    if (!action) return;
  }
  try {
    const data = portfolioData(storeFor(ctx, env), !!env.rentalStore);
    const previous = s.review;

    if (kind === 'text') {
      const msg = ctx.message!;
      if (
        !existing ||
        !textScreens.includes(s.screen) ||
        ctx.update.update_id <= s.lastUpdate ||
        (s.promptId !== undefined && msg.message_id <= s.promptId) ||
        (msg.reply_to_message && msg.reply_to_message.message_id !== s.promptId)
      ) {
        await ctx.reply('Use the current buttons or open /portfolio.');
        return;
      }
      const enteringDate = s.screen === 'date';
      s.screen = acceptText(s, msg.text!);
      if (enteringDate) {
        const { snapshot: t } = await boundedRead(ctx, () => data.tenancy(s));
        const date = s.draft!.intent!.effectiveDate;
        requireInput(
          date >= data.today && nextDueDates(t.start, t.end, t.dueDay, date, 1)[0] === date,
          'Choose a regular due date today or later within this agreement.',
        );
      }
      s.page = 0;
    }
    if (action === 'movein') return await startMoveInForRoom(ctx, env, s.roomId!);
    if (action === 'confirm') return await confirm(ctx, env, session, s, data);
    if (action === 'next' || action === 'prev') s.page += action === 'next' ? 1 : -1;
    else if (action) {
      s.page = 0;
      if (action === 'addRoom') {
        const p = selected(await boundedRead(ctx, data.properties), s.propertyId);
        s.roomId = undefined;
        s.tenancyId = undefined;
        s.draft = { kind: 'addRoom', mode: p.fields['Rental Mode'] };
        s.screen = 'code';
      } else s.screen = await boundedRead(ctx, () => navigate(data, s, action!));
    }
    const view = await boundedRead(ctx, () => panel(data, s));
    const op =
      s.screen === 'review' ? (previous === s.review && session.opId ? session.opId : newOpId()) : undefined;
    await show(ctx, env, s, view, op);
  } catch (error) {
    if (error instanceof InputError || error instanceof ReadDeadlineError) {
      await ctx.reply(env.rentalStore ? error.message.replaceAll('Airtable', 'the rental records') : error.message);
      return;
    }
    logAirtableFailure('portfolio', 'handle request', error);
    await ctx.reply(
      env.rentalStore ? 'Could not complete this step. Check your rental records before retrying. Open /portfolio to continue.' :
      'Could not complete this step. If you confirmed a save, check Airtable before retrying. Open /portfolio to continue.',
    );
  }
}

// Guard the user-keyed KV session before legacy commands or picker buttons can replace it.
// Help and reminders never consume wizard input. The private restriction follows /movein.
export function registerPortfolio(bot: Bot, env: Env) {
  bot.use(async (ctx, next) => {
    const text = ctx.message?.text ?? '';
    const command = text.match(/^\/(\w+)(?:@\w+)?(?:\s|$)/)?.[1]?.toLowerCase();
    const pf = ctx.callbackQuery?.data?.startsWith('pf:');
    if (ctx.hasCommand(['help', 'start', 'reminder'])) return next();
    const session = await getSession(ctx.from!.id, env.SESSION_KV);
    const reject = async (message: string) => {
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: message });
      else if (ctx.chat) await ctx.reply(message);
    };
    if (
      session.flow === 'portfolio' &&
      portfolioEntry(session) === 'home' &&
      ctx.hasCommand(['pay', 'movein', 'moveout'])
    )
      return next();
    if (session.privateChatId !== undefined && (!isPrivate(ctx) || ctx.chat!.id !== session.privateChatId))
      return reject(privateOnly);
    if (pf) return interact(ctx, env, session, 'tap');
    if (ctx.hasCommand('portfolio')) return interact(ctx, env, session, 'open');
    const starter =
      command === 'pay' ||
      command === 'movein' ||
      command === 'moveout' ||
      /^(tenancy:|mi:r:)/.test(ctx.callbackQuery?.data ?? '');
    if (session.step === 'saving' && (starter || command === 'cancel')) return reject(savingMessage(env));
    if (session.flow === 'portfolio') {
      if (ctx.hasCommand('cancel')) {
        await clearSession(ctx.from!.id, env.SESSION_KV);
        await ctx.reply(
          'Unfinished input cancelled. Previously saved records are unchanged. Open /portfolio to return.',
        );
        return;
      }
      if (starter && portfolioEntry(session) === 'home') return next();
      if (starter || text.trimStart().startsWith('/'))
        return reject('Finish this task or use /cancel first.');
      if (ctx.callbackQuery) return reject(expired);
      if (ctx.message?.text) return interact(ctx, env, session, 'text');
      return;
    }
    if (
      session.privateChatId !== undefined &&
      ctx.callbackQuery &&
      !ctx.callbackQuery.data?.startsWith('mi:')
    )
      return reject(expired);
    if (
      session.privateChatId !== undefined &&
      (starter || (text.trimStart().startsWith('/') && !ctx.hasCommand('cancel')))
    )
      return reject('Finish this move-in or use /cancel first.');
    return next();
  });
}
