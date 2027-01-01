import { describe, it, expect, vi } from 'vitest';
import {
	autoSelectArtist,
	clashStatusLine,
	possibleExistingText,
	possibleOffer,
	possibleOfferMatch,
	possibleOfferUnchecked,
	withConfirmedPossible,
	LOOKUP_MAX_BYTES,
	addOtherPosterSeed,
	bandLabel,
	canAddPosterAsArtist,
	candidateArtists,
	creditedPicks,
	defaultCreditedPick,
	clearedLine,
	differentArtistMatch,
	differingAccounts,
	differingAccountName,
	existingArtistText,
	failReasonHint,
	isConfident,
	isCrossSiteAmbiguity,
	matchForArtist,
	matchHandle,
	matchHandles,
	matchKey,
	matchWhoKind,
	lookupSentFile,
	noMatchCanRetry,
	mergeSamePost,
	nameMatchArtists,
	namesNoSite,
	newArtistSeed,
	seedStatusKind,
	pickPrefillMatch,
	postDateToInput,
	prefillFields,
	prefillForResult,
	profileUrlFor,
	ratingTag,
	resolveOutcome,
	resultKeepsLastPrefill,
	siteLabel,
	stateFromResponse,
	statusLineKind,
	statusSentence,
	strictestRating,
	tileResultText,
	runLookup,
	sentAfterApplyThrew,
	retryCanSucceed,
	seedColumn,
	unansweredCanRetry,
	unansweredLine,
	unansweredNotice,
	unansweredService,
	upstreamReasonBody,
	askIdentity,
	identityRequest,
	withCreatedArtist,
	answeredByAccount,
	differentArtistLine,
	type LookupCleared,
	type LookupEdited,
	type LookupFailReason,
	type LookupFields,
	type LookupMatch,
	type LookupRating,
	type LookupResponse,
	type LookupSite,
	type LookupState,
	type ArtistHit,
	type StatusLineKind
} from './artist-lookup';
import type { IdentityAnswer } from './artist-identity';
// A node test may reach into the server module; the browser bundle may not.
// Importing both here is how the wire shape and the shared rules stay in step.
import {
	FUZZYSEARCH_MAX_BYTES,
	handleProfileUrl,
	mergeSamePost as serverMergeSamePost,
	pickPrefillMatch as serverPickPrefillMatch,
	strictestRating as serverStrictestRating,
	type LookupFailure as ServerLookupFailure,
	type LookupMatch as ServerLookupMatch
} from './server/fuzzysearch';
import * as m from './paraglide/messages';
import { setLocale, baseLocale } from './paraglide/runtime';

function match(over: Partial<LookupMatch> = {}): LookupMatch {
	return {
		site: 'FurAffinity',
		siteId: '12345',
		handles: ['kuttoya'],
		distance: 0,
		band: 'exact',
		postedAt: '2026-03-04T10:00:00Z',
		rating: 'general',
		postUrl: 'https://www.furaffinity.net/view/12345/',
		...over
	};
}

function response(over: Partial<LookupResponse> = {}): LookupResponse {
	return {
		enabled: true,
		matches: [match()],
		localArtists: [],
		nameMatches: [],
		sourceClash: null,
		// The endpoint sends it on every result, and a possible offer needs it.
		possibleClashChecked: true,
		...over
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});
}

describe('artist-lookup — the wire shape agrees with the server', () => {
	it('uses the same size cap the endpoint enforces', () => {
		expect(LOOKUP_MAX_BYTES).toBe(FUZZYSEARCH_MAX_BYTES);
	});

	// The rules below used to exist twice, once per module, and the tests could
	// only assert the two copies agreed today. The server re-exports these now,
	// so identity is the assertion: a re-introduced copy fails here rather than
	// drifting quietly (SONA-156 round 1).
	it('is the one implementation the server module re-exports', () => {
		expect(serverStrictestRating).toBe(strictestRating);
		expect(serverMergeSamePost).toBe(mergeSamePost);
		expect(serverPickPrefillMatch).toBe(pickPrefillMatch);
		expect(handleProfileUrl).toBe(profileUrlFor);
	});

	it('picks the strictest rating across the confident matches only', () => {
		const matches = [
			match({ rating: 'general' }),
			match({ site: 'Twitter', siteId: '9', rating: 'adult', distance: 2, band: 'strong' }),
			// Possible matches never raise the rating.
			match({ site: 'e621', siteId: '7', rating: 'adult', distance: 5, band: 'possible' })
		];
		expect(strictestRating(matches)).toEqual({ rating: 'adult', sites: ['Twitter'] });
	});

	// One post identity, built three ways: the server's dedupe, the client's, and
	// the panel's keyed each. A bare concatenation is not an identity — a site
	// "e621" with id "12" reads the same as a site "e6211" with id "2" — so the
	// helper separates the parts with a character neither of them can hold.
	it('keys a post on its site and id with no pair able to collide', () => {
		expect(matchKey(match({ site: 'FurAffinity', siteId: '12345' }))).toBe(
			matchKey({ site: 'FurAffinity', siteId: '12345' })
		);
		expect(matchKey({ site: 'e621', siteId: '12' })).not.toBe(
			matchKey({ site: 'e6211' as LookupSite, siteId: '2' })
		);
		expect('e621' + '12').toBe('e6211' + '2');
		// Both parts are still in the key, and the separator is not something a
		// site name or a site id can contain.
		expect(matchKey({ site: 'e621', siteId: '12' })).toContain('e621');
		expect(matchKey({ site: 'e621', siteId: '12' })).toContain('12');
		expect(matchKey({ site: 'e621', siteId: '12' })).toBe('e621\u000012');
	});

	// Two comparators read the rating order: strictestRating across a match list,
	// and the one inside mergeSamePost that folds a duplicate post. They held a
	// copy of the order each, so a new rating added to one and not the other
	// would have made them disagree about which of a pair is stricter.
	it('ranks every pair of ratings the same way in both comparators', () => {
		const ratings: (LookupRating | null)[] = [null, 'general', 'mature', 'adult'];
		for (const a of ratings) {
			for (const b of ratings) {
				const merged = mergeSamePost(
					match({ rating: a }),
					match({ site: 'Twitter', siteId: '9', rating: b })
				).rating;
				const across = strictestRating([
					match({ rating: a }),
					match({ site: 'Twitter', siteId: '9', rating: b })
				]);
				expect(merged).toBe(across?.rating ?? null);
			}
		}
	});

	// No cast: a renamed or retyped field on either side fails `npm run check`,
	// which is the only place a restated wire shape can be caught drifting.
	it('states the same match shape the server does, in both directions', () => {
		const fromClient: ServerLookupMatch = match();
		const fromServer: LookupMatch = fromClient;
		expect(fromServer.site).toBe('FurAffinity');
	});

	// A server reason the client has no case for degrades to 'unavailable' and
	// shows the generic failure copy. The Record's key type is the server union,
	// so adding a reason there fails the type check until this map names it.
	it('maps every failure the server can report to its own reason', async () => {
		const reasons: Record<ServerLookupFailure, LookupFailReason> = {
			key_refused: 'key_refused',
			rate_limited: 'rate_limited',
			too_large: 'too_large',
			invalid_image: 'invalid_image',
			unavailable: 'unavailable'
		};
		for (const [wire, expected] of Object.entries(reasons)) {
			const state = await stateFromResponse(jsonResponse({ enabled: true, error: wire }, 424));
			expect(state).toEqual({ kind: 'failed', reason: expected, sent: true });
		}
	});

	it('prefills from the closest confident match, and from nothing looser', () => {
		const matches = [
			match({ distance: 4, band: 'possible' }),
			match({ site: 'Twitter', siteId: '9', distance: 1, band: 'strong' })
		];
		expect(pickPrefillMatch(matches)?.site).toBe('Twitter');
		expect(pickPrefillMatch([match({ distance: 6, band: 'possible' })])).toBeNull();
	});

	// A Bluesky row names whoever posted the picture, often a commissioner or a
	// reposter, so a closer Bluesky row must not displace a confident
	// FuzzySearch one: that would drop the add-artist offer, fill the URL and
	// date from a repost, and skip the clash check for the real post (SONA-243).
	const bluesky = (over: Partial<LookupMatch> = {}) =>
		match({
			site: 'Bluesky',
			siteId: 'did:plc:abc/3kxyz',
			handles: ['someone.bsky.social'],
			postUrl: 'https://bsky.app/profile/did:plc:abc/post/3kxyz',
			...over
		});

	it('prefills a confident FuzzySearch match over a closer Bluesky one', () => {
		const matches = [bluesky({ distance: 0 }), match({ distance: 1, band: 'strong' })];
		expect(pickPrefillMatch(matches)?.site).toBe('FurAffinity');
	});

	it('prefills a Bluesky match when it is the only confident one', () => {
		expect(pickPrefillMatch([bluesky()])?.site).toBe('Bluesky');
		const matches = [bluesky({ distance: 1, band: 'strong' }), match({ distance: 5, band: 'possible' })];
		expect(pickPrefillMatch(matches)?.site).toBe('Bluesky');
	});
});

describe('withCreatedArtist', () => {
	// Left at 'new', the panel keeps offering "Add {handle} as a new artist" for
	// an artist that now exists, and POST /api/artists enforces no name
	// uniqueness on a non-registry create — so the second click makes a duplicate
	// the operator then merges by hand (SONA-156 round 11).
	it('turns the outcome from new into existing, with the artist selected', () => {
		const before = response();
		expect(resolveOutcome(before)).toBe('new');

		const after = withCreatedArtist(before, { id: 7, name: 'Kuttoya' });

		expect(resolveOutcome(after)).toBe('existing');
		expect(candidateArtists(after)).toEqual([
			{ id: 7, name: 'Kuttoya', pieces: 0, site: 'FurAffinity' }
		]);
		// The record it came from is untouched.
		expect(before.localArtists).toEqual([]);
	});

	// The hit has to land on a CONFIDENT match, or candidateArtists skips it and
	// the outcome never moves.
	it('records the hit against the prefill match', () => {
		const data = withCreatedArtist(
			response({ matches: [match({ band: 'possible', distance: 9 }), match({ siteId: '9' })] }),
			{ id: 7, name: 'Kuttoya' }
		);
		expect(data.localArtists).toEqual([
			{ matchIndex: 1, artists: [{ id: 7, name: 'Kuttoya', pieces: 0 }] }
		]);
	});

	it('records the hit against a confident FuzzySearch match, not a closer Bluesky one', () => {
		const data = withCreatedArtist(
			response({
				matches: [
					match({
						site: 'Bluesky',
						siteId: 'did:plc:abc/3kxyz',
						handles: ['someone.bsky.social'],
						distance: 0
					}),
					match({ distance: 1, band: 'strong' })
				]
			}),
			{ id: 7, name: 'Kuttoya' }
		);
		expect(data.localArtists).toEqual([
			{ matchIndex: 1, artists: [{ id: 7, name: 'Kuttoya', pieces: 0 }] }
		]);
	});

	it('adds nothing twice, and nothing at all with no confident match', () => {
		const once = withCreatedArtist(response(), { id: 7, name: 'Kuttoya' });
		expect(withCreatedArtist(once, { id: 7, name: 'Kuttoya' })).toBe(once);
		const weak = response({ matches: [match({ band: 'possible', distance: 9 })] });
		expect(withCreatedArtist(weak, { id: 7, name: 'Kuttoya' })).toBe(weak);
	});
});

// An artist the registry or ReFurrer led to by another account: calling the poster's
// account theirs would be untrue, or would tell the owner that it's an alt.
describe('an artist saved from an answer that rests on another account', () => {
	const poster = match({ handles: ['afterdark'] });
	const saved = (data: LookupResponse, otherAccount: boolean) =>
		withCreatedArtist(data, { id: 7, name: 'Maincat' }, '', otherAccount);

	it('is only said to be in the list', () => {
		const after = saved(response({ matches: [poster] }), true);
		expect(resolveOutcome(after)).toBe('existing');
		expect(existingArtistText(after, { id: 7, name: 'Maincat' })).toBe('Maincat is in your artist list.');
		expect(existingArtistText(saved(response({ matches: [poster] }), false), { id: 7, name: 'Maincat' })).toBe(
			'afterdark is already in your artist list as Maincat.'
		);
	});

	it("is named alone in a variant's warning", () => {
		const line = (otherAccount: boolean) => {
			const data = saved(response({ matches: [poster] }), otherAccount);
			return differentArtistLine(data, differentArtistMatch(data, 3)!);
		};
		expect(line(true)).toBe('Different artist: Maincat');
		expect(line(false)).toBe('Different artist: afterdark on FurAffinity');
	});

	it('never stands in for a poster with no handle where two sources differ', () => {
		const matches = [match({ handles: [] }), match({ site: 'Twitter', siteId: '9', handles: ['thistle'] })];
		expect(differingAccounts(saved(response({ matches }), true))).toBeNull();
	});

	it('is every artist but the one the registry tied to the post', () => {
		const artist = { globalId: 'g1', name: 'Maincat', version: 1, avatarUrl: null, socials: {}, account: null };
		const answer = (finding: IdentityAnswer['finding']) =>
			response({ identity: { finding, registry: 'checked', refurrer: 'answered', retryAfter: null, credits: false } });
		expect(answeredByAccount(answer({ kind: 'registry', artist, via: 'post' }))).toBe(true);
		expect(answeredByAccount(answer({ kind: 'registry', artist, via: 'refurrer' }))).toBe(false);
		expect(
			answeredByAccount(answer({ kind: 'choose', why: 'mismatch', choices: [{ kind: 'registry', artist }] }))
		).toBe(false);
		expect(answeredByAccount(response())).toBe(false);
	});
});

describe('resolveOutcome', () => {
	it('is "none" when nothing matched confidently', () => {
		expect(resolveOutcome(response({ matches: [] }))).toBe('none');
		expect(resolveOutcome(response({ matches: [match({ distance: 5, band: 'possible' })] }))).toBe(
			'none'
		);
	});

	it('is "existing" for exactly one local artist', () => {
		const data = response({ localArtists: [{ matchIndex: 0, artists: [{ id: 3, name: 'Kuttoya' }] }] });
		expect(resolveOutcome(data)).toBe('existing');
		expect(candidateArtists(data)).toEqual([{ id: 3, name: 'Kuttoya', site: 'FurAffinity' }]);
		expect(isCrossSiteAmbiguity(data)).toBe(false);
	});

	it('is "ambiguous" for two, and names the cross-site case', () => {
		const sameSite = response({
			localArtists: [
				{
					matchIndex: 0,
					artists: [
						{ id: 3, name: 'Kuttoya' },
						{ id: 4, name: 'Kuttoya Art' }
					]
				}
			]
		});
		expect(resolveOutcome(sameSite)).toBe('ambiguous');
		expect(isCrossSiteAmbiguity(sameSite)).toBe(false);

		const crossSite = response({
			matches: [match(), match({ site: 'Twitter', siteId: '9', distance: 1, band: 'strong' })],
			localArtists: [
				{ matchIndex: 0, artists: [{ id: 3, name: 'Kuttoya' }] },
				{ matchIndex: 1, artists: [{ id: 4, name: 'Someone Else' }] }
			]
		});
		expect(resolveOutcome(crossSite)).toBe('ambiguous');
		expect(isCrossSiteAmbiguity(crossSite)).toBe(true);
		expect(candidateArtists(crossSite).map((c) => c.site)).toEqual(['FurAffinity', 'Twitter']);
	});

	// A duplicate source URL says which piece already claims the post, and
	// nothing about which of two same-named artists drew it — so the clash panel
	// gets the same picker, and neither candidate is chosen for the operator.
	it('stays "ambiguous" under a source clash', () => {
		const data = response({
			localArtists: [
				{
					matchIndex: 0,
					artists: [
						{ id: 3, name: 'Kuttoya' },
						{ id: 4, name: 'Kuttoya Art' }
					]
				}
			],
			sourceClash: {
				imageId: 4,
				title: 'Beach',
				isVariant: false,
				parentImageId: null,
				variantCount: 0,
				thumbnailUrl: null,
				artistName: null,
				width: null,
				height: null
			}
		});
		expect(resolveOutcome(data)).toBe('ambiguous');
		expect(candidateArtists(data)).toHaveLength(2);
	});

	it('is "new" for an unmatched handle on a site with an artist column', () => {
		expect(resolveOutcome(response())).toBe('new');
		expect(
			resolveOutcome(response({ matches: [match({ site: 'Twitter', siteId: '9' })] }))
		).toBe('new');
	});

	it('is "unlinked" on Weasyl and e621, which have no artist column yet', () => {
		for (const site of ['Weasyl', 'e621'] as LookupSite[]) {
			expect(resolveOutcome(response({ matches: [match({ site, siteId: '5' })] }))).toBe('unlinked');
		}
	});

	// "Add {handle} as a new artist" with an empty handle reads as "Add  as a
	// new artist", and the sentence above it promises a poster the match never
	// named. Nothing to add, so nothing is offered.
	it('is "none" when the prefill match names no handle', () => {
		expect(resolveOutcome(response({ matches: [match({ handles: [] })] }))).toBe('none');
		expect(resolveOutcome(response({ matches: [match({ handles: ['  @  '] })] }))).toBe('none');
		for (const site of ['Weasyl', 'e621'] as LookupSite[]) {
			expect(resolveOutcome(response({ matches: [match({ site, siteId: '5', handles: [] })] }))).toBe(
				'none'
			);
		}
	});

	// The candidates are unioned across every confident match, so a handle-less
	// match sorting first must not take away an offer another one earned.
	it('still offers the local artist a later match named', () => {
		const data = response({
			matches: [match({ handles: [] }), match({ site: 'Twitter', siteId: '9', distance: 1, band: 'strong' })],
			localArtists: [{ matchIndex: 1, artists: [{ id: 3, name: 'Kuttoya' }] }]
		});
		expect(resolveOutcome(data)).toBe('existing');
	});

	it('ignores a local artist that only a possible match named', () => {
		const data = response({
			matches: [match(), match({ site: 'e621', siteId: '7', distance: 6, band: 'possible' })],
			localArtists: [{ matchIndex: 1, artists: [{ id: 9, name: 'Loose' }] }]
		});
		expect(candidateArtists(data)).toEqual([]);
		expect(resolveOutcome(data)).toBe('new');
	});

	it('reads name matches off the prefill match only', () => {
		const data = response({
			nameMatches: [{ matchIndex: 0, artists: [{ id: 8, name: 'kuttoya' }] }]
		});
		expect(nameMatchArtists(data)).toEqual([{ id: 8, name: 'kuttoya' }]);
		expect(nameMatchArtists(response({ nameMatches: [{ matchIndex: 3, artists: [] }] }))).toEqual([]);
	});
});

describe('labels and formatting', () => {
	it('labels each band, and says nothing about an unknown distance', () => {
		expect(bandLabel('exact')).toBe('Exact match');
		expect(bandLabel('strong')).toBe('Strong match');
		expect(bandLabel('possible')).toBe('Possible match');
		expect(bandLabel(null)).toBeNull();
	});

	it('spells sites as their own names', () => {
		expect(siteLabel('e621')).toBe('e621');
		expect(siteLabel('FurAffinity')).toBe('FurAffinity');
		expect(siteLabel('Bluesky')).toBe('Bluesky');
	});

	it('builds the rating tag, with the parent spelling for the shared box', () => {
		const strictest = { rating: 'mature' as const, sites: ['FurAffinity', 'Twitter'] as LookupSite[] };
		expect(ratingTag(strictest)).toBe('Rated Mature on FurAffinity, Twitter');
		expect(ratingTag(strictest, { parent: true })).toBe(
			'Rated Mature on FurAffinity, Twitter · parent'
		);
		expect(ratingTag(null)).toBeNull();
		expect(ratingTag({ rating: 'adult', sites: [] })).toBeNull();
	});

	it('reduces a post timestamp to the calendar day the date input wants', () => {
		expect(postDateToInput('2026-03-04T10:00:00Z')).toBe('2026-03-04');
		expect(postDateToInput('2026-03-04')).toBe('2026-03-04');
		expect(postDateToInput(null)).toBeNull();
		expect(postDateToInput('')).toBeNull();
		expect(postDateToInput('some time last spring')).toBeNull();
		expect(postDateToInput('2026-13-45T00:00:00Z')).toBeNull();
	});

	it('refuses a day the calendar does not have rather than rolling it over', () => {
		expect(postDateToInput('2026-02-30')).toBeNull();
		expect(postDateToInput('2026-02-30T10:00:00Z')).toBeNull();
		expect(postDateToInput('2026-04-31')).toBeNull();
		expect(postDateToInput('2024-02-29')).toBe('2024-02-29');
	});

	it('strips the @ from handles and joins the rest', () => {
		expect(matchHandle(match({ handles: ['@kuttoya'] }))).toBe('kuttoya');
		expect(matchHandle(match({ handles: [] }))).toBe('');
		expect(matchHandle(null)).toBe('');
		expect(matchHandles(match({ handles: ['@a', ' b ', '  '] }))).toBe('a, b');
	});

	it('has the plural keys the panel needs', () => {
		expect(m.admin_lookup_found_on_sites({ count: 1 })).toBe('Found on 1 site');
		expect(m.admin_lookup_found_on_sites({ count: 2 })).toBe('Found on 2 sites');
		expect(m.admin_lookup_variants({ count: 1 })).toBe('1 variant');
		expect(m.admin_lookup_variants({ count: 3 })).toBe('3 variants');
		expect(m.admin_lookup_pieces({ count: 1 })).toBe('1 piece');
		expect(m.admin_lookup_pieces({ count: 12 })).toBe('12 pieces');
	});

	// resolveOutcome fires at two OR MORE candidates, so the sentence counts
	// rather than saying "two" (SONA-156 round 1, copy gate).
	it('counts the ambiguous candidates instead of claiming there are two', () => {
		expect(m.admin_lookup_ambiguous({ handle: 'kuttoya', count: 3 })).toBe(
			'kuttoya matches 3 artists in your list.'
		);
		expect(m.admin_lookup_ambiguous_cross({ count: 2 })).toBe(
			'These matches point to 2 artists in your list.'
		);
	});

	// The eyebrow puts this straight after "FOUND ON 2 SITES"; without the
	// leading space in the message the compiler leaves them jammed together.
	it('carries its own leading space in the filename eyebrow', () => {
		expect(m.admin_lookup_eyebrow_file({ fileName: 'photo.png' })).toBe(' \u00b7 photo.png');
	});
});

