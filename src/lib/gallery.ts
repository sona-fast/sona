// The gallery's sort modes. All four are implemented by galleryOrderBy (see
// $lib/server/gallery-order.ts); `galleryDefaultSort` (a site setting) picks
// which one applies when a request carries no explicit ?sort=.
export const GALLERY_SORTS = [
	'newest',
	'oldest',
	'commissioned-newest',
	'commissioned-oldest'
] as const;
export type GallerySort = (typeof GALLERY_SORTS)[number];

// Hardcoded fallback — preserves existing behaviour for forks that never set a
// default (sort by newest upload).
export const DEFAULT_GALLERY_SORT: GallerySort = 'newest';

export function isValidGallerySort(value: string): value is GallerySort {
	return (GALLERY_SORTS as readonly string[]).includes(value);
}

/**
 * Resolve the sort the gallery should use. An explicit, valid URL param wins so
 * shared/bookmarked sorted links stay stable; otherwise the site's configured
 * default applies; otherwise the hardcoded fallback. Unknown values are ignored
 * at each step.
 */
export function resolveGallerySort(param: string | null, settingDefault: string): GallerySort {
	if (param && isValidGallerySort(param)) return param;
	if (isValidGallerySort(settingDefault)) return settingDefault;
	return DEFAULT_GALLERY_SORT;
}

// The grid context a detail page pages through (SONA-179): the grid's filters
// and, when the visitor picked one, its sort. The grid writes it into each
// card's link as query params; the detail page reads it back to find its
// previous and next pieces in that same order. Same param names as /gallery,
// so the query string reads like the grid URL it came from.
const CONTEXT_PARAMS = {
	search: 'q',
	tag: 'tag',
	artist: 'artist',
	character: 'character',
	rating: 'rating'
} as const;

// The content filter (SONA-257): '' shows every piece, 'sfw' only the pieces
// whose own NSFW flag is SFW, and 'nsfw' the NSFW pieces plus the SFW pieces
// that have a published NSFW variant, each shown through its first one. On a
// detail page the variant strip keeps only the versions that match. See
// galleryConditions and cardVariants ($lib/server/gallery-order).
export const GALLERY_RATINGS = ['sfw', 'nsfw'] as const;
export type GalleryRating = '' | (typeof GALLERY_RATINGS)[number];

/** The rating a URL value names, or '' for none. Anything else, a different
 *  case included, is ignored rather than handed on to the query or the links. */
export function parseGalleryRating(value: string | null | undefined): GalleryRating {
	return (GALLERY_RATINGS as readonly (string | null | undefined)[]).includes(value)
		? (value as GalleryRating)
		: '';
}

// Each /gallery view's own filter params: the Artwork grid reads the context
// params above plus `sort`, and the Fursuit Photos view reads `photographer`
// and `event` (see the gallery's +page.server.ts). The two views share no
// filter, so the Artwork and Fursuit tabs each drop the other view's params.
// `page` and `view` are neither: the tabs handle those themselves.
export const ARTWORK_FILTER_PARAMS: readonly string[] = [...Object.values(CONTEXT_PARAMS), 'sort'];
export const FURSUIT_FILTER_PARAMS: readonly string[] = ['photographer', 'event'];

// Every filter feeds an unindexed scan, so a filter longer than any real title,
// tag or name is cut here rather than handed to D1. 200 is the longest value
// the site stores: the admin forms and the registry import cap titles and
// artist and character names at 200, and the artist and character filters
// match exactly, so a shorter cap would break links to a long name. The grid
// and the detail page both read through galleryFilterParam, so a card link
// round-trips.
export const MAX_FILTER_LENGTH = 200;

/** A filter param from the URL, '' when absent, cut to MAX_FILTER_LENGTH. */
export function galleryFilterParam(params: URLSearchParams, name: string): string {
	return (params.get(name) || '').slice(0, MAX_FILTER_LENGTH);
}

/** The grid filters a detail page can carry. On the server, `artist` is the
 *  resolved current name: the grid resolves a former name before it filters. */
export interface GalleryFilters {
	search: string;
	tag: string;
	artist: string;
	character: string;
	rating: GalleryRating;
}

export interface GalleryContext {
	filters: GalleryFilters;
	/** The explicit sort, or null for the site's default. */
	sort: string | null;
	/** The slug of the collection the piece was opened from, or null. When
	 *  set, the filters and sort are empty: a collection has its own order. */
	collection: string | null;
	/** The context as a query string with its leading '?', or '' for none. */
	query: string;
}

// A piece opened from /collections/[slug] pages through that collection
// instead of the gallery (SONA-179). Its links carry ?collection=<slug>.
const COLLECTION_PARAM = 'collection';

