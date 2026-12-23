CREATE TABLE verified_backup (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  revision INTEGER NOT NULL,
  rows INTEGER NOT NULL
) STRICT;

CREATE TRIGGER retain_backup BEFORE DELETE ON verified_backup BEGIN
  SELECT RAISE(ABORT,'retain verified backup');
END;
CREATE TRIGGER fixed_backup BEFORE UPDATE ON verified_backup BEGIN
  SELECT RAISE(ABORT,'fixed verified backup');
END;
