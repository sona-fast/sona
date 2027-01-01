import { describe, it, expect } from 'vitest';
// better-sqlite3 ships no bundled types and is a dev-only test dependency here.
// @ts-expect-error - no declaration file for 'better-sqlite3'
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { eq, sql } from 'drizzle-orm';
import * as schema from '$lib/server/db/schema';
import { artists, characters, imageTags, images, siteSettings, tags, commissions } from '$lib/server/db/schema';
import { REFERENCE_BECOMES_VARIANT_ERROR, VARIANT_BECOMES_REFERENCE_ERROR } from '$lib/server/variants';
import { MAX_IMAGE_TAGS, MAX_TAGS_INPUT_LENGTH } from '$lib/server/image-tags';
import { load, actions } from './+page.server';

import { makeD1, withFailingSettingsRead } from '$lib/server/test/d1';
import { PUBLIC_WORK_TABLES } from '$lib/server/test/public-work-tables';

function makeDb() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		-- The load resolves the FuzzySearch key from here (SONA-156).
		CREATE TABLE site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE artists (
			id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, avatar_url TEXT, twitter_url TEXT,
			bluesky_url TEXT, telegram_url TEXT, furaffinity_url TEXT, deviantart_url TEXT, patreon_url TEXT,
			instagram_url TEXT, global_id TEXT, registry_version INTEGER, registry_synced_at TEXT, aliases TEXT, avatar_resolved_at TEXT, ledger_private INTEGER NOT NULL DEFAULT 0, refurrer_person_id TEXT,
			created_at TEXT NOT NULL DEFAULT ''
		);
		CREATE TABLE collections (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, slug TEXT NOT NULL, cover_image_url TEXT, created_at TEXT NOT NULL DEFAULT '');
		CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '');
		CREATE TABLE image_tags (image_id INTEGER NOT NULL, tag_id INTEGER NOT NULL);
		CREATE TABLE image_characters (image_id INTEGER NOT NULL, character_id INTEGER NOT NULL);
		CREATE TABLE characters (
			id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, owner_name TEXT, url TEXT,
			twitter_url TEXT, bluesky_url TEXT, telegram_url TEXT, furaffinity_url TEXT,
			deviantart_url TEXT, patreon_url TEXT, instagram_url TEXT, avatar_url TEXT,
			is_owner INTEGER NOT NULL DEFAULT 0, reference_image_id INTEGER, created_at TEXT NOT NULL DEFAULT ''
		);
		-- The variant actions refuse a piece linked to a commission entry (SONA-236).
		CREATE TABLE commissions (id INTEGER PRIMARY KEY AUTOINCREMENT, image_id INTEGER);
		CREATE TABLE images (
			id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, slug TEXT, image_url TEXT NOT NULL,
			thumbnail_url TEXT, width INTEGER, height INTEGER, file_size INTEGER, md5hash TEXT,
			nsfw INTEGER NOT NULL DEFAULT 0, published INTEGER NOT NULL DEFAULT 1, source_post_url TEXT,
			artist_id INTEGER, collection_id INTEGER, commissioned_at TEXT, parent_image_id INTEGER,
			variant_label TEXT, featured INTEGER NOT NULL DEFAULT 0, featured_order INTEGER,
			created_at TEXT NOT NULL DEFAULT ''
		);
	`);
	sqlite.exec(PUBLIC_WORK_TABLES);
	const d1 = makeD1(sqlite);
	return { db: drizzle(d1, { schema }), platform: { env: { DB: d1 } } as unknown as App.Platform };
}

// Both the reference and save actions end in a return value or a redirect(302)
// (which throws); swallow the redirect so the test can assert the DB state.
async function callAction(fn: () => Promise<unknown>) {
	try {
		return await fn();
	} catch (e) {
		if (e && typeof e === 'object' && 'status' in e && 'location' in e) return e;
		throw e;
	}
}

function form(fields: Record<string, string>): Request {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.set(k, v);
	return new Request('http://localhost/admin/images/5/edit', { method: 'POST', body: fd });
}

async function refOf(db: ReturnType<typeof makeDb>['db'], id: number) {
	const row = await db.select({ ref: characters.referenceImageId }).from(characters).where(eq(characters.id, id)).get();
	return row?.ref ?? null;
}

async function tagNamesOf(db: ReturnType<typeof makeDb>['db'], imageId: number) {
	const rows = await db
		.select({ name: tags.name })
		.from(imageTags)
		.innerJoin(tags, eq(imageTags.tagId, tags.id))
		.where(eq(imageTags.imageId, imageId));
	return rows.map((r) => r.name).sort();
}

async function seedImage(db: ReturnType<typeof makeDb>['db'], id: number, published = true) {
	await db.insert(images).values({ id, title: 'Art', slug: `art-${id}`, imageUrl: `https://cdn.example.com/${id}.png`, artistId: 1, published });
}

