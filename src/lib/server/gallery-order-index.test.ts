import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
// better-sqlite3 ships no bundled types and is a dev-only test dependency here.
// @ts-expect-error - no declaration file for 'better-sqlite3'
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { and } from 'drizzle-orm';
import * as schema from '$lib/server/db/schema';
import { images } from '$lib/server/db/schema';
import { makeD1 } from '$lib/server/test/d1';
import { cardVariants, galleryConditions } from './gallery-order';
import { load as detailLoad } from '../../routes/(public)/gallery/[slug]/+page.server';
import { load as artLoad } from '../../routes/(paths)/art/+page.server';
import { probeArtContent } from './presence';

// The NSFW only Content filter (SONA-257) looks up SFW pieces' published NSFW
// variants twice: once in the grid's WHERE, once in cardVariants. Without
// images_nsfw_variant_parent_idx (migration 0035) both read every row of
// images, on every NSFW only page. This runs the real queries against every
// shipped migration and asks SQLite how it would read them.
const dir = new URL('../../../drizzle/', import.meta.url);
const INDEX = 'images_nsfw_variant_parent_idx';
// The plain index every other lookup by parent reads: the ON DELETE CASCADE
// child lookup on each image delete, and the detail page's variant strip.
const PARENT_INDEX = 'images_parent_image_id_idx';
// The featured, published SFW rows that /art's Featured section and its
// content probe read.
const FEATURED_INDEX = 'images_featured_sfw_idx';

function migrated() {
	const sqlite = new Database(':memory:');
	for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
		sqlite.exec(readFileSync(new URL(name, dir), 'utf8'));
	}
	sqlite.exec(`
		INSERT INTO artists (id, name, created_at) VALUES (1, 'Artist', '2026-01-01');
		INSERT INTO images (id, slug, title, image_url, artist_id, nsfw, published, parent_image_id, created_at) VALUES
			(1, 'sfw-piece', 'SFW piece', '/1.png', 1, 0, 1, NULL, '2026-01-01'),
			(2, 'nsfw-alt', 'NSFW alt', '/2.png', 1, 1, 1, 1, '2026-01-02'),
			(3, 'sfw-alone', 'SFW alone', '/3.png', 1, 0, 1, NULL, '2026-01-03'),
			(4, 'nsfw-draft-alt', 'NSFW draft alt', '/4.png', 1, 1, 0, 3, '2026-01-04');
	`);
	return sqlite;
}

/** A drizzle db over `sqlite` that records every statement it runs. */
function recording(sqlite: Database.Database) {
	const d1 = makeD1(sqlite);
	const statements: { sql: string; params: unknown[] }[] = [];
	const spy = {
		...d1,
		prepare: (sql: string) => {
			const stmt = d1.prepare(sql);
			return {
				...stmt,
				bind: (...params: unknown[]) => {
					statements.push({ sql, params });
					return stmt.bind(...params);
				}
			};
		}
	} as typeof d1;
	return { db: drizzle(spy, { schema }), d1: spy, statements };
}

function plan(sqlite: Database.Database, sql: string, params: unknown[]): string[] {
	return (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail);
}

const NSFW_ONLY = { search: '', tag: '', artist: '', character: '', rating: 'nsfw' as const };

describe('migration 0035 image indexes', () => {
	// The deploy applies a migration and records it in separate calls, so a
	// failed record re-applies the file next time. That must not fail the deploy.
	it('applies again over a database that already has the indexes', () => {
		const sqlite = migrated();
		const migration = readFileSync(new URL('0035_images_nsfw_variant_parent_idx.sql', dir), 'utf8');
		expect(() => sqlite.exec(migration)).not.toThrow();
		const indexes = sqlite.prepare("PRAGMA index_list('images')").all() as { name: string }[];
		expect(indexes.map((i) => i.name)).toEqual(expect.arrayContaining([INDEX, PARENT_INDEX, FEATURED_INDEX]));
	});
});

describe('lookups by parent read the plain parent index', () => {
	it("finds a deleted image's variants without scanning images", () => {
		const sqlite = migrated();
		// D1 enforces foreign keys; SQLite only plans the cascade with them on.
		sqlite.pragma('foreign_keys = ON');
		const steps = plan(sqlite, 'DELETE FROM images WHERE id = ?', [1]);
		expect(steps).toContain(`SEARCH images USING COVERING INDEX ${PARENT_INDEX} (parent_image_id=?)`);
		expect(steps).not.toContain('SCAN images');
		// And the cascade still removes the variant.
		sqlite.prepare('DELETE FROM images WHERE id = ?').run(1);
		expect(sqlite.prepare('SELECT id FROM images WHERE id = 2').get()).toBeUndefined();
	});

	it("reads the detail page's variant strip through the index", async () => {
		const sqlite = migrated();
		const { d1, statements } = recording(sqlite);
		// The real /gallery/[slug] load, so the plan is the strip query it sends:
		// the group's parent and its published variants.
		const platform = { env: { DB: d1 } } as unknown as App.Platform;
		const data = (await detailLoad({
			platform,
			params: { slug: 'sfw-piece' },
			url: new URL('https://e2e.test/gallery/sfw-piece')
		} as never)) as { variants: { slug: string }[] };
		expect(data.variants.map((v) => v.slug)).toEqual(['sfw-piece', 'nsfw-alt']);

		const strip = statements.filter((st) => /"images"\."id" = \? or "images"\."parent_image_id" = \?/.test(st.sql));
		expect(strip).toHaveLength(1);
		const steps = plan(sqlite, strip[0].sql, strip[0].params);
		expect(steps.some((s) => s.includes(PARENT_INDEX))).toBe(true);
		expect(steps).not.toContain('SCAN images');
	});
});

