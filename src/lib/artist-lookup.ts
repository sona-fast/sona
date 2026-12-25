// Client-side half of "Look up artist" (SONA-156): the wire shape of
// POST /api/admin/artist-lookup, the state machine the upload and edit panels
// run on, and the pure helpers both pages share.
//
// Deliberately free of any `$lib/server` import. The endpoint's types live in
// `$lib/server/fuzzysearch`, which must never reach a browser bundle, so the
// wire shape is restated here and pinned against the server's version by
// `artist-lookup.test.ts` (a node test may import both).

import * as m from '$lib/paraglide/messages';
import { fetchIdentity } from './artist-identity-client';
import type { IdentityAnswer, IdentityRequest } from './artist-identity';

export type LookupSite = 'FurAffinity' | 'Weasyl' | 'e621' | 'Twitter' | 'Bluesky';
export type LookupRating = 'general' | 'mature' | 'adult';
/** 0 → exact, 1-2 → strong, 3-7 → possible, unknown distance → null. */
export type MatchBand = 'exact' | 'strong' | 'possible' | null;

export interface LookupMatch {
	site: LookupSite;
	siteId: string;
	handles: string[];
	distance: number | null;
	band: MatchBand;
	postedAt: string | null;
	rating: LookupRating | null;
	postUrl: string;
	/** Set on a Bluesky row built from one of the operator's own posts: the
	 * accounts that post credits. `handles` are then theirs, not the poster's. */
	creditedDids?: string[];
	/** Set in the browser only, on a possible match the operator accepted by
	 * clicking the offer it made (see `possibleOffer`). The click is their word
	 * that the post shows the piece, so the row then counts as confident. The
	 * endpoint never sends it. */
	confirmed?: boolean;
}

/** Local artists a single match points at, by its index in `matches`. `pieces`
 * is how many images that artist already has — the ambiguous picker shows it,
 * because two artists can share a name and the count is what tells them apart.
 * Optional: a response from before the endpoint counted them carries none. */
export interface ArtistHit {
	matchIndex: number;
	artists: Array<{
		id: number;
		name: string;
		pieces?: number;
		/** Set only by `withCreatedArtist`: they were found some other way than by the
		 * account behind the post, so nothing may call that account theirs. The
		 * endpoint never sends it. */
		otherAccount?: true;
	}>;
	/** Set only by `withConfirmedPossible`, on a hit it copied onto the accepted
	 * post from another row: the site of that row. The artist is still the one
	 * selected, but the accepted post's account is not one the operator saved.
	 * The endpoint never sends it. */
	copiedFrom?: LookupSite;
}

/** The accounts one row's post credits, by the row's index in `matches`, in the
 * order the post mentions them. `handle` is null where none resolved. */
export interface CreditedAccountsHit {
	matchIndex: number;
	accounts: Array<{
		did: string;
		handle: string | null;
		artists: Array<{ id: number; name: string; pieces?: number }>;
	}>;
}

export interface SourceClash {
	imageId: number;
	title: string;
	isVariant: boolean;
	parentImageId: number | null;
	/** How many variants the piece has. Null when the endpoint found the clash
	 * but could not count them; the panel then shows no number. */
	variantCount: number | null;
	/** The piece the operator is being pointed at, for the thumbnail row. Null
	 * where the row carries none. */
	thumbnailUrl: string | null;
	artistName: string | null;
	/** Pixel size of the piece, for the row's meta line. Null on a row saved
	 * before the columns were filled. */
	width: number | null;
	height: number | null;
}

export interface LookupResponse {
	enabled: boolean;
	matches: LookupMatch[];
	localArtists: ArtistHit[];
	nameMatches: ArtistHit[];
	/** For a row that names several accounts the operator's post credits: each
	 * account with the local artists it points at, so the panel can ask which of
	 * them made the piece. Absent on a response from before the endpoint sent it,
	 * and such a row then offers nobody, as it did. */
	creditedAccounts?: CreditedAccountsHit[];
	sourceClash: SourceClash | null;
	/** The same finding for the post a possible offer would fill from, held
	 * apart because nothing is filled until the operator accepts the offer.
	 * `withConfirmedPossible` moves it into `sourceClash` then. */
	possibleClash?: SourceClash | null;
	/** True when the endpoint read the gallery for that post, so a null
	 * `possibleClash` says the post is free. False when that read failed. Absent
	 * on a response from an endpoint that never checked the post, which reads as
	 * false. The panel makes no offer unless it is true. */
	possibleClashChecked?: boolean;
	/** Whether Skyseek answered, so Bluesky was searched along with the sites
	 * FuzzySearch covers. The no-match sentence reads it, because "nothing
	 * matched" must not name a site nobody looked at, and so does the results
	 * panel, which says when Bluesky was not searched. Optional: a response from
	 * before the endpoint searched Bluesky carries none, and reads as not
	 * searched. */
	blueskySearched?: boolean;
	/** Why FuzzySearch gave no rows, when the answer holds Bluesky posts only.
	 * Null or absent when FuzzySearch answered. The endpoint sends it only beside
	 * at least one Bluesky row: with nothing to show, the failure is the whole
	 * answer and arrives as one. */
	fuzzysearchFailure?: UpstreamFailReason | null;
	/** Why Skyseek gave no rows, when `blueskySearched` is false. Null when
	 * Skyseek answered. Absent on a response from before the endpoint sent it,
	 * which reads as `unavailable`: the one reason a retry can end. */
	skyseekFailure?: SkyseekFailReason | null;
	/** Set in the browser only: who drew the matched post, from a second request
	 * (SONA-244). Absent when nobody was asked or no usable answer came back, and
	 * the result then reads as it does without one. */
	identity?: IdentityAnswer;
}

/** The reasons FuzzySearch itself can fail with, as the endpoint names them.
 * The one list: the types below and the server's own (`LookupFailure`,
 * `SkyseekFailure`) are derived from it. */
const UPSTREAM_FAIL_REASONS = [
	'key_refused',
	'rate_limited',
	'too_large',
	'invalid_image',
	'unavailable'
] as const;
export type UpstreamFailReason = (typeof UPSTREAM_FAIL_REASONS)[number];

/** The reasons Skyseek can fail with, as the endpoint names them. It takes no
 * key, so there is no refusal of one. */
export type SkyseekFailReason = Exclude<UpstreamFailReason, 'key_refused'>;
const SKYSEEK_FAIL_REASONS = UPSTREAM_FAIL_REASONS.filter(
	(r): r is SkyseekFailReason => r !== 'key_refused'
);

/** Why a lookup did not produce matches. `signed_out`, `no_key` and `gone` are
 * this file's own: the admin gate answers an expired session with a plain-text
 * 401, the endpoint answers a removed key with enabled:false, and it answers an
 * image that is no longer in the library with a shaped 404 that names no
 * `error`. None of the three is a FuzzySearch failure, and each carries a
 * different remedy from every one below. */
export type LookupFailReason =
	| UpstreamFailReason
	| 'signed_out'
	| 'no_key'
	| 'gone'
	// Art from a commission entry, which the endpoint refuses before reading it
	// (SONA-236). Nothing was sent, and no retry or key changes that.
	| 'from_commission';

export type LookupState =
	| { kind: 'idle' }
	| { kind: 'searching' }
	| { kind: 'results'; data: LookupResponse }
	// `blueskySearched` is the endpoint's field of that name: the sentence lists
	// the sites that were checked, and Bluesky is on it only when Skyseek answered.
	// `skyseekFailure` is why it did not, null when it did, so the notice and the
	// retry read it the way they do over a result.
	| { kind: 'no_match'; blueskySearched: boolean; skyseekFailure: SkyseekFailReason | null }
	// `sent` records whether the file left the browser, which the reason cannot:
	// too_large and invalid_image each arise both from a gate that runs before
	// anything is forwarded and from FuzzySearch answering 413/400 after the file
	// was sent. The client knows its own refusals; for the rest it reads the
	// endpoint's `forwarded` field, which is the only thing that can tell an
	// endpoint gate apart from FuzzySearch answering the same way.
	| { kind: 'failed'; reason: LookupFailReason; sent: boolean };

/** The cap the endpoint enforces (MAX_REMOTE_BUFFER_BYTES, 10 MiB). Restated
 * here so an oversized file is refused before it is uploaded a second time;
 * `artist-lookup.test.ts` pins the two together. */
export const LOOKUP_MAX_BYTES = 10 * 1024 * 1024;

/** The sites Sona holds an artist column for. A match on any other site can be
 * shown, but never linked to a local artist (SONA-219). Bluesky has a column
 * and is deliberately not here: this list decides whether an unknown poster is
 * offered as a NEW artist with a profile link, and a Bluesky poster is not
 * offered as one at all (see canAddPosterAsArtist). A Bluesky poster the
 * operator already holds is matched by the endpoint through that column. */
const LINKABLE_SITES: readonly LookupSite[] = ['FurAffinity', 'Twitter'];

/** Sites are proper nouns — spelled the same in every locale. */
export function siteLabel(site: LookupSite): string {
	return site;
}

/** How confident a match is, in words. A null distance carries no claim, so it
 * gets no label rather than a hedged one. */
export function bandLabel(band: MatchBand): string | null {
	switch (band) {
		case 'exact':
			return m.admin_lookup_band_exact();
		case 'strong':
			return m.admin_lookup_band_strong();
		case 'possible':
			return m.admin_lookup_band_possible();
		default:
			return null;
	}
}

/**
 * A variant tile's result line, in the two forms it is needed in: the one the
 * eye reads and the one the live region speaks. Both are built from the same
 * parts so they cannot drift, and the separator is added only between two
 * present parts — a match with no distance carries no band, and a dangling
 * middle dot would render as "handle on site · " and be spoken as "dot".
 *
 * A match can name no handle at all (a Twitter post the API returns without
 * one). "{handle} on {site}" promises a poster, so the empty case gets the
 * panel's own "Unknown poster on {site}" rather than something standing in for
 * a name.
 */
export function tileResultText(
	handle: string,
	site: LookupSite,
	band: MatchBand
): { line: string; spoken: string } {
	const result = handle.trim()
		? m.admin_lookup_tile_result({ handle, site: siteLabel(site) })
		: m.admin_lookup_match_unknown({ site: siteLabel(site) });
	const label = bandLabel(band);
	if (!label) return { line: result, spoken: result };
	return {
		line: m.admin_lookup_tile_result_band({ result, band: label }),
		spoken: m.admin_lookup_tile_result_spoken({ result, band: label })
	};
}

export function ratingLabel(rating: LookupRating): string {
	switch (rating) {
		case 'general':
			return m.admin_lookup_rating_general();
		case 'mature':
			return m.admin_lookup_rating_mature();
		case 'adult':
			return m.admin_lookup_rating_adult();
	}
}

/** The outline tag that sits beside the NSFW checkbox. It never changes the
 * checkbox — it reports what the sites said and leaves the call to the
 * operator. `parent` spells the multi-tile shared box, where the rating came
 * from the parent tile rather than from the box's own image. */
