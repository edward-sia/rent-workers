# charge-generator

Production uses the D1 journal. [Continuous staging](../docs/staging-cicd.md) uses the fictional D1 pair in `src/fictional.ts` in each Worker. Keep staging billing manual and staging records fictional. Treat Airtable setup and switch instructions below as historical references for offline tests only.

Cloudflare Worker that creates monthly rent charge records in D1 and notifies Discord.

## What It Does

Runs on the 15th of each month at midnight UTC and generates rent charges for the following month across all active tenancies. A sequential rerun skips an existing tenancy and period. Concurrent writers can still race.

Manual `/run` requests are protected by a bearer token.

## Flow

```
Cron fires on the 15th
  -> Fetch active tenancies from Airtable
  -> Read Charges and, when configured, Rent Changes
  -> Skip already-covered tenancies
  -> Skip tenancies whose due date is outside Start Date..End Date
  -> Price missing charges at their due dates and create them
  -> Post Discord summary
  -> Log counts/errors to Cloudflare
```

## Architecture

```mermaid
flowchart TD
    CRON["CF Cron: 0 0 15 * *"] --> WORKER["charge-generator Worker"]
    RUN["GET /run + Bearer RUN_TOKEN"] --> WORKER
    WORKER --> AUTH["requireBearer()"]
    WORKER --> GEN["generateCharges()"]
    GEN --> PREVIEW["previewGeneration()"]
    PREVIEW --> STORE["RentalStore"]
    GEN -->|Issue each planned bill| STORE
    STORE --> ADAPTER["@rent/database-airtable"]
    ADAPTER --> CLIENT["@rent/airtable-client"]
    CLIENT --> TEN["Airtable Tenancies"]
    CLIENT --> CHG["Airtable Charges"]
    CLIENT --> RATES["Rent Changes when configured"]
    PREVIEW --> DUE["resolveDueDate()"]
    GEN --> DISCORD["notifyDiscord()"]
```

The scheduled and manual handlers use one store per run. The internal [preview](../packages/database/src/generation.ts) calculates next month's bills from the supplied UTC time without creating charges or notifying Discord. The existing `/run` endpoint still **writes** charges. The preview adds no endpoint, lock or scheduling change.

## Airtable Schema

| Table | ID |
|---|---|
| Tenancies | `tblvVmo12VikITRH6` |
| Charges | `tblNCw6ZxspNxiKCu` |
| Rent Changes | Environment-specific `RENT_CHANGES_TABLE_ID` after adoption |

Tenancy fields read: `Label`, `Monthly Rent`, `Start Date`, `End Date`, `Due Day`.

Charge fields written:

| Field | Value |
|---|---|
| `Label` | `{tenancy label} {YYYY-MM} Rent` |
| `Tenancy` | linked tenancy record ID |
| `Type` | `Rent` |
| `Period` | `YYYY-MM` |
| `Due Date` | `Due Day`, then `Start Date` day, capped at 28 |
| `Amount` | applicable rate on the due date, starting from tenancy `Monthly Rent` |

A tenancy is skipped when that due date is before `Start Date` or after `End Date`. The Discord summary lists it as `tenancy <id>` in its own "⏭ Skipped: outside tenancy dates" field. That field appears only when at least one tenancy was skipped this way. Both dates are inclusive. A missing `Start Date` or `End Date` means no limit on that side.

## Dated rent and adoption

With `RENT_CHANGES_TABLE_ID` unset, the legacy reader uses Monthly Rent and checks only next month's Period. Configure the verified table separately in each adopted environment **before enabling rent edits**. Keep it configured when disabling edits or rolling back. Both cron and authenticated manual runs use this reader.

