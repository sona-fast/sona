import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
// better-sqlite3 ships no bundled types and is a dev-only test dependency here.
// @ts-expect-error - no declaration file for 'better-sqlite3'
import Database from 'better-sqlite3';
import { makeD1 } from '$lib/server/test/d1';
import { getDb } from '$lib/server/db';
import { collectionsNavEnabled, clearCollectionsNavCache } from '$lib/server/collections';
import { isValidCollectionSlug } from '$lib/gallery';

import { actions } from './+page.server';

// Only the tables the collections actions touch, columns limited to what
// their queries reference.
function makeDb() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE collections (
			id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
			cover_image_url TEXT, created_at TEXT NOT NULL DEFAULT ''
		);
		CREATE TABLE images (id INTEGER PRIMARY KEY AUTOINCREMENT, collection_id INTEGER);
	`);
	const d1 = makeD1(sqlite);
	return { sqlite, platform: { env: { DB: d1 } } as unknown as App.Platform };
}

async function post(
	action: 'create' | 'update' | 'delete',
	platform: App.Platform,
	fields: Record<string, string>
) {
	const form = new FormData();
	for (const [k, v] of Object.entries(fields)) form.set(k, v);
	const request = new Request('http://localhost/admin/collections', {
		method: 'POST',
		body: form
	});
	return actions[action]({ request, platform } as never);
}

// The nav probe caches per-isolate; these pin that the write actions clear it
// so the SAME isolate shows/hides the Collections link immediately (other
// isolates converge by TTL).
describe('collections actions — nav probe cache invalidation', () => {
	it('create clears the cached probe so the nav link can appear immediately', async () => {
		const { platform } = makeDb();
		const db = getDb(platform.env.DB);
		// Prime the cached probe with "no collection exists".
		clearCollectionsNavCache();
		expect(await collectionsNavEnabled(db)).toBe(false);

		await post('create', platform, { name: 'Con badges' });

		// No manual clear here — the action itself must have invalidated the
		// cache, or this still reads the primed `false` for up to the TTL.
		expect(await collectionsNavEnabled(db)).toBe(true);
	});

	it('delete clears the cached probe so the nav link can drop immediately', async () => {
		const { sqlite, platform } = makeDb();
		sqlite.prepare("INSERT INTO collections (id, name, slug) VALUES (1, 'Con badges', 'con-badges')").run();
		const db = getDb(platform.env.DB);
		clearCollectionsNavCache();
		expect(await collectionsNavEnabled(db)).toBe(true);

		await post('delete', platform, { id: '1' });

		expect(await collectionsNavEnabled(db)).toBe(false);
	});
});

// SONA-254: the slug keeps only a-z and 0-9, so a name written only in Japanese
// used to give an empty slug, a /collections/ link, and "already exists" for
// the second such name.
describe('collections actions — names with no ASCII letters or digits', () => {
	function slugs(sqlite: InstanceType<typeof Database>): Record<string, string> {
		const rows = sqlite.prepare('SELECT name, slug FROM collections').all() as { name: string; slug: string }[];
		return Object.fromEntries(rows.map((r) => [r.name, r.slug]));
	}

	it('creates two Japanese-only collections, each with its own working slug', async () => {
		const { sqlite, platform } = makeDb();
		expect(await post('create', platform, { name: '狐の絵' })).toEqual({ success: true });
		expect(await post('create', platform, { name: '猫の絵' })).toEqual({ success: true });

		const { 狐の絵: fox, 猫の絵: cat } = slugs(sqlite);
		expect(fox).toMatch(/^collection-[0-9a-f]{4}$/);
		expect(cat).toMatch(/^collection-[0-9a-f]{4}$/);
		expect(fox).not.toBe(cat);
		// The detail page only matches slugs of this shape.
		expect(isValidCollectionSlug(fox)).toBe(true);
	});

	it('still refuses a second collection whose ASCII name matches', async () => {
		const { platform } = makeDb();
		await post('create', platform, { name: 'Con badges' });
		const res = await post('create', platform, { name: 'con  BADGES' });
		expect(res).toMatchObject({ status: 400, data: { error: 'A collection with that name already exists' } });
	});

	it('refuses a second collection with the same Japanese-only name', async () => {
		const { sqlite, platform } = makeDb();
		await post('create', platform, { name: '狐の絵' });
		const res = await post('create', platform, { name: '狐の絵' });
		expect(res).toMatchObject({ status: 400, data: { error: 'A collection with that name already exists' } });
		expect(Object.keys(slugs(sqlite))).toEqual(['狐の絵']);
	});

	it('refuses a rename to a Japanese-only name another collection has', async () => {
		const { sqlite, platform } = makeDb();
		sqlite
			.prepare("INSERT INTO collections (id, name, slug) VALUES (1, '狐の絵', 'collection-ab12'), (2, 'Cats', 'cats')")
			.run();
		const res = await post('update', platform, { id: '2', name: '狐の絵' });
		expect(res).toMatchObject({ status: 400, data: { error: 'A collection with that name already exists' } });
		// Saving a collection under its own name still works.
		expect(await post('update', platform, { id: '1', name: '狐の絵' })).toEqual({ success: true });
	});

	it('keeps the current slug when a rename leaves no ASCII letters or digits', async () => {
		const { sqlite, platform } = makeDb();
		sqlite.prepare("INSERT INTO collections (id, name, slug) VALUES (1, 'Fox art', 'fox-art')").run();

		await post('update', platform, { id: '1', name: '狐の絵' });

		expect(slugs(sqlite)).toEqual({ 狐の絵: 'fox-art' });
	});

	it('gives a fallback slug on rename when the collection has none', async () => {
		const { sqlite, platform } = makeDb();
		sqlite.prepare("INSERT INTO collections (id, name, slug) VALUES (1, '狐の絵', '')").run();

		await post('update', platform, { id: '1', name: '狐の絵' });

		expect(slugs(sqlite)['狐の絵']).toMatch(/^collection-[0-9a-f]{4}$/);
	});

	it('still uses the new name when a rename has ASCII letters', async () => {
		const { sqlite, platform } = makeDb();
		sqlite.prepare("INSERT INTO collections (id, name, slug) VALUES (1, '狐の絵', 'collection-ab12')").run();

		await post('update', platform, { id: '1', name: 'Fox art' });

		expect(slugs(sqlite)).toEqual({ 'Fox art': 'fox-art' });
	});

	it('the 0033 migration repairs a collection saved with an empty slug', () => {
		const { sqlite } = makeDb();
		sqlite.prepare("INSERT INTO collections (id, name, slug) VALUES (1, '狐の絵', ''), (2, 'Fox art', 'fox-art')").run();

		sqlite.exec(readFileSync('drizzle/0033_collection_empty_slug.sql', 'utf-8'));

		const after = slugs(sqlite);
		expect(after['狐の絵']).toBe('collection-1');
		expect(isValidCollectionSlug(after['狐の絵'])).toBe(true);
		expect(after['Fox art']).toBe('fox-art');
	});

	it('the 0033 migration skips a slug another collection already uses', () => {
		// A unique-index clash here would fail the migration and stop the deploy.
		const { sqlite } = makeDb();
		sqlite
			.prepare(
				"INSERT INTO collections (id, name, slug) VALUES (1, '狐の絵', ''), (2, 'Collection 1', 'collection-1'), (3, 'Collection 1 2', 'collection-1-2')"
			)
			.run();

		sqlite.exec(readFileSync('drizzle/0033_collection_empty_slug.sql', 'utf-8'));

		const after = slugs(sqlite);
		expect(after['狐の絵']).toBe('collection-1-3');
		expect(isValidCollectionSlug(after['狐の絵'])).toBe(true);
		expect(after['Collection 1']).toBe('collection-1');
	});
});
