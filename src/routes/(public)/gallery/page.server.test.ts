import { describe, it, expect } from 'vitest';
// better-sqlite3 ships no bundled types and is a dev-only test dependency here.
// @ts-expect-error - no declaration file for 'better-sqlite3'
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { sql as sqlq } from 'drizzle-orm';
import * as schema from '$lib/server/db/schema';
import { artists, images } from '$lib/server/db/schema';
import { clearStickerTabCache } from '$lib/server/stickers';
import { clearVrTabCache } from '$lib/server/vr-gate';
import { clearFursuitPhotosCache } from '$lib/server/fursuit-import';

import { load } from './+page.server';
import { MAX_FILTER_LENGTH } from '$lib/gallery';

import { makeD1 } from '$lib/server/test/d1';

// Only the tables the gallery load reads. Columns limited to what the load's
// queries reference. `envExtra` layers extra env vars (e.g. FURTRACK_MODE)
// onto the platform for the fursuit-gating cases.
function makeDb(envExtra: Record<string, string> = {}) {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE artists (
			id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, avatar_url TEXT,
			twitter_url TEXT, bluesky_url TEXT, telegram_url TEXT, furaffinity_url TEXT,
			deviantart_url TEXT, patreon_url TEXT, instagram_url TEXT,
			global_id TEXT UNIQUE, registry_version INTEGER, registry_synced_at TEXT,
			aliases TEXT, avatar_resolved_at TEXT, ledger_private INTEGER NOT NULL DEFAULT 0, refurrer_person_id TEXT, created_at TEXT NOT NULL
		);
		CREATE TABLE images (
			id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, slug TEXT NOT NULL,
			image_url TEXT NOT NULL, thumbnail_url TEXT, width INTEGER, height INTEGER,
			file_size INTEGER, md5hash TEXT, nsfw INTEGER NOT NULL DEFAULT 0,
			published INTEGER NOT NULL DEFAULT 1, source_post_url TEXT, artist_id INTEGER NOT NULL,
			collection_id INTEGER, commissioned_at TEXT, parent_image_id INTEGER,
			variant_label TEXT, featured INTEGER NOT NULL DEFAULT 0, featured_order INTEGER,
			created_at TEXT NOT NULL
		);
		CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
		CREATE TABLE image_tags (image_id INTEGER NOT NULL, tag_id INTEGER NOT NULL);
		CREATE TABLE characters (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, is_owner INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE image_characters (image_id INTEGER NOT NULL, character_id INTEGER NOT NULL);
		CREATE TABLE fursuit_photos (id INTEGER PRIMARY KEY AUTOINCREMENT);
		CREATE TABLE vr_avatars (id INTEGER PRIMARY KEY AUTOINCREMENT, published INTEGER NOT NULL DEFAULT 1);
		CREATE TABLE sticker_packs (id INTEGER PRIMARY KEY AUTOINCREMENT, published INTEGER NOT NULL DEFAULT 1, manager_artist_id INTEGER);
		CREATE TABLE stickers (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER, pack_id INTEGER);
		CREATE TABLE avatar_credits (avatar_id INTEGER NOT NULL, artist_id INTEGER NOT NULL);
		CREATE TABLE commissions (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL);
	`);
	const d1 = makeD1(sqlite);
	return {
		db: drizzle(d1, { schema }),
		platform: { env: { DB: d1, ...envExtra } } as unknown as App.Platform
	};
}

const NOW = '2026-01-01T00:00:00.000Z';

function addArtist(db: ReturnType<typeof makeDb>['db'], name: string, aliases?: string) {
	return db.insert(artists).values({ name, aliases: aliases ?? null }).returning({ id: artists.id });
}

function addImage(
	db: ReturnType<typeof makeDb>['db'],
	opts: {
		artistId: number;
		published?: boolean;
		parentImageId?: number;
		nsfw?: boolean;
		title?: string;
		imageUrl?: string;
		thumbnailUrl?: string;
		width?: number;
		height?: number;
		createdAt?: string;
	}
) {
	return db.insert(images).values({
		title: opts.title ?? 'art',
		slug: `slug-${Math.random().toString(36).slice(2)}`,
		imageUrl: opts.imageUrl ?? 'https://example.com/a.png',
		thumbnailUrl: opts.thumbnailUrl ?? null,
		width: opts.width ?? null,
		height: opts.height ?? null,
		published: opts.published ?? true,
		nsfw: opts.nsfw ?? false,
		artistId: opts.artistId,
		parentImageId: opts.parentImageId ?? null,
		createdAt: opts.createdAt ?? NOW
	});
}

function loadEvent(platform: App.Platform, query = '') {
	return { platform, url: new URL(`http://localhost/gallery${query}`) } as never;
}

// load's PageServerLoad signature widens the return to `void | …`; narrow to the
// fields these tests read (same cast approach as admin/artists/page.server.test.ts).
type GalleryData = {
	artists: { name: string; formerly?: string[] }[];
	formerName: { searched: string; current: string } | null;
	filters: { search: string; tag: string; artist: string; character: string; rating: string };
	images: unknown[];
	total: number;
	totalWithoutRating: number;
	view: 'artwork' | 'fursuit';
	degraded: boolean;
	fursuitEnabled: boolean;
	vrEnabled: boolean;
	stickersEnabled: boolean;
	page: number;
};

async function loadData(platform: App.Platform, query = ''): Promise<GalleryData> {
	// The tab probes cache per-isolate; clear them so each load sees the
	// current DB (the matrices below re-query after seeding).
	clearStickerTabCache();
	clearVrTabCache();
	clearFursuitPhotosCache();
	return (await load(loadEvent(platform, query))) as GalleryData;
}

describe('gallery load — grid excludes unpublished images', () => {
	// SONA-167 receipts: the grid's own `published` filter had no named case —
	// every data.images assertion lived inside the alias-resolution block, so
	// deleting the constraint would have passed the suite green.
	it('lists a published image and omits an unpublished one', async () => {
		const { db, platform } = makeDb();
		const [{ id }] = await addArtist(db, 'Kestrel');
		const [{ slug: publishedSlug }] = await addImage(db, {
			artistId: id,
			published: true
		}).returning({ slug: images.slug });
		await addImage(db, { artistId: id, published: false });

		const data = await loadData(platform);
		// Identity, not just count: a bare length check passes just as happily if
		// the filter inverted and returned the unpublished image instead.
		expect(data.images).toEqual([expect.objectContaining({ slug: publishedSlug })]);
	});
});

describe('gallery load — a junk ?page= serves page 1', () => {
	// Number('abc') is NaN, and NaN reached the page data, so the pager drew
	// ?page=NaN links and marked no page as current.
	it('serves page 1 for ?page=abc', async () => {
		const { db, platform } = makeDb();
		const [{ id }] = await addArtist(db, 'Kestrel');
		const [{ slug }] = await addImage(db, { artistId: id }).returning({ slug: images.slug });

		const data = await loadData(platform, '?page=abc');

		expect(data.degraded).toBe(false);
		expect(data.images).toEqual([expect.objectContaining({ slug })]);
		expect(data.page).toBe(1);
	});
});

describe('gallery load — filter params are length-capped', () => {
	// r2-02: each filter feeds an unindexed LIKE scan; an unbounded ?q= lets one
	// request make D1 scan with a megabyte pattern. The grid caps at the same
	// length as the detail page's context, so a card link round-trips.
	it('truncates q, tag, artist and character to MAX_FILTER_LENGTH', async () => {
		const { platform } = makeDb();
		const huge = 'z'.repeat(MAX_FILTER_LENGTH + 50);
		const data = await loadData(
			platform,
			`?q=${huge}&tag=${huge}&artist=${huge}&character=${huge}`
		);
		const capped = 'z'.repeat(MAX_FILTER_LENGTH);
		expect(data.degraded).toBe(false);
		expect(data.filters).toMatchObject({ search: capped, tag: capped, artist: capped, character: capped });
	});

	// The cap must not cut a real name: the admin accepts artist names up to
	// 200 characters and the artist filter matches exactly.
	it('still filters by an artist whose name is 150 characters long', async () => {
		const { db, platform } = makeDb();
		const longName = 'L'.repeat(150);
		const [{ id: longId }] = await addArtist(db, longName);
		const [{ id: otherId }] = await addArtist(db, 'Short');
		await addImage(db, { artistId: longId });
		await addImage(db, { artistId: otherId });
		const data = await loadData(platform, `?artist=${encodeURIComponent(longName)}`);
		expect(data.filters.artist).toBe(longName);
		expect(data.formerName).toBeNull();
		expect(data.images).toHaveLength(1);
	});
});

// SONA-257: the Content filter narrows the grid by each card's own NSFW flag.
describe('gallery load — Content filter (?rating=)', () => {
	async function seedMixed() {
		const { db, platform } = makeDb();
		const [{ id }] = await addArtist(db, 'Kestrel');
		const slugOf = async (opts: Partial<Parameters<typeof addImage>[1]>) =>
			(await addImage(db, { artistId: id, ...opts }).returning({ slug: images.slug, id: images.id }))[0];
		const sfwA = await slugOf({});
		const sfwB = await slugOf({});
		const nsfw = await slugOf({ nsfw: true });
		// An SFW parent's NSFW variant: the parent's card is SFW, and under
		// NSFW only the group shows one card through this variant instead.
		const nsfwAlt = await slugOf({ nsfw: true, parentImageId: sfwA.id });
		// An unpublished NSFW piece never shows, filtered or not.
		await slugOf({ nsfw: true, published: false });
		const slugs = (data: GalleryData) => (data.images as { slug: string }[]).map((i) => i.slug).sort();
		return {
			db,
			platform,
			sfw: [sfwA.slug, sfwB.slug].sort(),
			nsfw: [nsfw.slug, nsfwAlt.slug].sort(),
			all: [sfwA.slug, sfwB.slug, nsfw.slug].sort(),
			slugs
		};
	}

	it('lists only SFW pieces under ?rating=sfw, with a matching total', async () => {
		const { platform, sfw, slugs } = await seedMixed();
		const data = await loadData(platform, '?rating=sfw');
		expect(slugs(data)).toEqual(sfw);
		expect(data.total).toBe(2);
		expect(data.filters.rating).toBe('sfw');
	});

	it('lists NSFW pieces, and SFW pieces through their NSFW variant, under ?rating=nsfw, with a matching total', async () => {
		const { platform, nsfw, slugs } = await seedMixed();
		const data = await loadData(platform, '?rating=nsfw');
		expect(slugs(data)).toEqual(nsfw);
		expect(data.total).toBe(2);
		expect(data.filters.rating).toBe('nsfw');
	});

	it('combines with the other filters', async () => {
		const { platform, slugs } = await seedMixed();
		const data = await loadData(platform, '?rating=nsfw&artist=Nobody');
		expect(slugs(data)).toEqual([]);
		expect(data.total).toBe(0);
	});

	for (const bogus of ['bogus', 'SFW', '']) {
		it(`shows the whole grid for ?rating=${bogus} and reports no filter`, async () => {
			const { platform, all, slugs } = await seedMixed();
			const data = await loadData(platform, `?rating=${bogus}`);
			expect(slugs(data)).toEqual(all);
			expect(data.total).toBe(3);
			expect(data.filters.rating).toBe('');
		});
	}

	it('keeps the Content filter on a degraded load, so the select still shows it', async () => {
		const { db, platform } = await seedMixed();
		await db.run(sqlq`DROP TABLE artists`);
		const data = await loadData(platform, '?rating=nsfw&tag=x');
		expect(data.degraded).toBe(true);
		expect(data.filters).toMatchObject({ rating: 'nsfw', tag: 'x' });
	});
});

// SONA-257: "Show all content" only shows when dropping the rating brings
// pieces back, so a rating-emptied grid gets one more count without it.
describe('gallery load — count without the Content filter', () => {
	// Counts the COUNT(*) statements the load sends, so a test can tell the
	// extra count ran from it not running.
	function countingPlatform(platform: App.Platform) {
		const d1 = platform.env.DB as unknown as { prepare: (sql: string) => unknown; batch: unknown };
		const counts: string[] = [];
		const DB = {
			prepare: (sql: string) => {
				if (sql.includes('COUNT(*)')) counts.push(sql);
				return d1.prepare(sql);
			},
			batch: d1.batch
		};
		return { platform: { env: { ...platform.env, DB } } as unknown as App.Platform, counts };
	}

	async function seed() {
		const { db, platform } = makeDb();
		const [{ id }] = await addArtist(db, 'Kestrel', JSON.stringify([{ displayName: 'KesForge' }]));
		await addImage(db, { artistId: id, title: 'fox one' });
		await addImage(db, { artistId: id, title: 'fox two' });
		return { db, ...countingPlatform(platform) };
	}

	it('counts the pieces the other filters match when the rating empties the grid', async () => {
		const { platform, counts } = await seed();
		const data = await loadData(platform, '?rating=nsfw&q=fox');
		expect(data.total).toBe(0);
		expect(data.totalWithoutRating).toBe(2);
		expect(counts).toHaveLength(2);
	});

	it('counts 0 when the other filters match nothing either', async () => {
		const { platform, counts } = await seed();
		const data = await loadData(platform, '?rating=nsfw&artist=Nobody');
		expect(data.total).toBe(0);
		expect(data.totalWithoutRating).toBe(0);
		expect(counts).toHaveLength(2);
	});

	it('counts through a former artist name, like the grid', async () => {
		const { platform } = await seed();
		const data = await loadData(platform, '?rating=nsfw&artist=KesForge');
		expect(data.formerName).toEqual({ searched: 'KesForge', current: 'Kestrel' });
		expect(data.total).toBe(0);
		expect(data.totalWithoutRating).toBe(2);
	});

	it('skips the count when the filtered grid has pieces', async () => {
		const { platform, counts } = await seed();
		const data = await loadData(platform, '?rating=sfw');
		expect(data.total).toBe(2);
		expect(data.totalWithoutRating).toBe(0);
		expect(counts).toHaveLength(1);
	});

	it('skips the count when no rating is set', async () => {
		const { platform, counts } = await seed();
		const data = await loadData(platform, '?q=nothing-matches');
		expect(data.total).toBe(0);
		expect(data.totalWithoutRating).toBe(0);
		expect(counts).toHaveLength(1);
	});

	it('reports 0 on a degraded load', async () => {
		const { db, platform } = await seed();
		await db.run(sqlq`DROP TABLE artists`);
		const data = await loadData(platform, '?rating=nsfw&q=fox');
		expect(data.degraded).toBe(true);
		expect(data.totalWithoutRating).toBe(0);
	});
});

// SONA-257, variants: under NSFW only an SFW piece shows through its first
// published NSFW variant, one card per group, in the parent's place. SFW only
// still goes by the parent's own flag.
describe('gallery load — Content filter and variants', () => {
	type Card = {
		id: number;
		slug: string;
		title: string;
		imageUrl: string;
		thumbnailUrl: string | null;
		width: number | null;
		height: number | null;
		nsfw: boolean;
		artistName: string | null;
	};

	async function seedGroups() {
		const { db, platform } = makeDb();
		const [{ id: artistId }] = await addArtist(db, 'Kestrel');
		const add = async (opts: Partial<Parameters<typeof addImage>[1]>) =>
			(await addImage(db, { artistId, ...opts }).returning({ slug: images.slug, id: images.id }))[0];
		// Upload dates, newest first: nsfwParent (03), sfwParent (02), plainSfw (01).
		const plainSfw = await add({ title: 'Plain', createdAt: '2026-01-01T00:00:00.000Z' });
		const sfwParent = await add({
			title: 'Parent',
			imageUrl: '/img/parent.png',
			thumbnailUrl: '/img/parent-thumb.png',
			width: 100,
			height: 100,
			createdAt: '2026-01-02T00:00:00.000Z'
		});
		// The parent's variants, in id order: an unpublished NSFW one, an SFW
		// one, then two published NSFW ones. Only the first published NSFW one
		// is the card. Each has a far later upload date than any parent, so a
		// card sorted by its own date would jump to the front.
		const late = '2027-06-01T00:00:00.000Z';
		await add({ title: 'Draft alt', nsfw: true, published: false, parentImageId: sfwParent.id, createdAt: late });
		await add({ title: 'SFW alt', parentImageId: sfwParent.id, createdAt: late });
		const firstNsfw = await add({
			title: 'NSFW alt',
			nsfw: true,
			imageUrl: '/img/alt.png',
			thumbnailUrl: '/img/alt-thumb.png',
			width: 300,
			height: 200,
			parentImageId: sfwParent.id,
			createdAt: late
		});
		await add({ title: 'NSFW alt 2', nsfw: true, parentImageId: sfwParent.id, createdAt: late });
		// An NSFW parent with an NSFW variant: one card, the parent's own.
		const nsfwParent = await add({ title: 'Mature', nsfw: true, createdAt: '2026-01-03T00:00:00.000Z' });
		await add({ title: 'Mature alt', nsfw: true, parentImageId: nsfwParent.id, createdAt: late });
		// An NSFW parent with an SFW variant: not in SFW only.
		const nsfwWithSfwAlt = await add({ title: 'Mature 2', nsfw: true, createdAt: '2025-12-01T00:00:00.000Z' });
		await add({ title: 'Clean edit', parentImageId: nsfwWithSfwAlt.id, createdAt: late });
		// An SFW parent whose only NSFW variant is unpublished: not in NSFW only.
		const draftOnly = await add({ title: 'Draft-only', createdAt: '2025-11-01T00:00:00.000Z' });
		await add({ title: 'Draft-only alt', nsfw: true, published: false, parentImageId: draftOnly.id, createdAt: late });
		return { db, platform, plainSfw, sfwParent, firstNsfw, nsfwParent, nsfwWithSfwAlt, draftOnly };
	}

	const cards = (data: GalleryData) => data.images as Card[];

	it("gives an SFW parent one card under NSFW only, through its first published NSFW variant, in the parent's place", async () => {
		const s = await seedGroups();
		const data = await loadData(s.platform, '?rating=nsfw');
		expect(cards(data).map((c) => c.title)).toEqual(['Mature', 'NSFW alt', 'Mature 2']);
		expect(data.total).toBe(3);
		const card = cards(data)[1];
		expect(card).toMatchObject({
			slug: s.firstNsfw.slug,
			title: 'NSFW alt',
			imageUrl: '/img/alt.png',
			thumbnailUrl: '/img/alt-thumb.png',
			width: 300,
			height: 200,
			nsfw: true,
			artistName: 'Kestrel'
		});
		// The card stays the group's: its id (and so its tag) is the parent's.
		expect(card.id).toBe(s.sfwParent.id);
	});

	it("keeps the parent's place under the oldest-first sort too", async () => {
		const s = await seedGroups();
		const data = await loadData(s.platform, '?rating=nsfw&sort=oldest');
		expect(cards(data).map((c) => c.title)).toEqual(['Mature 2', 'NSFW alt', 'Mature']);
	});

	it("leaves SFW only to the parent's own flag", async () => {
		const s = await seedGroups();
		const data = await loadData(s.platform, '?rating=sfw');
		expect(cards(data).map((c) => c.title)).toEqual(['Parent', 'Plain', 'Draft-only']);
		expect(data.total).toBe(3);
		expect(cards(data).every((c) => !c.nsfw)).toBe(true);
	});

	it("leaves All Content unchanged: one card per parent, the parent's own", async () => {
		const s = await seedGroups();
		const data = await loadData(s.platform, '');
		expect(cards(data).map((c) => c.title)).toEqual(['Mature', 'Parent', 'Plain', 'Mature 2', 'Draft-only']);
		expect(data.total).toBe(5);
	});
});

describe('gallery load — artist combobox lists only live artists', () => {
	it('includes an artist with a published, non-variant image', async () => {
		const { db, platform } = makeDb();
		const [{ id }] = await addArtist(db, 'Kestrel');
		await addImage(db, { artistId: id, published: true });

		const data = await loadData(platform);
		expect(data.artists.map((a) => a.name)).toContain('Kestrel');
	});

	it('excludes an artist whose only image is unpublished', async () => {
		const { db, platform } = makeDb();
		const [{ id }] = await addArtist(db, 'Draft');
		await addImage(db, { artistId: id, published: false });

		const data = await loadData(platform);
		expect(data.artists.map((a) => a.name)).not.toContain('Draft');
	});

	it('excludes an artist with zero images (imported-but-unused / sticker-only)', async () => {
		const { db, platform } = makeDb();
		await addArtist(db, 'Ghost');

		const data = await loadData(platform);
		expect(data.artists.map((a) => a.name)).not.toContain('Ghost');
	});

	it("excludes an artist whose only published image is a variant (never a standalone card)", async () => {
		const { db, platform } = makeDb();
		const [{ id }] = await addArtist(db, 'VariantOnly');
		const [{ id: parentId }] = await addImage(db, { artistId: id, published: false }).returning({
			id: images.id
		});
		await addImage(db, { artistId: id, published: true, parentImageId: parentId });

		const data = await loadData(platform);
		expect(data.artists.map((a) => a.name)).not.toContain('VariantOnly');
	});

	it('includes an artist who has both a published standalone AND a published variant', async () => {
		const { db, platform } = makeDb();
		const [{ id }] = await addArtist(db, 'Mixed');
		const [{ id: parentId }] = await addImage(db, { artistId: id, published: true }).returning({
			id: images.id
		});
		await addImage(db, { artistId: id, published: true, parentImageId: parentId });

		const data = await loadData(platform);
		expect(data.artists.map((a) => a.name)).toContain('Mixed');
	});
});

describe('gallery load — former-name (alias) resolution', () => {
	it('resolves an alias of a live artist to their current name', async () => {
		const { db, platform } = makeDb();
		const [{ id }] = await addArtist(
			db,
			'Kestrel',
			JSON.stringify([{ displayName: 'KesForge', socials: {} }])
		);
		await addImage(db, { artistId: id, published: true });

		const data = await loadData(platform, '?artist=KesForge');
		expect(data.formerName).toEqual({ searched: 'KesForge', current: 'Kestrel' });
		expect(data.filters.artist).toBe('Kestrel');
		expect(data.images).toHaveLength(1);
	});

	it('leaves ?artist= for a non-live artist as an empty grid without crashing', async () => {
		const { db, platform } = makeDb();
		const [{ id }] = await addArtist(db, 'Draft');
		await addImage(db, { artistId: id, published: false });

		const data = await loadData(platform, '?artist=Draft');
		expect(data.formerName).toBeNull();
		expect(data.filters.artist).toBe('Draft');
		expect(data.images).toHaveLength(0);
		expect(data.degraded).toBe(false);
	});

	it('never hijacks a real current name with no live work into another artist via an alias', async () => {
		// Repro: current artist "Draft" has no live work (exactly the population the
		// combobox now hides), and a DIFFERENT live artist "Phoenix" lists "Draft" as
		// a former name. ?artist=Draft must NOT resolve to Phoenix (that would show
		// Phoenix's work under a false "formerly Draft" banner) — the name-existence
		// check runs against the unfiltered artist set.
		const { db, platform } = makeDb();
		const [{ id: draftId }] = await addArtist(db, 'Draft');
		await addImage(db, { artistId: draftId, published: false });
		const [{ id: phoenixId }] = await addArtist(
			db,
			'Phoenix',
			JSON.stringify([{ displayName: 'Draft', socials: {} }])
		);
		await addImage(db, { artistId: phoenixId, published: true });

		const data = await loadData(platform, '?artist=Draft');
		expect(data.formerName).toBeNull();
		expect(data.filters.artist).toBe('Draft');
		expect(data.images).toHaveLength(0);
		expect(data.degraded).toBe(false);
	});

	it('treats an artist with only commission entries as a current name when Keep private is unticked', async () => {
		// Keep private is the only rule (SONA-236): "Draft" has only a commission
		// entry and no box, so it's an ordinary current name and no former-name
		// banner points at Phoenix. The ticked case is the next test.
		const { db, platform } = makeDb();
		const [{ id: draftId }] = await addArtist(db, 'Draft');
		await db.run(sqlq`INSERT INTO commissions (artist_id) VALUES (${draftId})`);
		const [{ id: phoenixId }] = await addArtist(
			db,
			'Phoenix',
			JSON.stringify([{ displayName: 'Draft', socials: {} }])
		);
		await addImage(db, { artistId: phoenixId, published: true });

		const data = await loadData(platform, '?artist=Draft');
		expect(data.formerName).toBeNull();
	});

	it('treats a "keep private" artist with no entries like a ledger-only one until a piece by them is published', async () => {
		// Q26: the flag alone makes "Draft" private, so its name doesn't block
		// Phoenix's former name. Once a piece by Draft is published, Draft is a
		// real current name again and is never hijacked into Phoenix.
		const { db, platform } = makeDb();
		const [{ id: draftId }] = await db
			.insert(artists)
			.values({ name: 'Draft', ledgerPrivate: true })
			.returning({ id: artists.id });
		const [{ id: phoenixId }] = await addArtist(
			db,
			'Phoenix',
			JSON.stringify([{ displayName: 'Draft', socials: {} }])
		);
		await addImage(db, { artistId: phoenixId, published: true });

		const before = await loadData(platform, '?artist=Draft');
		expect(before.formerName).toEqual({ searched: 'Draft', current: 'Phoenix' });

		await addImage(db, { artistId: draftId, published: true });
		const after = await loadData(platform, '?artist=Draft');
		expect(after.formerName).toBeNull();
		expect(after.filters.artist).toBe('Draft');
		expect(after.images).toHaveLength(1);
	});

	it('resolves a "keep private" artist\'s own former name only once a piece by them is published', async () => {
		// The flagged artist owns the alias here: with no public work they aren't
		// a candidate, so their old name points nowhere; a published piece makes
		// them one.
		const { db, platform } = makeDb();
		const [{ id }] = await db
			.insert(artists)
			.values({
				name: 'Quiet',
				aliases: JSON.stringify([{ displayName: 'OldQuiet', socials: {} }]),
				ledgerPrivate: true
			})
			.returning({ id: artists.id });

		const before = await loadData(platform, '?artist=OldQuiet');
		expect(before.formerName).toBeNull();
		expect(before.images).toHaveLength(0);

		await addImage(db, { artistId: id, published: true });
		const after = await loadData(platform, '?artist=OldQuiet');
		expect(after.formerName).toEqual({ searched: 'OldQuiet', current: 'Quiet' });
		expect(after.images).toHaveLength(1);
	});

	it('does not resolve a former name claimed only by a non-live artist', async () => {
		// "OldGhost" is an alias of "Ghost", who has no live work — so Ghost is absent
		// from the live-only alias-candidate set and the former name stays unresolved.
		const { db, platform } = makeDb();
		const [{ id }] = await addArtist(
			db,
			'Ghost',
			JSON.stringify([{ displayName: 'OldGhost', socials: {} }])
		);
		await addImage(db, { artistId: id, published: false });

		const data = await loadData(platform, '?artist=OldGhost');
		expect(data.formerName).toBeNull();
		expect(data.filters.artist).toBe('OldGhost');
		expect(data.images).toHaveLength(0);
		expect(data.degraded).toBe(false);
	});
});

describe('gallery load — VR Avatars tab visibility', () => {
	it('hides the tab with zero published avatars', async () => {
		const { platform } = makeDb();
		const data = await loadData(platform);
		expect(data.vrEnabled).toBe(false);
	});

	it('shows the tab once a published avatar exists, but not for drafts', async () => {
		const { db, platform } = makeDb();
		// draft only -> still hidden
		await db.run(sqlq`INSERT INTO vr_avatars (published) VALUES (0)`);
		expect((await loadData(platform)).vrEnabled).toBe(false);
		// published -> shown
		await db.run(sqlq`INSERT INTO vr_avatars (published) VALUES (1)`);
		expect((await loadData(platform)).vrEnabled).toBe(true);
	});
});

describe('gallery load — degraded fallback', () => {
	it('keeps the REAL vr/stickers flags on a healthy-content fork', async () => {
		const { db, platform } = makeDb();
		// The tab probes run OUTSIDE the gallery cap, so a degraded build on a
		// fork with published content keeps its tab bar. (No FURTRACK_MODE here,
		// so fursuitEnabled stays false via its env half, not the probe.)
		await db.run(sqlq`INSERT INTO vr_avatars (published) VALUES (1)`);
		await db.run(sqlq`INSERT INTO sticker_packs (published) VALUES (1)`);
		// Force build() to reject (withTimeout falls back on rejection as well as
		// timeout): its first query reads artists, so dropping that table degrades
		// the load without waiting out the 9s cap.
		await db.run(sqlq`DROP TABLE artists`);

		const data = await loadData(platform);
		expect(data.degraded).toBe(true);
		expect(data.fursuitEnabled).toBe(false);
		expect(data.stickersEnabled).toBe(true);
		expect(data.vrEnabled).toBe(true);
	});

	it('keeps the Fursuit tab on a degraded fursuit-only fork (bounded probe, not build())', async () => {
		const { db, platform } = makeDb({ FURTRACK_MODE: 'mock' });
		await db.run(sqlq`INSERT INTO fursuit_photos (id) VALUES (1)`);
		await db.run(sqlq`DROP TABLE artists`);

		const data = await loadData(platform);
		expect(data.degraded).toBe(true);
		expect(data.fursuitEnabled).toBe(true);
	});

	it('derives view like build() — a degraded ?view=fursuit keeps the Fursuit tab active', async () => {
		// With fursuitEnabled true, hardcoding view:'artwork' would render the
		// Artwork grid under a highlighted Fursuit pill. Same derivation as the
		// healthy path; without the enabled half, the view falls back to artwork.
		const { db, platform } = makeDb({ FURTRACK_MODE: 'mock' });
		await db.run(sqlq`INSERT INTO fursuit_photos (id) VALUES (1)`);
		await db.run(sqlq`DROP TABLE artists`);

		const data = await loadData(platform, '?view=fursuit');
		expect(data.degraded).toBe(true);
		expect(data.view).toBe('fursuit');

		// Feature off: same query string must NOT select a tab that isn't shown.
		const off = makeDb();
		await off.db.run(sqlq`INSERT INTO fursuit_photos (id) VALUES (1)`);
		await off.db.run(sqlq`DROP TABLE artists`);
		const offData = await loadData(off.platform, '?view=fursuit');
		expect(offData.degraded).toBe(true);
		expect(offData.view).toBe('artwork');
	});

	it('fails CLOSED when the fursuit probe itself errors (a dead Fursuit tab has no page behind it)', async () => {
		const { db, platform } = makeDb({ FURTRACK_MODE: 'mock' });
		await db.run(sqlq`DROP TABLE fursuit_photos`); // the probe's read now rejects
		await db.run(sqlq`DROP TABLE artists`);

		const data = await loadData(platform);
		expect(data.degraded).toBe(true);
		expect(data.fursuitEnabled).toBe(false);
	});

	it('still suppresses every pill on a genuine zero-content fork', async () => {
		const { db, platform } = makeDb();
		await db.run(sqlq`DROP TABLE artists`);

		const data = await loadData(platform);
		expect(data.degraded).toBe(true);
		expect(data.fursuitEnabled).toBe(false);
		expect(data.stickersEnabled).toBe(false);
		expect(data.vrEnabled).toBe(false);
	});
});

describe('gallery load — Fursuit tab visibility (healthy path reuses the bounded probe)', () => {
	it('shows the tab only when the feature is on AND photos exist', async () => {
		// Feature off (no FURTRACK_MODE) hides the tab even with photos stored.
		const off = makeDb();
		await off.db.run(sqlq`INSERT INTO fursuit_photos (id) VALUES (1)`);
		expect((await loadData(off.platform)).fursuitEnabled).toBe(false);

		// Feature on but no photos: still hidden.
		const empty = makeDb({ FURTRACK_MODE: 'mock' });
		expect((await loadData(empty.platform)).fursuitEnabled).toBe(false);

		// Feature on and a photo exists: shown (and the load stays healthy).
		const on = makeDb({ FURTRACK_MODE: 'mock' });
		await on.db.run(sqlq`INSERT INTO fursuit_photos (id) VALUES (1)`);
		const data = await loadData(on.platform);
		expect(data.degraded).toBe(false);
		expect(data.fursuitEnabled).toBe(true);
	});
});

describe('gallery load — Stickers tab visibility', () => {
	it('hides the tab with zero published packs', async () => {
		const { platform } = makeDb();
		const data = await loadData(platform);
		expect(data.stickersEnabled).toBe(false);
	});

	it('shows the tab once a published pack exists, but not for drafts', async () => {
		const { db, platform } = makeDb();
		// draft only -> still hidden
		await db.run(sqlq`INSERT INTO sticker_packs (published) VALUES (0)`);
		expect((await loadData(platform)).stickersEnabled).toBe(false);
		// published -> shown
		await db.run(sqlq`INSERT INTO sticker_packs (published) VALUES (1)`);
		expect((await loadData(platform)).stickersEnabled).toBe(true);
	});
});
