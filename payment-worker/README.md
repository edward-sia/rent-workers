# payment-bot

The Telegram bot uses native D1 bindings. Only the configured operator can record payments, inspect outstanding rent and manage tenancies. Production and [fictional staging](../docs/staging-cicd.md) have separate bot tokens, session stores, gates and databases.

## My Portfolio

Once enabled, open `/portfolio` in the authorised owner's private chat. Choose a property, then a space or tenancy. Add a whole property with its rental space, or add rooms and units one at a time. Rename a property, edit a code or default rent, archive a vacant space or restore it. Move tenant in opens the existing wizard with the room selected. A move-out frees the room that day. Billing still includes the end date.

Change rent sets a rate from a regular due date. Adjust one bill replaces one eligible unpaid amount. Review the affected bills before confirming. Rent changes shows history and lets you replace or cancel a future rate. Restore an adjusted bill to its scheduled amount with a reason. Tenancy records includes receipts and former debt remains payable via `/pay`.

Reopen the command to resume an edit within the one-hour session. Cancel leaves completed saves intact. Check receipts and balances after an uncertain save. See [configuration, limits and recovery](../docs/runbook.md#telegram-portfolio-rollout).

## Commands

| Command | What to verify |
|---|---|
| `/pay` | Select the tenant and bill, enter an exact amount or the full balance, review the method and date, then confirm once. Ended tenancies with outstanding balances remain visible. |
| `/reminder` | Read overdue and next-14-day charges, ordered by earliest due date. Check both groups for tenants with multiple unpaid periods. |
| `/movein` | Review room availability, start date, tenant, initial rent, future charges and optional bond. A new bond has no period. |
| `/moveout` | Review the end date, room handover and later bills. A future departure keeps the room occupied until departure. |
| `/cancel`, `/help` | Cancel an active wizard or show available commands. |

## Runtime

[Production](src/production-journal.ts) uses the verified backup and journal. [Staging](src/fictional.ts) checks its fixed fictional manifest. Both use [guarded dispatch](src/guarded-bot.ts), a [shared gate](src/gate.ts), session KV and a per-operator [confirmation lock](src/confirm-lock.ts). Sessions, buttons and operations are scoped to the active generation. A repeated update must never repeat a save.

Keep `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` and `AUTHORIZED_USER_ID` separate per environment. The bot username omits the leading @. Use the [protected release process](../docs/production-cicd.md) for additional production bindings. Never log chat contents, customer details or secrets.

## Recovery and tests

After an uncertain save or a lost reply, check the receipt and balance before any manual retry. If the gate is closed, follow the [runbook](../docs/runbook.md#production-recovery-rehearsal). Keep pending updates and confirmation claims intact.

Run `npm test -- payment-worker`, `npm run test:walkthrough` and `npm test -- d1-only fictional.test` at the repository root. The [offline comparison](test/airtable.ts) provides synthetic records and historical link rendering. Never give it live credentials.
