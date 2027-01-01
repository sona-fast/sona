import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// better-sqlite3 ships no bundled types and is a dev-only test dependency here.
// @ts-expect-error - no declaration file for 'better-sqlite3'
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from './db/schema';
import { artists, siteSettings } from './db/schema';
import { eq, sql } from 'drizzle-orm';
import { describeSync, pickRefreshedAvatar, syncArtists } from './artist-sync';
import type { SiteSettings } from './settings';

const BSKY_OLD = 'https://cdn.bsky.app/img/avatar/plain/did:a/OLD@jpeg';
const BSKY_NEW = 'https://cdn.bsky.app/img/avatar/plain/did:a/NEW@jpeg';
const SELF_HOSTED = 'https://cdn.example.com/avatars/1.png';

describe('pickRefreshedAvatar', () => {
	it('fills an empty local avatar from the registry', () => {
		expect(pickRefreshedAvatar(null, BSKY_NEW)).toBe(BSKY_NEW);
		expect(pickRefreshedAvatar('', BSKY_NEW)).toBe(BSKY_NEW);
	});

	it('replaces a stale bsky-derived local avatar when the registry differs', () => {
		expect(pickRefreshedAvatar(BSKY_OLD, BSKY_NEW)).toBe(BSKY_NEW);
	});

	it('keeps a hand-set / self-hosted local avatar untouched', () => {
		expect(pickRefreshedAvatar(SELF_HOSTED, BSKY_NEW)).toBe(SELF_HOSTED);
	});

	it('keeps the local avatar when the registry has none (never wipes)', () => {
		expect(pickRefreshedAvatar(BSKY_OLD, null)).toBe(BSKY_OLD);
	});

	it('is a no-op when the bsky avatar is already current', () => {
		expect(pickRefreshedAvatar(BSKY_NEW, BSKY_NEW)).toBe(BSKY_NEW);
	});
});

import { makeD1 } from '$lib/server/test/d1';

function makeDb() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`CREATE TABLE site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
	CREATE TABLE artists (
		id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, avatar_url TEXT,
		twitter_url TEXT, bluesky_url TEXT, telegram_url TEXT, furaffinity_url TEXT,
		deviantart_url TEXT, patreon_url TEXT, instagram_url TEXT,
		global_id TEXT UNIQUE, registry_version INTEGER, registry_synced_at TEXT,
		aliases TEXT, avatar_resolved_at TEXT, ledger_private INTEGER NOT NULL DEFAULT 0, refurrer_person_id TEXT, created_at TEXT NOT NULL
	);
	CREATE TABLE images (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL, published INTEGER NOT NULL DEFAULT 1, parent_image_id INTEGER);
	CREATE TABLE stickers (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER, pack_id INTEGER);
	CREATE TABLE sticker_packs (id INTEGER PRIMARY KEY AUTOINCREMENT, manager_artist_id INTEGER, published INTEGER NOT NULL DEFAULT 1);
	CREATE TABLE avatar_credits (avatar_id INTEGER NOT NULL, artist_id INTEGER NOT NULL);
	CREATE TABLE vr_avatars (id INTEGER PRIMARY KEY AUTOINCREMENT, published INTEGER NOT NULL DEFAULT 1);
	CREATE TABLE commissions (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL);`);
	return drizzle(makeD1(sqlite), { schema });
}

const ENV = { REGISTRY_API_KEY: 'test-key' } as unknown as App.Platform['env'];
// syncArtists only reads registryOverridesLocal, and only inside the delta-refresh
// loop (which our empty delta feed never enters). The rest is irrelevant here.
const SETTINGS = { registryOverridesLocal: false } as unknown as SiteSettings;

// Route registry HTTP: the delta feed (job 1) returns empty so only the backfill
// runs; the handle search returns whatever candidate the test supplies.
function stubRegistry(searchArtists: unknown[]) {
	vi.stubGlobal(
		'fetch',
		vi.fn((url: string) => {
			const body = url.includes('/v1/artists/search')
				? { artists: searchArtists }
				: { artists: [], nextCursor: null };
			return Promise.resolve(
				new Response(JSON.stringify(body), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				})
			);
		})
	);
}

// Route the delta feed to a single canned response (status + body) so the client's
// refusal/fail-soft split is exercised for real; the handle search stays healthy so
// a failure can only come from the delta feed.
function stubDeltaResponse(status: number, body: unknown) {
	vi.stubGlobal(
		'fetch',
		vi.fn((url: string) =>
			Promise.resolve(
				url.includes('/v1/artists/search')
					? new Response(JSON.stringify({ artists: [] }), { status: 200 })
					: new Response(JSON.stringify(body), {
							status,
							headers: { 'content-type': 'application/json' }
						})
			)
		)
	);
}

