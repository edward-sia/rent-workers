import {
  type AirtableClient, AirtableUpdateError, ChargeSchema, PaymentSchema, PropertySchema, RentChangeSchema,
  RoomSchema, TABLES, TenancySchema, TenantSchema,
} from '@rent/airtable-client';
import { safeFailure } from './errors';
import { buildBondCharge, buildRentCharge } from '@rent/tenancy';
import type { NewRoom, RentalStore, RentBill, Review, SaveResult } from '@rent/database';

type Commands = Pick<RentalStore, 'moveIn' | 'moveOut' | 'recordPayment' | 'saveProperty'
  | 'saveRoom' | 'applyRentDecision' | 'generateRent'>;

function verify(ok: unknown): asserts ok {
  if (!ok) throw Error('Unverified write');
}

// Record an ID only after the write and its response checks have succeeded.
// A failure stops the sequence. Never retry a create or roll back the known prefix.
async function save(
  review: Review | undefined,
  write: (confirm: (id: string, cents?: number) => void) => Promise<void>,
): Promise<SaveResult> {
  const ids: string[] = [];
  const amounts: SaveResult['amounts'] = [];
  if (review && (!review.operationId || review.expected !== review.current)) {
    return { status: 'conflict', ids, amounts, error: Error('Review changed') };
  }
  try {
    await write((id, cents) => {
      ids.push(id);
      if (cents !== undefined) amounts.push({ id, cents });
    });
    return { status: 'committed', ids, amounts };
  } catch (cause) {
    const error = safeFailure(cause);
    const retried = cause instanceof AirtableUpdateError && cause.retried;
    const rejected = !retried && /^HTTP 4/.test(error.message) && error.message !== 'HTTP 408';
    if (ids.length) return { status: 'partial', ids, amounts, error, uncertain: !rejected };
    return { status: rejected ? 'unchanged' : 'unknown', ids, amounts, error };
  }
}

function exactCents(amount: number): number | undefined {
  const cents = Number(amount.toFixed(2).replace('.', ''));
  return Number.isSafeInteger(cents) && cents / 100 === amount ? cents : undefined;
}

function rentFields(bill: RentBill) {
  return buildRentCharge({
    tenancyId: bill.tenancyId, tenancyLabel: bill.tenancyLabel, period: bill.period,
    dueDate: bill.dueDate, amount: bill.legacyAmount ?? bill.amountCents / 100,
  });
}

