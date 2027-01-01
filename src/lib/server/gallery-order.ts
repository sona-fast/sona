import { and, asc, desc, eq, inArray, isNull, like, sql, type SQL } from 'drizzle-orm';
import { artists, images } from '$lib/server/db/schema';
import type { Database } from '$lib/server/db';
import type { GalleryFilters, GalleryRating, GallerySort } from '$lib/gallery';

// The gallery grid's filter and order, in one place, so the grid
// ((public)/gallery/+page.server.ts) and the detail page's previous/next
// links ((public)/gallery/[slug]) can't disagree about which piece comes next
// (SONA-179). The same goes for a collection's grid
// ((public)/collections/[slug]) and a piece opened from it.

/**
 * WHERE conditions for the artwork grid: published, non-variant (a variant
 * never gets a card of its own, only its parent does), narrowed by the active
 * filters. Callers join `artists` on images.artistId for the artist filter.
 *
 * The Content filter (SONA-257): SFW only keeps the parents whose own flag is
 * SFW. NSFW only keeps the NSFW parents and the SFW parents with a published
 * NSFW variant; the card for one of those shows that variant (see
 * cardVariants). Either way the rows stay parents, so the order, the count,
 * and the other filters still go by the parent.
 */
export function galleryConditions(f: GalleryFilters): SQL[] {
	const conditions: SQL[] = [eq(images.published, true), isNull(images.parentImageId)];
	if (f.search) conditions.push(like(images.title, `%${f.search}%`));
	if (f.artist) conditions.push(eq(artists.name, f.artist));
	if (f.rating === 'sfw') conditions.push(eq(images.nsfw, false));
	if (f.rating === 'nsfw') {
		// Uncorrelated, so the list is built once per query, from the partial
		// index images_nsfw_variant_parent_idx. Its WHERE must keep implying
		// the index's (published = 1 AND nsfw = 1 AND parent_image_id IS NOT
		// NULL) for SQLite to use it.
		conditions.push(
			sql`(${images.nsfw} = 1 OR ${images.id} IN (SELECT v.parent_image_id FROM images AS v WHERE v.parent_image_id IS NOT NULL AND v.published = 1 AND v.nsfw = 1))`
		);
	}
	if (f.tag) {
		conditions.push(
			sql`${images.id} IN (SELECT image_id FROM image_tags INNER JOIN tags ON tags.id = image_tags.tag_id WHERE tags.name = ${f.tag})`
		);
	}
	if (f.character) {
		conditions.push(
			sql`${images.id} IN (SELECT image_id FROM image_characters INNER JOIN characters ON characters.id = image_characters.character_id WHERE characters.name = ${f.character})`
		);
	}
	return conditions;
}

/** What a variant card shows in place of its parent. */
export interface CardVariant {
	slug: string;
	title: string;
	imageUrl: string;
	thumbnailUrl: string | null;
	width: number | null;
	height: number | null;
	nsfw: boolean;
}

/**
 * Under NSFW only, the variant each SFW parent's card shows: its first
 * published NSFW variant in strip (id) order, keyed by the parent's id. One
 * read for a whole page of cards. Empty for any other rating, and for a row
 * that is NSFW itself, which keeps its own card.
 */
export async function cardVariants(
	db: Database,
	rating: GalleryRating,
	rows: { id: number; nsfw: boolean }[]
): Promise<Map<number, CardVariant>> {
	const byParent = new Map<number, CardVariant>();
	const parentIds = rating === 'nsfw' ? rows.filter((r) => !r.nsfw).map((r) => r.id) : [];
	if (parentIds.length === 0) return byParent;
	const variants = await db
		.select({
			parentImageId: images.parentImageId,
			slug: images.slug,
			title: images.title,
			imageUrl: images.imageUrl,
			thumbnailUrl: images.thumbnailUrl,
			width: images.width,
			height: images.height,
			nsfw: images.nsfw
		})
		.from(images)
		// Literal terms, not bound parameters, so the query text itself implies
		// the partial index images_nsfw_variant_parent_idx's WHERE.
		.where(
			and(
				inArray(images.parentImageId, parentIds),
				sql`${images.parentImageId} IS NOT NULL AND ${images.published} = 1 AND ${images.nsfw} = 1`
			)
		)
		.orderBy(asc(images.id));
	for (const { parentImageId, ...v } of variants) {
		if (parentImageId !== null && !byParent.has(parentImageId)) byParent.set(parentImageId, v);
	}
	return byParent;
}

// The commissioned sorts fall back to the upload date for undated pieces.
const commissionedKey = sql`COALESCE(${images.commissionedAt}, ${images.createdAt})`;

function sortSpec(sort: GallerySort): { key: SQL; descending: boolean } {
	switch (sort) {
		case 'oldest':
			return { key: sql`${images.createdAt}`, descending: false };
		case 'commissioned-newest':
			return { key: commissionedKey, descending: true };
		case 'commissioned-oldest':
			return { key: commissionedKey, descending: false };
		default:
			return { key: sql`${images.createdAt}`, descending: true };
	}
}

/**
 * ORDER BY for the grid. The id runs in the same direction as the sort key and
 * breaks ties, so pieces uploaded in the same instant keep one fixed order:
 * the detail page's neighbors are only right if the grid's order is total.
 */
export function galleryOrderBy(sort: GallerySort): SQL[] {
	const { key, descending } = sortSpec(sort);
	return orderIn(key, !descending);
}

/** The sort key, then the id as tiebreaker, both in one direction. */
function orderIn(key: SQL, ascending: boolean): SQL[] {
	return ascending ? [sql`${key} ASC`, asc(images.id)] : [sql`${key} DESC`, desc(images.id)];
}