describe('prefillFields', () => {
	it('fills both fields when both are empty', () => {
		expect(prefillFields(match(), { sourcePostUrl: true, commissionedAt: true })).toEqual({
			sourcePostUrl: 'https://www.furaffinity.net/view/12345/',
			commissionedAt: '2026-03-04'
		});
	});

	it('never overwrites a field the operator already filled', () => {
		expect(prefillFields(match(), { sourcePostUrl: false, commissionedAt: false })).toEqual({});
		expect(prefillFields(match(), { sourcePostUrl: false, commissionedAt: true })).toEqual({
			commissionedAt: '2026-03-04'
		});
	});

	it('leaves the URL alone in the clash case, and fills the date', () => {
		expect(
			prefillFields(
				match(),
				{ sourcePostUrl: true, commissionedAt: true },
				{ skipSourceUrl: true }
			)
		).toEqual({ commissionedAt: '2026-03-04' });
	});

	it('skips a date the post does not carry', () => {
		expect(
			prefillFields(match({ postedAt: null }), { sourcePostUrl: true, commissionedAt: true })
		).toEqual({ sourcePostUrl: 'https://www.furaffinity.net/view/12345/' });
	});

	it('fills nothing without a confident match', () => {
		expect(prefillFields(null, { sourcePostUrl: true, commissionedAt: true })).toEqual({});
	});
});

// The one decision both pages were making by hand: which match to fill from,
// which fields count as empty, and the clash skip.
describe('prefillForResult', () => {
	it('fills what the form left empty, reading emptiness from the values', () => {
		expect(prefillForResult(response(), { sourcePostUrl: '', commissionedAt: '  ' })).toEqual({
			sourcePostUrl: 'https://www.furaffinity.net/view/12345/',
			commissionedAt: '2026-03-04'
		});
	});

	it('keeps what the operator typed', () => {
		expect(
			prefillForResult(response(), {
				sourcePostUrl: 'https://example.test/mine',
				commissionedAt: '2026-01-01'
			})
		).toEqual({});
	});

	it('leaves the URL to the piece that already claims it', () => {
		const clash = response({
			sourceClash: {
				imageId: 4,
				title: 'Beach',
				isVariant: false,
				parentImageId: null,
				variantCount: 0,
				thumbnailUrl: null,
				artistName: null,
				width: null,
				height: null
			}
		});
		expect(prefillForResult(clash, { sourcePostUrl: '', commissionedAt: '' })).toEqual({
			commissionedAt: '2026-03-04'
		});
	});
});

// The visible line and the spoken one are built from the same parts, so a match
// with no band cannot render a dangling separator or read one out.
describe('tileResultText', () => {
	it('separates the band with a middle dot for the eye and a comma for speech', () => {
		const text = tileResultText('kuttoya', 'FurAffinity', 'exact');
		expect(text.line).toBe(`kuttoya on FurAffinity · ${m.admin_lookup_band_exact()}`);
		expect(text.spoken).toBe(`kuttoya on FurAffinity, ${m.admin_lookup_band_exact()}`);
	});

	it('drops the separator entirely when the match carries no band', () => {
		const text = tileResultText('kuttoya', 'FurAffinity', null);
		expect(text.line).toBe('kuttoya on FurAffinity');
		expect(text.spoken).toBe('kuttoya on FurAffinity');
		expect(text.line).not.toContain('·');
	});

	// A Twitter post can come back with no handle at all. "{handle} on {site}"
	// promises a poster, so the empty case says "unknown poster" rather than
	// putting anything else where the name goes.
	it('names an unknown poster when the match carries no handle', () => {
		const text = tileResultText('', 'Twitter', null);
		expect(text.line).toBe(m.admin_lookup_match_unknown({ site: 'Twitter' }));
		expect(text.spoken).toBe(text.line);
		const banded = tileResultText('   ', 'Twitter', 'exact');
		expect(banded.line).toBe(
			`${m.admin_lookup_match_unknown({ site: 'Twitter' })} · ${m.admin_lookup_band_exact()}`
		);
	});
});

// The edit page's inline new-artist form is subject to the same rule as the
// two fields above: the operator can switch to "new", type a display name and
// paste a profile URL, and only then ask for a lookup (SONA-156 round 1).
describe('newArtistSeed', () => {
	const empty = { artistName: true, profileUrl: true };

	it('fills both fields when both are empty', () => {
		expect(newArtistSeed('kuttoya', 'FurAffinity', true, empty)).toEqual({
			artistName: 'kuttoya',
			profileUrl: 'https://www.furaffinity.net/user/kuttoya/'
		});
		expect(newArtistSeed('@kuttoya', 'Twitter', true, empty)).toEqual({
			artistName: 'kuttoya',
			profileUrl: 'https://twitter.com/kuttoya'
		});
	});

	it('never overwrites a name or a URL the operator already typed', () => {
		expect(
			newArtistSeed('kuttoya', 'FurAffinity', true, { artistName: false, profileUrl: false })
		).toEqual({});
		expect(
			newArtistSeed('kuttoya', 'FurAffinity', true, { artistName: false, profileUrl: true })
		).toEqual({ profileUrl: 'https://www.furaffinity.net/user/kuttoya/' });
		expect(
			newArtistSeed('kuttoya', 'FurAffinity', true, { artistName: true, profileUrl: false })
		).toEqual({ artistName: 'kuttoya' });
	});

	it('seeds a name only for a site with no artist column', () => {
		expect(newArtistSeed('kuttoya', 'Weasyl', false, empty)).toEqual({ artistName: 'kuttoya' });
	});

	it('seeds nothing without a handle', () => {
		expect(newArtistSeed('   ', 'FurAffinity', true, empty)).toEqual({});
		expect(newArtistSeed('  @  ', 'FurAffinity', true, empty)).toEqual({});
	});
});

describe('seedStatusKind', () => {
	it('names only the fields the seed actually wrote', () => {
		expect(seedStatusKind({ artistName: 'k', profileUrl: 'u' })).toBe('both');
		expect(seedStatusKind({ artistName: 'k' })).toBe('name_only');
		expect(seedStatusKind({ profileUrl: 'u' })).toBe('link_only');
		expect(seedStatusKind({})).toBe('none');
	});

	// The seed record is immutable, so a field the operator typed over is dropped
	// by the edited-since flags rather than by rewriting what the lookup did. The
	// remaining sentence claims only the other field — neither name_only nor
	// link_only says anything about the one that is gone (SONA-156 round 10).
	it('drops a seeded field the operator typed over', () => {
		const seed = { artistName: 'k', profileUrl: 'u' };
		expect(seedStatusKind(seed, { profileUrl: true })).toBe('name_only');
		expect(seedStatusKind(seed, { artistName: true })).toBe('link_only');
		expect(seedStatusKind(seed, { artistName: true, profileUrl: true })).toBe('none');
		// A field the seed never wrote cannot be edited-since; the flag is inert.
		expect(seedStatusKind({ artistName: 'k' }, { profileUrl: true })).toBe('name_only');
	});

	// Round 13 asked for an announcement when a second add-new click refills a
	// field the operator cleared, on the grounds that the merged record still
	// reads 'both' and the panel's sentence therefore does not change. It does
	// change: clearing the field drops its "From lookup" tag, which is what the
	// edited-since flag reads, so the kind falls to the other field's and the
	// refill lifts it back. The panel body is an atomic role="status", so that
	// swap is the announcement — a second one would say the same thing twice.
	it('changes when a cleared field is seeded again, so the sentence changes with it', () => {
		const seed = { artistName: 'k', profileUrl: 'u' };
		// The operator clears the name: its tag goes, so the sentence claims the link.
		expect(seedStatusKind(seed, { artistName: true })).toBe('link_only');
		// The next click writes the name back and re-tags it.
		expect(seedStatusKind(seed, {})).toBe('both');
	});
});

describe('matchForArtist', () => {
	// The candidates are unioned across every confident match, so the match that
	// named one is not always the prefill match. Pairing the prefill match's
	// handle with that candidate's name renders "alice is already in your list
	// as Bob".
	it('names the match whose hit produced the candidate, not the prefill match', () => {
		const data = response({
			matches: [
				match({ handles: ['alice'], distance: 0, band: 'exact' }),
				match({ site: 'Twitter', siteId: '9', handles: ['bobby'], distance: 2, band: 'strong' })
			],
			localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] }]
		});
		expect(matchHandle(pickPrefillMatch(data.matches))).toBe('alice');
		expect(candidateArtists(data).map((a) => a.id)).toEqual([7]);
		expect(matchHandle(matchForArtist(data, 7))).toBe('bobby');
		expect(matchForArtist(data, 99)).toBeNull();
	});

	// A looser band never produces a candidate, so it never names one either.
	it('ignores a hit on a match that is not confident', () => {
		const data = response({
			matches: [match({ handles: ['alice'], distance: 8, band: 'possible' })],
			localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Bob' }] }]
		});
		expect(matchForArtist(data, 7)).toBeNull();
	});
});

describe('existingArtistText', () => {
	it('names the handle of the match that named the artist', () => {
		const data = response({
			matches: [
				match({ handles: ['alice'], distance: 0, band: 'exact' }),
				match({ site: 'Twitter', siteId: '9', handles: ['bobby'], distance: 2, band: 'strong' })
			],
			localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] }]
		});
		expect(existingArtistText(data, { id: 7, name: 'Bob' })).toBe(
			'bobby is already in your artist list as Bob.'
		);
	});

	// A Bluesky row matches a local artist by DID with no handle resolved. The
	// prefill match's handle belongs to another account, so it is never borrowed.
	it('names only the artist when the matching row has no handle', () => {
		const data = response({
			matches: [
				match({ handles: ['alice'], distance: 0, band: 'exact' }),
				match({
					site: 'Bluesky',
					siteId: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/3mwwswjznmk25',
					handles: [],
					distance: 0,
					band: 'exact'
				})
			],
			localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] }]
		});
		expect(matchHandle(pickPrefillMatch(data.matches))).toBe('alice');
		const text = existingArtistText(data, { id: 7, name: 'Bob' });
		expect(text).toBe('This poster is already in your artist list as Bob.');
		expect(text).not.toContain('alice');
	});

	// The hit says only which artist the row matched, not through which of its
	// handles, so the first one may be somebody else's.
	it('names only the artist when the matching row carries several handles', () => {
		const data = response({
			matches: [match({ handles: ['alice', 'bob'], distance: 0, band: 'exact' })],
			localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Bob' }] }]
		});
		const text = existingArtistText(data, { id: 7, name: 'Bob' });
		expect(text).toBe('This poster is already in your artist list as Bob.');
		expect(text).not.toContain('alice');
	});
});

describe('statusLineKind', () => {
	it('names only the fields that were actually filled', () => {
		expect(statusLineKind({ sourcePostUrl: 'u', commissionedAt: 'd' })).toBe('both');
		expect(statusLineKind({ sourcePostUrl: 'u' })).toBe('url_only');
		expect(statusLineKind({ commissionedAt: 'd' })).toBe('date_only');
		expect(statusLineKind({})).toBe('none');
	});

	// Dropping an edited field from the record used to reclassify it as untouched,
	// so url_only claimed Sona "left the commissioned date as it was" about a date
	// it had filled and the operator then changed. The record stays put and the
	// edited flags decide what is still attributable (SONA-156 round 10).
	it('says nothing about a filled field the operator typed over', () => {
		const both = { sourcePostUrl: 'u', commissionedAt: 'd' };
		expect(statusLineKind(both, { edited: { commissionedAt: true } })).toBe('url_kept');
		expect(statusLineKind(both, { edited: { sourcePostUrl: true } })).toBe('date_kept');
		expect(statusLineKind(both, { edited: { sourcePostUrl: true, commissionedAt: true } })).toBe(
			'none'
		);
		// A field the lookup never filled is not edited-since: the sentence may
		// still say it was left as it was.
		expect(statusLineKind({ sourcePostUrl: 'u' }, { edited: { commissionedAt: true } })).toBe(
			'url_only'
		);
		expect(statusLineKind({ commissionedAt: 'd' }, { edited: { sourcePostUrl: true } })).toBe(
			'date_only'
		);
	});

	// The clash sentence claims the date alone, and an edited date is no longer
	// Sona's to claim, so nothing is left for it to say.
	it('drops the clash sentence once the date it names is typed over', () => {
		expect(
			statusLineKind({ commissionedAt: 'd' }, { clash: true, edited: { commissionedAt: true } })
		).toBe('none');
	});

	it('says the clash sentence only when the date was filled', () => {
		expect(statusLineKind({ commissionedAt: 'd' }, { clash: true })).toBe('clash');
		expect(statusLineKind({}, { clash: true })).toBe('none');
	});

	// prefillForResult skips the source URL on ANY clash, whatever the field
	// holds. The clash sentence claims only the date, so an operator who pasted a
	// URL first, or an edit-page image that already has one, gets the same one.
	it('says the same clash sentence whatever the source URL field holds', () => {
		const filled = { commissionedAt: 'd' };
		expect(statusLineKind(filled, { clash: true })).toBe('clash');
		expect(statusLineKind(filled, { clash: true, edited: { sourcePostUrl: true } })).toBe('clash');
		// An edited date is still nobody's to claim.
		expect(statusLineKind(filled, { clash: true, edited: { commissionedAt: true } })).toBe('none');
	});

	// A second lookup keeps the fields the first one filled until its own result
	// lands, so a result with no post or no date empties one of them THEN. Saying
	// it was "left as it was" is a false report of a field the operator just
	// watched go blank (4.1.3).
	it('says a deferred field was emptied rather than left alone', () => {
		expect(
			statusLineKind({ sourcePostUrl: 'u' }, { cleared: { commissionedAt: true } })
		).toBe('url_and_date_emptied');
		expect(
			statusLineKind({ commissionedAt: 'd' }, { cleared: { sourcePostUrl: true } })
		).toBe('date_and_url_emptied');
		// Nothing filled at all: a no-match, or a result the operator's own typing
		// left no room for.
		expect(
			statusLineKind({}, { cleared: { sourcePostUrl: true, commissionedAt: true } })
		).toBe('both_emptied');
		expect(statusLineKind({}, { cleared: { sourcePostUrl: true } })).toBe('url_emptied');
		expect(statusLineKind({}, { cleared: { commissionedAt: true } })).toBe('date_emptied');
		// The shape a parent move hands over: both keys present, false for the
		// field the new parent's result wrote back. A move that empties both and
		// refills only the URL has to reach the same sentence as a plain result
		// that filled the URL and emptied the date (SONA-220).
		expect(
			statusLineKind(
				{ sourcePostUrl: 'u' },
				{ cleared: { sourcePostUrl: false, commissionedAt: true } }
			)
		).toBe('url_and_date_emptied');
		expect(
			statusLineKind(
				{ commissionedAt: 'd' },
				{ cleared: { sourcePostUrl: true, commissionedAt: false } }
			)
		).toBe('date_and_url_emptied');
		// Both written back: nothing was left blank, so nothing claims it was.
		expect(
			statusLineKind(
				{ sourcePostUrl: 'u', commissionedAt: 'd' },
				{ cleared: { sourcePostUrl: false, commissionedAt: false } }
			)
		).toBe('both');
		// An empty record changes nothing about the sentences that were there.
		expect(statusLineKind({ sourcePostUrl: 'u' }, { cleared: {} })).toBe('url_only');
		expect(statusLineKind({ sourcePostUrl: 'u', commissionedAt: 'd' }, { cleared: {} })).toBe(
			'both'
		);
	});

	// The record is worked out once, when the fields go blank, and read on every
	// render after. The operator is free to type into a field it names, and the
	// sentence for a cleared field invites them to fill in something already
	// sitting in the input — so the field being theirs drops the flag, the same
	// way it drops a filled value they have typed over (SONA-220).
	it('drops a cleared flag off a field the operator has since filled', () => {
		expect(
			statusLineKind(
				{},
				{ cleared: { sourcePostUrl: true, commissionedAt: true }, edited: { sourcePostUrl: true } }
			)
		).toBe('date_emptied');
		expect(
			statusLineKind(
				{},
				{ cleared: { sourcePostUrl: true, commissionedAt: true }, edited: { commissionedAt: true } }
			)
		).toBe('url_emptied');
		// Both fields typed back in: nothing on screen is Sona's doing any more,
		// so the panel says nothing about them at all.
		expect(
			statusLineKind(
				{},
				{
					cleared: { sourcePostUrl: true, commissionedAt: true },
					edited: { sourcePostUrl: true, commissionedAt: true }
				}
			)
		).toBe('none');
		expect(
			statusLineKind({}, { cleared: { sourcePostUrl: true }, edited: { sourcePostUrl: true } })
		).toBe('none');
		expect(
			statusLineKind({}, { cleared: { commissionedAt: true }, edited: { commissionedAt: true } })
		).toBe('none');
		// The mixed sentences drop the same half, but they do not fall back to the
		// "only" pair: date_only says the URL was "left as it was", and this result
		// emptied it. The kept sentence claims the date and stays silent about a
		// field whose state neither of them can state honestly.
		expect(
			statusLineKind(
				{ commissionedAt: 'd' },
				{ cleared: { sourcePostUrl: true }, edited: { sourcePostUrl: true } }
			)
		).toBe('date_kept');
		// And under a clash: the URL is the operator's again, so the sentence
		// claims the date alone and says nothing about the URL.
		expect(
			statusLineKind(
				{ commissionedAt: 'd' },
				{ clash: true, cleared: { sourcePostUrl: true }, edited: { sourcePostUrl: true } }
			)
		).toBe('clash');
		expect(
			statusLineKind(
				{},
				{ clash: true, cleared: { sourcePostUrl: true }, edited: { sourcePostUrl: true } }
			)
		).toBe('none');
		// Typing into the OTHER field leaves the flag alone.
		expect(
			statusLineKind({}, { cleared: { sourcePostUrl: true }, edited: { commissionedAt: true } })
		).toBe('url_emptied');
	});

	// The clash sentence claims the date alone, which leaves out a URL the result
	// just blanked under the operator — so a dated clash over an emptied URL gets
	// its own sentence.
	// (The truth table below is the whole of this rule; this block keeps the
	// sentences themselves beside the kind they belong to.)
	it('says a dated clash emptied the URL rather than leaving it empty', () => {
		expect(
			statusLineKind({ commissionedAt: 'd' }, { clash: true, cleared: { sourcePostUrl: true } })
		).toBe('clash_date_url_emptied');
		// A clash whose URL was empty all along keeps the date-only sentence.
		expect(statusLineKind({ commissionedAt: 'd' }, { clash: true })).toBe('clash');
		// A clash that carries no date either: the clash sentence claims a date it
		// did not fill, so the emptied one is what is left to say.
		expect(
			statusLineKind(
				{},
				{ clash: true, cleared: { sourcePostUrl: true, commissionedAt: true } }
			)
		).toBe('both_emptied');
		// Only the URL emptied, under a body saying Sona found a post and declined
		// it. The plain url_emptied sentence gives "this lookup filled nothing in
		// its place" as the reason, which contradicts that body, so the clash gets
		// a sentence naming its own reason.
		expect(statusLineKind({}, { clash: true, cleared: { sourcePostUrl: true } })).toBe(
			'clash_emptied'
		);
	});

	// The panel renders the sentence and the upload page announces it. Picked by
	// hand on either side, the two named different reasons for the same move:
	// the announcement said the result had no link to put there while the panel
	// said the post already belonged to another piece (SONA-220).
	// The panel renders these three in a paragraph of their own, on the no-match
	// and failed arms, where there is no prefill match to name. It used to decide
	// that off its own list of the same three kinds, which could drift from the
	// mapping's — and a kind in one list but not the other renders a sentence
	// with an empty site in it, or no sentence at all.
	// The sentence for what a move emptied, said with no reason attached. The
	// panel's searching arm renders it while the result that would explain the
	// blank fields is still out, and the upload page announces the same three on
	// a parent move — so a lookup that is still running is never blamed for the
	// clearing, and the two surfaces name the same fields.
	it('names what a move emptied without blaming a result', () => {
		expect(clearedLine({ sourcePostUrl: true, commissionedAt: true }, {})).toBe(
			m.admin_lookup_announce_shared_cleared()
		);
		expect(clearedLine({ sourcePostUrl: true }, {})).toBe(
			m.admin_lookup_announce_shared_cleared_source()
		);
		expect(clearedLine({ commissionedAt: true }, {})).toBe(
			m.admin_lookup_announce_shared_cleared_date()
		);
		// Nothing emptied, nothing said: the arm renders no paragraph at all.
		expect(clearedLine({}, {})).toBe(null);
		expect(clearedLine({ sourcePostUrl: false, commissionedAt: false }, {})).toBe(null);
	});

	// The operator is free to type into a field the move emptied while the
	// search is still out. Their own text is not something Sona cleared, so the
	// sentence drops that field the way the status line does — and with both
	// fields theirs again it says nothing.
	it('drops a field the operator has typed into since', () => {
		expect(
			clearedLine({ sourcePostUrl: true, commissionedAt: true }, { sourcePostUrl: true })
		).toBe(m.admin_lookup_announce_shared_cleared_date());
		expect(
			clearedLine({ sourcePostUrl: true, commissionedAt: true }, { commissionedAt: true })
		).toBe(m.admin_lookup_announce_shared_cleared_source());
		expect(
			clearedLine(
				{ sourcePostUrl: true, commissionedAt: true },
				{ sourcePostUrl: true, commissionedAt: true }
			)
		).toBe(null);
	});

	// A removal outside a new set can take out the fields and the artist at
	// once, and the live region speaks one sentence for it, not two joined.
	it('names the artist in the same sentence as the fields it cleared', () => {
		const artist = { artist: true };
		expect(clearedLine({ sourcePostUrl: true, commissionedAt: true }, {}, artist)).toBe(
			'Sona cleared the source post URL and commissioned date the last lookup filled, and the artist it selected.'
		);
		expect(clearedLine({ sourcePostUrl: true }, {}, artist)).toBe(
			'Sona cleared the source post URL the last lookup filled, and the artist it selected.'
		);
		expect(clearedLine({ commissionedAt: true }, {}, artist)).toBe(
			'Sona cleared the commissioned date the last lookup filled, and the artist it selected.'
		);
		// Off the same screen-side flags: a field typed into since is not named.
		expect(
			clearedLine({ sourcePostUrl: true, commissionedAt: true }, { sourcePostUrl: true }, artist)
		).toBe('Sona cleared the commissioned date the last lookup filled, and the artist it selected.');
		// No field left to name: the artist sentence alone.
		expect(clearedLine({}, {}, artist)).toBe(m.admin_lookup_status_artist_moved());
		expect(clearedLine({ sourcePostUrl: true }, { sourcePostUrl: true }, artist)).toBe(
			m.admin_lookup_status_artist_moved()
		);
	});

	it('answers which kinds name no post', () => {
		expect(namesNoSite('both_emptied')).toBe(true);
		expect(namesNoSite('url_emptied')).toBe(true);
		expect(namesNoSite('date_emptied')).toBe(true);
		// Every other kind names the post the prefill came from, which is exactly
		// why they cannot render where there is none.
		for (const kind of [
			'both',
			'url_only',
			'date_only',
			'url_kept',
			'date_kept',
			'clash',
			'clash_emptied',
			'clash_date_url_emptied',
			'url_and_date_emptied',
			'date_and_url_emptied',
			'none'
		] as StatusLineKind[]) {
			expect(namesNoSite(kind)).toBe(false);
			// And the mapping agrees: with no site, these say nothing at all.
			expect(statusSentence(kind, null)).toBe('');
		}
	});

	it('maps every status kind to exactly one sentence', () => {
		const kinds: StatusLineKind[] = [
			'both',
			'url_only',
			'date_only',
			'url_kept',
			'date_kept',
			'clash',
			'clash_emptied',
			'clash_date_url_emptied',
			'url_and_date_emptied',
			'date_and_url_emptied',
			'both_emptied',
			'url_emptied',
			'date_emptied'
		];
		const said = kinds.map((kind) => statusSentence(kind, 'FurAffinity'));
		// Every kind says something, and no two of them say the same thing: a kind
		// that fell through to another one's sentence would report the wrong reason.
		expect(said.filter((line) => line === '')).toEqual([]);
		expect(new Set(said).size).toBe(kinds.length);
		// Nothing to report, nothing said.
		expect(statusSentence('none', 'FurAffinity')).toBe('');
		// The three that report only an emptied field name no site — which is why
		// they are the ones a no-match, with no match to name, can still say.
		expect(statusSentence('both_emptied', null)).toBe(m.admin_lookup_status_both_emptied());
		expect(statusSentence('url_emptied', null)).toBe(m.admin_lookup_status_url_emptied());
		expect(statusSentence('date_emptied', null)).toBe(m.admin_lookup_status_date_emptied());
		// Every other kind names a post. With none to name there is nothing to say
		// rather than a sentence with an empty site in it.
		expect(statusSentence('both', null)).toBe('');
		expect(statusSentence('clash', null)).toBe('');
		// The edit page's URL belongs to the image, so the sentence there calls it
		// the operator's own rather than something the lookup left alone.
		expect(statusSentence('date_only', 'FurAffinity', { editMode: true })).toBe(
			m.admin_lookup_status_kept({ site: 'FurAffinity' })
		);
		expect(statusSentence('date_only', 'FurAffinity')).toBe(
			m.admin_lookup_status_date_only({ site: 'FurAffinity' })
		);
		// Under a clash the source post URL is never filled, and a field the
		// lookup left alone, empty or holding the operator's own URL, needs no
		// sentence: the clash kind says only the date.
		expect(statusSentence('clash', 'FurAffinity')).toBe(
			'Sona filled the commissioned date. You can change it.'
		);
		// A URL the clash CLEARED is still said, with the date or alone.
		expect(statusSentence('clash_date_url_emptied', 'FurAffinity')).toBe(
			'Sona filled the commissioned date and cleared the source post URL the last lookup filled. You can change the date.'
		);
		expect(statusSentence('clash_emptied', 'FurAffinity')).toBe(
			'Sona cleared the source post URL the last lookup filled.'
		);
	});

	// The clash panel draws the artist and the fields as one line.
	it('says what a clash did to the artist and the fields in one line', () => {
		// The common case has a sentence of its own.
		expect(clashStatusLine('clash', 'FurAffinity', { selected: 'Kuttoya' })).toBe(
			'Sona set the artist to Kuttoya and filled the commissioned date. You can change both.'
		);
		// Date filled, and the artist is the operator's or nobody's.
		expect(clashStatusLine('clash', 'FurAffinity')).toBe(
			'Sona filled the commissioned date. You can change it.'
		);
		// Artist selected, and no date the lookup can still claim.
		expect(clashStatusLine('none', 'FurAffinity', { selected: 'Kuttoya' })).toBe(
			m.admin_lookup_status_artist_set({ name: 'Kuttoya' })
		);
		// A cleared URL is never dropped for the artist: one sentence names both.
		expect(clashStatusLine('clash_date_url_emptied', 'FurAffinity', { selected: 'Kuttoya' })).toBe(
			'Sona set the artist to Kuttoya, filled the commissioned date, and cleared the source post URL the last lookup filled. You can change the artist and date.'
		);
		expect(clashStatusLine('clash_emptied', 'FurAffinity', { selected: 'Kuttoya' })).toBe(
			'Sona cleared the source post URL the last lookup filled and set the artist to Kuttoya. You can change the artist.'
		);
		// The URL and the artist this result took out, as one sentence.
		expect(clashStatusLine('clash_emptied', 'FurAffinity', { cleared: true })).toBe(
			'Sona cleared the source post URL the last lookup filled, and the artist it selected.'
		);
		// An artist this result took out, beside a date it filled.
		expect(clashStatusLine('clash', 'FurAffinity', { cleared: true })).toBe(
			'Sona filled the commissioned date and cleared the artist the last lookup selected. You can change the date.'
		);
		expect(clashStatusLine('clash_date_url_emptied', 'FurAffinity', { cleared: true })).toBe(
			'Sona filled the commissioned date and cleared the source post URL and artist the last lookup set. You can change the date and pick an artist.'
		);
		// The kinds that report only an emptied field keep their own sentence, and
		// the artist's joins it.
		expect(clashStatusLine('date_emptied', 'FurAffinity', { cleared: true })).toBe(
			`${m.admin_lookup_status_date_emptied()} ${m.admin_lookup_status_artist_moved()}`
		);
		// Nothing happened, nothing said.
		expect(clashStatusLine('none', 'FurAffinity')).toBe('');
	});

	// url_only has two causes and the kind cannot tell them apart: the post
	// carried no date, or the date field already held one. The sentence used to
	// assert the first ("That post has no date"), which is a false claim in the
	// second — it now mirrors date_only and says only what Sona did.
	it('reads url_only from both of its causes, and claims neither', () => {
		const dateless = prefillForResult(response({ matches: [match({ postedAt: null })] }), {
			sourcePostUrl: '',
			commissionedAt: ''
		});
		const dateTaken = prefillForResult(response(), {
			sourcePostUrl: '',
			commissionedAt: '2026-01-01'
		});
		expect(statusLineKind(dateless)).toBe('url_only');
		expect(statusLineKind(dateTaken)).toBe('url_only');
	});
});

