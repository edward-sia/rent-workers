# payment-bot

Production uses the D1 journal. [Continuous staging](../docs/staging-cicd.md) uses the fictional D1 pair in `src/fictional.ts` in each Worker. Keep staging billing manual and staging records fictional. Treat Airtable setup and switch instructions below as historical references for offline tests only.

Cloudflare Worker running a single-operator Telegram bot for recording tenant rent payments, moving tenants in, and moving tenants out in D1.

## My Portfolio

Once enabled, open `/portfolio` in the authorised owner's private chat. Choose a property, then a space or tenancy. Add a whole property with its rental space, or add rooms and units one at a time. Rename a property, edit a code or default rent, archive a vacant space or restore it. Move tenant in opens the existing wizard with the room selected. A move-out frees the room that day. Billing still includes the end date.

Change rent sets a rate from a regular due date. Adjust one bill replaces one eligible unpaid amount. Review the affected bills before confirming. Rent changes shows history and lets you replace or cancel a future rate. Restore an adjusted bill to its scheduled amount with a reason. Tenancy records includes receipts and former debt remains payable via `/pay`.

Reopen the command to resume an edit within the one-hour session. Cancel leaves completed saves intact. Check Airtable after an uncertain save. See [configuration, limits and recovery](../docs/runbook.md#telegram-portfolio-rollout).

## Architecture

```mermaid
flowchart TD
    TG["Telegram app"] --> TGAPI["Telegram Bot API"]
    TGAPI -->|"POST webhook + X-Telegram-Bot-Api-Secret-Token"| AUTH["Webhook secret guard"]
    AUTH -->|"401 when missing/wrong"| TGAPI
    AUTH --> GRAMMY["grammy webhook handler"]
    GRAMMY --> BOT["Payment wizard bot"]
    BOT <--> SESSION["KV session helpers"]
    SESSION <--> KV["SESSION_KV, session:{userId}, 1hr TTL"]
    BOT --> LOCK["CONFIRM_LOCK Durable Object, one per user"]
    BOT --> STORE["RentalStore for this update"]
    STORE --> ADAPTER["@rent/database-airtable"]
    ADAPTER --> CLIENT["@rent/airtable-client"]
    CLIENT --> TEN["Airtable Tenancies"]
    CLIENT --> CHG["Airtable Charges"]
    CLIENT --> PAY["Airtable Payments"]
    CLIENT --> ROOM["Airtable Rooms"]
    CLIENT --> TNT["Airtable Tenants"]
    BOT --> TGAPI
```

### Technology choices

| Layer | Technology | Why |
|---|---|---|
| Runtime | Cloudflare Workers | Stateless HTTPS endpoint for Telegram webhooks |
| Bot framework | grammy | First-class Cloudflare Workers webhook support |
| Session storage | Cloudflare KV | Wizard state survives between webhook requests and expires automatically |
| Tenancy rules | `@rent/tenancy` | Pure due-date, charge, start-date and end-date rules shared with `charge-generator` |
| Rental operations | `@rent/database` | Common reads and reviewed saves for both Workers |
| Airtable queries | `@rent/database-airtable` | Table mapping, field selection, linked records, ordered writes and response checks |
| Airtable I/O | `@rent/airtable-client` | Shared table IDs, Zod schemas, pagination, retries, and timeouts |
| Auth | `AUTHORIZED_USER_ID` plus `TELEGRAM_WEBHOOK_SECRET` | The bot is single-operator, and Telegram webhook POSTs must carry the configured secret token |

## What It Does

The bot guides the authorized user through a 6-step wizard to log a payment against an outstanding charge. Session state persists in Cloudflare KV with a 1-hour TTL. The final Payment record is created in Airtable and the bot replies with a direct Airtable link.

The bot also supports a read-only `/reminder` command that lists overdue charges under "Pay now" and charges due from today through the next 14 days under "Due in next 14 days". A tenant can appear in both sections, and every outstanding charge is listed separately so multi-month debt is visible. Reminder tenant groups are shown by earliest due date, with each tenant's charge rows also sorted by due date.

If a page of Tenancies or Charges times out, the same command retries that page up to twice before reporting failure. Each attempt has four seconds to receive the full page.

The Worker logs each expired attempt as `reminder_airtable_timeout`. Reminders taking at least four seconds emit one `reminder_slow` record with total and Telegram time. Airtable reports both table durations and retries. The D1 trial reports the combined read as `d1ReadMs`. See the [runbook](../docs/runbook.md#reminder-fails-to-load) for examples.

The bot also has two flows for tenant changes. `/movein` creates a tenancy and `/moveout` ends one. Both are described below.

### Wizard Flow

```text
/pay
  -> Step 1: Select tenant        inline keyboard, shows balance per tenancy; lists active tenancies plus ended ones that still owe
  -> Step 2: Select charge        inline keyboard, shows outstanding amount/status
  -> Step 3: Choose amount        tap "Use $1,650.00" for the balance or type the amount paid
  -> Step 4: Select method        Cash | Bank Transfer
  -> Step 5: Select date          Today | Yesterday (Melbourne dates) | manual date
  -> Step 6: Confirm              summary with Confirm / Cancel buttons
  -> Payment record created in Airtable
```

Enter a positive amount with up to two decimal places, such as `29.95` or `$1,200.50`. For `1.005` the bot asks for a corrected amount. The full-balance shortcut is available only for a positive balance in whole cents.

If **Payment status uncertain** appears, match the charge, amount, method and date against Airtable Payments. If you find the receipt, stop. If you confirm it is missing, start a new `/pay`. There is no automatic retry. When Telegram cannot edit the confirmation screen after a successful save, the bot tries to send the receipt as a separate message.

The picker shows 🔴 positive balances first, ordered by the earliest outstanding charge, including partial payments and bonds. ✅ tenants follow in order of their next regular rent date on or after today in Melbourne. This is a calendar date and can include rent already paid in advance. Missing dates come last in each group. Ties use the tenant label.

### Move-Out Flow

```text
/moveout
  -> Select tenancy   inline keyboard; lists tenancies with no End Date or an End Date after Airtable's TODAY(), with balance
  -> Select end date  Today | End of this month | manual date (YYYY-MM-DD or DD/MM/YYYY); not before the Start Date
  -> Confirm          shows owed-through-end-date, the room change, and charges due after the end date
  -> Tenancy End Date is set; the room is set to Vacant when the end date is today or earlier
```

The confirm screen reads that tenancy's charges once. It warns about every charge due after the end date, with its status and a link, because the tenancy no longer owes them. The bot does not change those charges. Fix them by hand in Airtable.

The room is set to `Vacant` only when the end date is today (Melbourne) or earlier. For a later end date the room stays `Occupied`, and the reply says to set it to Vacant in Airtable after the tenant leaves.

After a successful move-out the reply offers a "Start new tenant in {room}" button that starts `/movein` with that room already chosen.

If the tenancy update fails with a 4xx, nothing changed. If it fails with a 5xx or a timeout, it may have saved, and the reply links to the tenancy to check. If only the room update fails, the reply says the end date saved and asks you to set the room to Vacant.

### Move-In Flow

```text
/movein
  -> Select room       inline keyboard; vacant rooms first, each showing its Status (the handover button from /moveout skips this)
  -> Tenant name       text reply; an existing tenant with the same Name can be reused
  -> Notes             new tenants only; text reply or Skip
  -> Monthly rent      Rooms "Default Rent" button, or a typed amount
  -> Start date        Today | 1st of next month | manual date; not more than 60 days in the past
  -> First payment     Regular monthly from start date | Part month, then monthly on the 1st
  -> (part month only) amount: suggested rent x 12 / 365 per day, or typed
  -> Bond              suggested one month of rent, a typed amount, or No bond; due on the start date
  -> Confirm           shows the tenancy, due day, every charge to create, and the bond
  -> Tenant, Tenancy, rent Charges, Room, then the Bond charge are written
```

First-payment options:

| Option | First charge | Due day |
|---|---|---|
| Regular monthly from start date | Full monthly rent, due on the start date | The start day, capped at 28 |
| Part month, then monthly on the 1st | A prorated amount for the rest of the start month, due on the start date | 1 |

The part-month option is not offered when the start date is already the 1st.

The bond is a Charges record with `Type` = `Bond`, due on the start date. It has no `Period`, because the charge generator treats any charge with next month's `Period` as that month's rent. It shows in `/reminder` as "{due date} Bond", and the tenant pays it with `/pay` like any other charge. The bot writes it last, so if it fails the rest of the move-in is already saved. Bond refunds and deductions at move-out are still done by hand in Airtable.

Charges created: the first charge for the start month, plus one regular charge for each later month the charge generator has already covered. The generator runs on the 15th (UTC), so if the bot runs on or after the 15th (UTC) it also creates next month's charge. Otherwise the generator creates it later.

The confirm screen warns when the room is currently `Occupied`. The tenancy label is `{Room code} {Tenant name}`.

Writes happen in this order, with no rollback: Tenants (when new), Tenancies, Charges (one per charge), Rooms `Status` set to `Occupied`. If a step fails, the reply lists the finished steps with links and the steps still to do. A 4xx means that step did not save. A 5xx, timeout or unreadable response means it may have saved, and the reply says to check that table before redoing it.

Every confirm screen (`/pay`, `/movein` and `/moveout`) gets a new 12-character operation ID. The session stores it, and the Confirm button's callback data carries it, like `mi:confirm:3f9c0a1b2d4e`. Confirm runs these checks before it writes anything:

1. The button's operation ID must match the session's. A Confirm from an older screen, such as one left over after `/cancel`, replies that the operation expired. It writes nothing and leaves the current session alone. A button with no ID, sent before this change, is treated the same way.
2. For `/movein`, the charges are worked out again. They depend on whether today (UTC) is on or after the 15th. If they differ from the ones the screen showed, the bot shows the screen again with the new charges and a new Confirm button. Nothing is saved until you confirm that screen.
3. The user's `ConfirmLock` Durable Object (`src/confirm-lock.ts`) must hand out the operation. It does this once per operation ID, even when two taps arrive at the same moment. A later tap replies that the save is already in progress or has finished, and says to check Airtable before trying again. If the lock can't be reached, nothing is written. The confirm screen keeps its buttons, and a new message says to tap Confirm again.

The buttons from earlier steps stay in the chat. For example, `/pay`'s date buttons stay under the confirm screen. Each of those buttons works only while the session is at its own step. Otherwise it replies that the operation expired and changes nothing. So a button from an earlier screen can't reopen an operation that is being saved and give it a second Confirm. Only `/pay`'s tenant list and `/movein`'s room list start a new operation.

After the claim, the session step is set to `saving`, so Cancel and the move-in and move-out text handlers know a save is running.

KV alone can't stop two taps that arrive together. Its `get` and `put` are separate calls, and KV reads can be stale for up to a minute. Two webhook requests could both read the confirm step and both save.

The Airtable client in this Worker uses a 4 second timeout per request (`src/airtable.ts`). The grammY webhook handler waits up to 50 seconds (`src/budget.ts`), so a slow Airtable cannot cut off a Confirm partway through. grammY's own default is 10 seconds.

The longest Confirm is a move-in with four rent charges and a bond. That's seven POSTs, sent once each, and one room PATCH, tried up to three times. If every call ran to its timeout, that would take 41 seconds. `src/budget.ts` works this out from the client's retry rules and `MAX_MOVE_IN_RENT_CHARGES`, and `test/timeouts.test.ts` fails if it plus 8 seconds for the lock, KV and Telegram doesn't fit in 50 seconds. Adding an Airtable call to a Confirm means updating `budget.ts`.

## Airtable Schema

| Table | ID |
|---|---|
| Tenancies | `tblvVmo12VikITRH6` |
| Charges | `tblNCw6ZxspNxiKCu` |
| Payments | `tbl8Zl9C9fzBDPllu` |
| Tenants | `tblsesIqj1VuokNcP` |
| Rooms | `tblBrzawaTuwahBQg` |

The Worker uses `@rent/airtable-client` schemas:

| Schema | Used for |
|---|---|
| `TenancySchema` | Reading `Label`, `Balance`, `Start Date`, `End Date`, `Room`; creating tenancies; updating `End Date` |
| `ChargeSchema` | Reading `Label`, `Balance`, `Status`, `Due Date`, `Tenancy`, `Type` |
| `PaymentSchema` | Validating Payment create responses |
| `TenantSchema` | Looking up a tenant by `Name`; creating tenants with `Name` and `Notes` |
| `RoomSchema` | Reading `Code`, `Default Rent`, `Status`; updating `Status` |

Outstanding charges may have Airtable `Status` values `Due`, `Unpaid`, `Partial`, or `Overdue`; `Paid` charges are filtered out before the wizard shows charge choices.

Payment fields written:

| Field | Value |
|---|---|
| `Label` | `{tenant name} {YYYY-MM-DD} ${amount}` |
| `Charge` | linked charge record ID |
| `Amount` | entered amount |
| `Paid Date` | selected date |
| `Method` | `Cash` or `Bank Transfer` |
| `Notes` | `Recorded via payment-bot on {datetime}` |

Fields written by `/movein` and `/moveout`:

| Table | Fields |
|---|---|
| Tenants | `Name`, `Notes` (only for a new tenant) |
| Tenancies (create) | `Label`, `Room`, `Tenant`, `Start Date`, `Due Day`, `Monthly Rent`, `Frequency` = `Monthly` |
| Tenancies (move-out) | `End Date` |
| Charges (rent) | Built by `buildRentCharge` in `@rent/tenancy`: `Label`, `Tenancy`, `Type` = `Rent`, `Period`, `Due Date`, `Amount` |
| Charges (bond) | Built by `buildBondCharge` in `@rent/tenancy`: `Label` = `{tenancy label} Bond`, `Tenancy`, `Type` = `Bond`, `Due Date` = start date, `Amount`. No `Period`. |
| Rooms | `Status` = `Occupied` (move-in) or `Vacant` (move-out) |

Free Airtable plans allow a limited number of API calls per month. A move-in costs about 5 to 8 calls (one more with a bond) and a move-out about 4. The Charges `Type` field needs a `Bond` option, or the bond write fails with HTTP 422.

## Environment

### Secrets

Set with `npx wrangler secret put <NAME>` from `payment-worker/`.

| Name | Description |
|---|---|
| `TELEGRAM_BOT_TOKEN` | From @BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | High-entropy secret, at least 16 chars; use `openssl rand -hex 32` |
| `AIRTABLE_TOKEN` | PAT with `data.records:read` and `data.records:write` |
| `AUTHORIZED_USER_ID` | Telegram numeric user ID for the single authorized operator |

### Vars

| Name | Value |
|---|---|
| `AIRTABLE_BASE_ID` | `app6He8xRaUzNBTDl` |

### KV Namespace

| Binding | Purpose |
|---|---|
| `SESSION_KV` | Wizard session state, 1hr TTL per user |

### Durable Object

| Binding | Class | Purpose |
|---|---|---|
| `CONFIRM_LOCK` | `ConfirmLock` | Lets one Confirm tap per operation write to Airtable. One instance per Telegram user. |

`wrangler.toml` declares the binding for production and for `env.staging`, because environments don't inherit bindings. The `v1` migration (`new_sqlite_classes = ["ConfirmLock"]`) is top-level, and environments do inherit it. SQLite storage is the only Durable Object storage the Workers Free plan allows. `wrangler deploy` applies the migration on the first deploy. No setup step is needed.

## Setup

### 1. Create KV Namespace

```bash
npx wrangler kv namespace create SESSION_KV
```

Copy the returned `id` into `wrangler.toml` under `[[kv_namespaces]]`.

### 2. Set Secrets

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put AIRTABLE_TOKEN
npx wrangler secret put AUTHORIZED_USER_ID
```

### 3. Deploy

```bash
npm install
npm run deploy
```

Note the Worker URL, for example `https://payment-bot.<your-subdomain>.workers.dev`.

### 4. Register Telegram Webhook

Run once after deploy, and again whenever `TELEGRAM_WEBHOOK_SECRET` is rotated:

```bash
curl "https://api.telegram.org/bot<YOUR_BOT_TOKEN>/setWebhook" \
  -d "url=https://payment-bot.<your-subdomain>.workers.dev" \
  -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>"
```

Telegram should return:

```json
{"ok":true,"result":true,"description":"Webhook was set"}
```

Telegram then sends `X-Telegram-Bot-Api-Secret-Token: <TELEGRAM_WEBHOOK_SECRET>` on every webhook POST. The Worker rejects POSTs without the matching header.

Verify registration:

```bash
curl "https://api.telegram.org/bot<YOUR_BOT_TOKEN>/getWebhookInfo"
```

### 5. Smoke Test

Open Telegram, find the bot, and send `/help`.

## Commands

| Bot command | Action |
|---|---|
| `/pay` | Start payment wizard |
| `/reminder` | Show overdue payments and payments due in the next 14 days |
| `/movein` | Move a tenant into a room: creates the Tenant, Tenancy and first Charges, sets the room to Occupied, and adds a Bond charge |
| `/moveout` | End a tenancy: sets the tenancy End Date, and sets the room to Vacant when the end date is today or earlier |
| `/cancel` | Cancel any flow from any step |
| `/help` or `/start` | Show command list |

## Development Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Local dev with Wrangler |
| `npm run deploy` | Deploy to Cloudflare |
| `npm run deploy -- --env=""` | Deploy production explicitly |
| [Staging workflow](../docs/staging-cicd.md) | Deploy the reviewed pair together |
| `npm run types` | Regenerate Worker binding types |
| `npm run typecheck` | Type-check this worker |
| `npm run build` | Wrangler deploy dry-run |
| `npm run build -- --env=""` | Wrangler deploy dry-run against production config explicitly |
| `npm run build -- --env staging` | Wrangler deploy dry-run against staging config |

From the repo root:

```bash
npm run typecheck
npm run test -- payment-worker
npm run build
```

## Testing

The D1 trial combines dataset verification with the first read for `/reminder`, the `/pay` tenant picker, charge selection and the private `/portfolio` home screen. [Offline tests](../docs/rental-parity.md#verified-reads) cover plain commands, commands addressed to this bot and rejected requests.

Staging trials use [staging.ts](src/staging.ts) and one SQLite-backed [selector](src/staging-selector.ts). Verify the webhook secret and user before admission. Scope sessions, callbacks and confirmation claims to the generation. Use the monitored store for every save. Redelivery after [confirmed termination](../docs/runbook.md#inspect-an-interrupted-operation) retries only a restart or inspection notice. Keep the invocation reference out of status and the private ticket out of logs. Keep `ConfirmLock` and the existing KV namespace. See the [switch procedure](../docs/runbook.md#staging-database-switch).

`financial-parity.test.ts` and `history-scale.test.ts` exercise payment links, webhook replays, balances and long histories. See the [offline regression matrix](../docs/regression-coverage.md).

Test coverage includes:

| Layer | Files | Coverage |
|---|---|---|
| Unit | `test/format.test.ts` | amount/date parsing, Melbourne dates, HTTP status extraction, and AUD formatting |
| Unit | `test/outstanding.test.ts` | charge-level reminder filtering, bucket totals, tenant grouping, and `/pay` charge selection |
| Unit | `test/reminder.test.ts` | concise Telegram reminder formatting, Markdown escaping, and message splitting |
| Unit | `test/session.test.ts` | KV session get/set/clear and TTL |
| Unit | `test/auth.test.ts` | webhook secret fail-closed behavior |
| Unit | `test/timeouts.test.ts` | the 50 second webhook timeout, the 4 second Airtable request timeout, and that the slowest move-in Confirm fits inside the webhook timeout |
| Unit | `test/confirm.test.ts` | operation IDs, Confirm callback matching, and the claimed, taken and failed results |
| Integration | `test/integration/portfolio-lifecycle.test.ts` | [Complete rental walkthrough](../docs/runbook.md#automated-portfolio-walkthrough) with webhook requests, linked records, payment balances, reminders, move-out and repeat generation |
| Integration | `test/integration/confirm-lock.test.ts` | `ConfirmLock` gives one claim per operation, including many claims at once, and keeps users apart |
| Integration | `test/integration/saving-session.test.ts` | every button and some typed text, against a `saving` session of each flow, leave the session, Airtable and the shown buttons unchanged |
| Integration | `test/integration/session-steps.test.ts` | an earlier `/pay` date button during a slow save, a charge button from another tenant's list, and a lock failure that keeps the confirm screen's buttons in all three flows |
| Integration | `test/integration/reminder.test.ts` | `/reminder` output, authorization, and session non-mutation |
| Integration | `test/integration/webhook.test.ts` | GET banner and webhook secret rejection |
| Integration | `test/integration/wizard.test.ts` | full wizard path, invalid amount, cancel, Payment payload, two Confirm taps at once, and a Confirm from an older screen |
| Integration | `test/integration/moveout.test.ts` | `/moveout` end dates, charges-after-end-date warning, room Vacant rule, stale, double and simultaneous confirms, and partial-failure replies |
| Integration | `test/integration/movein.test.ts` | `/movein` new and existing tenants, first-payment options, bond step and Bond charge, written payloads, occupied-room warning, handover from `/moveout`, simultaneous and older-screen confirms, charges that changed after the confirm screen, and partial-failure replies |
| Helper | `test/integration/helpers.ts` | shared Telegram update builders, Airtable and Telegram mocks, and table IDs for the integration tests |

Run from the repo root:

```bash
npm run test
npm run test:walkthrough
npm run test -- payment-worker
```

Integration tests run inside `@cloudflare/vitest-pool-workers` with Telegram and Airtable HTTP calls mocked. Tests must not hit the real Airtable API.

## Staging

The `staging` Wrangler environment deploys as `payment-bot-staging`.

Staging config:

| Binding / var | Value |
|---|---|
| `AIRTABLE_BASE_ID` | `appzRYFa1yW5pQDEW` |
| `SESSION_KV` | `17e24003884e454dbd96d81acc37bf2d` |
| `CONFIRM_LOCK` | Durable Object `ConfirmLock`, created by the first staging deploy |
| Telegram bot | `@ChwqueudciBot` |
| `TELEGRAM_BOT_USERNAME` | `ChwqueudciBot` in both staging environments |

Staging secrets are set separately:

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN --env staging
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET --env staging
npx wrangler secret put AIRTABLE_TOKEN --env staging
npx wrangler secret put AUTHORIZED_USER_ID --env staging
```

The staging deploy workflow registers the Telegram webhook automatically after deployment.

## File Layout

```text
src/
  index.ts      -- Worker entrypoint, GET banner, Telegram secret guard, webhook handler and its timeout
  airtable.ts   -- one rental store per Telegram update and the client timeout
  budget.ts     -- the webhook timeout and the slowest move-in Confirm's Airtable time
  bot.ts        -- grammy bot commands, callbacks, and /pay wizard steps
  movein.ts     -- /movein flow: room, tenant, rent, start date, confirm, and the ordered writes
  movein-view.ts -- /movein prompts, confirm text, and partial-failure reply text
  moveout.ts    -- /moveout flow: tenancy, end date, confirm, and the tenancy and room updates
  outstanding.ts -- outstanding charge filtering, grouping, and reminder bucket rules
  reminder.ts    -- Telegram Markdown reminder formatting and message splitting
  format.ts     -- amount/date parsing, Melbourne dates, HTTP status extraction, and display formatting
  session.ts    -- KV session helpers
  confirm.ts    -- operation IDs for confirm screens and the Confirm claim
  confirm-lock.ts -- ConfirmLock Durable Object: one claim per operation
  auth.ts       -- Telegram webhook secret guard
  types.ts      -- Env, WizardSession and flow step types
test/
  auth.test.ts
  format.test.ts
  session.test.ts
  timeouts.test.ts
  confirm.test.ts
  stubs/
    cloudflare-workers.ts -- Node stand-in so unit tests can import the Durable Object class
  integration/
    confirm-lock.test.ts
    saving-session.test.ts
    session-steps.test.ts
    webhook.test.ts
    reminder.test.ts
    wizard.test.ts
    moveout.test.ts
    movein.test.ts
    helpers.ts
vitest.config.ts
vitest.integration.config.ts
wrangler.toml
tsconfig.json
```

`src/airtable.ts` gives each Telegram update a store backed by Airtable. A portfolio review shares its first read of each table. A later update reads again before the save. The adapter returns verified IDs in write order so the bot can report exactly which steps completed.

## Operational Notes

- Non-POST requests return a lightweight "payment-bot is running" banner.
- `GET /health` returns `{"ok":true,"service":"payment-bot"}` for non-mutating smoke tests.
- POST requests fail closed with `401` when `TELEGRAM_WEBHOOK_SECRET` is missing, shorter than 16 characters, or does not match Telegram's header.
- grammy user authorization still happens inside the bot and rejects Telegram users whose ID does not match `AUTHORIZED_USER_ID`.
- Sessions use the `session:{userId}` KV key and a 3600 second TTL.
- Client-side charge filtering by tenancy ID remains intentional because Airtable formula filters on linked-record display values are fragile.
- `/movein` and `/moveout` write to Airtable only after Confirm. Error replies show the HTTP status and never include Airtable response bodies.
- Logs never include Airtable response bodies either. Every bot command logs a failed Airtable call as `[payment-bot] <flow> failed: <action>: <status>`, for example `[payment-bot] pay failed: create Payments: HTTP 422`. The `/pay` "Failed to save payment" reply shows only the status.
- `/pay` lists active tenancies plus ended tenancies that still have a positive `Balance`.
- Wizard dates (`Today`, `Yesterday`, end-date buttons), the move-in start-date check and the move-out Vacant decision use Melbourne time. The `/moveout` and `/pay` tenancy lists are filtered by Airtable's `TODAY()` in the filter formula, not by the Melbourne date. The move-in rule for next month's charge uses the UTC date, to match the charge generator's cron.
- `/reminder` is read-only: it does not create Payment records and does not mutate the wizard session.
- `/reminder` lists every outstanding charge, not one row per tenant, so tenants more than one month behind show every unpaid month.
- `/reminder` sorts tenant groups by the earliest due date in the group, then sorts that tenant's rows by due date.
- Reminder output has two buckets: overdue charges under "Pay now" and charges due from today through the next 14 days under "Due in next 14 days".

The [paired journeys](test/integration/database-parity.test.ts) compare actions, messages, buttons and resulting records. Keep identical inputs in [the shared scenarios](test/integration/portfolio-scenarios.ts). Run `npm run test:parity` from the repository root. See [measurement limits](../docs/rental-parity.md).

[Guarded production builds](../docs/production-cicd.md#closed-production-builds) are separate from the default Airtable release. The fixed builds reuse session and confirm checks. The bot owns ProductionGate. Keep webhook authentication, generation-tagged callbacks and approval of both Worker versions together. The [journal build](../docs/production-cicd.md#manual-d1-cutover) records receipts and recovery evidence atomically. The archive build still requires external confirmation. Hold [pending messages](../docs/runbook.md#pending-messages) for review without replay. Run `npm test -- production-cutover.test independent-recovery` from the repository root.
