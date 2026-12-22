import type { DatasetRead } from '@rent/database/selection';
import type { Charge, Payment, RentalStore, Room, Row, Tenancy } from '@rent/database';
import type { RentChange } from '@rent/tenancy';
import type { Connection } from './connection';

type Stored = { id: string; created_at: string };
type Lease = Stored & {
  label: string;
  room_id: string | null;
  tenant_id: string | null;
  start_date: string | null;
  end_date: string | null;
  due_day: number | null;
  monthly_cents: number | null;
  frequency: string | null;
  balance: number;
};
type Bill = Stored & {
  label: string;
  tenancy_id: string;
  period: string | null;
  kind: string | null;
  due_date: string | null;
  amount_cents: number;
  paid_cents: number;
  receipts?: string;
};

function row<T>(r: Stored, fields: T): Row<T> {
  return { id: r.id, createdTime: r.created_at, fields };
}
function memo<T>(load: () => Promise<T>) {
  let cached: Promise<T> | undefined;
  return () => (cached ??= load());
}

const leaseQuery = `SELECT t.*, coalesce((
  SELECT sum(c.amount_cents - c.paid_cents) FROM charges c WHERE c.tenancy_id=t.id
),0) AS balance FROM tenancies t`;
const outstanding = 'amount_cents > paid_cents';
export const reminderQuery = 'SELECT * FROM charges WHERE ' + outstanding + ' ORDER BY due_date,tenancy_id';
export const paymentQuery =
  'SELECT * FROM charges WHERE tenancy_id=? AND ' + outstanding + ' ORDER BY due_date';

const labelsQuery = 'SELECT id,created_at,label FROM tenancies';
const pickerQuery = `SELECT * FROM (${leaseQuery}) WHERE end_date IS NULL OR end_date>? OR balance>0`;
const chargeQuery = 'SELECT * FROM charges WHERE id=?';
const propertiesQuery = 'SELECT id,created_at,name,mode FROM properties ORDER BY rowid';
const roomsQuery = 'SELECT * FROM rooms ORDER BY rowid';
const billColumns = 'id created_at tenancy_id label kind period due_date amount_cents paid_cents';
const outstandingBills = { sql: reminderQuery, columns: billColumns };

export const initialReads = {
  reminder: () => [{ sql: labelsQuery, columns: 'id created_at label' }, outstandingBills],
  tenants: (today: string) => [
    {
      sql: pickerQuery,
      argument: today,
      columns:
        'id created_at label room_id tenant_id start_date end_date due_day monthly_cents frequency balance',
    },
    outstandingBills,
  ],
  charge: (id: string) => [{ sql: chargeQuery, argument: id, columns: billColumns }],
  portfolio: () => [
    { sql: roomsQuery, columns: 'id created_at code default_cents status property_id' },
    { sql: propertiesQuery, columns: 'id created_at name mode' },
  ],
} satisfies Record<string, (...args: string[]) => DatasetRead[]>;

function lease(r: Lease): Row<Tenancy> {
  return row(r, {
    Label: r.label,
    Room: r.room_id ? [r.room_id] : undefined,
    Tenant: r.tenant_id ? [r.tenant_id] : undefined,
    'Monthly Rent': r.monthly_cents == null ? undefined : r.monthly_cents / 100,
    'Start Date': r.start_date ?? undefined,
    'End Date': r.end_date ?? undefined,
    'Due Day': r.due_day ?? undefined,
    Frequency: r.frequency ?? undefined,
    Balance: r.balance / 100,
  });
}

function bill(r: Bill, today: string): Row<Charge> {
  const balance = r.amount_cents - r.paid_cents;
  const status =
    balance <= 0 ? 'Paid' : r.due_date && r.due_date < today ? 'Overdue' : r.paid_cents ? 'Partial' : 'Due';
  return row(r, {
    Label: r.label,
    Tenancy: [r.tenancy_id],
    Type: r.kind ?? undefined,
    Period: r.period ?? undefined,
    'Due Date': r.due_date ?? undefined,
    Amount: r.amount_cents / 100,
    Balance: balance / 100,
    Status: status,
    Payments: r.receipts ? JSON.parse(r.receipts) : undefined,
  });
}