function shortTags(n: number): string[] {
	const letters = 'abcdefghijklmnopqrstuvwxyz';
	const names: string[] = [];
	for (const a of letters) {
		names.push(a);
		if (names.length === n) return names;
	}
	for (const a of letters) {
		for (const b of letters) {
			names.push(a + b);
			if (names.length === n) return names;
		}
	}
	return names;
}

describe('admin image edit — reference action', () => {
	it('sets the owner character reference image to this image', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		const [c] = await db.insert(characters).values({ name: 'Owner', isOwner: true }).returning({ id: characters.id });

		const result = await actions.reference({ params: { id: '5' }, request: form({}), platform } as never);
		expect(await refOf(db, c.id)).toBe(5);
		// The page derives its announcement from this flag rather than from the
		// submit, so a set must report false as explicitly as a clear reports true.
		expect(result).toEqual({ referenceCleared: false });
	});

	it('clears the reference image when clear is set', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		const [c] = await db
			.insert(characters)
			.values({ name: 'Owner', isOwner: true, referenceImageId: 5 })
			.returning({ id: characters.id });

		const result = await actions.reference({ params: { id: '5' }, request: form({ clear: 'on' }), platform } as never);
		expect(await refOf(db, c.id)).toBe(null);
		expect(result).toEqual({ referenceCleared: true });
	});

	it('fails 404 and writes nothing when the image does not exist', async () => {
		const { db, platform } = makeDb();
		const [c] = await db.insert(characters).values({ name: 'Owner', isOwner: true }).returning({ id: characters.id });

		const result = await actions.reference({ params: { id: '999' }, request: form({}), platform } as never);
		expect((result as { status: number }).status).toBe(404);
		expect(await refOf(db, c.id)).toBe(null);
	});

	// SONA-18: /art ignores variants in both ref-sheet paths, so storing one here
	// would leave the admin claiming a reference sheet the public page discards.
	it('fails 400 and writes nothing when the image is a variant', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await db.insert(images).values({ id: 7, title: 'Variant', slug: 'art-7', imageUrl: 'https://cdn.example.com/7.png', artistId: 1, published: true, parentImageId: 5 });
		const [c] = await db.insert(characters).values({ name: 'Owner', isOwner: true }).returning({ id: characters.id });

		const result = await actions.reference({ params: { id: '7' }, request: form({}), platform } as never);
		expect((result as { status: number }).status).toBe(400);
		expect((result as { data: { error: string } }).data.error).toBe(VARIANT_BECOMES_REFERENCE_ERROR);
		expect(await refOf(db, c.id)).toBe(null);
	});

	// Clearing must stay reachable for a variant designated before that rule.
	it('still clears when the current reference is a variant', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await db.insert(images).values({ id: 7, title: 'Variant', slug: 'art-7', imageUrl: 'https://cdn.example.com/7.png', artistId: 1, published: true, parentImageId: 5 });
		const [c] = await db
			.insert(characters)
			.values({ name: 'Owner', isOwner: true, referenceImageId: 7 })
			.returning({ id: characters.id });

		await actions.reference({ params: { id: '7' }, request: form({ clear: 'on' }), platform } as never);
		expect(await refOf(db, c.id)).toBe(null);
	});

	it('fails and writes nothing when there is no owner character', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		const [c] = await db.insert(characters).values({ name: 'Featured', isOwner: false }).returning({ id: characters.id });

		const result = await actions.reference({ params: { id: '5' }, request: form({}), platform } as never);
		expect((result as { status: number }).status).toBe(400);
		expect(await refOf(db, c.id)).toBe(null);
	});
});