// The shape the admin form's slugify gives a collection slug: lowercase ASCII
// letters and digits in hyphen-separated runs. The detail page only matches
// a slug, or echoes it onto the next page's links, when it has this shape and
// fits MAX_FILTER_LENGTH; membership is still checked against a real
// collection.
const COLLECTION_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Whether `value` can be a collection slug the context may carry. */
export function isValidCollectionSlug(value: string): boolean {
	return value.length <= MAX_FILTER_LENGTH && COLLECTION_SLUG.test(value);
}

/** The query string a collection card links to its detail page with. */
export function collectionContextQuery(slug: string): string {
	if (!isValidCollectionSlug(slug)) return '';
	return `?${new URLSearchParams({ [COLLECTION_PARAM]: slug })}`;
}

/**
 * The query string a grid card links to its detail page with: each non-empty
 * filter, and the sort only when the grid URL named one. A grid on the default
 * sort stays on the default, so the links stay short and follow the site
 * setting if it changes.
 */
export function galleryContextQuery(
	filters: Partial<GalleryFilters>,
	sort: string | null
): string {
	const params = new URLSearchParams();
	for (const [key, param] of Object.entries(CONTEXT_PARAMS)) {
		const value = filters[key as keyof typeof CONTEXT_PARAMS];
		if (value) params.set(param, value);
	}
	if (sort && isValidGallerySort(sort)) params.set('sort', sort);
	const query = params.toString();
	return query ? `?${query}` : '';
}

/** Reads a detail page's grid context back out of its URL. A valid
 *  collection slug wins over any gallery filters or sort beside it; an invalid
 *  one is dropped, and the gallery context is read as if it were absent. */
export function galleryContextFromParams(params: URLSearchParams): GalleryContext {
	const collection = params.get(COLLECTION_PARAM);
	if (collection && isValidCollectionSlug(collection)) {
		return {
			filters: { search: '', tag: '', artist: '', character: '', rating: '' },
			sort: null,
			collection,
			query: collectionContextQuery(collection)
		};
	}
	const filters = {
		search: galleryFilterParam(params, CONTEXT_PARAMS.search),
		tag: galleryFilterParam(params, CONTEXT_PARAMS.tag),
		artist: galleryFilterParam(params, CONTEXT_PARAMS.artist),
		character: galleryFilterParam(params, CONTEXT_PARAMS.character),
		rating: parseGalleryRating(params.get(CONTEXT_PARAMS.rating))
	};
	const sortParam = params.get('sort');
	const sort = sortParam && isValidGallerySort(sortParam) ? sortParam : null;
	return { filters, sort, collection: null, query: galleryContextQuery(filters, sort) };
}

/**
 * The gallery's "Clear filters" link (SONA-257): drops the view's own filters
 * (for Artwork the search and every grid filter, for Fursuit Photos the
 * photographer and event) and the page number with them, and keeps the rest
 * of the query, the sort and the view included.
 */
export function clearFiltersHref(
	pathname: string,
	params: URLSearchParams,
	view: 'artwork' | 'fursuit' = 'artwork'
): string {
	const next = new URLSearchParams(params);
	const filters = view === 'fursuit' ? FURSUIT_FILTER_PARAMS : Object.values(CONTEXT_PARAMS);
	for (const param of filters) next.delete(param);
	return galleryPageHref(pathname, next, 1);
}

/**
 * A pagination link that keeps the current query (search, filters, sort) and
 * replaces only `page`. Page 1 drops the param so it matches the unpaged URL.
 */
export function galleryPageHref(pathname: string, params: URLSearchParams, page: number): string {
	const next = new URLSearchParams(params);
	if (page > 1) next.set('page', String(page));
	else next.delete('page');
	const query = next.toString();
	return query ? `${pathname}?${query}` : pathname;
}

/**
 * The empty grid's way back when the Content filter emptied it (SONA-257): the
 * same URL without `rating`, back on page 1, so the other filters stay. Null
 * when no valid rating is set; on a degraded load; when the filtered `total` is
 * above 0, because the grid is empty only because the page is past the end and
 * the filter isn't the cause; or when `totalWithoutRating` (the count with
 * every filter but the rating) is 0, because the other filters already match
 * nothing and dropping the rating would land on another empty grid.
 */
export function showAllContentHref(
	pathname: string,
	params: URLSearchParams,
	degraded: boolean,
	total: number,
	totalWithoutRating: number
): string | null {
	if (degraded || total > 0 || totalWithoutRating <= 0) return null;
	if (!parseGalleryRating(params.get(CONTEXT_PARAMS.rating))) return null;
	const next = new URLSearchParams(params);
	next.delete(CONTEXT_PARAMS.rating);
	return galleryPageHref(pathname, next, 1);
}