The [offline walkthrough](../docs/runbook.md#automated-portfolio-walkthrough) exercises the scheduled handler against the records created through Telegram. Run it from the repository root with `npm run test:walkthrough`.

The adopted reader also checks Frequency when present and reads paginated charge links, types, periods and dates across the base, plus the seven decision fields and creation metadata. Check page counts, runtime and legacy data before adoption. The wider read catches bills a period filter would miss and verifies links to earlier one-off adjustments.

The latest decision for each effective date sets or removes that boundary. A January run can therefore apply February's new rate. A one-off never changes another bill. The generator leaves issued charges, including part-month first rent, untouched. A periodless bond cannot suppress rent. A legacy Bond with a period can share a month with Rent if its ownership is unambiguous and both months fall strictly before the target. This exception applies only to the dated reader. New bonds remain periodless. No monthly baseline, payment or formula is rewritten.

A valid rent period and due month may differ when both are earlier than the month being generated. For example, a June bill due on 31 May cannot cover the following January. Leave it untouched. If either month reaches January or later, stop that tenancy for review. Invalid dates, duplicate periods and invalid decision links still block generation.

An unreadable history or an unlinked possible rent bill stops the run before creates. A tenancy with ambiguous periods, missing bill types, invalid links, conflicting timestamps or an invalid baseline is flagged for manual review. Inspect the Discord error summary even after an HTTP success. Reconcile earlier partial saves and verify the relevant Airtable records before rerunning. Avoid concurrent manual runs and edits.

## Environment Variables / Secrets

| Name | How to set | Description |
|---|---|---|
| `RENT_CHANGES_TABLE_ID` | Optional Wrangler string variable in each environment | Verified Rent Changes table ID. Omit only for legacy bases. |
| `AIRTABLE_TOKEN` | `wrangler secret put AIRTABLE_TOKEN` | PAT with `data.records:read` and `data.records:write` |
| `AIRTABLE_BASE_ID` | `wrangler secret put AIRTABLE_BASE_ID` | Airtable base ID, for example `app6He8xRaUzNBTDl` |
| `DISCORD_WEBHOOK_URL` | `wrangler secret put DISCORD_WEBHOOK_URL` | Discord channel webhook URL |
| `RUN_TOKEN` | `wrangler secret put RUN_TOKEN` | High-entropy bearer token for `/run`; use `openssl rand -hex 32` |

## Setup

```bash
npm install
npx wrangler secret put AIRTABLE_TOKEN
npx wrangler secret put AIRTABLE_BASE_ID
npx wrangler secret put DISCORD_WEBHOOK_URL
npx wrangler secret put RUN_TOKEN
npm run deploy
```

## Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Local dev with scheduled-test support |
| `npm run deploy` | Deploy to Cloudflare |
| `npm run deploy -- --env=""` | Deploy production explicitly |
| [Staging workflow](../docs/staging-cicd.md) | Deploy the reviewed pair together |
| `npm run cf-typegen` | Regenerate Worker binding types |
| `npm run typecheck` | Type-check this worker |
| `npm run build` | Wrangler deploy dry-run |
| `npm run build -- --env=""` | Wrangler deploy dry-run against production config explicitly |
| `npm run build -- --env staging` | Wrangler deploy dry-run against staging config |

From the repo root:

```bash
npm run test -- charge-generator
```

## Manual Trigger

Before calling `/run`, confirm in Worker logs that no automatic or manual job is still running. Check Airtable for charges already issued for the target period. If the status is unclear, wait and investigate. Overlapping runs can both create rent for the same tenancy. A missing Discord message alone does not mean generation failed.

```bash
curl -H "Authorization: Bearer $RUN_TOKEN" \
  https://charge-generator.<your-subdomain>.workers.dev/run
```

The current production hostname is protected by Cloudflare Access, which runs before the Worker. Include both the Access service-token headers and the Worker bearer token:

```bash
curl \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Authorization: Bearer $RUN_TOKEN" \
  https://charge-generator.<your-subdomain>.workers.dev/run
```

Test the Access headers against `/health` first; it should return `200` before you trigger `/run`.

Production auth layers are intentionally separate:

- Cloudflare Access email `Allow` policy lets an approved human browser reach the Worker.
- Cloudflare Access service-token `Service Auth` policy lets CI and scripted calls reach the Worker.
- `RUN_TOKEN` lets a request that already reached the Worker execute the mutating `/run` job.

Returns `Done — check Discord` on success and `401` when the bearer is missing, too short, or incorrect.

## Health Check

`GET /health` returns a non-mutating JSON payload for staging smoke tests:

```json
{"ok":true,"service":"charge-generator"}
```

## Staging

The `staging` Wrangler environment deploys as `charge-generator-staging` and points `AIRTABLE_BASE_ID` at `appzRYFa1yW5pQDEW`.

Staging secrets are set separately:

```bash
npx wrangler secret put AIRTABLE_TOKEN --env staging
npx wrangler secret put DISCORD_WEBHOOK_URL --env staging
npx wrangler secret put RUN_TOKEN --env staging
```

## Notification and Log Privacy

Discord summaries and Cloudflare logs are intentionally minimized. They include the period, the created, already-existed, outside-dates and error counts, status codes, and stable Airtable record IDs such as tenancy or charge IDs. They do not include tenant labels, rent amounts, or raw upstream response bodies.

## Testing

During a [staging trial](../docs/runbook.md#staging-database-switch), the manual and scheduled handlers in [staging.ts](src/staging.ts) share one billing slot. Keep Discord and scheduled `waitUntil` work inside that slot. A failed read releases it. An uncertain bill blocks switching even if later bills succeed. For interrupted runs, [verify the whole invocation ended](../docs/runbook.md#inspect-an-interrupted-operation) and reconcile existing bills before retrying. Preserve the legacy C03 expected failure and manual-run precaution outside trials.

`billing-race.test.ts` exercises overlapping cron and manual runs plus sequential retries after a failed Discord notification. See the [offline regression matrix](../docs/regression-coverage.md).

Unit tests cover:

- `src/discord.ts`
- `src/auth.ts`

Integration tests run inside `@cloudflare/vitest-pool-workers` and cover:

- scheduled and manual generation with legacy and dated rates
- replacement, cancellation, sequential reruns and ambiguous history
- idempotency and skipped tenancies
- partial Airtable create failures
- Discord webhook failure being non-fatal
- Airtable read retry behavior
- `/health` smoke endpoint
- `/run` bearer auth

Known test-tooling note: the current Workers Vitest pool dependency falls back to its bundled `workerd` compatibility date during tests. The production Wrangler dry-run still uses the worker's configured `compatibility_date`.

## Files

```
src/
  index.ts     -- Worker entrypoint and route/cron wiring
  charges.ts   -- charge-generation orchestration (due dates and charge shape come from @rent/tenancy)
  discord.ts   -- Discord summary notification
  auth.ts      -- /run bearer auth
test/
  *.test.ts
  integration/*.test.ts
wrangler.jsonc
tsconfig.json
```

The [matched generator scenarios](../payment-worker/test/integration/portfolio-scenarios.ts) compare two January runs per branch, including charge ownership, amounts and Discord summaries. Run `npm run test:parity` from the repository root. See [measurement limits](../docs/rental-parity.md).

[Guarded production builds](../docs/production-cicd.md#closed-production-builds) are separate from the default Airtable release. Scheduled and manual runs share the billing claim until Discord completes. Keep the complete job inside the claim. Preserve the 15th at 00:00 UTC on the fixed builds and disable cron on the emergency stop. The [journal build](../docs/production-cicd.md#manual-d1-cutover) blocks scheduled and manual writes until separate billing approval. The archive build still requires confirmation from the external receiver. Inspect uncertain outcomes before rerunning. Run `npm test -- production-cutover.test independent-recovery` from the repository root.