// Route the delta feed page by page: `pages` is a list of [status, body] pairs served
// in request order, so a LATER page can fail after an earlier one already succeeded
// (the single-response stub above can't express that). The handle search stays healthy
// — it's a different, unauthenticated endpoint — so the backfill can be observed.
function stubDeltaPages(pages: [number, unknown][], searchArtists: unknown[] = []) {
	let page = 0;
	vi.stubGlobal(
		'fetch',
		vi.fn((url: string) => {
			const headers = { 'content-type': 'application/json' };
			if (String(url).includes('/v1/artists/search'))
				return Promise.resolve(
					new Response(JSON.stringify({ artists: searchArtists }), { status: 200, headers })
				);
			const [status, body] = pages[Math.min(page++, pages.length - 1)];
			return Promise.resolve(new Response(JSON.stringify(body), { status, headers }));
		})
	);
}

/** A registry delta record for a linked local row. */
function deltaArtist(globalId: string, version: number, updatedAt: string) {
	return {
		globalId,
		displayName: globalId,
		avatarUrl: null,
		bio: null,
		socials: {},
		status: 'active' as const,
		mergedInto: null,
		version,
		updatedAt
	};
}

function searchCalls() {
	return vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/v1/artists/search'));
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('syncArtists delta feed — authentication', () => {
	it('sends the fork key as a bearer token on the delta request', async () => {
		const db = makeDb();
		stubDeltaResponse(200, { artists: [], nextCursor: null });

		await syncArtists(db, ENV, SETTINGS);

		const fetchMock = vi.mocked(fetch);
		const deltaCall = fetchMock.mock.calls.find(([url]) =>
			String(url).includes('/v1/artists?')
		);
		expect(deltaCall).toBeDefined();
		const init = deltaCall![1] as RequestInit;
		expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-key');
	});

	// The whole point of the change: a 401 must NOT come back as a successful sync of
	// zero artists (the pre-fix behaviour), because that is indistinguishable from
	// "no new artists" and would silently stop imports forever.
	it('throws on a 401 refusal instead of reporting a zero-artist success', async () => {
		const db = makeDb();
		stubDeltaResponse(401, { error: 'invalid fork key' });

		await expect(syncArtists(db, ENV, SETTINGS)).rejects.toThrow(/401.*invalid fork key/);
	});

	it('throws on a 403 refusal too, naming the status and the registry reason', async () => {
		const db = makeDb();
		stubDeltaResponse(403, { error: 'fork key revoked' });

		await expect(syncArtists(db, ENV, SETTINGS)).rejects.toThrow(/403.*fork key revoked/);
	});

	// A transient outage must stay soft: turning it into a hard cron failure would
	// page us for every registry blip.
	it('still fails soft on a 5xx (no throw, empty delta, backfill continues)', async () => {
		const db = makeDb();
		const now = new Date().toISOString();
		await db
			.insert(artists)
			.values({ name: 'mlyeko', twitterUrl: 'https://twitter.com/mlyeko', createdAt: now });
		stubDeltaResponse(503, { error: 'registry down' });

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ refreshed: 0, scanned: 1 });
	});

	it('still fails soft when the delta request rejects (network error)', async () => {
		const db = makeDb();
		vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ refreshed: 0, linked: 0 });
	});

	// Only 401/403 is fatal. The registry's read limiter answers 429 with a JSON error
	// body, and cron subrequests carry no eyeball IP, so every fork shares one bucket —
	// a rate-limit is transient and self-correcting. Failing the whole run for it turns
	// a no-op into a failed job (and an "Import all" that imports nothing).
	it.each([
		[429, 'rate limited — slow down'],
		[408, 'request timeout']
	])('does NOT throw on a transient %i refusal (fails soft, backfill still runs)', async (status, reason) => {
		const db = makeDb();
		const now = new Date().toISOString();
		await db
			.insert(artists)
			.values({ name: 'mlyeko', twitterUrl: 'https://twitter.com/mlyeko', createdAt: now });
		stubDeltaResponse(status, { error: reason });

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ refreshed: 0, scanned: 1 });
	});

	// The reachable-today shape: page 1 fine, page 2 rate-limited. The run resolves and
	// keeps page 1 — previously it 500'd the cron endpoint and recorded a failed job.
	it('resolves and keeps page 1 when page 2 is rate-limited (429)', async () => {
		const db = makeDb();
		const now = new Date().toISOString();
		await db.insert(artists).values({ name: 'mlyeko', globalId: 'g-mlyeko', createdAt: now });
		await db
			.insert(artists)
			.values({ name: 'Nyx', twitterUrl: 'https://twitter.com/nyx', createdAt: now });
		stubDeltaPages([
			[200, { artists: [deltaArtist('g-mlyeko', 7, now)], nextCursor: 'c1' }],
			[429, { error: 'rate limited — slow down' }]
		]);

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ refreshed: 1, scanned: 1 });
		const lastSync = await db
			.select()
			.from(siteSettings)
			.where(eq(siteSettings.key, 'registryLastSync'))
			.get();
		expect(lastSync?.value).toBe(now);
		expect(searchCalls()).toHaveLength(1);
	});

	// A refusal on page 2 must not discard page 1: throwing inside the paging loop
	// skipped the cursor write AND the (healthy, unauthenticated) backfill, so every run
	// re-walked the same pages and no unlinked artist ever got linked.
	it('keeps the pages that succeeded when a later page is refused (cursor + backfill still run)', async () => {
		const db = makeDb();
		const now = new Date().toISOString();
		await db.insert(artists).values({ name: 'mlyeko', globalId: 'g-mlyeko', createdAt: now });
		// Unlinked, with a handle — the backfill must reach it despite the refusal.
		await db
			.insert(artists)
			.values({ name: 'Nyx', twitterUrl: 'https://twitter.com/nyx', createdAt: now });
		stubDeltaPages([
			[200, { artists: [deltaArtist('g-mlyeko', 7, now)], nextCursor: 'c1' }],
			[401, { error: 'invalid fork key' }]
		]);

		// Fail-loud is preserved: a 401 is fatal, so the run still reports failure…
		await expect(syncArtists(db, ENV, SETTINGS)).rejects.toThrow(/401.*invalid fork key/);

		// …but only after page 1's work persisted.
		const row = await db.select().from(artists).where(eq(artists.globalId, 'g-mlyeko')).get();
		expect(row?.registryVersion).toBe(7);
		// The sync cursor advanced, so the next run resumes instead of re-walking page 1.
		const lastSync = await db
			.select()
			.from(siteSettings)
			.where(eq(siteSettings.key, 'registryLastSync'))
			.get();
		expect(lastSync?.value).toBe(now);
		// And the backfill ran: the handle search was called for the unlinked artist.
		expect(searchCalls()).toHaveLength(1);
	});

	it('refreshes linked artists as before when the key works', async () => {
		const db = makeDb();
		const now = new Date().toISOString();
		await db
			.insert(artists)
			.values({ name: 'mlyeko', globalId: 'g-mlyeko', createdAt: now });
		stubDeltaResponse(200, {
			artists: [
				{
					globalId: 'g-mlyeko',
					displayName: 'mlyeko',
					avatarUrl: BSKY_NEW,
					bio: null,
					socials: {},
					status: 'active',
					mergedInto: null,
					version: 9,
					updatedAt: now
				}
			],
			nextCursor: null
		});

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary.refreshed).toBe(1);
		const row = await db.select().from(artists).where(eq(artists.globalId, 'g-mlyeko')).get();
		expect(row?.registryVersion).toBe(9);
		expect(row?.avatarUrl).toBe(BSKY_NEW);
	});
});