describe('admin image edit — save action', () => {
	it('updates the image and redirects', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);

		const result = await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Renamed', artistId: '1' }), platform } as never)
		);
		expect((result as { status: number }).status).toBe(302);
		const row = await db.select({ title: images.title }).from(images).where(eq(images.id, 5)).get();
		expect(row?.title).toBe('Renamed');
	});

	// SONA-244: set by the form when a ReFurrer suggestion filled the new artist.
	it.each([
		['p1abc', 'p1abc'],
		['<script>', null]
	])('saves ReFurrer id %j with a new artist as %j', async (sent, stored) => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		const fields = { title: 'Art', artistId: 'new', artistName: 'Inkfox', refurrerPersonId: sent };
		const result = await callAction(() =>
			actions.save({
				params: { id: '5' },
				request: form(fields),
				platform,
				url: new URL('http://localhost/admin/images/5/edit')
			} as never)
		);
		expect((result as { status: number }).status).toBe(302);
		const row = await db.select().from(artists).where(eq(artists.name, 'Inkfox')).get();
		expect(row?.refurrerPersonId).toBe(stored);
	});

	// The cap in replaceImageTags is a net, not the answer: a save that quietly
	// kept the first hundred would report success and drop the rest silently.
	it('refuses a tag list past the cap and writes nothing', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		const tooMany = shortTags(MAX_IMAGE_TAGS + 1).join(', ');

		const result = await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Renamed', artistId: '1', tags: tooMany }), platform } as never)
		);
		expect((result as { status: number }).status).toBe(400);
		expect((result as { data: { error: string } }).data.error).toBe('Use up to 100 tags.');
		// Neither the tags nor the rest of the form landed.
		expect(await tagNamesOf(db, 5)).toEqual([]);
		expect((await db.select({ title: images.title }).from(images).where(eq(images.id, 5)).get())?.title).toBe('Art');
	});

	// The field used to be cut to 500 characters BEFORE the count guard ran, so a
	// hundred and one ordinary names arrived as sixty-odd with the last one
	// truncated mid-word, and saved as a success.
	it('refuses ordinary-length names past the cap instead of truncating them', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		const tooMany = Array.from({ length: MAX_IMAGE_TAGS + 1 }, (_, i) => `cap-test-tag-${i}`).join(', ');
		expect(tooMany.length).toBeGreaterThan(500);

		const result = await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Renamed', artistId: '1', tags: tooMany }), platform } as never)
		);
		expect((result as { status: number }).status).toBe(400);
		expect((result as { data: { error: string } }).data.error).toBe('Use up to 100 tags.');
		// Nothing was written, and no fragment of a cut-off name was minted.
		expect(await tagNamesOf(db, 5)).toEqual([]);
		expect(await db.select({ id: tags.id }).from(tags).get()).toBeUndefined();
		expect((await db.select({ title: images.title }).from(images).where(eq(images.id, 5)).get())?.title).toBe('Art');
	});

	it('refuses a tags field longer than the input ceiling', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		const huge = 'a'.repeat(MAX_TAGS_INPUT_LENGTH + 1);

		const result = await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Renamed', artistId: '1', tags: huge }), platform } as never)
		);
		expect((result as { status: number }).status).toBe(400);
		expect((result as { data: { error: string } }).data.error).toBe(
			`Tags are too long. Use up to ${MAX_TAGS_INPUT_LENGTH} characters.`
		);
		expect(await tagNamesOf(db, 5)).toEqual([]);
	});

	it('saves a list exactly at the cap', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		// Repeats and blanks do not count against it: the guard counts what would
		// land, the same way the write does.
		const atCap = ['a', 'A', '', ...shortTags(MAX_IMAGE_TAGS)].join(', ');

		const result = await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Art', artistId: '1', tags: atCap }), platform } as never)
		);
		expect((result as { status: number }).status).toBe(302);
		expect(await tagNamesOf(db, 5)).toHaveLength(MAX_IMAGE_TAGS);
	});

	// SONA-220 moved this write into replaceImageTags, the path the Suggest tags
	// page also uses. It deletes before it inserts, so a save that dropped the
	// delete would leave the old rows behind and the field would stop matching
	// what the page shows.
	it('replaces the image tags with the ones the form posted', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);

		await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Art', artistId: '1', tags: 'fox, Digital Media' }), platform } as never)
		);
		expect(await tagNamesOf(db, 5)).toEqual(['digital-media', 'fox']);

		await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Art', artistId: '1', tags: 'beach' }), platform } as never)
		);
		expect(await tagNamesOf(db, 5)).toEqual(['beach']);
	});

	// Clearing the box is the only way to take every tag off an image, so an
	// empty Tags field has to reach the write path rather than be read as
	// "nothing to do". The upload action skips the write for a fresh image on
	// exactly that reading, which is safe only while this stays true here.
	it('clears the image tags when the Tags field is posted empty', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);

		await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Art', artistId: '1', tags: 'fox, beach' }), platform } as never)
		);
		expect(await tagNamesOf(db, 5)).toEqual(['beach', 'fox']);

		await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Art', artistId: '1', tags: '' }), platform } as never)
		);
		expect(await tagNamesOf(db, 5)).toEqual([]);
	});

	// SONA-236: a piece linked to a commission entry stays a parent, so Add to
	// gallery never gets a variant as the piece to add variants to.
	it('refuses to make a piece linked to a commission entry a variant', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await seedImage(db, 9);
		await db.run(sql`INSERT INTO commissions (image_id) VALUES (5)`);

		const result = await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Art', artistId: '1', parentImageId: '9' }), platform } as never)
		);
		expect((result as { status: number }).status).toBe(400);
		expect((result as { data: { error: string } }).data.error).toBe(
			"This piece is linked to a commission entry, so it can't become a variant."
		);
		expect((await db.select({ p: images.parentImageId }).from(images).where(eq(images.id, 5)).get())?.p).toBe(null);
		// The link stays.
		expect(await db.select({ imageId: commissions.imageId }).from(commissions)).toEqual([{ imageId: 5 }]);
	});

	// SONA-18: the other ordering of the same conflict — the guard in the
	// reference action stops a variant becoming the sheet, this stops the sheet
	// becoming a variant. Without it /art loses its ref sheet with nothing said.
	it('refuses to make the designated reference sheet a variant', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await seedImage(db, 9);
		const [c] = await db
			.insert(characters)
			.values({ name: 'Owner', isOwner: true, referenceImageId: 5 })
			.returning({ id: characters.id });

		const result = await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Art', artistId: '1', parentImageId: '9' }), platform } as never)
		);
		expect((result as { status: number }).status).toBe(400);
		// The message names the unblocking step, so pin it — a neighbouring
		// variant error would keep the status assertion green and strand the user.
		expect((result as { data: { error: string } }).data.error).toBe(REFERENCE_BECOMES_VARIANT_ERROR);
		expect((await db.select({ p: images.parentImageId }).from(images).where(eq(images.id, 5)).get())?.p).toBe(null);
		expect(await refOf(db, c.id)).toBe(5);
	});

	// A row designated before the variant rule can be both at once. Refusing its
	// unchanged parent on every save would make the row uneditable — title,
	// artist, published and all — until the operator cleared the designation.
	it('still saves a row that is already both a variant and the reference sheet', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 9);
		await db.insert(images).values({ id: 5, title: 'Art', slug: 'art-5', imageUrl: 'https://cdn.example.com/5.png', artistId: 1, published: true, parentImageId: 9 });
		await db.insert(characters).values({ name: 'Owner', isOwner: true, referenceImageId: 5 });

		const result = await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Renamed', artistId: '1', parentImageId: '9' }), platform } as never)
		);
		expect((result as { status: number }).status).toBe(302);
		expect((await db.select({ title: images.title }).from(images).where(eq(images.id, 5)).get())?.title).toBe('Renamed');
	});

	it('still allows a non-designated image to become a variant', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await seedImage(db, 9);
		await db.insert(characters).values({ name: 'Owner', isOwner: true, referenceImageId: 9 });

		await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Art', artistId: '1', parentImageId: '9' }), platform } as never)
		);
		expect((await db.select({ p: images.parentImageId }).from(images).where(eq(images.id, 5)).get())?.p).toBe(9);
	});

	it('persists featured and featuredOrder (#58)', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);

		await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Art', artistId: '1', featured: 'on', featuredOrder: '2' }), platform } as never)
		);
		const row = await db.select({ featured: images.featured, featuredOrder: images.featuredOrder }).from(images).where(eq(images.id, 5)).get();
		expect(row?.featured).toBe(true);
		expect(row?.featuredOrder).toBe(2);
	});

	it('clears featured and nulls featuredOrder when unchecked / blank', async () => {
		const { db, platform } = makeDb();
		await db.insert(images).values({ id: 5, title: 'Art', slug: 'art-5', imageUrl: 'https://cdn.example.com/5.png', artistId: 1, published: true, featured: true, featuredOrder: 3 });

		await callAction(() =>
			actions.save({ params: { id: '5' }, request: form({ title: 'Art', artistId: '1', featuredOrder: '' }), platform } as never)
		);
		const row = await db.select({ featured: images.featured, featuredOrder: images.featuredOrder }).from(images).where(eq(images.id, 5)).get();
		expect(row?.featured).toBe(false);
		expect(row?.featuredOrder).toBe(null);
	});
});