export function ratingTag(
	strictest: { rating: LookupRating; sites: LookupSite[] } | null,
	options: { parent?: boolean } = {}
): string | null {
	if (!strictest || strictest.sites.length === 0) return null;
	const params = {
		rating: ratingLabel(strictest.rating),
		sites: strictest.sites.map(siteLabel).join(', ')
	};
	return options.parent ? m.admin_lookup_rating_tag_parent(params) : m.admin_lookup_rating_tag(params);
}

/** Lenient to strict. The one list of ratings anything reads: the two
 * comparators and the endpoint's parse each held a copy, so a new rating had to
 * be added in three places to agree. */
export const RATING_ORDER: readonly LookupRating[] = ['general', 'mature', 'adult'];

/** Whether a match is close enough to act on: exact or strong. The one copy of
 * the rule. A possible match, or one with no distance, is shown and decides
 * nothing: no prefill, no rating, no artist offered.
 *
 * One exception: a possible match on the operator's own post that credits
 * somebody. Bluesky re-encodes what it serves, so the operator's own copy of a
 * piece often comes back a few bits off, and the credit is the operator's own
 * word rather than a guess from who posted the picture. A stranger's post at
 * the same distance still decides nothing, until the operator accepts the
 * offer it makes: `confirmed` is that click (see `possibleOffer`). */
export function isConfident(
	match: Pick<LookupMatch, 'band' | 'creditedDids' | 'confirmed'>
): boolean {
	if (match.band === 'exact' || match.band === 'strong') return true;
	return match.band === 'possible' && (isCredited(match) || match.confirmed === true);
}

/** The strictest rating across the confident matches, with the sites carrying
 * it. The one implementation — `$lib/server/fuzzysearch` re-exports this rather
 * than restating it. Unknown-distance matches are excluded, and so are
 * possible ones other than the operator's own credited post (see
 * `isConfident`): a stranger's loose match must not suggest an NSFW flag. */
export function strictestRating(
	matches: LookupMatch[]
): { rating: LookupRating; sites: LookupSite[] } | null {
	const confident = matches.filter(isConfident);
	let best: LookupRating | null = null;
	for (const match of confident) {
		if (!match.rating) continue;
		if (best === null || RATING_ORDER.indexOf(match.rating) > RATING_ORDER.indexOf(best))
			best = match.rating;
	}
	if (!best) return null;
	const sites: LookupSite[] = [];
	for (const match of confident) {
		if (match.rating === best && !sites.includes(match.site)) sites.push(match.site);
	}
	return { rating: best, sites };
}

/** The match the form is filled from: the closest confident one. The endpoint
 * already sorted by distance then site, so the first qualifier is the best.
 * A confident Bluesky row only wins when no other site has one: Skyseek finds
 * whoever posted the picture, often a commissioner or a reposter, so a closer
 * Bluesky row must not displace a FuzzySearch match that names the artist.
 * Re-exported by `$lib/server/fuzzysearch`; this is the only copy. */
export function pickPrefillMatch(matches: LookupMatch[]): LookupMatch | null {
	const confident = matches.filter(isConfident);
	return (
		confident.find((x) => x.site !== 'Bluesky') ??
		// Among Bluesky rows, the account the operator credited in their own post
		// comes before anyone who posted the piece, however close their copy.
		confident.find(isCredited) ??
		confident[0] ??
		null
	);
}

/** `<input type="date">` wants a bare calendar day. A timestamp that isn't one
 * comes back null rather than as a date the operator would have to correct.
 * A day that doesn't exist rolls over instead of failing to parse — Feb 30
 * becomes March 2 in a common year — so the parsed day is compared back to the matched one,
 * and a rollover comes back null rather than as a value the date input
 * would reject after the status line claimed it was filled. */
export function postDateToInput(iso: string | null | undefined): string | null {
	if (!iso) return null;
	const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso.trim());
	if (!match) return null;
	const parsed = new Date(match[1] + 'T00:00:00Z');
	if (Number.isNaN(parsed.getTime())) return null;
	return parsed.toISOString().slice(0, 10) === match[1] ? match[1] : null;
}

/** The first handle a match names, without its '@'. An entry that names
 * nobody, such as a bare '@', is skipped, the same rule the offer to add the
 * poster reads (`usableHandle`): otherwise the account offered before the click
 * has no handle once the offer is accepted, and the result reads as naming
 * nobody. */
export function matchHandle(match: LookupMatch | null): string {
	return match ? usableHandle(match) : '';
}

/** Every handle a match names, for the "{handles} on {site}" line. */
export function matchHandles(match: LookupMatch): string {
	return match.handles
		.map((h) => h.trim().replace(/^@+/, ''))
		.filter(Boolean)
		.join(', ');
}

/** The artist column a new-artist seed's profile link goes in. FurAffinity is
 * the fallback the forms always had: the sites with no column carry no link. */
export function seedColumn(site: LookupSite): 'twitter' | 'bluesky' | 'furaffinity' {
	if (site === 'Twitter') return 'twitter';
	return site === 'Bluesky' ? 'bluesky' : 'furaffinity';
}

/** Canonical profile URL for a handle, for the sites Sona holds a column for.
 * `$lib/server/fuzzysearch` re-exports this as `handleProfileUrl`, so the
 * new-artist prefill offers the same link the endpoint matched on. The handle
 * is third-party text, so it is percent-encoded: a slash or a '?' in it would
 * otherwise re-point the URL at another page. Weasyl and e621 have no column
 * yet (SONA-219) and resolve to null. */
export function profileUrlFor(site: LookupSite, handle: string): string | null {
	const clean = handle.trim().replace(/^@+/, '');
	if (!clean) return null;
	const safe = encodeURIComponent(clean);
	if (site === 'FurAffinity') return `https://www.furaffinity.net/user/${safe}/`;
	if (site === 'Twitter') return `https://twitter.com/${safe}`;
	if (site === 'Bluesky') return `https://bsky.app/profile/${safe}`;
	return null;
}

export interface ArtistChoice {
	id: number;
	name: string;
	site: LookupSite;
	/** How many pieces this artist already has, when the endpoint counted them. */
	pieces?: number;
}

/**
 * Local artists any confident match points at, deduplicated by id. Union rather
 * than the prefill match alone: two sites can name two different artists Sona
 * already holds, and hiding the second one would silently pick for the operator.
 * A confident Bluesky row counts like any other, so a Bluesky poster and a
 * FurAffinity poster who are two different local artists come out as two
 * candidates, and the operator picks.
 *
 * A row that names several accounts the operator's post credits is left out:
 * the artists it points at are offered through `creditedPicks`, and counted
 * here the first of them would be offered as the one artist the result names.
 */
export function candidateArtists(data: LookupResponse): ArtistChoice[] {
	const seen = new Map<number, ArtistChoice>();
	data.matches.forEach((match, index) => {
		if (!isConfident(match) || creditsSeveral(match)) return;
		const hit = data.localArtists.find((h) => h.matchIndex === index);
		for (const artist of hit?.artists ?? []) {
			if (!seen.has(artist.id)) seen.set(artist.id, { ...artist, site: match.site });
		}
	});
	return [...seen.values()];
}

/**
 * The confident match whose local-artist hit produced this candidate. The
 * candidates are unioned across every confident match, so the match that named
 * one of them is not necessarily the prefill match — and a line that pairs the
 * prefill match's handle with a candidate's name can read "alice is already in
 * your list as Bob". Null when no hit names the artist.
 */
export function matchForArtist(data: LookupResponse, artistId: number): LookupMatch | null {
	return (
		data.matches.find((match, index) => {
			if (!isConfident(match) || creditsSeveral(match)) return false;
			const hit = data.localArtists.find((h) => h.matchIndex === index);
			return (hit?.artists ?? []).some((a) => a.id === artistId);
		}) ?? null
	);
}

/**
 * The "already in your artist list" line for the one local artist a result
 * names. The handle is the one on the match that named that artist, which is
 * not always the prefill match. A Bluesky match can name a local artist by DID
 * with no handle resolved, and then the line names only the artist: any other
 * row's handle belongs to another account. A row with several handles names
 * only the artist too: the hit does not say which handle matched. An accepted
 * possible post whose hit was copied from another row says neither: that
 * post's poster is not the saved account, so the line names the site the
 * artist was saved through (see `possibleExistingText`, the same line before
 * the offer is accepted). An artist saved from an answer that rests on another
 * account of theirs is only said to be in the list.
 */
export function existingArtistText(
	data: LookupResponse,
	artist: { id: number; name: string }
): string {
	const named = matchForArtist(data, artist.id);
	const index = named ? data.matches.indexOf(named) : -1;
	const hit = data.localArtists.find((h) => h.matchIndex === index);
	if (foundByOtherAccount(hit, artist.id)) return m.admin_lookup_existing_name_only({ name: artist.name });
	const copiedFrom = hit?.copiedFrom;
	if (copiedFrom) return m.admin_lookup_existing_other_site({ name: artist.name, site: copiedFrom });
	const handle = named && named.handles.length > 1 ? '' : matchHandle(named);
	return handle
		? m.admin_lookup_existing({ handle, name: artist.name })
		: m.admin_lookup_existing_no_handle({ name: artist.name });
}

/** Whether a hit's artist was found some other way than by the post's account. */
function foundByOtherAccount(hit: ArtistHit | undefined, artistId: number): boolean {
	return hit?.artists.some((a) => a.id === artistId && a.otherAccount) ?? false;
}

/**
 * The same line for a possible offer's artist. The offered post's poster is
 * called a saved artist only when that post's own row points at the artist.
 * `possibleOfferPick` can take the artist from another site's row, and then
 * the line names that site instead: a Twitter post offered beside a
 * FurAffinity row that names the artist says the artist is in the list through
 * their FurAffinity account, not that the Twitter poster is.
 */
export function possibleExistingText(
	data: LookupResponse,
	offer: { match: LookupMatch; artist: { id: number; name: string; site: LookupSite } }
): string {
	const index = data.matches.indexOf(offer.match);
	const own = data.localArtists
		.find((h) => h.matchIndex === index)
		?.artists.some((a) => a.id === offer.artist.id);
	if (!own) return m.admin_lookup_existing_other_site({ name: offer.artist.name, site: offer.artist.site });
	const handle = offer.match.handles.length === 1 ? matchHandle(offer.match) : '';
	return handle
		? m.admin_lookup_existing({ handle, name: offer.artist.name })
		: m.admin_lookup_existing_no_handle({ name: offer.artist.name });
}

/**
 * The match behind a variant tile's "different artist" warning: its result
 * names a local artist, none of them the shared selection `sharedId`. Returns
 * the match whose hit triggered it, because that is the poster the line names,
 * and the candidates are unioned across matches, so it is not necessarily the
 * prefill match. Null when `sharedId` is 0 (nothing selected) or nothing
 * differs.
 */
export function differentArtistMatch(data: LookupResponse, sharedId: number): LookupMatch | null {
	if (!sharedId) return null;
	const own = candidateArtists(data);
	if (own.length === 0 || own.some((a) => a.id === sharedId)) return null;
	// The first candidate comes from the first confident match with a hit, so
	// this is that match.
	return matchForArtist(data, own[0].id);
}

