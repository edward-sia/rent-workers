import { DurableObject } from 'cloudflare:workers';
import type { Command, Control, Notice, Operation, Role, RouteState, Status } from '@rent/database/selection';

import type { FixedRelease } from '@rent/database/production-admission';
const roles = ['bot', 'billing'] as const;

type Claim = {
  token: string;
  startedAt: number;
  update?: number;
  operation?: Operation;
  reference?: string;
  uncertain: boolean;
};
type State = RouteState & {
  versions?: Record<Role, string>;
  claims: Partial<Record<Role, Claim>>;
  lastFinished: Partial<Record<Role, string>>;
};

const empty = (): State => ({
  generation: 0,
  backend: 'airtable',
  release: '',
  paused: true,
  opened: 0,
  claims: {},
  lastFinished: {},
  history: [],
});

function status(state: State): Status {
  const { generation, backend, release, dataset, deployment, opened, paused, history, claims } = state;
  const pending: Status['pending'] = [];
  for (const role of roles) {
    const claim = claims[role];
    if (!claim) continue;
    const { token, startedAt, operation, uncertain } = claim;
    pending.push({
      role,
      token,
      startedAt,
      operation: operation ?? (role === 'billing' ? 'billing' : 'request'),
      uncertain,
    });
  }
  return {
    generation,
    backend,
    release,
    dataset,
    deployment,
    opened,
    paused,
    history,
    billingEnabled: state.billingEnabled,
    active: pending.length,
    uncertain: pending.filter((c) => c.uncertain).length,
    pending: paused ? pending : [],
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
  async command(input: Command): Promise<Status | null> {
    try {
      return coordinate(this.ctx.storage, input);
    } catch {
      return null;
    }
  }
}

export function coordinate(storage: DurableObjectStorage, input: Command, fixed?: FixedRelease): Status {
  const sql = storage.sql;
  return storage.transactionSync((): Status => {
    sql.exec('CREATE TABLE IF NOT EXISTS selection(id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS updates(id INTEGER PRIMARY KEY, notice TEXT)');
    const [row] = sql.exec<{ state: string }>('SELECT state FROM selection WHERE id=1');
    const state: State = row ? JSON.parse(row.state) : empty();
    state.lastFinished ??= {};
    const save = () => sql.exec('INSERT OR REPLACE INTO selection VALUES(1,?)', JSON.stringify(state));
    const { action } = input;
    if (action === 'status') return status(state);
    const previous = state.backend;
    if (
      fixed &&
      action === 'begin' &&
      (state.paused ||
        (fixed.journal && input.role === 'billing' && !state.billingEnabled) ||
        state.backend !== fixed.backend ||
        state.release !== input.release ||
        state.dataset !== input.dataset ||
        state.versions?.[input.role] !== fixed.version)
    )
      throw Error('Closed release');
    if (action === 'notified') {
      sql.exec('UPDATE updates SET notice=NULL WHERE id=?', input.update);
      return status(state);
    }
    if (action === 'begin') {
      const { role, update, token, release } = input;
      if (role === 'bot') {
        if (update === undefined || !Number.isSafeInteger(update) || update < 0)
          throw Error('Invalid update');
        const [seen] = sql.exec<{ notice: Notice | null }>('SELECT notice FROM updates WHERE id=?', update);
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
      state.claims[role] = {
        token: ticket,
        startedAt: Date.now(),
        update,
        reference: input.reference,
        uncertain: false,
      };
      save();
      return { ...status(state), token: ticket };
    }
    if (action === 'finish' && input.token && Object.values(state.lastFinished).includes(input.token))
      return status(state);
    if ('token' in input) {
      const role = roles.find((key) => input.token && state.claims[key]?.token === input.token);
      if (!role) throw Error('Unknown operation');
      const claim = state.claims[role]!;
      const recordUpdate = (notice?: Notice) => {
        if (claim.update !== undefined)
          sql.exec('INSERT INTO updates VALUES(?,?)', claim.update, notice ?? null);
      };
      if (input.action === 'writing') {
        if (claim.uncertain || !input.operation) throw Error('Invalid checkpoint');
        claim.operation = input.operation;
        save();
        return status(state);
      }
      if (input.action === 'finish') {
        if (claim.uncertain) throw Error('Needs inspection');
        recordUpdate(input.notice);
        state.lastFinished[role] = input.token;
        if (input.uncertain) {
          claim.uncertain = true;
          state.paused = true;
        } else delete state.claims[role];
        save();
        return status(state);
      }
      if (!state.paused || input.generation !== state.generation) throw Error('Inspect while paused');
      if (input.action === 'confirm-termination') {
        if (
          claim.uncertain ||
          input.role !== role ||
          input.release !== state.release ||
          input.dataset !== state.dataset ||
          !input.terminated ||
          !claim.reference ||
          input.reference !== claim.reference
        )
          throw Error('Unconfirmed termination');
        recordUpdate(claim.operation ? 'inspect' : 'restart');
        claim.uncertain = true;
      } else {
        if (input.action !== 'resolve' || !claim.uncertain) throw Error('Still running');
        delete state.claims[role];
      }
    } else {
      if (input.action === 'enable-billing') {
        if (
          !fixed?.journal ||
          state.paused ||
          state.billingEnabled ||
          state.generation !== input.generation ||
          state.release !== input.release ||
          state.dataset !== input.dataset ||
          Object.keys(state.claims).length ||
          !fixed.versions ||
          !roles.every((role) => state.versions?.[role] === fixed.versions?.[role])
        )
          throw Error('Billing blocked');
        state.billingEnabled = true;
      } else if (!fixed) changeRoute(state, input);
      else if (input.action === 'pause' && input.generation === state.generation) {
        if (state.paused && !Object.keys(state.claims).length) state.generation++;
        state.paused = true;
        state.billingEnabled = false;
      } else if (
        input.action === 'resume' &&
        input.dataset &&
        input.release &&
        fixed.versions &&
        state.paused &&
        input.generation === state.generation &&
        !Object.keys(state.claims).length
      ) {
        state.generation++;
        state.dataset = input.dataset;
        state.release = input.release;
        state.versions = fixed.versions;
        state.billingEnabled = !fixed.journal;
        state.backend = fixed.backend;
        state.opened = Math.floor(Date.now() / 1000);
        state.paused = false;
      } else throw Error('Release blocked');
    }
    state.history.push({
      at: Date.now(),
      operator: fixed ? 'production-operator' : 'staging-operator',
      action: input.action,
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