// SONA-236: saving a published piece by a Keep private artist asks first.
describe('admin image edit — save with a Keep private artist', () => {
	const isPrivate = async (db: ReturnType<typeof makeDb>['db']) =>
		(await db.select({ p: artists.ledgerPrivate }).from(artists).where(eq(artists.id, 1)).get())?.p;
	const imageRow = async (db: ReturnType<typeof makeDb>['db']) =>
		db.select({ title: images.title, published: images.published }).from(images).where(eq(images.id, 5)).get();
	const save = (platform: App.Platform, fields: Record<string, string>) =>
		callAction(() => actions.save({ params: { id: '5' }, request: form({ title: 'Renamed', artistId: '1', ...fields }), platform } as never));

	it('refuses publishing without confirmUnhide and writes nothing', async () => {
		const { db, platform } = makeDb();
		await db.insert(artists).values({ id: 1, name: 'Quill', ledgerPrivate: true });
		await seedImage(db, 5, false);

		const result = await save(platform, {});
		expect(result).toMatchObject({ status: 409, data: { confirmUnhide: ['Quill'] } });
		expect(await imageRow(db)).toEqual({ title: 'Art', published: false });
		expect(await isPrivate(db)).toBe(true);
	});

	it('publishes with confirmUnhide=1 and clears Keep private', async () => {
		const { db, platform } = makeDb();
		await db.insert(artists).values({ id: 1, name: 'Quill', ledgerPrivate: true });
		await seedImage(db, 5, false);

		const result = await save(platform, { confirmUnhide: '1' });
		expect((result as { status: number }).status).toBe(302);
		expect(await imageRow(db)).toEqual({ title: 'Renamed', published: true });
		expect(await isPrivate(db)).toBe(false);
	});

	it('saves a private (unpublished) piece without asking', async () => {
		const { db, platform } = makeDb();
		await db.insert(artists).values({ id: 1, name: 'Quill', ledgerPrivate: true });
		await seedImage(db, 5, false);

		// The form's "published" box is the Private checkbox.
		const result = await save(platform, { published: 'on' });
		expect((result as { status: number }).status).toBe(302);
		expect(await imageRow(db)).toEqual({ title: 'Renamed', published: false });
		expect(await isPrivate(db)).toBe(true);
	});

	it('asks before publishing a variant too, since its page is served', async () => {
		const { db, platform } = makeDb();
		await db.insert(artists).values({ id: 1, name: 'Quill', ledgerPrivate: true });
		await seedImage(db, 9, false);
		await seedImage(db, 5, false);

		const refused = await save(platform, { parentImageId: '9' });
		expect(refused).toMatchObject({ status: 409, data: { confirmUnhide: ['Quill'] } });
		expect(await imageRow(db)).toEqual({ title: 'Art', published: false });
		expect(await isPrivate(db)).toBe(true);

		const result = await save(platform, { parentImageId: '9', confirmUnhide: '1' });
		expect((result as { status: number }).status).toBe(302);
		expect(await imageRow(db)).toEqual({ title: 'Renamed', published: true });
		expect(await isPrivate(db)).toBe(false);
	});
});