describe('syncArtists delta feed — Patreon links are stored flat', () => {
	// Same ingest rule as the artist forms: every Patreon spelling that names a
	// creator lands as https://www.patreon.com/<name>, so variants never collide.
	async function syncOne(socials: Record<string, string>, aliasSocials: Record<string, string> = {}) {
		const db = makeDb();
		const now = new Date().toISOString();
		await db.insert(artists).values({ name: 'Bob', globalId: 'g-bob', createdAt: now });
		stubDeltaResponse(200, {
			artists: [
				{
					...deltaArtist('g-bob', 3, now),
					socials,
					aliases: [{ displayName: 'Old Bob', socials: aliasSocials }]
				}
			],
			nextCursor: null
		});
		await syncArtists(db, ENV, { registryOverridesLocal: true } as unknown as SiteSettings);
		return (await db.select().from(artists).where(eq(artists.globalId, 'g-bob')).get())!;
	}

	it('stores a registry /cw/ link as the flat form', async () => {
		const row = await syncOne({ patreonUrl: 'patreon.com/cw/Bob_Art' });
		expect(row.patreonUrl).toBe('https://www.patreon.com/Bob_Art');
	});

	it('stores an alias /c/ link as the flat form', async () => {
		const row = await syncOne({}, { patreonUrl: 'https://www.patreon.com/c/OldBob' });
		expect(JSON.parse(row.aliases!)).toEqual([
			{ displayName: 'Old Bob', socials: { patreonUrl: 'https://www.patreon.com/OldBob' } }
		]);
	});

	it('keeps a Patreon link with no creator name as sanitizeUrl left it', async () => {
		const row = await syncOne({ patreonUrl: 'patreon.com/user?u=1' });
		expect(row.patreonUrl).toBe('https://patreon.com/user?u=1');
	});

	it('still drops a javascript: Patreon value and leaves other platforms alone', async () => {
		const row = await syncOne({
			patreonUrl: 'javascript:alert(1)',
			twitterUrl: 'https://twitter.com/c/bob'
		});
		expect(row.patreonUrl).toBeNull();
		expect(row.twitterUrl).toBe('https://twitter.com/c/bob');
	});
});

