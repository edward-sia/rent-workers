import {
  AirtableClient, TABLES, formulaString, portfolioTables, rentChangesTable, toRentChange,
  ChargeSchema, TenancySchema, RoomSchema, TenantSchema, PropertySchema, PaymentSchema, RentChangeSchema,
  type AirtableEnv,
} from '@rent/airtable-client';
import type { RentalStore } from '@rent/database';
import { z } from 'zod';
import { safeFailure } from './errors';
import { writes } from './writes';

export async function verifyAirtableAccess(env: AirtableEnv, table: 'PAYMENTS' | 'CHARGES') {
  const client = new AirtableClient(env, { timeoutMs: 3000, retries: 0 });
  const rows = await client.fetchAll(TABLES[table], z.never(), { filterByFormula: 'FALSE()' });
  if (rows.length) throw Error('Unexpected probe response');
}

const paymentTenancy = TenancySchema.extend({
  // Ignore an unusable optional schedule without hiding the tenant.
  'Due Day': z.number().optional().transform(day => TenancySchema.shape['Due Day'].safeParse(day).data),
});
const active = 'OR({End Date} = BLANK(), IS_AFTER({End Date}, TODAY()))';
const roomFields = ['Code', 'Default Rent', 'Status'];
const billFields = ['Label', 'Balance', 'Status', 'Due Date', 'Tenancy'];
const historyFields = ['Effective Date', 'Tenancy', 'Type', 'Previous Amount', 'New Amount', 'Charge', 'Reason'];
const byId = (id: string) => 'RECORD_ID() = ' + formulaString(id);

function reader(client: AirtableClient): AirtableClient['fetchAll'] {
  return async (...args) => {
    try {
      return await client.fetchAll(...args);
    } catch (cause) {
      throw safeFailure(cause);
    }
  };
}

function once<T>(read: () => Promise<T>) {
  let result: Promise<T> | undefined;
  return () => (result ??= read());
}