export function writes(
  client: AirtableClient, paced: AirtableClient,
  mappings: () => { PROPERTIES: string; RENT_CHANGES: string },
): Commands {
  async function addRoom(propertyId: string, room: NewRoom) {
    const saved = await paced.create(TABLES.ROOMS, RoomSchema, {
      Code: room.code, Property: [propertyId], 'Default Rent': room.rentCents / 100, Status: 'Vacant',
    });
    const f = saved.fields;
    verify(f.Property?.length === 1 && f.Property[0] === propertyId && f.Code === room.code &&
      f['Default Rent'] === room.rentCents / 100 && f.Status === 'Vacant');
    return saved.id;
  }
  return {
    recordPayment: input => save(input, async confirm => {
      const paid = await client.create(TABLES.PAYMENTS, PaymentSchema, {
        Label: input.label, Charge: [input.chargeId], Amount: input.amountCents / 100,
        'Paid Date': input.paidDate, Method: input.method, Notes: input.notes,
      });
      confirm(paid.id, input.amountCents);
    }),
    moveIn: input => save(input, async confirm => {
      let tenantId = input.tenantId;
      if (!tenantId) {
        const tenant = await client.create(TABLES.TENANTS, TenantSchema, {
          Name: input.name, ...(input.notes ? { Notes: input.notes } : {}),
        });
        confirm(tenant.id);
        tenantId = tenant.id;
      }
      const lease = await client.create(TABLES.TENANCIES, TenancySchema, {
        Label: input.label, Room: [input.roomId], Tenant: [tenantId], 'Start Date': input.start,
        'Due Day': input.dueDay, 'Monthly Rent': input.monthlyRent, Frequency: 'Monthly',
      });
      confirm(lease.id, exactCents(input.monthlyRent));
      for (const bill of input.bills) {
        const fields = buildRentCharge({ tenancyId: lease.id, tenancyLabel: input.label, ...bill });
        confirm((await client.create(TABLES.CHARGES, ChargeSchema, fields)).id, exactCents(fields.Amount));
      }
      if (input.roomStatus) {
        confirm((await client.update(TABLES.ROOMS, RoomSchema, input.roomId, { Status: input.roomStatus })).id);
      }
      if (input.bond > 0) {
        const fields = buildBondCharge({
          tenancyId: lease.id, tenancyLabel: input.label, dueDate: input.start, amount: input.bond,
        });
        confirm((await client.create(TABLES.CHARGES, ChargeSchema, fields)).id, exactCents(fields.Amount));
      }
    }),
    moveOut: input => save(input, async confirm => {
      confirm((await client.update(TABLES.TENANCIES, TenancySchema, input.tenancyId, {
        'End Date': input.endDate,
      })).id);
      if (input.room) {
        confirm((await client.update(TABLES.ROOMS, RoomSchema, input.room.id, { Status: input.room.status })).id);
      }
    }),
    saveProperty: input => save(input, async confirm => {
      const table = mappings().PROPERTIES;
      if (input.kind === 'rename') {
        const saved = await paced.update(table, PropertySchema, input.id, { Name: input.name });
        verify(saved.fields.Name === input.name);
        confirm(saved.id);
        return;
      }
      const saved = await paced.create(table, PropertySchema, { Name: input.name, 'Rental Mode': input.mode });
      verify(saved.fields.Name === input.name && saved.fields['Rental Mode'] === input.mode);
      confirm(saved.id);
      if (input.room) confirm(await addRoom(saved.id, input.room), input.room.rentCents);
    }),
    saveRoom: input => save(input, async confirm => {
      if (input.kind === 'addRoom') {
        confirm(await addRoom(input.propertyId, input.room), input.room.rentCents);
        return;
      }
      const edit = input.patch;
      const patch = 'status' in edit ? { Status: edit.status } : 'code' in edit
        ? { Code: edit.code } : { 'Default Rent': edit.rentCents / 100 };
      const saved = await paced.update(TABLES.ROOMS, RoomSchema, input.id, patch);
      const f = saved.fields;
      verify(f.Property?.length === 1 && f.Property[0] === input.propertyId);
      verify('status' in edit ? f.Status === edit.status : 'code' in edit
        ? f.Code === edit.code : f['Default Rent'] === edit.rentCents / 100);
      confirm(saved.id, 'rentCents' in edit ? edit.rentCents : undefined);
    }),
    applyRentDecision: input => save(input, async confirm => {
      const c = input.change;
      const fields = RentChangeSchema.parse({
        'Effective Date': c.effectiveDate, Tenancy: [c.tenancyId], Type: c.type,
        'Previous Amount': c.previousCents / 100, 'New Amount': c.newCents / 100,
        ...(c.chargeId ? { Charge: [c.chargeId] } : {}), ...(c.reason ? { Reason: c.reason } : {}),
      });
      const saved = await paced.create(mappings().RENT_CHANGES, RentChangeSchema, fields);
      const f = saved.fields;
      verify(saved.createdTime && f.Tenancy[0] === c.tenancyId && f.Type === c.type &&
        f['New Amount'] === fields['New Amount'] && f['Previous Amount'] === fields['Previous Amount'] &&
        f['Effective Date'] === c.effectiveDate && f.Charge?.[0] === c.chargeId && f.Reason === c.reason);
      confirm(saved.id, c.newCents);
      for (const update of input.updates) {
        const amount = update.newCents / 100;
        const revised = await paced.update(TABLES.CHARGES, ChargeSchema, update.id, { Amount: amount });
        const b = revised.fields;
        verify(b.Amount === amount && b.Tenancy?.length === 1 && b.Tenancy[0] === c.tenancyId &&
          b['Due Date'] === update.due && b.Balance === amount);
        confirm(revised.id, update.newCents);
      }
      for (const bill of input.missing) {
        const rent = rentFields(bill);
        const created = await paced.create(TABLES.CHARGES, ChargeSchema, rent);
        const b = created.fields;
        verify(b.Tenancy?.length === 1 && b.Tenancy[0] === c.tenancyId && b.Amount === rent.Amount &&
          b.Period === rent.Period && b.Type === 'Rent' && b['Due Date'] === bill.dueDate && b.Balance === rent.Amount);
        confirm(created.id, bill.amountCents);
      }
    }),
    generateRent: bill => save(undefined, async confirm => {
      confirm((await client.create(TABLES.CHARGES, ChargeSchema, rentFields(bill))).id, bill.legacyAmount === undefined ? bill.amountCents : undefined);
    }),
  };
}
