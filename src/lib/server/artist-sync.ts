// Background sync between the local artists table and the shared registry.
//
// Two jobs, both best-effort and bounded:
//  1. Refresh linked artists (global_id set) from the registry delta feed.
//  2. Backfill: for local-only artists, handle-match against the registry and
//     stamp global_id when found (this is how a fork learns the id of an artist
//     it submitted once the maintainer approves it).
//
// Never runs on a render path — only the /api/cron/sync-artists endpoint (and a
// manual "Sync now" admin action) call this.

import { eq, isNull, and, ne, not } from 'drizzle-orm';
import { artists } from './db/schema';
import { artistIsLedgerOnly } from './artist-visibility';
import { getRawSetting, setRawSetting } from './settings';
import type { SiteSettings } from './settings';
import { sanitizeUrl } from './validate';
import { becomesSomebodyElse, flattenPatreonUrl, handlesOverlap } from './handle-normalize';
import {
	isFatalRefusal,
	isRegistryEnabled,
	isRegistryRefusal,
	registryDelta,
	registrySearch,
	firstHandle,
	RegistryRefusalError,
	RegistrySearchError,
	SOCIAL_URL_KEYS,
	type RegistryArtist,
	type RegistryRefusal
} from './registry';
import type { Database } from './db';

type Env = App.Platform['env'];

const LAST_SYNC_KEY = 'registryLastSync';
const MAX_PAGES = 10;
const BACKFILL_CAP = 25;

export interface SyncSummary {
	skipped?: boolean;
	refreshed: number;
	linked: number;
	scanned: number;
	/** Backfill searches that produced no usable answer (timeout, network, 5xx, or a
	 *  block in front of the registry — but NOT a 429, which is back-pressure).
	 *  Each one fails soft, so without this count a run whose searches all silently
	 *  failed reads exactly like "no matches". */
	searchFailed: number;
	/** Registry calls answered with back-pressure (a 429, from a search or a delta
	 *  page). Counted apart from searchFailed because they never fail the run, but a
	 *  run whose calls were all rate-limited still did no backfill and must not read
	 *  as "no matches" either. */
	rateLimited: number;
	/** Delta-feed pages that failed soft the same way (5xx/network, or a non-fatal
	 *  4xx that isn't a rate limit; a 401/403 refusal is handled separately and
	 *  fatally). */
	deltaFailed: number;
	/** Reason for the last counted search failure. Each category keeps its own reason:
	 *  one shared field printed a rate limit's "HTTP 429" next to the search-failure
	 *  count (or next to the delta count), naming a cause that never happened there. */
	lastSearchFailure?: string;
	/** Reason for the last rate-limited call. */
	lastRateLimit?: string;
	/** Reason for the last failed delta page. */
	lastDeltaFailure?: string;
}

/** One-line job-log detail for a completed run. Names degraded calls when there were
 *  any, so a partial run leaves a trace in the background-jobs panel. Every clause
 *  carries its OWN reason: a run can be rate-limited and broken at once, and pairing
 *  a count with the wrong cause sends the reader after the wrong problem. */
export function describeSync(s: SyncSummary): string {
	const why = (reason?: string) => (reason ? ` (${reason})` : '');
	let out = `refreshed ${s.refreshed}, linked ${s.linked}`;
	if (s.searchFailed > 0)
		out += `, ${s.searchFailed} of ${s.scanned} searches failed${why(s.lastSearchFailure)}`;
	if (s.rateLimited > 0)
		// "calls", not "searches": a rate-limited delta page counts here too.
		out += `, ${s.rateLimited} calls rate-limited${why(s.lastRateLimit)}`;
	if (s.deltaFailed > 0)
		out += `, ${s.deltaFailed} delta page(s) failed${why(s.lastDeltaFailure)}`;
	return out;
}

// Map a registry record's socials onto the local artist *Url columns. The
// registry is untrusted cross-tenant input, so every URL is run through
// sanitizeUrl (dropping javascript:/data:/vbscript:) before it can be stored and
// later rendered into href/src on public pages. Exported for registry-import,
// which stores the same shape when creating artists from the catalog.
export function socialsToColumns(socials: Record<string, string>): Record<string, string | null> {
	const out: Record<string, string | null> = {};
	// The registry payload is untrusted — `socials` may be null / not an object.
	// Guard so a malformed record can't throw and wedge the whole sync batch.
	const s = socials && typeof socials === 'object' ? socials : {};
	for (const k of SOCIAL_URL_KEYS) out[k] = sanitizeSocialUrl(k, s[k]);
	return out;
}

