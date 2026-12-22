import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { localRental } from './local-rental';
import { walkthrough, useWalkthroughClock } from './portfolio-lifecycle-fixture';
import { generateJanuary, januaryCases, steps, through } from './portfolio-scenarios';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function journey(local: boolean) {
  let t: ReturnType<typeof walkthrough>;
  beforeEach(async () => {
    useWalkthroughClock();
    t = walkthrough(local ? await localRental() : undefined);
  });
  steps.forEach(([title], i) => it(title, () => through(t, i + 1), 30000));
  it.each(januaryCases)(
    'January generation after step $step $outcome',
    async ({ step, amount }) => {
      await through(t, step);
      await generateJanuary(t, amount);
    },
    30000,
  );
}

describe('Telegram portfolio walkthrough', () => journey(false));
describe('Local D1 portfolio walkthrough', () => journey(true));
