// Who to suggest for a matched post (SONA-244), decided from what the shared
// registry, ReFurrer, and the site's own artist list said. Pure: the calls are in
// src/routes/api/admin/artist-identity/+server.ts.
//
// Two mistakes matter more than a missed suggestion. One is crediting the wrong
// person. The other is telling the owner, and then the public, that an alt belongs
// to someone who keeps it apart from their main. So an account is shown or filled
// in only when ReFurrer lists it as the person's main one and somebody linked it,
// or as the only account the person has. An alt is only ever used to recognize an
// artist the site or the registry already has, and the answer about that artist is
// the same as if a main account had been recognized.

import { findLocalArtists } from './fuzzysearch';
import {
	blueskyHandleLink,
	findLocalArtistsByHandle,
	furAffinityAccount,
	handlesOverlap,
	normalizeSocialUrl
} from './handle-normalize';
import type { RefurrerAccount, RefurrerCredit, RefurrerPersonRecord } from './refurrer';
import { onlyChoice, uniqueChoices } from '$lib/artist-identity-client';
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
	type RefurrerPerson,
	type RegistryCandidate,
	type ShownAccount
} from '$lib/artist-identity';

/** Registry artists found by name that the owner is asked about. */
export const MAX_CANDIDATES = 3;
/** Handles of one post that are looked up. An e621 post can carry many tags. */
const MAX_POST_HANDLES = 3;
/** A person's own accounts that the registry is searched for: enough for each site
 * Sona fills a link for. */
const MAX_PERSON_ACCOUNTS = 3;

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

/** A link as it's compared with another one built here. */
const linkKey = (link: string) => link.toLowerCase().replace(/\/$/, '');
const eachLinkOnce = (links: string[]) =>
	links.filter((link, i) => links.findIndex((x) => linkKey(x) === linkKey(link)) === i);

/** What to search the registry for: the post's account by its profile link, which
 * fixes the site, and the name in the handle. The registry finds a link only as it
 * was stored, so a FurAffinity name is also sent without its underscores. Where they
 * go can't be told from the name without them: a post by thistlewren doesn't find an
 * artist stored as /user/Thistle_Wren here. */
export function registryQueries(post: IdentityRequest): { links: string[]; names: string[] } {
	const handles = post.handles.slice(0, MAX_POST_HANDLES);
	const dids = post.creditedDids ?? (post.site === 'Bluesky' ? [post.siteId.split('/')[0]] : []);
	// A DID only where no handle resolved, because registry links hold handles.
	const spelled = post.site === 'FurAffinity' ? handles.flatMap((h) => [h, furAffinityAccount(h)]) : handles;
	const fromHandles = spelled.flatMap((h) => profileUrlFor(post.site, h) ?? []);
	// A DID keeps its colons, which profileUrlFor would encode. The endpoint never
	// sends an empty one; the guard is for direct callers.
	const fromDids = dids.flatMap((did) => (did.trim() ? [blueskyHandleLink(did)] : []));
	const links = eachLinkOnce(spelled.length ? fromHandles : fromDids);
	const names = handles.map((h) => nameFrom(post.site, h)).filter((name) => name.length >= 2);
	return { links, names: [...new Set(names)] };
}

/** The first of the artist's own links that holds a handle, on one platform or on
 * any. Never chosen by what ReFurrer says: a link left out would be a clue. */
function registryAccount(artist: RegResult, on?: Platform | null): ShownAccount | null {
	for (const [column, platform] of Object.entries(SOCIAL_KEY_TO_PLATFORM)) {
		const handle = (on === undefined || on === platform) && socialHandle(platform, artist.socials[column]);
		if (handle) return { site: SITE_NAMES[platform], handle };
	}
	return null;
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
		const account = registryAccount(match.artist, platformOf(post.site.toLowerCase()));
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
	/** One of their alts posted the piece, or could be the one an e621 post is about.
	 * They may be matched to an artist the site or the registry already has, and are
	 * never offered as a new one: filling in their main account would tie the two
	 * together in public. */
	knownOnly?: boolean;
}

/** Whether an e621 post could be about an account of the artist's that isn't open.
 * ReFurrer names the artist there, and the post's own tag says which account it is.
 * A tag that matches one that isn't open counts even when it matches an open one
 * too: folded, ink_fox is both inkfox and ink_fox, two people on Twitter. It doesn't
 * when the two go by the same name, as maincat and maincat.example do, because the
 * name ties them already. A tag that matches neither an open account nor the name
 * can still be an alt whose handle is spelled another way or no longer resolves. */
