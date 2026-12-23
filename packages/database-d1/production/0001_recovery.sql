CREATE TABLE production_identity (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  account TEXT NOT NULL,
  database_id TEXT NOT NULL,
  source TEXT NOT NULL,
  release TEXT NOT NULL,
  approval TEXT NOT NULL
) STRICT;

CREATE TABLE write_context (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  operation TEXT NOT NULL CHECK(length(operation)>0)
) STRICT;

CREATE TABLE recovery_changes (
  sequence INTEGER PRIMARY KEY,
  operation TEXT NOT NULL,
  entity TEXT NOT NULL,
  record_id TEXT NOT NULL,
  prior TEXT,
  current TEXT NOT NULL
) STRICT;

CREATE TRIGGER immutable_change BEFORE UPDATE ON recovery_changes BEGIN
  SELECT RAISE(ABORT,'immutable change');
END;
CREATE TRIGGER retain_change BEFORE DELETE ON recovery_changes BEGIN
  SELECT RAISE(ABORT,'immutable change');
END;
CREATE TRIGGER retain_identity BEFORE UPDATE ON production_identity BEGIN
  SELECT RAISE(ABORT,'fixed identity');
END;
CREATE TRIGGER no_identity_delete BEFORE DELETE ON production_identity BEGIN
  SELECT RAISE(ABORT,'fixed identity');
END;
CREATE TRIGGER protect_seal BEFORE UPDATE ON rehearsal WHEN OLD.sealed=1 BEGIN
  SELECT RAISE(ABORT,'sealed');
END;
CREATE TRIGGER retain_seal BEFORE DELETE ON rehearsal BEGIN
  SELECT RAISE(ABORT,'sealed');
END;
CREATE TRIGGER positive_charge BEFORE INSERT ON charges WHEN NEW.amount_cents<=0 AND (SELECT sealed FROM rehearsal)=1 BEGIN
  SELECT RAISE(ABORT,'invalid charge');
END;
CREATE TRIGGER positive_adjustment BEFORE UPDATE OF amount_cents ON charges WHEN NEW.amount_cents<=0 OR OLD.amount_cents<=0 BEGIN
  SELECT RAISE(ABORT,'invalid adjustment');
END;
CREATE TRIGGER positive_payment BEFORE INSERT ON payments WHEN NEW.amount_cents<=0 AND (SELECT sealed FROM rehearsal)=1 BEGIN
  SELECT RAISE(ABORT,'invalid payment');
END;
CREATE TRIGGER require_rent BEFORE INSERT ON tenancies WHEN NEW.monthly_cents IS NULL AND (SELECT sealed FROM rehearsal)=1 BEGIN
  SELECT RAISE(ABORT,'missing rent');
END;
CREATE TRIGGER retain_rent BEFORE UPDATE OF monthly_cents,end_date ON tenancies WHEN NEW.monthly_cents IS NULL BEGIN
  SELECT RAISE(ABORT,'missing rent');
END;