/** That warning's line. It names the poster, except where the artist was found some
 * other way than by the poster's account: then it names the artist alone. */
export function differentArtistLine(data: LookupResponse, match: LookupMatch): string {
	const hit = data.localArtists.find((h) => h.matchIndex === data.matches.indexOf(match));
	const [artist] = hit?.artists ?? [];
	if (artist && foundByOtherAccount(hit, artist.id)) return m.admin_lookup_tile_different_name({ name: artist.name });
	const handle = matchHandle(match);
	const site = siteLabel(match.site);
	return handle ? m.admin_lookup_tile_different({ handle, site }) : m.admin_lookup_tile_different_unknown({ site });
}

/** The artists a name (not a handle) collision turned up for the prefill match.
 * Weaker evidence, so it prompts rather than links. */
export function nameMatchArtists(data: LookupResponse): Array<{ id: number; name: string }> {
	const match = pickPrefillMatch(data.matches);
	if (!match) return [];
	return nameMatchesAt(data, match);
}

/** The artists a name collision turned up for one row, read by its index. */
function nameMatchesAt(data: LookupResponse, match: LookupMatch): Array<{ id: number; name: string }> {
	const index = data.matches.indexOf(match);
	return data.nameMatches.find((h) => h.matchIndex === index)?.artists ?? [];
}

/**
 * Whether an unlinked match's poster may be offered as a new artist. Not on
 * Bluesky: Skyseek finds whoever POSTED the picture, and on Bluesky that is as
 * often the person who commissioned it, or someone reposting it, as the artist.
 * Weasyl and e621 name the artist in the match itself, so their offer stands.
 * A Bluesky poster already in the artist list is still offered, as the
 * 'existing' outcome or as one of the 'ambiguous' picks when another site names
 * a different local artist. The operator vouched for that account when they
 * saved it. An account the operator credited in their own post of the piece is
 * offered too: the credit is theirs, and names the artist the way a Weasyl
 * match does.
 */
export function canAddPosterAsArtist(match: Pick<LookupMatch, 'site' | 'creditedDids'>): boolean {
	return match.site !== 'Bluesky' || isCredited(match);
}

/** Which sentence names a row: the accounts the operator mentioned in their own
 * post, with or without a handle to show, the poster, or nobody. */
export function matchWhoKind(
	match: LookupMatch
): 'mentioned' | 'mentioned_unnamed' | 'poster' | 'unknown' {
	const named = matchHandles(match) !== '';
	if (isCredited(match)) return named ? 'mentioned' : 'mentioned_unnamed';
	return named ? 'poster' : 'unknown';
}

/** Whether a row names the accounts the operator credited in their own post of
 * the piece, where every other Bluesky row names whoever posted it. */
export function isCredited(match: Pick<LookupMatch, 'creditedDids'>): boolean {
	return (match.creditedDids?.length ?? 0) > 0;
}

/** Whether a row names more than one credited account. Such a row never says
 * which of them made the piece, so nothing reads its first handle as the
 * artist: the operator picks. */
export function creditsSeveral(match: Pick<LookupMatch, 'creditedDids'>): boolean {
	return (match.creditedDids?.length ?? 0) > 1;
}

/** One answer to "which of the accounts your post mentions made this piece":
 * an artist already in the list, or an account to add as a new one. */
export type CreditedPick =
	| {
			kind: 'artist';
			key: string;
			id: number;
			name: string;
			pieces?: number;
			handle: string | null;
			/** Set on an artist another row names, which the post did not credit. */
			outside?: true;
	  }
	| { kind: 'new'; key: string; handle: string };

/**
 * The picks for a result whose prefill match names several credited accounts,
 * in the order the post mentions them. An account that points at local artists
 * gives one pick for each; one that points at none gives a pick to add it,
 * when its handle resolved. Local artists the other confident rows name follow,
 * so a pick list never hides an artist the result found. Empty when the
 * prefill match is any other kind of row.
 */
export function creditedPicks(data: LookupResponse): CreditedPick[] {
	const match = pickPrefillMatch(data.matches);
	if (!match || !creditsSeveral(match)) return [];
	const index = data.matches.indexOf(match);
	const accounts = data.creditedAccounts?.find((h) => h.matchIndex === index)?.accounts ?? [];
	const picks: CreditedPick[] = [];
	const seen = new Set<number>();
	for (const account of accounts) {
		const handle = account.handle?.trim().replace(/^@+/, '') || null;
		for (const artist of account.artists) {
			if (seen.has(artist.id)) continue;
			seen.add(artist.id);
			picks.push({ kind: 'artist', key: `artist:${artist.id}`, ...artist, handle });
		}
		if (account.artists.length === 0 && handle) {
			picks.push({ kind: 'new', key: `new:${handle.toLowerCase()}`, handle });
		}
	}
	for (const artist of candidateArtists(data)) {
		if (seen.has(artist.id)) continue;
		seen.add(artist.id);
		picks.push({
			kind: 'artist',
			key: `artist:${artist.id}`,
			id: artist.id,
			name: artist.name,
			pieces: artist.pieces,
			handle: null,
			outside: true
		});
	}
	return picks;
}

/** The pick a credited list opens on: the one credited account already in the
 * artist list, when exactly one is. An artist another row names is a choice and
 * never the default: the post did not credit them. Anything else is the
 * operator's to choose. */
export function defaultCreditedPick(picks: CreditedPick[]): string {
	const known = picks.filter((pick) => pick.kind === 'artist' && !pick.outside);
	return known.length === 1 ? known[0].key : '';
}

/**
 * The artist the upload page selects without a click, or null when the choice
 * is the operator's. One artist has to be the whole answer:
 *
 * - the 'existing' outcome, where every confident row that names a local artist
 *   names the same one, or
 * - the 'credited' outcome, when exactly one of the accounts the post mentions
 *   is in the artist list and no other row names a different local artist.
 *
 * Never while two sites name different accounts: that warning asks the operator
 * to look at both posts first. A source clash changes nothing here: the piece
 * is already in the gallery, and the post still names who made it, whether the
 * upload becomes a variant or a piece of its own.
 */
export function autoSelectArtist(data: LookupResponse): { id: number; name: string } | null {
	if (differingAccounts(data)) return null;
	const artist = namedArtist(data);
	// Two of the operator's posts can come back together. A row that credits
	// several accounts is left out of the candidates, so the artists it points
	// at are checked here: when one of them is somebody else, the result names
	// two artists and the choice is the operator's.
	if (!artist || severalCreditAnother(data, artist.id)) return null;
	return artist;
}

/** The one artist the outcome names, before the rows that credit several
 * accounts are checked against it. */
function namedArtist(data: LookupResponse): { id: number; name: string } | null {
	const outcome = resolveOutcome(data);
	if (outcome === 'existing') {
		const [artist] = candidateArtists(data);
		return artist ? { id: artist.id, name: artist.name } : null;
	}
	if (outcome !== 'credited') return null;
	const picks = creditedPicks(data);
	if (picks.some((pick) => pick.kind === 'artist' && pick.outside)) return null;
	const defaultKey = defaultCreditedPick(picks);
	const pick = picks.find((p) => p.key === defaultKey);
	return pick?.kind === 'artist' ? { id: pick.id, name: pick.name } : null;
}

/** Whether a confident row that credits several accounts points at a local
 * artist other than this one. */
function severalCreditAnother(data: LookupResponse, artistId: number): boolean {
	return (data.creditedAccounts ?? []).some((hit) => {
		const match = data.matches[hit.matchIndex];
		if (!match || !isConfident(match) || !creditsSeveral(match)) return false;
		return hit.accounts.some((account) => account.artists.some((a) => a.id !== artistId));
	});
}

/** A possible row that names somebody and is still only a lead. A Bluesky row
 * with no handle resolved names the local artist its DID points at, as a
 * confident one does (see `differingAccounts`). */
function namesPossibleAccount(match: LookupMatch, hasHit: boolean): boolean {
	return match.band === 'possible' && !isConfident(match) && (looseHandles(match).length > 0 || hasHit);
}

/** Whether the row at this index points at a local artist. */
function hitAt(localArtists: ArtistHit[], index: number): boolean {
	return Boolean(localArtists.find((h) => h.matchIndex === index)?.artists.length);
}

/** A handle as one site spells it, for telling that site's accounts apart:
 * only the case and a leading '@' are dropped. */
function siteHandles(match: LookupMatch): string[] {
	return match.handles
		.filter((h) => looseHandle(match.site, h))
		.map((h) => h.trim().replace(/^@+/, '').toLowerCase());
}

/** Whether each row carries one handle at most and points at the same one local
 * artist: two spellings the operator already saved as one person. */
function oneSavedArtist(rows: LookupMatch[], matches: LookupMatch[], localArtists: ArtistHit[]): boolean {
	const ids = new Set<number>();
	for (const x of rows) {
		if (x.handles.length > 1) return false;
		const artists = localArtists.find((h) => h.matchIndex === matches.indexOf(x))?.artists ?? [];
		if (artists.length !== 1) return false;
		ids.add(artists[0].id);
	}
	return ids.size === 1;
}

/**
 * The post a possible offer is about, or null when the possible rows offer
 * nobody. They offer somebody only when nothing better does and they agree:
 *
 * - no row is confident. A confident row from any site decides the result, and
 *   the possible rows beside it stay a list to look at.
 * - the possible rows that name anybody name one account between them, read
 *   the way `differingAccounts` reads two sites' spellings of one person. A row
 *   with two handles, or two rows with different ones, is a choice this offer
 *   does not ask for, unless each of those rows points at the same one local
 *   artist: the operator saved both accounts as that person, as
 *   `differingAccounts` reads it too. Within one site the handles are compared as that site
 *   spells them: Twitter tells "sample_artist" and "sampleartist" apart.
 * - those rows hold one post per site. Two posts on one site, by one account
 *   or two, leave the operator unable to tell which post the offer fills
 *   from, so they stay a list. On the offered post's own site that counts
 *   every row the panel lists, a post that names nobody too.
 * - a Bluesky row with no handle is that account only through its DID or the
 *   local artist it names: beside a row from another site that names no local
 *   artist, there is nothing to tell whether the two are one person.
 *
 * The row returned is the one the form would fill from once the offer is
 * accepted, picked the way `pickPrefillMatch` picks among confident rows.
 */
export function possibleOfferMatch(matches: LookupMatch[], localArtists: ArtistHit[]): LookupMatch | null {
	if (matches.some(isConfident)) return null;
	const named = matches.filter((x, index) => namesPossibleAccount(x, hitAt(localArtists, index)));
	if (named.length === 0) return null;
	if (new Set(named.flatMap(looseHandles)).size > 1 && !oneSavedArtist(named, matches, localArtists)) return null;
	for (const site of new Set(named.map((x) => x.site))) {
		const rows = named.filter((x) => x.site === site);
		if (new Set(rows.map((x) => x.siteId)).size > 1) return null;
		if (site === 'Bluesky') continue;
		if (new Set(rows.flatMap(siteHandles)).size > 1) return null;
	}
	if (named.some((x) => looseHandles(x).length === 0)) {
		const tied = (x: LookupMatch) => x.site === 'Bluesky' || hitAt(localArtists, matches.indexOf(x));
		if (!named.every(tied)) return null;
	}
	const offered = named.find((x) => x.site !== 'Bluesky') ?? named[0];
	const onSite = matches.filter((x) => x.site === offered.site);
	if (new Set(onSite.map((x) => x.siteId)).size > 1) return null;
	return offered;
}

