-- Preserve the source text, including leading zeroes. Missing values remain NULL.
ALTER TABLE properties ADD COLUMN gas TEXT;
ALTER TABLE properties ADD COLUMN electricity TEXT;
ALTER TABLE properties ADD COLUMN internet TEXT;
ALTER TABLE properties ADD COLUMN water TEXT;

-- Never release a quarantined database as a side effect of an upgrade.
UPDATE rental_meta SET version=2 WHERE singleton=1 AND version=1;