// SONA-244: with "keep updated" on, the registry's copy replaces the artist's
// links. One that now goes to another account is somebody else, so ReFurrer's id
// for the old artist goes with it.
describe('syncArtists delta feed — the ReFurrer id', () => {
	async function syncOver(stored: Record<string, string>, socials: Record<string, string>, displayName = 'Thistle') {
		const db = makeDb();
		const now = new Date().toISOString();
		await db
			.insert(artists)
			.values({ name: 'Thistle', globalId: 'g-thistle', refurrerPersonId: 'p1abc', createdAt: now, ...stored });
		stubDeltaResponse(200, {
			artists: [{ ...deltaArtist('g-thistle', 3, now), displayName, socials }],
			nextCursor: null
		});
		await syncArtists(db, ENV, { registryOverridesLocal: true } as unknown as SiteSettings);
		return (await db.select().from(artists).get())!.refurrerPersonId;
	}
	const FA = (user: string) => `https://www.furaffinity.net/user/${user}/`;

	it('is kept for the same account, and when the copy adds a link', async () => {
		expect(await syncOver({ furAffinityUrl: FA('thistle') }, { furAffinityUrl: FA('Thistle') })).toBe('p1abc');
		expect(
			await syncOver(
				{ furAffinityUrl: FA('thistle') },
				{ furAffinityUrl: FA('thistle'), twitterUrl: 'https://twitter.com/thistle' }
			)
		).toBe('p1abc');
	});

	it('is dropped when a link goes to another account, or is gone', async () => {
		expect(await syncOver({ furAffinityUrl: FA('thistle') }, { furAffinityUrl: FA('thorn') })).toBeNull();
		expect(
			await syncOver({ furAffinityUrl: FA('thistle'), twitterUrl: 'https://twitter.com/thistle' }, { furAffinityUrl: FA('thistle') })
		).toBeNull();
	});

	it('goes by the name when the artist had no link that says who they are', async () => {
		expect(await syncOver({}, {})).toBe('p1abc');
		expect(await syncOver({}, {}, 'Thorn')).toBeNull();
	});
});