/** What the panel offers from a possible match on somebody else's post: the
 * one artist in the list that account is, or the account as a new artist.
 * `nameMatches` are the artists whose name matches the handle it would add,
 * which the panel asks about the way the confident 'new' outcome does. */
export interface PossibleOffer {
	match: LookupMatch;
	artist: ArtistChoice | null;
	seed: { handle: string; site: LookupSite; linkable: boolean } | null;
	nameMatches: Array<{ id: number; name: string }>;
}

/**
 * Who a possible offer is for: the one local artist the account is, or the
 * poster's handle to add as a new artist. Null when the panel offers nobody:
 * no possible row, an account that is two artists in the list, or an unknown
 * poster `canAddPosterAsArtist` refuses. The endpoint reads it too, so it looks
 * for a clash on the possible post only when there is an offer to accept.
 *
 * `match` is always the `possibleOfferMatch` row, the post the form fills from
 * once the offer is accepted, so the offer, the clash check and the fill are
 * about one post. The artist can come from another row that names the account.
 */
export function possibleOfferPick(
	matches: LookupMatch[],
	localArtists: ArtistHit[]
):
	| { match: LookupMatch; artist: ArtistChoice }
	| { match: LookupMatch; artist: null; handle: string }
	| null {
	const match = possibleOfferMatch(matches, localArtists);
	if (!match) return null;
	const artists = new Map<number, ArtistChoice>();
	matches.forEach((x, index) => {
		if (!namesPossibleAccount(x, hitAt(localArtists, index))) return;
		const hit = localArtists.find((h) => h.matchIndex === index);
		for (const artist of hit?.artists ?? []) {
			if (!artists.has(artist.id)) artists.set(artist.id, { ...artist, site: x.site });
		}
	});
	if (artists.size > 1) return null;
	const [known] = artists.values();
	if (known) return { match, artist: known };
	if (!canAddPosterAsArtist(match)) return null;
	const handle = usableHandle(match);
	if (!handle) return null;
	return { match, artist: null, handle };
}

/**
 * The offer a result with no confident row still makes (see
 * `possibleOfferMatch`). Nothing is selected or filled for it: the button is
 * the whole of it until the operator clicks, and `withConfirmedPossible` is
 * what the click does.
 *
 * An account that is two artists in the list offers nobody, because choosing
 * between them needs a pick list. An unknown Bluesky poster offers nobody
 * either, on any band (see `canAddPosterAsArtist`). Nor does a post the
 * endpoint could not check against the gallery: accepting it could point two
 * pieces at one post.
 */
export function possibleOffer(data: LookupResponse): PossibleOffer | null {
	if (data.possibleClashChecked !== true) return null;
	const pick = possibleOfferPick(data.matches, data.localArtists);
	if (!pick) return null;
	if (pick.artist) return { match: pick.match, artist: pick.artist, seed: null, nameMatches: [] };
	const { match, handle } = pick;
	const linkable = LINKABLE_SITES.includes(match.site);
	// Read by the row's own index: `nameMatchArtists` goes through the prefill
	// match, and a possible row is not one until the operator accepts it. Only
	// where the seed is linkable, as the confident 'unlinked' outcome asks nothing.
	const nameMatches = linkable ? nameMatchesAt(data, match) : [];
	return { match, artist: null, seed: { handle, site: match.site, linkable }, nameMatches };
}

/** Whether `possibleOffer` makes no offer only because the endpoint did not
 * check the post against the gallery. The panel then says so and offers Try
 * again, where it would otherwise hide the offer without a word. */
export function possibleOfferUnchecked(data: LookupResponse): boolean {
	return data.possibleClashChecked !== true && possibleOfferPick(data.matches, data.localArtists) !== null;
}

/**
 * The result once the operator has accepted its possible offer: the post the
 * offer named counts as confident from here on, so the form fills from it and
 * the panel reads it like any other result. Only that post: another post by
 * the same account is still a lead, and its rating says nothing about this
 * piece. When the artist was named on another row, the hit is recorded on the
 * accepted post too, so the result still names that artist, and marked with
 * the site it came from, so the "already in your artist list" line does not
 * claim that post's account is saved (see `existingArtistText`). A clash the
 * endpoint found on that post applies now too. Returns the same object when
 * there is no offer to accept, read by the same rule `possibleOffer` uses.
 */
export function withConfirmedPossible(data: LookupResponse): LookupResponse {
	if (data.possibleClashChecked !== true) return data;
	const pick = possibleOfferPick(data.matches, data.localArtists);
	if (!pick) return data;
	const index = data.matches.indexOf(pick.match);
	const localArtists =
		pick.artist && !hitAt(data.localArtists, index)
			? [
					...data.localArtists.filter((h) => h.matchIndex !== index),
					{
						matchIndex: index,
						artists: [{ id: pick.artist.id, name: pick.artist.name, pieces: pick.artist.pieces }],
						copiedFrom: pick.artist.site
					}
				]
			: data.localArtists;
	return {
		...data,
		matches: data.matches.map((x, i) => (i === index ? { ...x, confirmed: true } : x)),
		localArtists,
		sourceClash: data.possibleClash ?? data.sourceClash
	};
}

export type LookupOutcome = 'existing' | 'ambiguous' | 'credited' | 'new' | 'unlinked' | 'none';

/** What the panel offers the operator, given what came back. */
export function resolveOutcome(data: LookupResponse): LookupOutcome {
	const match = pickPrefillMatch(data.matches);
	if (!match) return 'none';
	// Several credited accounts: the operator says which one made the piece.
	// Before the candidates, because the row's first handle is not the artist's
	// any more than its second is.
	if (creditsSeveral(match)) return creditedPicks(data).length > 0 ? 'credited' : 'none';
	const candidates = candidateArtists(data);
	if (candidates.length >= 2) return 'ambiguous';
	if (candidates.length === 1) return 'existing';
	// A match that names no poster is nothing to add: "{handle} isn't in your
	// artist list yet" and "Add {handle} as a new artist" would both interpolate
	// an empty handle. The result row already says "Unknown poster on {site}".
	// Checked here rather than above, because the candidates are unioned across
	// every confident match — a handle-less prefill match can sit above one that
	// does name a local artist, and that offer is still good.
	if (!matchHandle(match)) return 'none';
	// A credited account is offered with its Bluesky profile link: the operator
	// named it as the artist themselves, and Sona holds a column for the link.
	return LINKABLE_SITES.includes(match.site) || isCredited(match) ? 'new' : 'unlinked';
}

/**
 * The result as it stands once the operator has created an artist from it. The
 * new artist is recorded as a local hit on the prefill match — the one whose
 * handle seeded the dialog — which is what moves the outcome from 'new' to
 * 'existing'.
 *
 * Without it the panel keeps offering "Add {handle} as a new artist" for an
 * artist that now exists, and the second click creates a duplicate row:
 * POST /api/artists enforces no name uniqueness on a non-registry create, so
 * nothing downstream refuses it and the operator is left merging two artists by
 * hand. `pieces` is 0 because a just-created artist has none yet.
 *
 * `handle` is the one the dialog was seeded with. Only a row that names several
 * credited accounts reads it.
 *
 * `otherAccount` is for an artist the post's own account didn't lead to: a registry
 * artist found through ReFurrer or picked from "Which one?", or somebody ReFurrer
 * named. Every one of those reads the same, so the words are no clue that the
 * account is an alt.
 */
export function withCreatedArtist(
	data: LookupResponse,
	artist: { id: number; name: string },
	handle = '',
	otherAccount = false
): LookupResponse {
	const prefill = pickPrefillMatch(data.matches);
	if (!prefill) return data;
	const matchIndex = data.matches.indexOf(prefill);
	const hit = { id: artist.id, name: artist.name, pieces: 0, ...(otherAccount ? { otherAccount: true as const } : {}) };
	// A row that names several credited accounts: the artist belongs to the one
	// whose handle seeded the dialog, so its pick turns from "add" to the artist.
	if (creditsSeveral(prefill)) {
		const wanted = handle.trim().replace(/^@+/, '').toLowerCase();
		if (!wanted) return data;
		return {
			...data,
			creditedAccounts: (data.creditedAccounts ?? []).map((h) =>
				h.matchIndex !== matchIndex
					? h
					: {
							...h,
							accounts: h.accounts.map((account) =>
								account.handle?.toLowerCase() !== wanted ||
								account.artists.some((a) => a.id === artist.id)
									? account
									: { ...account, artists: [...account.artists, hit] }
							)
						}
			)
		};
	}
	const existing = data.localArtists.find((h) => h.matchIndex === matchIndex);
	if (!existing) {
		return { ...data, localArtists: [...data.localArtists, { matchIndex, artists: [hit] }] };
	}
	if (existing.artists.some((a) => a.id === artist.id)) return data;
	return {
		...data,
		localArtists: data.localArtists.map((h) =>
			h.matchIndex === matchIndex ? { ...h, artists: [...h.artists, hit] } : h
		)
	};
}

/**
 * The post to ask about, or null when the result needs no answer. Only the post
 * the form fills from, and only when it is a confident match whose artist the
 * site doesn't have. Not asked about:
 *
 * - a post that is already another piece's source: that piece has its artist
 * - a post that credits several accounts: the operator says which one
 * - a poster whose name matches a saved artist: the panel asks about that artist
 */
export function identityRequest(data: LookupResponse): IdentityRequest | null {
	const match = pickPrefillMatch(data.matches);
	if (!match || data.sourceClash || creditsSeveral(match)) return null;
	if (candidateArtists(data).length > 0) return null;
	if (resolveOutcome(data) === 'new' && nameMatchArtists(data).length > 0) return null;
	return {
		site: match.site,
		siteId: match.siteId,
		handles: match.handles,
		// Exactly one, or none: several were ruled out above, and the endpoint
		// refuses an empty list.
		...(isCredited(match) ? { creditedDids: match.creditedDids } : {})
	};
}

/** Whether the registry tied the artist it offers to the account behind the post.
 * Anybody else an answer offers was found some other way. */
export function answeredByAccount(data: LookupResponse): boolean {
	const finding = data.identity?.finding;
	return finding?.kind === 'registry' && finding.via === 'post';
}

/**
 * Who drew the post a result found, from a request of its own: the matches are on
 * the page before this answers, and the image isn't sent. Null when there is
 * nothing to ask or no usable answer came back. The caller checks that the result
 * it asked about is still on the page.
 */
