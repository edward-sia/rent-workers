import type { RentalStore, Review as ReviewState, Row, Room, SaveResult, Tenancy } from '@rent/database';
import { occupancy, type RentSnapshot } from '@rent/tenancy';
import { canStartMoveIn } from './movein';
import { melbourneDateISO, httpStatusOf, logAirtableFailure } from './format';
import { money, requireInput, type PortfolioState } from './portfolio-view';

export const normalized = (s: string) => s.trim().toLowerCase();
export function selected<T>(rows: Row<T>[], id?: string): Row<T> {
  const row = rows.find(r => r.id === id);
  requireInput(row, 'This selection is no longer available. Open /portfolio again.');
  return row;
}
export function single(ids?: string[]) {
  requireInput(ids?.length === 1, 'Check the linked records in Airtable before continuing.');
  return ids[0]!;
}
export const manualStatus = (room: Room) => room.Status === 'Archived' || room.Status === 'Maintenance';
export function phase(t: Tenancy, today: string) {
  requireInput(t['Start Date'], 'Check the tenancy start date in Airtable.');
  return occupancy(t['Start Date'], t['End Date'], today);
}
export function linked(rows: Row<Tenancy>[], roomId: string) {
  return rows.filter(t => t.fields.Room?.includes(roomId) && single(t.fields.Room) === roomId);
}
export function roomState(room: Room, tenants: Row<Tenancy>[], today: string) {
  if (manualStatus(room)) return room.Status!;
  return tenants.some(t => phase(t.fields, today) === 'occupied') ? 'Occupied' : 'Vacant';
}
export function canBook(room: Room, tenants: Row<Tenancy>[]) {
  return canStartMoveIn(room.Status, tenants);
}
export function suggestCode(label: string, mode: string, rows: Row<Room>[], propertyId?: string) {
  const [number, street] = label.trim().split(/\s+/);
  const first = number?.replace(/[^\w/-]/g, '') ?? '';
  const suggested = first + (/\d$/.test(first) ? (street?.match(/[a-z]/i)?.[0] ?? '') : '');
  const prefix =
    (propertyId &&
      rows.find(r => r.fields.Property?.[0] === propertyId)?.fields.Code.match(/^(.+)-[RU]\d+$/i)?.[1]) ||
    suggested.toUpperCase().slice(0, 24) ||
    'HOME';
  const suffix = mode === 'By room' ? '-R' : mode === 'By unit' ? '-U' : '';
  const used = new Set(rows.map(r => normalized(r.fields.Code)));
  for (let i = 1; ; i++) {
    const code = prefix + (suffix ? suffix + i : i === 1 ? '' : '-' + i);
    if (!used.has(normalized(code))) return code;
  }
}
function cents(value: number | undefined): number {
  requireInput(
    value !== undefined &&
      Number.isSafeInteger(Math.round(value * 100)) &&
      Math.round(value * 100) / 100 === value,
    'Check the missing or invalid amount in Airtable.',
  );
  return Math.round(value * 100);
}

