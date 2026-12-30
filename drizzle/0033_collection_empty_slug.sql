-- SONA-254: a collection named with no ASCII letters or digits (for example,
-- only Japanese) used to get an empty slug, so its link was /collections/.
-- Give any such row the same fallback shape the admin form now uses:
-- "collection-" plus four lowercase hex characters. The UNIQUE index on slug
-- allowed at most one empty slug, so at most one row changes.
UPDATE collections SET slug = 'collection-' || lower(hex(randomblob(2))) WHERE slug = '';
