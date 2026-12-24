# charge-generator

Production generates next month's rent at **00:00 UTC on the 15th**. [Staging](../docs/staging-cicd.md) uses persistent fictional D1 data and has no scheduled trigger.

## Generation

1. The [production entrypoint](src/production.ts) checks the fixed D1 identity, release, admission and billing approval. The [staging entrypoint](src/fictional.ts) verifies the fictional dataset.
2. [Preview](../packages/database/src/generation.ts) resolves rent from the tenancy baseline and dated changes. It respects the inclusive start and end dates, checks existing periods and bill links, and keeps historical bonds outside rent coverage.
3. [Generation](src/charges.ts) saves the planned bills and reports created, existing, excluded and conflicting records. Production journals committed changes in the same transaction. Rerunning an unchanged month should create zero extra bills.
4. [Discord](src/discord.ts) receives a summary. Exclude customer names, balances, addresses, credentials and response bodies. A failed notification can follow a successful save.

## Operations

Use `/health` for service checks and the protected production verification endpoint for a read-only forecast. `/run` writes bills and sends a notification. It requires the environment's `RUN_TOKEN`. Staging accepts POST only. Keep the production and staging `DISCORD_WEBHOOK_URL` values separate.

Never overlap a manual run with the schedule. On a missing notification or uncertain result, check invocation status, the period, journal and existing bills before approving a retry. Follow the [runbook](../docs/runbook.md#charge-generator-did-not-run-on-the-15th).

## Verification

From the root run `npm test -- charge-generator`, `npm run test:walkthrough`, `npm test -- d1-only fictional.test production-cutover` and both environment dry builds. The comparison suite intercepts external I/O. See [release controls](../docs/production-cicd.md) before publishing.