export async function askIdentity(
	data: LookupResponse,
	options: { signal?: AbortSignal; fetchFn?: typeof fetch } = {}
): Promise<IdentityAnswer | null> {
	const post = identityRequest(data);
	return post && fetchIdentity(post, options);
}

/** True when the ambiguity spans sites, which the copy names differently. */
export function isCrossSiteAmbiguity(data: LookupResponse): boolean {
	return new Set(candidateArtists(data).map((c) => c.site)).size > 1;
}

/**
 * A handle reduced to what two sites' spellings of one person tend to share:
 * lowercased, a Bluesky handle cut to its first label (the rest is a domain),
 * and everything but letters and digits dropped. "Kuttoya_Art" on Twitter and
 * "kuttoya-art.bsky.social" on Bluesky both come out as "kuttoyaart". Only for
 * deciding whether to warn, never for linking anybody.
 */
function looseHandle(site: LookupSite, handle: string): string {
	let clean = handle.trim().replace(/^@+/, '').toLowerCase();
	if (site === 'Bluesky') clean = clean.split('.')[0];
	return clean.replace(/[^\p{L}\p{N}]/gu, '');
}

function looseHandles(match: LookupMatch): string[] {
	return match.handles.map((h) => looseHandle(match.site, h)).filter(Boolean);
}

/**
 * Every reading of a match's handles that could be the person's name. A custom
 * Bluesky domain can carry it in any label but the last: "art.kuttoya.com" is
 * "kuttoya" as much as it is "art". Wider than `looseHandles` on purpose, and
 * only for holding back the offer to add a poster as a new artist, where a
 * wrong "same person" costs one manual add and a wrong "different person"
 * makes a duplicate artist. The warning keeps the narrow reading, so a domain
 * label two people share ("alice.github.io" and "github") still warns.
 */
function possibleNames(match: LookupMatch): string[] {
	if (match.site !== 'Bluesky') return looseHandles(match);
	return match.handles.flatMap((h) => {
		const clean = h.trim().replace(/^@+/, '').toLowerCase();
		const labels = clean.split('.');
		const named = clean.endsWith('.bsky.social') || labels.length < 2 ? labels.slice(0, 1) : labels.slice(0, -1);
		return named.map((label) => label.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean);
	});
}

/**
 * Two confident matches, on two different sites, that name different accounts,
 * for the callout that tells the operator to check before picking. Null when
 * the sources agree or there is nothing to compare.
 *
 * Every pair of confident matches on two different sites is compared, not
 * only pairs with one match: a row naming two accounts can agree with each of
 * two others that share nothing with each other. Two matches differ when their
 * handles share nothing once both are reduced by `looseHandle`.
 *
 * `a` is the account the panel's offer is about when it is one of a differing
 * pair: the match behind the one local artist when there is one, else the
 * prefill match, else the first confident match that names anybody. `b` is then
 * the first match that differs from it. When the offer differs from nobody, the
 * pair is the first two matches, in result order, that differ.
 *
 * A match stands for a local artist when it names one, or when it names none
 * but shares a handle with a match that does. Two matches that both stand for
 * local artists never count as differing: outside the 'ambiguous' outcome there
 * is one candidate, so both are that person under two handles, and under it the
 * pick list already asks which of them it is. A match that stands for nobody
 * still differs from the picks, because no pick shows its account. A match with
 * no handle names nobody, so it is never either side, unless it names a local
 * artist: a Bluesky row matched by DID with no handle resolved stands for that
 * artist, and `differingAccountName` names it by the artist.
 */
export function differingAccounts(data: LookupResponse): { a: LookupMatch; b: LookupMatch } | null {
	const candidates = candidateArtists(data);
	const hasHit = (x: LookupMatch) =>
		Boolean(
			data.localArtists
				.find((h) => h.matchIndex === data.matches.indexOf(x))
				?.artists.some((a) => !a.otherAccount)
		);
	// Not a row that names several credited accounts: it claims none of them as
	// the artist, so there is no account of its own to set against another site's.
	const named = data.matches.filter(
		(x) => isConfident(x) && !creditsSeveral(x) && (looseHandles(x).length > 0 || hasHit(x))
	);
	const prefill = pickPrefillMatch(data.matches);
	const offered = candidates.length === 1 ? matchForArtist(data, candidates[0].id) : prefill;
	const anchor = offered && named.includes(offered) ? offered : named[0];
	if (!anchor) return null;
	const shares = (x: LookupMatch, y: LookupMatch) => looseHandles(x).some((h) => looseHandles(y).includes(h));
	const linked = named.filter(hasHit);
	const standsForArtist = (x: LookupMatch) => hasHit(x) || linked.some((y) => shares(x, y));
	const differ = (x: LookupMatch, y: LookupMatch) =>
		x.site !== y.site && !shares(x, y) && !(standsForArtist(x) && standsForArtist(y));
	const b = named.find((x) => differ(anchor, x));
	if (b) return { a: anchor, b };
	for (const [i, x] of named.entries()) {
		const y = named.slice(i + 1).find((other) => differ(x, other));
		if (y) return { a: x, b: y };
	}
	return null;
}

/** The first handle the comparison could read, without its '@'. Not always the
 * first one listed: an entry that is only punctuation names nobody. */
function usableHandle(match: LookupMatch): string {
	const handle = match.handles.find((h) => looseHandle(match.site, h)) ?? '';
	return handle.trim().replace(/^@+/, '');
}

/** How the callout names one side of `differingAccounts`: its handle, or the
 * local artist it names when it has none. */
export function differingAccountName(data: LookupResponse, match: LookupMatch): string {
	const hit = data.localArtists.find((h) => h.matchIndex === data.matches.indexOf(match));
	return usableHandle(match) || (hit?.artists[0]?.name ?? '');
}

/**
 * The second offer beside "Use {name}" when the sources disagree: the 'existing'
 * outcome holds one local artist, the warning is showing, and the prefill match
 * names a different account from that artist's match, on another site whose
 * poster may be added. Compared with the local artist's match directly rather
 * than through the warning's pair, which names only the first account that
 * differs. The operator gets "Add {handle} as a new artist" for it, so the two
 * answers are both one click away and the operator decides. The seed is the
 * one the 'new' outcome's button sends. Null otherwise, and always for a
 * Bluesky poster (see canAddPosterAsArtist).
 */
export function addOtherPosterSeed(
	data: LookupResponse
): { handle: string; site: LookupSite; linkable: boolean } | null {
	if (resolveOutcome(data) !== 'existing') return null;
	if (!differingAccounts(data)) return null;
	const artistId = candidateArtists(data)[0].id;
	// Every confident row that names the artist, not only the first: the artist
	// can be known under one handle on one site and another on the next.
	const artistRows = data.matches.filter((x, index) => {
		if (!isConfident(x)) return false;
		const hits = data.localArtists.find((h) => h.matchIndex === index)?.artists ?? [];
		return hits.some((a) => a.id === artistId);
	});
	const other = pickPrefillMatch(data.matches);
	if (!other || artistRows.includes(other)) return null;
	// The disagreement is between sites: the artist has to be named on a site
	// other than the prefill's, whichever of the artist's rows comes first.
	if (!artistRows.some((x) => x.site !== other.site)) return null;
	if (!canAddPosterAsArtist(other)) return null;
	// A prefill row that names a local artist names the one there is, under
	// another handle; one whose handle reads like that artist's is the same person.
	const hit = data.localArtists.find((h) => h.matchIndex === data.matches.indexOf(other));
	if (hit?.artists.length) return null;
	const mine = artistRows.flatMap(possibleNames);
	if (possibleNames(other).some((h) => mine.includes(h))) return null;
	// The artist on offer already carries this poster's handle as a name: adding
	// the poster would make a second artist of the one the panel just found.
	if (nameMatchArtists(data).some((a) => a.id === artistId)) return null;
	const handle = usableHandle(other);
	if (!handle) return null;
	return {
		handle,
		site: other.site,
		linkable: LINKABLE_SITES.includes(other.site) || isCredited(other)
	};
}

/** What the notice reads: a result's response, or a no-match, which carries
 * the Skyseek half of it. */
type UnansweredInput = Pick<LookupResponse, 'blueskySearched' | 'fuzzysearchFailure' | 'skyseekFailure'>;

/**
 * Which service did not answer, for the notice over a partial result or a
 * no-match. Null when both did. They are never both named: with neither
 * answering there are no rows and the lookup is a failure, not a result.
 */
export function unansweredService(
	data: UnansweredInput
):
	| { service: 'fuzzysearch'; reason: UpstreamFailReason }
	| { service: 'skyseek'; reason: SkyseekFailReason }
	| null {
	if (data.fuzzysearchFailure) return { service: 'fuzzysearch', reason: data.fuzzysearchFailure };
	if (data.blueskySearched === true) return null;
	return { service: 'skyseek', reason: data.skyseekFailure ?? 'unavailable' };
}

/** The sentence for `unansweredService`, shared by the panel and the upload
 * page's variant tiles. */
export function unansweredLine(data: UnansweredInput): string | null {
	const missing = unansweredService(data);
	if (!missing) return null;
	return missing.service === 'fuzzysearch'
		? m.admin_lookup_partial_fuzzysearch()
		: m.admin_lookup_partial_skyseek();
}

/** The sentence that says why FuzzySearch gave no rows, for the failed state's
 * lead and the partial notice alike. Empty for `unavailable`, which names no
 * cause the operator can act on. */
export function upstreamReasonBody(reason: UpstreamFailReason): string {
	switch (reason) {
		case 'rate_limited':
			return m.admin_lookup_paused_body();
		case 'key_refused':
			return m.admin_lookup_refused_body();
		case 'too_large':
			return m.admin_lookup_too_large_body();
		case 'invalid_image':
			return m.admin_lookup_invalid_body();
		case 'unavailable':
			return '';
	}
}

/** The advice under a failure reason in the failed state, where it has any. */
export function failReasonHint(reason: LookupFailReason): string {
	if (reason === 'rate_limited') return m.admin_lookup_paused_hint();
	if (reason === 'key_refused') return m.admin_lookup_refused_hint();
	if (reason === 'too_large' || reason === 'invalid_image') return m.admin_lookup_by_hand_hint();
	return '';
}

/** The advice under a FuzzySearch reason in the partial notice. Shorter than the
 * failed state's: rows are on screen, and the footer may offer one of them, so
 * the artist by hand is the fallback and never the order. */
function partialReasonHint(reason: UpstreamFailReason): string {
	switch (reason) {
		case 'rate_limited':
			return m.admin_lookup_partial_paused_hint();
		case 'key_refused':
			return m.admin_lookup_partial_refused_hint();
		case 'too_large':
		case 'invalid_image':
			return m.admin_lookup_partial_by_hand_hint();
		case 'unavailable':
			return '';
	}
}

/** Why Skyseek refused the file, where it did, or when to try again after a
 * rate limit, which lifts in about a minute. Empty for an outage: the notice
 * offers Try again, which says enough. */
