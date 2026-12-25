// Who drew the matched post, once the site's own artist list had no answer
// (SONA-244): the wire shape of POST /api/admin/artist-identity, shared by the
// endpoint and the lookup panel. Client-safe, so no `$lib/server` import.
//
// The shared registry is checked first. ReFurrer is asked only when the registry
// has no artist whose links include the account behind the post, and it is sent
// the post's ID, never the image.

import type { LookupMatch, LookupSite } from './artist-lookup';
import type { RegResult } from './registry-search';

/** The matched post, as the browser sends it. The server checks every part. */
export type IdentityRequest = Pick<LookupMatch, 'site' | 'siteId' | 'handles' | 'creditedDids'>;

/** An account the panel may name: never an alt, shared, or model-matched one. */
export interface ShownAccount {
	/** The site's own name, e.g. "FurAffinity". A proper noun in every locale. */
	site: string;
	handle: string;
}

export interface LocalArtist {
	id: number;
	name: string;
	pieces: number;
}

/** What New Artist opens with. Main accounts that the artist or ReFurrer's
 * operators linked, or a person's only account. Anything else is left out:
 * filling in an alt could publicly tie accounts the artist keeps apart. */
export interface RefurrerPrefill {
	twitter?: string;
	bluesky?: string;
	furaffinity?: string;
}

export interface RefurrerPerson {
	id: string;
	/** Their ReFurrer page, built by the server from the id. */
	url: string;
	name: string;
	account: ShownAccount | null;
	prefill: RefurrerPrefill;
}

export interface RegistryCandidate extends RegResult {
	account: ShownAccount | null;
}

/** One row of "Which one?". The registry's artists come first. */
export type IdentityChoice =
	| { kind: 'registry'; artist: RegistryCandidate }
	| { kind: 'person'; person: RefurrerPerson; local: LocalArtist | null }
	/** A saved artist, with nothing said about the person ReFurrer named: naming
	 * them would tell the owner whose alt it is. */
	| { kind: 'local'; artist: LocalArtist };

export type IdentityFinding =
	/** A registry artist to import. `via` is what tied them to the post: the
	 * account that posted it, or the person ReFurrer named. */
	| { kind: 'registry'; artist: RegistryCandidate; via: 'post' | 'refurrer' }
	/** The person is already in the site's artist list. `person` is null when the
	 * registry artist behind the post is the one already saved, and when only an alt
	 * ties the saved artist to the person ReFurrer named. */
	| { kind: 'local'; artist: LocalArtist; person: RefurrerPerson | null }
	| { kind: 'new'; person: RefurrerPerson }
	/** The owner has to pick. `why`: no link in common, no link to compare, or
	 * ReFurrer names several people for one post. */
	| { kind: 'choose'; choices: IdentityChoice[]; why: 'mismatch' | 'incomparable' | 'several' }
	/** Nobody to offer. `similar` is a registry artist found by name only, whom
	 * nothing could be compared with. */
	| { kind: 'none'; similar: string | null };

/** `off`: not connected. `failed`: it didn't answer, so "no match" would be false. */
export type RegistryStatus = 'off' | 'checked' | 'failed';

/** `off`: no key saved. `not_asked`: the registry settled it. */
export type RefurrerStatus =
	| 'off'
	| 'not_asked'
	| 'answered'
	| 'unavailable'
	| 'rate_limited'
	/** 401: a wrong or revoked key. */
	| 'key_refused'
	/** 403: a working key whose owner lacks the posts or people permission. */
	| 'no_permission';

export interface IdentityAnswer {
	finding: IdentityFinding;
	registry: RegistryStatus;
	refurrer: RefurrerStatus;
	/** Seconds to wait, on `rate_limited` only. */
	retryAfter: number | null;
	/** Whether ReFurrer names the artist of the work for this site (e621). For
	 * every other site it names whoever posted, so the panel can't say "credits". */
	credits: boolean;
}

/** Sites where ReFurrer returns the artist of the work rather than the poster. */
export function refurrerCreditsArtist(site: LookupSite): boolean {
	return site === 'e621';
}

/** A ReFurrer person ID, as saved with an artist and sent back by the forms. */
export function isRefurrerPersonId(value: unknown): value is string {
	return typeof value === 'string' && /^[a-z0-9]{1,32}$/.test(value);
}