describe('syncArtists backfill — identity verification', () => {
	const now = new Date().toISOString();

	it('does NOT stamp when the only overlap is a same-string handle on a DIFFERENT platform', async () => {
		const db = makeDb();
		await db
			.insert(artists)
			.values({ name: 'mlyeko', twitterUrl: 'https://twitter.com/mlyeko', createdAt: now });

		// The registry-collision shape: "Buttsteak" has a Twitter URL pasted into its
		// Instagram field, indexed as instagram handle "twitter.com" — it shares the
		// string "twitter.com" with the local artist's URL but no same-platform handle.
		stubRegistry([
			{
				globalId: 'g-buttsteak',
				displayName: 'Buttsteak',
				avatarUrl: null,
				bio: null,
				socials: { instagramUrl: 'https://twitter.com/buttsteak' },
				status: 'active',
				mergedInto: null,
				version: 3,
				updatedAt: now
			}
		]);

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary.linked).toBe(0);
		const row = await db.select().from(artists).where(eq(artists.name, 'mlyeko')).get();
		expect(row?.globalId).toBeNull();
	});

	it('stamps when a candidate shares the same handle on the SAME platform', async () => {
		const db = makeDb();
		await db
			.insert(artists)
			.values({ name: 'mlyeko', twitterUrl: 'https://twitter.com/mlyeko', createdAt: now });

		stubRegistry([
			{
				globalId: 'g-mlyeko',
				displayName: 'mlyeko',
				avatarUrl: null,
				bio: null,
				// x.com vs twitter.com must still match after normalization.
				socials: { twitterUrl: 'https://x.com/mlyeko' },
				status: 'active',
				mergedInto: null,
				version: 7,
				updatedAt: now
			}
		]);

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary.linked).toBe(1);
		const row = await db.select().from(artists).where(eq(artists.name, 'mlyeko')).get();
		expect(row?.globalId).toBe('g-mlyeko');
		expect(row?.registryVersion).toBe(7);
	});

	// SONA-236: the search sends the artist's handle to the shared registry, so
	// an artist who exists only for a private commission entry is never searched.
	it('searches an artist who has only commission entries when Keep private is unticked', async () => {
		const db = makeDb();
		await db.insert(artists).values([
			{ id: 1, name: 'ledger only', twitterUrl: 'https://twitter.com/ledgeronly', createdAt: now },
			{ id: 2, name: 'has a piece', twitterUrl: 'https://twitter.com/hasapiece', createdAt: now },
			{ id: 3, name: 'has a sticker', twitterUrl: 'https://twitter.com/hasasticker', createdAt: now },
			{ id: 4, name: 'manages a pack', twitterUrl: 'https://twitter.com/managesapack', createdAt: now },
			{ id: 5, name: 'has a credit', twitterUrl: 'https://twitter.com/hasacredit', createdAt: now }
		]);
		await db.run(sql`INSERT INTO commissions (artist_id) VALUES (1), (2), (3), (4), (5)`);
		await db.run(sql`INSERT INTO images (artist_id) VALUES (2)`);
		await db.run(sql`INSERT INTO stickers (artist_id) VALUES (3)`);
		await db.run(sql`INSERT INTO sticker_packs (manager_artist_id) VALUES (4)`);
		await db.run(sql`INSERT INTO avatar_credits (avatar_id, artist_id) VALUES (1, 5)`);

		stubRegistry([]);

		await syncArtists(db, ENV, SETTINGS);
		const searched = searchCalls().map(([url]) => decodeURIComponent(String(url)));
		// Keep private is the only rule (SONA-236): entries alone don't hide them.
		for (const handle of ['ledgeronly', 'hasapiece', 'hasasticker', 'managesapack', 'hasacredit']) {
			expect(searched.some((u) => u.includes(handle)), handle).toBe(true);
		}
	});

	// Q26: the owner's "keep private" flag skips the search with no entries at
	// all, until work by the artist is published.
	it('skips a flagged artist with no entries, and searches them once a piece by them is published', async () => {
		const db = makeDb();
		await db.insert(artists).values([
			{ id: 1, name: 'flagged', twitterUrl: 'https://twitter.com/flaggedonly', ledgerPrivate: true, createdAt: now },
			{ id: 2, name: 'flagged published', twitterUrl: 'https://twitter.com/flaggedpub', ledgerPrivate: true, createdAt: now }
		]);
		await db.run(sql`INSERT INTO images (artist_id, published) VALUES (2, 1)`);

		stubRegistry([]);

		await syncArtists(db, ENV, SETTINGS);
		const searched = searchCalls().map(([url]) => decodeURIComponent(String(url)));
		expect(searched.some((u) => u.includes('flaggedonly'))).toBe(false);
		expect(searched.some((u) => u.includes('flaggedpub'))).toBe(true);
	});

	it('leaves the artist unlinked when the search returns no candidates', async () => {
		const db = makeDb();
		await db
			.insert(artists)
			.values({ name: 'mlyeko', twitterUrl: 'https://twitter.com/mlyeko', createdAt: now });

		stubRegistry([]);

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary.linked).toBe(0);
		const row = await db.select().from(artists).where(eq(artists.name, 'mlyeko')).get();
		expect(row?.globalId).toBeNull();
	});
});