export function createAirtableStore(
  env: AirtableEnv,
  client = new AirtableClient(env),
  pacedClient: (beforeAttempt: () => Promise<void>) => AirtableClient =
    beforeAttempt => new AirtableClient(env, { beforeAttempt }),
): RentalStore {
  let nextRequest = 0;
  const paced = pacedClient(async () => {
    const wait = nextRequest - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    nextRequest = Date.now() + 210;
  });
  const read = reader(client);
  const readPaced = reader(paced);
  function mappings() {
    const tables = portfolioTables(env);
    if (!tables) throw Error('Missing portfolio configuration');
    return tables;
  }
  const history = async (fetchRows: AirtableClient['fetchAll'], table: string) =>
    (await fetchRows(table, RentChangeSchema, { fields: historyFields })).map(toRentChange);

  return {
    ...writes(client, paced, mappings),
    readPortfolio() {
      const tables = mappings();
      return {
        properties: once(() => readPaced(tables.PROPERTIES, PropertySchema, { fields: ['Name', 'Rental Mode'] })),
        rooms: once(() => readPaced(TABLES.ROOMS, RoomSchema, { fields: ['Code', 'Property', 'Default Rent', 'Status'] })),
        tenancies: once(() => readPaced(TABLES.TENANCIES, TenancySchema, {
          fields: ['Label', 'Room', 'Tenant', 'Start Date', 'End Date', 'Monthly Rent', 'Due Day', 'Frequency'],
        })),
        renters: once(() => readPaced(TABLES.TENANTS, TenantSchema, { fields: ['Name'] })),
        charges: once(() => readPaced(TABLES.CHARGES, ChargeSchema, {
          fields: ['Label', 'Tenancy', 'Period', 'Due Date', 'Type', 'Amount', 'Balance', 'Status', 'Payments'],
        })),
        changes: once(() => history(readPaced, tables.RENT_CHANGES)),
        payments: once(() => readPaced(TABLES.PAYMENTS, PaymentSchema, {
          fields: ['Label', 'Charge', 'Amount', 'Paid Date', 'Method'],
        })),
      };
    },
    async readRooms() {
      const [rooms, agreements, properties] = await Promise.all([
        read(TABLES.ROOMS, RoomSchema, { fields: [...roomFields, 'Property'] }),
        read(TABLES.TENANCIES, TenancySchema, {
          fields: ['Label', 'Start Date', 'End Date', 'Room', 'Tenant', 'Balance'],
        }),
        read(mappings().PROPERTIES, PropertySchema, { fields: ['Name', 'Rental Mode'] }),
      ]);
      return { rooms, agreements, properties };
    },
    listRooms(id) {
      return read(TABLES.ROOMS, RoomSchema, {
        fields: roomFields, ...(id === undefined ? {} : { filterByFormula: byId(id) }),
      });
    },
    async findTenants(name) {
      const rows = await read(TABLES.TENANTS, TenantSchema, {
        fields: ['Name'], filterByFormula: '{Name} = ' + formulaString(name),
      });
      return rows.filter(t => t.fields.Name.toLowerCase() === name.toLowerCase()).map(t => t.id);
    },
    listActiveTenancies() {
      return read(TABLES.TENANCIES, TenancySchema, {
        fields: ['Label', 'Balance', 'Start Date', 'End Date', 'Room'], filterByFormula: active,
      });
    },
    async listMoveOutCharges(endDate, tenancyId) {
      const rows = await read(TABLES.CHARGES, ChargeSchema, {
        fields: billFields,
        filterByFormula: 'OR(NOT({Status} = "Paid"), IS_AFTER({Due Date}, ' + formulaString(endDate) + '))',
      });
      return rows.filter(row => row.fields.Tenancy?.includes(tenancyId));
    },
    reminderLabels: hooks => read(TABLES.TENANCIES, TenancySchema, { fields: ['Label'] }, hooks),
    async listOutstanding({ purpose, tenancyId }, hooks) {
      const rows = await read(TABLES.CHARGES, ChargeSchema, {
        fields: purpose === 'reminder' ? [...billFields, 'Type'] : billFields,
        filterByFormula: 'NOT({Status} = "Paid")',
      }, hooks);
      return tenancyId === undefined ? rows : rows.filter(r => r.fields.Tenancy?.includes(tenancyId));
    },
    listPaymentTenancies() {
      // Preserve TODAY() in the base for legacy eligibility.
      return read(TABLES.TENANCIES, paymentTenancy, {
        fields: ['Label', 'Balance', 'Due Day', 'Start Date', 'End Date'],
        filterByFormula: 'OR({End Date} = BLANK(), IS_AFTER({End Date}, TODAY()), {Balance} > 0)',
      });
    },
    async getPaymentTenancy(id) {
      const rows = await read(TABLES.TENANCIES, TenancySchema, {
        fields: env.RENT_CHANGES_TABLE_ID ? ['Label', 'Tenant'] : ['Label'], filterByFormula: byId(id),
      });
      return rows.find(r => r.id === id)?.fields;
    },
    async getTenantName(id) {
      const rows = await read(TABLES.TENANTS, TenantSchema, { fields: ['Name'], filterByFormula: byId(id) });
      return rows.find(r => r.id === id)?.fields.Name;
    },
    async getCharge(id) {
      const rows = await read(TABLES.CHARGES, ChargeSchema, {
        fields: ['Label', 'Balance', 'Tenancy'], filterByFormula: byId(id),
      });
      return rows.find(r => r.id === id)?.fields;
    },
    async reviewPayment(chargeId, tenancyId) {
      const [charges, tenancies] = await Promise.all([
        read(TABLES.CHARGES, ChargeSchema, {
          fields: ['Label', 'Balance', 'Tenancy', 'Status'], filterByFormula: byId(chargeId),
        }),
        read(TABLES.TENANCIES, TenancySchema, {
          fields: ['Label', 'Tenant'], filterByFormula: byId(tenancyId),
        }),
      ]);
      return {
        charge: charges.find(r => r.id === chargeId)?.fields,
        tenancy: tenancies.find(r => r.id === tenancyId)?.fields,
      };
    },
    async readGeneration(period) {
      const table = rentChangesTable(env);
      const tenancies = await read(TABLES.TENANCIES, TenancySchema, {
        fields: ['Label', 'Monthly Rent', 'Start Date', 'End Date', 'Due Day', ...(table ? ['Frequency'] : [])],
        filterByFormula: active,
      });
      const existing = await read(TABLES.CHARGES, ChargeSchema, table ? {
        fields: ['Label', 'Period', 'Tenancy', 'Due Date', 'Type'],
      } : {
        fields: ['Label', 'Period', 'Tenancy'], filterByFormula: '{Period} = ' + formulaString(period),
      });
      return { tenancies, existing, changes: table ? await history(read, table) : undefined };
    },
  };
}
