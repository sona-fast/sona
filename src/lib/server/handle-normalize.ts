// Handle normalization for matching a registry artist against LOCAL artists when
// pulling. Mirrors the registry's src/lib/normalize.ts so the two agree on what
// counts as "the same handle". Pure — no DB.
//
// The platform table + bare-handle normalizer live in the client-safe
// `$lib/handle-classify` and `$lib/social-platforms` (the New Artist combobox
// and the public pages need them too); re-exported here so existing server
// importers keep their `handle-normalize` import path.

import { socialHandle } from '../social-label';
import { SOCIAL_KEY_TO_PLATFORM, furAffinityAccount, normalizeHandle } from '../handle-classify';
import { deviantArtUserSubdomain, type Platform } from '../social-platforms';

export { SOCIAL_KEY_TO_PLATFORM, furAffinityAccount, normalizeHandle, type Platform };
// In $lib/social-url so the browser can read a typed link the way it will be stored.
export { flattenPatreonUrl, normalizeSocialUrl } from '../social-url';

export interface NormalizedHandle {
	platform: Platform;
	handleNorm: string;
}

export function socialsToHandles(socials: Record<string, unknown>): NormalizedHandle[] {
	const out: NormalizedHandle[] = [];
	for (const [key, platform] of Object.entries(SOCIAL_KEY_TO_PLATFORM)) {
		const raw = socials[key];
		if (typeof raw !== 'string') continue;
		const handleNorm = normalizeHandle(platform, raw);
		if (handleNorm) out.push({ platform, handleNorm });
	}
	return out;
}

/** True if two socials objects share at least one normalized (platform, handle). */
export function handlesOverlap(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
	const bh = socialsToHandles(b);
	if (bh.length === 0) return false;
	const set = new Set(bh.map((h) => `${h.platform} ${h.handleNorm}`));
	return socialsToHandles(a).some((h) => set.has(`${h.platform} ${h.handleNorm}`));
}

/**
 * A Bluesky handle as the profile link it stands for. A bare handle and a
 * profile link are not read alike: the shared reader drops a leading "www."
 * from a bare value as part of a web address, and on Bluesky that label is part
 * of the handle. In link form "www.artist.example" and "artist.example" stay
 * two accounts, on this side and in the stored link it is compared with.
 */
export function blueskyHandleLink(handle: string): string {
	return `https://bsky.app/profile/${handle.trim().replace(/^@+/, '')}`;
}

/**
 * Rows whose stored socials hold one of `handles` on `platform`. Compares the
 * normalized forms `handlesOverlap` uses, so a pasted x.com link finds an
 * artist stored as twitter.com in any letter case, and the same name on another
 * platform is someone else. On FurAffinity it also reads both spellings of a name
 * as one account, which `handlesOverlap` doesn't. A full scan: there's no handle
 * index, and a site has tens to hundreds of artists.
 */
export function findLocalArtistsByHandle<T extends Record<string, unknown>>(
	rows: T[],
	platform: Platform,
	handles: string[]
): T[] {
	// A bare Bluesky handle is read as its profile link, on the wanted side and
	// on the stored one (a legacy row can hold a bare handle), so a leading
	// "www." survives on both sides or on neither. Every other value is read as
	// socialsToHandles reads it.
	const read = (h: string) =>
		normalizeHandle(platform, platform === 'bluesky' && !h.includes('/') ? blueskyHandleLink(h) : h);
	const account = (h: string) => (platform === 'furaffinity' ? furAffinityAccount(h) : h);
	const wanted = new Set(handles.map(read).filter((h) => h !== '').map(account));
	if (wanted.size === 0) return [];
	const isWanted = (h: string) => wanted.has(account(h));
	const stored = (row: T) =>
		Object.entries(SOCIAL_KEY_TO_PLATFORM)
			.filter(([key, p]) => p === platform && typeof row[key] === 'string')
			.map(([key]) => read(row[key] as string));
	return rows.filter(
		(row) =>
			stored(row).some(isWanted) ||
			storedProfileHandles(row, platform).some(isWanted) ||
			(platform === 'deviantart' && wanted.has(legacyDeviantArtHandle(row.deviantArtUrl) ?? ''))
	);
}

