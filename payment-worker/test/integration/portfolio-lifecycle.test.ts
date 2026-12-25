import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { localRental } from './local-rental';
import { walkthrough, useWalkthroughClock } from './portfolio-lifecycle-fixture';
import { generateJanuary, januaryCases, steps, through } from './portfolio-scenarios';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Telegram portfolio walkthrough', () => {
  let t: ReturnType<typeof walkthrough>;
  beforeEach(async () => {
    useWalkthroughClock();
    t = walkthrough(await localRental());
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
});