describe('syncArtists backfill — degraded searches are counted, and an all-failed run is loud', () => {
	async function seedUnlinked(db: ReturnType<typeof makeDb>, n: number) {
		const now = new Date().toISOString();
		for (let i = 0; i < n; i++)
			await db
				.insert(artists)
				.values({ name: `artist${i}`, twitterUrl: `https://twitter.com/artist${i}`, createdAt: now });
	}

	// Delta feed healthy and empty; every search answered by whatever `search` returns.
	// A factory (not a Response) so a test can vary the answer per call — a Response
	// body can only be consumed once, and the interesting runs mix statuses.
	function stubSearch(search: () => Response) {
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string) =>
				Promise.resolve(
					String(url).includes('/v1/artists/search')
						? search()
						: new Response(JSON.stringify({ artists: [], nextCursor: null }), {
								status: 200,
								headers: { 'content-type': 'application/json' }
							})
				)
			)
		);
	}

	const JSON_HEADERS = { 'content-type': 'application/json' };
	/** A healthy, empty search answer. */
	const emptySearch = () => new Response(JSON.stringify({ artists: [] }), { status: 200, headers: JSON_HEADERS });
	/** Serve `statuses` in call order, the last one repeating once exhausted. */
	function searchStatuses(...statuses: number[]) {
		let i = 0;
		return () => {
			const status = statuses[Math.min(i++, statuses.length - 1)];
			return status === 200 ? emptySearch() : new Response('upstream said no', { status });
		};
	}

	// For four days every search on every fork was challenged and every run reported
	// "ok, linked 0". A run in which NO search got through did no backfill at all.
	it('throws RegistrySearchError when every search in the run failed', async () => {
		const db = makeDb();
		await seedUnlinked(db, 3);
		stubSearch(
			() => new Response('<html/>', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
		);

		await expect(syncArtists(db, ENV, SETTINGS)).rejects.toThrow(
			/all 3 backfill searches failed.*blocked by a Cloudflare challenge/
		);
	});

	// A reachable registry answering a definitive 4xx about the handle is a degraded
	// run, not an unreachable registry: it counts as failed but never trips the alarm,
	// whose wording says "couldn't reach".
	it.each([400, 404, 410])(
		'does NOT throw when every search got a definitive %i from a reachable registry',
		async (status) => {
			const db = makeDb();
			await seedUnlinked(db, 3);
			stubSearch(
				() =>
					new Response(JSON.stringify({ error: 'no such handle' }), {
						status,
						headers: { 'content-type': 'application/json' }
					})
			);

			const summary = await syncArtists(db, ENV, SETTINGS);
			expect(summary).toMatchObject({ scanned: 3, searchFailed: 3, rateLimited: 0 });
			expect(summary.lastSearchFailure).toMatch(new RegExp(`HTTP ${status}`));
		}
	);

	it.each([
		['a 5xx', () => new Response('bad gateway', { status: 502 })],
		['a 408', () => new Response('', { status: 408 })]
	])('still throws when every search hit %s', async (_label, search) => {
		const db = makeDb();
		await seedUnlinked(db, 3);
		stubSearch(search);

		await expect(syncArtists(db, ENV, SETTINGS)).rejects.toThrow(/all 3 backfill searches failed/);
	});

	// "Every search failed" means nothing on a one-artist fork: a single timeout or
	// 5xx would turn its daily run red forever. The run needs a sample first.
	it('does not throw when only one or two searches existed to fail', async () => {
		const db = makeDb();
		await seedUnlinked(db, 1);
		stubSearch(searchStatuses(502));

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ scanned: 1, searchFailed: 1 });
		expect(summary.lastSearchFailure).toMatch(/HTTP 502/);
	});

	// The registry's unauthenticated read limiter is shared by every fork, so one
	// 06:30 UTC sweep rate-limits all of them at once. isFatalRefusal already calls a
	// 429 non-fatal everywhere else; counting it here would contradict that.
	it('does not count a rate-limited (429) search as a failure, but still names it', async () => {
		const db = makeDb();
		await seedUnlinked(db, 3);
		stubSearch(searchStatuses(429));

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ scanned: 3, searchFailed: 0, rateLimited: 3 });
		expect(summary.lastRateLimit).toMatch(/HTTP 429/);
		// The back-pressure reason must never be parked in the failure field: that is
		// how a job detail came to read "2 searches failed (HTTP 429)".
		expect(summary.lastSearchFailure).toBeUndefined();
	});

	// A 408 says OUR request never arrived in time — that is a failure, not the
	// registry pushing back. Grouping it with 429 meant a fork that timed out on every
	// search forever could never trip the all-searches-failed alarm.
	it('counts a timed-out (408) search as a failure, so an all-408 run still throws', async () => {
		const db = makeDb();
		await seedUnlinked(db, 3);
		stubSearch(searchStatuses(408));

		await expect(syncArtists(db, ENV, SETTINGS)).rejects.toThrow(
			/all 3 backfill searches failed.*HTTP 408/
		);
	});

	it('names the 408 as a search failure, not back-pressure', async () => {
		const db = makeDb();
		// Two artists stays below the "enough of a sample to be an outage" floor, so the
		// counters are observable without the throw.
		await seedUnlinked(db, 2);
		stubSearch(searchStatuses(408));

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ scanned: 2, searchFailed: 2, rateLimited: 0 });
		expect(summary.lastSearchFailure).toMatch(/HTTP 408/);
		expect(summary.lastRateLimit).toBeUndefined();
	});

	// The mixed run the single lastFailure field could not describe: two real failures
	// and three rate limits, with the LAST call a 429. One shared reason meant the job
	// detail read "2 of 5 searches failed (HTTP 429)" — a cause that never failed one.
	it('keeps each count next to its own reason when failures and rate limits mix', async () => {
		const db = makeDb();
		await seedUnlinked(db, 5);
		stubSearch(searchStatuses(502, 502, 429, 429, 429));

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ scanned: 5, searchFailed: 2, rateLimited: 3 });
		expect(summary.lastSearchFailure).toMatch(/502/);
		expect(summary.lastRateLimit).toMatch(/429/);
		const detail = describeSync(summary);
		expect(detail).toContain('2 of 5 searches failed (HTTP 502');
		expect(detail).toContain('3 calls rate-limited (HTTP 429');
	});

	// Cross-category leak the other way: the 429 belongs to a search, so it must not be
	// printed as the reason a delta page failed.
	it('never prints a search rate limit as the delta page reason', async () => {
		const db = makeDb();
		await seedUnlinked(db, 1);
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string) =>
				Promise.resolve(
					String(url).includes('/v1/artists/search')
						? new Response('slow down', { status: 429 })
						: new Response(JSON.stringify({ error: 'registry down' }), {
								status: 503,
								headers: JSON_HEADERS
							})
				)
			)
		);

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ deltaFailed: 1, rateLimited: 1, searchFailed: 0 });
		expect(summary.lastDeltaFailure).toMatch(/503/);
		expect(summary.lastRateLimit).toMatch(/429/);
		expect(describeSync(summary)).toContain('1 delta page(s) failed (HTTP 503');
		expect(describeSync(summary)).not.toMatch(/delta page\(s\) failed \(HTTP 429/);
	});

	// A 4xx delta refusal returns before `call`'s onFail hook, so a non-fatal one used
	// to leave every counter at zero — a rate-limited run read as a healthy empty feed.
	// It counts as a rate limit, not a failure: the admin toast sums deltaFailed into
	// "failed", and a shared limiter is not a broken fork.
	it('counts a non-fatal delta refusal (429) as back-pressure and names it', async () => {
		const db = makeDb();
		stubDeltaResponse(429, { error: 'rate limited — slow down' });

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ rateLimited: 1, deltaFailed: 0 });
		expect(summary.lastRateLimit).toMatch(/429/);
		expect(summary.lastDeltaFailure).toBeUndefined();
	});

	// A non-fatal 4xx that is NOT back-pressure is still a failed page.
	it('counts a non-fatal delta refusal (400) as a failed page', async () => {
		const db = makeDb();
		stubDeltaResponse(400, { error: 'bad cursor' });

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ rateLimited: 0, deltaFailed: 1 });
		expect(summary.lastDeltaFailure).toMatch(/HTTP 400: bad cursor/);
	});

	// describeOpaqueRefusal already writes its own "HTTP <status>" prefix, so prefixing
	// again printed "HTTP 403: HTTP 403 (cf-ray …)" in the job log.
	it('does not double the status when the refusal reason already names it', async () => {
		const db = makeDb();
		vi.stubGlobal(
			'fetch',
			vi.fn(() =>
				Promise.resolve(new Response('<html/>', { status: 400, headers: { 'cf-ray': 'a3e7bc522cbfa3c2-SEA' } }))
			)
		);

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ deltaFailed: 1 });
		expect(summary.lastDeltaFailure).toBe('HTTP 400 (cf-ray a3e7bc522cbfa3c2 SEA)');
	});

	// The counterpart: deciding the prefix by TEXT let a registry-authored 400 whose
	// message happens to start with "HTTP " be reported unprefixed, naming a status
	// the response never had. The prefix follows the SOURCE of the message.
	it('still prefixes the real status when the registry wrote a message starting with "HTTP "', async () => {
		const db = makeDb();
		stubDeltaResponse(400, { error: 'HTTP 429 too many requests from your fork' });

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ rateLimited: 0, deltaFailed: 1 });
		expect(summary.lastDeltaFailure).toBe('HTTP 400: HTTP 429 too many requests from your fork');
	});

	it('does NOT throw when some searches got through, but counts and names the failures', async () => {
		const db = makeDb();
		await seedUnlinked(db, 3);
		// First search fails (5xx), the rest are healthy and empty.
		stubSearch(searchStatuses(502, 200));

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ scanned: 3, searchFailed: 1, linked: 0 });
		expect(summary.lastSearchFailure).toMatch(/HTTP 502/);
	});

	it('reports zero failures and no reason on a fully healthy run', async () => {
		const db = makeDb();
		await seedUnlinked(db, 2);
		stubRegistry([]);

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ scanned: 2, searchFailed: 0, rateLimited: 0, deltaFailed: 0 });
		expect(summary.lastSearchFailure).toBeUndefined();
		expect(summary.lastRateLimit).toBeUndefined();
		expect(summary.lastDeltaFailure).toBeUndefined();
	});

	// Nothing to judge: a fork with no unlinked artists never searches, so an outage
	// elsewhere must not turn its run red.
	it('does not throw when there was nothing to search, even if the registry is down', async () => {
		const db = makeDb();
		vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ scanned: 0, searchFailed: 0, deltaFailed: 1 });
		expect(summary.lastDeltaFailure).toBe('offline');
	});

	it('counts a delta page that failed soft (5xx) and names it', async () => {
		const db = makeDb();
		stubDeltaResponse(503, { error: 'registry down' });

		const summary = await syncArtists(db, ENV, SETTINGS);
		expect(summary).toMatchObject({ deltaFailed: 1 });
		expect(summary.lastDeltaFailure).toMatch(/HTTP 503/);
	});
});

