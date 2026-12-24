# Continuous staging on fictional D1

Merging to `main` runs the offline suite and publishes the staging bot and then the generator. A manual rerun uses the same guard. Production has a separate release process.

| Resource | Staging |
|---|---|
| Telegram | `@ChwqueudciBot` on `payment-bot-staging`, with its existing operator, session KV and confirmation lock |
| Billing | `charge-generator-staging`, authenticated POST to `/run` only. A run writes fictional bills and sends a staging Discord summary. |
| D1 | `rent-ab-trial` started with 32 fictional records. It persists across releases. Never import real records or reset it on deploy. |
| Coordination | The bot owns `FictionalGate`. Both Workers use it to prevent repeated updates and pause after uncertain writes. |

The GitHub staging environment supplies `STAGING_RENT_D1_ID`, both staging URLs, the staging bot token and Cloudflare deployment credentials. The [publisher](../scripts/deploy-fictional.ts) checks the ID fingerprint, staging hostnames, bot username and empty webhook queue. It leaves the webhook registration intact. Each Worker verifies the imported manifest and schema through its native binding before business operations. The publisher checks the actual binding, active version and health of each Worker. No database API token is needed.

## Check or recover

1. Check the latest staging workflow and both `/health` responses. Expect HTTP 200, the correct service, `backend=d1` and `fictional=true`. The probe checks the original seal and current schema. It allows new fictional records.
2. For a smoke test, use a fresh `/reminder`, `/pay` or private `/portfolio`. Cancel before confirming unless you intend to change the fixture.
3. On failure stop testing. Inspect the two versions, binding fingerprints, queue and logs. Reconcile an uncertain save before any retry. A paused gate requires operator investigation. Never clear claims or switch to a former backend to bypass the pause.
4. Re-run the main workflow after correcting the cause. Do not reuse a staging bot, token, KV namespace or database in production.