describe('admin image edit — load ownerCharacter', () => {
	it('marks isReference true and replacesOther false when the owner reference points at this image', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await db.insert(characters).values({ name: 'Owner', isOwner: true, referenceImageId: 5 });

		const data = (await load({ params: { id: '5' }, platform } as never)) as {
			ownerCharacter: { name: string; isReference: boolean; replacesOther: boolean } | null;
		};
		expect(data.ownerCharacter).toEqual({ name: 'Owner', isReference: true, replacesOther: false });
	});

	it('marks isReference false and replacesOther true when the owner reference points elsewhere', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await seedImage(db, 6);
		await db.insert(characters).values({ name: 'Owner', isOwner: true, referenceImageId: 6 });

		const data = (await load({ params: { id: '5' }, platform } as never)) as {
			ownerCharacter: { name: string; isReference: boolean; replacesOther: boolean } | null;
		};
		expect(data.ownerCharacter).toEqual({ name: 'Owner', isReference: false, replacesOther: true });
	});

	it('marks isReference false and replacesOther false when no designation is set', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await db.insert(characters).values({ name: 'Owner', isOwner: true, referenceImageId: null });

		const data = (await load({ params: { id: '5' }, platform } as never)) as {
			ownerCharacter: { name: string; isReference: boolean; replacesOther: boolean } | null;
		};
		expect(data.ownerCharacter).toEqual({ name: 'Owner', isReference: false, replacesOther: false });
	});

	it('returns null ownerCharacter when no owner character exists', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await db.insert(characters).values({ name: 'Featured', isOwner: false });

		const data = (await load({ params: { id: '5' }, platform } as never)) as {
			ownerCharacter: unknown;
		};
		expect(data.ownerCharacter).toBe(null);
	});
});

