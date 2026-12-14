import { fail, type ActionFailure } from '@sveltejs/kit';
import { count, eq, inArray, isNotNull } from 'drizzle-orm';
import type { Database } from './db';
import { artists, images } from './db/schema';
import { blueskyPostUrl, normalizeSourceUrl } from './fuzzysearch';
import { resolveBlueskyActor } from './skyseek';
import { chunk } from './stickers';
import { CONFIRM_SOURCE_CLASH, type SourceClashRefusal, type SourceDuplicate } from '$lib/source-clash';

// Finding the other pieces that already use a source link. Shared by the artist
// lookup's clash panel (findSourceClash) and the save-time check on the upload
// and edit pages (checkSourceClash, SONA-245).

/** A stored row that carries a source link. */
export interface SourceRow {
	id: number;
	title: string;
	parentImageId: number | null;
	sourcePostUrl: string | null;
}

/** Every row with a source link. Compared in code, not SQL, because the
 * comparison is on the normalized link. */
export function readSourceRows(db: Database): Promise<SourceRow[]> {
	return db
		.select({
			id: images.id,
			title: images.title,
			parentImageId: images.parentImageId,
			sourcePostUrl: images.sourcePostUrl
		})
		.from(images)
		.where(isNotNull(images.sourcePostUrl));
}

/** The variant set a row belongs to: its parent, or itself. */
const rootOf = (row: { id: number; parentImageId: number | null }) => row.parentImageId ?? row.id;

/** Whether a stored row is the piece being saved or in its variant set. The
 * piece's own row counts by id as well, because a save that moves it under
 * another parent leaves its stored row in the old set until the write. */
const isOwn = (row: SourceRow, selfRoot: number | null, selfId: number | null) =>
	row.id === selfId || (selfRoot !== null && rootOf(row) === selfRoot);

/**
 * The rows whose normalized link is one of `targets`, in id order. Rows in the
 * `selfRoot` set are left out: a piece's own parent and variants legitimately
 * share its source post. Null `selfRoot` leaves nothing out (a new piece).
 * `selfId` is the piece being edited, left out whatever set it's in.
 */
export function matchSourceRows(
	rows: SourceRow[],
	targets: Set<string>,
	selfRoot: number | null,
	selfId: number | null = null
): SourceRow[] {
	return rows
		.filter((r) => targets.has(normalizeSourceUrl(r.sourcePostUrl)))
		.filter((r) => !isOwn(r, selfRoot, selfId))
		.sort((a, b) => a.id - b.id);
}

/** A normalized bsky.app post link: the account spelling and the record key. */
const BLUESKY_POST = /^bsky\.app\/profile\/([^/]+)\/post\/([^/]+)$/;

/**
 * The normalized spellings of `url` to look for. One, except for a Bluesky post:
 * it has a handle spelling and a DID spelling, and only Bluesky can say they're
 * the same account. That costs one getProfile request, so it's made only when
 * another piece's link names the same record key under a different account
 * spelling. Any failure of that request leaves the one spelling, as written.
 */
export async function sourceTargets(
	url: string,
	rows: SourceRow[],
	selfRoot: number | null,
	selfId: number | null,
	fetchFn: typeof fetch = fetch
): Promise<Set<string>> {
	const target = normalizeSourceUrl(url);
	if (!target) return new Set();
	const targets = new Set([target]);
	const post = BLUESKY_POST.exec(target);
	if (!post) return targets;
	const [, actor, rkey] = post;
	const otherSpelling = rows.some((r) => {
		if (isOwn(r, selfRoot, selfId)) return false;
		const stored = BLUESKY_POST.exec(normalizeSourceUrl(r.sourcePostUrl));
		return stored !== null && stored[2] === rkey && stored[1] !== actor;
	});
	if (!otherSpelling) return targets;
	const account = await resolveBlueskyActor(actor, fetchFn);
	if (!account) return targets;
	for (const name of [account.did, account.handle]) {
		const spelling = normalizeSourceUrl(blueskyPostUrl(name, rkey));
		if (spelling) targets.add(spelling);
	}
	return targets;
}

/**
 * One entry per variant set among `matched` (rows from matchSourceRows), in the
 * order of the root's id, describing the set's root: what the
 * owner needs to recognize the piece. A failed variant count leaves the counts
 * unknown (null) rather than failing: the duplicate is already known.
 */