/**
 * Every branch of statusLineKind against the one invariant it answers to: no
 * sentence claims a field state the screen contradicts. A row is one pair of
 * field states and the kind they have to produce, and one it() runs each — so a
 * change that flips a single row fails by name instead of disappearing into a
 * block of assertions (SONA-220).
 *
 * The five states a field can be in by the time the panel renders, and what
 * each one puts in the two records the function reads:
 *
 * - `empty`: nobody filled it, this result did not clear it, the operator has
 *   not typed in it. Both records silent.
 * - `theirs`: this result blanked what the last lookup filled and the operator
 *   has typed in it since. Cleared flag set, edited flag set, and the two
 *   disagree about the field on purpose. One state, not two: a field they
 *   refilled and one they typed into, emptied and typed into again read the
 *   same here, because the page LATCHES the typed-into flag on the first
 *   non-empty input instead of deriving it from the text. Without the latch the
 *   cleared claim comes back when they delete their text, and the panel tells
 *   them Sona cleared a field they emptied themselves (SONA-220). The sentence
 *   therefore has to be honest about both readings, which is what `forbidden`
 *   asks of it.
 * - `emptied`: blanked and still blank, and nobody has typed in it since.
 *   Cleared flag set, edited flag clear.
 * - `filled`: this result wrote it.
 * - `typed_over`: this result wrote it and the operator has typed over what it
 *   wrote. Filled record set, edited flag set, cleared flag clear — the state
 *   both pages produce when someone corrects a prefilled field, and the one no
 *   row pinned until now. Nothing about the field is the lookup's to claim: it
 *   may not say it filled it, and it may not say it was left as it was either,
 *   because it did change it (SONA-220).
 * - `held`: the operator's own text was already in it when the result landed,
 *   so no prefill touched it.
 *
 * A clash never fills the URL — `prefillForResult` skips it whatever the field
 * holds — so `url: 'filled'` and `url: 'typed_over'` have no clash rows.
 */
// The `theirs` state below is one state, not two: a field this result emptied
// and the operator has text in now reaches statusLineKind identically whether
// they refilled it or typed and deleted and typed again. Only the latch on the
// two admin pages knows the difference, and it is pinned by the markup test and
// the parent-move e2e rather than here (SONA-220).
describe('statusLineKind — the truth table', () => {
	type FieldState = 'empty' | 'theirs' | 'emptied' | 'filled' | 'typed_over' | 'held';

	interface Row {
		url: FieldState;
		date: FieldState;
		clash?: boolean;
		kind: StatusLineKind;
		/** Why that kind is the only honest one for this pair. */
		why: string;
	}

	function argsFor(row: Row): Parameters<typeof statusLineKind> {
		const filled: LookupFields = {};
		const cleared: LookupCleared = {};
		const edited: LookupEdited = {};
		if (row.url === 'filled' || row.url === 'typed_over')
			filled.sourcePostUrl = 'https://x.com/kuttoya/status/1';
		if (row.date === 'filled' || row.date === 'typed_over') filled.commissionedAt = '2026-03-04';
		if (row.url === 'theirs' || row.url === 'emptied') cleared.sourcePostUrl = true;
		if (row.date === 'theirs' || row.date === 'emptied') cleared.commissionedAt = true;
		if (row.url === 'theirs' || row.url === 'typed_over' || row.url === 'held')
			edited.sourcePostUrl = true;
		if (row.date === 'theirs' || row.date === 'typed_over' || row.date === 'held')
			edited.commissionedAt = true;
		return [filled, { clash: row.clash, edited, cleared }];
	}

	/** The claims a field in this state would contradict, whichever kind the row
	 * lands on. A field this result blanked was not left as it was. */
	function forbidden(row: Row): string[] {
		const out: string[] = [];
		if (row.url === 'emptied' || row.url === 'typed_over')
			out.push('left the source post URL as it was', 'left your source post URL as it was');
		if (row.date === 'emptied' || row.date === 'typed_over')
			out.push('left the commissioned date as it was');
		// A field the operator has typed over holds their text, not the lookup's,
		// so the sentence may not claim it filled it either.
		if (row.url === 'typed_over') out.push('filled the source post URL');
		if (row.date === 'typed_over') out.push('filled the commissioned date');
		// `theirs` covers a field they refilled and one they typed into, emptied
		// and typed into again, so the sentence has to be honest about both: it
		// may not claim the clearing they did last. "As it was" stays allowed — Sona did leave the field as they left
		// it.
		if (row.url === 'theirs') out.push('cleared the source post URL');
		if (row.date === 'theirs') out.push('cleared the commissioned date');
		return out;
	}

	const rows: Row[] = [
		// Nothing to report at all.
		{ url: 'empty', date: 'empty', kind: 'none', why: 'the result touched neither field' },
		{ url: 'empty', date: 'theirs', kind: 'none', why: 'the date on screen belongs to the operator' },
		{ url: 'empty', date: 'emptied', kind: 'date_emptied', why: 'the date went blank under them' },
		{ url: 'empty', date: 'filled', kind: 'date_only', why: 'the URL really was left as it was' },
		{ url: 'empty', date: 'held', kind: 'none', why: 'the result wrote nothing' },

		{ url: 'theirs', date: 'empty', kind: 'none', why: 'the URL on screen belongs to the operator' },
		{ url: 'theirs', date: 'theirs', kind: 'none', why: 'both fields are theirs again' },
		{
			url: 'theirs',
			date: 'emptied',
			kind: 'date_emptied',
			why: 'only the date is still blank'
		},
		{
			url: 'theirs',
			date: 'filled',
			kind: 'date_kept',
			why: 'date_only would say the URL was left as it was, and this result emptied it'
		},
		{ url: 'theirs', date: 'held', kind: 'none', why: 'the result wrote nothing' },

		{ url: 'emptied', date: 'empty', kind: 'url_emptied', why: 'the URL went blank under them' },
		{ url: 'emptied', date: 'theirs', kind: 'url_emptied', why: 'the date is theirs again' },
		{ url: 'emptied', date: 'emptied', kind: 'both_emptied', why: 'both fields went blank' },
		{
			url: 'emptied',
			date: 'filled',
			kind: 'date_and_url_emptied',
			why: 'the sentence names the fill and the clearing together'
		},
		{ url: 'emptied', date: 'held', kind: 'url_emptied', why: 'the date belongs to the operator' },

		{ url: 'filled', date: 'empty', kind: 'url_only', why: 'the date really was left as it was' },
		{
			url: 'filled',
			date: 'theirs',
			kind: 'url_kept',
			why: 'url_only would say the date was left as it was, and this result emptied it'
		},
		{
			url: 'filled',
			date: 'emptied',
			kind: 'url_and_date_emptied',
			why: 'the sentence names the fill and the clearing together'
		},
		{ url: 'filled', date: 'filled', kind: 'both', why: 'the result wrote both' },
		{ url: 'filled', date: 'held', kind: 'url_only', why: 'their date was left as it was' },

		// This result filled the field and the operator typed over what it wrote.
		// Nothing here claims the fill, and nothing says the field was left as it
		// was either — the result did change it (SONA-220).
		{ url: 'typed_over', date: 'empty', kind: 'none', why: 'the fill is theirs now and no date was written' },
		{
			url: 'typed_over',
			date: 'filled',
			kind: 'date_kept',
			why: 'date_only would say the URL was left as it was, and this result filled it'
		},
		{
			url: 'typed_over',
			date: 'emptied',
			kind: 'date_emptied',
			why: 'the date is the only field left to name'
		},
		{ url: 'typed_over', date: 'held', kind: 'none', why: 'neither field is the result\'s to claim' },
		{ url: 'typed_over', date: 'typed_over', kind: 'none', why: 'both fills are theirs now' },
		{ url: 'empty', date: 'typed_over', kind: 'none', why: 'the date on screen is theirs' },
		{
			url: 'filled',
			date: 'typed_over',
			kind: 'url_kept',
			why: 'url_only would say the date was left as it was, and this result filled it'
		},
		{
			url: 'emptied',
			date: 'typed_over',
			kind: 'url_emptied',
			why: 'the URL went blank under them and the date is theirs'
		},
		{ url: 'held', date: 'typed_over', kind: 'none', why: 'neither field is the result\'s to claim' },

		{ url: 'held', date: 'empty', kind: 'none', why: 'the result wrote nothing' },
		{ url: 'held', date: 'theirs', kind: 'none', why: 'both fields are theirs' },
		{ url: 'held', date: 'emptied', kind: 'date_emptied', why: 'the date went blank under them' },
		{ url: 'held', date: 'filled', kind: 'date_only', why: 'their URL was left as it was' },
		{ url: 'held', date: 'held', kind: 'none', why: 'the result wrote nothing' },

		// The clash half. The URL is never filled here, so the question is only
		// what the sentence may say about it.
		{ url: 'empty', date: 'empty', clash: true, kind: 'none', why: 'nothing happened to report' },
		{
			url: 'empty',
			date: 'filled',
			clash: true,
			kind: 'clash',
			why: 'the URL was empty before the clash and is empty now'
		},
		{
			url: 'empty',
			date: 'emptied',
			clash: true,
			kind: 'date_emptied',
			why: 'the clash sentence would claim a date it did not fill'
		},
		{
			url: 'theirs',
			date: 'empty',
			clash: true,
			kind: 'none',
			why: 'the URL is theirs and no date was filled'
		},
		{
			url: 'theirs',
			date: 'filled',
			clash: true,
			kind: 'clash',
			why: 'the clash sentence claims only the date, and says nothing about their URL'
		},
		{
			url: 'emptied',
			date: 'empty',
			clash: true,
			kind: 'clash_emptied',
			why: 'the clash names its own reason for the clearing'
		},
		{
			url: 'emptied',
			date: 'theirs',
			clash: true,
			kind: 'clash_emptied',
			why: 'the date is theirs again, so the clearing is all that is left to name'
		},
		{
			url: 'emptied',
			date: 'filled',
			clash: true,
			kind: 'clash_date_url_emptied',
			why: 'the URL went blank under them and the date was filled'
		},
		{
			url: 'emptied',
			date: 'emptied',
			clash: true,
			kind: 'both_emptied',
			why: 'a clash with no date to report claims no reason its body contradicts'
		},
		{
			url: 'held',
			date: 'empty',
			clash: true,
			kind: 'none',
			why: 'the result wrote nothing'
		},
		{
			url: 'held',
			date: 'filled',
			clash: true,
			kind: 'clash',
			why: 'the clash sentence claims only the date, and their URL was left alone'
		},
		{
			url: 'held',
			date: 'emptied',
			clash: true,
			kind: 'date_emptied',
			why: 'only the date changed'
		},
		{
			url: 'emptied',
			date: 'typed_over',
			clash: true,
			kind: 'clash_emptied',
			why: 'the date it filled is theirs now, so the clearing is all that is left to name'
		}
	];

	for (const row of rows) {
		const name = `${row.clash ? 'a clash with' : 'a result with'} the URL ${row.url} and the date ${row.date} reads ${row.kind}: ${row.why}`;
		it(name, () => {
			const [filled, options] = argsFor(row);
			expect(statusLineKind(filled, options)).toBe(row.kind);
			// And the sentence it picks says nothing the screen contradicts, on
			// either page — the edit page swaps one of the two mixed sentences.
			for (const editMode of [false, true]) {
				const line = statusSentence(row.kind, 'Twitter', { editMode });
				for (const claim of forbidden(row)) expect(line).not.toContain(claim);
			}
		});
	}
});

