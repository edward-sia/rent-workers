import { DurableObject } from 'cloudflare:workers';
import type { Backend, Command } from '@rent/database/selection';

type Claim = { token: string; uncertain: boolean };
type State = {
  generation: number;
  backend: Backend;
  release: string;
  deployment?: string;
  dataset?: string;
  paused: boolean;
  opened: number;
  claims: Partial<Record<'bot' | 'billing', Claim>>;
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
    pending: state.paused ? active.map((c) => c.token) : [],
  };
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
      sql.exec(
        'CREATE TABLE IF NOT EXISTS updates(id INTEGER PRIMARY KEY, declined INTEGER NOT NULL DEFAULT 0)',
      );
      const [row] = sql.exec<{ state: string }>('SELECT state FROM selection WHERE id=1');
      const state: State = row ? JSON.parse(row.state) : empty();
      const save = () => sql.exec('INSERT OR REPLACE INTO selection VALUES(1,?)', JSON.stringify(state));
      const { action, generation, release, backend, role, token, update } = input;
      if (action === 'status') return status(state);
      const previous = state.backend;
      const busy = Object.keys(state.claims).length > 0;
      if (action === 'notified') {
        if (update === undefined) throw Error('Missing update');
        sql.exec('UPDATE updates SET declined=0 WHERE id=?', update);
        return status(state);
      }
      if (action === 'begin') {
        if (role === 'bot') {
          if (update === undefined || !Number.isSafeInteger(update) || update < 0)
            throw Error('Invalid update');
          const [seen] = sql.exec<{ declined: number }>('SELECT declined FROM updates WHERE id=?', update);
          if (seen)
            return seen.declined
              ? { ...status(state), declined: true }
              : { ...status(state), duplicate: true };
          if (state.paused && input.notifyWhenPaused) {
            sql.exec('INSERT INTO updates VALUES(?,1)', update);
            return { ...status(state), declined: true };
          }
          sql.exec('INSERT INTO updates(id) VALUES(?)', update);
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
        const ticket = crypto.randomUUID();
        state.claims[role] = { token: ticket, uncertain: false };
        save();
        return { ...status(state), token: ticket };
      }
      if (action === 'finish' || action === 'resolve') {
        const key = (['bot', 'billing'] as const).find((k) => token && state.claims[k]?.token === token);
        if (!key) throw Error('Unknown operation');
        if (action === 'finish') {
          if (state.claims[key]!.uncertain) throw Error('Needs inspection');
          if (input.uncertain) {
            state.claims[key]!.uncertain = true;
            state.paused = true;
          } else delete state.claims[key];
          save();
          return status(state);
        }
        if (!state.paused || generation !== state.generation) throw Error('Inspect while paused');
        delete state.claims[key];
      } else {
        if (
          !input.dataset ||
          (state.generation &&
            input.dataset !== state.dataset &&
            !(action === 'complete' && state.backend === 'airtable') &&
            action !== 'reserve')
        )
          throw Error('Dataset change blocked');
        if (generation !== state.generation || !release) throw Error('Stale control');
        if (state.deployment && action !== 'complete' && action !== 'reserve') throw Error('Deploying');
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
          case 'select':
            if (!state.generation || !state.paused || busy || (backend !== 'airtable' && backend !== 'd1'))
              throw Error('Selection blocked');
            state.generation++;
            state.backend = backend;
            state.release = release;
            break;
          case 'resume':
            if (!state.paused || busy || release !== state.release) throw Error('Resume blocked');
            state.paused = false;
            state.opened = Math.floor(Date.now() / 1000);
            break;
          default:
            throw Error('Unknown control');
        }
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