describe('describeSync', () => {
	it('is the old two-number line when nothing degraded', () => {
		expect(
			describeSync({
				refreshed: 2,
				linked: 1,
				scanned: 4,
				searchFailed: 0,
				rateLimited: 0,
				deltaFailed: 0
			})
		).toBe('refreshed 2, linked 1');
	});

	it('names how many searches failed and why', () => {
		expect(
			describeSync({
				refreshed: 0,
				linked: 0,
				scanned: 20,
				searchFailed: 3,
				rateLimited: 0,
				deltaFailed: 0,
				lastSearchFailure: 'HTTP 502 (cf-ray x-SEA)'
			})
		).toBe('refreshed 0, linked 0, 3 of 20 searches failed (HTTP 502 (cf-ray x-SEA))');
	});

	it('names failed delta pages', () => {
		expect(
			describeSync({
				refreshed: 0,
				linked: 0,
				scanned: 0,
				searchFailed: 0,
				rateLimited: 0,
				deltaFailed: 2,
				lastDeltaFailure: 'HTTP 503: registry down'
			})
		).toBe('refreshed 0, linked 0, 2 delta page(s) failed (HTTP 503: registry down)');
	});

	// A rate-limited search never counts as a failure, so it needs a clause of its own —
	// otherwise that run reports nothing at all.
	it('names rate-limited searches in their own clause', () => {
		expect(
			describeSync({
				refreshed: 0,
				linked: 0,
				scanned: 3,
				searchFailed: 0,
				rateLimited: 3,
				deltaFailed: 0,
				lastRateLimit: 'HTTP 429'
			})
		).toBe('refreshed 0, linked 0, 3 calls rate-limited (HTTP 429)');
	});

	// Each clause carries its own reason: the shared field used to print whichever
	// failure happened last next to every count.
	it('keeps three causes apart in one line', () => {
		expect(
			describeSync({
				refreshed: 1,
				linked: 0,
				scanned: 5,
				searchFailed: 2,
				rateLimited: 3,
				deltaFailed: 1,
				lastSearchFailure: 'HTTP 502',
				lastRateLimit: 'HTTP 429',
				lastDeltaFailure: 'HTTP 503: registry down'
			})
		).toBe(
			'refreshed 1, linked 0, 2 of 5 searches failed (HTTP 502), 3 calls rate-limited (HTTP 429), 1 delta page(s) failed (HTTP 503: registry down)'
		);
	});
});