/** The profile links that say who an artist is: each site but Telegram. */
const IDENTITY_SOCIAL_KEYS = [
	'furAffinityUrl',
	'blueskyUrl',
	'twitterUrl',
	'deviantArtUrl',
	'patreonUrl',
	'instagramUrl'
] as const;

/**
 * Whether a stored link and a new one in the same socials field (`twitterUrl`, …)
 * go to the same account. Compares the handle, not the link: a link on
 * sfw.furaffinity.net would be read as its host. Each way round, because only a
 * stored link is read on a DeviantArt subdomain.
 */
function sameSocialAccount(key: string, stored: string | null, next: string | null): boolean {
	if (next === stored) return true;
	// Two <user>.deviantart.com links have no handle to compare, so compare their user.
	if (key === 'deviantArtUrl') {
		const user = legacyDeviantArtHandle(stored);
		if (user && user === legacyDeviantArtHandle(next)) return true;
	}
	const platform = SOCIAL_KEY_TO_PLATFORM[key];
	const holds = (link: string | null, other: string | null) =>
		findLocalArtistsByHandle([{ [key]: link }], platform, [socialHandle(platform, other) ?? '']).length > 0;
	// The other way round only for a new link that reads as a profile, or the
	// legacy DeviantArt subdomain: a new link read as a stored one would have its
	// host taken as the handle, so a page on inkfox.example would be @inkfox.example.
	const nextIsProfile =
		socialHandle(platform, next) !== null || (key === 'deviantArtUrl' && legacyDeviantArtHandle(next) !== null);
	return holds(stored, next) || (nextIsProfile && holds(next, stored));
}

type IdentityFields = Partial<Record<(typeof IDENTITY_SOCIAL_KEYS)[number] | 'name', string | null>>;

/**
 * Whether what is written over a stored artist makes them somebody else: a link
 * they had now goes to another account, or is blanked (null). Without any such
 * link, the name is all there was. A field left out of `next` (undefined), or one
 * the artist didn't have, changes nothing.
 */
export function becomesSomebodyElse(stored: IdentityFields, next: IdentityFields): boolean {
	const held = IDENTITY_SOCIAL_KEYS.filter((key) => stored[key]);
	if (!held.length) return next.name !== undefined && next.name !== stored.name;
	return held.some((key) => next[key] !== undefined && !sameSocialAccount(key, stored[key]!, next[key] ?? null));
}

/**
 * The handles in a row's stored `platform` links, read the way the pasted link
 * is (socialHandle), so a profile on the platform's own subdomain matches:
 * normalizeHandle reads https://sfw.furaffinity.net/user/taro as
 * "sfw.furaffinity.net", and changing that would change registry matching on
 * every fork. Only this lookup reads it as "taro".
 */
function storedProfileHandles(row: Record<string, unknown>, platform: Platform): string[] {
	const out: string[] = [];
	for (const [key, p] of Object.entries(SOCIAL_KEY_TO_PLATFORM)) {
		const stored = row[key];
		if (p !== platform || typeof stored !== 'string') continue;
		const read = socialHandle(platform, stored) ?? '';
		const handle = normalizeHandle(platform, platform === 'bluesky' && read ? blueskyHandleLink(read) : read);
		if (handle) out.push(handle);
	}
	return out;
}

/**
 * The user in a stored legacy DeviantArt link, https://<user>.deviantart.com/,
 * case-folded. normalizeHandle reads that host as the handle
 * "<user>.deviantart.com", and changing it would change registry matching on
 * every fork, so only this lookup reads the legacy form.
 */
function legacyDeviantArtHandle(stored: unknown): string | null {
	if (typeof stored !== 'string' || !stored.trim()) return null;
	const text = stored.trim();
	try {
		const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text.replace(/^\/\//, '')}`);
		return deviantArtUserSubdomain(url.hostname)?.toLowerCase() ?? null;
	} catch {
		return null;
	}
}
