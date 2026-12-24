# @rent/airtable-client

Offline comparison client for synthetic fixtures only. Neither Worker ships this dependency.

## API

```ts
import {
  AirtableClient,
  ChargeSchema,
  PaymentSchema,
  RoomSchema,
  TABLES,
  TenancySchema,
  TenantSchema,
  formulaString,
} from '@rent/airtable-client';

const client = new AirtableClient({
  AIRTABLE_TOKEN:   env.AIRTABLE_TOKEN,
  AIRTABLE_BASE_ID: env.AIRTABLE_BASE_ID,
});

const tenancies = await client.fetchAll(
  TABLES.TENANCIES,
  TenancySchema,
  { fields: ['Label', 'Monthly Rent'] },
);

const charge = await client.create(
  TABLES.CHARGES,
  ChargeSchema,
  { Label: 'Example 2026-05 Rent', Tenancy: ['rec123'], Amount: 1650 },
);

const payment = await client.create(
  TABLES.PAYMENTS,
  PaymentSchema,
  { Label: 'Example 2026-05-01 $1,650.00', Charge: [charge.id], Amount: 1650 },
);

// PATCH one record; only the given fields change.
const room = await client.update(
  TABLES.ROOMS,
  RoomSchema,
  'rec123',
  { Status: 'Occupied' },
);

// Build a filterByFormula value from user text (escapes `\` and `"`).
const tenants = await client.fetchAll(TABLES.TENANTS, TenantSchema, {
  filterByFormula: `{Name} = ${formulaString('Sun Peng')}`,
});
```

The fixed `TABLES` IDs cover tenancies, charges, payments, tenants and rooms.

## Portfolio records

Use `portfolioTables(env)` with the environment's verified `PROPERTIES_TABLE_ID` and
`RENT_CHANGES_TABLE_ID`. It returns `undefined` when neither is set. Partial mappings,
malformed IDs and collisions fail. The monthly generator can use `rentChangesTable(env)`
with the rent history ID alone. Keep this mapping while dated rents exist, including
when Telegram management is disabled. Always use the server's configured base.

- `PropertySchema` reads Name and Rental Mode. `RoomSchema` preserves the Property link,
  validates the code and optional default rent, and distinguishes Maintenance and Archived.
  Older projections can omit Property. Require exactly one matching parent for portfolio operations.
- `ChargeSchema` preserves Payments links. Select the field explicitly when checking bills.
- `RentChangeSchema` validates the [seven fields](../../docs/superpowers/specs/2026-12-06-personal-property-onboarding-design.md#rent-changes-fields).
  Parse the full decision before appending it. One-off and Restore require one bill and a reason.
  Schedule changes leave Charge empty. Never send computed fields.
- `toRentChange(record)` requires Airtable's creation timestamp and returns record IDs,
  dates and integer cents. The caller must verify the selected bill belongs to the tenancy,
  matches the effective date and is eligible. Resolve competing decisions using the shared tenancy rules.

## Behavior

- Follows Airtable pagination until `offset` is exhausted.
- Serializes `fields[]` query params in Airtable's expected bracket notation.
- Parses every returned record's fields with the supplied Zod schema and retains optional `createdTime` metadata.
- Rejects duplicate IDs in a list and mismatched update response IDs. Check uncertain writes in Airtable before retrying.
- Includes field-path details in schema mismatch errors.
- Accepts current Charge status values used by the Workers, including `Due`, `Unpaid`, `Partial`, `Paid`, and `Overdue`.
- Applies a 10 second timeout per attempt by default, including the response body. If a list page times out, the retry requests the same offset.
- `fetchAll` accepts an optional fourth argument, `onTimeout`, called once for each expired attempt with the one-based page number, one-based attempt number, and `headersReceived` flag.
- The same argument also accepts an object with optional `onTimeout` and `onRetry` callbacks. `onRetry` runs when an extra attempt starts for the current page.
- `update` sends a PATCH to one record and parses the returned fields with the schema.
- Retries GET and PATCH requests up to two times after a network error, a timeout or a 5xx response. GET and PATCH are safe to send again.
- Sends a POST (`create`) once. A POST that gets a 5xx, a timeout or a network error throws straight away. Airtable may still have created the record, so check before creating it again.
- Fails fast on 4xx responses.

## Historical schema checks

Run `npm test -- schema-check` from the repository root. The fixture accepts intercepted metadata and uses an invalid network destination. The scheduled poller has been retired.

## Adding Tables or Fields

1. Add table IDs to `src/tables.ts`.
2. Add or update schemas in `src/schemas.ts`.
3. Add schema tests under `test/`.
4. Update any worker README that depends on the new fields.
5. Update the required-field list in `scripts/test/check-airtable-schema.ts`.