describe('admin image edit — load lookupEnabled (SONA-156)', () => {
	const lookupEnabled = async (platform: App.Platform) =>
		((await load({ params: { id: '5' }, platform } as never)) as { lookupEnabled: boolean })
			.lookupEnabled;

	it('is false with no key anywhere', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		expect(await lookupEnabled(platform)).toBe(false);
	});

	it('is true for a key saved in settings', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await db.insert(siteSettings).values({ key: 'fuzzysearchApiKey', value: 'a-saved-key' });
		expect(await lookupEnabled(platform)).toBe(true);
	});

	it('is true for the deploy secret alone', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		const withEnv = { env: { ...platform.env, FUZZYSEARCH_API_KEY: 'from-deploy' } };
		expect(await lookupEnabled(withEnv as unknown as App.Platform)).toBe(true);
	});

	// The key read moved into the load's Promise.all, so a D1 failure on it now
	// rejects alongside the image read instead of after it. It still rejects:
	// there is no page without the image either, and a lookupEnabled quietly
	// forced to false would hide a broken database behind a missing button.
	it('lets a failed key read reject the load rather than reporting no key', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		const broken = { env: { ...platform.env, DB: withFailingSettingsRead(platform.env.DB) } };
		// Named on the helper's own error, which drizzle keeps as the cause: the
		// message drizzle prints only names the table, and the key read wins the
		// rejection race, so /site_settings/ alone passed just as happily against
		// a helper that failed every query.
		const err = await Promise.resolve(
			load({ params: { id: '5' }, platform: broken } as never)
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(String((err as { cause?: unknown }).cause)).toContain('settings read failed');
		// And the image read beside it still answers, so what rejected was the key
		// read and not a database the helper had taken away wholesale.
		const brokenDb = drizzle(broken.env.DB, { schema });
		await expect(brokenDb.select().from(images).where(eq(images.id, 5))).resolves.toHaveLength(1);
	});
});