function tagMayBeAlt(person: RefurrerPersonRecord, names: Set<string>): boolean {
	const tagged = (accounts: RefurrerAccount[]) => accounts.some((a) => names.has(fold(nameFrom(a.site, a.handle))));
	const spelled = (a: RefurrerAccount) => nameFrom(a.site, a.handle).toLowerCase();
	const open = person.accounts.filter((a) => isOpen(a, person));
	const hidden = person.accounts.filter((a) => !isOpen(a, person));
	if (tagged(hidden.filter((a) => !open.some((o) => spelled(o) === spelled(a))))) return true;
	if (tagged(open)) return false;
	return !names.has(fold(person.name)) && (hidden.length > 0 || person.unread === true);
}

/** The people of ReFurrer's answer that a suggestion can be built on. It names
 * whoever posted, and a post by a shared account, or by one it only guessed at,
 * must not lead to a person. */
export function usablePeople(credits: RefurrerCredit[], post: IdentityRequest): UsablePerson[] {
	const names = postNames(post);
	return credits.flatMap(({ person, postedBy }) => {
		if (refurrerCreditsArtist(post.site)) return [tagMayBeAlt(person, names) ? { ...person, knownOnly: true } : person];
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
 * where people change handles. Only open accounts are looked at, so the answer
 * doesn't hint at another one. */
function incomparable(artist: RegResult, person: RefurrerPersonRecord): boolean {
	const open = person.accounts.filter((a) => isOpen(a, person));
	return !(['blueskyUrl', 'furAffinityUrl'] as const).some(
		(key) => artist.socials[key] && open.some((a) => platformOf(a.site) === SOCIAL_KEY_TO_PLATFORM[key])
	);
}

/** An open account as storable profile links, its own first. FurAffinity shows a name
 * its links can spell another way, as Thistle_Wren for /user/thistlewren, and an
 * artist can have been shared under either. */
function profileLinks(account: RefurrerAccount): string[] {
	const platform = platformOf(account.site);
	if (!platform) return [];
	const names = platform === 'furaffinity' ? [account.stableId, account.handle] : [account.handle];
	return eachLinkOnce(
		names.filter(Boolean).flatMap((name) => {
			return normalizeSocialUrl(platform, platform === 'bluesky' ? blueskyHandleLink(name) : name) || [];
		})
	);
}

/** An open account's links to search the registry for. A Bluesky account whose
 * handle didn't resolve is searched by its DID, the way `registryQueries` sends a
 * post's. Only here: the owner has no handle to check a prefilled one by. */
function searchLinks(account: RefurrerAccount): string[] {
	const links = profileLinks(account);
	if (links.length || platformOf(account.site) !== 'bluesky' || !account.stableId.startsWith('did:')) return links;
	return [blueskyHandleLink(account.stableId)];
}

/** Registry searches for the person's own accounts, less the links the first search
 * sent. The limit is on accounts that search didn't cover, and each brings every
 * spelling of its link, so a second spelling never takes the place of another site.
 * Only accounts the owner may be shown are sent, and none for a person the site
 * already has: the answer is that artist whatever the registry says, and the link
 * could be one the owner keeps private. */
export function personLinks(person: RefurrerPersonRecord, post: IdentityRequest, rows: LocalArtistRow[]): string[] {
	const open = person.accounts.filter((a) => isOpen(a, person));
	if (rows.some((row) => row.refurrerPersonId === person.id) || rowsWith(rows, open).length) return [];
	const sent = new Set(registryQueries(post).links.map(linkKey));
	const accounts = open.map(searchLinks).filter((links) => links.length);
	const isCovered = (links: string[]) => links.some((link) => sent.has(linkKey(link)));
	const others = accounts.filter((links) => !isCovered(links)).slice(0, MAX_PERSON_ACCOUNTS);
	const links = [...accounts.filter(isCovered), ...others].flat();
	return eachLinkOnce(links).filter((link) => !sent.has(linkKey(link)));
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
		const account = on(site);
		const [link] = account ? profileLinks(account) : [];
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

/** The registry's artists first, and each artist once. */
function listed(choices: IdentityChoice[]): IdentityChoice[] {
	const unique = uniqueChoices(choices);
	return [...unique.filter((x) => x.kind === 'registry'), ...unique.filter((x) => x.kind !== 'registry')];
}

/** What to suggest. */
export function decideIdentity(inputs: IdentityInputs): IdentityFinding {
	const { post, match, candidates, people, personHits, rows } = inputs;
	const local = (row: LocalArtistRow) => ({ kind: 'local' as const, artist: { id: row.id, name: row.name } });
	/** Whom an import of this registry artist would overwrite: the first two rules are
	 * POST /api/artists's, in its order. The third is for somebody it would miss, whose
	 * FurAffinity link is saved in the other spelling: importing would add them again. */
	const savedAs = (artist: RegResult) => {
		const unlinked = rows.filter((row) => !row.globalId);
		const onFurAffinity = socialHandle('furaffinity', artist.socials.furAffinityUrl) ?? '';
		return (
			rows.find((row) => row.globalId === artist.globalId) ??
			unlinked.find((row) => handlesOverlap(row, artist.socials)) ??
			findLocalArtistsByHandle(unlinked, 'furaffinity', [onFurAffinity])[0]
		);
	};
	const fromRegistry = (artist: RegResult) => {
		const row = savedAs(artist);
		return row ? local(row) : { kind: 'registry' as const, artist: { ...artist, account: registryAccount(artist) } };
	};

	if (match) {
		const row = savedAs(match);
		return row ? local(row) : { kind: 'registry', artist: match, via: 'post' };
	}

	/** The artist somebody already has for this person, or null. */
	const known = (person: UsablePerson) => {
		const holding = (accounts: RefurrerAccount[]) => {
			const registry = [...candidates, ...personHits].find((a) => rowsWith([a.socials], accounts).length);
			const row = rowsWith(rows, accounts)[0];
			return row ? local(row) : registry ? fromRegistry(registry) : null;
		};
		const row = rows.find((r) => r.refurrerPersonId === person.id);
		if (row) return local(row);
		// An alt can be an artist of its own in either place, so it counts only when
		// neither has the person under an open account.
		return (
			holding(person.accounts.filter((a) => isOpen(a, person))) ??
			holding(person.accounts.filter((a) => isOwn(a, person)))
		);
	};
	// The poster of a Bluesky post nobody here knows may be the commissioner, so
	// they're never offered as a new artist.
	const mayBeNew = (person: UsablePerson) => post.site !== 'Bluesky' && !person.knownOnly;
	const asNew = (person: UsablePerson) => ({ kind: 'person' as const, person: shownPerson(person, post) });
	/** Saved artists with the name of somebody who would be new, or the one the post
	 * goes by: the owner can know them by either. A name alone never settles it, so they
	 * go beside the person. */
	const namesakes = (person: UsablePerson) => {
		const names = postNames(post).add(fold(person.name));
		return rows.filter((row) => fold(row.name) && names.has(fold(row.name))).map(local);
	};

	// Somebody who can't be offered goes before anything is counted or compared, so the
	// answer is the one for a post ReFurrer doesn't tie them to. Any difference would
	// tell the owner that the account is somebody's alt.
	const offer = people.map((person) => ({ person, artist: known(person) })).filter((x) => x.artist || mayBeNew(x.person));
	if (!offer.length) return { kind: 'none', similar: candidates[0]?.name ?? null };

	// Registry artists found by name are listed beside somebody new. The ones a link
	// rules out for everybody new matter only when that leaves none.
	const fresh = offer.filter((x) => !x.artist).map((x) => x.person);
	const unknown = candidates.filter((a) => fresh.some((person) => incomparable(a, person)));
	const asked = (unknown.length ? unknown : candidates).map(fromRegistry);
	const choices = listed(
		offer.flatMap(({ person, artist }) => (artist ? [artist] : [...namesakes(person), ...asked, asNew(person)]))
	);
	if (choices.length === 1) return onlyChoice(choices[0]);
	if (offer.length > 1) return { kind: 'choose', choices, why: 'several' };
	// A registry artist who is saved here is listed as that artist, so a sentence about
	// the registry needs one who isn't.
	const sameName = namesakes(offer[0].person).length > 0;
	const why = choices[0].kind !== 'registry' ? (sameName ? 'same_name' : 'several') : unknown.length ? 'incomparable' : 'mismatch';
	return { kind: 'choose', choices, why };
}