// sanitizeUrl, plus the ingest rule the artist forms apply: a Patreon link naming
// a creator is stored as https://www.patreon.com/<name>, whatever spelling
// (/c/, /cw/, /join/, ...) the registry sent. Anything flattenPatreonUrl refuses
// keeps the sanitizeUrl result; other platforms are untouched.
function sanitizeSocialUrl(key: string, value: string | null | undefined): string | null {
	const url = sanitizeUrl(value);
	if (url && key === 'patreonUrl') return flattenPatreonUrl(url) || url;
	return url;
}

// Serialize a registry record's former identities for the local `aliases` column.
// Like socials, alias URLs are untrusted cross-tenant input, so every one is run
// through sanitizeUrl before it can be stored and later rendered into href on
// public pages. Empty/absent → null (the "no aliases" state). Exported for
// registry-import (same reasoning as socialsToColumns).
export function aliasesToColumn(aliases: RegistryArtist['aliases']): string | null {
	if (!aliases || aliases.length === 0) return null;
	const clean = aliases
		.filter((a) => a && typeof a.displayName === 'string' && a.displayName)
		.map((a) => {
			const socials: Record<string, string> = {};
			for (const [k, v] of Object.entries(a.socials ?? {})) {
				const url = sanitizeSocialUrl(k, v);
				if (url) socials[k] = url;
			}
			return { displayName: a.displayName, socials };
		});
	return clean.length ? JSON.stringify(clean) : null;
}

// Is this a Bluesky CDN avatar URL? Those embed a content hash that changes when
// the account swaps its profile picture, so a stored one goes stale. Only these
// are treated as registry-authoritative in the non-override refresh below.
function isBlueskyAvatar(url: string): boolean {
	return /^https?:\/\/cdn\.bsky\.app\//i.test(url);
}

// Non-override avatar pick: fill an empty local avatar from the registry, and
// replace a STALE bsky-derived local avatar when the registry has a different
// one. Any other local avatar (hand-set / self-hosted) is left untouched.
export function pickRefreshedAvatar(local: string | null, registry: string | null): string | null {
	if (!local) return registry;
	if (isBlueskyAvatar(local) && registry && registry !== local) return registry;
	return local;
}

