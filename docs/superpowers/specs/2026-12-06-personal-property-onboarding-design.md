# My Portfolio in Telegram

8 December 2026 · **Approved Telegram-only V1.** Keep `/portfolio` as the sole new command. Rent actions stay inside the tenancy menu.

[Conversation walkthrough](#conversation-walkthrough) · [Airtable model](#airtable-model) · [Implementation plan](../plans/2026-12-07-personal-property-onboarding.md)

## Purpose and boundaries

Manage one personal rental portfolio from the existing Telegram bot. Add **one command, `/portfolio`**. It opens My Portfolio inside the private chat. Use ordinary messages and buttons throughout. Airtable remains the source of truth, with one configured base per environment.

| Use | For |
|---|---|
| **New** `/portfolio` | Browse properties, rooms and tenancies. Add or edit properties and spaces, archive vacant spaces, open move-in for a selected space, review and change rent. |
| Existing `/movein` | Start one new tenancy, including the existing optional bond step. Available directly or from a vacant room. |
| Existing `/moveout` | End a tenancy using the existing single date and later-charge warning. |
| Existing `/pay` and `/reminder` | Record a full or partial payment on one existing charge and check outstanding bills. |
| Existing `/start`, `/help` and `/cancel` | Discover commands and cancel unfinished input. Include `/portfolio` in help and the bot command menu. |
| Existing monthly Worker | Generate eligible rent on the 15th at 00:00 UTC for the following month. Keep manual runs and Discord summaries. |

There is no `/portal`, website, Telegram Mini App, browser login, custom theme, new Worker or additional top-level menu. Telegram supplies the client and theme. Existing Cloudflare Access protection on deployed endpoints stays intact. The [earlier web mockup](../../mockups/rent-onboarding.html) is a historical reference only. Do not ship it or use its screens as V1 acceptance criteria.

## Conversation walkthrough

Brackets represent buttons. A line starting with “You” is typed. Examples use fictional records on 20 January 2027.

### 1. Browse

~~~text
You    /portfolio

Bot    My Portfolio
       [12 Example St · 3 rooms]
       [8 Sample Lane · 2 rooms]
       [+ Add property]

Tap    12 Example St

Bot    12 Example St · By room
       [12E-R1 · Alex · $900/mo]
       [12E-R2 · Sam · $850/mo]
       [12E-R3 · Vacant]
       [+ Add room] [Edit property]
       [‹ My Portfolio]
~~~

Show **Add property** even when empty. Use one button per property or space. Show upcoming reservations, Maintenance and vacancy accurately. Show **Archived rooms** only when relevant. For a whole-property rental open its single space directly, retaining **Edit property**.

Tap an occupied space to see the current tenancy directly. Keep **Room settings**, **Upcoming tenancy** and **Former tenancies** here when applicable. If the current agreement already has a future end date and no successor, also offer **Move tenant in** with that date visible. A former agreement is read-only. Show dates, the last applicable rate and relevant bills, receipts and changes. Keep old debt payable through `/pay`. Never merge records by name.

### 2. Add a property and its first room

~~~text
Tap    + Add property
Bot    What name or address do you use?
You    27 Sample Rd
Bot    How do you rent it?
       [Entire property] [By room] [By unit]
Tap    By room

Bot    Add 27 Sample Rd?
       Rental mode · By room
       [Save property] [Edit] [Cancel]

Bot    Property saved.
       [+ Add room] [Finish]
Tap    + Add room

Bot    Room code? Tap the suggestion or type your own.
       [Use 27S-R1]
Tap    Use 27S-R1
Bot    Default monthly rent?
You    850

Bot    27 Sample Rd · 27S-R1
       Default rent · $850/month
       Initially vacant
       [Save room] [Edit] [Cancel]

Bot    27S-R1 saved.
       [+ Add another room] [Move tenant in]
       [Finish]
~~~

**Save one item at a time.** A room or unit property may have no spaces yet. Each confirmed room survives cancellation, expiry or failure of the next step. **Finish** returns to the property. **Add another** suggests the next unused code. For units substitute “unit” and suggest a U suffix. Whole-property mode collects one suggested editable code and rent before one review listing both records. If the property saves but the space fails, show the partial result and let the owner complete the missing space from that same property after checking Airtable. Never create a second property automatically.

### 3. Manage a space or move someone in

~~~text
Bot    12 Example St · 12E-R3
       Vacant · Suggested rent $800/month
       [Move tenant in]
       [Room settings] [Former tenancies]
       [‹ Property]
Tap    Move tenant in
Bot    Room 12E-R3. Type the tenant's name.
       … existing /movein continues here …
~~~

Re-read the selected room and hand it to the same wizard used by direct `/movein` and the existing move-out shortcut. Skip the room picker. No second tenancy wizard, extra confirmation of the same move-in or duplicate tenant creation. Once handed over, normal move-in completion and cancellation apply. Use `/portfolio` to return.

| Context | Buttons and effect |
|---|---|
| Edit property | Enter one revised name or address. Review old and new labels. Preserve mode, room codes and record links. Warn on a duplicate label and offer the existing property or explicit confirmation of a distinct record. |
| Room settings | **Edit code**, **Edit default rent** and, only when eligible, **Archive**. Review the change before saving. Default rent affects future suggestions only. |
| Archived rooms | Choose a room, inspect earlier tenancies or **Restore** after confirming vacancy. Restore sets Vacant. No deletion. |
| Maintenance | Display the existing status. Do not offer move-in or automatically clear it. Maintenance management remains in Airtable. |
| Reserved or occupied | Show dates. Block known overlapping agreements, including via old buttons. Offer a successor only with a known non-conflicting move-out. |

Use the existing `Rooms.Code` as the sole label. Suggest an editable code using a known prefix or a short suggestion from the property label. Preserve existing slash and hyphen formats. Require unique codes across the base, including archived rooms, ignoring case and surrounding whitespace. Reject internal spaces. Preserve earlier labels and resolve current values by linked record ID after a rename.

Move-out makes the space vacant. The next move-in makes it occupied. Derive the gap from Melbourne dates. Leaving on 15 January and arriving on 25 January gives nine full vacant days. Future reservations do not end today's vacancy. Show a same-day handover warning on the existing confirmation, with zero full vacant days. Ask the owner to resolve overlapping rent manually before confirming. Once the handover is recorded, show the arriving tenant as current and keep the outgoing agreement under Former tenancies. Use linked agreement IDs for bills and payments. Keep the normal move-out picker for agreements still eligible to end. Do not change the previous bill. No “available from” date. Old balances do not block a successor. Derive occupancy when displaying or validating a choice, including after a future end date passes. Respect Archived and Maintenance even when a stored occupancy flag is stale.

### 4. Change ongoing rent

~~~text
Bot    Alex Chen · 12E-R1
       Current monthly rent    $900
       Airtable baseline       $900
       [Change rent] [Adjust one bill]
       [Rent changes] [Tenancy records]
       [Room settings] [‹ Property]

Tap    Change rent
Bot    Which bill should use the new rate first?
       [1 Feb · $900 · issued]
       [1 Mar · $900 · scheduled]
       [Later date] [Back]
Tap    1 Feb
Bot    New monthly rent from 1 February?
You    950
Bot    Reason? [Skip]

Bot    Review · Alex Chen · 12E-R1
       Monthly rent            $900 → $950
       1 Feb · unpaid          Update to $950
       1 Mar · scheduled       Generate at $950
       Baseline stays          $900
       [Confirm change] [Edit] [Cancel]

Bot    Saved · $950/month from 1 Feb 2027.
       February updated. March will use $950.
       [View tenancy] [My Portfolio]
~~~

Offer the next two regular due dates inside the agreement, plus **Later date** when relevant. Accept the bot's existing date formats and require a real regular due date. Explain ineligible dates. Omit **Change rent** for ended tenancies. Show upcoming rate and date when scheduled. **Rent changes** lists decisions for this tenancy only. Selecting an active future change offers **Replace** and **Cancel scheduled change**. Both require a fresh review including all affected bills and the next rate boundary. Cancelling a scheduled change writes a Cancel row. Cancelling an unfinished prompt writes nothing.

### 5. Adjust one bill

~~~text
Tap    Adjust one bill
Bot    Which unpaid rent bill?
       [1 Feb 2027 · $950] [Back]
Tap    1 Feb
Bot    Replacement total for February?
You    850
Bot    Reason for this adjustment?
You    Temporary discount

Bot    Review · Alex Chen · 12E-R1
       February only           $950 → $850
       March stays             $950
       Reason                  Temporary discount
       [Confirm adjustment] [Edit] [Cancel]
~~~

List eligible bills only. Explain when none qualify. For an adjusted bill offer **Revise** or **Restore scheduled amount**. Require a reason for either. Restoring February returns it to $950. Cancelling the February rise afterwards returns it to the $900 baseline if no other rate applies. Show the actual following bill when one exists. Never change the room default or record a payment.

### Conversation rules to review

- **Private chat only for the new flow.** Require the existing webhook secret, authorised Telegram user and private chat on entry, replies and button taps. In a group show at most a generic instruction to open the bot privately. No property names, financial details or draft changes. Keep the audience policy for unrelated commands unchanged. The privacy restriction follows a portfolio-started move-in until it ends.
- **One task at a time.** Opening `/portfolio` during an existing wizard leaves it intact. Tell the owner to finish it or use `/cancel`. Reopening an unfinished portfolio edit resumes its current prompt. Browsing alone may be replaced by another command. While editing, reject attempts to start a different write wizard without silently dropping work. Keep read-only help and reminders usable. A separate chat cannot cancel or replace a private portfolio draft. Do not interpret slash commands as field values.
- **Navigation.** Prefer updating the current bot message for button navigation. After typed input, reply with the next question. Include **Back** on prompts and **Cancel** during edits even where omitted above. Back changes no records. Edit preserves valid entries and invalidates the previous confirmation. Cancel discards only the current unsaved operation. Show what was already saved. During an active save, report progress without cancelling or starting another write.
- **Short sessions.** Reuse the current one-hour KV expiry from the last session write. After expiry or a stale tap, say “This step has expired. Open /portfolio again.” Preserve newer work. Keep names and amounts out of button payloads. Long lists use Previous and Next. Show enough context to distinguish similar names. Do not truncate a financial review silently.
- **Confirmation.** Show the property, code, renter where relevant, exact before/after values and affected dates. Confirm once per operation. After saving, show the affected item and a way back to its parent or My Portfolio. A changed balance, rate, reservation, ownership link or billing cutoff requires another review. If only some writes saved, list the known results and what to check in Airtable. Never report an uncertain write as successful or blindly repeat it.

## Rental rules retained from the simplified model

### Existing agreements and new move-ins

All existing tenancies are already in Airtable. Read them in place. No imports, opening debt entry, historical reconstruction or new bond work. A returning person can start a new agreement. Offer explicit selection of a matching renter or creation of a different person. Keep one named renter per agreement.

Reuse the [move-in rules](https://github.com/edward-sia/rent-workers/blob/main/packages/tenancy/src/move-in.ts). Support future starts and up to 60 days of backdating. Bill full first rent on the start date, with subsequent due days capped at 28. For a start after the 1st, retain the optional part-month amount, suggested as monthly rent × 12 ÷ 365 × inclusive days remaining, rounded once to cents. Allow the existing override and continue on the 1st. Keep the existing optional bond prompt and periodless bond charge unchanged.

Create first rent even for a future start. Fill eligible intervening months through the normal generation horizon, which includes next month from the 15th UTC. Recheck the preview at confirmation. Existing tenancy browsing creates no records.

### Rates, bills and payment protection

- Use AUD, integer cents for new calculations, positive amounts and at most two decimal places. Use Melbourne calendar dates for the owner and UTC for the monthly job.
- Set `Tenancies.Monthly Rent` once. Retain the verified existing value as the baseline at adoption. Never replace it with a later rate. Display the applicable rate today, at start for a future agreement or at end for a former agreement. The existing Airtable Health formula and reports referencing Monthly Rent continue using the baseline.
- Resolve regular rent on the bill's due date. Apply a reviewed ongoing change to already-issued eligible bills in place, retaining their IDs, periods and due dates. Leave future unissued bills to normal generation. If an affected eligible period inside the horizon is missing, show its date and amount under **Create missing rent**. Create it once as part of the confirmed change only if the whole operation fits the time budget. Otherwise leave everything unchanged and flag the missing bill for manual review. Do not quietly backfill unrelated periods.
- Ordinary edits cover unpaid regular rent due today or later, through any future end date. Protect historical debt, paid or partially paid bills, part-month first charges, bonds and non-rent charges. If an earlier manual override is unclear, stop for review. Block the entire proposed change if an affected bill is protected. Resolve a conflicting one-off explicitly before a schedule change. Preserve later independent changes.
- Preserve `/pay` typed amounts and full-balance shortcut, partial receipts, `/reminder` ordering and `/moveout`'s inclusive billing end and warning about later bills. Check for a changed balance before payment confirmation. No new overpayment policy. Exceptional final bills, repayments and corrections stay manual. No complex departure workflow.

## Airtable model

The Telegram pivot adds no schema requirements. Keep the existing eight tables and their links. Let the server choose the environment's base. Validate parent links by ID on reads and writes. No Portfolio ID fields. Reject ambiguous or foreign selections. Revisit isolation before adding another landlord.

| Location | Agreed change |
|---|---|
| Properties | Use Name for the single property label. Add Rental Mode with Entire property, By room and By unit. Confirm existing modes before adoption. |
| Rooms | Reuse Property, Code, Default Rent and Status. Add Archived to Status. No separate display name, archive checkbox or property prefix field. |
| Tenants, Tenancies, Charges and Payments | Preserve existing links, dates, baselines, formulas and receipts. Update only eligible reviewed rent amounts. Leave ID documents and incoming transactions alone. |
| Rent Changes | One new table. Airtable supplies reciprocal links on Tenancies and Charges. Append decisions and show history under the corresponding tenancy. |

### Rent Changes fields

| Field | Type | Rule |
|---|---|---|
| Effective Date | Date, primary | First affected regular due date or selected bill's due date. Dates may repeat. |
| Tenancy | Single linked record | Required. Resolve from the selected agreement. |
| Type | Single select | Ongoing, One-off, Cancel or Restore. |
| Previous Amount | Currency | Applicable rate or actual bill before the decision. Populate automatically. |
| New Amount | Currency | Full resulting amount. Compute on cancellation and restoration. |
| Charge | Single linked record | Required for One-off and Restore, belonging to that tenancy. Empty for Ongoing and Cancel. |
| Reason | Text | Required for One-off and Restore. Optional for schedule changes. |

Use record creation metadata to order decisions about the same target. Stop on an ambiguous tie. Record identity comes from Airtable IDs. Attribution assumes the configured sole operator. No extra actor, status, timestamp or current-rate column.

For each tenancy and effective date, the last Ongoing row sets the rate and the last Cancel removes that date. Select the most recent surviving effective date on or before the bill date, falling back to the baseline. A Cancel amount is a historical snapshot. For each bill, the last One-off sets the override and Restore clears it. Keep the original history. Re-running generation must preserve existing rent and one-off amounts.

## Delivery boundaries and known limits

Extend the existing payment Worker and monthly generator. Keep shared rental rules free of I/O. Use the existing Airtable client, KV wizard session and Telegram per-operation confirmation protection. No new service, binding for shared locking or recovery interface.

The existing move-in confirmation budgets 49 seconds of the 50-second webhook deadline. Keep property, space and tenancy confirmations separate. Verify worst-case calls for each new or changed path. If a safe save cannot fit, show no misleading success and bring the specific constraint back for review before adding infrastructure or changing retry policy.

The bot and monthly job can still overlap. Checks catch changes visible when re-reading. Concurrent writes and partial Airtable saves remain possible. Verify uncertain results manually. Keep credentials and personal or financial values out of operational logs and notifications. Private chat messages may remain in Telegram history.

Preserve staging and production separation, existing endpoint security and approval-gated production deployment. Verify schema, capacity, automations, links and ambiguous legacy bills before adoption. Snapshot and compare IDs, balances, upcoming charges and reminders. Keep compatible billing logic on rollback once changes exist. Disable new management writes if required.

## Acceptance checks

1. Only `/portfolio` is added. It appears in help and the Telegram menu. No application website, redirect, separate login or portal deployment is required.
2. Verify private owner access, wrong-user/group denial, text and callback isolation, active wizard preservation, cancellation, stale taps, expiry, saving, pagination and duplicate confirmation.
3. Add whole-property, room and unit rentals. Save two rooms independently, cancel a third and resume later from saved records. Test incomplete whole-property setup, duplicate labels, unique codes, rename, archive, restore and Maintenance.
4. Hand the correct room to the existing move-in wizard. Verify direct and handover paths, returning renters, future occupancy, same-day conflict confirmation, nine vacant days and unpaid former debt.
5. Preserve first-rent rules, bond behaviour, leap February, day 28 cap and 60-day boundary. Check $631.23 for a $1,200 part-month move-in on 16 January. Re-confirm changed effects across the UTC cutoff.
6. Browse existing tenancies without writes. Verify current, upcoming and former summaries, baseline versus current rate, linked bills, receipts and change history.
7. Verify all seven fields, increases, decreases, replacement, cancellation, one-off revision and restore. Reproduce the $900 → $950 schedule and $850 February override. March remains $950. Protect paid bills and preserve the Health formula.
8. Verify monthly generation, manual reruns, date eligibility, missed periods, partial payments, stale balance confirmation and charge-level reminder order.
9. Keep routine move-out, later-charge warnings and historical access after turnover. No automatic deductions, refunds or new bond management.
10. Simulate interrupted and ambiguous writes. Check truthful partial results, no automatic repeat of an uncertain create, webhook budgets, staging adoption and compatible rollback.

## Backlog

- A future web interface, broader onboarding or multiple landlords, only if the need returns.
- New bond management, external tenancy imports, opening balances, payment splitting and credit accounts.
- Complex move-outs, mid-period rate changes and corrections to paid bills.
- Shared locking, persistent recovery across operations, automatic reconciliation and stronger protection from concurrent writes.
- Any wider change to chat privacy for existing commands requires its own decision.

## Scope of approval

The owner approved the conversation flow and implementation plan on 8 December 2026. No separate rent command is planned. Live schema changes, menu registration, messages and deployments remain separate actions.
