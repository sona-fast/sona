// Who to suggest for a matched post (SONA-244), decided from what the shared
// registry, ReFurrer, and the site's own artist list said. Pure: the calls are in
// src/routes/api/admin/artist-identity/+server.ts.
//
// Two mistakes matter more than a missed suggestion. One is crediting the wrong
// person. The other is telling the owner, and then the public, that an alt belongs
// to someone who keeps it apart from their main. So an account is shown or filled
// in only when ReFurrer lists it as the person's main one and somebody linked it,
// or as the only account the person has. An alt is only ever used to recognize an
// artist the site or the registry already has.

import { findLocalArtists } from './fuzzysearch';
import { blueskyHandleLink, findLocalArtistsByHandle, normalizeSocialUrl } from './handle-normalize';
import type { RefurrerAccount, RefurrerCredit, RefurrerPersonRecord } from './refurrer';
import { profileUrlFor } from '$lib/artist-lookup';
import { SOCIAL_KEY_TO_PLATFORM } from '$lib/handle-classify';
import { SOCIAL_PLATFORM_NAMES, socialHandle } from '$lib/social-label';
import type { Platform } from '$lib/social-platforms';
import type { RegResult } from '$lib/registry-search';
import {
	refurrerCreditsArtist,
	type IdentityChoice,
	type IdentityFinding,
	type IdentityRequest,
	type LocalArtist,
	type RefurrerPerson,
	type RegistryCandidate,
	type ShownAccount
} from '$lib/artist-identity';

/** Registry artists found by name that the owner is asked about. */
export const MAX_CANDIDATES = 3;
/** Handles of one post that are looked up. An e621 post can carry many tags. */
const MAX_POST_HANDLES = 3;
/** Registry searches for a person's own accounts. */
const MAX_PERSON_SEARCHES = 2;

/** An artist row: the columns this reads, with its socials under their own names. */
export interface LocalArtistRow extends Record<string, unknown> {
	id: number;
	name: string;
	globalId: string | null;
	refurrerPersonId: string | null;
}

const SITE_NAMES: Record<string, string> = { ...SOCIAL_PLATFORM_NAMES, weasyl: 'Weasyl', e621: 'e621' };

/** The platform a ReFurrer site is in the artist columns, or null. */
function platformOf(site: string): Platform | null {
	return Object.values(SOCIAL_KEY_TO_PLATFORM).find((p) => p === site) ?? null;
}

/** An e621 artist tag as the name it stands for: thistle_wren_(artist). */
function nameFrom(site: string, handle: string): string {
	const bare = handle.trim().replace(/^@+/, '');
	if (site === 'e621') return bare.replace(/_\(artist\)$/i, '').replace(/_/g, ' ');
	// A Bluesky handle is a domain, and people are named after its first label.
	return site.toLowerCase() === 'bluesky' ? bare.split('.')[0] : bare;
}

const fold = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** The names a post goes by, for comparing with a name or an account. */
const postNames = (post: IdentityRequest) =>
	new Set(post.handles.map((h) => fold(nameFrom(post.site, h))).filter(Boolean));

/** What to search the registry for: the post's account by its profile link, which
 * fixes the site, and the name in the handle. */
export function registryQueries(post: IdentityRequest): { links: string[]; names: string[] } {
	const handles = post.handles.slice(0, MAX_POST_HANDLES);
	const dids = post.creditedDids ?? (post.site === 'Bluesky' ? [post.siteId.split('/')[0]] : []);
	// A DID only where no handle resolved, because registry links hold handles.
	const links = (handles.length ? handles : dids).flatMap((h) => profileUrlFor(post.site, h) ?? []);
	const names = handles.map((h) => nameFrom(post.site, h)).filter((name) => name.length >= 2);
	return { links, names: [...new Set(names)] };
}

/** The first of the artist's links that holds a handle and `use` accepts. */
function registryAccount(
	artist: RegResult,
	use: (platform: Platform, column: string) => boolean
): ShownAccount | null {
	for (const [column, platform] of Object.entries(SOCIAL_KEY_TO_PLATFORM)) {
		const handle = use(platform, column) && socialHandle(platform, artist.socials[column]);
		if (handle) return { site: SITE_NAMES[platform], handle };
	}
	return null;
}

/** A registry artist shown beside a person ReFurrer named. The link shown is never
 * one ReFurrer lists as their alt, even when that link is what matched. */
function candidate(artist: RegResult, person: RefurrerPersonRecord): RegistryCandidate {
	const hidden = person.accounts.filter((a) => !isOpen(a, person));
	return {
		...artist,
		account: registryAccount(artist, (_, column) => !rowsWith([{ [column]: artist.socials[column] }], hidden).length)
	};
}

/**
 * The registry's hits, split into the artist behind the post and the ones that
 * only look like them. A link search also finds an artist by a handle they have
 * since given up, which somebody else may hold now, so the match is made again
 * here on the links the artist has today.
 */
