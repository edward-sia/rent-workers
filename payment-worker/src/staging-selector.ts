import { DurableObject } from 'cloudflare:workers';
import type { Backend, Command, Control, Operation, Role } from '@rent/database/selection';

type Claim = { token: string; startedAt: number; update?: number; operation?: Operation; uncertain: boolean };
type State = {
  generation: number;
  backend: Backend;
  release: string;
  deployment?: string;
  dataset?: string;
  paused: boolean;
  opened: number;
  claims: Partial<Record<Role, Claim>>;
  history: {
    at: number;
    operator: string;
    action: string;
    from: Backend;
    to: Backend;
    generation: number;
    outcome: string;
  }[];
};

const empty = (): State => ({
  generation: 0,
  backend: 'airtable',
  release: '',
  paused: true,
  opened: 0,
  claims: {},
  history: [],
});

function status(state: State) {
  const { claims, ...route } = state;
  const active = Object.values(claims);
  return {
    ...route,
    active: active.length,
    uncertain: active.filter((c) => c.uncertain).length,
    pending: state.paused
      ? Object.entries(claims).map(([role, { token, startedAt, operation, uncertain }]) => ({
          role,
          token,
          startedAt,
          operation: operation ?? (role === 'billing' ? 'billing' : 'request'),
          uncertain,
        }))
      : [],
  };
}

function changeRoute(state: State, input: Control & { dataset?: string }) {
  const { action, generation, release } = input;
  const busy = Object.keys(state.claims).length > 0;
  if (
    !input.dataset ||
    (state.generation &&
      input.dataset !== state.dataset &&
      !(action === 'complete' && state.backend === 'airtable') &&
      action !== 'reserve')
  )
    throw Error('Dataset change blocked');
  if (generation !== state.generation || !release) throw Error('Stale control');
  if (state.deployment && !['complete', 'reserve', 'recover-airtable'].includes(action))
    throw Error('Deploying');
  switch (action) {
    case 'reserve':
      if (
        !state.paused ||
        !state.generation ||
        busy ||
        (input.replace
          ? state.deployment !== input.replace
          : state.deployment && state.deployment !== release)
      )
        throw Error('Cannot deploy');
      state.deployment = release;
      break;
    case 'recover-airtable':
      if (
        !state.paused ||
        busy ||
        state.backend !== 'd1' ||
        !input.inspected ||
        !state.deployment ||
        state.deployment !== release ||
        input.deployment !== release
      )
        throw Error('Recovery blocked');
      state.backend = 'airtable';
      state.generation++;
      state.release = release;
      delete state.deployment;
      break;
    case 'complete':
      if (!state.paused || state.deployment !== release || busy) throw Error('Unexpected deployment');
      state.release = release;
      state.dataset = input.dataset;
      delete state.deployment;
      break;
    case 'init':
      if (state.generation) throw Error('Already initialized');
      state.dataset = input.dataset;
      state.generation = 1;
      state.release = release;
      break;
    case 'pause':
      if (!state.generation || state.paused) throw Error('Not running');
      state.paused = true;
      break;
    case 'select': {
      const { backend } = input;
      if (!state.generation || !state.paused || busy || (backend !== 'airtable' && backend !== 'd1'))
        throw Error('Selection blocked');
      state.generation++;
      state.backend = backend;
      state.release = release;
      break;
    }
    case 'resume':
      if (!state.paused || busy || release !== state.release) throw Error('Resume blocked');
      state.paused = false;
      state.opened = Math.floor(Date.now() / 1000);
      break;
    default:
      throw Error('Unknown control');
  }
}

export class StagingSelector extends DurableObject {
  async command(input: Command) {
    try {
      return this.apply(input);
    } catch {
      return null;
    }
  }

  private apply(input: Command) {
    const storage = this.ctx.storage;
    const sql = storage.sql;
    return storage.transactionSync(() => {
      sql.exec('CREATE TABLE IF NOT EXISTS selection(id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS updates(id INTEGER PRIMARY KEY, notice TEXT)');
      const [row] = sql.exec<{ state: string }>('SELECT state FROM selection WHERE id=1');
      const state: State = row ? JSON.parse(row.state) : empty();
      const save = () => sql.exec('INSERT OR REPLACE INTO selection VALUES(1,?)', JSON.stringify(state));
      const { action } = input;
      if (action === 'status') return status(state);
      const previous = state.backend;
      if (action === 'notified') {
        sql.exec('UPDATE updates SET notice=NULL WHERE id=?', input.update);
        return status(state);
      }
      if (action === 'begin') {
        const { role, update, token, release } = input;
        if (role === 'bot') {
          if (update === undefined || !Number.isSafeInteger(update) || update < 0)
            throw Error('Invalid update');
          const [seen] = sql.exec<{ notice: string | null }>('SELECT notice FROM updates WHERE id=?', update);
          if (seen)
            return seen.notice
              ? { ...status(state), notice: seen.notice }
              : { ...status(state), duplicate: true };
          if (state.claims.bot?.update === update) throw Error('Still running');
          if (state.paused && input.notifyWhenPaused) {
            sql.exec("INSERT INTO updates VALUES(?,'paused')", update);
            return { ...status(state), notice: 'paused' };
          }
        }
        if (
          !state.generation ||
          state.paused ||
          state.release !== release ||
          state.dataset !== input.dataset ||
          (role !== 'bot' && role !== 'billing')
        )
          throw Error('Closed');
        if (state.claims[role]) throw Error('Busy');
        const ticket = token ?? crypto.randomUUID();
        state.claims[role] = { token: ticket, startedAt: Date.now(), update, uncertain: false };
        save();
        return { ...status(state), token: ticket };
      }
      if (action === 'finish' || action === 'resolve' || action === 'writing') {
        const { token } = input;
        const key = (['bot', 'billing'] as const).find((k) => token && state.claims[k]?.token === token);
        if (!key) throw Error('Unknown operation');
        const claim = state.claims[key]!;
        if (action === 'writing') {
          if (!input.operation || claim.uncertain) throw Error('Invalid checkpoint');
          claim.operation = input.operation;
          save();
          return status(state);
        }
        if (action === 'finish') {
          if (claim.uncertain) throw Error('Needs inspection');
          if (claim.update !== undefined)
            sql.exec('INSERT INTO updates VALUES(?,?)', claim.update, input.notice ?? null);
          if (input.uncertain) {
            claim.uncertain = true;
            state.paused = true;
          } else delete state.claims[key];
          save();
          return status(state);
        }
        if (!claim.uncertain || !state.paused || input.generation !== state.generation)
          throw Error('Inspect while paused');
        delete state.claims[key];
      } else {
        changeRoute(state, input);
      }
      state.history.push({
        at: Date.now(),
        operator: 'staging-operator',
        action,
        from: previous,
        to: state.backend,
        generation: state.generation,
        outcome: 'accepted',
      });
      state.history = state.history.slice(-32);
      save();
      return status(state);
    });
  }
}
