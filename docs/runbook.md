# Runbook

Operational notes for the productionized Workers.

## Rental data access

Production and pre-activation staging use Airtable. Only an approved staging trial can switch stores. Each Telegram update and billing run has its own [rental store](../packages/database/src/store.ts). For a missing record inspect the [adapter's projections and filters](../packages/database-airtable/src/store.ts). For an interrupted operation inspect the [write order and verification checks](../packages/database-airtable/src/writes.ts).

A committed save returns the verified record IDs in order and the affected amounts where representable in whole cents. A changed review is a conflict. A definite rejection before the first save leaves the operation unchanged. An ambiguous response can mean the request committed. A partial result identifies only the verified prefix, so check the next record too. Existing ConfirmLock claims, manual verification and retry limits still apply. The store does not add transaction guarantees across Airtable calls.

**Existing move-in and move-out limitation.** If a request times out or an earlier PATCH may have applied before a later rejection, verify the tenancy end date and room status in Airtable before retrying. The store tracks that uncertainty. The current Telegram messages can still describe a final 4xx response as a rejection even when the first update may have succeeded.

Run `npm test -- store-contract.test.ts` to exercise these contracts offline. The [billing preview](../packages/database/src/generation.ts) uses the scheduled time and performs reads only. The authenticated `/run` route still saves charges and posts a summary.

## Local D1 rehearsal

Run `npm test -- packages/database-d1 store-contract.test.ts d1-recovery.test.ts` and `npm run test:walkthrough`. The [mapping, safety checks and measured budgets](../packages/database-d1/README.md) describe the disposable Vitest database. Run from the repository root without live credentials. The D1 walkthrough injects a fresh store for each update and uses local storage, synthetic records and intercepted Telegram and Discord requests. The Airtable walkthrough remains offline. No environment setup, remote migration or release is needed.

Run `npm test -- bot-username verified-reads local-performance` offline to check [single-statement trial reads](rental-parity.md#verified-reads). A failed dataset check stops dispatch. Reconcile the sealed snapshot before resuming. No binding, migration or activation step is required for the optimization.

A D1 conflict leaves the logical save unapplied. A missing acknowledgement requires checking the saved records before retrying. A D1 reference is an ID, not an Airtable URL. The staging trial uses the same save rules. Do not use the live generator to verify this test path.

## Rental snapshot tools

See [Rental snapshot rehearsal](rental-rehearsal.md) for the local commands, quarantine rules and Airtable-only fields. Only the synthetic tests belong in CI. Do not run the exporter or move staging data during a deployment check. A cleared local rehearsal does not enable a Worker or authorise a cutover.

Use a fresh rehearsal name for schema version 2. Never resume a version 1 import. Verify the four utility fields by property ID and check Bond charges and payment links. The [exporter](../scripts/export-rental-data.ts) excludes [13 deferred fields](rental-rehearsal.md#property-utilities-and-deferred-fields), including `Tenancies.Bond`. Keep the original Airtable base accessible. Stop on unknown fields.

## Offline regression checks

See the [case matrix and baseline](regression-coverage.md) for full verification and known failures. Run `npm test -- financial-parity history-scale billing-race` for receipt precision, replay, long histories and overlapping generation. Keep manual generation separate from cron. If a payment response is lost, verify the receipt before attempting another save.

Run `npm run test:parity` to compare the matched Telegram, ledger and generator cases. See [rental parity and performance](rental-parity.md) for local measurements, the private evidence template and a list of checks that still require hosted testing.

## Automated portfolio walkthrough

Run this from the repository root after installing dependencies with `npm ci`.

```sh
npm run test:walkthrough
npm run test:walkthrough -- -t '09 move out'
```

The first command runs the whole walkthrough. The second runs one numbered case with its prerequisites. The normal `npm test` command discovers the same file in PR checks and in both GitHub deployment workflows. A failing test stops those workflows before their deploy steps. Cloudflare automatic production deployment is disabled. Verify the external settings in the [production guide](production-cicd.md) before merging.

The [suite](../payment-worker/test/integration/portfolio-lifecycle.test.ts) fixes the date at 9 December 2026. Every case starts with a fresh fictional base and local Worker storage. It sends authenticated webhook requests, follows the returned Telegram buttons and checks the writes after every interaction. An unexpected write during browsing, input, review or cancellation fails the case.

| Case | What a passing result establishes |
|---|---|
| 01 Browse | Existing rooms, receipts and history open without writes. |
| 02 Property | Demo Lane appears only after confirmation, with By room selected. |
| 03 Room | DEMO-R1 links to the property. Cancelling a second room preserves the first. |
| 04 Move in | Demo Alex gets a monthly agreement, one $900 December bill, an occupied room and no bond charge. |
| 05 Ongoing rent | January is scheduled at $950. December, the baseline and the room default stay at $900. |
| 06 One-off | December falls to $850 on the same bill. January remains $950. |
| 07 Reverse | Restore returns December to $900. Cancel removes the January increase. All four decisions remain linked. |
| 08 Partial payment | A typed $300 receipt leaves $600 in reminders. The bill is protected against further adjustments. |
| 09 Move out | The room becomes vacant. The ended agreement, receipt and $600 debt remain accessible. |
| 10 Settlement | The full-balance button records $600. The former tenant clears from reminders and the payment picker. |
| 11 Maintenance | Changing default rent, renaming, archiving and restoring preserve financial history. |

The full journey checks the original records after each step and ends with 2 properties, 4 rooms, 5 tenants, 5 tenancies, 16 charges, 6 payments and 4 rent decisions. Three additional cases run the 15 December generator twice on separate copies of the journey. Expect one $950 January bill after the discount, one $900 bill after cancellation, or no January bill after departure. Repeating a run must leave the same bills.

**If a case fails**, start with the earliest failing step named in the error. Later cases replay that step and can fail for the same reason. Compare the expected buttons, record links and writes with the intended behaviour before changing an assertion.

**Limits.** The [fixture](../payment-worker/test/integration/portfolio-lifecycle-fixture.ts) intercepts outbound requests, simulates the specific Airtable filters and rollups used here, and captures Telegram replies and Discord summaries. No service credentials or cleanup are needed. Keep the existing timing, failure and schema checks. Use staging to verify actual Airtable formulas and permissions, the Telegram menu and phone rendering, and deployment configuration. The walkthrough never sends a live message or creates a real bill.

## Telegram portfolio rollout

`/portfolio` is off by default. One authorised Telegram user manages one Airtable base per environment. The command and its move-in handoff require that user's private chat. Existing independent commands retain their audience. Telegram can retain chat history. Review the [V1 rules](superpowers/specs/2026-12-06-personal-property-onboarding-design.md) and [release checklist](superpowers/plans/2026-12-07-personal-property-onboarding.md) before adoption.

### Prepare each base separately

1. Obtain approval for staging changes and test messages. Repeat the approval and backup process separately for production. Snapshot the base, verify restoration and record counts, links, outstanding balances, upcoming bills, reminders and existing menu scopes. Avoid the monthly run window and simultaneous edits.
2. Keep existing records and IDs. Add **Rental Mode** to Properties as a single select with Entire property, By room and By unit. Confirm each existing property's mode with the owner. Add **Archived** to Rooms.Status. Keep Maintenance separate. Verify unique space-free codes including archived rooms, one property per space and one space for each whole-property rental.
3. Create **Rent Changes** with the seven fields below. Check the two Airtable-created reverse links, creation timestamps and field permissions. Never seed changes for existing agreements. Leave Monthly Rent, Health and existing formulas intact.

| Field | Airtable setup |
|---|---|
| Effective Date | Primary date, date only |
| Tenancy | Single link to Tenancies |
| Type | Single select with Ongoing, One-off, Cancel and Restore |
| Previous Amount, New Amount | Two AUD currency fields, two decimal places, full amounts |
| Charge | Single link to Charges for One-off and Restore only |
| Reason | Text, required for One-off and Restore |

4. Review actual monthly baselines, due days, part-month bills, periodless bonds, legacy manual overrides, links, payment rollups and any external billing automation. Resolve ambiguous records before enabling writes. Health and any report reading Monthly Rent still show the original baseline. Effective rent comes from dated history. Check Airtable capacity, pagination and response times with representative data.
5. Run `npm run check:schema` separately per base with its metadata reader, base ID and both table IDs below. With neither table ID the checker covers the original schema. The scheduled check uses its existing base and optional matching repository variables. Never put tokens, exports or detailed schema errors in CI logs.

### Enable in order

Use separate persistent Worker bindings for each environment (the existing Worker secret provisioning path works for these strings). Do not rely on a temporary shell export at deploy time. Verify values survive deployment. The scheduled GitHub schema check reads repository variables independently of Worker bindings.

| Binding | Where to set it |
|---|---|
| RENT_CHANGES_TABLE_ID | Actual Rent Changes table ID on both Workers and for the upgraded schema check |
| PROPERTIES_TABLE_ID | Actual Properties table ID on the payment Worker and for the upgraded schema check |
| PORTFOLIO_ENABLED | Payment Worker only. Leave absent or false until ready, then set the string true |

Deploy compatible code first. Configure the generator to read dated history. Configure both bot table IDs together to enable compatible room and payment checks. Verify generation against known future bills before enabling the command. Each run reads projected charge and history pages, skips existing rent periods and flags ambiguous records. Check the next scheduled run separately. The schedule stays on the 15th at 00:00 UTC. Follow the [staging guard](staging-cicd.md#deployment-flow) before deploying. Both workflows preserve pending Telegram updates. Production needs a separate [GitHub Actions release](production-cicd.md).

**Forward billing check.** Compare the old and new generator against the same staging data and scheduled date with all creates and notifications intercepted. Compare each tenancy link, period, due date, amount, type and label. Stop on differences. A valid period and due month may differ when both precede the generation target. In Telegram both must precede the current Melbourne month. Leave those historical bills and payments unchanged. The same month boundary applies to a legacy Bond carrying a period. For example, a valid August bond may share August with paid rent without blocking January. Keep it in the tenancy records and payment totals. Continue to reject ambiguous current or future coverage, malformed dates, duplicate rent periods and invalid links. Replay generation against the simulated first run and expect zero additional creates.

After separate authorisation, enable management and configure the authorised owner’s private Telegram menu. Match the tested staging shortcuts (`/portfolio`, `/pay`, `/reminder`, `/movein`, `/moveout`, `/cancel`, `/help`, `/start`). Preserve existing commands, languages and other scopes. Save the prior menu for rollback. The Worker does not change the menu. Verify health, webhook authentication, private access and all five conversations on a phone with approved test records. Compare balances, IDs, receipts, scheduling, archiving and existing commands before promoting. Rehearse disabling management. The local emulator and mocked responses cannot establish live API timings, formula refresh or delivery.

### Saving and recovery

A private edit resumes with `/portfolio`. Use Back to correct input or Cancel to discard the unfinished operation. Previously confirmed items remain. Sessions expire one hour after their last KV write. Open a fresh menu after expiry. While saving, wait and inspect Airtable if delivery is uncertain. A stranded saving session may need to expire. Allow for KV propagation and per-key write limits on rapid taps.

The existing per-user confirmation claim protects one operation from duplicate taps. Separate operations, manual edits and cron can still race. Airtable saves are sequential. On a partial or uncertain result stop, compare returned IDs and inspect the live records before trying anything again. A timeout may follow a successful create. Never replay the entire flow automatically.

- If the property exists, open it and add only a verified missing space. Check renter, agreement, first charges and room before restarting an interrupted move-in.
- For a rent edit, inspect the appended decision first, then each listed charge ID, due date, period, amount, payments and balance. Check for missing or duplicate bills. Resolve discrepancies manually before further edits. Restore a conflicting one-off before changing its schedule. Preserve earlier history and receipts.
- For exposure, incorrect bills or lost functionality, set PORTFOLIO_ENABLED to false and remove the menu entry if authorised. This stops new portfolio interactions. Check in-flight saves and existing move-in handoffs separately. Retain both bot mappings and the compatible generator while archived rooms or dated changes exist. Do not roll billing back to baseline-only code. Obtain approval before restoring data.

### Telegram timing limits

The webhook allows 50 seconds. The bot reserves eight seconds for other work and checks elapsed time after fresh reads, before claiming a save. Each create gets one four-second attempt. Reads and patches can take 13 seconds with retries. A rent decision costs one create plus one patch per changed bill and one create per reviewed missing bill. Three patches plus the decision already exceed the 42-second allowance. Split only independent operations. Review oversized changes manually. No automatic queue runs later.

A portfolio tap reads each needed table once per update, plus pagination. Home reads properties and rooms. A tenancy review can also read agreements, renters, history and charges. Receipts add payments. Serial calls are spaced within the update. Other requests can still cause throttling. A configured payment checks the bill, agreement and renter before one create. Move-out can read rooms, properties, agreements and charges before up to two patches. Move-in checks rooms, properties, agreements and renter matches before up to seven creates and one patch.

The longest move-in leaves one second for revalidation under this conservative model. In the simulated clock tests the original maximum used 40.9 seconds of Airtable time. With parallel reads at 450 ms per page over two pages the upgraded path used 41.8 seconds. At 501 ms per page it refused before writing. Measure actual pages and latency on staging. If the largest move-in repeatedly cannot fit, review that case before enabling it. The timeout, retries and hosting remain unchanged.

## Staging database switch

Only use this procedure after [approved activation](staging-cicd.md#deployment-flow). A is the original staging base. B is a reconciled staging D1 database. Switching changes the route for both Workers and leaves records where they were written.

Use HTTPS on the approved staging host. Send the dedicated control token as a Bearer header from a protected client. Keep tokens, status output and claim IDs private. The generator accepts only GET at `/__rental`. Only the bot accepts control POSTs. Public health checks expose no routing information.

| Step | Request to the bot at `/__rental` |
|---|---|
| Inspect | GET. Check backend, generation, release, paused state, active claims and recent control history. Compare the generator's GET response with the bot's identity. |
| Pause | POST `{"action":"pause","generation":1}` using the current generation. Stop user input, imports and edits first. Avoid cron. Check Telegram has no pending updates. |
| Drain | GET until active is zero. Never assume a timeout released a claim. |
| Select | POST `{"action":"select","generation":1,"backend":"d1"}`. Both Workers must verify the same selector, release and manifest. B requires a sealed, intact schema. A successful selection advances the generation and leaves traffic paused. |
| Reopen | Check both identities and the empty queue again. POST `{"action":"resume","generation":2}` with the returned generation. Start a new Telegram command after the next clock second. |
| Return | Pause and drain again, select `airtable` with the current generation and resume with the new one. Confirm B is unchanged and A still has its original records. |

Use the actual generation from GET at each step. After first activation the initial state is paused on A at generation 1. Resume A before the first trial. A switch never registers a webhook. During a pause, the bot acknowledges duplicates and tells the operator to restart new requests after maintenance. It touches no rental data. Failed notices can retry delivery without running the original command. Earlier buttons, old typed replies and repeated update IDs cannot initiate a save on another store.

### Inspect an interrupted operation

A lost selector response triggers cleanup over a fresh connection. Repeating a completion acknowledgement cannot repeat a save. If no write began, Telegram redelivery sends a restart notice. If a write may have started, it asks the user to inspect the records.

Pause the pair and read status. Each pending entry shows the role, operation, start time (`startedAt` in Unix milliseconds), ticket and uncertainty flag. Keep tickets private. If `uncertain` is already true, proceed to inspection. Otherwise treat the operation as running until you can verify it ended.

**Confirm termination only for a stopped invocation.**

1. Find the `rental-invocation` event in the matching staging Worker's [invocation logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/). Match the role, release and start time. Use the same request ID to check the final invocation outcome, including scheduled background work. A timer, a lost connection or the start event alone cannot establish termination. If the log is absent or ambiguous, stay paused.
2. POST the following to the protected bot endpoint. Substitute the current generation, role (`bot` or `billing`), ticket from status and separate reference from the log. The operator verifies termination. The selector checks the identifiers and does not query Cloudflare logs.

```json
{"action":"confirm-termination","generation":2,"role":"bot","token":"<pending-ticket>","reference":"<invocation-reference>","terminated":true}
```

3. Read status again. Only that entry should have changed to uncertain. Confirmation rejects later write checkpoints and keeps the pair paused. It does not release the ticket.

**Inspect before resolving.** Check receipts, bills or other affected records on the original store. For billing, check the entire run. Confirm any outstanding writes have settled. Only then POST `{"action":"resolve","generation":2,"token":"<inspected-ticket>","inspected":true}` with the actual generation and ticket. Check every other entry. Resume separately after the queue drains. Never automatically repeat a save.

### Recover to Airtable during a reserved deployment

Use this only when the deployment has stopped, both Workers serve the reserved revision and D1 cannot be verified. Keep the pair paused. Verify that there are no active or uncertain entries, pending Telegram updates or concurrent deployments. Account for D1-only writes before allowing any retries. If the releases differ, first repair the pair through the [deployment workflow](staging-cicd.md#deployment-flow).

With explicit operator approval, POST `{"action":"recover-airtable","generation":4,"deployment":"<reserved-revision>","inspected":true}` to the protected bot endpoint. Use the values from the current status. Both Workers must agree on the release, selector, dataset and generation. Each checks staging Airtable read access using a query that returns no records. These checks do not prove write access or reconcile data.

Success clears the reservation, selects Airtable and advances the generation, invalidating all previous buttons and sessions. Traffic stays paused. Verify both identities and the new generation before a separate resume. D1 records remain untouched. If a check fails, inspect the current state and preserve the queue.

## Staging deploy failed

The staging deploy workflow is `.github/workflows/deploy-staging.yml`.

Check:

1. GitHub Environment `staging` exists.
2. Environment secrets exist: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `STAGING_TELEGRAM_BOT_TOKEN`, `STAGING_TELEGRAM_WEBHOOK_SECRET`.
3. Environment variables exist: `STAGING_CHARGE_GENERATOR_URL`, `STAGING_PAYMENT_BOT_URL`.
4. Cloudflare staging Worker secrets exist for both Workers. See `docs/staging-cicd.md`.
5. `payment-worker/wrangler.toml` still points staging `SESSION_KV` to `17e24003884e454dbd96d81acc37bf2d`, and declares the `CONFIRM_LOCK` Durable Object binding under `env.staging`.
6. `charge-generator/wrangler.jsonc` and `payment-worker/wrangler.toml` still point staging `AIRTABLE_BASE_ID` to `appzRYFa1yW5pQDEW`.

Local config check:

```bash
npm run build:staging
```

Smoke endpoint check:

```bash
curl https://charge-generator-staging.<subdomain>.workers.dev/health
curl https://payment-bot-staging.<subdomain>.workers.dev/health
```

## Production deploy failed

The production deploy workflow is `.github/workflows/deploy-production.yml`.

Production auth layers:

| Layer | Used by | Failure shape |
|---|---|---|
| Cloudflare Access email `Allow` policy | Browser access for approved humans | Browser gets a Cloudflare login prompt or `403` |
| Cloudflare Access service-token `Service Auth` policy | GitHub smoke tests and `curl` scripts | `curl` receives `302`/HTML before the Worker responds |
| Worker `RUN_TOKEN` bearer check | Manual `/run` charge generation | Worker returns `401 Unauthorized` |

Check:

1. The workflow ran from branch `main`.
2. The manual `confirm` input was exactly `deploy-production`.
3. GitHub Environment `production` exists and the deployment was approved.
4. Environment secrets exist: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `PRODUCTION_TELEGRAM_BOT_TOKEN`, `PRODUCTION_TELEGRAM_WEBHOOK_SECRET`, `PRODUCTION_CF_ACCESS_CLIENT_ID`, `PRODUCTION_CF_ACCESS_CLIENT_SECRET`.
5. Environment variables exist: `PRODUCTION_CHARGE_GENERATOR_URL`, `PRODUCTION_PAYMENT_BOT_URL`.
6. The Cloudflare Access service token is included in the production Access application policies with action `Service Auth`.
7. Cloudflare production Worker secrets exist for both Workers. See `docs/production-cicd.md`.

Local config check:

```bash
npm run build:production
```

Smoke endpoint check:

```bash
curl https://charge-generator.<subdomain>.workers.dev/health
curl https://payment-bot.<subdomain>.workers.dev/health
```

If the smoke test logs show `Expected JSON` with an HTML body or a 302 login response, Cloudflare Access rejected the smoke-test request before it reached the Worker. Confirm `PRODUCTION_CF_ACCESS_CLIENT_ID` and `PRODUCTION_CF_ACCESS_CLIENT_SECRET` are set in the GitHub `production` environment, then confirm the same service token is allowed by the relevant Access application policy with action `Service Auth`.

## charge-generator did not run on the 15th

1. Check Cloudflare dashboard -> `charge-generator` -> Logs.
2. If there is no log entry, verify the cron in `charge-generator/wrangler.jsonc`:
   ```text
   0 0 15 * *
   ```
3. If the cron fired but failed, look for log lines containing `[YYYY-MM] ERRORS:`.
4. Confirm the scheduled job and any manual run have finished. Inspect Airtable Charges for the target period and tenancy IDs. If a job might still be running, wait and check its outcome first. Overlapping jobs can both create the same rent.
5. Only if charges are still missing, rerun manually with the bearer token:
   ```bash
   curl -H "Authorization: Bearer $RUN_TOKEN" \
     https://charge-generator.<subdomain>.workers.dev/run
   ```

Sequential reruns skip existing charges for the same tenancy and period. Check for duplicates after recovery.

The generator also skips a tenancy when the period's due date is before its `Start Date` or after its `End Date`. The Discord summary lists these as `tenancy <id>` under their own "⏭ Skipped: outside tenancy dates" heading. "Already existed" lists only tenancies that already had a charge for the period. The log line counts them as `outside=<n>`. That is expected for a tenancy that has ended or has not started. If a tenancy that should get a charge shows up there, check its `Start Date`, `End Date` and `Due Day`.

## Manual `/run` returns 401

`/run` now fails closed unless the request includes a valid bearer token.

Check:

- `RUN_TOKEN` exists as a Cloudflare Worker secret.
- The token is at least 16 characters.
- The request header is exactly `Authorization: Bearer <token>`.
- If the response is `302` or HTML from `newhaven.cloudflareaccess.com`, Cloudflare Access blocked the request before it reached the Worker. Include valid Access service-token headers or update the Access policy.

Test Cloudflare Access on the non-mutating health endpoint before rerunning charges:

```bash
curl --include \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  https://charge-generator.<subdomain>.workers.dev/health
```

Expected: `200` with `{"ok":true,"service":"charge-generator"}`.

If this still returns `302`:

- Confirm the local shell variables are set; GitHub Environment secrets are not automatically available in your terminal.
- Confirm `CF_ACCESS_CLIENT_ID` is the Access service-token client id, usually ending in `.access`; it is not `RUN_TOKEN` and not a Cloudflare API token.
- In Cloudflare Zero Trust, the Access application for `charge-generator.<subdomain>.workers.dev` must have a policy with action `Service Auth` that includes this service token.
- Do not configure Access to read service tokens from the `Authorization` header for this Worker; the Worker already uses `Authorization: Bearer <RUN_TOKEN>`.

If `/health` returns `200` with the Access headers but `/run` still returns `302`, inspect Cloudflare Access for a separate or more-specific application/path policy covering `/run`. The `/run` Access application/policy must also include the same service token with action `Service Auth`; authorizing only the health endpoint is not enough.

Set or rotate the token:

```bash
cd charge-generator
npx wrangler secret put RUN_TOKEN --env=""
```

Recommended value:

```bash
openssl rand -hex 32
```

Manual run behind Cloudflare Access:

```bash
curl \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Authorization: Bearer $RUN_TOKEN" \
  https://charge-generator.<subdomain>.workers.dev/run
```

## All charges errored

Check the Cloudflare logs for the first Airtable error.

Common causes:

| Symptom | Likely cause | Action |
|---|---|---|
| `HTTP 401` | Airtable PAT expired, revoked, or missing scope | Rotate `AIRTABLE_TOKEN` with `wrangler secret put AIRTABLE_TOKEN` |
| `HTTP 422` | Airtable field/schema mismatch | Compare `packages/airtable-client/src/schemas.ts` with the Airtable base |
| `Airtable schema mismatch` | Field changed type/name or response shape changed | Update the shared schema and worker code together |
| Repeated 5xx/network errors | Airtable transient outage or network issue | Retry later. The client already retries reads (GET) and updates (PATCH) twice. It sends creates (POST) once, so a failed create may still have saved: check for the record before you create it again |

## Airtable schema-check failed

The schema check runs locally via `npm run check:schema` and nightly in GitHub Actions through `.github/workflows/schema-check.yml`.

Check:

1. The workflow or local command has `AIRTABLE_TOKEN` and `AIRTABLE_BASE_ID`.
2. The Airtable PAT can read the base metadata/records needed by `scripts/check-airtable-schema.ts`.
3. GitHub logs and Discord show a short description and the Airtable HTTP status when available. A configuration or network failure has no HTTP status. For drift, run `npm run check:schema` locally with a metadata-readable token to see the affected fields. Keep that detailed output local.

The check covers Tenancies, Charges, Payments, Rooms and Tenants fields. It also checks that Rooms `Status` has the select options `Occupied` and `Vacant`, that Tenancies `Frequency` has the option `Monthly`, and that Charges `Type`, when it is a single select, has the options `Rent` and `Bond`. If someone renames one of those options in Airtable, `/movein` and `/moveout` would fail to write, so this check fails first.

Fix:

1. Update `packages/airtable-client/src/schemas.ts` when code needs the new Airtable shape.
2. Update `scripts/check-airtable-schema.ts` required fields when the intended schema changed.
3. Update any worker code or README that still references the old field name.
4. Run `npm run typecheck`, `npm run test`, and `npm run check:schema` before merging.

## Discord webhook failed

Discord notification failures are non-fatal. Charges may already have been created even when the Discord webhook returns 5xx.

Check:

1. Cloudflare logs for `[Discord] webhook failed`.
2. The Worker secret `DISCORD_WEBHOOK_URL`.
3. The Discord channel webhook still exists.

A failed Discord notification can follow a successful save. Verify completion in Worker logs and check the issued charges before considering a [manual rerun](#charge-generator-did-not-run-on-the-15th).

## Telegram bot returns 401 or stops responding

The payment Worker rejects Telegram webhook POSTs unless Telegram includes the configured secret header.

Check webhook status:

```bash
curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getWebhookInfo"
```

If `last_error_message` shows `401`, the registered Telegram `secret_token` probably does not match the Worker secret.

Set or rotate the Worker secret:

```bash
cd payment-worker
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
```

Re-register the webhook with the same value:

```bash
curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
  -d "url=https://payment-bot.<subdomain>.workers.dev" \
  -d "secret_token=$TELEGRAM_WEBHOOK_SECRET"
```

Then check Cloudflare -> `payment-bot` -> Logs. Repeated 401s from random clients can be ignored unless they come from Telegram after webhook registration.

## `/reminder` fails to load

If a reminder is slow, search the `payment-bot` logs for `reminder_slow`. The command emits one info record on completion when it took at least 4,000 ms. This example shows an Airtable reminder.

```json
{"event":"reminder_slow","outcome":"success","totalMs":6000,"tenanciesMs":300,"chargesMs":500,"telegramMs":5450,"tenanciesRetries":0,"chargesRetries":0}
```

Here Telegram accounted for 5.45 seconds. Compare the **longer** table read with `telegramMs`, since Tenancies and Charges load in parallel. Each table duration includes all pages, retries and backoff. A retry counter counts extra attempts actually started across those pages. On an early failure a parallel read can still be pending when the command finishes; its duration is `null` and its retries are counted through that point. Telegram time includes each awaited send, including any failure reply. For Airtable, total time runs from command-handler entry to completion.

For a D1 trial reminder, `totalMs` starts before the verified query. `d1ReadMs` covers dataset verification and both sets of rental rows together. A 3,500 ms read followed by a 500 ms send reaches the logging threshold. A failed read reports `outcome` as `error` and `telegramMs` as zero. Selector cleanup is excluded.

In Cloudflare Logs for `payment-bot`, search for `reminder_airtable_timeout` at the command time. The Worker emits one warning for each attempt that reaches its deadline, even if the next attempt succeeds. For example:

```json
{"event":"reminder_airtable_timeout","table":"Charges","page":2,"attempt":1,"headersReceived":true}
```

Here the first attempt to read page 2 of Charges timed out after Airtable sent the response headers. A value of `false` means the Worker was still waiting for headers. Both counters start at 1, and each new page starts at attempt 1. A warning on attempt 3 is the last attempt for that page.

Find the `payment-bot` log entry for the command time. A `read Tenancies and Charges: timeout` entry means an Airtable read exceeded its deadline. The bot allows four seconds per attempt, including the response body, and retries the affected page up to twice. If the bot reports failure, it is safe to send `/reminder` again. For an HTTP 403, check the token's read access to both tables.

## `/reminder` output is empty or incorrect

`/reminder` reads Airtable Charges and Tenancies through `@rent/airtable-client`. It includes charges with positive `Balance`, non-`Paid` status, and a `Due Date` that is either before today or from today through the next 14 days.

Output is split into "Pay now" and "Due in next 14 days". Within each section, tenant groups are ordered by their earliest due date, and charge rows within each tenant are also due-date ordered.

Check:

1. The charge has a positive `Balance`.
2. The charge `Status` is `Due`, `Unpaid`, `Partial`, `Overdue`, or blank. `Paid` charges are intentionally hidden.
3. The charge has a valid `Due Date`.
4. The charge has a linked `Tenancy` record, and that tenancy still exists.
5. `AIRTABLE_TOKEN` can read both Charges and Tenancies.

If Airtable field names or status values changed, update `packages/airtable-client/src/schemas.ts`, the schema check script, tests, and this runbook together.

## Recording a full or partial payment

After selecting a charge in `/pay`, tap **Use $1,520.00** (for example) to use the outstanding balance shown, or type the amount received. Both choices ask for the method and date. Only **Confirm** records the payment.

Use a positive amount with at most two decimal places. If you enter `1.005`, the bot asks you to correct it before proceeding.

**Payment status uncertain** means the create request may have committed. The bot makes no second payment request. In Airtable Payments, look for the matching charge link, amount, method and paid date. If present, stop. If the outcome is still unclear, wait and verify again. Only after confirming that the receipt is absent should you manually restart `/pay`. An explicit rejection such as HTTP 422 still reports a failed save.

The button uses the balance shown when you selected the charge. If another payment has come in since then, restart `/pay` to refresh the balance.

### How the payment list is ordered

The picker reads Tenancies and outstanding Charges in parallel. Opening `/pay` costs one additional bulk Charges query, with more requests for extra pages or retries. Selecting a tenant reads charges again so the payment uses fresh data.

Positive balances come first, ordered by the oldest unpaid or partially paid charge across all dates and charge types. Other tenants follow by their next regular rent date, including today in Melbourne, even if that date was prepaid. Missing dates sort last within each group. Ties use the tenant label.

If the Charges read fails, the list still opens with positive balances in label order. Check Worker logs for `sort by outstanding charges` and reopen `/pay` to refresh.

## `/pay` does not list a tenant

`/pay` lists tenancies with no `End Date`, tenancies whose `End Date` is after today, and ended tenancies that still have a positive `Balance`. "Today" here is Airtable's `TODAY()` in the filter formula, not the Melbourne date. A tenant who moved out and still owes money stays in the list until the balance is paid. If a tenancy is missing, check its `End Date` and `Balance` in Airtable.

## `/moveout` and `/movein`: how they work

Both commands only write to Airtable after you tap Confirm. The date buttons, the move-in start-date check and the move-out Vacant decision use the Melbourne date for "today". The `/moveout` tenancy list is different: Airtable filters it with its own `TODAY()`, so near midnight it can be a day off from the Melbourne date. Both reply to errors with an HTTP status and a link, never with the Airtable response body. Worker logs name the failed call and give the same status, for example `[payment-bot] movein failed: create Tenancies: HTTP 422`. Logs never include the response body either.

If tapping Confirm or Cancel replies that the payment, move-out or move-in is "already being saved, or the save has finished", that operation's first Confirm got the save. It is still running, or it stopped partway. Wait a minute, then check Airtable for what was written before you start the command again. Two taps can't both save. The `ConfirmLock` Durable Object gives each confirm screen's save to one tap only.

If Confirm, or a button from an earlier step, replies that the operation "was already saved or has expired" (for `/pay`: "Session expired"), the button belongs to an older screen. Examples are a move-in you cancelled, or a screen from before the bot was last deployed. Nothing was written. Use the newest confirm screen, or start the command again.

If `/movein` shows the confirm screen again with "The charges changed since you saw this screen", the monthly charge run (00:00 UTC on the 15th) happened after the screen was shown. Next month's charge is now added. Nothing was saved. Check the new list and confirm again.

If Confirm sends "Could not start the save. Nothing was written.", the bot couldn't reach its `ConfirmLock` Durable Object. The confirm screen above that message stays as it was. Tap its Confirm again. If it keeps happening, look for `claim Confirm` in the Worker logs.

### `/moveout`

1. `/moveout` lists tenancies with no `End Date` or an `End Date` after Airtable's `TODAY()`.
2. Pick one, then pick the end date: Today, End of this month, or type a date. The end date cannot be before the tenancy `Start Date`.
3. The confirm screen shows the amount owed through the end date and what will happen to the room.
4. If any charge is due after the end date, the confirm screen lists it with its status and a link. The bot does not change these charges. See "Fixing charges due after an end date" below.
5. Confirm sets the tenancy `End Date`. It sets the room `Status` to `Vacant` only when the end date is today or earlier. For a later end date the room stays `Occupied`. When that day comes, set the room to `Vacant` in Airtable yourself.
6. The reply has a "Start new tenant in {room}" button that begins `/movein` with that room chosen.

If the reply says "Move-out may have saved", open the tenancy link and check whether `End Date` is set before you run `/moveout` again. If the reply says the end date saved but the room was not updated, set the room to `Vacant` in Airtable.

### `/movein`

1. `/movein` lists rooms, vacant ones first. Pick a room.
2. Type the tenant name. If a tenant with that exact `Name` exists, choose "Use existing" or "Create new". A new tenant can get notes.
3. Pick the monthly rent (the room's `Default Rent` button or a typed amount) and the start date (Today, 1st of next month, or typed). A start date more than 60 days in the past is rejected.
4. Pick how the first payment works:
   - **Regular monthly from start date.** The first charge is the full rent, due on the start date. Later charges fall due on the same day each month (day 28 at most).
   - **Part month, then monthly on the 1st.** The first charge is the prorated amount for the rest of the start month (rent x 12 / 365 per day, or an amount you type), due on the start date. Later charges are due on the 1st. This option is not shown when the start date is the 1st.
5. Set the bond. Tap the suggestion (one month of rent), type a different amount, or tap **No bond**. The bond becomes a Charges record with `Type` = `Bond`, due on the start date, so it shows in `/reminder` and is paid with `/pay`.
6. The confirm screen lists the tenant, tenancy label (`{Room code} {Tenant name}`), due day, every charge and the bond. It warns if the room is already `Occupied`.
7. Confirm creates the first charge and, when the bot runs on or after the 15th (UTC), next month's charge as well. Before the 15th the charge generator creates next month's charge on its run.

Bond refunds and deductions at move-out are not in the bot. Record them in Airtable by hand.

Cost on the Airtable free plan: a move-in uses about 5 to 8 API calls (one more with a bond) and a move-out about 4. A full staging test run is about 30 calls.

## Finishing a half-done move-in

Confirm writes records in this order, with no rollback:

1. Tenants (skipped when you reused an existing tenant)
2. Tenancies
3. Charges (one write per rent charge)
4. Rooms: `Status` set to `Occupied`
5. The Bond charge, when there is a bond

If a write fails, the bot replies "Move-in not finished". The reply lists the finished steps with links and lists the steps still to do. To finish:

1. Open each link and confirm those records look right.
2. For each step still to do, create the record in Airtable by hand: the Tenancy (with `Room`, `Tenant`, `Start Date`, `Due Day`, `Monthly Rent`, `Frequency` = `Monthly`), then the Charges (`Tenancy`, `Type` = `Rent`, `Period`, `Due Date`, `Amount`, label `{tenancy label} {YYYY-MM} Rent`), then the room `Status`, then the Bond charge (`Tenancy`, `Type` = `Bond`, `Due Date` = start date, `Amount`, label `{tenancy label} Bond`, and leave `Period` empty).
3. Do not create a charge that already exists. The charge generator skips a period that already has a charge for the tenancy.

A failure with HTTP 4xx means that step did not save. A reply that says "This step may have saved" (a 5xx, a timeout, or an unreadable response) means Airtable may have applied the write anyway. Open that table first and look for the record before you redo the step. The Airtable client sends each create (POST) once and does not retry it. The record may still exist from that one attempt. Create it by hand only if it is not there. If you do find a duplicate, delete it by hand.

If only the bond step failed with HTTP 422, the Charges `Type` field probably has no `Bond` option. Add the option in Airtable, then create the Bond charge by hand. The schema check reports a missing `Bond` option.

If the reply says "Move-in not saved ... Nothing was changed", the very first write failed with a 4xx. Worker logs show which table and status. Check that table's fields in Airtable, then run `/movein` again.

## Fixing charges due after an end date

When a tenant moves out before the generator's already-created charges are due, those charges stay in Airtable. The `/moveout` confirm screen lists them as "Charges due after the end date". The bot does not edit or delete charges, so fix them by hand.

For each charge listed:

1. Open it with the link on the confirm screen.
2. If the tenant should not pay it, delete the charge, or reduce its `Amount` when the tenant owes part of that month (for example a part month at the end of the tenancy).
3. If a Payment is already linked to the charge, leave the charge and decide with the tenant whether to refund or move the payment.

The charge generator will not create new charges after `End Date`. The Discord summary lists those tenancies under "⏭ Skipped: outside tenancy dates".

## BotFather command list

Telegram shows the command menu from BotFather, not from the Worker. After adding `/movein` and `/moveout`, open @BotFather, send `/setcommands`, choose the bot, and send this text:

```text
pay - Record a tenant payment
reminder - Show overdue and upcoming payments
movein - Start a new tenancy
moveout - End a tenancy
cancel - Cancel current operation
```

Do this once for the production bot and once for the staging bot (`@ChwqueudciBot`). Only the menu needs it.

If plain commands work but addressed commands fail, compare the staging bot’s username with `TELEGRAM_BOT_USERNAME` in both Wrangler staging environments. Store the username without the leading `@`. Run `npm test -- bot-username verified-reads staging-isolation` offline.

## Tests warn about compatibility date fallback

The current `@cloudflare/vitest-pool-workers` dependency bundles an older local Workers runtime and may warn that it falls back from the configured compatibility date during tests.

Current handling:

- Keep the warning visible.
- Trust `npm run build` / Wrangler dry-run for deploy bundling.
- Treat upgrading the Workers Vitest pool and Vitest major version as a separate tooling task.

## Documentation drift

When behavior, secrets, commands, file layout, or operational steps change, update the matching README / `AGENTS.md` in the same phase.

Do not wait for the final documentation sweep unless the change is purely editorial.

## Production recovery rehearsal

Keep live writes fenced. Follow the [closed-build checks](production-cicd.md#closed-production-builds). An interrupted claim stays visible while paused. Independently verify the invocation has ended, then use `confirm-termination` with the generation, role, claim token, invocation reference and `terminated: true`. Inspect the original records before `resolve` with generation, token and `inspected: true`. A notification error does not authorize another financial save.

1. Preserve the frozen source and the independently reconciled, [approved D1 baseline](rental-rehearsal.md#production-snapshot-checks). Apply approved corrections only to a disposable source copy. Unexplained source differences stop recovery.
2. [Read the frozen journal](../scripts/recover-live.ts) with `readRecovery`. Business mutations and ordered before/after records commit in the same batch. On a newly sealed target, a missing write context aborts the change even with `OR IGNORE`. Rebuild any earlier disposable target before testing this guard. Use `saveCheckpoint` for the snapshot and subsequent progress in a private directory outside Git. It creates a new encrypted file and refuses overwrite. Keep the 32-byte key separately and verify authenticated restoration.
3. Use `planRecovery` with the approved baseline, normalized frozen source, current D1 snapshot and expected manifest. Require complete replay and approve the resulting digest independently. `applyRecovery` simulates the reviewed changes on a disposable array. Supply explicit destination IDs for every create, retain the returned rows and mapping ledger together, then resume from that checkpoint. A second complete pass must apply zero effects. Stop on missing links, unexpected state or unclear acknowledgements. Never replay customer messages.
4. Do not reopen after D1 writes until independent encrypted storage, recovery of the interval after the last checkpoint, a timed full restore and the destination-specific write and verification procedure are proven. If any committed change is unaccounted for, remain closed. The offline helper has no live reverse-write transport.

### Journal recovery for initial cutover

Follow the [manual release steps](production-cicd.md#manual-d1-cutover). Each operation, including a billing batch, writes its business rows and journal entries in the same D1 transaction. The initial release does not wait for a second service. Keep the verified baseline and regular encrypted checkpoints outside D1. Between checkpoints, changes depend on the D1 journal. If both D1 and its recovery history are lost, later changes may be unrecoverable.

Close and drain on a discrepancy. Restore the [verified backup](rental-rehearsal.md#verified-cutover-backup) on a disposable copy and use `reconstruct(baseline, frozen.changes)` with the complete ordered journal. Compare every reconstructed row with the frozen state and inspect the first legitimate operation after each reopening. Prefer fixing forward in D1. If the journal is unavailable or incomplete, stay closed and reconcile independent receipts before proceeding. Never switch to the frozen original after writes without a separate reconciliation and decision.

### Independent recovery archive

Only the separate archive-backed D1 builds use this path. Each business write reserves the next position in a separate encrypted log. D1 returns the ordered changes in the same batch as the write. Both the operation and its changes must be recorded independently before the Worker reports success. The receiver allows one outstanding reservation. Contention or loss of confirmation can pause both Workers. Never retry a financial write automatically.

1. Before a separately approved installation, choose a durable host and backup location outside the D1 account. Keep one receiver per archive. Use a private directory outside Git, restricted to its owner. Generate a dedicated random 32-byte AES key as 64 lowercase hex characters in `ARCHIVE_KEY` and an independent bearer secret of at least 32 characters in `ARCHIVE_TOKEN`. Escrow the key separately from the receiver. Use a fixed HTTPS `ARCHIVE_URL` ending in `/append`.
2. With the pair closed, call [`initializeArchive`](../scripts/recovery-archive.ts) offline with a new file, the sealed `readRecovery` snapshot, the matching release configuration and the verified importer's baseline row digest. Supply the approved account, database, release and manifest. Rehearse `restoreArchive` against the original before opening. A changed endpoint, release or key requires a separately reconciled archive transition.
3. Transfer only the encrypted file to the receiver, with owner-only permissions. On Node 22.13+ with project dependencies installed, run `node --import tsx scripts/recovery-archive.ts "$ARCHIVE_FILE"` with only the bearer secret and optional `PORT`. The listener binds to loopback on port 8080 by default. Expose only POST `/append` behind authenticated TLS. Disable request logging, protect the host and test its offline backups. Each request has a 4.5-second Worker timeout. Rehearse with representative loads and real network latency before approval.
4. On failure, close and drain the pair. Verify the original invocation ended. Preserve the receiver file and an independent record of its latest committed sequence. On a restricted offline copy, `restoreArchive` decrypts and verifies the history and reconstructs business rows for `planRecovery`. Match the latest sequence and check for outstanding claims before relying on it. Keep full D1 backups and control records separately. The archive alone cannot detect an entire file replaced with an older valid copy.
5. A pending reservation blocks restoration and reopening. If D1 is unavailable, stay closed. Once available, freeze it, take a fresh `readRecovery` snapshot, and inspect the operation and row count from `reviewPending`. Compare the affected records, receipts and bills. Only after independent approval, call `resolvePending` offline with that same frozen snapshot and the reviewed digest. It repairs only the archive. Repeat recovery and verify the frozen D1 state before restoring the inspected copy to the stopped receiver. Resolve the Worker claim separately.

### Pending messages

Use a separate private directory, encryption key and verified bot identity for each maintenance window. [The helper](../scripts/pending-messages.ts) takes an injected reader and has no live Telegram transport. The test exercises fictional updates only.

1. Keep admission and billing closed. Preserve the webhook URL, secret reference, allowed update types and pending count. Before a separately authorized drain, stop webhook delivery with pending updates preserved. Confirm no other poller is running.
2. Follow [Telegram's update confirmation rules](https://core.telegram.org/bots/api#getupdates). Use `drainPending` with a read-only poller starting at the first unconfirmed update and a `holdMessage` callback. The next offset acknowledges the previous page only after every update is encrypted, flushed and verified. On interruption, restart at the first unconfirmed update using the same directory. Stop on conflicting duplicate IDs, storage errors or unknown ordering.
3. Review `readHeld` against the invocation log and receipts. Mark previously completed operations, expire old confirmations, and investigate uncertain saves. Record any missed payment separately for an authorized manual decision. Never feed these messages to the bot.
4. Restore the verified webhook without dropping updates. Recheck pending count while still closed. If anything arrived, repeat the drain and review. Only request a fresh command after a separately approved reopening. Keep billing fenced until its own reconciliation passes.