export async function describeDuplicates(db: Database, matched: SourceRow[]): Promise<SourceDuplicate[]> {
	const firstByRoot = new Map<number, SourceRow>();
	for (const row of matched) if (!firstByRoot.has(rootOf(row))) firstByRoot.set(rootOf(row), row);
	const rootIds = [...firstByRoot.keys()].sort((a, b) => a - b);
	if (rootIds.length === 0) return [];

	const roots = new Map(
		(
			await Promise.all(
				chunk(rootIds).map((ids) =>
					db
						.select({
							id: images.id,
							title: images.title,
							thumbnailUrl: images.thumbnailUrl,
							imageUrl: images.imageUrl,
							width: images.width,
							height: images.height,
							createdAt: images.createdAt,
							commissionedAt: images.commissionedAt,
							sourcePostUrl: images.sourcePostUrl,
							artistId: images.artistId,
							artistName: artists.name
						})
						.from(images)
						.leftJoin(artists, eq(images.artistId, artists.id))
						.where(inArray(images.id, ids))
						.all()
				)
			)
		)
			.flat()
			.map((r) => [r.id, r])
	);

	// Every variant under each piece, whatever its own link: the count is the
	// piece's ("3 variants").
	let counts: Map<number, number> | null = null;
	try {
		const rows = (
			await Promise.all(
				chunk(rootIds).map((ids) =>
					db
						.select({ parentImageId: images.parentImageId, n: count() })
						.from(images)
						.where(inArray(images.parentImageId, ids))
						.groupBy(images.parentImageId)
						.all()
				)
			)
		).flat();
		counts = new Map(rows.map((r) => [r.parentImageId as number, r.n]));
	} catch (e) {
		console.warn('source-clash: variant count read failed', e instanceof Error ? e.message : 'non-Error value');
	}

	return rootIds.map((rootId) => {
		const root = roots.get(rootId);
		const first = firstByRoot.get(rootId)!;
		return {
			imageId: rootId,
			title: root?.title ?? first.title,
			// The stored thumbnail where there is one, the full image otherwise: a
			// row saved before thumbnails existed still gets a picture.
			thumbnailUrl: root?.thumbnailUrl ?? root?.imageUrl ?? null,
			artistId: root?.artistId ?? null,
			artistName: root?.artistName ?? null,
			width: root?.width ?? null,
			height: root?.height ?? null,
			variantCount: counts ? (counts.get(rootId) ?? 0) : null,
			addedOn: /^\d{4}-\d{2}-\d{2}/.test(root?.createdAt ?? '') ? root!.createdAt.slice(0, 10) : null,
			commissionedAt: root?.commissionedAt ?? null,
			// The root's own link, or the matching variant's when the root has none.
			sourcePostUrl: root?.sourcePostUrl ?? first.sourcePostUrl
		};
	});
}

/**
 * The save-time check (SONA-245). A 409 listing every other piece whose source
 * link is `url`, unless the form says the owner chose "Save anyway"
 * (confirmSourceClash=1). Null when the link is empty, the save is confirmed,
 * or nothing else uses it. `selfRoot` is the variant set the save leaves the
 * piece in: the parent it is being added to or made a variant of, the piece
 * itself on the edit page, or null for a new piece. `selfId` is the piece being
 * edited, null on upload.
 *
 * At most one request leaves the worker, and only for a Bluesky link (see
 * sourceTargets). A confirmed save makes none.
 */
export async function checkSourceClash(
	db: Database,
	data: FormData,
	url: string | null,
	self: { root: number | null; id?: number | null },
	fetchFn: typeof fetch = fetch
): Promise<ActionFailure<{ sourceClash: SourceClashRefusal }> | null> {
	if (!url || data.get(CONFIRM_SOURCE_CLASH) === '1') return null;
	const rows = await readSourceRows(db);
	const selfId = self.id ?? null;
	const targets = await sourceTargets(url, rows, self.root, selfId, fetchFn);
	const matched = matchSourceRows(rows, targets, self.root, selfId);
	if (matched.length === 0) return null;
	return fail(409, { sourceClash: { url, pieces: await describeDuplicates(db, matched) } });
}