function skyseekReasonBody(reason: SkyseekFailReason): string {
	if (reason === 'too_large') return m.admin_lookup_skyseek_too_large_body();
	if (reason === 'invalid_image') return m.admin_lookup_skyseek_invalid_body();
	if (reason === 'rate_limited') return m.admin_lookup_partial_paused_hint();
	return '';
}

/** Whether sending the same image again can come back different: a rate limit
 * lifts and an outage ends. A refused file is refused again, and a refused or
 * missing key is fixed in Settings first. */
export function retryCanSucceed(reason: LookupFailReason): boolean {
	return reason === 'rate_limited' || reason === 'unavailable';
}

/** The panel's notice over a partial result. `lead` is `unansweredLine`, the
 * warning; `rest` is the reason the failed state gives for the same failure and
 * the partial notice's own advice, rendered beneath it in the body style, or
 * empty when there is none. The parts of `rest` are joined through a message,
 * because Japanese puts no space after "。". */
export function unansweredNotice(data: UnansweredInput): { lead: string; rest: string } | null {
	const lead = unansweredLine(data);
	const missing = unansweredService(data);
	if (!lead || !missing) return null;
	const parts =
		missing.service === 'fuzzysearch'
			? [upstreamReasonBody(missing.reason), partialReasonHint(missing.reason)]
			: [skyseekReasonBody(missing.reason)];
	const rest = parts.reduce(joinLines, '');
	return { lead, rest };
}

/** Whether a partial result's Try again can fill in what is missing. */
export function unansweredCanRetry(data: UnansweredInput): boolean {
	const missing = unansweredService(data);
	if (!missing) return false;
	return retryCanSucceed(missing.reason);
}

/** Whether a no-match offers Try again. With Bluesky searched it does, for a
 * better copy of the file; with Skyseek down, only where a second send can
 * reach it: a file Skyseek refused is refused again. */
export function noMatchCanRetry(state: Extract<LookupState, { kind: 'no_match' }>): boolean {
	return state.blueskySearched || unansweredCanRetry(state);
}

/**
 * Whether a result leaves the form's last prefill where it is, the way a failed
 * lookup does: one of the two services did not answer, and nothing that came
 * back is confident enough to fill from. The rows are leads to look at, and
 * they say nothing against the post the last lookup filled in. A completed
 * answer with no confident row is different, and replaces what was there.
 */
export function resultKeepsLastPrefill(state: LookupState): boolean {
	// A no-match with Bluesky unsearched is half an answer: the post the last
	// lookup filled in may be a Bluesky one that nobody looked for this time.
	if (state.kind === 'no_match') return !state.blueskySearched;
	if (state.kind !== 'results') return false;
	const unanswered = Boolean(state.data.fuzzysearchFailure) || state.data.blueskySearched !== true;
	return unanswered && !state.data.matches.some(isConfident);
}

/** The two form fields a lookup can fill. Absent means "left alone". */
export interface LookupFields {
	sourcePostUrl?: string;
	commissionedAt?: string;
}

/**
 * What to write into the form. Only fields the caller reports as empty are
 * filled: a lookup is a suggestion, and overwriting something the operator
 * typed would be the one thing they cannot undo with a click. `skipSourceUrl`
 * is the clash case, where the post URL already belongs to another piece.
 *
 * A row that names the accounts the operator mentioned never fills the source
 * link: its post is the operator's own, not the artist's, and it can be from an
 * account the operator does not link from their site. The source link is
 * public on the piece. The date is still filled.
 */
export function prefillFields(
	match: LookupMatch | null,
	empty: { sourcePostUrl: boolean; commissionedAt: boolean },
	options: { skipSourceUrl?: boolean } = {}
): LookupFields {
	if (!match) return {};
	const fields: LookupFields = {};
	if (empty.sourcePostUrl && !options.skipSourceUrl && !isCredited(match) && match.postUrl) {
		fields.sourcePostUrl = match.postUrl;
	}
	if (empty.commissionedAt) {
		const date = postDateToInput(match.postedAt);
		if (date) fields.commissionedAt = date;
	}
	return fields;
}

/**
 * The prefill a results state produces, given what the form currently holds.
 * Which match to fill from, which fields count as empty, and the clash skip are
 * one decision, and both pages were making it identically.
 */
export function prefillForResult(
	data: LookupResponse,
	current: { sourcePostUrl: string; commissionedAt: string }
): LookupFields {
	return prefillFields(
		pickPrefillMatch(data.matches),
		{
			sourcePostUrl: current.sourcePostUrl.trim() === '',
			commissionedAt: current.commissionedAt.trim() === ''
		},
		// The clash state deliberately leaves the URL empty: it already belongs to
		// another piece, and copying it would make two pieces claim one post.
		{ skipSourceUrl: !!data.sourceClash }
	);
}

/** What a lookup may seed into the inline "new artist" form. Absent means
 * "left alone", exactly like `LookupFields`. */
export interface NewArtistSeed {
	artistName?: string;
	profileUrl?: string;
}

/**
 * What to write into the inline new-artist form. Same rule as `prefillFields`:
 * only the fields the caller reports as empty are filled, because the operator
 * may have typed a name and pasted a profile URL before asking for the lookup
 * and neither is recoverable with a click. `linkable` is false for the sites
 * Sona holds no artist column for (SONA-219), which seed a name only.
 */
export function newArtistSeed(
	handle: string,
	site: LookupSite,
	linkable: boolean,
	empty: { artistName: boolean; profileUrl: boolean }
): NewArtistSeed {
	const clean = handle.trim().replace(/^@+/, '');
	if (!clean) return {};
	const seed: NewArtistSeed = {};
	if (empty.artistName) seed.artistName = clean;
	if (!linkable || !empty.profileUrl) return seed;
	const url = profileUrlFor(site, clean);
	if (url) seed.profileUrl = url;
	return seed;
}

/**
 * Which of the fields a lookup filled the operator has typed over since. The
 * record of what was filled never changes — this is the separate, mutable half
 * of it, and a field the lookup never filled cannot appear here at all.
 */
export interface SeedEdited {
	artistName?: boolean;
	profileUrl?: boolean;
}

/** Which sentence names what the seed actually wrote. */
export type SeedStatusKind = 'both' | 'name_only' | 'link_only' | 'none';

/** Only the fields still attributable to the lookup are named: a seeded field
 * the operator typed over is theirs now, and neither sentence half claims it.
 * `name_only` and `link_only` say nothing about the other field, so they hold
 * whether it was never seeded or seeded and then edited. */
export function seedStatusKind(seed: NewArtistSeed, edited: SeedEdited = {}): SeedStatusKind {
	const name = seed.artistName !== undefined && !edited.artistName;
	const link = seed.profileUrl !== undefined && !edited.profileUrl;
	if (name && link) return 'both';
	if (name) return 'name_only';
	if (link) return 'link_only';
	return 'none';
}

/** The two form fields' half of `SeedEdited`. */
export interface LookupEdited {
	sourcePostUrl?: boolean;
	commissionedAt?: boolean;
}

/** Which of the two fields this result EMPTIED: the previous lookup filled it,
 * the operator never typed over it, and the new result has nothing to put in
 * its place. A field can never be both filled and emptied by one result. */
export interface LookupCleared {
	sourcePostUrl?: boolean;
	commissionedAt?: boolean;
}

/** The cleared record as the SCREEN has it: a field the operator has typed into
 * since is theirs again, and no sentence may still say Sona cleared it. The one
 * copy of that drop — `statusLineKind` and `clearedLine` both answer "did Sona
 * clear this field" and a second copy could answer it differently (SONA-220). */
function clearedOnScreen(held: LookupCleared, edited: LookupEdited): LookupCleared {
	return {
		sourcePostUrl: held.sourcePostUrl === true && edited.sourcePostUrl !== true,
		commissionedAt: held.commissionedAt === true && edited.commissionedAt !== true
	};
}

/**
 * The one sentence for what a move emptied, or null when it emptied nothing.
 * No reason is attached to it, which is what makes it the sentence for a moment
 * when no reason is settled: the upload page announces it on a parent move, and
 * the panel's searching arm renders it while the result that would explain the
 * blank fields is still out. The status-line kinds say "because this lookup
 * filled neither one", which is not yet true of a lookup still running.
 *
 * `edited` drops a field the operator has typed into since, the way
 * `statusLineKind` does — during a search they are free to fill a field the
 * move emptied, and the sentence must not claim their own text. Required, not
 * defaulted: a caller with nothing to pass says so with `{}` rather than
 * forgetting the argument exists.
 *
 * `artist` says the same move took out the artist a lookup selected. The
 * sentence then names it beside the fields, as one sentence, and is the artist
 * sentence alone when no field is left to name.
 */
export function clearedLine(
	cleared: LookupCleared,
	edited: LookupEdited,
	options: { artist?: boolean } = {}
): string | null {
	const now = clearedOnScreen(cleared, edited);
	if (options.artist) {
		if (now.sourcePostUrl && now.commissionedAt) return m.admin_lookup_announce_shared_cleared_artist();
		if (now.sourcePostUrl) return m.admin_lookup_announce_shared_cleared_source_artist();
		if (now.commissionedAt) return m.admin_lookup_announce_shared_cleared_date_artist();
		return m.admin_lookup_status_artist_moved();
	}
	if (now.sourcePostUrl && now.commissionedAt) return m.admin_lookup_announce_shared_cleared();
	if (now.sourcePostUrl) return m.admin_lookup_announce_shared_cleared_source();
	if (now.commissionedAt) return m.admin_lookup_announce_shared_cleared_date();
	return null;
}

/** Which sentence describes what the prefill actually did. */
export type StatusLineKind =
	| 'both'
	| 'url_only'
	| 'date_only'
	| 'url_kept'
	| 'date_kept'
	| 'clash'
	| 'clash_emptied'
	| 'clash_date_url_emptied'
	| 'url_and_date_emptied'
	| 'date_and_url_emptied'
	| 'both_emptied'
	| 'url_emptied'
	| 'date_emptied'
	| 'none';

/**
 * The one invariant every branch here answers to: NO SENTENCE CLAIMS A FIELD
 * STATE THE SCREEN CONTRADICTS. A kind is chosen off two records of the same
 * two fields — `cleared`, what the last result BLANKED, worked out once when
 * the fields went blank, and `edited`, which of them hold the operator's own
 * text NOW — and the pair disagree on a field the result emptied and the
 * operator then typed into. Which record answers depends on the question the
 * sentence asks: "did Sona clear this field" is about the screen, so it reads
 * the cleared flag with the edited one applied; "was this field empty before"
 * is about history, so it reads the raw flag, which no later keystroke undoes.
 * The truth table for all five states of a field is in the unit tests.
 *
 * The sentence names only the fields still attributable to the lookup, and
 * asserts nothing about one the operator has edited since. `url_only` says the
 * date was "left as it was", which is true of a date the lookup never filled
 * and false of one it filled and the operator then changed — that case gets
 * `url_kept`, which claims the URL and stays silent about the date. `date_kept`
 * is the mirror, and a date this result EMPTIED under the operator picks it
 * too: the field is theirs again, but "left as it was" is still a false report
 * of a field they watched go blank.
 *
 * The clash kinds follow the same rule for the URL. `prefillForResult` skips the
 * URL on any clash, whatever the field holds, so `clash` claims the date alone
 * and says nothing about a URL the lookup left alone, empty or the operator's
 * own. A URL this result CLEARED is still said, by the two emptied clash kinds.
 *
 * `cleared` is the other half of the same honesty. A second lookup keeps the
 * fields the first one filled until its own result lands, so a result with no
 * post or no date EMPTIES one of them then (SONA-220) — and `url_only` saying
 * the date was "left as it was" would be a false report of a field the operator
 * just watched go blank. The emptied kinds name it instead.
 */