export function sortRegistryHits(
	post: IdentityRequest,
	byLink: RegResult[],
	byName: RegResult[]
): { match: RegistryCandidate | null; candidates: RegResult[] } {
	const unique = [...new Map([...byLink, ...byName].map((a) => [a.globalId, a])).values()];
	const [match] = findLocalArtists(
		unique.map((artist) => ({ ...artist.socials, artist })),
		post
	);
	if (match) {
		const platform = platformOf(post.site.toLowerCase());
		const account = registryAccount(match.artist, (p) => p === platform);
		return { match: { ...match.artist, account }, candidates: [] };
	}
	const names = postNames(post);
	const linked = new Set(byLink.map((a) => a.globalId));
	const candidates = unique.filter((a) => linked.has(a.globalId) || names.has(fold(a.name)));
	return { match: null, candidates: candidates.slice(0, MAX_CANDIDATES) };
}

/** Whether an account may be named to the owner and filled into a form. */
function isOpen(account: RefurrerAccount, person: RefurrerPersonRecord): boolean {
	if (account.link === 'matched') return false;
	if (account.relation === null) return person.sole;
	return account.relation === 'main' && (account.link !== null || person.sole);
}

/** Whether an account is evidence of who the person is. Alts count, since nobody
 * is shown which account matched. An account several people run doesn't. */
function isOwn(account: RefurrerAccount, person: RefurrerPersonRecord): boolean {
	return isOpen(account, person) || (account.relation === 'alt' && account.link !== 'matched');
}

/** A person a suggestion can be built on. */
export interface UsablePerson extends RefurrerPersonRecord {
	/** One of their alts posted the piece, or is the one an e621 post names. They may
	 * be matched to an artist the site or the registry already has, and are never
	 * offered as a new one: filling in their main account would tie the two together
	 * in public. */
	knownOnly?: boolean;
}

/** The people of ReFurrer's answer that a suggestion can be built on. It names
 * whoever posted, and a post by a shared account, or by one it only guessed at,
 * must not lead to a person. On e621 it names the artist, and the post's own tag
 * says which of their accounts the post is about. */
export function usablePeople(credits: RefurrerCredit[], post: IdentityRequest): UsablePerson[] {
	const names = postNames(post);
	return credits.flatMap(({ person, postedBy }) => {
		if (refurrerCreditsArtist(post.site)) {
			const tagged = person.accounts.filter((a) => names.has(fold(nameFrom(a.site, a.handle))));
			return [tagged.length && !tagged.some((a) => isOpen(a, person)) ? { ...person, knownOnly: true } : person];
		}
		const poster = person.accounts.find(
			(a) => a.site === postedBy?.site && a.stableId === postedBy.stableId
		);
		if (!poster || !isOwn(poster, person)) return [];
		return [isOpen(poster, person) ? person : { ...person, knownOnly: true }];
	});
}

/** The spellings an account can be stored under: a DID on Bluesky, and on
 * FurAffinity the name its profile link uses. Elsewhere the stable ID is a number
 * that could be read as somebody's handle. */
function spellings(account: RefurrerAccount): string[] {
	const both = account.site === 'bluesky' || account.site === 'furaffinity';
	return (both ? [account.handle, account.stableId] : [account.handle]).filter(Boolean);
}

/** Rows whose links hold one of these accounts. */
function rowsWith<T extends Record<string, unknown>>(rows: T[], accounts: RefurrerAccount[]): T[] {
	const found = accounts.flatMap((account) => {
		const platform = platformOf(account.site);
		return platform ? findLocalArtistsByHandle(rows, platform, spellings(account)) : [];
	});
	return [...new Set(found)];
}

/** Whether a registry artist who shares none of the person's own accounts could
 * still be them, because nothing can settle it: no site in common but Twitter,
 * where people change handles, or a link that matches an account ReFurrer doesn't
 * tie to this person alone. */
function incomparable(artist: RegResult, person: RefurrerPersonRecord): boolean {
	if (rowsWith([artist.socials], person.accounts).length) return true;
	const own = person.accounts.filter((a) => isOwn(a, person));
	return !(['blueskyUrl', 'furAffinityUrl'] as const).some(
		(key) => artist.socials[key] && own.some((a) => platformOf(a.site) === SOCIAL_KEY_TO_PLATFORM[key])
	);
}

/** An open account as a storable profile link, or undefined. */
function profileLink(account: RefurrerAccount | undefined): string | undefined {
	const platform = account && platformOf(account.site);
	if (!platform || !account.handle) return undefined;
	const value = platform === 'bluesky' ? blueskyHandleLink(account.handle) : account.handle;
	return normalizeSocialUrl(platform, value) || undefined;
}

/** Registry searches for the person's own accounts, less the post's, which the
 * first search covered. Only accounts the owner may be shown are sent. */
export function personLinks(person: RefurrerPersonRecord, post: IdentityRequest): string[] {
	const links = person.accounts
		.filter((a) => isOpen(a, person))
		.flatMap((account) => {
			const link = profileLink(account);
			const column = Object.entries(SOCIAL_KEY_TO_PLATFORM).find(([, p]) => p === account.site)?.[0];
			return link && column && !findLocalArtists([{ [column]: link }], post).length ? [link] : [];
		});
	return [...new Set(links)].slice(0, MAX_PERSON_SEARCHES);
}

