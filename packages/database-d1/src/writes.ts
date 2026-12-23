import { ArchiveUnavailable, type RecoveryArchive } from './archive';
import { rentalSchemaVersion } from './schema';
import type { RentalStore, RentBill, Review, SaveResult } from '@rent/database';
import { buildBondCharge, buildRentCharge, calendarTime } from '@rent/tenancy';
import { type Connection, unavailable } from './connection';

type Commands = Pick<
  RentalStore,
  'moveIn' | 'moveOut' | 'recordPayment' | 'saveProperty' | 'saveRoom' | 'applyRentDecision' | 'generateRent'
>;
type Effect = { id: string; cents?: number };
type Step = { statement: D1PreparedStatement; effect: Effect };
const newId = () => 'rec' + crypto.randomUUID().replaceAll('-', '').slice(0, 24);
const failed = (status: 'unknown' | 'conflict'): SaveResult => ({
  status,
  ids: [],
  amounts: [],
  error: status === 'unknown' ? unavailable() : Error('Review changed'),
});
function applied(effects: Effect[]): SaveResult {
  return {
    status: 'committed',
    ids: effects.map((e) => e.id),
    amounts: effects.flatMap(({ id, cents }) => (cents === undefined ? [] : [{ id, cents }])),
  };
}
function cents(value: number) {
  const n = Number(value.toFixed(2).replace('.', ''));
  if (!Number.isSafeInteger(n) || n <= 0 || n / 100 !== value) throw Error('Invalid amount');
  return n;
}

