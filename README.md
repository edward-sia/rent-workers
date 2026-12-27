# rent-workers

Two Cloudflare Workers help a property manager track rent. On the 15th of each month, one creates next month’s rent charges in Cloudflare D1 and sends a summary to Discord. The other runs a Telegram bot for checking what’s owed, recording payments, and managing tenancies.

```mermaid
flowchart TD
    job["Monthly rent job"] -->|Adds charges| records["D1 rent records"]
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

Use the staging bot for fictional scenarios. Production has a separate database and billing schedule.

A historical bill can have a due date in a different month from its recorded rent period. When both months are safely in the past, that difference alone does not block future rent. An older bond sharing a past rent period also stays outside rent calculations. The existing bills and their payments stay unchanged.

For example, if December rent is due on the 5th, the November 15 run creates the charge. On December 1, use `/reminder` to see it. When the tenant pays, use `/pay`, tap the outstanding amount or type what they paid, then review and confirm.

Enter up to two decimal places in `/pay`. If the bot says **Payment status uncertain**, [check receipts and balances](./docs/runbook.md#recording-a-full-or-partial-payment) before retrying manually. The bot sends a payment only once per confirmation.

Wait for a reply before trying again. A slow reminder logs database and Telegram timings separately.

## Working on the repo

D1 keeps Gas, Electricity, Internet and Water as optional text. [13 fields](docs/runbook.md#retiring-legacy-access-and-copies) were never copied and exist only in the original Airtable base.

Use Node.js 22. From the repo root, run `npm ci` to install dependencies. Run `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build` to check your changes.

Both Workers use [RentalStore](packages/database/src/store.ts) for rental data. Production and staging use [D1](packages/database-d1/README.md). The [contract tests](packages/database-d1/test/contract.test.ts) use the same fictional records as the Telegram walkthrough. Run them with `npm test -- packages/database-d1`.

[Local D1 verification](packages/database-d1/README.md) runs on fictional data in Vitest. `npm run test:walkthrough` runs 14 scenarios. The [staging pair](docs/staging-cicd.md) shares a persistent fictional database. No reset runs on deploy.

The [offline regression matrix](docs/regression-coverage.md) lists the original 535 cases and the new financial and billing checks.

The [verified read tests](docs/rental-parity.md#verified-reads) check one D1 statement per eligible read, including commands addressed to the staging bot, and verification alone for blocked commands. See the [hosted read times](docs/rental-parity.md#hosted-read-results).

Run `npm run test:walkthrough` to replay the [11 Telegram walkthroughs and three January billing scenarios](./docs/runbook.md#automated-portfolio-walkthrough) with fictional records. They also run automatically in `npm test`, including the GitHub staging and production workflows.

- Worker setup and local development: [Monthly rent job](./charge-generator/README.md) · [Telegram bot](./payment-worker/README.md)
- Shared code: [Rent and tenancy rules](./packages/tenancy/) · [Rental operations](./packages/database/) · [D1 adapter](./packages/database-d1/)

Merging to `main` deploys staging. Production requires a separate approval and the guarded D1 workflow.

- Deployment and troubleshooting: [Staging](./docs/staging-cicd.md) · [Production](./docs/production-cicd.md) · [Runbook](./docs/runbook.md)

### Production safeguards

Production uses the D1 journal. Offline tests check the [database builder](docs/production-cicd.md#building-a-production-database), a separate, closed pair of Workers and [recovery of committed changes](docs/runbook.md#production-recovery-rehearsal) with fictional data. It checks that untracked writes fail and that the journal reconstructs the expected records. The [manual D1 cutover](docs/production-cicd.md#manual-d1-cutover) uses a verified encrypted backup and D1’s transaction journal. After publishing, it repeats a read-only readiness check until the pair is ready or the attempts run out. It opens the bot first and requires a separate billing approval. The [external archive](docs/runbook.md#independent-recovery-archive) remains available in a separate build. Run `npm test -- production-database.test production-cutover.test cutover-release.test recover-live.test independent-recovery pending-messages` for the offline restore and queue checks. Follow the [retirement checklist](docs/runbook.md#retiring-legacy-access-and-copies) before removing credentials or copies. Keep the original Airtable base until its 13 fields are exported. Recover forward on D1 after any new write.