describe('stateFromResponse', () => {
	it('reads matches into the results state', async () => {
		const state = await stateFromResponse(jsonResponse(response()));
		expect(state).toMatchObject({ kind: 'results' });
		if (state.kind !== 'results') throw new Error('expected results');
		expect(state.data.matches).toHaveLength(1);
		expect(state.data.sourceClash).toBeNull();
	});

	// True only when the endpoint says so. A body without the field comes from
	// an endpoint that never checked the possible post (a rollback), and a page
	// that reads it as checked could offer a post already in the gallery.
	it('reads the possible-clash check as done only when the endpoint says it was', async () => {
		const read = async (over: Partial<LookupResponse>) => {
			const state = await stateFromResponse(jsonResponse(response(over)));
			if (state.kind !== 'results') throw new Error('expected results');
			return state.data.possibleClashChecked;
		};
		expect(await read({ possibleClashChecked: false })).toBe(false);
		expect(await read({ possibleClashChecked: true })).toBe(true);
		expect(await read({ possibleClashChecked: undefined })).toBe(false);
		expect(await read({ possibleClashChecked: 'true' as unknown as boolean })).toBe(false);
	});

	// The endpoint builds every post URL, so anything that is not an https link
	// came from something that is not the endpoint — and both the panel row and
	// the upload tile render it as an anchor the operator clicks.
	it('drops a match whose handles are not an array rather than throwing later', async () => {
		const bad = { ...match({ siteId: '8' }), handles: undefined } as unknown as ReturnType<typeof match>;
		const state = await stateFromResponse(
			jsonResponse(
				response({
					matches: [bad, match({ site: 'Twitter', siteId: '9', postUrl: 'https://twitter.com/a/status/9' })]
				})
			)
		);
		if (state.kind !== 'results') throw new Error('expected results');
		expect(state.data.matches.map((x) => x.postUrl)).toEqual(['https://twitter.com/a/status/9']);
	});

	it('drops a match whose post URL is not an https link', async () => {
		const state = await stateFromResponse(
			jsonResponse(
				response({
					matches: [
						match({ postUrl: 'javascript:alert(1)' }),
						match({ site: 'Twitter', siteId: '9', postUrl: 'https://twitter.com/a/status/9' })
					]
				})
			)
		);
		if (state.kind !== 'results') throw new Error('expected results');
		expect(state.data.matches.map((x) => x.postUrl)).toEqual(['https://twitter.com/a/status/9']);
	});

	// Something looked and something answered; the client is the one that refused
	// the result. "No match" would tell the operator their art is unindexed.
	it('reads a result whose only match has an unusable URL as unavailable', async () => {
		expect(
			await stateFromResponse(
				jsonResponse(response({ matches: [match({ postUrl: 'javascript:alert(1)' })] }))
			)
		).toEqual({ kind: 'failed', reason: 'unavailable', sent: true });
	});

	// A partial answer whose only row the client refuses still knows why
	// FuzzySearch gave none, and that reason names the remedy: a refused key goes
	// to Settings, where "unavailable" would offer a retry that fails the same way.
	it("keeps FuzzySearch's reason when a partial answer's only row has an unusable URL", async () => {
		expect(
			await stateFromResponse(
				jsonResponse(
					response({
						matches: [match({ site: 'Bluesky', postUrl: 'javascript:alert(1)' })],
						blueskySearched: true,
						fuzzysearchFailure: 'key_refused'
					})
				)
			)
		).toEqual({ kind: 'failed', reason: 'key_refused', sent: true });
	});

	// The panel keys its rows on site + siteId. The endpoint dedupes too; this is
	// the second pass, on the side that would throw each_key_duplicate.
	// The endpoint merges duplicates rather than dropping them; this pass has to
	// do the same, or the row the panel renders disagrees with the row the
	// endpoint built its clash check against.
	it('folds what only the duplicate knew into the row that stays', async () => {
		const state = await stateFromResponse(
			jsonResponse(
				response({
					matches: [
						match({
							site: 'Twitter',
							siteId: '160',
							handles: [],
							postedAt: null,
							rating: 'general',
							postUrl: 'https://twitter.com/i/status/160'
						}),
						match({
							site: 'Twitter',
							siteId: '160',
							handles: ['kuttoya'],
							postedAt: '2026-03-04T10:00:00Z',
							rating: 'adult',
							postUrl: 'https://twitter.com/kuttoya/status/160'
						})
					]
				})
			)
		);
		if (state.kind !== 'results') throw new Error('expected results');
		expect(state.data.matches).toHaveLength(1);
		const [row] = state.data.matches;
		expect(row.handles).toEqual(['kuttoya']);
		// A handle-less row's /i/status/ URL matches no stored
		// twitter.com/{handle}/status/{id}, so the merged row takes the twin's.
		expect(row.postUrl).toBe('https://twitter.com/kuttoya/status/160');
		expect(row.rating).toBe('adult');
		// And the date, or the commissioned date is unfillable from a post one of
		// the two copies dated.
		expect(row.postedAt).toBe('2026-03-04T10:00:00Z');
	});

	it('keeps one row per post and moves the duplicate hit onto it', async () => {
		const state = await stateFromResponse(
			jsonResponse(
				response({
					matches: [match(), match({ handles: ['kuttoya2'] })],
					localArtists: [{ matchIndex: 1, artists: [{ id: 4, name: 'Kuttoya' }] }]
				})
			)
		);
		if (state.kind !== 'results') throw new Error('expected results');
		expect(state.data.matches).toHaveLength(1);
		expect(state.data.localArtists).toEqual([{ matchIndex: 0, artists: [{ id: 4, name: 'Kuttoya' }] }]);
	});

	// Both hits now address one row, and the readers look a hit up with .find —
	// so the second one's artists have to join the first's rather than sit in an
	// entry nothing reads.
	it('unions the artists of two hits that land on the same row', async () => {
		const state = await stateFromResponse(
			jsonResponse(
				response({
					matches: [match(), match({ handles: ['kuttoya2'] })],
					localArtists: [
						{ matchIndex: 0, artists: [{ id: 4, name: 'Kuttoya' }] },
						{
							matchIndex: 1,
							artists: [
								{ id: 4, name: 'Kuttoya' },
								{ id: 7, name: 'Second' }
							]
						}
					]
				})
			)
		);
		if (state.kind !== 'results') throw new Error('expected results');
		expect(state.data.localArtists).toEqual([
			{
				matchIndex: 0,
				artists: [
					{ id: 4, name: 'Kuttoya' },
					{ id: 7, name: 'Second' }
				]
			}
		]);
		expect(candidateArtists(state.data).map((a) => a.name)).toEqual(['Kuttoya', 'Second']);
	});

	// localArtists and nameMatches address matches by index into the list as it
	// was sent, so dropping a match ahead of them has to move them along with it.
	it('re-addresses artist hits over a dropped match, and drops the hits for it', async () => {
		const state = await stateFromResponse(
			jsonResponse(
				response({
					matches: [
						match({ postUrl: 'javascript:alert(1)' }),
						match({ site: 'Twitter', siteId: '9', postUrl: 'https://twitter.com/a/status/9' })
					],
					localArtists: [
						{ matchIndex: 0, artists: [{ id: 1, name: 'Dropped' }] },
						{ matchIndex: 1, artists: [{ id: 2, name: 'Kept' }] }
					],
					nameMatches: [{ matchIndex: 1, artists: [{ id: 3, name: 'By name' }] }]
				})
			)
		);
		if (state.kind !== 'results') throw new Error('expected results');
		expect(state.data.localArtists).toEqual([{ matchIndex: 0, artists: [{ id: 2, name: 'Kept' }] }]);
		expect(state.data.nameMatches).toEqual([{ matchIndex: 0, artists: [{ id: 3, name: 'By name' }] }]);
		// The hit now points at the match it belongs to, so the panel still offers it.
		expect(candidateArtists(state.data).map((a) => a.name)).toEqual(['Kept']);
	});

	it('reads an empty match list as no_match', async () => {
		expect(await stateFromResponse(jsonResponse({ enabled: true, matches: [] }))).toEqual({
			kind: 'no_match',
			blueskySearched: false,
			skyseekFailure: 'unavailable'
		});
	});

	// The no-match sentence lists the sites that were checked. Bluesky is on it
	// only when the endpoint says Skyseek answered: a body without the field, or
	// with anything but true in it, must not claim a site nobody looked at.
	it.each([
		[true, true],
		[false, false],
		[undefined, false],
		['true', false],
		[1, false]
	])('carries blueskySearched %j on a no_match as %j', async (wire, expected) => {
		const state = await stateFromResponse(
			jsonResponse({ enabled: true, matches: [], blueskySearched: wire })
		);
		expect(state).toEqual({
			kind: 'no_match',
			blueskySearched: expected,
			skyseekFailure: expected ? null : 'unavailable'
		});
	});

	// SONA-243: FuzzySearch found nothing and Skyseek did not answer. The reason
	// rides on the no-match, so the panel can say why Bluesky went unchecked and
	// offer Try again only where a second send can come back different.
	const SKY_LINE = "Skyseek didn't return results, so Sona couldn't check Bluesky.";
	it.each([
		['rate_limited', 'Try again in a minute.', true],
		['unavailable', '', true],
		['too_large', 'This file is too large for Skyseek.', false],
		['invalid_image', "Skyseek couldn't read this file.", false]
	] as const)('carries Skyseek reason %s on a no_match, with its notice and retry', async (reason, rest, retry) => {
		const state = await stateFromResponse(
			jsonResponse({ enabled: true, matches: [], blueskySearched: false, skyseekFailure: reason })
		);
		expect(state).toEqual({ kind: 'no_match', blueskySearched: false, skyseekFailure: reason });
		if (state.kind !== 'no_match') throw new Error(`expected no_match, got ${state.kind}`);
		expect(unansweredNotice(state)).toEqual({ lead: SKY_LINE, rest });
		expect(unansweredLine(state)).toBe(SKY_LINE);
		expect(noMatchCanRetry(state)).toBe(retry);
	});

	// Bluesky was searched along with the rest and nothing matched: no notice,
	// and Try again stays, as before Skyseek, for a better copy of the file.
	it('has no Skyseek notice on a no_match that searched Bluesky, and keeps Try again', async () => {
		const state = await stateFromResponse(
			jsonResponse({ enabled: true, matches: [], blueskySearched: true, skyseekFailure: 'too_large' })
		);
		expect(state).toEqual({ kind: 'no_match', blueskySearched: true, skyseekFailure: null });
		if (state.kind !== 'no_match') throw new Error(`expected no_match, got ${state.kind}`);
		expect(unansweredNotice(state)).toBeNull();
		expect(unansweredLine(state)).toBeNull();
		expect(noMatchCanRetry(state)).toBe(true);
	});

	// SONA-243: a Bluesky post from Skyseek whose answer carried no distance. It
	// has no band, so it is shown and never acted on: no prefill, no rating, no
	// artist offered or applied.
	describe('a Bluesky match with no distance', () => {
		const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
		const bluesky = match({
			site: 'Bluesky',
			siteId: `${DID}/3mwwswjznmk25`,
			handles: ['artist.example'],
			distance: null,
			band: null,
			rating: null,
			postedAt: '2026-10-03T02:15:28.000Z',
			postUrl: `https://bsky.app/profile/${DID}/post/3mwwswjznmk25`
		});

		it('is rendered beside the FuzzySearch matches, in the order it was sent', async () => {
			const state = await stateFromResponse(
				jsonResponse({
					enabled: true,
					matches: [match(), bluesky],
					localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Sky Artist' }] }],
					nameMatches: [],
					sourceClash: null,
					blueskySearched: true
				})
			);
			if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
			expect(state.data.matches).toEqual([match(), bluesky]);
			expect(matchHandles(state.data.matches[1])).toBe('artist.example');
			// The prefill and the offer still come from the FurAffinity match.
			expect(pickPrefillMatch(state.data.matches)).toEqual(match());
			expect(candidateArtists(state.data)).toEqual([]);
			expect(resolveOutcome(state.data)).toBe('new');
		});

		it('on its own fills nothing and offers nothing', async () => {
			const state = await stateFromResponse(
				jsonResponse({
					enabled: true,
					matches: [bluesky],
					localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Sky Artist' }] }],
					nameMatches: [{ matchIndex: 0, artists: [{ id: 8, name: 'artist.example' }] }],
					sourceClash: null,
					blueskySearched: true
				})
			);
			// A result with rows, not a no-match: the operator gets the lead.
			if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
			expect(pickPrefillMatch(state.data.matches)).toBeNull();
			expect(resolveOutcome(state.data)).toBe('none');
			expect(candidateArtists(state.data)).toEqual([]);
			expect(nameMatchArtists(state.data)).toEqual([]);
			expect(strictestRating(state.data.matches)).toBeNull();
			expect(prefillForResult(state.data, { sourcePostUrl: '', commissionedAt: '' })).toEqual({});
		});

		it('names an unresolved poster as unknown rather than by DID', () => {
			const unresolved = { ...bluesky, handles: [] };
			expect(matchHandles(unresolved)).toBe('');
			expect(tileResultText('', 'Bluesky', null).line).toBe('Unknown poster on Bluesky');
		});

		it('is not offered as a new artist, whatever else is', () => {
			expect(canAddPosterAsArtist({ site: 'Bluesky' })).toBe(false);
			for (const site of ['FurAffinity', 'Twitter', 'Weasyl', 'e621'] as LookupSite[]) {
				expect(canAddPosterAsArtist({ site })).toBe(true);
			}
		});

		describe('a row naming the account the operator credited in their own post', () => {
			const CREDITED = 'did:plc:cccccccccccccccccccccccc';
			const credited: LookupMatch = {
				...bluesky,
				distance: 0,
				band: 'exact',
				handles: ['drawer.example'],
				creditedDids: [CREDITED]
			};

			it('is offered as a new artist, with its Bluesky profile link', () => {
				const data = response({ matches: [credited] });
				expect(canAddPosterAsArtist(credited)).toBe(true);
				expect(resolveOutcome(data)).toBe('new');
				expect(profileUrlFor('Bluesky', matchHandle(credited))).toBe(
					'https://bsky.app/profile/drawer.example'
				);
			});

			it('puts the new artist\'s profile link in the Bluesky column', () => {
				expect(seedColumn('Bluesky')).toBe('bluesky');
				expect(seedColumn('Twitter')).toBe('twitter');
				expect(seedColumn('FurAffinity')).toBe('furaffinity');
			});

			it('fills from the credited account ahead of a closer post by somebody else', () => {
				const stranger: LookupMatch = { ...bluesky, siteId: `${DID}/other`, distance: 0, band: 'exact' };
				const further: LookupMatch = { ...credited, distance: 1, band: 'strong' };
				expect(pickPrefillMatch([stranger, further])).toBe(further);
				// A FuzzySearch row still comes first, and a credit with no band fills nothing.
				const fa = match({ distance: 2, band: 'strong' });
				expect(pickPrefillMatch([stranger, further, fa])).toBe(fa);
				expect(pickPrefillMatch([stranger, { ...further, band: null }])).toBe(stranger);
			});

			// The post is the operator's own, possibly from an account they keep off
			// their site, and the source link is public on the piece.
			it('fills the date but never the source link from the operator\'s own post', () => {
				const empty = { sourcePostUrl: true, commissionedAt: true };
				expect(prefillFields(credited, empty)).toEqual({ commissionedAt: '2026-10-03' });
				expect(prefillFields({ ...credited, creditedDids: undefined }, empty)).toEqual({
					sourcePostUrl: credited.postUrl,
					commissionedAt: '2026-10-03'
				});
				expect(
					prefillForResult(response({ matches: [credited] }), { sourcePostUrl: '', commissionedAt: '' })
				).toEqual({ commissionedAt: '2026-10-03' });
			});

			it('is named as a mention, and never as an unknown poster when its handle did not resolve', () => {
				expect(matchWhoKind(credited)).toBe('mentioned');
				expect(matchWhoKind({ ...credited, handles: [] })).toBe('mentioned_unnamed');
				expect(matchWhoKind(bluesky)).toBe('poster');
				expect(matchWhoKind({ ...bluesky, handles: [] })).toBe('unknown');
			});

			it('is the existing artist when the credited account is in the artist list', () => {
				const data = response({
					matches: [credited],
					localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Drawer' }] }]
				});
				expect(resolveOutcome(data)).toBe('existing');
			});

			it('offers nobody when the credited account has no handle to name', () => {
				const data = response({ matches: [{ ...credited, handles: [] }] });
				expect(resolveOutcome(data)).toBe('none');
			});

			// The reported case: Bluesky served the operator's own copy a few bits
			// off, so the row came back "possible" and the panel offered nothing.
			describe('when the post is only a possible match', () => {
				const loose: LookupMatch = { ...credited, distance: 5, band: 'possible' };

				it('still offers the credited account as a new artist, and fills the date', () => {
					const data = response({ matches: [loose] });
					expect(pickPrefillMatch(data.matches)).toBe(loose);
					expect(resolveOutcome(data)).toBe('new');
					expect(prefillForResult(data, { sourcePostUrl: '', commissionedAt: '' })).toEqual({
						commissionedAt: '2026-10-03'
					});
				});

				it('still offers the artist the credited account already is', () => {
					const data = response({
						matches: [loose],
						localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Drawer' }] }]
					});
					expect(resolveOutcome(data)).toBe('existing');
					expect(candidateArtists(data).map((a) => a.id)).toEqual([7]);
				});

				it('gives way to a confident match from another site', () => {
					const fa = match({ distance: 2, band: 'strong' });
					expect(pickPrefillMatch([fa, loose])).toBe(fa);
				});

				it('comes before a closer copy somebody else posted on Bluesky', () => {
					const stranger: LookupMatch = { ...credited, creditedDids: undefined, distance: 2, band: 'strong' };
					expect(pickPrefillMatch([stranger, loose])).toBe(loose);
				});

				it('selects the artist the credited account already is', () => {
					const data = response({
						matches: [loose],
						localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Drawer' }] }]
					});
					expect(autoSelectArtist(data)).toEqual({ id: 7, name: 'Drawer' });
				});

				it('selects that artist when the piece is already in the gallery too', () => {
					const data = response({
						matches: [loose],
						localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Drawer' }] }],
						sourceClash: {
							imageId: 4,
							title: 'Beach',
							isVariant: false,
							parentImageId: null,
							variantCount: 0,
							thumbnailUrl: null,
							artistName: null,
							width: null,
							height: null
						}
					});
					expect(autoSelectArtist(data)).toEqual({ id: 7, name: 'Drawer' });
				});

				it('selects nobody while another site names a different account', () => {
					const fa = match({ distance: 2, band: 'strong' });
					const data = response({
						matches: [fa, loose],
						localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Drawer' }] }]
					});
					expect(differingAccounts(data)).not.toBeNull();
					expect(autoSelectArtist(data)).toBeNull();
				});

				it('decides nothing when somebody else posted it, or the distance is unknown', () => {
					const stranger: LookupMatch = { ...loose, creditedDids: undefined };
					expect(resolveOutcome(response({ matches: [stranger] }))).toBe('none');
					expect(resolveOutcome(response({ matches: [{ ...loose, band: null }] }))).toBe('none');
				});
			});

			describe('when the post credits several accounts', () => {
				const FRIEND = 'did:plc:dddddddddddddddddddddddd';
				const several: LookupMatch = {
					...credited,
					handles: ['friend.example', 'drawer.example'],
					creditedDids: [FRIEND, CREDITED]
				};
				const accounts = (drawer: Array<{ id: number; name: string }> = [], friend: typeof drawer = []) => [
					{
						matchIndex: 0,
						accounts: [
							{ did: FRIEND, handle: 'friend.example', artists: friend },
							{ did: CREDITED, handle: 'drawer.example', artists: drawer }
						]
					}
				];

				// The reported case: the artist is the second account mentioned, and
				// reading the row's first handle would offer the friend.
				it('asks which account made the piece, each as an account to add', () => {
					const data = response({ matches: [several], creditedAccounts: accounts() });
					expect(resolveOutcome(data)).toBe('credited');
					expect(creditedPicks(data)).toEqual([
						{ kind: 'new', key: 'new:friend.example', handle: 'friend.example' },
						{ kind: 'new', key: 'new:drawer.example', handle: 'drawer.example' }
					]);
					expect(defaultCreditedPick(creditedPicks(data))).toBe('');
					expect(autoSelectArtist(data)).toBeNull();
				});

				it('selects nobody when both accounts are in the artist list', () => {
					const data = response({
						matches: [several],
						creditedAccounts: accounts([{ id: 7, name: 'Drawer' }], [{ id: 8, name: 'Friend' }])
					});
					expect(autoSelectArtist(data)).toBeNull();
				});

				it('opens on the one account already in the artist list', () => {
					const data = response({
						matches: [several],
						// The row's own hit cannot say which account the artist came from.
						localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Drawer' }] }],
						creditedAccounts: accounts([{ id: 7, name: 'Drawer' }])
					});
					expect(resolveOutcome(data)).toBe('credited');
					const picks = creditedPicks(data);
					expect(picks.map((p) => p.key)).toEqual(['new:friend.example', 'artist:7']);
					expect(picks[1]).toMatchObject({ kind: 'artist', name: 'Drawer', handle: 'drawer.example' });
					expect(defaultCreditedPick(picks)).toBe('artist:7');
					// Not offered as the one artist the result names.
					expect(candidateArtists(data)).toEqual([]);
					// One of the two is in the list, so that one is selected.
					expect(autoSelectArtist(data)).toEqual({ id: 7, name: 'Drawer' });
				});

				it('picks for the operator only when exactly one account is in the list', () => {
					const data = response({
						matches: [several],
						creditedAccounts: accounts([{ id: 7, name: 'Drawer' }], [{ id: 8, name: 'Friend' }])
					});
					expect(creditedPicks(data).map((p) => p.key)).toEqual(['artist:8', 'artist:7']);
					expect(defaultCreditedPick(creditedPicks(data))).toBe('');
				});

				it('never opens on an artist the post did not credit', () => {
					const stranger: LookupMatch = { ...bluesky, siteId: `${DID}/other`, distance: 0, band: 'exact' };
					const outside = { matchIndex: 1, artists: [{ id: 8, name: 'Poster' }] };
					// Only the other row's artist is in the list: a choice, not the default.
					const none = response({
						matches: [several, stranger],
						localArtists: [outside],
						creditedAccounts: accounts()
					});
					expect(creditedPicks(none).map((p) => p.key)).toEqual([
						'new:friend.example',
						'new:drawer.example',
						'artist:8'
					]);
					expect(defaultCreditedPick(creditedPicks(none))).toBe('');
					// One credited account is in the list too: it is the default.
					const one = response({
						matches: [several, stranger],
						localArtists: [outside],
						creditedAccounts: accounts([{ id: 7, name: 'Drawer' }])
					});
					expect(defaultCreditedPick(creditedPicks(one))).toBe('artist:7');
				});

				// The pick list opens on the credited account, but another row names
				// a different local artist, so the choice stays the operator's.
				it('selects nobody when another row names an artist the post did not credit', () => {
					const stranger: LookupMatch = { ...bluesky, siteId: `${DID}/other`, distance: 0, band: 'exact' };
					const data = response({
						matches: [several, stranger],
						localArtists: [{ matchIndex: 1, artists: [{ id: 8, name: 'Poster' }] }],
						creditedAccounts: accounts([{ id: 7, name: 'Drawer' }])
					});
					expect(autoSelectArtist(data)).toBeNull();
				});

				// Two of the operator's posts come back together: one credits the
				// artist alone, the other credits two accounts.
				it('selects nobody when a second post credits another artist in the list', () => {
					const second: LookupMatch = { ...several, siteId: `${several.siteId}-second` };
					const both = (friend: Array<{ id: number; name: string }>) =>
						response({
							matches: [credited, second],
							localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Drawer' }] }],
							creditedAccounts: [
								{
									matchIndex: 1,
									accounts: [
										{ did: FRIEND, handle: 'friend.example', artists: friend },
										{ did: CREDITED, handle: 'drawer.example', artists: [{ id: 7, name: 'Drawer' }] }
									]
								}
							]
						});
					expect(autoSelectArtist(both([{ id: 8, name: 'Friend' }]))).toBeNull();
					// The second post naming only the same artist changes nothing.
					expect(autoSelectArtist(both([]))).toEqual({ id: 7, name: 'Drawer' });
				});

				it('turns the added account into its artist once the operator creates it', () => {
					const data = response({ matches: [several], creditedAccounts: accounts() });
					const after = withCreatedArtist(data, { id: 9, name: 'Drawer' }, '@Drawer.example');
					expect(creditedPicks(after).map((p) => p.key)).toEqual(['new:friend.example', 'artist:9']);
					expect(defaultCreditedPick(creditedPicks(after))).toBe('artist:9');
					// A second create for the same account adds nothing.
					expect(withCreatedArtist(after, { id: 9, name: 'Drawer' }, 'drawer.example')).toEqual(after);
				});

				it('leaves an account whose handle did not resolve out of the picks', () => {
					const data = response({
						matches: [{ ...several, handles: ['drawer.example'] }],
						creditedAccounts: [
							{
								matchIndex: 0,
								accounts: [
									{ did: FRIEND, handle: null, artists: [] },
									{ did: CREDITED, handle: 'drawer.example', artists: [] }
								]
							}
						]
					});
					expect(creditedPicks(data).map((p) => p.key)).toEqual(['new:drawer.example']);
				});

				it('reads the accounts from the answer, and drops what is not one', async () => {
					const state = await stateFromResponse(
						jsonResponse({
							...response({ matches: [several] }),
							creditedAccounts: [
								...accounts([{ id: 7, name: 'Drawer' }]),
								{ matchIndex: 5, accounts: [] },
								{ matchIndex: 0, accounts: 'nobody' },
								null
							]
						})
					);
					if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
					expect(state.data.creditedAccounts).toEqual(accounts([{ id: 7, name: 'Drawer' }]));
					expect(resolveOutcome(state.data)).toBe('credited');
				});

				it('offers nobody with no band, or from an answer that lists no accounts', () => {
					expect(resolveOutcome(response({ matches: [{ ...several, band: null }] }))).toBe('none');
					expect(resolveOutcome(response({ matches: [several] }))).toBe('none');
				});

				it('gives way to a FuzzySearch match, which names the artist itself', () => {
					const fa = match({ distance: 0, band: 'exact' });
					const data = response({
						matches: [fa, several],
						localArtists: [{ matchIndex: 1, artists: [{ id: 8, name: 'Friend' }] }],
						creditedAccounts: [{ ...accounts([], [{ id: 8, name: 'Friend' }])[0], matchIndex: 1 }]
					});
					expect(creditedPicks(data)).toEqual([]);
					// The friend is in the artist list, and is not offered as the artist.
					expect(candidateArtists(data)).toEqual([]);
					expect(resolveOutcome(data)).not.toBe('existing');
					// And the friend, mentioned first, is not set against the FurAffinity poster.
					expect(differingAccounts(data)).toBeNull();
				});
			});

			it('still leaves an ordinary poster without the offer', () => {
				expect(canAddPosterAsArtist({ ...bluesky, creditedDids: [] })).toBe(false);
			});
		});

		it('links a handle to its bsky.app profile, kept inside its path segment', () => {
			expect(profileUrlFor('Bluesky', '@artist.example')).toBe(
				'https://bsky.app/profile/artist.example'
			);
			expect(profileUrlFor('Bluesky', 'artist.example/post/x?y')).toBe(
				'https://bsky.app/profile/artist.example%2Fpost%2Fx%3Fy'
			);
		});
	});

	// Skyseek reports a distance on FuzzySearch's scale, so an exact or strong
	// Bluesky post is a confident match: it fills the form, and a poster the
	// operator already holds is offered. A poster they do not hold is NOT offered
	// as a new artist: whoever posted a picture on Bluesky may have commissioned
	// or reposted it.
	describe('a confident Bluesky match', () => {
		const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
		const POST = `https://bsky.app/profile/${DID}/post/3mwwswjznmk25`;
		const bluesky = match({
			site: 'Bluesky',
			siteId: `${DID}/3mwwswjznmk25`,
			handles: ['artist.example'],
			distance: 0,
			band: 'exact',
			rating: null,
			postedAt: '2026-10-03T02:15:28.000Z',
			postUrl: POST
		});
		const skyArtist = { matchIndex: 0, artists: [{ id: 7, name: 'Sky Artist', pieces: 3 }] };

		it('fills the source post URL and date, and the sentence names Bluesky', () => {
			const data = response({ matches: [bluesky] });
			const filled = prefillForResult(data, { sourcePostUrl: '', commissionedAt: '' });
			expect(filled).toEqual({ sourcePostUrl: POST, commissionedAt: '2026-10-03' });
			expect(statusSentence(statusLineKind(filled), 'Bluesky')).toBe(
				'Sona filled the source post URL and commissioned date from the Bluesky post. You can change both before you save.'
			);
		});

		it('never overwrites what the operator already typed', () => {
			const data = response({ matches: [bluesky] });
			expect(
				prefillForResult(data, { sourcePostUrl: 'https://example.com/mine', commissionedAt: '2026-01-01' })
			).toEqual({});
		});

		it('offers the local artist whose Bluesky link matched', () => {
			const data = response({ matches: [bluesky], localArtists: [skyArtist] });
			expect(resolveOutcome(data)).toBe('existing');
			expect(candidateArtists(data)).toEqual([{ id: 7, name: 'Sky Artist', pieces: 3, site: 'Bluesky' }]);
			expect(matchHandle(matchForArtist(data, 7))).toBe('artist.example');
		});

		it('is "unlinked" for a poster not in the artist list, with no new-artist offer', () => {
			const data = response({ matches: [bluesky] });
			expect(resolveOutcome(data)).toBe('unlinked');
			expect(canAddPosterAsArtist(bluesky)).toBe(false);
			// A by-name collision is the 'new' outcome's prompt, and stays out of it.
			const named = response({
				matches: [bluesky],
				nameMatches: [{ matchIndex: 0, artists: [{ id: 8, name: 'artist.example' }] }]
			});
			expect(resolveOutcome(named)).toBe('unlinked');
			expect(candidateArtists(named)).toEqual([]);
		});

		it('is "none" when no handle resolved: there is nobody to name', () => {
			const data = response({ matches: [{ ...bluesky, handles: [] }] });
			expect(resolveOutcome(data)).toBe('none');
			// The post is still what the form is filled from.
			expect(prefillForResult(data, { sourcePostUrl: '', commissionedAt: '' }).sourcePostUrl).toBe(POST);
		});

		it('yields to a FuzzySearch match the endpoint sorted ahead of it', () => {
			const data = response({ matches: [match(), bluesky] });
			expect(pickPrefillMatch(data.matches)).toEqual(match());
			expect(resolveOutcome(data)).toBe('new');
		});

		// A confident Bluesky row counts toward the local artists like any other
		// site's. When it and another site name two different local artists, the
		// operator picks: nothing chooses FurAffinity's for them.
		it('is a cross-site pick when another site names a different local artist', () => {
			const data = response({
				matches: [match(), bluesky],
				localArtists: [{ matchIndex: 0, artists: [{ id: 9, name: 'Fur Artist' }] }, { ...skyArtist, matchIndex: 1 }]
			});
			expect(resolveOutcome(data)).toBe('ambiguous');
			expect(isCrossSiteAmbiguity(data)).toBe(true);
			expect(candidateArtists(data)).toEqual([
				{ id: 9, name: 'Fur Artist', site: 'FurAffinity' },
				{ id: 7, name: 'Sky Artist', pieces: 3, site: 'Bluesky' }
			]);
			expect(matchForArtist(data, 9)?.site).toBe('FurAffinity');
			expect(matchForArtist(data, 7)?.site).toBe('Bluesky');
			// The pick list is the question, so no second callout asks it again.
			expect(differingAccounts(data)).toBeNull();
			// The form is still filled from the FurAffinity post.
			expect(pickPrefillMatch(data.matches)?.site).toBe('FurAffinity');
		});

		it('is one "existing" answer when both sites name the same local artist', () => {
			const data = response({
				matches: [match(), bluesky],
				localArtists: [
					{ matchIndex: 0, artists: [{ id: 7, name: 'Sky Artist', pieces: 3 }] },
					{ ...skyArtist, matchIndex: 1 }
				]
			});
			expect(resolveOutcome(data)).toBe('existing');
			expect(candidateArtists(data).map((c) => c.id)).toEqual([7]);
			// "kuttoya" and "artist.example" share nothing as text, and the local
			// artist they both map to is what says they are one person.
			expect(differingAccounts(data)).toBeNull();
		});

		it('offers the Bluesky poster\'s local artist beside an unknown poster elsewhere, and says they differ', () => {
			const data = response({
				matches: [match({ handles: ['alice'] }), { ...bluesky, handles: ['bob.bsky.social'] }],
				localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] }]
			});
			expect(resolveOutcome(data)).toBe('existing');
			expect(candidateArtists(data)).toEqual([{ id: 7, name: 'Bob', site: 'Bluesky' }]);
			expect(matchHandle(matchForArtist(data, 7))).toBe('bob.bsky.social');
			// The prefill precedence is untouched: FurAffinity still fills the form.
			expect(matchHandle(pickPrefillMatch(data.matches))).toBe('alice');
			// `a` is the account the offer is about, `b` the one that disagrees.
			const differing = differingAccounts(data);
			expect(differing?.a.site).toBe('Bluesky');
			expect(matchHandle(differing?.a ?? null)).toBe('bob.bsky.social');
			expect(differing?.b.site).toBe('FurAffinity');
			expect(matchHandle(differing?.b ?? null)).toBe('alice');
		});

		// The operator decides between the two: the local Bluesky poster is the
		// primary offer, and the unknown FurAffinity poster is the second one.
		it('also offers the unknown FurAffinity poster as a new artist when the local artist is the Bluesky poster', () => {
			const data = response({
				matches: [match({ handles: ['alice'] }), { ...bluesky, handles: ['bob.bsky.social'] }],
				localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] }]
			});
			expect(resolveOutcome(data)).toBe('existing');
			expect(addOtherPosterSeed(data)).toEqual({ handle: 'alice', site: 'FurAffinity', linkable: true });
			// Creating that artist records it on the FurAffinity row it was seeded
			// from, so the result becomes the pick between the two and the offer goes.
			const created = withCreatedArtist(data, { id: 8, name: 'alice' });
			expect(resolveOutcome(created)).toBe('ambiguous');
			expect(addOtherPosterSeed(created)).toBeNull();
		});

		it('seeds a name only for an unknown poster on a site Sona holds no column for', () => {
			const data = response({
				matches: [
					match({ site: 'Weasyl', handles: ['alice'] }),
					{ ...bluesky, handles: ['bob.bsky.social'] }
				],
				localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] }]
			});
			expect(addOtherPosterSeed(data)).toEqual({ handle: 'alice', site: 'Weasyl', linkable: false });
		});

		// A Bluesky handle on a subdomain of a custom domain can name the same
		// person as the bare name elsewhere. The warning still asks the operator to
		// check, but the poster is not offered as a second artist.
		it('does not offer a poster whose name is a label of the local artist\'s custom Bluesky domain', () => {
			const data = response({
				matches: [
					match({ site: 'Twitter', handles: ['kuttoya'] }),
					{ ...bluesky, handles: ['art.kuttoya.com'] }
				],
				localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Kuttoya Art' }] }]
			});
			expect(resolveOutcome(data)).toBe('existing');
			expect(differingAccounts(data)).not.toBeNull();
			expect(addOtherPosterSeed(data)).toBeNull();
		});

		// A domain label two people share is not a name they share: the warning
		// has to stay for "github" beside "alice.github.io".
		it('still warns when the only thing two handles share is a domain label', () => {
			const data = response({
				matches: [
					match({ site: 'Twitter', handles: ['github'] }),
					{ ...bluesky, handles: ['alice.github.io'] }
				]
			});
			expect(differingAccounts(data)).not.toBeNull();
		});

		it('still reads a different name under a custom Bluesky domain as a different account', () => {
			const data = response({
				matches: [
					match({ site: 'Twitter', handles: ['alice'] }),
					{ ...bluesky, handles: ['art.kuttoya.com'] }
				],
				localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Kuttoya' }] }]
			});
			expect(differingAccounts(data)).not.toBeNull();
			expect(addOtherPosterSeed(data)).toEqual({ handle: 'alice', site: 'Twitter', linkable: true });
		});

		// The handles share nothing, but the local artist already has the other
		// poster's handle as its name: a second artist would be a duplicate.
		it('does not offer a poster whose handle is already a local artist name', () => {
			const data = response({
				matches: [
					match({ site: 'Twitter', handles: ['kuttoya'] }),
					{ ...bluesky, handles: ['studio.example.com'] }
				],
				localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Kuttoya' }] }],
				nameMatches: [{ matchIndex: 0, artists: [{ id: 7, name: 'Kuttoya' }] }]
			});
			expect(differingAccounts(data)).not.toBeNull();
			expect(addOtherPosterSeed(data)).toBeNull();
		});

		// A name match on some other artist says nothing about the one on offer,
		// so the second answer stays one click away.
		it('keeps the offer when the name match is a different local artist', () => {
			const data = response({
				matches: [
					match({ site: 'Twitter', handles: ['alice'] }),
					{ ...bluesky, handles: ['bob.bsky.social'] }
				],
				localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] }],
				nameMatches: [{ matchIndex: 0, artists: [{ id: 9, name: 'Alice' }] }]
			});
			expect(addOtherPosterSeed(data)).toEqual({ handle: 'alice', site: 'Twitter', linkable: true });
		});

		it('never offers an unknown Bluesky poster as a new artist beside a local artist', () => {
			const data = response({
				matches: [match(), { ...bluesky, handles: ['bob.bsky.social'] }],
				localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Kuttoya' }] }]
			});
			expect(resolveOutcome(data)).toBe('existing');
			expect(differingAccounts(data)?.b.site).toBe('Bluesky');
			expect(addOtherPosterSeed(data)).toBeNull();
		});

		it('offers nothing extra when the sources agree, or under any other outcome', () => {
			// Both rows name the same local artist: no disagreement.
			expect(
				addOtherPosterSeed(
					response({
						matches: [match(), bluesky],
						localArtists: [
							{ matchIndex: 0, artists: [{ id: 7, name: 'Sky Artist' }] },
							{ ...skyArtist, matchIndex: 1 }
						]
					})
				)
			).toBeNull();
			// The same person under each site's spelling.
			expect(
				addOtherPosterSeed(
					response({
						matches: [match(), { ...bluesky, handles: ['kuttoya.bsky.social'] }],
						localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] }]
					})
				)
			).toBeNull();
			// 'new' already offers the prefill poster as its primary action.
			expect(
				addOtherPosterSeed(response({ matches: [match(), { ...bluesky, handles: ['bob.bsky.social'] }] }))
			).toBeNull();
		});

		// The warning pairs the local artist with the first account that differs,
		// here the Bluesky poster. The FurAffinity poster fills the form and differs
		// from the local artist too, so it is still the one offered.
		it('offers the prefill poster even when the warning names a different account', () => {
			const data = response({
				matches: [
					{ ...bluesky, handles: ['carol.bsky.social'] },
					match({ handles: ['alice'], distance: 1, band: 'strong' }),
					match({ site: 'Twitter', siteId: '99', handles: ['bob'], distance: 1, band: 'strong', postUrl: 'https://twitter.com/bob/status/99' })
				],
				localArtists: [{ matchIndex: 2, artists: [{ id: 7, name: 'Bob' }] }]
			});
			expect(resolveOutcome(data)).toBe('existing');
			expect(differingAccounts(data)?.b.site).toBe('Bluesky');
			expect(matchHandle(pickPrefillMatch(data.matches))).toBe('alice');
			expect(addOtherPosterSeed(data)).toEqual({ handle: 'alice', site: 'FurAffinity', linkable: true });
			// The prefill poster under the local artist's own spelling is the same
			// person, so there is nothing else to offer.
			const same = response({
				...data,
				matches: [data.matches[0], match({ handles: ['Bob_'], distance: 1, band: 'strong' }), data.matches[2]]
			});
			expect(addOtherPosterSeed(same)).toBeNull();
		});

		it('offers nothing when the prefill reads like any of the artist\'s rows, not only the first', () => {
			// Bob is the artist on Twitter and, as alice.example, on Bluesky. The
			// FurAffinity "alice" that fills the form is that same person, so the
			// warning about Carol must not come with an offer to add alice.
			const data = response({
				matches: [
					match({ handles: ['alice'] }),
					match({ site: 'Twitter', siteId: '99', handles: ['bob'], distance: 1, band: 'strong' }),
					{ ...bluesky, handles: ['alice.example'] },
					{
						...bluesky,
						siteId: 'did:plc:cccccccccccccccccccccccc/3carol',
						postUrl: 'https://bsky.app/profile/did:plc:cccccccccccccccccccccccc/post/3carol',
						handles: ['carol.example']
					}
				],
				localArtists: [
					{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] },
					{ matchIndex: 2, artists: [{ id: 7, name: 'Bob' }] }
				]
			});
			expect(resolveOutcome(data)).toBe('existing');
			expect(differingAccounts(data)).not.toBeNull();
			expect(addOtherPosterSeed(data)).toBeNull();
		});

		it('keeps the offer when the artist is named on the prefill\'s site and on another', () => {
			// FurAffinity alice fills the form. Bob is the artist on FurAffinity and
			// on Bluesky, and the FurAffinity row comes first. The warning names
			// alice against Bluesky Bob, and alice is still one click away.
			const data = response({
				matches: [
					match({ handles: ['alice'] }),
					match({ siteId: '77', handles: ['bob'], distance: 1, band: 'strong', postUrl: 'https://www.furaffinity.net/view/77/' }),
					{ ...bluesky, handles: ['bob.example'], distance: 1, band: 'strong' }
				],
				localArtists: [
					{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] },
					{ matchIndex: 2, artists: [{ id: 7, name: 'Bob' }] }
				]
			});
			expect(resolveOutcome(data)).toBe('existing');
			expect(differingAccounts(data)).not.toBeNull();
			expect(addOtherPosterSeed(data)).toEqual({ handle: 'alice', site: 'FurAffinity', linkable: true });
		});

		it('offers the prefill poster by the first handle that reads as one', () => {
			const data = response({
				matches: [match({ handles: ['@', 'alice'] }), { ...bluesky, handles: ['bob.bsky.social'] }],
				localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] }]
			});
			expect(addOtherPosterSeed(data)).toEqual({ handle: 'alice', site: 'FurAffinity', linkable: true });
		});

		it('offers nothing extra when the differing poster is not the one that fills the form', () => {
			// The prefill row is a FurAffinity post by the local artist; the
			// differing Twitter account is another row and fills nothing.
			const data = response({
				matches: [
					match(),
					match({ site: 'Twitter', siteId: '99', handles: ['someone_else'], distance: 1 })
				],
				localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Kuttoya' }] }]
			});
			expect(resolveOutcome(data)).toBe('existing');
			expect(differingAccounts(data)?.b.site).toBe('Twitter');
			expect(addOtherPosterSeed(data)).toBeNull();
		});

		// The upload page's variant-tile warning reads the same candidates, so a
		// Bluesky row's local artist raises it, beside another site or alone.
		it('raises the different-artist warning from a Bluesky row beside another site', () => {
			const repro = response({
				matches: [match({ handles: ['alice'] }), { ...bluesky, handles: ['bob.bsky.social'] }],
				localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] }]
			});
			expect(differentArtistMatch(repro, 3)?.site).toBe('Bluesky');
			expect(differentArtistMatch(repro, 7)).toBeNull();
			const both = response({
				matches: [bluesky, match()],
				localArtists: [skyArtist, { matchIndex: 1, artists: [{ id: 9, name: 'Fur Artist' }] }]
			});
			// The first confident match with a hit is the one named.
			expect(differentArtistMatch(both, 3)?.site).toBe('Bluesky');
			// Either of the two it names is not "different".
			expect(differentArtistMatch(both, 9)).toBeNull();
			expect(differentArtistMatch(both, 7)).toBeNull();
			expect(differentArtistMatch(both, 0)).toBeNull();
			expect(differentArtistMatch(response({ matches: [bluesky], localArtists: [skyArtist] }), 3)?.site).toBe(
				'Bluesky'
			);
		});

		it('is "ambiguous" when two confident Bluesky rows name two local artists', () => {
			const OTHER_DID = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
			const other = {
				...bluesky,
				siteId: `${OTHER_DID}/3mwwswjznmk26`,
				postUrl: `https://bsky.app/profile/${OTHER_DID}/post/3mwwswjznmk26`,
				handles: ['other.example']
			};
			const data = response({
				matches: [bluesky, other],
				localArtists: [skyArtist, { matchIndex: 1, artists: [{ id: 8, name: 'Other' }] }]
			});
			expect(resolveOutcome(data)).toBe('ambiguous');
			expect(candidateArtists(data).map((c) => c.id)).toEqual([7, 8]);
		});

		it('still offers its local artist beside a merely possible match from another site', () => {
			const data = response({
				matches: [bluesky, match({ distance: 5, band: 'possible' })],
				localArtists: [skyArtist]
			});
			expect(resolveOutcome(data)).toBe('existing');
			expect(candidateArtists(data)).toEqual([{ id: 7, name: 'Sky Artist', pieces: 3, site: 'Bluesky' }]);
			expect(matchHandle(matchForArtist(data, 7))).toBe('artist.example');
		});

		it('raises no rating itself, and leaves the others their own', () => {
			expect(strictestRating([bluesky])).toBeNull();
			expect(ratingTag(strictestRating([bluesky]))).toBeNull();
			expect(strictestRating([bluesky, match({ rating: 'adult' })])).toEqual({
				rating: 'adult',
				sites: ['FurAffinity']
			});
		});

		it('reads the clash sentence the same as any other site when the post is already a source', () => {
			const filled = { commissionedAt: '2026-10-03' };
			expect(statusSentence(statusLineKind(filled, { clash: true }), 'Bluesky')).toBe(
				'Sona filled the commissioned date. You can change it.'
			);
		});

		it('reads on a variant tile like any other confident match', () => {
			expect(tileResultText('artist.example', 'Bluesky', 'exact').line).toBe(
				'artist.example on Bluesky · Exact match'
			);
		});
	});

	// Two confident matches on two sites that name different accounts get a
	// callout. The outcome is whatever it was; the callout only tells the operator
	// to look at both posts before clicking.
	describe('differingAccounts', () => {
		const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
		function sky(handle: string | null, over: Partial<LookupMatch> = {}): LookupMatch {
			return match({
				site: 'Bluesky',
				siteId: `${DID}/3mwwswjznmk25`,
				handles: handle ? [handle] : [],
				distance: 0,
				band: 'exact',
				rating: null,
				postUrl: `https://bsky.app/profile/${DID}/post/3mwwswjznmk25`,
				...over
			});
		}
		const pair = (data: LookupResponse) => {
			const found = differingAccounts(data);
			return found ? [`${matchHandle(found.a)}@${found.a.site}`, `${matchHandle(found.b)}@${found.b.site}`] : null;
		};

		it('names two unknown posters on two sites, and leaves the outcome alone', () => {
			const data = response({ matches: [match({ handles: ['alice'] }), sky('bob.example')] });
			expect(pair(data)).toEqual(['alice@FurAffinity', 'bob.example@Bluesky']);
			expect(resolveOutcome(data)).toBe('new');
			// With Bluesky as the prefill's only rival gone, the same poster alone is quiet.
			expect(pair(response({ matches: [match({ handles: ['alice'] })] }))).toBeNull();
		});

		it('names a local artist\'s account against an unknown poster elsewhere', () => {
			const data = response({
				matches: [match({ handles: ['alice'] }), sky('bob.example')],
				localArtists: [{ matchIndex: 0, artists: [{ id: 4, name: 'Alice' }] }]
			});
			expect(resolveOutcome(data)).toBe('existing');
			expect(pair(data)).toEqual(['alice@FurAffinity', 'bob.example@Bluesky']);
		});

		it('keeps an unlinked outcome and still says so', () => {
			const data = response({
				matches: [
					match({ site: 'Weasyl', siteId: '5', handles: ['alice'], postUrl: 'https://www.weasyl.com/view/5' }),
					sky('bob.example')
				]
			});
			expect(resolveOutcome(data)).toBe('unlinked');
			expect(pair(data)).toEqual(['alice@Weasyl', 'bob.example@Bluesky']);
		});

		// One person, spelled the way each site spells them.
		it.each([
			['Kuttoya', 'kuttoya.bsky.social'],
			['kuttoya_art', 'Kuttoya-Art.example.com'],
			['@kuttoya', 'kuttoya.example'],
			['kut.toya', 'kuttoya.bsky.social']
		])('reads %s and %s as the same account', (fa, bsky) => {
			expect(differingAccounts(response({ matches: [match({ handles: [fa] }), sky(bsky)] }))).toBeNull();
		});

		it('compares the first label of a Bluesky handle only, not its domain', () => {
			// "social" is in the Bluesky handle, and it is the domain, not the name.
			const data = response({ matches: [match({ handles: ['social'] }), sky('bob.bsky.social')] });
			expect(pair(data)).toEqual(['social@FurAffinity', 'bob.bsky.social@Bluesky']);
		});

		it('is quiet when any one of a match\'s handles agrees', () => {
			const data = response({
				matches: [match({ handles: ['studio', 'kuttoya'] }), sky('kuttoya.example')]
			});
			expect(differingAccounts(data)).toBeNull();
		});

		it('never fires for a match with no poster', () => {
			const e621 = match({ site: 'e621', siteId: '7', handles: [], postUrl: 'https://e621.net/posts/7' });
			expect(differingAccounts(response({ matches: [e621, sky('bob.example')] }))).toBeNull();
			expect(differingAccounts(response({ matches: [match({ handles: ['alice'] }), e621] }))).toBeNull();
			expect(differingAccounts(response({ matches: [match({ handles: ['alice'] }), sky(null)] }))).toBeNull();
			// A handle with nothing to compare in it is no poster either.
			expect(differingAccounts(response({ matches: [match({ handles: ['alice'] }), sky('---')] }))).toBeNull();
		});

		// AppView resolved no handle, but the row matched Bob by DID: it stands for
		// Bob, so an exact match for another account elsewhere still differs, and
		// the callout names that side by the artist.
		it('names a row by the first handle the comparison could read', () => {
			const data = response({ matches: [match({ handles: ['@', 'alice'] }), sky('bob.example')] });
			const found = differingAccounts(data);
			if (!found) throw new Error('expected a disagreement');
			expect(differingAccountName(data, found.a)).toBe('alice');
			expect(differingAccountName(data, found.b)).toBe('bob.example');
		});

		it('keeps a Bluesky row linked to a local artist by DID in the comparison when no handle resolved', () => {
			const data = response({
				matches: [match({ handles: ['alice'] }), sky(null)],
				localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Bob' }] }]
			});
			expect(resolveOutcome(data)).toBe('existing');
			const found = differingAccounts(data);
			if (!found) throw new Error('expected a disagreement');
			expect(found.a.site).toBe('Bluesky');
			expect(found.b.site).toBe('FurAffinity');
			expect(differingAccountName(data, found.a)).toBe('Bob');
			expect(differingAccountName(data, found.b)).toBe('alice');
			const sentence = m.admin_lookup_sources_differ({
				a: differingAccountName(data, found.a),
				siteA: siteLabel(found.a.site),
				b: differingAccountName(data, found.b),
				siteB: siteLabel(found.b.site)
			});
			expect(sentence).toContain('Bob on Bluesky');
			expect(sentence).toContain('alice on FurAffinity');
			// The FurAffinity poster fills the form and is not Bob, so it is offered too.
			expect(addOtherPosterSeed(data)).toEqual({ handle: 'alice', site: 'FurAffinity', linkable: true });
			// A second local artist on the FurAffinity row makes it the pick list instead.
			const picks = response({
				...data,
				localArtists: [...data.localArtists, { matchIndex: 0, artists: [{ id: 4, name: 'Alice' }] }]
			});
			expect(resolveOutcome(picks)).toBe('ambiguous');
			expect(differingAccounts(picks)).toBeNull();
		});

		it('skips a handle-less prefill match and compares the ones that name somebody', () => {
			const twitter = match({ site: 'Twitter', siteId: '9', handles: ['carol'], postUrl: 'https://twitter.com/carol/status/9' });
			const data = response({ matches: [match({ handles: [] }), twitter, sky('bob.example')] });
			expect(pair(data)).toEqual(['carol@Twitter', 'bob.example@Bluesky']);
		});

		it('ignores a match too loose to act on', () => {
			const loose = sky('bob.example', { distance: 5, band: 'possible' });
			expect(differingAccounts(response({ matches: [match({ handles: ['alice'] }), loose] }))).toBeNull();
			const unbanded = sky('bob.example', { distance: null, band: null });
			expect(differingAccounts(response({ matches: [match({ handles: ['alice'] }), unbanded] }))).toBeNull();
		});

		// Two local artists make the outcome ambiguous, and its pick list already
		// asks which of them it is. It does not show a third account that no pick
		// stands for, so that one still gets the callout.
		it('is quiet under the ambiguous outcome between the picks, and names an unlinked poster on a third site', () => {
			const twitter = match({
				site: 'Twitter',
				siteId: '9',
				handles: ['carol'],
				postUrl: 'https://twitter.com/carol/status/9'
			});
			const picks = [
				{ matchIndex: 0, artists: [{ id: 9, name: 'Fur Artist' }] },
				{ matchIndex: 1, artists: [{ id: 7, name: 'Sky Artist' }] }
			];
			const data = response({ matches: [match({ handles: ['kuttoya'] }), sky('artist.example'), twitter], localArtists: picks });
			expect(resolveOutcome(data)).toBe('ambiguous');
			expect(pair(data)).toEqual(['kuttoya@FurAffinity', 'carol@Twitter']);
			// The two picks alone disagree, and the pick list is that question.
			expect(differingAccounts(response({ matches: [match({ handles: ['kuttoya'] }), sky('artist.example')], localArtists: picks }))).toBeNull();
			// A third row under one pick's handle is that pick, not a third account.
			const same = { ...twitter, handles: ['Kuttoya_'] };
			expect(differingAccounts(response({ matches: [match({ handles: ['kuttoya'] }), sky('artist.example'), same], localArtists: picks }))).toBeNull();
		});

		// Two local artists on the one FurAffinity row: the pick list holds two
		// FurAffinity artists and nothing of the Bluesky poster.
		it('names a Bluesky poster no pick stands for when two picks come from one site', () => {
			const data = response({
				matches: [match({ handles: ['kuttoya'] }), sky('bob.example')],
				localArtists: [{ matchIndex: 0, artists: [{ id: 9, name: 'Fur Artist' }, { id: 7, name: 'Other Artist' }] }]
			});
			expect(resolveOutcome(data)).toBe('ambiguous');
			expect(isCrossSiteAmbiguity(data)).toBe(false);
			expect(pair(data)).toEqual(['kuttoya@FurAffinity', 'bob.example@Bluesky']);
			// The same poster under Bluesky's spelling is represented by the row.
			expect(
				differingAccounts(response({ ...data, matches: [match({ handles: ['kuttoya'] }), sky('kuttoya.bsky.social')] }))
			).toBeNull();
		});

		// The first row names two accounts and agrees with each of the others,
		// but those two share nothing with each other.
		it('compares every pair of sites, not only each site with the first', () => {
			const twitter = match({ site: 'Twitter', siteId: '9', handles: ['alice'], postUrl: 'https://twitter.com/alice/status/9' });
			const data = response({ matches: [match({ handles: ['alice', 'bob'] }), twitter, sky('bob.bsky.social')] });
			expect(pair(data)).toEqual(['alice@Twitter', 'bob.bsky.social@Bluesky']);
			expect(resolveOutcome(data)).toBe('new');
			// With the two agreeing as well, nothing differs.
			expect(
				differingAccounts(response({ matches: [match({ handles: ['alice', 'bob'] }), twitter, sky('alice.bsky.social')] }))
			).toBeNull();
		});

		it('compares across sites only: two posters on one site are not a disagreement between sources', () => {
			const data = response({
				matches: [
					sky('alice.example'),
					sky('bob.example', {
						siteId: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/3mwwswjznmk26',
						postUrl: 'https://bsky.app/profile/did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/post/3mwwswjznmk26'
					})
				]
			});
			expect(differingAccounts(data)).toBeNull();
		});

		it('keeps non-Latin handles apart instead of reducing them to nothing', () => {
			const data = response({ matches: [match({ handles: ['アリス'] }), sky('bob.example')] });
			expect(pair(data)).toEqual(['アリス@FurAffinity', 'bob.example@Bluesky']);
			expect(
				differingAccounts(response({ matches: [match({ handles: ['アリス'] }), match({ site: 'Twitter', siteId: '9', handles: ['アリス'] })] }))
			).toBeNull();
		});

		it('fills its sentence with both accounts and both sites', () => {
			const found = differingAccounts(response({ matches: [match({ handles: ['alice'] }), sky('bob.example')] }));
			if (!found) throw new Error('expected a disagreement');
			const sentence = m.admin_lookup_sources_differ({
				a: matchHandle(found.a),
				siteA: siteLabel(found.a.site),
				b: matchHandle(found.b),
				siteB: siteLabel(found.b.site)
			});
			expect(sentence).toContain('alice on FurAffinity');
			expect(sentence).toContain('bob.example on Bluesky');
		});
	});

	describe('isConfident', () => {
		it('is true for exact and strong, and for nothing else', () => {
			expect(isConfident(match({ band: 'exact' }))).toBe(true);
			expect(isConfident(match({ band: 'strong' }))).toBe(true);
			expect(isConfident(match({ band: 'possible' }))).toBe(false);
			expect(isConfident(match({ band: null }))).toBe(false);
		});

		it('is true for a possible match on a post of the operator\'s that credits somebody', () => {
			const did = 'did:plc:cccccccccccccccccccccccc';
			expect(isConfident(match({ band: 'possible', creditedDids: [did] }))).toBe(true);
			expect(isConfident(match({ band: 'possible', creditedDids: [] }))).toBe(false);
			expect(isConfident(match({ band: null, creditedDids: [did] }))).toBe(false);
		});

		// The readers that act on a match all go through it: a possible match
		// fills nothing, rates nothing and names no local artist.
		it('is the gate on the prefill, the rating and the artist offer alike', () => {
			const data = response({
				matches: [match({ distance: 5, band: 'possible', rating: 'adult' })],
				localArtists: [{ matchIndex: 0, artists: [{ id: 4, name: 'Kuttoya' }] }]
			});
			expect(pickPrefillMatch(data.matches)).toBeNull();
			expect(strictestRating(data.matches)).toBeNull();
			expect(candidateArtists(data)).toEqual([]);
			expect(matchForArtist(data, 4)).toBeNull();
		});
	});

	// A result one of the two services did not contribute to. It is still a
	// result: the rows render and every offer works. The state carries which
	// service is missing so the panel can say what the rows do not cover.
	describe('a partial answer', () => {
		const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
		const bluesky = match({
			site: 'Bluesky',
			siteId: `${DID}/3mwwswjznmk25`,
			handles: ['artist.example'],
			rating: null,
			postUrl: `https://bsky.app/profile/${DID}/post/3mwwswjznmk25`
		});
		const wire = (over: Record<string, unknown>) =>
			jsonResponse({
				enabled: true,
				matches: [bluesky],
				localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Sky Artist' }] }],
				nameMatches: [],
				sourceClash: null,
				blueskySearched: true,
				...over
			});

		it.each(['key_refused', 'rate_limited', 'too_large', 'invalid_image', 'unavailable'] as const)(
			'is a result that names FuzzySearch as missing, with the reason %s',
			async (reason) => {
				const state = await stateFromResponse(wire({ fuzzysearchFailure: reason }));
				if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
				expect(unansweredService(state.data)).toEqual({ service: 'fuzzysearch', reason });
				// The Bluesky rows work as they do in a whole answer.
				expect(resolveOutcome(state.data)).toBe('existing');
				expect(pickPrefillMatch(state.data.matches)?.site).toBe('Bluesky');
				expect(lookupSentFile(state)).toBe(true);
			}
		);

		it('names Skyseek as missing when Bluesky was not searched', async () => {
			for (const blueskySearched of [false, undefined, 'true']) {
				const state = await stateFromResponse(wire({ matches: [match()], localArtists: [], blueskySearched }));
				if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
				// A response that names no reason reads as an outage, the one that a
				// retry can end.
				expect(unansweredService(state.data)).toEqual({ service: 'skyseek', reason: 'unavailable' });
			}
		});

		it.each(['rate_limited', 'too_large', 'invalid_image', 'unavailable'] as const)(
			'carries the Skyseek reason %s off the wire',
			async (reason) => {
				const state = await stateFromResponse(
					wire({ matches: [match()], localArtists: [], blueskySearched: false, skyseekFailure: reason })
				);
				if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
				expect(unansweredService(state.data)).toEqual({ service: 'skyseek', reason });
			}
		);

		// Same rule as fuzzysearchFailure: a value this client does not know still
		// says Skyseek gave nothing, and never reads as a refused file.
		it('reads an unknown Skyseek reason as unavailable', async () => {
			for (const junk of ['key_refused', 'nope', true, 1, {}, null]) {
				const state = await stateFromResponse(
					wire({ matches: [match()], localArtists: [], blueskySearched: false, skyseekFailure: junk })
				);
				if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
				expect(unansweredService(state.data)).toEqual({ service: 'skyseek', reason: 'unavailable' });
			}
		});

		it('names nobody when Bluesky was searched, whatever the Skyseek field says', async () => {
			const state = await stateFromResponse(wire({ skyseekFailure: 'too_large' }));
			if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
			expect(unansweredService(state.data)).toBeNull();
			expect(unansweredCanRetry(state.data)).toBe(false);
		});

		it('names nobody when both answered', async () => {
			for (const fuzzysearchFailure of [null, undefined]) {
				const state = await stateFromResponse(wire({ fuzzysearchFailure }));
				if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
				expect(unansweredService(state.data)).toBeNull();
				expect(unansweredLine(state.data)).toBeNull();
			}
		});

		// A reason this client does not know still means FuzzySearch gave no rows.
		// Reading it as "answered" would present Bluesky-only rows as the whole search.
		it('reads an unknown failure value as unavailable, never as an answer', async () => {
			for (const junk of ['from_commission', 'nope', true, 1, {}]) {
				const state = await stateFromResponse(wire({ fuzzysearchFailure: junk }));
				if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
				expect(unansweredService(state.data)).toEqual({ service: 'fuzzysearch', reason: 'unavailable' });
			}
		});

		it('says a different sentence for each missing service', async () => {
			const noFuzzy = await stateFromResponse(wire({ fuzzysearchFailure: 'unavailable' }));
			const noSky = await stateFromResponse(wire({ matches: [match()], blueskySearched: false }));
			if (noFuzzy.kind !== 'results' || noSky.kind !== 'results') throw new Error('expected results');
			expect(unansweredLine(noFuzzy.data)).toBe(m.admin_lookup_partial_fuzzysearch());
			expect(unansweredLine(noSky.data)).toBe(m.admin_lookup_partial_skyseek());
			expect(unansweredLine(noFuzzy.data)).not.toBe(unansweredLine(noSky.data));
		});

		// FuzzySearch often did answer: it refused the key, limited the site, or
		// refused the file. The notice says the reason the failed state would, and
		// Try again is offered only where a second send can come back different.
		// The warning sentence is the lead; the reason and advice are the rest,
		// which the panel renders beneath it in the body style.
		const FUZZY_LINE =
			"FuzzySearch didn't return results, so Sona only has Bluesky posts to show. It couldn't check FurAffinity, Weasyl, e621, or Twitter.";
		it.each([
			[
				'invalid_image',
				"FuzzySearch couldn't read this file. If none of these is the artist, add the artist by hand.",
				false
			],
			[
				'too_large',
				'This file is too large for FuzzySearch. If none of these is the artist, add the artist by hand.',
				false
			],
			['key_refused', "FuzzySearch didn't accept your API key. Check the key in Settings.", false],
			[
				'rate_limited',
				'FuzzySearch is limiting how often your site can search right now. Try again in a minute.',
				true
			],
			['unavailable', '', true]
		] as const)('with FuzzySearch reason %s, says why and offers a retry only if one can work', async (reason, rest, retry) => {
			const state = await stateFromResponse(wire({ fuzzysearchFailure: reason }));
			if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
			expect(unansweredNotice(state.data)).toEqual({ lead: FUZZY_LINE, rest });
			expect(unansweredCanRetry(state.data)).toBe(retry);
			// The variant tile keeps the one sentence, which is true for every reason.
			expect(unansweredLine(state.data)).toBe(FUZZY_LINE);
		});

		// Skyseek refuses a file the way FuzzySearch does (413, or 400/415/422), and
		// a second send is refused again. The sentence stays the same for every
		// reason; only the retry follows it.
		// A refused file names its reason, since nothing else on screen says why the
		// retry is missing. A rate limit says when to try again; an outage needs
		// nothing: Try again is there.
		const SKY_LINE = "Skyseek didn't return results, so Sona couldn't check Bluesky.";
		it.each([
			['rate_limited', 'Try again in a minute.', true],
			['unavailable', '', true],
			['too_large', 'This file is too large for Skyseek.', false],
			['invalid_image', "Skyseek couldn't read this file.", false]
		] as const)('with Skyseek reason %s, says why and offers a retry only if one can work', async (reason, rest, retry) => {
			const state = await stateFromResponse(
				wire({ matches: [match()], blueskySearched: false, skyseekFailure: reason })
			);
			if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
			expect(unansweredNotice(state.data)).toEqual({ lead: SKY_LINE, rest });
			expect(unansweredCanRetry(state.data)).toBe(retry);
			// The variant tile keeps the one sentence.
			expect(unansweredLine(state.data)).toBe(SKY_LINE);
		});

		it('has no notice and no retry when both answered', async () => {
			const state = await stateFromResponse(wire({}));
			if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
			expect(unansweredNotice(state.data)).toBeNull();
			expect(unansweredCanRetry(state.data)).toBe(false);
		});

		// Japanese joins sentences with no space after "。".
		it('joins the Japanese sentences without a space', async () => {
			const state = await stateFromResponse(wire({ fuzzysearchFailure: 'key_refused' }));
			if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
			setLocale('ja', { reload: false });
			try {
				expect(unansweredNotice(state.data)).toEqual({
					lead: 'FuzzySearchから結果を取得できなかったため、表示できるのはBlueskyの投稿だけです。FurAffinity・Weasyl・e621・Twitterは確認できていません。',
					rest: 'FuzzySearchがAPIキーを受け付けませんでした。設定のキーを確認してください。'
				});
				const file = await stateFromResponse(wire({ fuzzysearchFailure: 'too_large' }));
				if (file.kind !== 'results') throw new Error(`expected results, got ${file.kind}`);
				expect(unansweredNotice(file.data)).toEqual({
					lead: 'FuzzySearchから結果を取得できなかったため、表示できるのはBlueskyの投稿だけです。FurAffinity・Weasyl・e621・Twitterは確認できていません。',
					rest: 'このファイルはFuzzySearchには大きすぎます。この中にアーティストがいない場合は、手で入力してください。'
				});
			} finally {
				setLocale(baseLocale, { reload: false });
			}
		});

		// The failed state has no rows to choose from, so a refused file still
		// orders the artist by hand there, and the two advice lines keep their
		// whole wording: the partial notice's shorter hints are its own.
		it.each([
			['too_large', 'This file is too large for FuzzySearch.', 'Add the artist by hand.'],
			['invalid_image', "FuzzySearch couldn't read this file.", 'Add the artist by hand.'],
			[
				'rate_limited',
				'FuzzySearch is limiting how often your site can search right now.',
				'Try again in a minute, or add the artist by hand. Your upload is unaffected.'
			],
			[
				'key_refused',
				"FuzzySearch didn't accept your API key.",
				'Check the key in Settings, or add the artist by hand. Your upload is unaffected.'
			]
		] as const)('gives the failed state for %s its lead and advice', (reason, lead, hint) => {
			expect(upstreamReasonBody(reason)).toBe(lead);
			expect(failReasonHint(reason)).toBe(hint);
		});

		// The failed state's footer reads the same rule, so the two cannot drift.
		it('lets a failed lookup retry only for a limit or an outage', () => {
			const reasons: LookupFailReason[] = [
				'key_refused',
				'rate_limited',
				'too_large',
				'invalid_image',
				'unavailable',
				'signed_out',
				'no_key',
				'gone',
				'from_commission'
			];
			expect(reasons.filter(retryCanSucceed)).toEqual(['rate_limited', 'unavailable']);
		});

		// The endpoint answers this case as the failure itself. A 200 that carries
		// both a failure and no rows must not read as "nothing matched" on sites
		// nobody searched.
		it('is a failure, not a no-match, when the failure comes with no rows', async () => {
			expect(
				await stateFromResponse(wire({ matches: [], localArtists: [], fuzzysearchFailure: 'rate_limited' }))
			).toEqual({ kind: 'failed', reason: 'rate_limited', sent: true });
		});

		it('keeps the last prefill only when FuzzySearch is missing and no row is confident', async () => {
			const lead = { ...bluesky, distance: null, band: null };
			const keeps = async (over: Record<string, unknown>) =>
				resultKeepsLastPrefill(await stateFromResponse(wire({ localArtists: [], ...over })));
			// A rate limit and a Bluesky lead: nothing speaks against the last post.
			expect(await keeps({ matches: [lead], fuzzysearchFailure: 'rate_limited' })).toBe(true);
			// A confident Bluesky row is a replacement, with or without FuzzySearch.
			expect(await keeps({ matches: [bluesky], fuzzysearchFailure: 'rate_limited' })).toBe(false);
			// Skyseek missing and only a weak FuzzySearch row: the filled post may be
			// a Bluesky one nobody looked for.
			const weak = match({ distance: 5, band: 'possible' });
			expect(await keeps({ matches: [weak], blueskySearched: false, skyseekFailure: 'rate_limited' })).toBe(true);
			expect(await keeps({ matches: [match()], blueskySearched: false, skyseekFailure: 'rate_limited' })).toBe(false);
			// Both services answered and nothing is confident: a completed answer.
			expect(await keeps({ matches: [lead] })).toBe(false);
			// A completed no-match clears; one where Skyseek never answered does not.
			expect(resultKeepsLastPrefill({ kind: 'no_match', blueskySearched: true, skyseekFailure: null })).toBe(false);
			expect(
				resultKeepsLastPrefill({ kind: 'no_match', blueskySearched: false, skyseekFailure: 'rate_limited' })
			).toBe(true);
			expect(resultKeepsLastPrefill({ kind: 'failed', reason: 'rate_limited', sent: true })).toBe(false);
		});

		it('survives the created-artist fold, so the notice does not vanish after a create', async () => {
			const state = await stateFromResponse(wire({ localArtists: [], fuzzysearchFailure: 'key_refused' }));
			if (state.kind !== 'results') throw new Error(`expected results, got ${state.kind}`);
			const after = withCreatedArtist(state.data, { id: 12, name: 'New' });
			// The fold ran: the new artist is a local hit on one of the matches.
			expect(after.localArtists.flatMap((hit) => hit.artists.map((a) => a.id))).toContain(12);
			expect(unansweredService(after)).toEqual({ service: 'fuzzysearch', reason: 'key_refused' });
		});
	});

	// An empty list says nobody has this piece. A 200 with no list at all, or one
	// whose `matches` is not an array, says nothing about the piece: the response
	// is malformed and nobody looked. Reading it as no_match told the operator
	// their art is unindexed, which is a different and wrong fact.
	it('refuses to call an unusable 200 a no_match, with or without a match list', async () => {
		expect(await stateFromResponse(jsonResponse({ enabled: true }))).toEqual({
			kind: 'failed',
			reason: 'unavailable',
			sent: true
		});
		expect(await stateFromResponse(jsonResponse({ enabled: true, matches: 'x' }))).toEqual({
			kind: 'failed',
			reason: 'unavailable',
			sent: true
		});
		// And the disclosure still reads the endpoint rather than assuming: a body
		// that says the file never left is taken at its word.
		expect(await stateFromResponse(jsonResponse({ enabled: true, forwarded: false }))).toEqual({
			kind: 'failed',
			reason: 'unavailable',
			sent: false
		});
		// The refused-list branch below it states the same rule.
		expect(
			await stateFromResponse(
				jsonResponse({ enabled: true, forwarded: false, matches: [{ site: 'nowhere' }] })
			)
		).toEqual({ kind: 'failed', reason: 'unavailable', sent: false });
	});

	// The upstream side: FuzzySearch answered, so the bytes had already gone out
	// and the endpoint says so with forwarded: true.
	it('maps an upstream failure by the body error, not by the status', async () => {
		const cases = [
			['key_refused', 424],
			['rate_limited', 429],
			['too_large', 413],
			['invalid_image', 422],
			['unavailable', 502]
		] as const;
		for (const [error, status] of cases) {
			expect(
				await stateFromResponse(
					jsonResponse({ enabled: true, error, forwarded: true }, status)
				)
			).toEqual({
				kind: 'failed',
				reason: error,
				sent: true
			});
		}
	});

	// The gate side: the endpoint's own checks answer too_large and invalid_image
	// with the same reasons and statuses FuzzySearch's 413/400 arrive as, so only
	// `forwarded` tells them apart — and the disclosure hangs on it.
	it('reads a gate refusal off forwarded, however it is reasoned', async () => {
		const cases = [
			['too_large', 413],
			['invalid_image', 422],
			['unavailable', 502]
		] as const;
		for (const [error, status] of cases) {
			expect(
				await stateFromResponse(
					jsonResponse({ enabled: true, error, forwarded: false }, status)
				)
			).toEqual({
				kind: 'failed',
				reason: error,
				sent: false
			});
		}
	});

	// The exits the endpoint answers by throwing (no file in the multipart body,
	// a bad image id) carry no `error` field — SvelteKit serializes the error
	// body — but they do carry forwarded: false, and a private image must not be
	// reported as having reached FuzzySearch. The 404 of a deleted image has its
	// own reason; it is pinned below.
	it('reads a SvelteKit error body as unavailable and not sent', async () => {
		for (const [body, status] of [
			[{ message: 'No file provided', forwarded: false }, 400],
			[{ message: 'Invalid image id', forwarded: false }, 400]
		] as const) {
			expect(await stateFromResponse(jsonResponse(body, status))).toEqual({
				kind: 'failed',
				reason: 'unavailable',
				sent: false
			});
		}
	});

	// An endpoint that says nothing about which side refused is one this client
	// cannot date, so the disclosure errs toward saying the file went.
	it('counts a failure body with no forwarded field as sent', async () => {
		expect(await stateFromResponse(jsonResponse({ enabled: true, error: 'too_large' }, 413))).toEqual({
			kind: 'failed',
			reason: 'too_large',
			sent: true
		});
	});

	it('treats an expired admin session as "sign in again", never as a refused key', async () => {
		// The admin gate answers with plain text, so this must not be parsed.
		const gate = new Response('Unauthorized', {
			status: 401,
			headers: { 'content-type': 'text/plain' }
		});
		expect(await stateFromResponse(gate)).toEqual({
			kind: 'failed',
			reason: 'signed_out',
			sent: false
		});
	});

	it('falls back to unavailable for a body it cannot read', async () => {
		const html = new Response('<html>proxy</html>', {
			status: 200,
			headers: { 'content-type': 'text/html' }
		});
		expect(await stateFromResponse(html)).toEqual({
			kind: 'failed',
			reason: 'unavailable',
			sent: true
		});

		const broken = new Response('{', { status: 200, headers: { 'content-type': 'application/json' } });
		expect(await stateFromResponse(broken)).toEqual({
			kind: 'failed',
			reason: 'unavailable',
			sent: true
		});

		const unknownError = jsonResponse({ enabled: true, error: 'something new' }, 500);
		expect(await stateFromResponse(unknownError)).toEqual({
			kind: 'failed',
			reason: 'unavailable',
			sent: true
		});
	});

	// The endpoint answers enabled:false before it reads the body, so the file
	// was never forwarded and the private-image notice must not claim it was.
	// Its own reason too: nothing was asked of FuzzySearch, so the panel points
	// at Settings instead of saying FuzzySearch didn't answer.
	it('treats a key that went away mid-session as a missing key, not an outage', async () => {
		const state = await stateFromResponse(jsonResponse({ enabled: false }));
		expect(state).toEqual({
			kind: 'failed',
			reason: 'no_key',
			sent: false
		});
		expect(lookupSentFile(state)).toBe(false);
	});

	// The image was deleted between the page load and the click. The endpoint's
	// shaped 404 names no `error`, so the generic mapping read it as an outage
	// and the panel said FuzzySearch didn't answer — about a lookup FuzzySearch
	// was never asked to run.
	it('treats a deleted image as gone, not as an outage', async () => {
		const state = await stateFromResponse(
			jsonResponse({ message: 'Image not found', forwarded: false }, 404)
		);
		expect(state).toEqual({ kind: 'failed', reason: 'gone', sent: false });
		expect(lookupSentFile(state)).toBe(false);
	});

	// Only the shaped body. A 404 that DOES name a reason keeps it — 'gone' is
	// the client's reading of a body with nothing to read, not a status map.
	it('keeps the error a 404 names, where it names one', async () => {
		expect(
			await stateFromResponse(jsonResponse({ enabled: true, error: 'rate_limited' }, 404))
		).toEqual({ kind: 'failed', reason: 'rate_limited', sent: true });
	});

	// Art from a commission entry is refused before anything is read (SONA-236).
	// Unknown to the client, it would read as an outage that may have sent the
	// file, and the panel would offer Try again and the private-image notice.
	it('reads the entry-art refusal as its own reason, with nothing sent', async () => {
		const state = await stateFromResponse(
			jsonResponse({ enabled: true, error: 'from_commission', forwarded: false }, 409)
		);
		expect(state).toEqual({ kind: 'failed', reason: 'from_commission', sent: false });
		expect(lookupSentFile(state)).toBe(false);
	});
});

