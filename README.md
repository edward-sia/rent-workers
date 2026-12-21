# rent-workers

Two Cloudflare Workers help a property manager track rent. On the 15th of each month, one creates next month’s rent charges in Airtable and sends a summary to Discord. The other runs a Telegram bot for checking what’s owed, recording payments, and managing tenancies.

```mermaid
flowchart TD
    job["Monthly rent job"] -->|Adds charges| records["Airtable rent records"]
    job -->|Sends summary| discord["Discord"]
    bot["Telegram bot"] <-->|Checks and updates| records
```

## Using the Telegram bot

| To do this | Use |
|---|---|
| Manage properties, rooms, tenancies and rent in private chat, once enabled | `/portfolio` |
| See overdue charges and those due in the next 14 days | `/reminder` |
| Record a payment (outstanding balances first, earliest due first) | `/pay` |
| Move a tenant in and record their first rent and optional bond | `/movein` |
| Set a tenant’s move-out date | `/moveout` |
| Show commands or cancel the current task | `/help` or `/cancel` |

[Portfolio setup and rollback](./docs/runbook.md#telegram-portfolio-rollout) are separate for staging and production. Management is off by default.

A historical bill can have a due date in a different month from its recorded rent period. When both months are safely in the past, that difference alone does not block future rent. An older bond sharing a past rent period also stays outside rent calculations. The existing bills and their payments stay unchanged.

For example, if December rent is due on the 5th, the November 15 run creates the charge. On December 1, use `/reminder` to see it. When the tenant pays, use `/pay`, tap the outstanding amount or type what they paid, then review and confirm.

Enter up to two decimal places in `/pay`. If the bot says **Payment status uncertain**, [check Airtable Payments](./docs/runbook.md#recording-a-full-or-partial-payment) before retrying manually. The bot sends a payment only once per confirmation.

If Airtable is slow, wait for the bot to reply. `/reminder` automatically retries a timed-out read up to twice.
Operators can check how much time a slow reminder spent reading Airtable and sending the Telegram reply. See the [reminder troubleshooting guide](./docs/runbook.md#reminder-fails-to-load).

## Working on the repo

[Rental snapshot rehearsal](docs/rental-rehearsal.md) covers the read-only export format, local D1 validation, interrupted imports and per-record comparisons. The tests run on fictional data only. Local D1 preserves Gas, Electricity, Internet and Water as optional property text. The [13 deferred fields](docs/rental-rehearsal.md#property-utilities-and-deferred-fields) stay in the original Airtable base and do not block a rehearsal.

Use Node.js 22. From the repo root, run `npm ci` to install dependencies. Run `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build` to check your changes.

Both Workers use [RentalStore](packages/database/src/store.ts) for rental data. The [Airtable adapter](packages/database-airtable/src/store.ts) is the only deployed implementation. The [contract tests](packages/database/test/store-contract.test.ts) use the same fictional records as the Telegram walkthrough. Run them with `npm test -- store-contract.test.ts`.

[Local D1 verification](packages/database-d1/README.md) runs on fictional data in Vitest. `npm run test:walkthrough` runs 14 scenarios per backend. Both deployed Workers still use Airtable, with no D1 binding or migration.

The [offline regression matrix](docs/regression-coverage.md) lists the original 535 cases, new financial and billing checks, and the known risk of overlapping billing runs.

Run `npm run test:walkthrough` to replay the [11 Telegram walkthroughs and three January billing scenarios](./docs/runbook.md#automated-portfolio-walkthrough) with fictional records. They also run automatically in `npm test`, including the GitHub staging and production workflows.

- Worker setup and local development: [Monthly rent job](./charge-generator/README.md) · [Telegram bot](./payment-worker/README.md)
- Shared code: [Rent and tenancy rules](./packages/tenancy/) · [Rental operations](./packages/database/) · [Airtable adapter](./packages/database-airtable/) · [Airtable client](./packages/airtable-client/)
A merge to `main` deploys staging. Release production separately with the manual GitHub Actions workflow after checking the same revision in staging. Automatic Cloudflare production deployment is disabled.

- Deployment and troubleshooting: [Staging](./docs/staging-cicd.md) · [Production](./docs/production-cicd.md) · [Runbook](./docs/runbook.md)
