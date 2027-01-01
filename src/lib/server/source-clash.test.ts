import { describe, it, expect, vi } from 'vitest';
// better-sqlite3 ships no bundled types and is a dev-only test dependency here.
// @ts-expect-error - no declaration file for 'better-sqlite3'
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from '$lib/server/db/schema';
import { makeD1 } from '$lib/server/test/d1';
import { checkSourceClash } from './source-clash';

// The save-time duplicate source link check (SONA-245). Every handle and DID
// here is made up.

function makeDb() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE artists (
			id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, avatar_url TEXT, twitter_url TEXT,
			bluesky_url TEXT, telegram_url TEXT, furaffinity_url TEXT, deviantart_url TEXT, patreon_url TEXT,
			instagram_url TEXT, global_id TEXT, registry_version INTEGER, registry_synced_at TEXT, aliases TEXT,
			avatar_resolved_at TEXT, ledger_private INTEGER NOT NULL DEFAULT 0, refurrer_person_id TEXT, created_at TEXT NOT NULL DEFAULT ''
		);
		CREATE TABLE images (
			id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, slug TEXT, image_url TEXT NOT NULL,
			thumbnail_url TEXT, width INTEGER, height INTEGER, file_size INTEGER, md5hash TEXT,
			nsfw INTEGER NOT NULL DEFAULT 0, published INTEGER NOT NULL DEFAULT 1, source_post_url TEXT,
			artist_id INTEGER, collection_id INTEGER, commissioned_at TEXT, parent_image_id INTEGER,
			variant_label TEXT, featured INTEGER NOT NULL DEFAULT 0, featured_order INTEGER, created_at TEXT NOT NULL DEFAULT ''
		);
	`);
	const d1 = makeD1(sqlite);
	return { sqlite, db: drizzle(d1, { schema }) };
}

const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const HANDLE = 'example.bsky.social';
const RKEY = '3kx7q2mzr4c2p';
const byDid = `https://bsky.app/profile/${DID}/post/${RKEY}`;
const byHandle = `https://bsky.app/profile/${HANDLE}/post/${RKEY}`;

function form(fields: Record<string, string> = {}): FormData {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.set(k, v);
	return fd;
}

/** A fetch that answers getProfile for the made-up account. */
function profileFetch(profile: unknown = { did: DID, handle: HANDLE }, status = 200) {
	return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
		new Response(JSON.stringify(profile), { status, headers: { 'content-type': 'application/json' } })
	);
}

/** A fetch that must not be called. */
const noFetch = () =>
	vi.fn(async () => {
		throw new Error('unexpected request');
	});

const pieces = (result: Awaited<ReturnType<typeof checkSourceClash>>) =>
	result ? result.data.sourceClash.pieces.map((p) => p.imageId) : [];