describe('lookupSentFile', () => {
	// The disclosure is about the FILE having left the browser, not about the
	// lookup having worked: it belongs on a failure just as much as on a result.
	it('is true for every outcome the request actually reached', () => {
		expect(lookupSentFile({ kind: 'results', data: response() })).toBe(true);
		expect(lookupSentFile({ kind: 'no_match', blueskySearched: false, skyseekFailure: 'unavailable' })).toBe(true);
		for (const reason of ['key_refused', 'rate_limited', 'unavailable'] as const) {
			expect(lookupSentFile({ kind: 'failed', reason, sent: true })).toBe(true);
		}
	});

	// The two refusals that happen before any request goes out: runLookup's own
	// size check, and the admin gate's 401. Claiming the file went out would be a
	// false disclosure.
	it('is false for the refusals that never left the browser', () => {
		expect(lookupSentFile({ kind: 'failed', reason: 'too_large', sent: false })).toBe(false);
		expect(lookupSentFile({ kind: 'failed', reason: 'signed_out', sent: false })).toBe(false);
	});

	// The reason alone cannot answer this: too_large and invalid_image each come
	// from a gate that runs before anything is forwarded AND from FuzzySearch
	// answering 413/400 after the file was sent. The flag is what decides.
	it('reads the flag, not the reason', () => {
		for (const reason of ['too_large', 'invalid_image'] as const) {
			expect(lookupSentFile({ kind: 'failed', reason, sent: true })).toBe(true);
			expect(lookupSentFile({ kind: 'failed', reason, sent: false })).toBe(false);
		}
	});

	it('says nothing before an outcome exists', () => {
		expect(lookupSentFile({ kind: 'idle' })).toBe(false);
		expect(lookupSentFile({ kind: 'searching' })).toBe(false);
	});
});