export async function syncArtists(
	db: Database,
	env: Env | undefined,
	settings: SiteSettings
): Promise<SyncSummary> {
	if (!isRegistryEnabled(env))
		return {
			skipped: true,
			refreshed: 0,
			linked: 0,
			scanned: 0,
			searchFailed: 0,
			rateLimited: 0,
			deltaFailed: 0
		};

	let refreshed = 0;
	let linked = 0;
	let scanned = 0;
	let searchFailed = 0;
	// The subset of searchFailed that looked like an outage (see the onFail hook);
	// only this feeds the all-searches-failed alarm, so it stays off the summary.
	let searchOutages = 0;
	let rateLimited = 0;
	let deltaFailed = 0;
	let lastSearchFailure: string | undefined;
	let lastRateLimit: string | undefined;
	let lastDeltaFailure: string | undefined;

	// ── 1. Refresh linked artists from the delta feed ──────────────────────────
	const lastSync = (await getRawSetting(db, LAST_SYNC_KEY)) ?? undefined;
	let cursor: string | undefined;
	let maxUpdatedAt = lastSync ?? '';
	// A refusal stops paging but is NOT thrown here — see below.
	let refusal: RegistryRefusal | null = null;
	for (let page = 0; page < MAX_PAGES; page++) {
		const feed = await registryDelta(
			env,
			cursor ? { cursor } : { updatedSince: lastSync, limit: 100 },
			{
				onFail: (why) => {
					deltaFailed++;
					lastDeltaFailure = why;
				}
			}
		);
		// A 4xx refusal (e.g. 401 from a bad/missing fork key) is NOT "no new artists".
		// Swallowing it would report a successful sync of zero artists on every run,
		// forever, with nothing surfaced. But throwing here would discard the pages that
		// already succeeded: the cursor write below and the (unauthenticated, healthy)
		// backfill would both be skipped, so every run would re-walk the same pages and
		// no artist would ever get linked. Record it, stop paging, and decide after the
		// rest of the run — see the throw just before the return.
		if (isRegistryRefusal(feed)) {
			refusal = feed;
			if (!isFatalRefusal(feed.httpStatus)) {
				// Transient (429/408/400): degrade to a no-op like an outage, but leave a
				// trace — a silently short sync is what this whole path exists to prevent.
				// It counts for the same reason: a 4xx refusal returns before `call`'s
				// onFail hook, so without this the run would report zero failures and read
				// exactly like a healthy empty feed. A 429 is back-pressure, so it is
				// counted as a rate limit rather than a fault — the admin toast sums
				// deltaFailed into "failed", and a shared limiter is not a broken fork.
				// describeOpaqueRefusal already prefixes its own "HTTP <status>"; prefixing
				// again printed "HTTP 403: HTTP 403 (cf-ray …)". Decide by SOURCE, not by
				// reading the text: a registry-authored message may itself start with
				// "HTTP " and would otherwise be shown naming a status the response
				// never had.
				const why = feed.opaque ? feed.error : `HTTP ${feed.httpStatus}: ${feed.error}`;
				if (feed.httpStatus === 429) {
					rateLimited++;
					lastRateLimit = why;
				} else {
					deltaFailed++;
					lastDeltaFailure = why;
				}
				console.warn(
					`registry delta refused: HTTP ${feed.httpStatus} — ${feed.error} (failing soft)`
				);
			}
			break;
		}
		const { artists: batch, nextCursor }: { artists: RegistryArtist[]; nextCursor: string | null } =
			feed;
		if (batch.length === 0) break;

		for (const ra of batch) {
			if (ra.updatedAt > maxUpdatedAt) maxUpdatedAt = ra.updatedAt;
			// One malformed record must not abort the whole batch: the sync cursor only
			// persists after the loop, so an uncaught throw here would re-process the
			// poison record every run and wedge sync. maxUpdatedAt already advanced above.
			try {
				const local = await db
					.select()
					.from(artists)
					.where(eq(artists.globalId, ra.globalId))
					.get();
				if (!local) continue;

				const now = new Date().toISOString();

				// Merged: re-point the local link to the surviving artist so the fork
				// doesn't stay bound to a dead id. Clear the version so the survivor
				// (whose updatedAt the registry bumps on merge) refreshes on a later pass.
				if (ra.status === 'merged' && ra.mergedInto) {
					await db
						.update(artists)
						.set({ globalId: ra.mergedInto, registryVersion: null, registrySyncedAt: now })
						.where(eq(artists.id, local.id));
					refreshed++;
					continue;
				}
				// Tombstoned (takedown) records: don't copy their data over local rows.
				if (ra.status !== 'active') continue;

				const avatar = sanitizeUrl(ra.avatarUrl);
				const base = { registryVersion: ra.version, registrySyncedAt: now };
				if (settings.registryOverridesLocal) {
					// Authoritative refresh: registry wins (URLs sanitized). A copy
					// that is somebody else drops ReFurrer's id for them (SONA-244).
					const socials = socialsToColumns(ra.socials);
					const name = ra.displayName;
					await db
						.update(artists)
						.set({
							name,
							avatarUrl: avatar,
							...socials,
							aliases: aliasesToColumn(ra.aliases),
							...(becomesSomebodyElse(local, { ...socials, name }) ? { refurrerPersonId: null } : {}),
							...base
						})
						.where(eq(artists.id, local.id));
				} else {
					// Respect local edits: keep name/socials. For the avatar, fill an empty
					// one and refresh a stale bsky-derived one from the registry (see
					// pickRefreshedAvatar); a hand-set/self-hosted avatar is left as-is.
					await db
						.update(artists)
						.set({ avatarUrl: pickRefreshedAvatar(local.avatarUrl, avatar), aliases: aliasesToColumn(ra.aliases), ...base })
						.where(eq(artists.id, local.id));
				}
				refreshed++;
			} catch {
				continue;
			}
		}

		if (!nextCursor) break;
		cursor = nextCursor;
	}
	if (maxUpdatedAt && maxUpdatedAt !== lastSync) {
		await setRawSetting(db, LAST_SYNC_KEY, maxUpdatedAt);
	}

	// ── 2. Backfill: stamp global_id onto local-only artists by handle match ────
	// An artist the owner marked "keep private" with no public work (see
	// artistIsLedgerOnly) is skipped: the search sends
	// their handle to the shared registry, and no screen tells the owner that
	// happens on a schedule (SONA-236). Filtered in SQL so skipped artists don't
	// use up the run's cap.
	const unlinked = await db
		.select()
		.from(artists)
		.where(and(isNull(artists.globalId), ne(artists.name, ''), not(artistIsLedgerOnly(artists.id))))
		.limit(BACKFILL_CAP);

	for (const a of unlinked) {
		const handle = firstHandle(a);
		if (!handle) continue;
		scanned++;
		const matches = await registrySearch(env, { handle }, {
			onFail: (why, { httpStatus, mitigated }) => {
				// A 429 is back-pressure, not an outage: the registry's unauthenticated read
				// limiter is shared by every fork, so a sweep at the cron hour would
				// otherwise fail every small fork at once. Only a 429 gets that treatment —
				// a 408 says our own request didn't arrive in time, which is a real failure,
				// and grouping it here meant a persistently timing-out fork could never trip
				// the all-searches-failed alarm below.
				if (httpStatus === 429) {
					rateLimited++;
					lastRateLimit = why;
					return;
				}
				searchFailed++;
				lastSearchFailure = why;
				// Only an outage-shaped failure feeds the alarm: nothing answered, a 5xx,
				// a 408, or a zone rule blocking the request. A reachable registry
				// answering a definitive 4xx (400/404/410) about the handle itself is a
				// degraded run, not an unreachable registry, and the alarm's wording says
				// "couldn't reach".
				if (httpStatus === undefined || httpStatus >= 500 || httpStatus === 408 || mitigated)
					searchOutages++;
			}
		});
		// A handle search ranks candidates by similarity — it does NOT prove identity.
		// Trusting matches[0] blindly let a same-string handle under a DIFFERENT platform
		// (e.g. a Twitter URL pasted into a registry artist's Instagram field, indexed as
		// an instagram handle "twitter.com") link a fork's artist to an unrelated registry
		// entry. Only stamp a candidate that shares a normalized handle on the SAME platform
		// as this local artist; if none does, leave it unlinked rather than guess.
		const match = matches.find((m) => handlesOverlap(a, m.socials));
		if (!match) continue;
		// Don't link two local rows to the same registry artist (only one would
		// ever refresh). The unique index on global_id also enforces this.
		const already = await db
			.select({ id: artists.id })
			.from(artists)
			.where(eq(artists.globalId, match.globalId))
			.get();
		if (already) continue;
		await db
			.update(artists)
			.set({
				globalId: match.globalId,
				registryVersion: match.version,
				registrySyncedAt: new Date().toISOString()
			})
			.where(eq(artists.id, a.id));
		linked++;
	}

	// Fail loud, but only after the work above persisted: /api/cron/sync-artists records
	// a failed job run for the background-jobs panel and returns non-2xx, and the admin
	// "Sync now" action turns this into a form error. Only 401/403 gets here (see
	// isFatalRefusal) — a rate-limit must not fail an otherwise healthy run.
	if (refusal && isFatalRefusal(refusal.httpStatus)) {
		throw new RegistryRefusalError(refusal.httpStatus, refusal.error, refusal.opaque === true);
	}
	// Same reasoning for the backfill: one failed search is noise, but a run in which
	// EVERY search failed did nothing and must not read as a healthy "linked 0". (When
	// a zone bot rule started challenging Worker fetches, this path ran empty for
	// days with a green job.) Two rules keep this from crying wolf: a run needs a
	// meaningful sample before "all of them failed" means anything — one unlinked
	// artist and one timeout is not an outage — and rate limits never count toward
	// searchFailed at all (see the onFail hook above), so a fleet-wide 429 leaves the
	// run degraded rather than red.
	if (scanned >= 3 && searchOutages === scanned) {
		throw new RegistrySearchError(searchFailed, lastSearchFailure ?? 'no response');
	}

	return {
		refreshed,
		linked,
		scanned,
		searchFailed,
		rateLimited,
		deltaFailed,
		lastSearchFailure,
		lastRateLimit,
		lastDeltaFailure
	};
}