describe('NSFW only reads the partial variant index', () => {
	it('lists an SFW piece by its NSFW variant without scanning images for variants', async () => {
		const sqlite = migrated();
		const { db, statements } = recording(sqlite);
		const rows = await db
			.select({ id: images.id })
			.from(images)
			.where(and(...galleryConditions(NSFW_ONLY)));
		expect(rows.map((r) => r.id)).toEqual([1]);

		const steps = plan(sqlite, statements[0].sql, statements[0].params);
		// The subquery's own read: through the index, never a scan of v.
		expect(steps.some((s) => s.includes(INDEX))).toBe(true);
		expect(steps).not.toContain('SCAN v');
	});

	// SQLite picks between this index and the plain parent index by creation
	// order, so this fails if 0035 creates the plain one second.
	it('finds the card variant through the index', async () => {
		const sqlite = migrated();
		const { db, statements } = recording(sqlite);
		const variants = await cardVariants(db, 'nsfw', [
			{ id: 1, nsfw: false },
			{ id: 3, nsfw: false }
		]);
		expect([...variants.keys()]).toEqual([1]);
		expect(variants.get(1)?.slug).toBe('nsfw-alt');

		const steps = plan(sqlite, statements[0].sql, statements[0].params);
		expect(steps.some((s) => s.startsWith('SEARCH images USING') && s.includes(INDEX))).toBe(true);
	});
});

describe("/art's featured reads use the partial featured index", () => {
	// No ref sheet, no reference tag, and no SFW top-level piece, so the probe
	// gets as far as its featured query: the only SFW art is a featured SFW
	// edit of an NSFW piece. 22 and 23 are rows the index leaves out.
	function featuredOnly(withIndex = true) {
		const sqlite = migrated();
		sqlite.exec(`
			DELETE FROM images;
			INSERT INTO images (id, slug, title, image_url, artist_id, nsfw, published, parent_image_id, featured, featured_order, created_at) VALUES
				(20, 'nsfw-piece', 'NSFW piece', '/20.png', 1, 1, 1, NULL, 0, NULL, '2026-01-01'),
				(21, 'sfw-edit', 'SFW edit', '/21.png', 1, 0, 1, 20, 1, 1, '2026-01-02'),
				(22, 'featured-draft', 'Featured draft', '/22.png', 1, 0, 0, NULL, 1, 2, '2026-01-03'),
				(23, 'featured-nsfw', 'Featured NSFW', '/23.png', 1, 1, 1, NULL, 1, 3, '2026-01-04');
		`);
		if (!withIndex) sqlite.exec(`DROP INDEX ${FEATURED_INDEX}`);
		return sqlite;
	}

	const featuredQuery = (statements: { sql: string; params: unknown[] }[]) =>
		statements.filter((st) => st.sql.includes('"images"."featured" ='));

	for (const withIndex of [true, false]) {
		it(`the content probe's featured query ${withIndex ? 'reads the index' : 'scans images without it'}`, async () => {
			const sqlite = featuredOnly(withIndex);
			const { db, statements } = recording(sqlite);
			expect(await probeArtContent(db)).toBe(true);

			const featured = featuredQuery(statements);
			expect(featured).toHaveLength(1);
			const steps = plan(sqlite, featured[0].sql, featured[0].params);
			if (withIndex) {
				expect(steps.some((s) => s.includes(FEATURED_INDEX))).toBe(true);
				expect(steps).not.toContain('SCAN images');
			} else {
				expect(steps).toContain('SCAN images');
			}
		});

		it(`/art's Featured section ${withIndex ? 'reads the index' : 'scans images without it'}`, async () => {
			const sqlite = featuredOnly(withIndex);
			const { d1, statements } = recording(sqlite);
			const platform = { env: { DB: d1 } } as unknown as App.Platform;
			const data = (await artLoad({ platform } as never)) as {
				featuredArt: { slug: string }[];
				recentArt: unknown[];
			};
			expect(data.featuredArt.map((f) => f.slug)).toEqual(['sfw-edit']);
			expect(data.recentArt).toEqual([]);

			const featured = featuredQuery(statements);
			expect(featured).toHaveLength(1);
			const steps = plan(sqlite, featured[0].sql, featured[0].params);
			if (withIndex) {
				expect(steps.some((s) => s.includes(FEATURED_INDEX))).toBe(true);
				expect(steps).not.toContain('SCAN images');
			} else {
				expect(steps).toContain('SCAN images');
			}
		});
	}
});