/** One end of the detail page's previous/next pair. */
export interface GalleryNeighbor {
	slug: string;
	title: string;
	imageUrl: string;
}

/**
 * The grid pieces either side of `anchor` under the same filters and sort: the
 * previous and next cards, as the grid would lay them out across its pages.
 * Null at either end. `anchor` is a grid piece (a variant's parent, never the
 * variant), and need not match the filters itself.
 */
export async function galleryNeighbors(
	db: Database,
	filters: GalleryFilters,
	sort: GallerySort,
	anchor: NeighborAnchor
): Promise<GalleryNeighbors> {
	const neighbors = await neighborsWhere(db, galleryConditions(filters), sort, anchor);
	// Under NSFW only a neighbor may be an SFW parent whose card is its NSFW
	// variant: link (and preload) that variant, as the grid's card does.
	const rows = [neighbors.prev, neighbors.next].filter((n): n is NeighborRow => n !== null);
	const variants = await cardVariants(db, filters.rating, rows);
	const shown = (n: NeighborRow | null): GalleryNeighbor | null => {
		if (!n) return null;
		const v = variants.get(n.id) ?? n;
		return { slug: v.slug, title: v.title, imageUrl: v.imageUrl };
	};
	return { prev: shown(neighbors.prev), next: shown(neighbors.next) };
}

/**
 * WHERE conditions for a collection's grid ((public)/collections/[slug]):
 * its published, non-variant pieces. No other visibility rule applies there;
 * NSFW pieces are listed and blurred by the card.
 */
export function collectionConditions(collectionId: number): SQL[] {
	return [eq(images.collectionId, collectionId), eq(images.published, true), isNull(images.parentImageId)];
}

// A collection lists newest upload first, with no sort picker of its own.
const COLLECTION_SORT: GallerySort = 'newest';

/** ORDER BY for a collection's grid: newest first, the id settling ties. */
export function collectionOrderBy(): SQL[] {
	return galleryOrderBy(COLLECTION_SORT);
}

/**
 * The collection's pieces either side of `anchor`, in the order the
 * collection page lays them out. Null at either end. The caller checks that
 * `anchor` belongs to the collection; this only walks the order.
 */
export async function collectionNeighbors(
	db: Database,
	collectionId: number,
	anchor: NeighborAnchor
): Promise<GalleryNeighbors> {
	const { prev, next } = await neighborsWhere(db, collectionConditions(collectionId), COLLECTION_SORT, anchor);
	const shown = (n: NeighborRow | null): GalleryNeighbor | null =>
		n && { slug: n.slug, title: n.title, imageUrl: n.imageUrl };
	return { prev: shown(prev), next: shown(next) };
}

/** Where a piece sits in its collection's grid: 1-based, out of `total`. */
export interface CollectionPosition {
	position: number;
	total: number;
}

/**
 * `anchor`'s place in the collection page's order, and the size of that grid,
 * in one read: the grid's rows, and how many of them come before the anchor.
 * The caller checks that `anchor` belongs to the collection.
 */
export async function collectionPosition(
	db: Database,
	collectionId: number,
	anchor: NeighborAnchor
): Promise<CollectionPosition> {
	const { key, descending } = sortSpec(COLLECTION_SORT);
	// Rows ahead of the anchor in the grid: a later upload (the collection
	// sorts on the upload date, newest first), the id settling ties the same
	// way galleryOrderBy does.
	const op = sql.raw(descending ? '>' : '<');
	const row = await db
		.select({
			total: sql<number>`COUNT(*)`,
			before: sql<number>`COALESCE(SUM(CASE WHEN (${key} ${op} ${anchor.createdAt} OR (${key} = ${anchor.createdAt} AND ${images.id} ${op} ${anchor.id})) THEN 1 ELSE 0 END), 0)`
		})
		.from(images)
		.where(and(...collectionConditions(collectionId)))
		.get();
	return { position: Number(row?.before ?? 0) + 1, total: Number(row?.total ?? 0) };
}

/** The grid piece a detail page pages from, with the dates the sorts read. */
export interface NeighborAnchor {
	id: number;
	createdAt: string;
	commissionedAt: string | null;
}

export interface GalleryNeighbors {
	prev: GalleryNeighbor | null;
	next: GalleryNeighbor | null;
}

/** A neighbor's row, with what cardVariants needs to swap in a variant. */
interface NeighborRow extends GalleryNeighbor {
	id: number;
	nsfw: boolean;
}

async function neighborsWhere(
	db: Database,
	conditions: SQL[],
	sort: GallerySort,
	anchor: NeighborAnchor
): Promise<{ prev: NeighborRow | null; next: NeighborRow | null }> {
	const { key, descending } = sortSpec(sort);
	const value = sort.startsWith('commissioned-') ? (anchor.commissionedAt ?? anchor.createdAt) : anchor.createdAt;

	// The nearest piece past the anchor walking the order one way: rows with a
	// larger (ascending) or smaller key, the id settling ties the same way
	// galleryOrderBy does. "Next in the grid" walks the grid's own direction,
	// "previous" the opposite one.
	const pick = (ascending: boolean) => {
		const op = sql.raw(ascending ? '>' : '<');
		return db
			.select({ id: images.id, nsfw: images.nsfw, slug: images.slug, title: images.title, imageUrl: images.imageUrl })
			.from(images)
			.leftJoin(artists, eq(images.artistId, artists.id))
			.where(
				and(
					...conditions,
					sql`(${key} ${op} ${value} OR (${key} = ${value} AND ${images.id} ${op} ${anchor.id}))`
				)
			)
			.orderBy(...orderIn(key, ascending))
			.limit(1)
			.get();
	};

	const [prev, next] = await Promise.all([pick(descending), pick(!descending)]);
	return { prev: prev ?? null, next: next ?? null };
}
