import { json } from '@sveltejs/kit';
import { getDb, type Database } from '$lib/server/db';
import { artists } from '$lib/server/db/schema';
import { getRawSetting, setRawSetting } from '$lib/server/settings';
import { DID_PATTERN } from '$lib/server/skyseek';
import { withTimeout } from '$lib/server/timeout';
import { isRegistryEnabled, registrySearch, resolveRegistryEnv, toRegResults } from '$lib/server/registry';
import {
	REFURRER_KEY_REFUSED_SETTING,
	askRefurrer,
	refurrerPostId,
	resolveRefurrerKey,
	type RefurrerResult
} from '$lib/server/refurrer';
import {
	decideIdentity,
	personLinks,
	registryQueries,
	sortRegistryHits,
	usablePeople
} from '$lib/server/artist-identity';
import { refurrerCreditsArtist, type IdentityAnswer, type IdentityRequest } from '$lib/artist-identity';
import type { LookupSite } from '$lib/artist-lookup';
import type { RegResult } from '$lib/registry-search';
import type { RequestHandler } from './$types';

// POST /api/admin/artist-identity  (admin-only via hooks)
//
// Who drew a post that "Look up artist" matched, once the site's own artist list
// had no answer (SONA-244). The browser sends the post's site and ID and the
// handles on it, never the image. Each click asks once: nothing here retries, and
// nothing calls it in the background.
//
// The shared registry comes first. ReFurrer is asked only when no registry artist
// holds the account behind the post, and only with a saved key. A service that
// fails is reported in the body of a 200, because the other one's answer still
// stands and the matches on screen aren't wrong. A 400 is a request this page
// never sends.

const SITES: readonly LookupSite[] = ['FurAffinity', 'Weasyl', 'e621', 'Twitter', 'Bluesky'];
const MAX_HANDLES = 20;
const MAX_HANDLE_LENGTH = 253;
/** For the first registry searches, through reading their answers: the registry
 * client's 5 s covers only the wait for the headers. */
const FIRST_SEARCH_MS = 5000;
/** For the last registry search. The first may take 5 s and ReFurrer its own 5 s,
 * and the panel stops waiting for this endpoint at 15 s. */
const PERSON_SEARCH_MS = 3000;

function parseRequest(raw: unknown): { post: IdentityRequest; postId: string } | null {
	if (!raw || typeof raw !== 'object') return null;
	const { site: rawSite, siteId, handles, creditedDids } = raw as Record<string, unknown>;
	const site = SITES.find((s) => s === rawSite);
	if (!site || typeof siteId !== 'string' || !Array.isArray(handles)) return null;
	const postId = refurrerPostId(site, siteId);
	if (!postId) return null;
	if (!handles.every((h): h is string => typeof h === 'string' && h.length <= MAX_HANDLE_LENGTH)) return null;
	const post: IdentityRequest = {
		site,
		siteId,
		handles: handles.map((h) => h.trim()).filter(Boolean).slice(0, MAX_HANDLES)
	};
	if (creditedDids !== undefined) {
		// One credited account only. For several, the panel asks which of them it is.
		if (site !== 'Bluesky' || !Array.isArray(creditedDids) || creditedDids.length !== 1) return null;
		if (typeof creditedDids[0] !== 'string' || !DID_PATTERN.test(creditedDids[0])) return null;
		post.creditedDids = [creditedDids[0]];
	}
	return { post, postId };
}

/** Best effort: the answer is worth more than the note Settings shows. */
async function noteKeyState(db: Database, result: RefurrerResult): Promise<void> {
	try {
		if (!result.ok) {
			if (result.reason === 'key_refused') {
				await setRawSetting(db, REFURRER_KEY_REFUSED_SETTING, new Date().toISOString());
			}
		} else if (await getRawSetting(db, REFURRER_KEY_REFUSED_SETTING)) {
			await setRawSetting(db, REFURRER_KEY_REFUSED_SETTING, '');
		}
	} catch (e) {
		console.warn(
			'artist-identity: the ReFurrer key state was not saved',
			e instanceof Error ? e.message : 'non-Error value'
		);
	}
}

