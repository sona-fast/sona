// Pure, dependency-free handle classification/normalization shared by the client
// (the New Artist combobox, to decide name-search vs handle-search and to gate
// create) and the server (handle-normalize.ts re-exports normalizeHandle). No
// $lib/server imports so it is safe to bundle into a Svelte component. Mirrors
// the registry's normalize rules so the two agree on what counts as "the same
// handle".

// The platform tables and the extraction itself live in ./social-platforms, so
// the public pages can bundle them without this module's search classifier.
import { HOST_PREFIXES, RESERVED_SEGMENTS, extractHandle, type Platform } from './social-platforms';

/** Maps the artist *Url column / payload keys to platforms. */
export const SOCIAL_KEY_TO_PLATFORM: Record<string, Platform> = {
	twitterUrl: 'twitter',
	blueskyUrl: 'bluesky',
	telegramUrl: 'telegram',
	furAffinityUrl: 'furaffinity',
	deviantArtUrl: 'deviantart',
	patreonUrl: 'patreon',
	instagramUrl: 'instagram'
};

/** The matching form of a handle: {@link extractHandle}, case-folded, or ''
 *  when a Patreon segment names one of Patreon's own sections rather than an
 *  account. patreon.com/user?u=1 and patreon.com/user?u=2 are two people, and
 *  matching them as the handle 'user' made them one. Only Patreon: the
 *  registry's normalize (PATREON_RESERVED) reserves no other platform's
 *  segments, so other platforms keep the plain handle to stay in step with it. */
export function normalizeHandle(platform: Platform, raw: string | null | undefined): string {
	const handle = extractHandle(platform, raw).toLowerCase();
	return platform === 'patreon' && RESERVED_SEGMENTS.patreon?.includes(handle) ? '' : handle;
}

/**
 * A FurAffinity name as the account it stands for. FurAffinity shows Thistle_Wren
 * for the account at /user/thistlewren, so letter case and underscores don't tell
 * two accounts apart there. That's inferred from how a public FurAffinity library
 * builds its links. For FurAffinity only: on Twitter an underscore makes it
 * somebody else. Kept out of normalizeHandle, which has to agree with the registry.
 * Here rather than in handle-normalize because the browser reads it too.
 */
export function furAffinityAccount(name: string): string {
	const lower = name.toLowerCase();
	return lower.replace(/_/g, '') || lower;
}

export type QueryKind = 'name' | 'handle';

export interface QueryClassification {
	/** 'handle' when the typed text is a social URL or @handle; else 'name'. */
	kind: QueryKind;
	/** Value to send as the registry `handle=` param (handle kind only; '' for name). */
	handleParam: string;
	/** Detected platform when the input carried a recognizable social domain.
	 *  Undefined for a bare "@handle" or a generic non-social URL. */
	platform?: Platform;
	/** Normalized bare handle, for display (handle kind only; '' for name). */
	handle: string;
}

const NAME: QueryClassification = { kind: 'name', handleParam: '', handle: '' };

/**
 * Classify what the user typed into the merged name/search field:
 *   - "@kuttoya"                        → handle (platform unknown, match by bare handle)
 *   - "twitter.com/kuttoya", full URLs  → handle (platform detected from the domain)
 *   - any other "http(s)://…" URL       → handle (platform unknown; a pasted link must
 *                                          not silently become the artist's name)
 *   - plain text                        → name
 */
export function classifyQuery(input: string): QueryClassification {
	const t = (input ?? '').trim();
	if (!t) return NAME;

	if (t.startsWith('@')) {
		const bare = t.replace(/^@+/, '').replace(/[/?#].*$/, '').replace(/\/+$/, '');
		return bare ? { kind: 'handle', handleParam: bare, handle: bare } : NAME;
	}

	// Strip the scheme / protocol-relative slashes / www., then require an EXACT
	// prefix match (mirroring normalizeHandle) and take the platform from the
	// matching prefix. Substring matching would misread ordinary names that merely
	// contain a domain fragment — "cat.meow" (t.me), "wolfx.community" (x.com),
	// "Sweet.Melody" (t.me) — as handles, and the create-block would make those
	// names impossible to enter.
	const lower = t.toLowerCase();
	const s = lower.replace(/^https?:\/\//, '').replace(/^\/\//, '').replace(/^www\./, '');
	for (const platform of Object.keys(HOST_PREFIXES) as Platform[]) {
		for (const prefix of HOST_PREFIXES[platform]) {
			if (s.startsWith(prefix)) {
				return { kind: 'handle', handleParam: t, platform, handle: normalizeHandle(platform, t) };
			}
		}
	}

	if (/^(https?:\/\/|\/\/)/.test(lower)) {
		// A pasted link with no recognized social domain — still must not silently
		// become the artist's name.
		return { kind: 'handle', handleParam: t, handle: t };
	}

	return NAME;
}
