import { DurableObject } from 'cloudflare:workers';
import type { Command, Control, Status } from '@rent/database/selection';
import { coordinate, type State } from '../src/gate';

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
      return coordinate(this.ctx.storage, input, { backend: 'airtable', changeRoute });
    } catch {
      return null;
    }
  }
}