describe('checkSourceClash', () => {
	it('skips an empty link without reading anything', async () => {
		const { sqlite, db } = makeDb();
		sqlite.exec(`DROP TABLE images`);
		const fetchFn = noFetch();
		expect(await checkSourceClash(db, form(), '', { root: null }, fetchFn)).toBeNull();
		expect(await checkSourceClash(db, form(), null, { root: null }, fetchFn)).toBeNull();
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it('refuses with a 409 listing the other piece, and passes with confirmSourceClash=1', async () => {
		const { sqlite, db } = makeDb();
		sqlite.exec(`
			INSERT INTO artists (id, name) VALUES (7, 'Kirin');
			INSERT INTO images (id, title, image_url, thumbnail_url, width, height, artist_id, commissioned_at, source_post_url, created_at)
			VALUES (4, 'Beach day', 'https://cdn/4.png', 'https://cdn/4-t.png', 2400, 3200, 7, '2025-03-03',
				'https://www.furaffinity.net/view/48211937/', '2025-03-04T10:00:00.000Z');
		`);
		const url = 'https://www.furaffinity.net/view/48211937/';
		const result = await checkSourceClash(db, form(), url, { root: null }, noFetch());
		expect(result).toMatchObject({
			status: 409,
			data: {
				sourceClash: {
					url,
					pieces: [
						{
							imageId: 4,
							title: 'Beach day',
							thumbnailUrl: 'https://cdn/4-t.png',
							artistId: 7,
							artistName: 'Kirin',
							width: 2400,
							height: 3200,
							variantCount: 0,
							addedOn: '2025-03-04',
							commissionedAt: '2025-03-03',
							sourcePostUrl: url
						}
					]
				}
			}
		});
		expect(await checkSourceClash(db, form({ confirmSourceClash: '1' }), url, { root: null }, noFetch())).toBeNull();
		// Anything but 1 is not a confirmation.
		expect(await checkSourceClash(db, form({ confirmSourceClash: 'true' }), url, { root: null }, noFetch())).not.toBeNull();
	});

	it('matches other spellings of one post', async () => {
		const { sqlite, db } = makeDb();
		sqlite.exec(`
			INSERT INTO images (id, title, image_url, source_post_url) VALUES
				(1, 'Tweet', 'https://cdn/1.png', 'https://twitter.com/example/status/1801122334455667788'),
				(2, 'FA', 'https://cdn/2.png', 'http://furaffinity.net/view/555'),
				(3, 'Other', 'https://cdn/3.png', 'https://x.com/i/status/999');
		`);
		const tweet = (url: string) => checkSourceClash(db, form(), url, { root: null }, noFetch()).then(pieces);
		expect(await tweet('https://x.com/i/status/1801122334455667788?s=20')).toEqual([1]);
		expect(await tweet('https://www.x.com/someone/status/1801122334455667788/photo/1')).toEqual([1]);
		expect(await tweet('https://www.furaffinity.net/view/555/')).toEqual([2]);
		expect(await tweet('https://www.furaffinity.net/full/555')).toEqual([2]);
		expect(await tweet('https://x.com/i/status/1801122334455660000')).toEqual([]);
	});

	it("leaves out the piece's own set: its parent, its variants, and the parent a batch joins", async () => {
		const { sqlite, db } = makeDb();
		const url = 'https://www.furaffinity.net/view/12345/';
		sqlite.exec(`
			INSERT INTO images (id, title, image_url, source_post_url, parent_image_id) VALUES
				(10, 'Parent', 'https://cdn/10.png', '${url}', NULL),
				(11, 'Variant', 'https://cdn/11.png', '${url}', 10),
				(12, 'Variant two', 'https://cdn/12.png', NULL, 10);
		`);
		// Editing the parent, or a variant (whose set is the parent's): no clash.
		expect(await checkSourceClash(db, form(), url, { root: 10 }, noFetch())).toBeNull();
		// Uploading as variants of 10: no clash.
		expect(await checkSourceClash(db, form(), url, { root: 10 }, noFetch())).toBeNull();
		// A new piece: the set is one duplicate, reported as its parent, with every
		// variant counted.
		const result = await checkSourceClash(db, form(), url, { root: null }, noFetch());
		expect(result?.data.sourceClash.pieces).toEqual([
			expect.objectContaining({ imageId: 10, title: 'Parent', variantCount: 2 })
		]);
	});

	it('leaves out the piece being edited when the save moves it under another parent', async () => {
		const { sqlite, db } = makeDb();
		const url = 'https://www.furaffinity.net/view/12345/';
		sqlite.exec(`
			INSERT INTO images (id, title, image_url, source_post_url, parent_image_id) VALUES
				(3, 'New parent', 'https://cdn/3.png', '${url}', NULL),
				(10, 'Old parent', 'https://cdn/10.png', '${url}', NULL),
				(11, 'Being edited', 'https://cdn/11.png', '${url}', 10);
		`);
		// Piece 11 is moving from 10 to 3: its old parent is now another piece, and
		// its own row is never one.
		const result = await checkSourceClash(db, form(), url, { root: 3, id: 11 }, noFetch());
		expect(pieces(result)).toEqual([10]);
	});

	it('lists several pieces once each, in id order', async () => {
		const { sqlite, db } = makeDb();
		const url = 'https://twitter.com/i/status/1801122334455667788';
		sqlite.exec(`
			INSERT INTO images (id, title, image_url, source_post_url, parent_image_id) VALUES
				(3, 'Pool party', 'https://cdn/3.png', NULL, NULL),
				(5, 'Pool party, page 2', 'https://cdn/5.png', '${url}', NULL),
				(8, 'Pool party (alt)', 'https://cdn/8.png', '${url}', 3),
				(9, 'Pool party (alt 2)', 'https://cdn/9.png', '${url}', 3),
				(20, 'Pool party, page 3', 'https://cdn/20.png', '${url}', NULL);
		`);
		const result = await checkSourceClash(db, form(), url, { root: null }, noFetch());
		// The pieces' own ids, though 3's set only matches at its variants, 8 and 9,
		// which come after piece 5.
		expect(pieces(result)).toEqual([3, 5, 20]);
		expect(result?.data.sourceClash.pieces.find((p) => p.imageId === 3)).toMatchObject({
			title: 'Pool party',
			variantCount: 2,
			// The root carries no link, so the matching variant's stands in.
			sourcePostUrl: url
		});
	});

	describe('Bluesky handle and DID spellings', () => {
		const seedDid = () => {
			const env = makeDb();
			env.sqlite.exec(`INSERT INTO images (id, title, image_url, source_post_url) VALUES (1, 'Saved by DID', 'https://cdn/1.png', '${byDid}')`);
			return env;
		};

		it('matches a handle link against a DID link with one getProfile call', async () => {
			const { db } = seedDid();
			const fetchFn = profileFetch();
			const result = await checkSourceClash(db, form(), byHandle, { root: null }, fetchFn);
			expect(pieces(result)).toEqual([1]);
			expect(fetchFn).toHaveBeenCalledTimes(1);
			const asked = new URL(String(fetchFn.mock.calls[0][0]));
			expect(asked.origin + asked.pathname).toBe('https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile');
			expect(asked.searchParams.get('actor')).toBe(HANDLE);
		});

		it('matches a DID link against a handle link the same way', async () => {
			const { sqlite, db } = makeDb();
			sqlite.exec(`INSERT INTO images (id, title, image_url, source_post_url) VALUES (2, 'Saved by handle', 'https://cdn/2.png', 'https://bsky.app/profile/Example.bsky.social/post/${RKEY}/liked-by')`);
			const fetchFn = profileFetch();
			expect(pieces(await checkSourceClash(db, form(), byDid, { root: null }, fetchFn))).toEqual([2]);
			expect(fetchFn).toHaveBeenCalledTimes(1);
			expect(new URL(String(fetchFn.mock.calls[0][0])).searchParams.get('actor')).toBe(DID);
		});

		it('asks nothing when no other piece names the post under another spelling', async () => {
			const { sqlite, db } = makeDb();
			sqlite.exec(`INSERT INTO images (id, title, image_url, source_post_url) VALUES
				(1, 'Same spelling', 'https://cdn/1.png', '${byHandle}'),
				(2, 'Other post', 'https://cdn/2.png', 'https://bsky.app/profile/${DID}/post/3zzzzzzzzzzzz')`);
			const fetchFn = noFetch();
			expect(pieces(await checkSourceClash(db, form(), byHandle, { root: null }, fetchFn))).toEqual([1]);
			expect(fetchFn).not.toHaveBeenCalled();
		});

		it("asks nothing for a spelling only the piece's own set carries", async () => {
			const { db } = seedDid();
			const fetchFn = noFetch();
			expect(await checkSourceClash(db, form(), byHandle, { root: 1 }, fetchFn)).toBeNull();
			expect(fetchFn).not.toHaveBeenCalled();
		});

		it('asks nothing for a bsky link that is not a post, or a malformed account', async () => {
			const { sqlite, db } = seedDid();
			sqlite.exec(`INSERT INTO images (id, title, image_url, source_post_url) VALUES (3, 'Profile', 'https://cdn/3.png', 'https://bsky.app/profile/${DID}')`);
			const fetchFn = noFetch();
			expect(await checkSourceClash(db, form(), `https://bsky.app/profile/${HANDLE}`, { root: null }, fetchFn)).toBeNull();
			expect(await checkSourceClash(db, form(), `https://bsky.app/profile/not_a%20handle/post/${RKEY}`, { root: null }, fetchFn)).toBeNull();
			expect(fetchFn).not.toHaveBeenCalled();
		});

		it('falls back to the link as written on a 4xx, a bad body, or another account', async () => {
			const { sqlite, db } = seedDid();
			sqlite.exec(`INSERT INTO images (id, title, image_url, source_post_url) VALUES (5, 'Saved by handle', 'https://cdn/5.png', '${byHandle}')`);
			for (const fetchFn of [
				profileFetch({ error: 'InvalidRequest', message: 'Profile not found' }, 400),
				profileFetch('not a profile'),
				profileFetch({ did: 'did:plc:zzzzzzzzzzzzzzzzzzzzzzzz', handle: 'other.bsky.social' }),
				profileFetch({ did: DID, handle: 'handle.invalid' }),
				vi.fn(async () => {
					throw new TypeError('network down');
				})
			]) {
				// Only the piece saved under the same handle spelling; the save isn't
				// blocked by the failed call.
				expect(pieces(await checkSourceClash(db, form(), byHandle, { root: null }, fetchFn))).toEqual([5]);
				expect(fetchFn).toHaveBeenCalledTimes(1);
			}
		});

		it('gives up after the timeout and compares the link as written', { timeout: 10_000 }, async () => {
			const { db } = seedDid();
			// Answers only by failing when the request's own signal fires.
			const fetchFn = vi.fn(
				(_url: string | URL | Request, init?: RequestInit) =>
					new Promise<Response>((_, reject) => {
						init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
					})
			);
			const started = Date.now();
			expect(await checkSourceClash(db, form(), byHandle, { root: null }, fetchFn)).toBeNull();
			const waited = Date.now() - started;
			expect(waited).toBeGreaterThanOrEqual(2900);
			expect(waited).toBeLessThan(6000);
			expect(fetchFn).toHaveBeenCalledTimes(1);
		});

		it('makes no call on a confirmed save', async () => {
			const { db } = seedDid();
			const fetchFn = noFetch();
			expect(await checkSourceClash(db, form({ confirmSourceClash: '1' }), byHandle, { root: null }, fetchFn)).toBeNull();
			expect(fetchFn).not.toHaveBeenCalled();
		});
	});
});
