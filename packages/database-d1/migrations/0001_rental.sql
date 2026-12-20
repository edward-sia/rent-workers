-- Local rental model. No source data, credentials, import or remote bindings.
CREATE TABLE rental_meta (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  version INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE properties (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  mode TEXT NOT NULL CHECK (mode IN ('Entire property','By room','By unit')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  property_id TEXT REFERENCES properties(id) ON DELETE RESTRICT,
  code TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(code) > 0 AND instr(code,' ') = 0),
  default_cents INTEGER CHECK (default_cents BETWEEN 1 AND 9007199254740991),
  status TEXT CHECK (status IN ('Vacant','Occupied','Maintenance','Archived')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX rooms_property ON rooms(property_id);

CREATE TABLE tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX tenants_name ON tenants(name COLLATE NOCASE);

CREATE TABLE tenancies (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  room_id TEXT REFERENCES rooms(id) ON DELETE RESTRICT,
  tenant_id TEXT REFERENCES tenants(id) ON DELETE RESTRICT,
  start_date TEXT CHECK (start_date IS NULL OR date(start_date,'+0 days') IS start_date),
  end_date TEXT CHECK (end_date IS NULL OR date(end_date,'+0 days') IS end_date),
  due_day INTEGER CHECK (due_day BETWEEN 1 AND 28),
  monthly_cents INTEGER CHECK (monthly_cents BETWEEN 1 AND 9007199254740991),
  frequency TEXT DEFAULT 'Monthly',
  billing_revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (start_date <= end_date)
) STRICT;
CREATE INDEX tenancies_room_dates ON tenancies(room_id,start_date,end_date);
CREATE INDEX tenancies_tenant ON tenancies(tenant_id);

CREATE TABLE charges (
  id TEXT PRIMARY KEY,
  tenancy_id TEXT NOT NULL REFERENCES tenancies(id) ON DELETE RESTRICT,
  label TEXT NOT NULL,
  kind TEXT,
  period TEXT CHECK (period IS NULL OR date(period || '-01','+0 days') IS (period || '-01')),
  due_date TEXT CHECK (due_date IS NULL OR date(due_date,'+0 days') IS due_date),
  amount_cents INTEGER NOT NULL CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
  paid_cents INTEGER NOT NULL DEFAULT 0 CHECK (paid_cents BETWEEN 0 AND 9007199254740991),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (id,tenancy_id)
) STRICT;
-- A historical bond can share the period. A cross-month bill retains both original dates.
CREATE UNIQUE INDEX rent_period ON charges(tenancy_id,period) WHERE kind='Rent' AND period IS NOT NULL;
CREATE INDEX charges_tenancy_due ON charges(tenancy_id,due_date);
CREATE INDEX charges_tenancy_due_open ON charges(tenancy_id,due_date) WHERE amount_cents > paid_cents;
CREATE INDEX charges_outstanding ON charges(due_date,tenancy_id) WHERE amount_cents > paid_cents;

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  charge_id TEXT NOT NULL REFERENCES charges(id) ON DELETE RESTRICT,
  label TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
  paid_date TEXT CHECK (paid_date IS NULL OR date(paid_date,'+0 days') IS paid_date),
  method TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX payments_charge ON payments(charge_id);
CREATE INDEX payments_date ON payments(paid_date);

CREATE TABLE rent_changes (
  id TEXT PRIMARY KEY,
  tenancy_id TEXT NOT NULL REFERENCES tenancies(id) ON DELETE RESTRICT,
  charge_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('Ongoing','Cancel','One-off','Restore')),
  effective_date TEXT NOT NULL CHECK (date(effective_date,'+0 days') IS effective_date),
  previous_cents INTEGER NOT NULL CHECK (previous_cents BETWEEN 1 AND 9007199254740991),
  new_cents INTEGER NOT NULL CHECK (new_cents BETWEEN 1 AND 9007199254740991),
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (charge_id,tenancy_id) REFERENCES charges(id,tenancy_id) ON DELETE RESTRICT,
  CHECK ((kind IN ('One-off','Restore')) = (charge_id IS NOT NULL)),
  CHECK (charge_id IS NULL OR length(trim(coalesce(reason,''))) > 0)
) STRICT;
CREATE INDEX decisions_tenancy ON rent_changes(tenancy_id,effective_date,created_at);
CREATE INDEX decisions_charge ON rent_changes(charge_id);
CREATE INDEX decisions_created ON rent_changes(created_at);

CREATE TABLE operations (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
-- Empty by design. An attempted insert of zero aborts the entire batch.
CREATE TABLE write_guard (ok INTEGER NOT NULL CONSTRAINT stale_review CHECK(ok=1)) STRICT;

-- Balances are materialised only to index open bills. Receipts remain authoritative.
CREATE TRIGGER initial_total BEFORE INSERT ON charges WHEN NEW.paid_cents <> 0 BEGIN
  SELECT RAISE(ABORT,'unverified opening total');
END;
CREATE TRIGGER check_total BEFORE UPDATE OF paid_cents ON charges
WHEN NEW.paid_cents <> (SELECT coalesce(sum(amount_cents),0) FROM payments WHERE charge_id=NEW.id) BEGIN
  SELECT RAISE(ABORT,'receipt total mismatch');
END;
CREATE TRIGGER fixed_receipt_owner BEFORE UPDATE OF tenant_id ON tenancies
WHEN NEW.tenant_id IS NOT OLD.tenant_id AND EXISTS (
  SELECT 1 FROM charges WHERE tenancy_id=OLD.id AND paid_cents>0
) BEGIN
  SELECT RAISE(ABORT,'immutable receipt owner');
END;
CREATE TRIGGER fixed_owner BEFORE UPDATE OF tenancy_id ON charges WHEN OLD.tenancy_id <> NEW.tenancy_id BEGIN
  SELECT RAISE(ABORT,'immutable bill owner');
END;
CREATE TRIGGER receipt_total AFTER INSERT ON payments BEGIN
  UPDATE charges SET paid_cents = paid_cents + NEW.amount_cents WHERE id = NEW.charge_id;
END;
CREATE TRIGGER no_receipt_edit BEFORE UPDATE ON payments BEGIN
  SELECT RAISE(ABORT,'immutable receipt');
END;
CREATE TRIGGER no_receipt_delete BEFORE DELETE ON payments BEGIN
  SELECT RAISE(ABORT,'immutable receipt');
END;
CREATE TRIGGER no_bill_delete BEFORE DELETE ON charges BEGIN
  SELECT RAISE(ABORT,'immutable bill');
END;
CREATE TRIGGER no_paid_edit BEFORE UPDATE OF amount_cents ON charges WHEN OLD.paid_cents > 0 BEGIN
  SELECT RAISE(ABORT,'paid bill');
END;
CREATE TRIGGER no_history_edit BEFORE UPDATE ON rent_changes BEGIN
  SELECT RAISE(ABORT,'immutable decision');
END;
CREATE TRIGGER no_history_delete BEFORE DELETE ON rent_changes BEGIN
  SELECT RAISE(ABORT,'immutable decision');
END;

-- Pin a consistent review across separate SELECTs. Updates outside the store also invalidate it.
CREATE TRIGGER properties_insert AFTER INSERT ON properties BEGIN
  UPDATE rental_meta SET revision=revision+1;
END;
CREATE TRIGGER properties_update AFTER UPDATE ON properties BEGIN
  UPDATE rental_meta SET revision=revision+1;
END;
CREATE TRIGGER properties_delete AFTER DELETE ON properties BEGIN
  UPDATE rental_meta SET revision=revision+1;
END;
CREATE TRIGGER rooms_insert AFTER INSERT ON rooms BEGIN
  UPDATE rental_meta SET revision=revision+1;
END;
CREATE TRIGGER rooms_update AFTER UPDATE ON rooms BEGIN
  UPDATE rental_meta SET revision=revision+1;
END;
CREATE TRIGGER rooms_delete AFTER DELETE ON rooms BEGIN
  UPDATE rental_meta SET revision=revision+1;
END;
CREATE TRIGGER tenants_insert AFTER INSERT ON tenants BEGIN
  UPDATE rental_meta SET revision=revision+1;
END;
CREATE TRIGGER tenants_update AFTER UPDATE ON tenants BEGIN
  UPDATE rental_meta SET revision=revision+1;
END;
CREATE TRIGGER tenants_delete AFTER DELETE ON tenants BEGIN
  UPDATE rental_meta SET revision=revision+1;
END;
-- Background billing compares the snapshot to each lease, so an unrelated edit cannot cancel a whole run.
CREATE TRIGGER tenancies_insert AFTER INSERT ON tenancies BEGIN
  UPDATE rental_meta SET revision=revision+1;
  UPDATE tenancies SET billing_revision=(SELECT revision FROM rental_meta) WHERE id=NEW.id;
END;
CREATE TRIGGER tenancies_update AFTER UPDATE OF label,room_id,tenant_id,start_date,end_date,due_day,monthly_cents,frequency ON tenancies BEGIN
  UPDATE rental_meta SET revision=revision+1;
  UPDATE tenancies SET billing_revision=(SELECT revision FROM rental_meta) WHERE id=NEW.id;
END;
CREATE TRIGGER tenancies_delete AFTER DELETE ON tenancies BEGIN
  UPDATE rental_meta SET revision=revision+1;
END;
CREATE TRIGGER charges_insert AFTER INSERT ON charges BEGIN
  UPDATE rental_meta SET revision=revision+1;
  UPDATE tenancies SET billing_revision=(SELECT revision FROM rental_meta) WHERE id=NEW.tenancy_id;
END;
CREATE TRIGGER charges_update AFTER UPDATE ON charges BEGIN
  UPDATE rental_meta SET revision=revision+1;
  UPDATE tenancies SET billing_revision=(SELECT revision FROM rental_meta) WHERE id=NEW.tenancy_id;
END;
CREATE TRIGGER payments_insert AFTER INSERT ON payments BEGIN
  UPDATE rental_meta SET revision=revision+1;
END;
CREATE TRIGGER rent_changes_insert AFTER INSERT ON rent_changes BEGIN
  UPDATE rental_meta SET revision=revision+1;
  UPDATE tenancies SET billing_revision=(SELECT revision FROM rental_meta) WHERE id=NEW.tenancy_id;
END;

INSERT INTO rental_meta(singleton,version) VALUES (1,1);