async function fingerprint(kind: string, input: Review) {
  // Do not store names, notes or the Telegram review payload in the operation journal.
  const bytes = new TextEncoder().encode(JSON.stringify([kind, input]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function constraint(error: unknown) {
  return error instanceof Error && /constraint failed|stale_review|paid bill|immutable/i.test(error.message);
}

export function writes(
  { db, prepare: q, revision }: Connection,
  today: string,
  journal = false,
  archive?: RecoveryArchive,
) {
  async function commit<T>(operation: string, statements: D1PreparedStatement[], expectedRows?: number) {
    if (!journal) return db.batch<T>(statements);
    const business = [
      q('INSERT INTO write_context VALUES(1,?)', operation),
      ...statements,
      q('DELETE FROM write_context WHERE singleton=1'),
    ];
    if (!archive) return (await db.batch<T>(business)).slice(1, -1);
    const reservation = await archive.reserve(db, operation).catch(() => {
      throw new ArchiveUnavailable();
    });
    const history = () =>
      q('SELECT * FROM recovery_changes WHERE sequence>? ORDER BY sequence', reservation.previous);
    let results: D1Result<T>[];
    try {
      results = await db.batch<T>([
        q(
          'INSERT INTO write_guard SELECT 0 WHERE (SELECT coalesce(max(sequence),0) FROM recovery_changes)<>?',
          reservation.previous,
        ),
        ...business,
        history(),
      ]);
    } catch (error) {
      try {
        const rows = (await history().all()).results;
        if (!rows.length && !constraint(error)) throw new ArchiveUnavailable();
        await reservation.complete(rows);
      } catch {
        throw new ArchiveUnavailable();
      }
      throw error;
    }
    const effects = results.slice(2, -2);
    const evidence = results.at(-1)?.results;
    if (!evidence || evidence.length !== (expectedRows ?? effects[1]?.results.length))
      throw new ArchiveUnavailable();
    await reservation.complete(evidence).catch(() => {
      throw new ArchiveUnavailable();
    });
    return effects;
  }
  // A failed CHECK aborts every statement in D1's batch, including the operation claim.
  const guard = (version: number) =>
    q(
      `INSERT INTO write_guard SELECT 0
    WHERE NOT EXISTS(SELECT 1 FROM rental_meta WHERE version=? AND revision=?)`,
      rentalSchemaVersion,
      version,
    );
  const changed = () => q('INSERT INTO write_guard SELECT 0 WHERE changes() <> 1');
  const step = (statement: D1PreparedStatement, id: string, cents?: number): Step => ({
    statement,
    effect: { id, cents },
  });

  async function save(kind: string, input: Review, build: () => Step[]): Promise<SaveResult> {
    if (!input.operationId || input.expected !== input.current) return failed('conflict');
    let plan: Step[];
    try {
      plan = build();
    } catch {
      return failed('conflict');
    }
    const signature = await fingerprint(kind, input);
    const result = applied(plan.map((s) => s.effect));
    try {
      const snapshot = await revision();
      await commit(
        input.operationId,
        [
          guard(snapshot),
          q(
            'INSERT INTO operations(id,fingerprint,result) VALUES(?,?,?)',
            input.operationId,
            signature,
            JSON.stringify(result),
          ),
          ...plan.flatMap((s) => [s.statement, changed()]),
        ],
        plan.length,
      );
      return result;
    } catch (error) {
      if (error instanceof ArchiveUnavailable) return failed('unknown');
      // Resolve races and response loss by reading the prior outcome. Never replay a write.
      try {
        const prior = await q(
          'SELECT fingerprint,result FROM operations WHERE id=?',
          input.operationId,
        ).first<{ fingerprint: string; result: string }>();
        if (prior) return prior.fingerprint === signature ? JSON.parse(prior.result) : failed('conflict');
      } catch {
        return failed('unknown');
      }
      return failed(constraint(error) ? 'conflict' : 'unknown');
    }
  }

  function room(propertyId: string, code: string, rent: number) {
    const id = newId();
    return step(
      q(
        `INSERT INTO rooms(id,property_id,code,default_cents,status)
      SELECT ?,id,?,?,'Vacant' FROM properties p WHERE id=? AND
      (mode<>'Entire property' OR NOT EXISTS (SELECT 1 FROM rooms WHERE property_id=p.id))`,
        id,
        code,
        rent,
        propertyId,
      ),
      id,
      rent,
    );
  }
  function charge(
    tenancyId: string,
    label: string,
    kind: string,
    period: string | null,
    due: string,
    amount: number,
  ) {
    const id = newId();
    return step(
      q(
        `INSERT INTO charges(id,tenancy_id,label,kind,period,due_date,amount_cents)
      VALUES(?,?,?,?,?,?,?)`,
        id,
        tenancyId,
        label,
        kind,
        period,
        due,
        amount,
      ),
      id,
      amount,
    );
  }
  function rent(b: RentBill) {
    if (b.legacyAmount !== undefined) throw Error('Fractional cents');
    const fields = buildRentCharge({ ...b, amount: b.amountCents / 100 });
    return charge(b.tenancyId, fields.Label, 'Rent', b.period, b.dueDate, b.amountCents);
  }
  const setStatus = (id: string, status: string) =>
    step(
      q(
        "UPDATE rooms SET status=? WHERE id=? AND coalesce(status,'') NOT IN ('Archived','Maintenance')",
        status,
        id,
      ),
      id,
    );

  // One set-based insert even when hundreds of tenancies are eligible. Validate each
  // candidate before submitting, and only accept rows that still match the preview.
  async function generateRents(bills: RentBill[]): Promise<SaveResult[]> {
    if (!bills.length) return [];
    const rows = bills.map((b) => {
      try {
        calendarTime(b.dueDate);
        if (
          b.legacyAmount !== undefined ||
          !Number.isSafeInteger(b.amountCents) ||
          b.amountCents < 1 ||
          b.period !== b.dueDate.slice(0, 7)
        )
          return null;
        return {
          id: newId(),
          lease: b.tenancyId,
          due: b.dueDate,
          period: b.period,
          cents: b.amountCents,
          label: buildRentCharge({ ...b, amount: b.amountCents / 100 }).Label,
        };
      } catch {
        return null;
      }
    });
    const payload = JSON.stringify(rows.filter(Boolean));
    try {
      const snapshot = await revision();
      const results = await commit<{ id: string }>(`billing:${crypto.randomUUID()}`, [
        q(
          'INSERT INTO write_guard SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM rental_meta WHERE version=?)',
          rentalSchemaVersion,
        ),
        q(
          `INSERT INTO charges(id,tenancy_id,kind,period,due_date,amount_cents,label)
          SELECT json_extract(j.value,'$.id'),t.id,'Rent',json_extract(j.value,'$.period'),
            json_extract(j.value,'$.due'),json_extract(j.value,'$.cents'),json_extract(j.value,'$.label')
          FROM json_each(?) j JOIN tenancies t ON t.id=json_extract(j.value,'$.lease')
          WHERE t.billing_revision <= ? AND (t.start_date IS NULL OR t.start_date<=json_extract(j.value,'$.due'))
            AND (t.end_date IS NULL OR t.end_date>=json_extract(j.value,'$.due'))
          ON CONFLICT(tenancy_id,period) WHERE kind='Rent' AND period IS NOT NULL DO NOTHING
          RETURNING id`,
          payload,
          snapshot,
        ),
      ]);
      const created = new Set(results[1]!.results.map((r) => r.id));
      return rows.map((r) => (r && created.has(r.id) ? applied([r]) : failed('conflict')));
    } catch (error) {
      if (error instanceof ArchiveUnavailable) return rows.map(() => failed('unknown'));
      if (constraint(error)) return rows.map(() => failed('conflict'));
      // The INSERT may have committed. Match only this attempt's preallocated IDs
      // and business fields. A different run's bill is never evidence of our save.
      try {
        const matched = await q(
          `SELECT c.id FROM json_each(?) j JOIN charges c ON c.id=json_extract(j.value,'$.id')
           WHERE c.kind='Rent' AND c.tenancy_id=json_extract(j.value,'$.lease')
             AND c.period=json_extract(j.value,'$.period') AND c.due_date=json_extract(j.value,'$.due')
             AND c.amount_cents=json_extract(j.value,'$.cents')`,
          payload,
        ).all<{ id: string }>();
        const ids = new Set(matched.results.map((r) => r.id));
        return rows.map((r) => (r && ids.has(r.id) ? applied([r]) : failed('unknown')));
      } catch {
        return rows.map(() => failed('unknown'));
      }
    }
  }

  return {
    generateRents,
    async generateRent(bill) {
      return (await generateRents([bill]))[0]!;
    },
    recordPayment: (p) =>
      save('payment', p, () => {
        if (!Number.isSafeInteger(p.amountCents) || p.amountCents <= 0) throw Error('Invalid payment');
        const id = newId();
        return [
          step(
            q(
              `INSERT INTO payments(id,charge_id,amount_cents,label,method,paid_date,notes)
        SELECT ?,id,?,?,?,?,? FROM charges WHERE id=? AND amount_cents>paid_cents
          AND amount_cents-paid_cents=?`,
              id,
              p.amountCents,
              p.label,
              p.method,
              p.paidDate,
              p.notes,
              p.chargeId,
              p.expectedBalanceCents ?? null,
            ),
            id,
            p.amountCents,
          ),
        ];
      }),
    saveProperty: (p) =>
      save('property', p, () => {
        if (p.kind === 'rename')
          return [step(q('UPDATE properties SET name=? WHERE id=?', p.name, p.id), p.id)];
        const id = newId();
        const add = step(q('INSERT INTO properties(id,name,mode) VALUES(?,?,?)', id, p.name, p.mode), id);
        return p.room ? [add, room(id, p.room.code, p.room.rentCents)] : [add];
      }),
    saveRoom: (p) =>
      save('room', p, () => {
        if (p.kind === 'addRoom') return [room(p.propertyId, p.room.code, p.room.rentCents)];
        const patch = p.patch;
        if ('status' in patch)
          return [
            step(
              q(
                `UPDATE rooms SET status=? WHERE id=? AND property_id=?
        AND coalesce(status,'')<>'Maintenance' AND NOT EXISTS (
          SELECT 1 FROM tenancies WHERE room_id=rooms.id AND (end_date IS NULL OR end_date>?))`,
                patch.status,
                p.id,
                p.propertyId,
                today,
              ),
              p.id,
            ),
          ];
        if ('code' in patch)
          return [
            step(
              q('UPDATE rooms SET code=? WHERE id=? AND property_id=?', patch.code, p.id, p.propertyId),
              p.id,
            ),
          ];
        return [
          step(
            q(
              'UPDATE rooms SET default_cents=? WHERE id=? AND property_id=?',
              patch.rentCents,
              p.id,
              p.propertyId,
            ),
            p.id,
            patch.rentCents,
          ),
        ];
      }),
    moveIn: (p) =>
      save('moveIn', p, () => {
        const tenant = p.tenantId ?? newId(),
          lease = newId();
        const plan: Step[] = [];
        if (!p.tenantId)
          plan.push(
            step(
              q('INSERT INTO tenants(id,name,notes) VALUES(?,?,?)', tenant, p.name, p.notes ?? null),
              tenant,
            ),
          );
        const monthly = cents(p.monthlyRent);
        plan.push(
          step(
            q(
              `INSERT INTO tenancies(id,label,room_id,tenant_id,start_date,due_day,monthly_cents)
        SELECT ?,?,r.id,?,?,?,? FROM rooms r WHERE r.id=? AND coalesce(status,'') NOT IN ('Archived','Maintenance')
        AND NOT EXISTS(SELECT 1 FROM tenancies WHERE room_id=r.id AND (end_date IS NULL OR end_date>?))`,
              lease,
              p.label,
              tenant,
              p.start,
              p.dueDay,
              monthly,
              p.roomId,
              p.start,
            ),
            lease,
            monthly,
          ),
        );
        for (const b of p.bills)
          plan.push(
            rent({
              tenancyId: lease,
              tenancyLabel: p.label,
              period: b.period,
              dueDate: b.dueDate,
              amountCents: cents(b.amount),
            }),
          );
        if (p.roomStatus) plan.push(setStatus(p.roomId, p.roomStatus));
        if (p.bond > 0)
          plan.push(
            charge(
              lease,
              buildBondCharge({
                tenancyId: lease,
                tenancyLabel: p.label,
                dueDate: p.start,
                amount: p.bond,
              }).Label,
              'Bond',
              null,
              p.start,
              cents(p.bond),
            ),
          );
        return plan;
      }),
    moveOut: (p) =>
      save('moveOut', p, () => {
        const end = step(
          q(
            `UPDATE tenancies SET end_date=? WHERE id=? AND (end_date IS NULL OR end_date>?)
        AND (? IS NULL OR room_id=?)`,
            p.endDate,
            p.tenancyId,
            today,
            p.room?.id ?? null,
            p.room?.id ?? null,
          ),
          p.tenancyId,
        );
        return p.room ? [end, setStatus(p.room.id, p.room.status)] : [end];
      }),
    applyRentDecision: (p) =>
      save('decision', p, () => {
        const c = p.change,
          id = newId();
        const target = p.updates[0];
        if (
          c.chargeId &&
          (p.missing.length ||
            p.updates.length !== 1 ||
            !target ||
            target.id !== c.chargeId ||
            target.due !== c.effectiveDate ||
            target.previousCents !== c.previousCents ||
            target.newCents !== c.newCents)
        ) {
          throw Error('Mismatched adjustment');
        }
        const timestamp = new Date().toISOString();
        const change = step(
          q(
            `INSERT INTO rent_changes
        (id,tenancy_id,charge_id,effective_date,kind,previous_cents,new_cents,reason,created_at)
        SELECT ?,?,?,?,?,?,?,?,max(?,coalesce(strftime('%Y-%m-%dT%H:%M:%fZ',max(created_at),'+0.001 seconds'),?))
        FROM rent_changes`,
            id,
            c.tenancyId,
            c.chargeId ?? null,
            c.effectiveDate,
            c.type,
            c.previousCents,
            c.newCents,
            c.reason ?? null,
            timestamp,
            timestamp,
          ),
          id,
          c.newCents,
        );
        const plan = [change];
        for (const b of p.updates)
          plan.push(
            step(
              q(
                `UPDATE charges SET amount_cents=?
        WHERE id=? AND tenancy_id=? AND kind='Rent' AND due_date=? AND paid_cents=0 AND amount_cents=?`,
                b.newCents,
                b.id,
                c.tenancyId,
                b.due,
                b.previousCents ?? null,
              ),
              b.id,
              b.newCents,
            ),
          );
        for (const b of p.missing) {
          if (b.tenancyId !== c.tenancyId) throw Error('Wrong agreement');
          plan.push(rent(b));
        }
        return plan;
      }),
  } satisfies Commands & { generateRents: typeof generateRents };
}