export function statusLineKind(
	filled: LookupFields,
	options: {
		clash?: boolean;
		edited?: LookupEdited;
		cleared?: LookupCleared;
	} = {}
): StatusLineKind {
	const edited = options.edited ?? {};
	// A cleared flag is worked out once, when the field goes blank, and read on
	// every render after — including the renders that follow the operator typing
	// into the field it names. Their own text is not a field Sona cleared, and
	// the sentence for it invites them to fill in something already sitting in
	// the input. So an edited field drops the flag, the same way the filled half
	// below drops a value the operator has typed over (SONA-220).
	const held = options.cleared ?? {};
	const cleared = clearedOnScreen(held, edited);
	// The raw flags, which the keystroke above does not reach. A field the result
	// blanked is one it CHANGED, whoever has typed into it since — so the kept
	// sentences, which exist to avoid claiming a field was "left as it was", are
	// chosen off these rather than off the dropped ones (SONA-220).
	const urlWasEmptied = held.sourcePostUrl === true;
	const dateWasEmptied = held.commissionedAt === true;
	const urlFilled = filled.sourcePostUrl !== undefined;
	const dateFilled = filled.commissionedAt !== undefined;
	const url = urlFilled && !edited.sourcePostUrl;
	const date = dateFilled && !edited.commissionedAt;
	if (options.clash) {
		// The clash sentence claims the date alone, which leaves out a URL this
		// result just blanked — the operator watched it go, and only the emptied
		// kind names it.
		if (date) {
			if (cleared.sourcePostUrl) return 'clash_date_url_emptied';
			return 'clash';
		}
		// A clash with no date to report either. The plain url_emptied sentence
		// gives "this lookup filled nothing in its place" as the reason, which
		// reads as a lookup that found nothing under an eyebrow saying the post
		// Sona found is already in the gallery, so the clash gets a sentence
		// that gives no reason at all. Both fields emptied keeps both_emptied
		// below: that one claims no reason the clash panel contradicts.
		if (cleared.sourcePostUrl && !cleared.commissionedAt) return 'clash_emptied';
	} else {
		if (url && date) return 'both';
		if (url) {
			if (cleared.commissionedAt) return 'url_and_date_emptied';
			return dateFilled || dateWasEmptied ? 'url_kept' : 'url_only';
		}
		if (date) {
			if (cleared.sourcePostUrl) return 'date_and_url_emptied';
			return urlFilled || urlWasEmptied ? 'date_kept' : 'date_only';
		}
	}
	if (cleared.sourcePostUrl && cleared.commissionedAt) return 'both_emptied';
	if (cleared.sourcePostUrl) return 'url_emptied';
	if (cleared.commissionedAt) return 'date_emptied';
	return 'none';
}

/**
 * Whether this kind's sentence names no post. The three that report an emptied
 * field and NOTHING else: they are the ones a no-match or a failure can still
 * say, having no prefill match to name, which is also why the panel renders
 * them in a paragraph of their own well above its status line. One answer for
 * both questions — listed separately, the mapping and the panel could disagree
 * about which kinds belong here.
 */
export function namesNoSite(
	kind: StatusLineKind
): kind is 'both_emptied' | 'url_emptied' | 'date_emptied' {
	return kind === 'both_emptied' || kind === 'url_emptied' || kind === 'date_emptied';
}

/**
 * The sentence for a status kind. The panel renders it and the upload page
 * announces it, off this one mapping: read separately, the announcement picked
 * a sentence by hand and named a different reason for the same move than the
 * panel did (SONA-220).
 *
 * `site` is the post the prefill match came from. The kinds that report only an
 * emptied field name no site — they render over a no-match, which has no match
 * to name — so a missing site answers with the empty string rather than an
 * unfilled placeholder, and so does `none`.
 */
export function statusSentence(
	kind: StatusLineKind,
	site: LookupSite | null,
	options: { editMode?: boolean } = {}
): string {
	switch (kind) {
		case 'both_emptied':
			return m.admin_lookup_status_both_emptied();
		case 'url_emptied':
			return m.admin_lookup_status_url_emptied();
		case 'date_emptied':
			return m.admin_lookup_status_date_emptied();
		case 'none':
			return '';
	}
	if (!site) return '';
	const label = siteLabel(site);
	switch (kind) {
		case 'both':
			return m.admin_lookup_status_both({ site: label });
		case 'url_only':
			return m.admin_lookup_status_url_only({ site: label });
		case 'url_kept':
			return m.admin_lookup_status_url_kept({ site: label });
		case 'date_kept':
			return m.admin_lookup_status_date_kept({ site: label });
		case 'url_and_date_emptied':
			return m.admin_lookup_status_url_and_date_emptied({ site: label });
		case 'date_and_url_emptied':
			return m.admin_lookup_status_date_and_url_emptied({ site: label });
		// The clash sentences are short: the panel's eyebrow says the post is
		// already a source, and the row above names the post. A source post URL
		// the lookup left alone, empty or the operator's own, needs no sentence.
		// One it CLEARED is still said.
		case 'clash':
			return m.admin_lookup_status_clash();
		case 'clash_emptied':
			return m.admin_lookup_announce_shared_cleared_source();
		case 'clash_date_url_emptied':
			return m.admin_lookup_status_clash_date_url_emptied();
		case 'date_only':
			// The edit page's source URL belongs to the image rather than to this
			// lookup, so the sentence there calls it the operator's own.
			return options.editMode
				? m.admin_lookup_status_kept({ site: label })
				: m.admin_lookup_status_date_only({ site: label });
	}
}

/**
 * The clash panel's whole status line: what the result did to the two fields
 * and to the artist select, as one line where every other state draws two.
 * `selected` is the artist the page selected itself when the result landed,
 * and `cleared` says the result took out one an earlier lookup selected.
 *
 * Each clash kind beside an artist set or cleared has a sentence of its own.
 * The kinds that report only an emptied field join the artist's sentence to
 * their own.
 */
export function clashStatusLine(
	kind: StatusLineKind,
	site: LookupSite | null,
	artist: { selected?: string | null; cleared?: boolean } = {}
): string {
	const name = artist.selected;
	if (name && site) {
		if (kind === 'clash') return m.admin_lookup_status_clash_artist_date({ name });
		if (kind === 'clash_date_url_emptied') return m.admin_lookup_status_clash_artist_date_url_emptied({ name });
		if (kind === 'clash_emptied') return m.admin_lookup_status_clash_url_emptied_artist_set({ name });
	} else if (artist.cleared && site) {
		if (kind === 'clash') return m.admin_lookup_status_clash_date_artist_cleared();
		if (kind === 'clash_date_url_emptied') return m.admin_lookup_status_clash_date_url_artist_cleared();
		if (kind === 'clash_emptied') return m.admin_lookup_announce_shared_cleared_source_artist();
	}
	const fields = statusSentence(kind, site);
	const artistLine = name
		? m.admin_lookup_status_artist_set({ name })
		: artist.cleared
			? m.admin_lookup_status_artist_moved()
			: '';
	return joinLines(fields, artistLine);
}

/** Two sentences as one line, or whichever of them is not empty. Through a
 * message, because Japanese puts no space after "。". */
export function joinLines(first: string, second: string): string {
	return first && second ? m.admin_lookup_partial_join({ first, second }) : first || second;
}

/**
 * Whether FuzzySearch has a copy of the file in this state, which is what the
 * private-image disclosure claims. A result and a no-match both mean it does.
 * A failure is read off its `sent` flag rather than its reason: `too_large`
 * comes from the client-side size check AND from FuzzySearch answering 413,
 * and `invalid_image` from the endpoint's own type gate AND from FuzzySearch
 * answering 400 — the reason alone cannot tell the two apart. `idle` and
 * `searching` are not outcomes and carry no notice.
 */
export function lookupSentFile(state: LookupState): boolean {
	if (state.kind === 'idle' || state.kind === 'searching') return false;
	return state.kind !== 'failed' || state.sent;
}

/**
 * What the disclosure should say about a lookup whose result threw on the way
 * onto the page, given the state the request itself settled on. Only a failure
 * knows whether the bytes left the browser, and only its own flag: a
 * client-refused `too_large` never went out, and calling it sent would put a
 * private-image notice on a file FuzzySearch never saw. Every other settled
 * kind, and a throw so early that nothing was captured, means the request had
 * already gone — the same call the network catch inside runLookup makes.
 */
export function sentAfterApplyThrew(settled: LookupState | null): boolean {
	return settled?.kind === 'failed' ? settled.sent : true;
}

/** Body shapes the endpoint answers with. */
interface FailureBody {
	enabled?: boolean;
	error?: string;
	/** Whether the endpoint had already handed the bytes to FuzzySearch when it
	 * failed. Its own gates answer too_large and invalid_image with the same
	 * reasons FuzzySearch's 413/400 carry, so only the endpoint knows. */
	forwarded?: boolean;
}

const FAIL_REASONS: readonly LookupFailReason[] = [...UPSTREAM_FAIL_REASONS, 'from_commission'];

/**
 * The one gate on a match's post URL. The endpoint builds these itself, so a
 * `javascript:` or `data:` URL can only arrive from something that is not the
 * endpoint — and both the panel row and the upload tile render it as an anchor
 * the operator clicks. Dropped here, once, rather than guarded at each link.
 */
function hasLinkableUrl(match: LookupMatch): boolean {
	// The endpoint always sets handles to an array; a row without one would throw
	// in matchHandles and blank the whole panel, so it is dropped here instead.
	return (
		Array.isArray(match?.handles) &&
		typeof match.postUrl === 'string' &&
		match.postUrl.startsWith('https://')
	);
}

/** The stricter of two ratings, either of which may be unknown. RATING_ORDER
 * runs lenient to strict. */
function stricterRating(a: LookupRating | null, b: LookupRating | null): LookupRating | null {
	if (a === null) return b;
	if (b === null) return a;
	return RATING_ORDER.indexOf(a) >= RATING_ORDER.indexOf(b) ? a : b;
}

/** The identity of a post: its site and its id there. The server's dedupe, the
 * client's, and the panel's keyed each built it their own way. The separator is
 * a character neither part can hold, so no pair of a site and an id collides
 * with another pair. */
export function matchKey(match: Pick<LookupMatch, 'site' | 'siteId'>): string {
	return `${match.site}\u0000${match.siteId}`;
}

