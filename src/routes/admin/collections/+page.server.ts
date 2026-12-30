import { fail } from '@sveltejs/kit';
import { getDb } from '$lib/server/db';
import { collections, images } from '$lib/server/db/schema';
import { eq, sql } from 'drizzle-orm';
import { sanitizeText, sanitizeUrl } from '$lib/server/validate';
import { clearCollectionsNavCache } from '$lib/server/collections';
import type { Actions, PageServerLoad } from './$types';

function slugify(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

type Db = ReturnType<typeof getDb>;

/**
 * A free slug for a collection whose name has no ASCII letters or digits, such
 * as one written only in Japanese: "collection-" plus four hex characters. It
 * matches COLLECTION_SLUG in $lib/gallery.
 */
async function fallbackSlug(db: Db): Promise<string> {
	for (;;) {
		const slug = `collection-${crypto.randomUUID().slice(0, 4)}`;
		const taken = await db.select({ id: collections.id }).from(collections).where(eq(collections.slug, slug)).get();
		if (!taken) return slug;
	}
}

export const load: PageServerLoad = async ({ platform }) => {
	const db = getDb(platform!.env.DB);

	const allCollections = await db
		.select({
			id: collections.id,
			name: collections.name,
			slug: collections.slug,
			coverImageUrl: collections.coverImageUrl,
			createdAt: collections.createdAt,
			artworkCount: sql<number>`(SELECT COUNT(*) FROM images WHERE images.collection_id = collections.id)`,
			latestImageUrl: sql<string>`(SELECT images.image_url FROM images WHERE images.collection_id = collections.id ORDER BY images.created_at DESC LIMIT 1)`
		})
		.from(collections)
		.orderBy(collections.name);

	// Get images for cover selection
	const allImages = await db
		.select({ id: images.id, title: images.title, imageUrl: images.imageUrl, collectionId: images.collectionId })
		.from(images)
		.orderBy(images.title);

	return { collections: allCollections, images: allImages };
};

export const actions = {
	create: async ({ request, platform }) => {
		const db = getDb(platform!.env.DB);
		const data = await request.formData();
		const name = sanitizeText(data.get('name') as string, 200);

		if (!name) {
			return fail(400, { error: 'Collection name is required' });
		}

		const base = slugify(name);
		// A name with no ASCII letters or digits has no slug to compare, so
		// compare the name itself.
		const existing = await db
			.select()
			.from(collections)
			.where(base ? eq(collections.slug, base) : eq(collections.name, name))
			.get();
		if (existing) {
			return fail(400, { error: 'A collection with that name already exists' });
		}
		const slug = base || (await fallbackSlug(db));

		await db.insert(collections).values({ name, slug });
		// Same-isolate immediacy for the nav probe; other isolates converge by TTL.
		clearCollectionsNavCache();
		return { success: true };
	},

	update: async ({ request, platform }) => {
		const db = getDb(platform!.env.DB);
		const data = await request.formData();
		const id = Number(data.get('id'));
		const name = sanitizeText(data.get('name') as string, 200);
		const coverImageUrl = sanitizeUrl(data.get('coverImageUrl') as string);

		if (!id) return fail(400, { error: 'Collection ID is required' });
		if (!name) return fail(400, { error: 'Collection name is required' });

		let slug = slugify(name);
		// Check slug collision with other collections, or the name itself when
		// it has no ASCII letters or digits to make a slug from.
		const existing = await db
			.select()
			.from(collections)
			.where(slug ? eq(collections.slug, slug) : eq(collections.name, name))
			.get();
		if (existing && existing.id !== id) {
			return fail(400, { error: 'A collection with that name already exists' });
		}
		if (!slug) {
			// A name with no ASCII letters or digits keeps the slug it has, so its
			// links don't break, and gets a fallback only when it has none.
			const current = await db.select({ slug: collections.slug }).from(collections).where(eq(collections.id, id)).get();
			slug = current?.slug || (await fallbackSlug(db));
		}

		await db
			.update(collections)
			.set({ name, slug, coverImageUrl })
			.where(eq(collections.id, id));

		clearCollectionsNavCache();
		return { success: true };
	},

	delete: async ({ request, platform }) => {
		const db = getDb(platform!.env.DB);
		const data = await request.formData();
		const id = Number(data.get('id'));

		if (!id) {
			return fail(400, { error: 'Collection ID is required' });
		}

		// Unlink images from this collection
		await db.update(images).set({ collectionId: null }).where(eq(images.collectionId, id));
		await db.delete(collections).where(eq(collections.id, id));
		clearCollectionsNavCache();
		return { success: true };
	}
} satisfies Actions;
