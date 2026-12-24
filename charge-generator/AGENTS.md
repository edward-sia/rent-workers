# Cloudflare Workers

Production uses the D1 journal. [Continuous staging](../docs/staging-cicd.md) uses the fictional D1 pair in `src/fictional.ts` in each Worker. Keep staging billing manual and staging records fictional. Treat Airtable setup and switch instructions below as historical references for offline tests only.

STOP. Cloudflare Workers APIs, Wrangler config, and platform limits change over time. Retrieve current Cloudflare documentation before changing Workers runtime behavior, bindings, compatibility flags, limits, or Wrangler commands.

## Current Worker Shape

C03 is an explicit Vitest expected failure until overlapping runs are coordinated. Keep setup, routing and charge-content checks outside `it.fails`. Keep the simultaneous billing test independent of the sequential rerun. Exercise the real scheduled and authenticated manual handlers with intercepted I/O. See the [regression matrix](../docs/regression-coverage.md).

`charge-generator` is a TypeScript Cloudflare Worker.

| File | Responsibility |
|---|---|
| `src/index.ts` | Worker entrypoint: scheduled handler and `/run` fetch route |
| `src/charges.ts` | Charge-generation orchestration |
| `@rent/tenancy` | Pure due-date resolver and rent charge builder (shared package) |
| `src/discord.ts` | Discord summary webhook |
| `src/auth.ts` | `/run` bearer-token guard |

Tenancies whose resolved due date falls before `Start Date` or after `End Date` are skipped (`isWithinTenancy` in `@rent/tenancy`). A missing bound means no limit on that side.

Keep the optional `RENT_CHANGES_TABLE_ID` reader active once an environment has dated decisions, including during a management rollback. Use `@rent/tenancy` for rate resolution and linked tenancy IDs and periods for coverage checks. Preserve issued bills. With the binding unset, keep the legacy period query. See the worker README for validation and adoption limits.

Run the root `npm run test:walkthrough` when changing pricing or generation. It passes the records created by the Telegram flow to the scheduled handler and runs each January scenario twice.

Use the generation target month as the boundary for `validateBillPeriod`. Apply `isHistoricalBond` after checking ownership. Keep duplicate rent and linked-decision checks even for older bills.

Use one `RentalStore` per invocation. `previewGeneration` reads the monthly snapshot and has no write or notification capability. `generateCharges` issues each planned bill through `generateRent` and sends the summary. Keep Airtable queries in `@rent/database-airtable` and HTTP handling in `@rent/airtable-client`.

Discord notifications and Cloudflare logs must stay minimized: use counts, status codes, and stable Airtable record IDs, not tenant labels, rent amounts, or raw upstream response bodies.

## Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Local development |
| `npm run deploy` | Deploy to Cloudflare |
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

`/run` requires `RUN_TOKEN`:

```bash
npx wrangler secret put RUN_TOKEN
```

Manual runs must include:

```bash
Authorization: Bearer <RUN_TOKEN>
```

## Docs Discipline

When changing behavior, config, secrets, file layout, commands, or operational steps, update this file and the relevant README in the same phase/commit series. Do not defer obvious documentation drift to the final documentation sweep.

## Product Docs

- Workers: https://developers.cloudflare.com/workers/
- Wrangler: https://developers.cloudflare.com/workers/wrangler/
- Errors: https://developers.cloudflare.com/workers/observability/errors/

For limits and quotas, retrieve the relevant product `/platform/limits/` page.

During a [staging trial](../docs/runbook.md#staging-database-switch), the manual and scheduled handlers in [staging.ts](src/staging.ts) share one billing slot. Keep Discord and scheduled `waitUntil` work inside that slot. A failed read releases it. An uncertain bill blocks switching even if later bills succeed. For interrupted runs, [verify the whole invocation ended](../docs/runbook.md#inspect-an-interrupted-operation) and reconcile existing bills before retrying. Preserve the legacy C03 expected failure and manual-run precaution outside trials.

The [matched generator scenarios](../payment-worker/test/integration/portfolio-scenarios.ts) compare two January runs per branch, including charge ownership, amounts and Discord summaries. Run `npm run test:parity` from the repository root. See [measurement limits](../docs/rental-parity.md).

[Guarded production builds](../docs/production-cicd.md#closed-production-builds) are separate from the default Airtable release. Scheduled and manual runs share the billing claim until Discord completes. Keep the complete job inside the claim. Preserve the 15th at 00:00 UTC on the fixed builds and disable cron on the emergency stop. The [journal build](../docs/production-cicd.md#manual-d1-cutover) blocks scheduled and manual writes until separate billing approval. The archive build still requires confirmation from the external receiver. Inspect uncertain outcomes before rerunning. Run `npm test -- production-cutover.test independent-recovery` from the repository root.
