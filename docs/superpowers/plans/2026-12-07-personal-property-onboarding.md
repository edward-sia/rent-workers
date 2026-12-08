# Telegram My Portfolio Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status** — Plan approved on 8 December 2026. The checkboxes track execution separately.

**Goal:** Give the existing Telegram bot one new command, `/portfolio`, to manage properties, spaces and rent for one owner.

**Architecture:** Extend the existing grammY bot with inline buttons, short text prompts and the current KV session and confirmation helpers. Reuse the existing move-in wizard. Share date and rate calculations with the monthly Worker. Keep Airtable authoritative and retain both current Workers.

**Tech stack:** Node 22, TypeScript, npm workspaces, Cloudflare Workers, existing KV and ConfirmLock, grammY, Airtable, Zod and Vitest.

**Spec:** [Telegram-only V1](../specs/2026-12-06-personal-property-onboarding-design.md) · [Approved messages and buttons](../specs/2026-12-06-personal-property-onboarding-design.md#conversation-walkthrough)

## Milestones

| Milestone | What you can try | Tasks |
|---|---|---|
| 1. Data and billing rules | Check the minimal Airtable mapping and worked rent examples | 1–3 |
| 2. Browse privately | Open My Portfolio, select property → room → tenancy, go back and view earlier records | 4 |
| 3. Manage properties and rooms | Save a property, add rooms independently and start the familiar move-in wizard | 5–6 |
| 4. Manage rent | Change the schedule, adjust a bill, review effects and verify the next monthly run | 7–8 |
| 5. Verify and release separately | Walk through a staging chat and compare existing balances | 9–10 |

**Approved flow.** Restrict the new flow to the authorised owner's private chat. Keep one active wizard. Save one property or space per confirmation. Use a single review for a whole property and its implicit space. Offer the existing move-in wizard immediately after saving a space. Confirm financial changes only after showing affected bills.

**What drops out.** No portal Worker, browser UI, web authentication, `/portal` shortcut, web deployment, new hosting or additional workspace package. Preserve the previous HTML mockup only as a future reference. Existing Cloudflare Access policies, webhook configuration and unrelated command audiences are outside this change.

## Global constraints

- Use the spec as the product contract. Preserve `/pay`, `/reminder`, `/movein`, `/moveout`, `/start`, `/help` and `/cancel`. Add only `/portfolio`. No dashboard, secondary slash commands, external import, new bond handling or expanded move-out.
- Exactly one configured Airtable base per environment. Keep all existing IDs and financial records. Add only Properties.Rental Mode, the Archived choice on Rooms.Status and the [seven-field Rent Changes table](../specs/2026-12-06-personal-property-onboarding-design.md#rent-changes-fields). Airtable supplies the two reverse links.
- Keep Tenancies.Monthly Rent fixed as the baseline. Resolve applicable rent using the bill date. Health and reports that read Monthly Rent continue using the baseline. Flag any independent billing automation affected by this before release.
- Use AUD integer cents at new calculation boundaries, Melbourne calendar dates for the owner and the existing 15th at 00:00 UTC generation schedule. Keep the inclusive billing end and existing part-month move-in rule.
- Reuse the one-hour KV session, operation IDs, per-user ConfirmLock and saving guard. No new lock, transaction journal or recovery service. Conflicts with simultaneous manual edits or cron remain possible. Explain partial results and check uncertain writes manually. Never automatically repeat a create.
- Use the shared Airtable client for all table I/O. Keep domain decisions free of I/O. Preserve per-attempt timeouts, retry policy, sanitised logs, Discord summaries and reminder diagnostics. Use fictional fixtures. No live calls in tests.
- Start from refreshed main in an isolated checkout when authorised. Preserve unrelated edits. Read root and Worker instructions. Update relevant documentation alongside each task. No production or staging mutation, external message, menu update, merge or deployment is authorised by this plan.

## Review focus

| Failure to exercise | Expected behaviour | Tasks |
|---|---|---|
| Another chat or old button targets a live draft | No disclosure, write or loss of current state | 4, 6 |
| Move-in and archive disagree about a room | Re-read linked records, protect Maintenance and Archived, reject a known overlap | 5, 6 |
| Melbourne midnight and the UTC cutoff differ | Show changed charges and require fresh confirmation | 2, 6 |
| An already-issued bill changes after a preview | Recheck the amount, receipts and rate history before writing | 7, 8 |
| Airtable may have saved before a timeout | No blind replay or false success. Identify what to check | 5, 8, 9 |

---

## Baseline and implementation boundaries

- Verified GitHub [main at c6e6dfb](https://github.com/edward-sia/rent-workers/commit/c6e6dfb261f6d5a39acdf41cd94fc13f2be8fea0). The review checkout is older at `2571714`. Carry the two planning documents forward. Preserve the bot's full-balance shortcut. The last checked [staging](https://github.com/edward-sia/rent-workers/actions/runs/47617550564) and [production](https://github.com/edward-sia/rent-workers/actions/runs/47617698925) workflows succeeded on that revision on 6 December. Recheck at execution.
- On 8 December both bases passed the schema checker and exposed eight tables and 75 fields with matching IDs, links and formula definitions. The earlier local metadata 403 was resolved. All 19 production and three staging room codes checked were unique, populated, space-free and each linked to one property. Existing property names are short address-like labels. Local verification cannot establish current CI permissions, every tenancy link, capacity or external automation behaviour.
- Existing [bot routing](https://github.com/edward-sia/rent-workers/blob/main/payment-worker/src/bot.ts) authorises the sender. Several write commands clear the current session. Old room and tenancy picker buttons can start a flow. Check the private chat and session **before** these paths can consume portfolio input. Keep the wider chat privacy proposal separate.
- The [move-in budget](https://github.com/edward-sia/rent-workers/blob/main/payment-worker/src/budget.ts) totals 49 seconds against a 50-second webhook under the current worst-case model. Seven creates at four seconds, one retried patch at 13 seconds and eight seconds for other work leave one second. This is calculated, not measured. Do not chain property, room and move-in saves in one webhook.

### File ownership

| Location | Responsibility |
|---|---|
| `packages/tenancy/src/` | Pure occupancy, rate history, eligibility and preview calculations. Reuse existing date and charge builders. |
| `packages/airtable-client/src/` | Table mappings, validated fields, creation metadata and targeted record access. |
| `payment-worker/src/portfolio.ts` | Command entry, session transitions, callbacks and text input. Follow the existing move-in structure. |
| `payment-worker/src/portfolio-view.ts` | Message formatting, buttons, pagination, review and receipt text. |
| `payment-worker/src/portfolio-data.ts` | Scoped reads and property/space mutations through the shared client. |
| `payment-worker/src/rent-changes.ts` | Rent previews, revalidation, history writes and existing bill updates. |
| Existing bot, move-in and move-out modules | Route safely, hand off a selected room, preserve commands and date behaviour. |
| `charge-generator/src/charges.ts` | Resolve scheduled rates for missing rent periods. Preserve independent cron and manual entry points. |
| Existing schema checker, tests, README files and runbook | Verify adoption, document operation and release under existing controls. |

### Working method

Each development task below is a reviewable unit. Write the named failing tests first. Run the listed command and verify the intended failure, implement the smallest change, then run it again and verify success. Include the related documentation and stage only those files for the indicated commit. If a dependency or user flow needs material expansion, explain it and stop that part for a decision.

## Milestone 1 — Data and billing rules

### Task 1. Verify adoption and the Telegram time budget

**Files** — read both Worker guides, Wrangler configs, `payment-worker/src/{budget,airtable,confirm,session}.ts` and `scripts/check-airtable-schema.ts`. Record a sanitised mapping and rollout notes in `docs/runbook.md` during implementation.

- [x] Inspect the two schemas and existing room/property labels. Findings are recorded above. No schema changes made.
- [ ] Verify main, CI, deployment revisions and baseline root checks from Task 9. Re-run `npm run check:schema` separately with the correct metadata credentials when live inspection is authorised. Keep private values out of Git.
- [ ] Match existing links, room statuses, rent types, period conventions, current baselines, legacy first bills, manual overrides and any billing automations. Flag unclear records for manual review. Confirm one Rental Mode per property. Do not infer it solely from room count.
- [ ] Before committing to write paths, measure the current move-in path with delayed mock responses and enumerate proposed calls per Telegram update. Prove the longest allowed path fits. Apply the same check to rate changes that could touch multiple bills. If it cannot fit, pause that path for review. Do not silently extend timeouts, weaken validation or add a queue.
- [ ] Record verified constraints and exceptions. Commit `docs: map Telegram portfolio adoption`.

### Task 2. Define the shared decisions

**Files** — add `packages/tenancy/src/{occupancy,rates}.ts`, corresponding `packages/tenancy/test/{occupancy,rates}.test.ts`, export from `src/index.ts` and update the package README. Run `npm test -- packages/tenancy`.

- [ ] Pin vacancy, same-day turnover, date bounds and the rent examples. Cover a first-of-month and a non-first due day, a future end, leap February, an existing partial first bill and the UTC cutoff. Keep current move-in proration tests.
- [ ] Implement `occupancy(start, end, today)` returning upcoming, occupied or former, plus `vacantDays(out, next)` for whole days strictly between events. A same-day change needs confirmation. Reject overlaps. Preserve inclusive billing independently of physical vacancy.
- [ ] Define `RentChange` using the seven spec fields plus Airtable ID and creation time. Implement `resolveSchedule(changes): Rate[]`, `effectiveRent(baseCents, rates, due): number` and `hasOverride(changes, chargeId): boolean`. Reduce each target in recording order. Cancel removes its date and Restore clears a bill override. Never treat cancellation snapshots as new rates. Reject conflicting ties.
- [ ] Add `previewRentChange(snapshot, intent, today, todayUtc): RentReview` with old/new amounts, affected eligible bills, any reviewed missing periods, next bill and conflicts. Reject unsupported charges, ambiguous historical rates and non-positive or fractional-cent amounts. Keep the baseline immutable.

```ts
expect(vacantDays('2027-01-15', '2027-01-25')).toBe(9)
expect(effectiveRent(90000, [{ from: '2027-02-01', cents: 95000 }], '2027-02-01')).toBe(95000)
expect(effectiveRent(90000, [], '2027-02-01')).toBe(90000)
```

- [ ] Verify replacement, an earlier inserted rate, a later rate surviving cancellation, and restoration to the scheduled amount. Commit `feat: define tenancy occupancy and rent changes`.

### Task 3. Extend the Airtable contract

**Files** — `packages/airtable-client/src/{tables,schemas,index,client}.ts`, `test/{schemas,client-fetch,client-create,client-update}.test.ts` under that package, package README, `scripts/check-airtable-schema.ts`, `scripts/test/schema-check.test.ts`. Run `npm test -- packages/airtable-client scripts/test`.

- [ ] Add fixture schemas covering legacy and upgraded bases, wrong link targets, missing options, blank optional fields, amount precision, paginated reads and uncertain create responses.
- [ ] Map existing Properties and the new Rent Changes table by verified environment IDs. Validate Property name/mode and room property/code/status/default. Preserve existing table IDs. Verify the seven fields, primary date, allowed types and reciprocal links. Handle omitted empty fields explicitly. Retain record creation metadata for changes without breaking existing client consumers.
- [ ] Keep archived and maintenance distinct. Require one verified parent per applicable link, including the same tenancy for targeted bills. Reject ambiguous IDs and caller-supplied base changes. Continue matching linked IDs in code. Never write computed fields.
- [ ] Preserve current single-attempt POST and bounded read/update retries. Keep field-level drift detail local. Verify existing checker compatibility before rollout and strict checks after adoption. Commit `feat: map portfolio and rent change records`.

## Milestone 2 — Browse privately

### Task 4. Add the command and navigation

**Files** — add `payment-worker/src/{portfolio,portfolio-view,portfolio-data}.ts`, `payment-worker/test/integration/portfolio.test.ts` and `payment-worker/test/portfolio-view.test.ts`. Update `payment-worker/src/{bot,types,session,confirm,format}.ts`, `payment-worker/test/{session,confirm}.test.ts`, `payment-worker/test/integration/{helpers,saving-session,session-steps,webhook}.test.ts`, bot README and guides. Run `npm test -- payment-worker`.

- [ ] Test real webhook-shaped fixtures for command discovery, empty/populated lists, relevant actions only, back, pagination, expired menus, invalid input and rejected non-owner/group/forwarded callbacks. Assert no cross-chat data or session mutation. Test special characters, long labels and a six-room property.
- [ ] Extend the existing Flow and WizardStep types with a portfolio flow and typed navigation, input, review and saving states. Keep a small current-page choice map, selected IDs, originating private chat, current prompt identity and draft values in existing `SESSION_KV`. Keep the one-hour expiry. No independent parallel wizard or persistent draft table.
- [ ] Register `registerPortfolio(bot, env)` after authorisation and before generic text handling. Route `handlePortfolioText(ctx, env, session, text): Promise<boolean>` only for the expected private prompt. Check webhook, sender, private chat, fresh step and selected IDs on each action. Do not accept inline callbacks without the expected chat. Check private session ownership before any handler that can replace or clear that session, including /cancel and legacy picker buttons. An unrelated chat must never read, cancel or advance the private session. Preserve the originating restriction through a portfolio-started move-in.
- [ ] Implement the spec's interruption rules before the existing clear-session commands and old picker callbacks can fire. Allow help and read-only reminders. Reject stale Cancel/Confirm and unknown commands as draft input. A stale button must not remove newer buttons. Prevent duplicate old replies being interpreted as a subsequent field.
- [ ] Render `My Portfolio → property → room/tenancy` and read-only records first. Edit menus in place, acknowledge callbacks promptly and send a new prompt after text input. Use compact `pf:` tokens with an expiring screen identifier and server-side choice index. Follow [Telegram callback limits](https://core.telegram.org/bots/api#inlinekeyboardbutton) of 64 UTF-8 bytes and [message limits](https://core.telegram.org/bots/api#sendmessage) of 4,096 characters. Paginate long histories and reviews. Allow confirmation only after the full review has been presented.
- [ ] Add help/start copy. Document the private command menu entry for release. Keep unfinished actions hidden. Verify browsing performs zero Airtable writes. Commit `feat: browse My Portfolio privately in Telegram`.

## Milestone 3 — Properties, rooms and tenancy handoff

### Task 5. Save properties and spaces independently

**Files** — extend the three portfolio modules, session types and `payment-worker/src/budget.ts`. Add `payment-worker/test/integration/portfolio-spaces.test.ts`. Extend saving-session and timeout tests. Run `npm test -- payment-worker`.

- [ ] Test the exact prompt and button journeys in the spec, including duplicate property names, an empty property, two successive room saves, abandonment halfway through the next room and a whole-property save with a failed space create.
- [ ] Represent a review as selected parent IDs, current values, intended effects and a fresh operation ID. Use existing `newOpId`, `confirmData`, `confirmPattern`, `claimSave` and saving-state checks. Before claiming, re-read the affected records. Use the same confirmation procedure for rent changes in Task 8. Invalidate changed previews and generate fresh buttons. Never reuse a consumed claim. Keep lock failure retry behaviour.
- [ ] Implement property create/rename, room and unit create, code/default edits, archive and restore. Use the spec's field rules. Check duplicate codes case-insensitively across the base including archives. Re-read status and reservations at confirmation. Preserve historical links and labels. Never automatically change an existing tenancy's rent on a default edit.
- [ ] Confirm and save each room separately. For an entire property show both effects together. If only the property saves, offer completion of its missing implicit space after verification. Report known IDs and failed/uncertain steps privately. Do not resubmit a full batch or delete earlier successes.
- [ ] Verify duplicate taps create once with the existing guard, invalid prompts retain the draft and each save fits the budget. Commit `feat: maintain properties and rooms from portfolio buttons`.

### Task 6. Reuse the existing move-in wizard

**Files** — `payment-worker/src/{portfolio,movein,movein-view,moveout,bot,types,budget}.ts`, `payment-worker/test/integration/{movein,moveout,wizard,portfolio,saving-session,session-steps}.test.ts`, `payment-worker/test/timeouts.test.ts`. Run `npm test -- payment-worker`.

- [ ] Test the direct picker, move-out shortcut and portfolio button for the same room. Cover stale archive/maintenance, renamed codes, duplicate renter names, future reservations, overlapping starts and same-day changes. Verify previous debt survives.
- [ ] Extract a single `startMoveInForRoom(ctx, env, roomId)` from the existing room-selection handler. Resolve the current code/default via linked IDs, reject ineligible rooms, replace the completed portfolio selection with a move-in session and ask for the renter name once. Keep saved property/room records if that wizard is cancelled.
- [ ] Preserve exact-name reuse and explicit creation. Disambiguate matches. Keep optional notes, rent, dates, part-month, bond and existing Confirm. Never replay onboarding for an existing agreement. Use current links for display and new labels where the current code splits a historical tenancy label.
- [ ] Verify availability at selection and check the proposed interval before presenting Confirm. Recheck susceptible values within the proven deadline. Keep archive and maintenance safe on room writes. Compute occupancy for display from dates when a future move-out takes effect. Preserve the existing single end-date flow and later-bill warning.
- [ ] Extend the timeout test for every added Airtable call, page and retry. Preserve the 50-second budget and existing policies. If a required re-read cannot fit, report the specific path and alternatives for a decision before enabling it. Never bundle room creation into this webhook. Commit `feat: start the existing move-in wizard from a portfolio room`.

## Milestone 4 — Rent changes

### Task 7. Price future bills correctly and preserve payments

**Files** — `charge-generator/src/charges.ts`, `charge-generator/test/integration/{scheduled,fetch}.test.ts`, `payment-worker/src/{bot,outstanding,types,budget}.ts`, `payment-worker/test/integration/{wizard,reminder,moveout}.test.ts`, `payment-worker/test/timeouts.test.ts` and both Worker guides. Run `npm test -- charge-generator payment-worker`.

- [ ] Test a future reduction, a superseded date, a cancelled first change, a period already covered by part-month rent and a periodless bond. Assert duplicate sequential runs skip existing bills. Preserve the existing schedule, manual trigger authentication and notification format.
- [ ] Load validated changes for eligible agreements. Price each missing rent period by its actual due date using Task 2. Respect start and inclusive end dates, including a future start. Never overwrite an issued charge during normal generation. Flag uncertain legacy periods before writing. Do not update Monthly Rent or change formulas.
- [ ] Verify Telegram shows the effective rate in the portfolio and the actual issued amount in payment and reminder flows. Recheck the selected charge and displayed balance before payment writes. Ask for a fresh confirmation if values changed. Preserve both one-tap and typed entry paths, order, diagnostics and ended-tenancy debt.
- [ ] Prove the next run can price February correctly in January. Preserve the generator's timetable. Deploy compatible readers before enabling any rate edit. Commit `feat: use dated rents for generation and recheck payment balances`.

### Task 8. Add ongoing and one-off rent conversations

**Files** — add `payment-worker/src/rent-changes.ts`, `payment-worker/test/integration/portfolio-rent.test.ts`. Extend portfolio modules, session types, budget and timeout/saving-session tests. Run `npm test -- payment-worker packages/tenancy charge-generator`.

- [ ] Test button sequences, Back, invalid dates, reason requirements, replacing and cancelling a scheduled change, a protected bill, and a payment recorded after preview. Assert the seven fields for each action and preserved history.
- [ ] Implement the spec's due-date picker and single-bill picker. Include current and baseline rent, future rate boundary, before/after amounts, existing bill effects and next scheduled rent. Omit invalid actions for former tenancies. Require a reason on One-off and Restore. Never alter a room default.
- [ ] Rebuild the review from current linked records. If anything material changed, issue a fresh review. Block conflicts, including overrides that must be resolved first. Reject a review whose writes cannot safely fit this request. For a missing affected period already inside the normal horizon, explicitly list **Create missing rent**. Only create that reviewed charge on confirmation. Never create a later period early.
- [ ] Use the existing claim and saving pattern. Append the decision and preserve earlier rows. Patch each eligible existing amount using its original charge ID. Verify outcomes. Report a partial save with the completed and uncertain items. If actual writes and history disagree, stop and direct the owner to check Airtable before retrying. Leave unrelated records untouched.
- [ ] Verify the $900 baseline → $950 February rate → $850 February bill example end to end. Restore the bill to $950, then cancel the rise to recover $900. Insert another earlier change and prove a cancelled date does not reinstate a stale snapshot. Check unchanged Health and future independent changes. Commit `feat: manage scheduled rent and one-off adjustments in Telegram`.

## Milestone 5 — Verification and separate release

### Task 9. Check the complete bot and prepare the runbook

**Files** — affected tests above, `README.md`, `AGENTS.md`, `CLAUDE.md`, Worker and package READMEs and applicable Worker guides, `docs/{runbook,staging-cicd,production-cicd}.md`. Update configuration types, test fixtures and existing environment configs only where table mapping or a management enable switch requires it. No new site, deployment job or browser test harness.

- [ ] Trace each spec example through mocked Telegram updates. Verify messages, buttons, caller, chat, session, exact Airtable effects and links. Include duplicate taps, failed lock, delayed text, expired callbacks, a later charge warning, malformed upstream data and a timeout after a successful create. Verify no false success, blind replay or exposure in logs.
- [ ] Record worst-case calls and observed timings separately. The shared client retries GET/PATCH by default. At four seconds per attempt, a retried call can cost 13 seconds. A naïve confirmation with three such reads, one create and one patch already costs 56 seconds before Telegram overhead. Measure actual pagination. Prefer selecting a smaller operation or checking stable information earlier. Any retry policy change, background processing or reduced revalidation requires review.
- [ ] Document the new command, state expiry, manual partial-save checks, Airtable mapping, approval steps and rollback. Include the Health caveat, single-user limitation and the absence of cross-writer protection. Preserve existing deployment and secret boundaries.
- [ ] Run the root commands below from a complete main-based checkout. Expect green suites with the new tests actually discovered, clean whitespace and dry-run builds for both existing Workers in each environment. Inspect the final diff for excluded features, unrelated files and real data. Commit `test: verify Telegram portfolio and document rollout`.

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm run build:staging
npm run build:production
git diff --check
```

### Task 10. Staging, adoption and release

**Separate authorisation required.** These are future operational steps. A successful build does not prove live Telegram delivery, authentication, formulas or timing.

- [ ] Recheck the existing auto-staging trigger before merge. Keep management unavailable until compatible readers and schema are verified. Agree on the smallest way to disable new management writes without disabling correct billing for already-managed agreements.
- [ ] With staging approval, snapshot the base and verify restore. Apply only Rental Mode, Archived and Rent Changes. Confirm reverse links, actual IDs, field types, choice names and creation metadata. Run the schema checker. Verify existing labels, IDs and formulas. Map reviewed rental modes in place. No tenant import or synthetic rate history.
- [ ] With explicit permission for staging messages, use the staging bot on a phone. Walk through all five spec conversations. Test unauthorised and non-private entry using synthetic fixtures or an approved test chat. Verify long lists, date boundaries, partial saves, balances, receipts, payment and reminder regressions. Compare next-generation previews and rehearse rollback.
- [ ] Before production, present the exact schema and mode changes, staging evidence, timing results and rollback plan. Obtain approval for the reviewed changes, deployment and menu update. Snapshot production. Avoid concurrent manual writes and the monthly run window during adoption. Compare counts, links, balances and next bills before and after. Stop on unexplained differences.
- [ ] Release through the existing manual production workflow. Enable rate-aware generation before accepting new rate changes. Add only `/portfolio` to the appropriate Telegram command menu while preserving existing entries and scopes. Menu visibility never grants access. Verify existing health and webhook checks. Use only authorised live actions. Report the next scheduled run as pending until observed.
- [ ] On exposure, incorrect balances, duplicates, timeout regressions or lost bot functionality, disable new management writes, preserve receipts and manually reconcile affected records. Remove the menu entry if necessary. Keep readers that understand Archived and Rent Changes while those records exist. Never silently restore older billing logic over a changed schedule. Require approval before restoring data.

## Coverage and review gate

| Spec acceptance check | Tasks |
|---|---|
| 1. One new command | 4, 9–10 |
| 2. Private chat, navigation and sessions | 4–6, 8–9 |
| 3. Property and room lifecycle | 3–6 |
| 4. Existing wizard handoff and dates | 2, 4, 6 |
| 5. Move-in arithmetic and cutoff | 2, 6 |
| 6. Existing records and read-only views | 3–4, 7 |
| 7. Seven fields and rent history | 2–3, 7–8 |
| 8. Generation, payments and reminders | 7–9 |
| 9. Routine move-out only | 6–7, 9 |
| 10. Failure behaviour, timing and rollout | 1, 5–10 |

**Execution boundary.** Keep rent actions under `/portfolio`. Begin local implementation on explicit instruction. Task 10 requires separate authorisation for live changes.
