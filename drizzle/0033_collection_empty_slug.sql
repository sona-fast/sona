-- SONA-254: a collection named with no ASCII letters or digits (for example,
-- only Japanese) used to get an empty slug, so its link was /collections/.
-- Give any such row "collection-<id>", or "collection-<id>-<n>" with the first
-- n that no other collection uses, so the UNIQUE index on slug can't reject the
-- repair and stop the deploy. Both shapes match COLLECTION_SLUG in
-- src/lib/gallery.ts. The UNIQUE index allowed at most one empty slug, so at
-- most one row changes.
UPDATE collections SET slug = (
	WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM n WHERE k < 1000)
	SELECT 'collection-' || collections.id || CASE WHEN k = 1 THEN '' ELSE '-' || k END
	FROM n
	WHERE NOT EXISTS (
		SELECT 1 FROM collections AS other
		WHERE other.slug = 'collection-' || collections.id || CASE WHEN k = 1 THEN '' ELSE '-' || k END
	)
	ORDER BY k
	LIMIT 1
)
WHERE slug = '';