// Art that came from a commission entry never goes to FuzzySearch (SONA-236):
// the entry already names the artist, so the edit page doesn't offer the lookup
// and says why instead.
describe('admin image edit — load keeps entry art out of the lookup (SONA-236)', () => {
	const lookupView = async (platform: App.Platform) => {
		const data = (await load({ params: { id: '5' }, platform } as never)) as {
			lookupEnabled: boolean;
			fromCommission: boolean;
		};
		return { lookupEnabled: data.lookupEnabled, fromCommission: data.fromCommission };
	};

	it('is off for a piece linked to an entry, even with a key', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await db.insert(siteSettings).values({ key: 'fuzzysearchApiKey', value: 'a-saved-key' });
		await db.run(sql`INSERT INTO commissions (image_id) VALUES (5)`);
		expect(await lookupView(platform)).toEqual({ lookupEnabled: false, fromCommission: true });
	});

	it('stays on for a piece no entry links to', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await seedImage(db, 6);
		await db.insert(siteSettings).values({ key: 'fuzzysearchApiKey', value: 'a-saved-key' });
		// Another piece's entry says nothing about this one, and neither does an
		// entry with no piece yet: a null parent must not match its null image_id.
		await db.run(sql`INSERT INTO commissions (image_id) VALUES (6), (NULL)`);
		expect(await lookupView(platform)).toEqual({ lookupEnabled: true, fromCommission: false });
	});

	// A variant of entry art is entry art too: it's another version of the same
	// commissioned piece, and its entry names the same artist.
	it('is off for a variant whose parent an entry links to', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 4);
		await db.insert(images).values({ id: 5, title: 'Alt', slug: 'alt', imageUrl: 'https://cdn.example.com/5.png', artistId: 1, parentImageId: 4 });
		await db.insert(siteSettings).values({ key: 'fuzzysearchApiKey', value: 'a-saved-key' });
		await db.run(sql`INSERT INTO commissions (image_id) VALUES (4)`);
		expect(await lookupView(platform)).toEqual({ lookupEnabled: false, fromCommission: true });
	});

	it('stays on for a variant whose parent no entry links to', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 4);
		await seedImage(db, 6);
		await db.insert(images).values({ id: 5, title: 'Alt', slug: 'alt', imageUrl: 'https://cdn.example.com/5.png', artistId: 1, parentImageId: 4 });
		await db.insert(siteSettings).values({ key: 'fuzzysearchApiKey', value: 'a-saved-key' });
		await db.run(sql`INSERT INTO commissions (image_id) VALUES (6)`);
		expect(await lookupView(platform)).toEqual({ lookupEnabled: true, fromCommission: false });
	});

	it('is off with no key, and still names the entry as the reason', async () => {
		const { db, platform } = makeDb();
		await seedImage(db, 5);
		await db.run(sql`INSERT INTO commissions (image_id) VALUES (5)`);
		expect(await lookupView(platform)).toEqual({ lookupEnabled: false, fromCommission: true });
	});
});