export const POST: RequestHandler = async ({ request, platform }) => {
	const parsed = parseRequest(await request.json().catch(() => null));
	if (!parsed) return json({ error: 'invalid_request' }, { status: 400 });
	const { post, postId } = parsed;

	const db = getDb(platform!.env.DB);
	const [renv, key, rows] = await Promise.all([
		resolveRegistryEnv(db, platform!.env),
		resolveRefurrerKey(db),
		db.select().from(artists)
	]);

	const registryOn = isRegistryEnabled(renv);
	let registryFailed = false;
	const onFail = () => {
		registryFailed = true;
	};
	const search = async (
		params: Array<{ handle: string } | { q: string }>,
		onFail: () => void
	): Promise<RegResult[]> => {
		if (!registryOn) return [];
		try {
			const found = await Promise.all(params.map((p) => registrySearch(renv, p, { onFail })));
			return found.flatMap((results) => toRegResults(results));
		} catch {
			// A 200 that isn't the shape the registry answers with.
			onFail();
			return [];
		}
	};

	const { links, names } = registryQueries(post);
	// A registry that stalls partway through an answer counts as failed, so ReFurrer
	// is still asked.
	const firstSearch = async (params: Array<{ handle: string } | { q: string }>) => {
		const hits = await withTimeout(search(params, onFail), FIRST_SEARCH_MS, null);
		if (!hits) onFail();
		return hits ?? [];
	};
	const [byLink, byName] = await Promise.all([
		firstSearch(links.map((handle) => ({ handle }))),
		firstSearch(names.map((q) => ({ q })))
	]);
	const { match, candidates } = sortRegistryHits(post, byLink, byName);

	// The owner's own post is never sent: ReFurrer would name the owner, and the
	// account the post credits is already known.
	let result: RefurrerResult | null = null;
	if (key && !match && !post.creditedDids) {
		// The global fetch, not the request's: SvelteKit's adds this site's origin to a
		// cross-origin request, and ReFurrer is told only the post.
		result = await askRefurrer(postId, key);
		await noteKeyState(db, result);
		// A word from a fixed list. The answer names other people's accounts.
		if (!result.ok) console.warn('artist-identity: ReFurrer lookup failed', result.reason);
	}

	const people = result?.ok ? usablePeople(result.credits, post) : [];
	/** People whose own accounts the registry didn't answer for. One person's failure
	 * takes nothing from another's answer. */
	const unsearched = new Set<string>();
	const personHits = registryFailed
		? []
		: await Promise.all(
				people.map(async (person) => {
					const onFail = () => unsearched.add(person.id);
					const handles = personLinks(person, post, rows).map((handle) => ({ handle }));
					const hits = await withTimeout(search(handles, onFail), PERSON_SEARCH_MS, null);
					if (!hits) onFail();
					return hits ?? [];
				})
			);

	const finding = decideIdentity({ post, match, candidates, people, personHits: personHits.flat(), rows });
	const settled = finding.kind === 'local' || finding.kind === 'registry';
	// Whether a person is searched for depends on which of their accounts is known or
	// posted, so a failure there shows only where they are offered as somebody new.
	// Anywhere else it would be a clue that an account is an alt.
	const offeredNew =
		finding.kind === 'new'
			? [finding.person]
			: finding.kind === 'choose'
				? finding.choices.flatMap((x) => (x.kind === 'person' ? [x.person] : []))
				: [];
	const failed = !settled && (registryFailed || offeredNew.some((person) => unsearched.has(person.id)));

	const answer: IdentityAnswer = {
		finding,
		// One failed search is enough: the artist it would have found may be the one,
		// so "no match" would be a guess. An artist who is known settles it whatever
		// else failed.
		registry: !registryOn ? 'off' : failed ? 'failed' : 'checked',
		refurrer: !key ? 'off' : !result ? 'not_asked' : result.ok ? 'answered' : result.reason,
		retryAfter: result && !result.ok && result.reason === 'rate_limited' ? result.retryAfter : null,
		credits: refurrerCreditsArtist(post.site)
	};
	return json(answer);
};