export function queries({ all }: Pick<Connection, 'all'>, businessDate: string) {
  async function properties() {
    const rows = await all<Stored & { name: string; mode: 'By room' | 'By unit' | 'Entire property' }>(
      propertiesQuery,
    );
    return rows.map((r) => row(r, { Name: r.name, 'Rental Mode': r.mode }));
  }
  async function rooms(id?: string) {
    const rows = await all<
      Stored & {
        code: string;
        default_cents: number | null;
        status: Room['Status'] | null;
        property_id: string | null;
      }
    >(id === undefined ? roomsQuery : 'SELECT * FROM rooms WHERE id=?', ...(id === undefined ? [] : [id]));
    return rows.map((r) =>
      row(r, {
        Code: r.code,
        Status: r.status ?? undefined,
        'Default Rent': r.default_cents == null ? undefined : r.default_cents / 100,
        Property: r.property_id ? [r.property_id] : undefined,
      }),
    );
  }
  async function agreements() {
    return (await all<Lease>(leaseQuery + ' ORDER BY t.rowid')).map(lease);
  }
  async function renters() {
    return (await all<Stored & { name: string }>('SELECT * FROM tenants ORDER BY rowid')).map((r) =>
      row(r, { Name: r.name }),
    );
  }
  async function changes() {
    const records = await all<
      Stored & {
        tenancy_id: string;
        charge_id: string | null;
        kind: RentChange['type'];
        effective_date: string;
        previous_cents: number;
        new_cents: number;
        reason: string | null;
      }
    >('SELECT * FROM rent_changes ORDER BY created_at,rowid');
    return records.map((r) => ({
      id: r.id,
      type: r.kind,
      tenancyId: r.tenancy_id,
      effectiveDate: r.effective_date,
      createdTime: r.created_at,
      previousCents: r.previous_cents,
      newCents: r.new_cents,
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.charge_id ? { chargeId: r.charge_id } : {}),
    }));
  }
  async function payments(): Promise<Row<Payment>[]> {
    const rows = await all<
      Stored & {
        charge_id: string;
        label: string;
        amount_cents: number;
        paid_date: string | null;
        method: string | null;
      }
    >('SELECT * FROM payments ORDER BY rowid');
    return rows.map((r) =>
      row(r, {
        Label: r.label,
        Charge: [r.charge_id],
        Amount: r.amount_cents / 100,
        'Paid Date': r.paid_date ?? undefined,
        Method: r.method ?? undefined,
      }),
    );
  }
  async function getCharge(id: string) {
    const found = (await all<Bill>(chargeQuery, id))[0];
    return found && bill(found, businessDate).fields;
  }
  async function getPaymentTenancy(id: string) {
    const found = (await all<Lease>(leaseQuery + ' WHERE t.id=?', id))[0];
    return found && lease(found).fields;
  }
  return {
    readPortfolio(today) {
      return {
        properties: memo(properties),
        rooms: memo(rooms),
        renters: memo(renters),
        tenancies: memo(agreements),
        changes: memo(changes),
        payments: memo(payments),
        charges: memo(async () =>
          (
            await all<Bill>(`SELECT c.*,
          (SELECT json_group_array(id) FROM payments WHERE charge_id=c.id) AS receipts
          FROM charges c ORDER BY c.rowid`)
          ).map((r) => bill(r, today)),
        ),
      };
    },
    async readRooms() {
      const [spaces, leases, assets] = await Promise.all([rooms(), agreements(), properties()]);
      return { rooms: spaces, agreements: leases, properties: assets };
    },
    listRooms: rooms,
    async findTenants(name) {
      // SQLite NOCASE only folds ASCII. Include non-ASCII names for the existing JS comparison.
      const rows = await all<{ id: string; name: string }>(
        'SELECT id,name FROM tenants WHERE name=? COLLATE NOCASE OR length(name)<>length(CAST(name AS BLOB)) ORDER BY rowid',
        name,
      );
      return rows.filter((r) => r.name.toLowerCase() === name.toLowerCase()).map((r) => r.id);
    },
    async listActiveTenancies(today) {
      return (
        await all<Lease>(leaseQuery + ' WHERE end_date IS NULL OR end_date>? ORDER BY t.rowid', today)
      ).map(lease);
    },
    async listMoveOutCharges(endDate, tenancyId) {
      const rows = await all<Bill>(
        `SELECT * FROM charges WHERE tenancy_id=? AND
        (amount_cents>paid_cents OR due_date>?) ORDER BY due_date`,
        tenancyId,
        endDate,
      );
      return rows.map((r) => bill(r, businessDate));
    },
    async reminderLabels() {
      return (await all<Stored & { label: string }>(labelsQuery)).map((r) => row(r, { Label: r.label }));
    },
    async listOutstanding({ tenancyId, today }) {
      const rows =
        tenancyId === undefined ? await all<Bill>(reminderQuery) : await all<Bill>(paymentQuery, tenancyId);
      return rows.map((r) => bill(r, today));
    },
    async listPaymentTenancies(today) {
      return (await all<Lease>(pickerQuery, today)).map(lease);
    },
    getPaymentTenancy,
    getCharge,
    async getTenantName(id) {
      return (await all<{ name: string }>('SELECT name FROM tenants WHERE id=?', id))[0]?.name;
    },
    async reviewPayment(chargeId, tenancyId) {
      const [charge, tenancy] = await Promise.all([getCharge(chargeId), getPaymentTenancy(tenancyId)]);
      return { charge, tenancy };
    },
    async readGeneration() {
      const [tenancies, records, decisions] = await Promise.all([
        all<Lease>(leaseQuery + ' WHERE end_date IS NULL OR end_date>? ORDER BY t.rowid', businessDate),
        all<Bill>('SELECT * FROM charges ORDER BY rowid'),
        changes(),
      ]);
      return {
        tenancies: tenancies.map(lease),
        existing: records.map((r) => bill(r, businessDate)),
        changes: decisions,
      };
    },
  } satisfies Partial<RentalStore>;
}
