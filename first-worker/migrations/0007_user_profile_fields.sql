-- Profile fields for display names and bio.
-- Keep users.name as denormalized "First Last" for message joins.
ALTER TABLE users ADD COLUMN first_name TEXT;
ALTER TABLE users ADD COLUMN last_name TEXT;
ALTER TABLE users ADD COLUMN description TEXT;