export function portfolioData(store: RentalStore, local = false) {
  const today = melbourneDateISO(), utc = new Date().toISOString().slice(0, 10);
  const { properties, rooms, tenancies, renters, charges, changes, payments } = store.readPortfolio(today);
  async function room(s: PortfolioState) {
    const p = selected(await properties(), s.propertyId),
      r = selected(await rooms(), s.roomId);
    requireInput(single(r.fields.Property) === p.id, 'This room changed property. Open /portfolio again.');
    return { p, r, leases: linked(await tenancies(), r.id) };
  }
  async function tenancy(s: PortfolioState) {
    const { p, r, leases } = await room(s);
    const t = selected(leases, s.tenancyId),
      f = t.fields;
    const people = await renters();
    const renter = selected(people, single(f.Tenant));
    const sameName = people.some(
      x => x.id !== renter.id && normalized(x.fields.Name) === normalized(renter.fields.Name),
    );
    requireInput(
      f['Start Date'] && (!f.Frequency || f.Frequency === 'Monthly'),
      'Check the tenancy date and monthly frequency in Airtable.',
    );
    const snapshot: RentSnapshot = {
      tenancyId: t.id,
      start: f['Start Date'],
      end: f['End Date'],
      baseCents: cents(f['Monthly Rent']),
      dueDay: f['Due Day'] ?? Math.min(28, Number(f['Start Date'].slice(8))),
      changes: (await changes()).filter(c => c.tenancyId === t.id).sort((a, b) => a.id.localeCompare(b.id)),
      bills: (await charges())
        .filter(b => b.fields.Tenancy?.includes(t.id))
        .map(({ id, fields: b }) => ({
          id,
          tenancyId: single(b.Tenancy),
          type: b.Type ?? '',
          period: b.Period,
          due: b['Due Date'],
          amountCents: cents(b.Amount),
          balanceCents: cents(b.Balance),
          status: b.Status,
          hasPayments: !!b.Payments?.length,
        })),
    };
    for (const c of await changes())
      if (c.chargeId && (c.tenancyId === t.id || snapshot.bills.some(b => b.id === c.chargeId))) {
        requireInput(c.tenancyId === t.id, 'Check the bill and tenancy links in Airtable.');
        requireInput(
          snapshot.bills.some(b => b.id === c.chargeId && b.type === 'Rent' && b.due === c.effectiveDate),
          'A rent change has a mismatched bill. Check Airtable.',
        );
      }
    return {
      snapshot,
      renterId: renter.id,
      title: renter.fields.Name + (sameName ? ' (' + renter.id.slice(-6) + ')' : '') + ' · ' + r.fields.Code,
      property: p.fields.Name,
      tenancyLabel: f.Label,
    };
  }
  return {
    store,
    local,
    today,
    utc,
    properties,
    rooms,
    tenancies,
    renters,
    charges,
    changes,
    payments,
    room,
    tenancy,
  };
}
export type Data = ReturnType<typeof portfolioData>;
export interface SaveStep {
  label: string;
  method: 'POST' | 'PATCH';
}
export interface Review {
  title: string;
  lines: string[];
  confirm: string;
  steps: SaveStep[];
  save: (state: ReviewState) => Promise<SaveResult>;
  duplicate?: boolean;
  // Include non-display facts that must still match the user's selection.
  identity?: string;
}
export function reviewKey(review: Review) {
  return JSON.stringify([
    review.title,
    review.lines,
    review.identity,
    review.duplicate,
    review.steps.map(x => [x.label, x.method]),
  ]);
}

