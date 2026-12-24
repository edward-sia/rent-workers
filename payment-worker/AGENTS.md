# payment-worker Agent Notes

Production uses the D1 journal. [Continuous staging](../docs/staging-cicd.md) uses the fictional D1 pair in `src/fictional.ts` in each Worker. Keep staging billing manual and staging records fictional. Keep historical adapters in offline comparisons only.

This Worker owns the Telegram payment bot.

Keep financial tests on synthetic records. Compare posted amounts with the actual Telegram review and verify linked receipts after replay. See the [regression matrix](../docs/regression-coverage.md).

- The numbered cases in `test/integration/portfolio-lifecycle.test.ts` replay earlier steps from scratch and tap the buttons the webhook actually returns. Keep the fixture independent of the application billing calculations. Check the expected Airtable writes on every update and fail on unsupported requests.
- `/portfolio` uses `portfolio.ts` for private navigation, `portfolio-view.ts` for buttons, `portfolio-data.ts` for reads and property edits and `rent-changes.ts` for rent reviews. Bind each pf button to the stored screen, prompt and sender. The current screen maps to a server-side operation ID for the same claim and saving checks as other flows. Rebuild the review before claiming. Preserve private scope through move-in.
- During occupancy checks, derive occupancy from dates and preserve Maintenance and Archived. Recheck displayed balances before payment. Keep compatible readers when disabling new portfolio writes. Follow the [runbook](../docs/runbook.md#telegram-portfolio-rollout).
- `/pay` records tenant payments through the wizard and writes receipts to D1. It lists active tenancies plus ended ones that still owe money. Sort positive balances by earliest outstanding charge and the rest by next scheduled Melbourne rent date. Keep unknown dates last in each group and break ties by label. Read charges again on selection. Accept the full-balance button only for the current charge and displayed amount. A stale tap should leave the current buttons intact.
- Use `parsePaymentAmount` for typed payments and validate the saved amount before claiming. Never round a fraction of a cent into a receipt or a balance shortcut. A timeout, 5xx or unreadable create response needs a manual receipt and balance check before a fresh `/pay`. Keep Telegram delivery errors separate from create failures.
- `/movein` (`src/movein.ts`, prompts in `src/movein-view.ts`) creates a Tenant (unless one is reused), a Tenancy, the first rent Charges, sets the Room to Occupied, then creates the Bond charge when there is one. It writes in that order with no rollback. The Bond charge (`buildBondCharge` in `@rent/tenancy`) must not get a `Period`. Keep historical bonds visible in records and payments. Apply the shared historical exception only when checking rent coverage.
- `/moveout` (`src/moveout.ts`) sets the tenancy `End Date`. It sets the Room to Vacant only when the end date is today (Melbourne) or earlier.
- Callback data prefixes: `mi:` for move-in, `mo:` for move-out. `/pay` keeps its own unprefixed callbacks.
- Every confirm screen gets an operation ID from `newOpId()` (`src/confirm.ts`). Store it in the session as `opId` and put it in the Confirm button with `confirmData(prefix, opId)`. Match the button with `confirmPattern(prefix)`, and refuse it when its ID doesn't match the session's.
- Before any write, a Confirm must call `claimSave(ctx, env, opId, flow, savingText)` and stop unless it returns true. It asks `claimConfirm()`. That call goes to the `ConfirmLock` Durable Object, which gives each operation ID to one tap only. The KV `saving` step comes after the claim; it is not the guard, because KV `get`/`put` can't stop two taps that arrive together. Keep both. `claimSave` also decides the reply: when another tap has the save, it edits the screen to `savingText`; when the lock can't be reached, it leaves the confirm screen and its buttons alone and sends the error as a new message, so the same Confirm can be tapped again. A new confirm flow needs all of this too.
- Every button and typed-text handler checks the session's `flow` and `step` before it reads rental records or changes the session, and replies "expired" when they don't match. Use `sessionAt` (`/movein`), `paySessionAt` (`/pay`), or the same check inline (`/moveout`). Only the first list of a flow may start a new session: `/pay`'s tenant list (`tenancy:`) and `/movein`'s room list (`mi:r:`). This is what keeps a button from an earlier screen, which stays visible in the chat, from moving a session out of `saving` and opening a second save. A Cancel clears only its own flow's session.
- `test/integration/saving-session.test.ts` taps every button and types text against a `saving` session of each flow, and checks that the session, storage and the shown buttons don't change. Add each new button's callback data to its `BUTTONS` list.
- `/movein` stores the charges its confirm screen showed (`plannedCharges`). Confirm works them out again and shows the screen again if they changed, before claiming.
- Use `storeFor(ctx, env)` in `src/store.ts` once per update. Preserve the save budget and the verified initial read.
- Use `logRentalFailure` with the action and safe summary only. Never log raw responses or customer information.
- Due-date, charge and tenancy rules live in `packages/tenancy`. Do not copy them into this Worker.
- `/reminder` is read-only and shows overdue plus next-14-day outstanding charges.
- Keep `reminder_read_timeout` warnings limited to the fixed event and table names, page and attempt numbers, and whether headers arrived.
- Keep `reminder_slow` scoped to one command. Log only its outcome, durations and retry counts. Include failed sends and fallback replies in Telegram time. Count the D1’s combined verification and read once as `d1ReadMs`, including on failure. Exclude selector cleanup.
- Route business operations through `@rent/database`. Keep formulas, filters and write sequences in `@rent/database-airtable`. The Worker owns review, confirmation, recovery wording and record links.
- `/reminder` must remain charge-level: a tenant can have multiple overdue months and can appear in both reminder sections.
- `/reminder` output should stay sorted by due date: tenant groups use their earliest due date, and rows within a tenant are due-date ordered.
- Update `payment-worker/README.md`, root `README.md`, `docs/runbook.md`, root `AGENTS.md`, and `CLAUDE.md` when bot commands or operational behavior change.

Test staging commands addressed to the configured username and to a different bot.

The staging bot owns the fictional gate. Keep admission and confirmation scoped to a generation. Inspect uncertain claims before resuming.

The [paired journeys](test/integration/database-parity.test.ts) compare actions, messages, buttons and resulting records. Keep identical inputs in [the shared scenarios](test/integration/portfolio-scenarios.ts). Run `npm run test:parity` from the repository root. See [measurement limits](../docs/rental-parity.md).

[Guarded production builds](../docs/production-cicd.md#closed-production-builds) use the journal. Preserve the gate, generation, version checks and recovery evidence. Keep [pending messages](../docs/runbook.md#pending-messages) for review without replay.