// SONA-245: every save asks first when another piece already uses the source
// link, whether or not this save changed it.
describe('admin image edit — duplicate source link', () => {
	const LINK = 'https://www.furaffinity.net/view/48211937/';
	const save = (platform: App.Platform, fields: Record<string, string>) =>
		callAction(() =>
			actions.save({
				params: { id: '5' },
				request: form({ title: 'Renamed', artistId: '1', sourcePostUrl: LINK, ...fields }),
				platform,
				url: new URL('http://localhost/admin/images/5/edit')
			} as never)
		);
	const seed = async (db: ReturnType<typeof makeDb>['db']) => {
		await db.insert(artists).values({ id: 1, name: 'Tavi' });
		await db.insert(images).values([
			{ id: 3, title: 'Night market (wip)', slug: 'nm', imageUrl: 'https://cdn.example.com/3.png', artistId: 1, sourcePostUrl: 'http://furaffinity.net/view/48211937' },
			{ id: 5, title: 'Art', slug: 'art-5', imageUrl: 'https://cdn.example.com/5.png', artistId: 1, sourcePostUrl: LINK }
		]);
	};
	const title = async (db: ReturnType<typeof makeDb>['db']) =>
		(await db.select({ title: images.title }).from(images).where(eq(images.id, 5)).get())?.title;

	it('refuses an unchanged link that another piece shares, and writes nothing', async () => {
		const { db, platform } = makeDb();
		await seed(db);
		const result = await save(platform, {});
		expect(result).toMatchObject({ status: 409, data: { sourceClash: { url: LINK, pieces: [{ imageId: 3, title: 'Night market (wip)' }] } } });
		expect(await title(db)).toBe('Art');
	});

	it('saves with confirmSourceClash=1', async () => {
		const { db, platform } = makeDb();
		await seed(db);
		const result = await save(platform, { confirmSourceClash: '1' });
		expect((result as { status: number }).status).toBe(302);
		expect(await title(db)).toBe('Renamed');
	});

	it("doesn't ask once the piece is made a variant of the other one", async () => {
		const { db, platform } = makeDb();
		await seed(db);
		const result = await save(platform, { parentImageId: '3' });
		expect((result as { status: number }).status).toBe(302);
		expect((await db.select({ p: images.parentImageId }).from(images).where(eq(images.id, 5)).get())?.p).toBe(3);
	});

	it("doesn't count the piece's own variants, or its siblings when it is one", async () => {
		const { db, platform } = makeDb();
		await db.insert(artists).values({ id: 1, name: 'Tavi' });
		await db.insert(images).values([
			{ id: 5, title: 'Art', slug: 'art-5', imageUrl: 'https://cdn.example.com/5.png', artistId: 1, sourcePostUrl: LINK },
			{ id: 6, title: 'Art (alt)', slug: 'art-6', imageUrl: 'https://cdn.example.com/6.png', artistId: 1, parentImageId: 5, sourcePostUrl: LINK },
			{ id: 7, title: 'Art (alt 2)', slug: 'art-7', imageUrl: 'https://cdn.example.com/7.png', artistId: 1, parentImageId: 5, sourcePostUrl: LINK }
		]);
		expect(((await save(platform, {})) as { status: number }).status).toBe(302);
		const asVariant = await callAction(() =>
			actions.save({ params: { id: '6' }, request: form({ title: 'Art (alt)', artistId: '1', sourcePostUrl: LINK, parentImageId: '5' }), platform } as never)
		);
		expect((asVariant as { status: number }).status).toBe(302);
	});

	it('refuses before creating a new artist, so the resubmit makes only one', async () => {
		const { db, platform } = makeDb();
		await seed(db);
		const artistCount = async () => (await db.select({ id: artists.id }).from(artists).all()).length;
		const refused = await save(platform, { artistId: 'new', artistName: 'Brand New Artist' });
		expect(refused).toMatchObject({ status: 409, data: { sourceClash: {} } });
		expect(await artistCount()).toBe(1);
		const result = await save(platform, { artistId: 'new', artistName: 'Brand New Artist', confirmSourceClash: '1' });
		expect((result as { status: number }).status).toBe(302);
		expect(await artistCount()).toBe(2);
	});

	it('keeps asking until both a duplicate link and a Keep private artist are confirmed', async () => {
		const { db, platform } = makeDb();
		await seed(db);
		await db.update(artists).set({ ledgerPrivate: true }).where(eq(artists.id, 1));
		await db.update(images).set({ published: false });

		expect(await save(platform, {})).toMatchObject({ status: 409, data: { sourceClash: {} } });
		expect(await save(platform, { confirmSourceClash: '1' })).toMatchObject({ status: 409, data: { confirmUnhide: ['Tavi'] } });
		expect(await save(platform, { confirmUnhide: '1' })).toMatchObject({ status: 409, data: { sourceClash: {} } });
		expect(await title(db)).toBe('Art');
		const result = await save(platform, { confirmSourceClash: '1', confirmUnhide: '1' });
		expect((result as { status: number }).status).toBe(302);
		expect(await title(db)).toBe('Renamed');
	});
});