/**
 * Fold a duplicate of the same post into the row being kept. Dropping it
 * instead threw away whatever only the duplicate knew: a Twitter copy with an
 * empty artists array sorts ahead of its twin on an equal distance, and the
 * survivor was then a handle-less `/i/status/` URL — the row read as an unknown
 * poster, the offer to add the artist went with it, and no stored
 * `twitter.com/{handle}/status/{id}` clashed with it.
 *
 * The kept row already holds the closest distance and the band that follows
 * from it, because both callers fold after the sort. The handles union, the
 * rating goes to the stricter of the two, and the date comes from whichever row
 * has one. The post URL follows the handle it names: every row's URL was built
 * from its own handles, so the twin's URL is what a rebuild from the merged
 * handles would produce when the kept row had none.
 *
 * Both the endpoint's dedupe and the panel's second pass run this — the two
 * used to be one merge and one silent drop, which disagreed about what a row
 * said.
 */
export function mergeSamePost(kept: LookupMatch, duplicate: LookupMatch): LookupMatch {
	const handles = [...kept.handles];
	for (const handle of duplicate.handles) {
		if (!handles.includes(handle)) handles.push(handle);
	}
	return {
		...kept,
		handles,
		rating: stricterRating(kept.rating, duplicate.rating),
		postedAt: kept.postedAt ?? duplicate.postedAt,
		postUrl: kept.handles.length === 0 ? duplicate.postUrl : kept.postUrl
	};
}

/**
 * The match list the panel actually renders: linkable URLs only, and one row
 * per post. The rows are keyed on site + siteId, so a post that came back twice
 * would crash the keyed each; the endpoint dedupes too, and this is the second
 * pass on the side that does the rendering.
 *
 * `indexMap` carries each kept match's old position, because `localArtists` and
 * `nameMatches` address matches by index into the list as it was sent.
 */
function usableMatches(raw: LookupMatch[]): { matches: LookupMatch[]; indexMap: Map<number, number> } {
	const matches: LookupMatch[] = [];
	const indexMap = new Map<number, number>();
	const kept = new Map<string, number>();
	raw.forEach((match, index) => {
		if (!hasLinkableUrl(match)) return;
		const key = matchKey(match);
		const already = kept.get(key);
		if (already !== undefined) {
			// A duplicate's hits belong to the row that stayed, and so does whatever
			// only the duplicate knew.
			matches[already] = mergeSamePost(matches[already], match);
			indexMap.set(index, already);
			return;
		}
		kept.set(key, matches.length);
		indexMap.set(index, matches.length);
		matches.push(match);
	});
	return { matches, indexMap };
}

/** Re-address artist hits onto the filtered match list, dropping the ones whose
 * match is not being rendered at all. Two hits can land on one index once a
 * duplicate post folds into the row that stayed, and the readers here look a
 * hit up with `.find` — so the lists are unioned rather than left as a second
 * entry nothing reads. */
function remapHits(hits: unknown, indexMap: Map<number, number>): ArtistHit[] {
	if (!Array.isArray(hits)) return [];
	const merged = new Map<number, ArtistHit>();
	for (const hit of hits as ArtistHit[]) {
		const index = indexMap.get(hit?.matchIndex);
		if (index === undefined) continue;
		const already = merged.get(index);
		if (!already) {
			merged.set(index, { ...hit, matchIndex: index, artists: [...(hit.artists ?? [])] });
			continue;
		}
		for (const artist of hit.artists ?? []) {
			if (!already.artists.some((a) => a.id === artist.id)) already.artists.push(artist);
		}
	}
	return [...merged.values()];
}

/** The credited accounts, re-addressed the way the artist hits are. The body is
 * third-party-shaped until read: an entry or an account that is not the shape
 * the endpoint sends is dropped, and the row it belonged to then offers nobody.
 * A duplicate row's entry is dropped too, where the artist hits are unioned:
 * the endpoint builds one row for a post, so there is nothing to union. */
function remapCredited(hits: unknown, indexMap: Map<number, number>): CreditedAccountsHit[] {
	if (!Array.isArray(hits)) return [];
	const out: CreditedAccountsHit[] = [];
	for (const hit of hits as Array<Partial<CreditedAccountsHit> | null>) {
		const index = indexMap.get(hit?.matchIndex as number);
		if (index === undefined || !Array.isArray(hit?.accounts)) continue;
		if (out.some((h) => h.matchIndex === index)) continue;
		const accounts = hit.accounts
			.filter((a) => a && typeof a.did === 'string' && Array.isArray(a.artists))
			.map((a) => ({
				did: a.did,
				handle: typeof a.handle === 'string' ? a.handle : null,
				artists: a.artists.filter((x) => x && typeof x.id === 'number' && typeof x.name === 'string')
			}));
		out.push({ matchIndex: index, accounts });
	}
	return out;
}

/** What both pages log when applying a finished lookup throws. A constant, so
 * the line is the same on either page and carries nothing from the result. */
export const LOOKUP_RESULT_THREW = 'artist lookup: applying the result threw';

/**
 * Turn a response into a state. Mapped by the body's `error` field rather than
 * by status: the admin gate answers an expired session with its own plain-text
 * 401, and a status-keyed map would read that as a refused key and then throw
 * in `res.json()`. The content type is checked before anything is parsed.
 */
export async function stateFromResponse(res: Response): Promise<LookupState> {
	if (res.status === 401 || res.status === 403) return { kind: 'failed', reason: 'signed_out', sent: false };
	const contentType = res.headers.get('content-type') ?? '';
	if (!contentType.toLowerCase().includes('application/json')) {
		return { kind: 'failed', reason: 'unavailable', sent: true };
	}
	let body: unknown;
	try {
		body = await res.json();
	} catch {
		return { kind: 'failed', reason: 'unavailable', sent: true };
	}
	if (!body || typeof body !== 'object') return { kind: 'failed', reason: 'unavailable', sent: true };

	if (!res.ok) {
		const failed = body as FailureBody;
		// The row went away between the page load and the click: the endpoint's
		// shaped 404 carries a message and no `error`, so the generic mapping below
		// would read it as an outage and say FuzzySearch didn't answer — which was
		// never asked. Client-side only: 'gone' is not in FAIL_REASONS because the
		// endpoint never sends it as an `error` value, and a 404 that DOES name one
		// keeps that reason. Nothing was forwarded, so the remedy is a reload.
		if (res.status === 404 && failed.error === undefined) {
			return { kind: 'failed', reason: 'gone', sent: false };
		}
		const known = FAIL_REASONS.find((r) => r === failed.error);
		// The endpoint says which side refused; a body without the field is one
		// this client cannot date, so the disclosure errs toward saying it went.
		return {
			kind: 'failed',
			reason: known ?? 'unavailable',
			sent: failed.forwarded !== false
		};
	}

	const data = body as Partial<LookupResponse>;
	// The key went away between the page load and the click. Its own reason, not
	// the generic outage: FuzzySearch was never contacted, and the remedy is a key
	// in Settings rather than a retry. The endpoint answers this before it reads
	// the body — it carries forwarded: false, and there is no path to this shape
	// that forwarded anything — so `sent` is false.
	if (data.enabled === false) return { kind: 'failed', reason: 'no_key', sent: false };
	// A 200 whose body carries no `matches` array is not an answer about the art:
	// nothing said "nobody has this", the response just did not have the field.
	// Calling it no_match told the operator their piece is unindexed when in fact
	// nobody looked. Same treatment as the refused-list branch below.
	// Both unusable-200 branches read the disclosure the same way: the endpoint's
	// success body never carries `forwarded`, so this is true unless something
	// that is not Sona's endpoint says the file never left.
	const forwarded = (body as FailureBody).forwarded !== false;
	if (!Array.isArray(data.matches)) {
		return { kind: 'failed', reason: 'unavailable', sent: forwarded };
	}
	const raw = data.matches;
	const { matches, indexMap } = usableMatches(raw);
	// Null and absent both mean FuzzySearch answered. Anything else says it did
	// not, and a value this client does not know is still a failure: reading it
	// as an answer would present Bluesky-only rows as the whole search.
	const wireFailure: unknown = data.fuzzysearchFailure;
	const fuzzysearchFailure =
		wireFailure === null || wireFailure === undefined
			? null
			: (UPSTREAM_FAIL_REASONS.find((r) => r === wireFailure) ?? 'unavailable');
	// Same reasoning as the malformed-body branch above: something looked, something
	// answered, and the client refused to show it. Calling that "no matches" would
	// tell the operator their art is unindexed when it may well be posted. On a
	// partial answer FuzzySearch's reason is the one that names a remedy.
	if (matches.length === 0 && raw.length > 0) {
		return { kind: 'failed', reason: fuzzysearchFailure ?? 'unavailable', sent: forwarded };
	}
	// Read only where Bluesky was not searched, and never as an answer: a value
	// this client does not know, or none, is an outage.
	const wireSkyseek: unknown = data.skyseekFailure;
	const skyseekFailure =
		data.blueskySearched === true
			? null
			: (SKYSEEK_FAIL_REASONS.find((r) => r === wireSkyseek) ?? 'unavailable');
	if (matches.length === 0) {
		// The endpoint answers a FuzzySearch failure with no rows as that failure.
		// A 200 that says both at once is read the same way, and never as "nothing
		// matched" on sites nobody searched.
		if (fuzzysearchFailure) return { kind: 'failed', reason: fuzzysearchFailure, sent: forwarded };
		return { kind: 'no_match', blueskySearched: data.blueskySearched === true, skyseekFailure };
	}
	return {
		kind: 'results',
		data: {
			enabled: true,
			matches,
			localArtists: remapHits(data.localArtists, indexMap),
			nameMatches: remapHits(data.nameMatches, indexMap),
			creditedAccounts: remapCredited(data.creditedAccounts, indexMap),
			sourceClash: data.sourceClash ?? null,
			possibleClash: data.possibleClash ?? null,
			possibleClashChecked: data.possibleClashChecked === true,
			blueskySearched: data.blueskySearched === true,
			fuzzysearchFailure,
			skyseekFailure
		}
	};
}

/** POST a file (upload page) or a stored image id (edit page) and resolve to a
 * state. The oversized check is client-side so a file the endpoint would refuse
 * is never sent at all. */
export async function runLookup(
	body: { file: File } | { imageId: number },
	options: { signal?: AbortSignal; fetchFn?: typeof fetch } = {}
): Promise<LookupState> {
	const fetchFn = options.fetchFn ?? fetch;
	let init: RequestInit;
	if ('file' in body) {
		if (body.file.size > LOOKUP_MAX_BYTES) return { kind: 'failed', reason: 'too_large', sent: false };
		const form = new FormData();
		form.append('file', body.file);
		init = { method: 'POST', body: form };
	} else {
		init = {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ imageId: body.imageId })
		};
	}
	let res: Response;
	try {
		res = await fetchFn('/api/admin/artist-lookup', { ...init, signal: options.signal });
	} catch {
		// The request was already on its way (a dropped connection, or the
		// operator's Cancel), so the disclosure errs toward saying the file went.
		return { kind: 'failed', reason: 'unavailable', sent: true };
	}
	return await stateFromResponse(res);
}
