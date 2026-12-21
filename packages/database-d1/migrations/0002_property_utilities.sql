ALTER TABLE properties ADD COLUMN gas TEXT;
ALTER TABLE properties ADD COLUMN electricity TEXT;
ALTER TABLE properties ADD COLUMN internet TEXT;
ALTER TABLE properties ADD COLUMN water TEXT;

UPDATE rental_meta SET version=2 WHERE singleton=1 AND version=1;