/** The person as the browser may see them. */
function shownPerson(person: RefurrerPersonRecord, post: IdentityRequest): RefurrerPerson {
	const open = person.accounts.filter((a) => isOpen(a, person));
	const on = (site: string) => open.find((a) => a.site === site);
	const account = [post.site.toLowerCase(), 'furaffinity', 'bluesky', 'twitter']
		.map(on)
		.find((a) => a?.handle);
	const prefill: RefurrerPerson['prefill'] = {};
	for (const site of ['twitter', 'bluesky', 'furaffinity'] as const) {
		const link = profileLink(on(site));
		if (link) prefill[site] = link;
	}
	return {
		id: person.id,
		url: `https://refurrer.com/people/${person.id}`,
		name: person.name,
		account: account ? { site: SITE_NAMES[account.site], handle: account.handle } : null,
		prefill
	};
}

export interface IdentityInputs {
	post: IdentityRequest;
	/** The artist behind the post, from `sortRegistryHits`. */
	match: RegistryCandidate | null;
	candidates: RegResult[];
	/** From `usablePeople`. Empty when ReFurrer wasn't asked or didn't answer. */
	people: UsablePerson[];
	/** Registry hits for the people's own accounts, all together. */
	personHits: RegResult[];
	rows: LocalArtistRow[];
}

/** What to suggest. */
export function decideIdentity(inputs: IdentityInputs): IdentityFinding {
	const { post, match, candidates, people, personHits, rows } = inputs;
	const local = (row: LocalArtistRow | undefined): LocalArtist | null =>
		row ? { id: row.id, name: row.name } : null;
	const linkedTo = (artist: RegResult | undefined) =>
		artist && rows.find((row) => row.globalId === artist.globalId);

	if (match) {
		const saved = local(linkedTo(match));
		return saved ? { kind: 'local', artist: saved, person: null } : { kind: 'registry', artist: match, via: 'post' };
	}

	// The poster of a Bluesky post nobody here knows may be the commissioner, so
	// they're never offered as a new artist.
	const mayBeNew = (person: UsablePerson) => post.site !== 'Bluesky' && !person.knownOnly;
	const resolve = (person: UsablePerson) => {
		const holding = (accounts: RefurrerAccount[]) => {
			const registry = [...candidates, ...personHits].find((a) => rowsWith([a.socials], accounts).length);
			return { registry, row: rowsWith(rows, accounts)[0] ?? linkedTo(registry) };
		};
		// An alt can be an artist of its own in either place, so it counts only when
		// neither has the person under an open account.
		const open = person.accounts.filter((a) => isOpen(a, person));
		const byOpen = holding(open);
		const { registry, row: held } =
			byOpen.registry || byOpen.row ? byOpen : holding(person.accounts.filter((a) => isOwn(a, person)));
		const row = rows.find((r) => r.refurrerPersonId === person.id) ?? held;
		// An alt that posted, or that is all the saved artist has in common with the
		// person, is a tie the owner may not know about. Then only the artist is named.
		const tieIsOpen =
			!row || (!person.knownOnly && (row.refurrerPersonId === person.id || rowsWith([row], open).length > 0));
		return {
			person: shownPerson(person, post),
			tieIsOpen,
			mayBeNew: mayBeNew(person),
			local: local(row),
			registry: registry && candidate(registry, person)
		};
	};

	if (people.length > 1) {
		const found = people.map(resolve);
		const choices: IdentityChoice[] = [
			...found
				.filter((x) => x.registry && !x.local)
				.map((x) => ({ kind: 'registry' as const, artist: x.registry! })),
			...found
				.filter((x) => x.local || (!x.registry && x.mayBeNew))
				.map((x) =>
					x.local && !x.tieIsOpen
						? { kind: 'local' as const, artist: x.local }
						: { kind: 'person' as const, person: x.person, local: x.local }
				)
		];
		return choices.length ? { kind: 'choose', choices, why: 'several' } : { kind: 'none', similar: null };
	}

	const [person] = people;
	if (!person) return { kind: 'none', similar: candidates[0]?.name ?? null };

	const found = resolve(person);
	if (found.local) return { kind: 'local', artist: found.local, person: found.tieIsOpen ? found.person : null };
	if (found.registry) return { kind: 'registry', artist: found.registry, via: 'refurrer' };

	// The ones a link rules out matter only when every one of them is ruled out.
	const unknown = candidates.filter((a) => incomparable(a, person));
	if (!found.mayBeNew) return { kind: 'none', similar: unknown[0]?.name ?? null };
	const asked = unknown.length ? unknown : candidates;
	if (!asked.length) return { kind: 'new', person: found.person };
	return {
		kind: 'choose',
		choices: [
			...asked.map((a) => ({ kind: 'registry' as const, artist: candidate(a, person) })),
			{ kind: 'person', person: found.person, local: null }
		],
		why: unknown.length ? 'incomparable' : 'mismatch'
	};
}