// What the upload page's catch puts on the tile when applying a settled result
// threw. The request itself is over by then, so the only question the flag
// answers is whether the bytes ever left — and only a failure knows.
describe('sentAfterApplyThrew', () => {
	it.each([
		['a failure the browser refused to send', { kind: 'failed', reason: 'too_large', sent: false }, false],
		['a failure that went out', { kind: 'failed', reason: 'rate_limited', sent: true }, true],
		['a result', { kind: 'results', data: response() }, true],
		['a no-match', { kind: 'no_match', blueskySearched: false, skyseekFailure: 'unavailable' }, true],
		// Cancelled or re-fired, never a state the request settles on: it reaches
		// this only if the capture itself is what threw, and by then the request
		// had gone out.
		['a state still searching', { kind: 'searching' }, true]
	] as [string, LookupState, boolean][])('is %s -> %s', (_label, settled, expected) => {
		expect(sentAfterApplyThrew(settled)).toBe(expected);
	});

	// A throw early enough that nothing was captured: the request was already in
	// flight, so it errs the same way runLookup's own network catch does.
	it('assumes the file went when it captured nothing', () => {
		expect(sentAfterApplyThrew(null)).toBe(true);
	});
});

describe('runLookup', () => {
	it('refuses an oversized file before sending anything', async () => {
		let called = false;
		const file = new File(['x'], 'big.png', { type: 'image/png' });
		Object.defineProperty(file, 'size', { value: LOOKUP_MAX_BYTES + 1 });
		const state = await runLookup(
			{ file },
			{
				fetchFn: (async () => {
					called = true;
					return jsonResponse(response());
				}) as unknown as typeof fetch
			}
		);
		expect(state).toEqual({ kind: 'failed', reason: 'too_large', sent: false });
		expect(called).toBe(false);
	});

	// The other origin of the same two reasons: FuzzySearch answered 413 or 400
	// after the file had already gone out, so the disclosure has to say so. The
	// endpoint's `forwarded` is what separates this from the same reasons raised
	// by its own gates, which the case below pins.
	it('marks a size or format refusal that came back from FuzzySearch as sent', async () => {
		for (const [error, status] of [
			['too_large', 413],
			['invalid_image', 400]
		] as const) {
			const state = await runLookup(
				{ imageId: 1 },
				{
					fetchFn: (async () =>
						jsonResponse(
							{ enabled: true, error, forwarded: true },
							status
						)) as unknown as typeof fetch
				}
			);
			expect(state).toEqual({ kind: 'failed', reason: error, sent: true });
			expect(lookupSentFile(state)).toBe(true);
		}
	});

	// The edit page holds no bytes to size-check, so a stored image the endpoint
	// refuses is refused there — same reason, same status, nothing forwarded.
	it('marks a size or format refusal raised by the endpoint gate as not sent', async () => {
		for (const [error, status] of [
			['too_large', 413],
			['invalid_image', 422]
		] as const) {
			const state = await runLookup(
				{ imageId: 1 },
				{
					fetchFn: (async () =>
						jsonResponse(
							{ enabled: true, error, forwarded: false },
							status
						)) as unknown as typeof fetch
				}
			);
			expect(state).toEqual({ kind: 'failed', reason: error, sent: false });
			expect(lookupSentFile(state)).toBe(false);
		}
	});

	it('posts a file as multipart', async () => {
		let body: unknown;
		await runLookup(
			{ file: new File(['x'], 'a.png', { type: 'image/png' }) },
			{
				fetchFn: (async (_url: string, init: RequestInit) => {
					body = init.body;
					return jsonResponse(response({ matches: [] }));
				}) as unknown as typeof fetch
			}
		);
		expect(body).toBeInstanceOf(FormData);
		expect((body as FormData).get('file')).toBeInstanceOf(File);
	});

	it('posts a stored image by id, never by URL', async () => {
		let seen: { url?: string; body?: unknown } = {};
		await runLookup(
			{ imageId: 7 },
			{
				fetchFn: (async (url: string, init: RequestInit) => {
					seen = { url, body: init.body };
					return jsonResponse(response({ matches: [] }));
				}) as unknown as typeof fetch
			}
		);
		expect(seen.url).toBe('/api/admin/artist-lookup');
		expect(JSON.parse(String(seen.body))).toEqual({ imageId: 7 });
	});

	it('reads a rejected request as unavailable', async () => {
		const state = await runLookup(
			{ imageId: 1 },
			{ fetchFn: (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch }
		);
		expect(state).toEqual({ kind: 'failed', reason: 'unavailable', sent: true });
	});
});

// Who drew the post, asked after the matches come back (SONA-244).
describe('the identity check', () => {
	const NOBODY = {
		finding: { kind: 'none', similar: null },
		registry: 'checked',
		refurrer: 'answered',
		retryAfter: null,
		credits: false
	};
	const SAVED = { id: 1, name: 'Test Artist' };

	/** Both endpoints, recording what each was sent. */
	function endpoints(lookup: LookupResponse, identity: () => Response | Promise<Response>) {
		const sent: { url: string; body: unknown }[] = [];
		const fetchFn = (async (url: string, init: RequestInit) => {
			sent.push({ url, body: init.body });
			return url.endsWith('artist-identity') ? identity() : jsonResponse(lookup);
		}) as unknown as typeof fetch;
		return { sent, fetchFn };
	}

	it('has the matches before anybody is asked who drew the post', async () => {
		const { sent, fetchFn } = endpoints(response(), () => new Promise(() => {}));
		const state = await runLookup({ imageId: 7 }, { fetchFn });
		expect(state.kind === 'results' && state.data.matches).toHaveLength(1);
		expect(sent.map((x) => x.url)).toEqual(['/api/admin/artist-lookup']);
	});

	it('asks about a confident post by an artist the site does not have, without the image', async () => {
		const { sent, fetchFn } = endpoints(response(), () => jsonResponse(NOBODY));
		expect(await askIdentity(response(), { fetchFn })).toEqual(NOBODY);
		expect(sent).toHaveLength(1);
		expect(sent[0].url).toBe('/api/admin/artist-identity');
		expect(JSON.parse(String(sent[0].body))).toEqual({
			site: 'FurAffinity',
			siteId: '12345',
			handles: ['kuttoya']
		});
	});

	it('asks nothing when the result already has its answer', () => {
		for (const [why, over] of Object.entries({
			'an artist in the list': { localArtists: [{ matchIndex: 0, artists: [SAVED] }] },
			'a saved artist with that name': { nameMatches: [{ matchIndex: 0, artists: [SAVED] }] },
			'only a possible match': { matches: [match({ band: 'possible' })] },
			'nobody to ask about': { matches: [] },
			'a post another piece uses': {
				sourceClash: { imageId: 3, title: 'Old piece' } as unknown as LookupResponse['sourceClash']
			},
			'several credited accounts': {
				matches: [match({ site: 'Bluesky', creditedDids: ['did:plc:a', 'did:plc:b'] })]
			}
		} satisfies Record<string, Partial<LookupResponse>>)) {
			expect(identityRequest(response(over)), why).toBeNull();
		}
	});

	it("sends the account the operator's own post credits", () => {
		const own = match({ site: 'Bluesky', handles: ['inkfox.example'], creditedDids: ['did:plc:a'] });
		expect(identityRequest(response({ matches: [own] }))?.creditedDids).toEqual(['did:plc:a']);
		// The endpoint refuses an empty list.
		const none = match({ creditedDids: [] });
		expect(identityRequest(response({ matches: [none] }))).not.toHaveProperty('creditedDids');
	});

	it('has no answer when the check fails, and sends nothing when there is nothing to ask', async () => {
		for (const identity of [
			() => jsonResponse({}, 500),
			() => jsonResponse({ finding: 'nope' }),
			() => Promise.reject(new Error('offline'))
		]) {
			expect(await askIdentity(response(), { fetchFn: endpoints(response(), identity).fetchFn })).toBeNull();
		}
		const { sent, fetchFn } = endpoints(response(), () => jsonResponse(NOBODY));
		expect(await askIdentity(response({ matches: [] }), { fetchFn })).toBeNull();
		expect(sent).toEqual([]);
	});

	it('stops waiting for an answer that never comes', async () => {
		vi.useFakeTimers();
		try {
			const hang = ((_: string, init: RequestInit) =>
				new Promise((_resolve, reject) => {
					init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
				})) as unknown as typeof fetch;
			let answer: unknown = 'waiting';
			void askIdentity(response(), { fetchFn: hang }).then((x) => (answer = x));
			await vi.advanceTimersByTimeAsync(14_999);
			expect(answer).toBe('waiting');
			await vi.advanceTimersByTimeAsync(1);
			expect(answer).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('autoSelectArtist', () => {
	it('selects nobody when two rows name two different local artists', () => {
		const data = response({
			matches: [match(), match({ site: 'e621', siteId: '99', handles: ['someone'] })],
			localArtists: [
				{ matchIndex: 0, artists: [{ id: 1, name: 'First' }] },
				{ matchIndex: 1, artists: [{ id: 2, name: 'Second' }] }
			]
		});
		expect(autoSelectArtist(data)).toBeNull();
	});

	it('selects nobody when the result names no local artist', () => {
		// A poster to add as a new artist, and a result with no match at all.
		expect(autoSelectArtist(response())).toBeNull();
		expect(autoSelectArtist(response({ matches: [] }))).toBeNull();
	});

	it('selects the one local artist a strong match names', () => {
		const data = response({
			matches: [match({ distance: 2, band: 'strong' })],
			localArtists: [{ matchIndex: 0, artists: [{ id: 3, name: 'Kuttoya' }] }]
		});
		expect(autoSelectArtist(data)).toEqual({ id: 3, name: 'Kuttoya' });
	});

	// A source clash says the post already belongs to a piece. It says nothing
	// against who made it, so the one artist the result names is selected as on
	// any other result, and every reason to leave the choice alone still holds.
	describe('under a source clash', () => {
		const sourceClash = {
			imageId: 4,
			title: 'Beach',
			isVariant: false,
			parentImageId: null,
			variantCount: 0,
			thumbnailUrl: null,
			artistName: null,
			width: null,
			height: null
		};

		it('selects the one local artist the result names', () => {
			const data = response({
				localArtists: [{ matchIndex: 0, artists: [{ id: 3, name: 'Kuttoya' }] }],
				sourceClash
			});
			expect(autoSelectArtist(data)).toEqual({ id: 3, name: 'Kuttoya' });
		});

		it('selects nobody when one handle is two local artists', () => {
			const data = response({
				localArtists: [
					{
						matchIndex: 0,
						artists: [
							{ id: 3, name: 'Kuttoya' },
							{ id: 4, name: 'Kuttoya Art' }
						]
					}
				],
				sourceClash
			});
			expect(autoSelectArtist(data)).toBeNull();
		});

		it('selects nobody when the result names no local artist', () => {
			expect(autoSelectArtist(response({ sourceClash }))).toBeNull();
		});

		it('selects nobody while two sites name different accounts', () => {
			const data = response({
				matches: [match(), match({ site: 'e621', siteId: '99', handles: ['someone'] })],
				localArtists: [{ matchIndex: 0, artists: [{ id: 3, name: 'Kuttoya' }] }],
				sourceClash
			});
			expect(differingAccounts(data)).not.toBeNull();
			expect(autoSelectArtist(data)).toBeNull();
		});
	});
});

// The offer's "already in your artist list" line claims the offered account
// only when that account is the one the list holds (SONA-243).
describe('possibleExistingText', () => {
	const twitter = match({
		site: 'Twitter',
		siteId: '777',
		handles: ['mossfern_art'],
		distance: 5,
		band: 'possible',
		postUrl: 'https://twitter.com/mossfern_art/status/777'
	});
	const furaffinity = match({
		site: 'FurAffinity',
		siteId: '55',
		handles: ['mossfernart'],
		distance: 6,
		band: 'possible',
		postUrl: 'https://www.furaffinity.net/view/55/'
	});
	const moth = { id: 7, name: 'Moth' };

	it("names the offered account when that post's own row names the artist", () => {
		const data = response({
			matches: [twitter],
			localArtists: [{ matchIndex: 0, artists: [moth] }]
		});
		const offer = possibleOffer(data);
		expect(offer?.artist).toMatchObject(moth);
		expect(possibleExistingText(data, { match: offer!.match, artist: offer!.artist! })).toBe(
			'mossfern_art is already in your artist list as Moth.'
		);
	});

	// The artist is saved with the FurAffinity account only. The Twitter post is
	// still the one offered, but its poster is not the saved account, so the
	// line says which account is.
	it('names the site the artist was saved through when another row named them', () => {
		const data = response({
			matches: [twitter, furaffinity],
			localArtists: [{ matchIndex: 1, artists: [moth] }]
		});
		const offer = possibleOffer(data);
		expect(offer?.match).toBe(data.matches[0]);
		expect(offer?.artist).toMatchObject(moth);
		const text = possibleExistingText(data, { match: offer!.match, artist: offer!.artist! });
		expect(text).toBe('Moth is in your artist list through their FurAffinity account.');
		expect(text).not.toContain('mossfern_art');
		expect(text).not.toContain('This poster');
	});

	it('names only the artist when the offered row carries several handles', () => {
		const data = response({ matches: [twitter], localArtists: [{ matchIndex: 0, artists: [moth] }] });
		const several = { ...twitter, handles: ['mossfern_art', 'mossfern_alt'] };
		expect(
			possibleExistingText(
				{ ...data, matches: [several] },
				{ match: several, artist: { ...moth, site: 'Twitter' } }
			)
		).toBe('This poster is already in your artist list as Moth.');
	});

	// The click on the offer makes the Twitter post confident and copies the
	// FurAffinity row's hit onto it. The artist is still the one selected, and
	// the line still must not claim the Twitter poster is saved.
	it('keeps naming the saved site once the offer is accepted', () => {
		const data = response({
			matches: [twitter, furaffinity],
			localArtists: [{ matchIndex: 1, artists: [moth] }]
		});
		const accepted = withConfirmedPossible(data);
		expect(resolveOutcome(accepted)).toBe('existing');
		expect(candidateArtists(accepted).map((a) => a.id)).toEqual([7]);
		const text = existingArtistText(accepted, moth);
		expect(text).toBe('Moth is in your artist list through their FurAffinity account.');
		expect(text).not.toContain('mossfern_art');
	});

	it('still names the accepted account when its own row named the artist', () => {
		const data = response({ matches: [twitter], localArtists: [{ matchIndex: 0, artists: [moth] }] });
		expect(existingArtistText(withConfirmedPossible(data), moth)).toBe(
			'mossfern_art is already in your artist list as Moth.'
		);
	});
});

// FuzzySearch can send a bare '@' ahead of the real handle. The offer skips it,
// and the accepted result has to read the handle the same way, or the account
// it offered to add is gone after the click (SONA-243).
describe('a possible row whose first handle names nobody', () => {
	const row = match({
		site: 'Twitter',
		siteId: '999',
		handles: ['@', 'example_artist'],
		distance: 5,
		band: 'possible',
		postUrl: 'https://twitter.com/example_artist/status/999'
	});

	it('names the real handle before and after the offer is accepted', () => {
		const data = response({ matches: [row] });
		expect(possibleOffer(data)?.seed).toMatchObject({ handle: 'example_artist' });
		expect(matchHandle(row)).toBe('example_artist');
		const accepted = withConfirmedPossible(data);
		expect(resolveOutcome(accepted)).toBe('new');
		expect(matchHandle(pickPrefillMatch(accepted.matches))).toBe('example_artist');
	});
});

// Two sites' handles that spell differently are two accounts, unless the
// operator saved both as the same artist (SONA-243).
describe('possibleOfferMatch with differently spelled handles', () => {
	const inkwing = match({
		site: 'Twitter',
		siteId: '888',
		handles: ['inkwing'],
		distance: 5,
		band: 'possible',
		postUrl: 'https://twitter.com/inkwing/status/888'
	});
	const bluefern = match({
		site: 'FurAffinity',
		siteId: '66',
		handles: ['bluefern'],
		distance: 6,
		band: 'possible',
		postUrl: 'https://www.furaffinity.net/view/66/'
	});
	const moth = { id: 7, name: 'Moth' };

	it('offers the artist when both rows point at the same saved artist', () => {
		const data = response({
			matches: [inkwing, bluefern],
			localArtists: [
				{ matchIndex: 0, artists: [moth] },
				{ matchIndex: 1, artists: [moth] }
			]
		});
		expect(possibleOfferMatch(data.matches, data.localArtists)).toBe(data.matches[0]);
		const offer = possibleOffer(data);
		expect(offer?.artist).toMatchObject(moth);
		// The offered post's own row names Moth, so its handle is the saved one.
		expect(possibleExistingText(data, { match: offer!.match, artist: offer!.artist! })).toBe(
			'inkwing is already in your artist list as Moth.'
		);
	});

	it('stays a list when the rows do not share one saved artist', () => {
		const cases: ArtistHit[][] = [
			[],
			[{ matchIndex: 1, artists: [moth] }],
			[
				{ matchIndex: 0, artists: [moth] },
				{ matchIndex: 1, artists: [{ id: 8, name: 'Tavi' }] }
			],
			[
				{ matchIndex: 0, artists: [moth, { id: 8, name: 'Tavi' }] },
				{ matchIndex: 1, artists: [moth] }
			]
		];
		for (const localArtists of cases) {
			expect(possibleOfferMatch([inkwing, bluefern], localArtists)).toBeNull();
		}
	});
});

// A possible match on somebody else's post decides nothing when it arrives. It
// may still offer the one account it names, and the click on that offer is what
// makes the row count (SONA-243).
describe('possibleOffer', () => {
	const loose = match({
		site: 'Twitter',
		siteId: '777',
		handles: ['mossfern_art'],
		distance: 5,
		band: 'possible',
		postedAt: '2022-06-21T08:00:00Z',
		postUrl: 'https://twitter.com/mossfern_art/status/777'
	});
	const known = response({
		matches: [loose],
		localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Moth' }] }]
	});
	const unknown = response({ matches: [{ ...loose, handles: ['inkpaw_art'] }] });
	const empty = { sourcePostUrl: '', commissionedAt: '' };

	it('offers the one artist in the list the account already is', () => {
		const offer = possibleOffer(known);
		expect(offer?.artist).toMatchObject({ id: 7, name: 'Moth' });
		expect(offer?.seed).toBeNull();
		expect(offer?.match).toBe(known.matches[0]);
	});

	it('offers an account that is not in the list as a new artist', () => {
		const offer = possibleOffer(unknown);
		expect(offer?.artist).toBeNull();
		expect(offer?.seed).toEqual({ handle: 'inkpaw_art', site: 'Twitter', linkable: true });
		// A site Sona holds no profile column for seeds a name only.
		const weasyl = response({ matches: [{ ...loose, site: 'Weasyl', handles: ['inkpaw_art'] }] });
		expect(possibleOffer(weasyl)?.seed).toEqual({ handle: 'inkpaw_art', site: 'Weasyl', linkable: false });
	});

	// The confident 'new' outcome asks "may already be in your list as {name}"
	// when the handle matches an artist's name, and the possible offer asks the
	// same: the server sends the name hit for the possible row too.
	it('carries the artists a name match turned up for the account it would add', () => {
		const moth = { ...loose, handles: ['moth'] };
		const nameMatches = [{ matchIndex: 0, artists: [{ id: 7, name: 'Moth' }] }];
		const offer = possibleOffer(response({ matches: [moth], nameMatches }));
		expect(offer?.seed).toEqual({ handle: 'moth', site: 'Twitter', linkable: true });
		expect(offer?.nameMatches).toEqual([{ id: 7, name: 'Moth' }]);
		// None sent, none carried.
		expect(possibleOffer(response({ matches: [moth] }))?.nameMatches).toEqual([]);
		// A known artist is the offer itself, so there is no name to ask about.
		expect(possibleOffer({ ...known, nameMatches })?.nameMatches).toEqual([]);
		// The confident 'unlinked' outcome asks nothing about a name either.
		const weasyl = response({ matches: [{ ...moth, site: 'Weasyl' }], nameMatches });
		expect(possibleOffer(weasyl)?.nameMatches).toEqual([]);
	});

	// The name hits are read by the offered row's own index. An unnamed possible
	// row ahead of it carries a decoy hit that must not be read in its place.
	it('reads the name match off the offered row, not the first row', () => {
		const unnamed = { ...loose, site: 'FurAffinity' as const, siteId: '1', handles: [] };
		const moth = { ...loose, handles: ['moth'] };
		const offer = possibleOffer(
			response({
				matches: [unnamed, moth],
				nameMatches: [
					{ matchIndex: 0, artists: [{ id: 99, name: 'Decoy' }] },
					{ matchIndex: 1, artists: [{ id: 7, name: 'Moth' }] }
				]
			})
		);
		expect(offer?.seed).toEqual({ handle: 'moth', site: 'Twitter', linkable: true });
		expect(offer?.nameMatches).toEqual([{ id: 7, name: 'Moth' }]);
	});

	// The post the offer names is the post the form fills from once it is
	// accepted, whichever row names the local artist: here the hit sits on
	// another row than that post, and every row has its own URL.
	it('offers the post that accepting it fills the form from', () => {
		const fa = {
			...loose,
			site: 'FurAffinity' as const,
			siteId: '888',
			handles: ['MossFern-Art'],
			postUrl: 'https://www.furaffinity.net/view/888/'
		};
		const sky = {
			...loose,
			site: 'Bluesky' as const,
			siteId: 'did:plc:x/1',
			handles: ['mossfern_art'],
			postUrl: 'https://bsky.app/profile/did:plc:x/post/1'
		};
		const unnamed = {
			...loose,
			site: 'Weasyl' as const,
			siteId: '2',
			handles: [],
			postUrl: 'https://www.weasyl.com/~someone/submissions/2/piece'
		};
		const cases: Array<{ matches: LookupMatch[]; hitAt: number; post: LookupMatch }> = [
			{ matches: [sky, loose], hitAt: 1, post: loose },
			{ matches: [loose, fa], hitAt: 1, post: loose },
			{ matches: [unnamed, loose, fa], hitAt: 2, post: loose },
			{ matches: [sky, fa], hitAt: 0, post: fa }
		];
		for (const { matches, hitAt, post } of cases) {
			const data = response({
				matches,
				localArtists: [{ matchIndex: hitAt, artists: [{ id: 7, name: 'Moth' }] }]
			});
			const offer = possibleOffer(data);
			expect(offer?.artist).toMatchObject({ id: 7, name: 'Moth' });
			expect(offer?.match.postUrl).toBe(post.postUrl);
			const accepted = withConfirmedPossible(data);
			expect(pickPrefillMatch(accepted.matches)?.postUrl).toBe(post.postUrl);
			expect(prefillForResult(accepted, empty).sourcePostUrl).toBe(post.postUrl);
			// Only the offered post is confirmed, and it still names the artist the
			// offer did, though the hit came from another row.
			expect(accepted.matches.filter((x) => x.confirmed)).toEqual([{ ...post, confirmed: true }]);
			expect(resolveOutcome(accepted)).toBe('existing');
			expect(candidateArtists(accepted).map((a) => a.id)).toEqual([7]);
		}
	});

	// Accepting is the click on an offer, so where the panel offers nobody there
	// is nothing to accept: an unknown Bluesky poster, or an account that is two
	// artists in the list.
	it('accepts nothing where it offers nobody', () => {
		const sky = { ...loose, site: 'Bluesky' as const, siteId: 'did:plc:x/1', handles: ['inkpaw.example'] };
		const twoArtists = response({
			matches: [loose],
			localArtists: [
				{
					matchIndex: 0,
					artists: [
						{ id: 7, name: 'Moth' },
						{ id: 8, name: 'Moth Studio' }
					]
				}
			]
		});
		for (const data of [response({ matches: [sky] }), twoArtists]) {
			expect(possibleOffer(data)).toBeNull();
			expect(withConfirmedPossible(data)).toBe(data);
			expect(prefillForResult(withConfirmedPossible(data), empty)).toEqual({});
		}
		// An account to add as a new artist is an offer, and accepting it fills the
		// form from the offered post.
		expect(prefillForResult(withConfirmedPossible(unknown), empty)).toEqual({
			sourcePostUrl: 'https://twitter.com/mossfern_art/status/777',
			commissionedAt: '2022-06-21'
		});
	});

	// Two Bluesky rows are two posts on one site, by two DIDs or by one: the
	// offer would fill from one of them, and nothing tells the operator which.
	it('offers nobody from two Bluesky posts, by two accounts or by one', () => {
		const a = {
			...loose,
			site: 'Bluesky' as const,
			siteId: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/1',
			handles: ['inkpaw.example'],
			postUrl: 'https://bsky.app/profile/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/post/1'
		};
		const b = {
			...loose,
			site: 'Bluesky' as const,
			siteId: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/2',
			handles: ['inkpaw.bsky.social'],
			postUrl: 'https://bsky.app/profile/did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/post/2'
		};
		const hit = [{ matchIndex: 0, artists: [{ id: 7, name: 'Moth' }] }];
		const two = response({ matches: [a, b], localArtists: hit });
		expect(possibleOffer(two)).toBeNull();
		expect(withConfirmedPossible(two)).toBe(two);
		const same = response({
			matches: [a, { ...a, siteId: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/2', handles: ['inkpaw.bsky.social'] }],
			localArtists: hit
		});
		expect(possibleOffer(same)).toBeNull();
		expect(withConfirmedPossible(same)).toBe(same);
	});

	// The check line says "Open the post", and the offer fills from one post. Two
	// posts on one site by the same account leave the operator unable to tell
	// which one that is, so they stay a list. One post per site is still one
	// offer, about the post the form fills from.
	it('offers nobody when one account has two posts on one site', () => {
		const other = { ...loose, siteId: '778', postUrl: 'https://twitter.com/mossfern_art/status/778' };
		const hit = [{ matchIndex: 0, artists: [{ id: 7, name: 'Moth' }] }];
		for (const data of [
			response({ matches: [loose, other], localArtists: hit }),
			response({ matches: [loose, other] })
		]) {
			expect(possibleOfferMatch(data.matches, data.localArtists)).toBeNull();
			expect(possibleOffer(data)).toBeNull();
			expect(withConfirmedPossible(data)).toBe(data);
		}
		// Beside a post on another site the two still stay a list.
		const fa = { ...loose, site: 'FurAffinity' as const, siteId: '888', postUrl: 'https://www.furaffinity.net/view/888/' };
		expect(possibleOffer(response({ matches: [loose, other, fa], localArtists: hit }))).toBeNull();
		// One post on each of two sites is one offer.
		expect(possibleOffer(response({ matches: [loose, fa], localArtists: hit }))?.match.postUrl).toBe(loose.postUrl);
	});

	// The panel lists every row, named or not. A second post on the offered
	// post's site, even one that names nobody, is a second link the check line's
	// "Open the post" could mean, and only one of the two is what Use fills from.
	it('offers nobody when the offered post shares its site with a post that names nobody', () => {
		const unnamed = { ...loose, siteId: '2', handles: [], postUrl: 'https://twitter.com/i/status/2' };
		for (const [matches, hitIndex] of [
			[[unnamed, loose], 1],
			[[loose, unnamed], 0]
		] as const) {
			for (const data of [
				response({
					matches: [...matches],
					localArtists: [{ matchIndex: hitIndex, artists: [{ id: 7, name: 'Moth' }] }]
				}),
				response({ matches: [...matches] })
			]) {
				expect(possibleOfferMatch(data.matches, data.localArtists)).toBeNull();
				expect(possibleOffer(data)).toBeNull();
				expect(withConfirmedPossible(data)).toBe(data);
			}
		}
		// A Bluesky post offered through its DID's artist, beside another Bluesky
		// post nobody is named on.
		const sky = {
			...loose,
			site: 'Bluesky' as const,
			siteId: 'did:plc:x/1',
			handles: [],
			postUrl: 'https://bsky.app/profile/did:plc:x/post/1'
		};
		const skyOther = { ...sky, siteId: 'did:plc:y/2', postUrl: 'https://bsky.app/profile/did:plc:y/post/2' };
		const hit = [{ matchIndex: 0, artists: [{ id: 7, name: 'Moth' }] }];
		expect(possibleOffer(response({ matches: [sky], localArtists: hit }))?.match.postUrl).toBe(sky.postUrl);
		expect(possibleOffer(response({ matches: [sky, skyOther], localArtists: hit }))).toBeNull();
		// A post that names nobody on another site leaves the offer as it was.
		const fa = {
			...unnamed,
			site: 'FurAffinity' as const,
			siteId: '888',
			postUrl: 'https://www.furaffinity.net/view/888/'
		};
		expect(possibleOffer(response({ matches: [fa, loose] }))?.match.postUrl).toBe(loose.postUrl);
	});

	it('selects nobody and fills nothing when the result arrives', () => {
		for (const data of [known, unknown]) {
			expect(autoSelectArtist(data)).toBeNull();
			expect(prefillForResult(data, empty)).toEqual({});
			expect(resolveOutcome(data)).toBe('none');
			expect(candidateArtists(data)).toEqual([]);
			expect(strictestRating(data.matches)).toBeNull();
		}
	});

	it('offers nobody when the possible rows name two different accounts', () => {
		const other = { ...loose, site: 'FurAffinity' as const, siteId: '888', handles: ['inkpaw_art'] };
		expect(possibleOffer(response({ matches: [loose, other] }))).toBeNull();
		// Two handles on one row are two accounts as well.
		expect(possibleOffer(response({ matches: [{ ...loose, handles: ['mossfern_art', 'inkpaw_art'] }] }))).toBeNull();
	});

	it('reads two sites spelling one account as one account', () => {
		const fa = { ...loose, site: 'FurAffinity' as const, siteId: '888', handles: ['MossFern-Art'] };
		const data = response({
			matches: [loose, fa],
			localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Moth' }] }]
		});
		const offer = possibleOffer(data);
		expect(offer?.artist).toMatchObject({ id: 7, name: 'Moth' });
		// The artist comes from the row that named them, and the offer is about
		// the post the form fills from: the Twitter row, not the FurAffinity one.
		expect(offer?.match).toBe(data.matches[0]);
	});

	it('stays out of the way of a confident row from any site', () => {
		const sure = match({ site: 'e621', siteId: '5', handles: ['somebody'] });
		const data = response({
			matches: [sure, loose],
			localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Moth' }] }]
		});
		expect(possibleOffer(data)).toBeNull();
		expect(possibleOfferMatch(data.matches, data.localArtists)).toBeNull();
		// And the confident row reads as it always did.
		expect(resolveOutcome(data)).toBe('unlinked');
		expect(pickPrefillMatch(data.matches)).toBe(sure);
		expect(withConfirmedPossible(data)).toBe(data);
	});

	it("leaves a possible match on the operator's own post as it was", () => {
		const own: LookupMatch = {
			...loose,
			site: 'Bluesky',
			siteId: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/3mwwswjznmk25',
			handles: ['mossfern.example'],
			creditedDids: ['did:plc:bbbbbbbbbbbbbbbbbbbbbbbb']
		};
		const data = response({
			matches: [own],
			localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Moth' }] }]
		});
		expect(possibleOffer(data)).toBeNull();
		expect(autoSelectArtist(data)).toEqual({ id: 7, name: 'Moth' });
		expect(prefillForResult(data, empty)).toEqual({ commissionedAt: '2022-06-21' });
	});

	it('offers nobody when one account is two artists in the list', () => {
		const data = response({
			matches: [loose],
			localArtists: [
				{
					matchIndex: 0,
					artists: [
						{ id: 7, name: 'Moth' },
						{ id: 8, name: 'Moth Studio' }
					]
				}
			]
		});
		expect(possibleOffer(data)).toBeNull();
	});

	it('offers an unknown Bluesky poster to nobody, and a known one as that artist', () => {
		const sky = { ...loose, site: 'Bluesky' as const, handles: ['inkpaw.example'] };
		expect(possibleOffer(response({ matches: [sky] }))).toBeNull();
		const data = response({
			matches: [sky],
			localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Moth' }] }]
		});
		expect(possibleOffer(data)?.artist).toMatchObject({ id: 7 });
	});

	it('offers nobody from a row with no distance or no handle', () => {
		expect(possibleOffer(response({ matches: [{ ...loose, distance: null, band: null }] }))).toBeNull();
		expect(possibleOffer(response({ matches: [{ ...loose, handles: [] }] }))).toBeNull();
	});

	// A Bluesky row whose handle did not resolve is still the account its DID
	// is. The endpoint names a local artist by the DID stored on them, and a
	// confident row like it names that artist, so the possible row offers them.
	it('offers the artist a Bluesky DID names when no handle resolved', () => {
		const sky: LookupMatch = {
			...loose,
			site: 'Bluesky',
			siteId: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/1',
			handles: [],
			postUrl: 'https://bsky.app/profile/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/post/1'
		};
		const moth = { id: 7, name: 'Moth' };
		const data = response({ matches: [sky], localArtists: [{ matchIndex: 0, artists: [moth] }] });
		const offer = possibleOffer(data);
		expect(offer?.artist).toMatchObject(moth);
		expect(offer?.match).toBe(data.matches[0]);
		const accepted = withConfirmedPossible(data);
		expect(resolveOutcome(accepted)).toBe('existing');
		expect(candidateArtists(accepted).map((a) => a.id)).toEqual([7]);
		// No handle and no artist: nobody to offer.
		expect(possibleOffer(response({ matches: [sky] }))).toBeNull();
		// Beside a Twitter account nothing ties to that artist, the two rows may be
		// two people, and the offer does not choose between them.
		const apart = response({ matches: [loose, sky], localArtists: [{ matchIndex: 1, artists: [moth] }] });
		expect(possibleOffer(apart)).toBeNull();
		expect(withConfirmedPossible(apart)).toBe(apart);
		// Beside a row that names the same artist, it is that artist.
		const together = response({
			matches: [loose, sky],
			localArtists: [
				{ matchIndex: 0, artists: [moth] },
				{ matchIndex: 1, artists: [moth] }
			]
		});
		expect(possibleOffer(together)?.artist).toMatchObject(moth);
	});

	// Twitter tells "sample_artist" and "sampleartist" apart, so two posts by
	// them are two accounts. Only two different sites' spellings are read loosely.
	it('reads two handles on one site that differ by an underscore as two accounts', () => {
		const a = { ...loose, handles: ['sample_artist'] };
		const b = { ...loose, siteId: '778', handles: ['sampleartist'], postUrl: 'https://twitter.com/sampleartist/status/778' };
		const data = response({ matches: [a, b], localArtists: [{ matchIndex: 1, artists: [{ id: 7, name: 'Moth' }] }] });
		expect(possibleOffer(data)).toBeNull();
		expect(withConfirmedPossible(data)).toBe(data);
		expect(possibleOffer(response({ matches: [{ ...loose, handles: ['sample_artist', 'sampleartist'] }] }))).toBeNull();
		// Case and a leading @ are not part of the name.
		const same = response({ matches: [{ ...loose, handles: ['sample_artist', '@Sample_Artist'] }] });
		expect(possibleOffer(same)?.seed?.handle).toBe('sample_artist');
	});

	// Accepting is the operator's word about the one post the offer named.
	// Another post by the same account is still only a lead, so its rating
	// says nothing about this piece.
	it('counts only the accepted post, not every post by the account', () => {
		const general = { ...loose, rating: 'general' as const };
		const adult = {
			...loose,
			site: 'FurAffinity' as const,
			siteId: '778',
			rating: 'adult' as const,
			postUrl: 'https://www.furaffinity.net/view/778/'
		};
		const data = response({
			matches: [general, adult],
			localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Moth' }] }]
		});
		expect(possibleOffer(data)?.match).toBe(data.matches[0]);
		const accepted = withConfirmedPossible(data);
		expect(strictestRating(accepted.matches)).toEqual({ rating: 'general', sites: ['Twitter'] });
		expect(accepted.matches[1].confirmed).toBeUndefined();
	});

	// The endpoint could not read the gallery for the post, so nobody knows
	// whether accepting would point two pieces at one post. The rows stay a list.
	it('offers nobody when the endpoint could not check the post against the gallery', () => {
		const unchecked = response({ ...known, possibleClashChecked: false });
		expect(possibleOffer(unchecked)).toBeNull();
		expect(withConfirmedPossible(unchecked)).toBe(unchecked);
		// A response without the field never had the post checked either: an
		// endpoint from before the check (a rollback) sends none.
		const absent = { ...known, possibleClashChecked: undefined };
		expect(possibleOffer(absent)).toBeNull();
		expect(withConfirmedPossible(absent)).toBe(absent);
		expect(possibleOffer(known)?.artist).toMatchObject({ id: 7 });
	});

	// The panel says why the offer is missing, and offers Try again, only where
	// there would have been one: a result that offers nobody has nothing to
	// explain.
	it('says the offer is missing only where an unchecked post would have made one', () => {
		expect(possibleOfferUnchecked(response({ ...known, possibleClashChecked: false }))).toBe(true);
		expect(possibleOfferUnchecked({ ...unknown, possibleClashChecked: undefined })).toBe(true);
		expect(possibleOfferUnchecked(known)).toBe(false);
		const twoArtists = response({
			matches: [loose],
			localArtists: [{ matchIndex: 0, artists: [{ id: 7, name: 'Moth' }, { id: 8, name: 'Moth Studio' }] }],
			possibleClashChecked: false
		});
		expect(possibleOfferUnchecked(twoArtists)).toBe(false);
		expect(possibleOfferUnchecked(response({ possibleClashChecked: false }))).toBe(false);
	});

	describe('once the operator accepts it', () => {
		it('fills the form from that post and names the artist like a confident match', () => {
			const data = withConfirmedPossible(known);
			expect(data).not.toBe(known);
			expect(prefillForResult(data, empty)).toEqual({
				sourcePostUrl: 'https://twitter.com/mossfern_art/status/777',
				commissionedAt: '2022-06-21'
			});
			expect(resolveOutcome(data)).toBe('existing');
			expect(candidateArtists(data).map((a) => a.id)).toEqual([7]);
			expect(possibleOffer(data)).toBeNull();
			// The result the endpoint sent is not changed under the panel.
			expect(known.matches[0].confirmed).toBeUndefined();
		});

		it('never writes over what the operator typed', () => {
			const data = withConfirmedPossible(known);
			expect(
				prefillForResult(data, { sourcePostUrl: 'https://art.example/1', commissionedAt: '2020-01-01' })
			).toEqual({});
			// It does fill the field the operator left empty, so the empty result
			// above is the typed values holding, not an accept that filled nothing.
			expect(prefillForResult(data, { sourcePostUrl: 'https://art.example/1', commissionedAt: '' })).toEqual({
				commissionedAt: '2022-06-21'
			});
			expect(prefillForResult(data, { sourcePostUrl: '', commissionedAt: '2020-01-01' })).toEqual({
				sourcePostUrl: 'https://twitter.com/mossfern_art/status/777'
			});
		});

		it('applies the clash the endpoint found on that post, and fills no source link', () => {
			const possibleClash = {
				imageId: 4,
				title: 'Beach',
				isVariant: false,
				parentImageId: null,
				variantCount: 0,
				thumbnailUrl: null,
				artistName: null,
				width: null,
				height: null
			};
			const waiting = response({ ...known, possibleClash });
			// Not a clash while it is only an offer.
			expect(waiting.sourceClash).toBeNull();
			const data = withConfirmedPossible(waiting);
			expect(data.sourceClash).toEqual(possibleClash);
			expect(prefillForResult(data, empty)).toEqual({ commissionedAt: '2022-06-21' });
		});

		it('records an artist created from the offer on the accepted row', () => {
			const data = withCreatedArtist(withConfirmedPossible(unknown), { id: 9, name: 'Inkpaw' }, 'inkpaw_art');
			expect(resolveOutcome(data)).toBe('existing');
			expect(candidateArtists(data).map((a) => a.id)).toEqual([9]);
		});
	});
});
