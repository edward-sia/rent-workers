# Cloudflare Workers

Production uses the D1 journal. [Continuous staging](../docs/staging-cicd.md) uses the fictional D1 pair in `src/fictional.ts` in each Worker. Keep staging billing manual and staging records fictional. Keep historical adapters in offline comparisons only.

STOP. Cloudflare Workers APIs, Wrangler config, and platform limits change over time. Retrieve current Cloudflare documentation before changing Workers runtime behavior, bindings, compatibility flags, limits, or Wrangler commands.

## Current Worker Shape

C03 runs the scheduled and manual jobs at the same time and expects exactly one bill. D1 enforces this with the tenancy billing revision and the unique rent period. Keep the simultaneous billing test independent of the sequential rerun. Exercise the real scheduled and authenticated manual handlers with intercepted I/O. See the [regression matrix](../docs/regression-coverage.md).

`charge-generator` is a TypeScript Cloudflare Worker.

| File | Responsibility |
|---|---|
| `src/production-journal.ts` | Worker entrypoint: scheduled handler and `/run` fetch route |
| `src/charges.ts` | Charge-generation orchestration |
| `@rent/tenancy` | Pure due-date resolver and rent charge builder (shared package) |
| `src/discord.ts` | Discord summary webhook |
| `src/auth.ts` | `/run` bearer-token guard |

Tenancies whose resolved due date falls before `Start Date` or after `End Date` are skipped (`isWithinTenancy` in `@rent/tenancy`). A missing bound means no limit on that side.

Resolve rent against dated decisions even when portfolio editing is disabled. Preserve issued bills and validate linked periods.

Run the root `npm run test:walkthrough` when changing pricing or generation. It passes the records created by the Telegram flow to the scheduled handler and runs each January scenario twice.

Use the generation target month as the boundary for `validateBillPeriod`. Apply `isHistoricalBond` after checking ownership. Keep duplicate rent and linked-decision checks even for older bills.

Keep D1 access behind the shared rental store. Historical provider code is available only for offline tests.

Discord notifications and Cloudflare logs must stay minimized: use counts, status codes, and stable record IDs, not tenant labels, rent amounts, or raw upstream response bodies.

## Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Local development |
| `npm run typecheck` | TypeScript check for this worker |
| `npm run build` | Wrangler deploy dry-run |
| `npm run cf-typegen` | Generate Worker binding types |

From the repo root:

| Command | Purpose |
|---|---|
| `npm run typecheck` | Type-check all workspaces |
| `npm run test -- charge-generator` | Run this worker's tests |
| `npm run test` | Run all workspace tests |
| `npm run build` | Dry-run builds for deployable workers |
| `npm run build:staging` | Dry-run staging Wrangler environments |
| `npm run build:production` | Dry-run top-level production Wrangler config |

## Secrets

Keep `DISCORD_WEBHOOK_URL` and `RUN_TOKEN` private and separate for each environment. Follow [guarded production releases](../docs/production-cicd.md).

## Docs Discipline

When changing behavior, config, secrets, file layout, commands, or operational steps, update this file and the relevant README in the same phase/commit series. Do not defer obvious documentation drift to the final documentation sweep.

## Product Docs

- Workers: https://developers.cloudflare.com/workers/
- Wrangler: https://developers.cloudflare.com/workers/wrangler/
- Errors: https://developers.cloudflare.com/workers/observability/errors/

For limits and quotas, retrieve the relevant product `/platform/limits/` page.

Staging uses `src/fictional.ts`. Keep the manual bearer check and disable the scheduler.

The [matched generator scenarios](../payment-worker/test/integration/portfolio-scenarios.ts) compare two January runs per branch, including charge ownership, amounts and Discord summaries. Run `npm run test:parity` from the repository root. See [measurement limits](../docs/rental-parity.md).

[Guarded production builds](../docs/production-cicd.md#closed-production-builds) use the journal. Preserve the gate, generation, version checks and recovery evidence. Keep [pending messages](../docs/runbook.md#pending-messages) for review without replay.