export async function propertyReview(data: Data, s: PortfolioState): Promise<Review> {
  const d = s.draft!;
  const props = await data.properties();
  const isNew = d.kind === 'addProperty';
  const p = isNew ? undefined : selected(props, s.propertyId);
  const name = d.name ?? p?.fields.Name,
    mode = p?.fields['Rental Mode'] ?? d.mode;
  requireInput(!p || !d.mode || mode === d.mode, 'Rental mode changed. Cancel and reopen this property.');
  requireInput(name && mode, 'Enter a property name and rental mode.');
  const duplicate =
    (isNew || d.kind === 'rename') &&
    props.some(x => x.id !== p?.id && normalized(x.fields.Name) === normalized(name));
  const title = isNew ? 'Add ' + name + '?' : p!.fields.Name;
  const review: Omit<Review, 'save'> = { title, lines: [], confirm: 'Confirm', steps: [], duplicate };
  if (duplicate)
    review.lines.push(
      'A property already uses this label. Open the existing one or explicitly confirm this separate property.',
    );
  if (d.kind === 'rename') {
    review.lines.push('Rename to ' + name + '. Existing codes and links stay unchanged.');
    review.steps.push({ method: 'PATCH', label: 'Rename property' });
    return { ...review, save: state => data.store.saveProperty({ ...state, kind: 'rename', id: p!.id, name }) };
  }
  const propertyId = p?.id;
  if (isNew) {
    review.lines.push('Rental mode · ' + mode);
    review.confirm = duplicate ? 'Save separate property' : 'Save property';
    review.steps.push({ method: 'POST', label: 'Property' });
    if (mode !== 'Entire property') {
      return { ...review, save: state => data.store.saveProperty({ ...state, kind: 'addProperty', name, mode }) };
    }
  }
  const all = await data.rooms();
  if (d.kind === 'archive' || d.kind === 'restore') {
    const { r, leases } = await data.room(s);
    const archive = d.kind === 'archive';
    requireInput(
      mode !== 'Entire property' &&
        (archive ? !manualStatus(r.fields) : r.fields.Status === 'Archived') &&
        leases.every(t => phase(t.fields, data.today) === 'former'),
      'This space is occupied, reserved or unavailable. Check Airtable.',
    );
    const Status = archive ? 'Archived' : 'Vacant';
    review.lines.push(r.fields.Code + ' → ' + Status, 'Earlier tenancies and debt remain accessible.');
    review.steps.push({ method: 'PATCH', label: 'Room status' });
    return {
      ...review,
      save: state => data.store.saveRoom({
        ...state, kind: 'editRoom', id: r.id, propertyId: p!.id, patch: { status: Status },
      }),
    };
  }
  const add = isNew || d.kind === 'addRoom';
  const context = add ? undefined : await data.room(s);
  const existing = context?.r;
  if (context) {
    requireInput(existing?.fields.Status !== 'Archived', 'Restore this space before editing it.');
    review.identity = JSON.stringify([
      p?.id,
      mode,
      existing,
      context.leases.map(t => [t.id, t.fields['Start Date'], t.fields['End Date']]).sort(),
    ]);
  }
  const code = d.code ?? existing?.fields.Code;
  requireInput(code && !/\s/.test(code), 'Use a short code without spaces.');
  requireInput(
    !all.some(x => x.id !== existing?.id && normalized(x.fields.Code) === normalized(code)),
    'That code is in use, possibly by an archived space. Choose another code.',
  );
  if (add) {
    requireInput(
      mode !== 'Entire property' || !all.some(x => x.fields.Property?.includes(propertyId!)),
      'This property already has its rental space.',
    );
    requireInput(d.cents, 'Enter a positive default rent.');
    const noun = mode === 'By unit' ? 'unit' : mode === 'By room' ? 'room' : 'space';
    review.lines.push(code + ' · ' + money(d.cents) + '/month · Initially vacant');
    if (!isNew) review.confirm = 'Save ' + noun;
    review.steps.push({ method: 'POST', label: 'Rental space' });
    const room = { code, rentCents: d.cents };
    return {
      ...review,
      save: state => isNew
        ? data.store.saveProperty({ ...state, kind: 'addProperty', name, mode, room })
        : data.store.saveRoom({ ...state, kind: 'addRoom', propertyId: propertyId!, room }),
    };
  } else {
    requireInput(existing, 'Choose the room again.');
    const patch = d.kind === 'code' ? { code } : { rentCents: d.cents! };
    review.lines.push(
      d.kind === 'code'
        ? existing.fields.Code + ' → ' + code
        : code +
            ' · ' +
            (existing.fields['Default Rent'] === undefined
              ? 'Unset'
              : money(cents(existing.fields['Default Rent']))) +
            ' → ' +
            money(d.cents!),
      'Existing agreements, bills and receipts stay unchanged.',
    );
    review.steps.push({ method: 'PATCH', label: 'Edit space' });
    return {
      ...review,
      save: state => data.store.saveRoom({ ...state, kind: 'editRoom', id: existing.id, propertyId: p!.id, patch }),
    };
  }
}

export async function writeReviewed(review: Review, state: ReviewState, local: boolean, observe?: (result: SaveResult) => void) {
  const result = await review.save(state);
  observe?.(result);
  const done = result.ids;
  if (result.status === 'committed') return { ok: true as const, done };
  if (local) {
    const message = result.status === 'unknown'
      ? `Save status uncertain. Check the rental records before retrying. Reference ${state.operationId}.`
      : 'Nothing was saved. Open /portfolio to review the records again.';
    return { ok: false as const, message };
  }
  const step = review.steps[done.length]!;
  logAirtableFailure('portfolio', step.label, result.error);
  const message = [
    ...done.map((id, i) => 'Saved ' + review.steps[i]!.label + ' · ' + id),
    step.label + ' could not be verified (' + httpStatusOf(result.error) + ').',
    ...review.steps.slice(done.length + 1).map(x => 'Not attempted · ' + x.label),
    'Check Airtable before retrying. Earlier saves were kept. Open /portfolio to continue.',
  ].join('\n');
  return { ok: false as const, message };
}
