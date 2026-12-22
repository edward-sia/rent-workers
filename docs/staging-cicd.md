# Staging CI/CD

For optional Telegram portfolio adoption, follow the [per-environment setup and rollback order](runbook.md#telegram-portfolio-rollout). Verify persistent Worker mappings before enabling management.

This repo now has a staging deployment lane for the two Cloudflare Workers.

## Staging Resources

| Resource | Value |
|---|---|
| Airtable staging base | `appzRYFa1yW5pQDEW` |
| Telegram staging bot | `@ChwqueudciBot` |
| Discord staging webhook | configured outside the repo |
| Staging KV binding | `SESSION_KV` |
| Staging KV namespace name | `RENT_STAGING_KV` |
| Staging KV namespace id | `17e24003884e454dbd96d81acc37bf2d` |
| Charge Worker name | `charge-generator-staging` |
| Payment Worker name | `payment-bot-staging` |
| Staging Durable Object | `CONFIRM_LOCK` (class `ConfirmLock`), created by the first deploy from the `v1` migration |

## GitHub Environment: `staging`

Create a GitHub Environment named `staging`.

Set these environment secrets:

| Secret | Purpose |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token allowed to deploy Workers and read/write Worker settings |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account id |
| `STAGING_TELEGRAM_BOT_TOKEN` | Bot token for `@ChwqueudciBot` |
| `STAGING_TELEGRAM_WEBHOOK_SECRET` | High-entropy Telegram webhook `secret_token` |

Set these environment variables:

| Variable | Example |
|---|---|
| `STAGING_CHARGE_GENERATOR_URL` | `https://charge-generator-staging.<subdomain>.workers.dev` |
| `STAGING_PAYMENT_BOT_URL` | `https://payment-bot-staging.<subdomain>.workers.dev` |

Do not store Airtable PATs, Discord webhooks, or Telegram bot tokens as plaintext GitHub variables.

## Cloudflare Staging Secrets

Set Worker secrets directly in Cloudflare with Wrangler.

For `charge-generator-staging`:

```bash
cd charge-generator
npx wrangler secret put AIRTABLE_TOKEN --env staging
npx wrangler secret put DISCORD_WEBHOOK_URL --env staging
npx wrangler secret put RUN_TOKEN --env staging
```

For `payment-bot-staging`:

```bash
cd payment-worker
npx wrangler secret put TELEGRAM_BOT_TOKEN --env staging
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET --env staging
npx wrangler secret put AIRTABLE_TOKEN --env staging
npx wrangler secret put AUTHORIZED_USER_ID --env staging
```

The payment Worker uses `TELEGRAM_BOT_USERNAME` for both Telegram command matching and D1 read selection. Set it to `ChwqueudciBot` in `env.airtable.vars` and `env.staging.vars` in `payment-worker/wrangler.toml`. Leave the production configuration unchanged.

`AIRTABLE_BASE_ID` is not a secret; staging is configured in Wrangler as `appzRYFa1yW5pQDEW`.

## Deployment Flow

[GitHub Actions](../.github/workflows/deploy-staging.yml) serialises main-branch deployments. The [guard](../scripts/staging-deploy.ts) checks the live staging bindings before publishing. Tests, including the two-Worker rehearsal, use fictional data.

| Mode | Result |
|---|---|
| `auto` on push or dispatch | Before activation, deploy both staging scripts with `--env airtable`, preserve pending updates and verify the webhook and health. Once either script shows a trial or maintenance binding, skip publication. |
| `activate` on manual dispatch | Close legacy traffic in an approved maintenance window. Install the bot's SQLite selector after the existing ConfirmLock migration, then the generator's cross-script binding. Initialise paused on A. |
| `update` on manual dispatch | Require a paused, drained selector and reserve the release before deployment. Verify both active version IDs, shared selector and release. Leave the pair paused. |

**Before first activation**, obtain separate approval for staging resources, data preparation and the maintenance window. No workflow provisions D1 or imports records. Reconcile the approved staging dataset separately. Keep the current staging URLs and namespace, the existing Worker secrets and the separate portfolio flag. Verify the deployment token can read script settings, deployments and the staging D1 identity.

Set these values in the staging GitHub Environment only.

| Setting | Purpose |
|---|---|
| Secret `STAGING_RENT_CONTROL_TOKEN` | A dedicated high-entropy operator secret of at least 32 characters, distinct from all bot, billing and provider credentials. Both Workers receive it as a secret. |
| Variable `STAGING_RENT_D1_ID` | Approved UUID of `rent-staging`. The workflow replaces the dry-build placeholder in its disposable checkout. |
| Variable `STAGING_RENT_MANIFEST` | The approved 64-character lowercase snapshot checksum. The D1 target must carry the [sealed rehearsal marker](rental-rehearsal.md). |

Stop edits, imports, manual runs and Telegram input. Avoid the scheduled run. Verify earlier saves and billing are finished and the Telegram queue is empty. Dispatch from reviewed main with the desired mode, the expected generation (0 for activation) and confirmation `staging-maintenance`. The workflow checks both versions and health. Use the [runbook](runbook.md#staging-database-switch) to inspect and resume separately.

For an interrupted update, inspect both deployments and the reservation. Retry the same reviewed revision with `update` and the current paused generation. An incomplete first installation uses generation 0. To deploy a corrected revision instead of retrying a broken one, enter the exact outstanding 40-character reservation SHA in `replace`. Only a paused, drained pair accepts that replacement. Switch back to A before changing the D1 database or manifest. If both Workers already serve the reserved release but D1 cannot be verified, follow the [paused Airtable recovery procedure](runbook.md#staging-database-switch). Preserve any pending Telegram updates. Do not deploy a single Worker or change bindings manually to bypass the hold. Investigate unexpected state before retrying.

## Comparison evidence

CI verifies discovery of the [paired rental suites](rental-parity.md) and runs the synthetic benchmark offline. Only an approved future window can produce hosted evidence. Before any A/B writes, verify independently resettable copies and keep the original base intact. The current selector pins the original staging base. Do not run the live write comparison against that base.

## Local Verification

Before pushing CI/CD changes:

```bash
npm run typecheck
npm run lint
npm run test
npm run build
npm run build:staging
npm run build:production
```

`npm run deploy:staging` runs the workflow guard and requires the reviewed GitHub Actions context. Use dry builds locally.

## Production Policy

A successful staging run does not promote code automatically. Use the [manual GitHub production workflow](production-cicd.md) only after the tested revision is approved.
