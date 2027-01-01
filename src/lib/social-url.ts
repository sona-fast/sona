// A typed social link as the server stores it: the protocol denylist and the
// handle-to-profile-link rules. Pure, with no $lib/server imports, so the browser
// can tell whether a link survives the save (src/lib/artist-identity-view.ts).
// $lib/server/validate and $lib/server/handle-normalize re-export these.

import { RESERVED_SEGMENTS, extractHandle, platformDomains, type SocialPlatform } from './social-platforms';

/**
 * Remove C0 controls and DEL. Shared by every guard that runs a protocol
 * denylist against a user-supplied URL, so the guards cannot strip different
 * character sets and disagree about what they are inspecting.
 */
export function stripControlChars(s: string): string {
	return s.replace(/[\u0000-\u001F\u007F]/g, '');
}

/**
 * Sanitize a URL — reject javascript: and data: protocols, enforce max length.
 * Returns the URL if valid, null if not.
 */
export function sanitizeUrl(url: string | null | undefined): string | null {
	if (!url) return null;
	// Strip C0 controls and DEL before any check below. Browsers remove tab, LF
	// and CR from a URL at parse time, so every guard here has to run on the
	// string the browser will end up with, not the one we were handed: `/\t/host`
	// passes the protocol-relative check as root-relative and is then read as
	// `//host`, pointing at an external origin. That was the live bypass; the same
	// split against `javascript:` only ever produced a value the URL parser
	// rejects, so it is covered here as hardening rather than as a fix.
	//
	// Strip BEFORE the trim, not after: most C0 characters are not whitespace, so
	// a leading one survives trim() and leaves the spaces behind it in place —
	// enough to walk '<NUL>   javascript:alert(1)' past the protocol check too.
	// These characters are never legal unescaped in a URL, so removing them
	// cannot damage a legitimate value.
	const trimmed = stripControlChars(url).trim();
	if (!trimmed) return null;
	if (trimmed.length > 2048) return null;

	// Block dangerous protocols
	const lower = trimmed.toLowerCase();
	if (lower.startsWith('javascript:') || lower.startsWith('data:') || lower.startsWith('vbscript:')) {
		return null;
	}

	// Root-relative path — the /img/<key> form storage falls back to when no
	// public CDN URL is configured. Same-origin by construction; prefixing
	// https:// would corrupt it into an external-looking URL.
	// ('//host' and '/\\host' are protocol-relative in browsers — not root-relative.)
	if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.startsWith('/\\')) {
		return trimmed;
	}

	// Add https:// if no protocol present
	if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
		return 'https://' + trimmed;
	}

	return trimmed;
}

/** Letters, digits, and . _ - — what a bare handle may contain (Bluesky handles
 *  contain dots). */
const HANDLE_CHARS = /^[A-Za-z0-9._-]+$/;

/** sanitizeUrl's length cap (above), mirrored for the flattened Patreon URL,
 *  which is returned without passing through sanitizeUrl. Keep the two equal. */
const MAX_URL_LENGTH = 2048;

/** Canonical profile-URL prefix, used to build a URL from a bare handle. */
const PROFILE_URL_PREFIX: Record<SocialPlatform, string> = {
	twitter: 'https://twitter.com/',
	bluesky: 'https://bsky.app/profile/',
	telegram: 'https://t.me/',
	furaffinity: 'https://www.furaffinity.net/user/',
	furtrack: 'https://www.furtrack.com/user/',
	deviantart: 'https://www.deviantart.com/',
	patreon: 'https://www.patreon.com/',
	instagram: 'https://www.instagram.com/'
};

/**
 * Normalize a social field into a storable URL, so a bare handle no longer becomes a
 * broken `https://<handle>` link (what sanitizeUrl does on its own).
 *
 * - Empty/blank → '' (unchanged).
 * - Already looks like a URL — an `http(s)://` scheme, a path `/`, or the platform's own
 *   domain — → run through sanitizeUrl, preserving behavior for pasted profile links.
 * - Otherwise treat it as a bare handle: strip a leading `@` and build the canonical
 *   profile URL. A handle that isn't a plausible username (whitespace, a `javascript:`
 *   style scheme, other junk) yields '' rather than a bogus URL.
 *
 * A bare Bluesky handle such as `name.bsky.social` has dots but no scheme/slash/known
 * domain, so it is deliberately treated as a handle → https://bsky.app/profile/name.bsky.social.
 *
 * Patreon creator links come in several spellings (patreon.com/<name>, /c/<name>,
 * /cw/<name>, /join/<name>, /checkout/<name>); a patreon.com URL that names a creator is stored as the one form
 * https://www.patreon.com/<name>, casing kept. One with no creator in it
 * (user?u=<id>, bePatron?u=<id>, posts/<slug>, bare /cw) keeps the sanitizeUrl result.
 */
export function normalizeSocialUrl(
	platform: SocialPlatform,
	input: string | null | undefined
): string {
	if (!input) return '';
	// Same C0+DEL strip, in the same place, as sanitizeUrl — this function repeats
	// that protocol denylist locally, so it has to run on the same string or the
	// two drift: a leading control character is not whitespace, survives trim(),
	// and walks '<NUL>javascript:…' past the check below.
	const trimmed = stripControlChars(input).trim();
	if (!trimmed) return '';

	const lower = trimmed.toLowerCase();
	if (
		lower.startsWith('javascript:') ||
		lower.startsWith('data:') ||
		lower.startsWith('vbscript:')
	) {
		return '';
	}

	const domains = platformDomains(platform);
	const looksLikeUrl =
		lower.startsWith('http://') ||
		lower.startsWith('https://') ||
		trimmed.includes('/') ||
		domains.some((d) => lower.includes(d));
	if (looksLikeUrl) {
		if (platform === 'patreon') {
			const flat = flattenPatreonUrl(trimmed);
			if (flat) return flat;
		}
		return sanitizeUrl(trimmed) ?? '';
	}

	// Bare handle: keep letters, digits, and . _ - (Bluesky handles contain dots).
	const handle = trimmed.replace(/^@+/, '');
	if (!handle || !HANDLE_CHARS.test(handle)) return '';
	return PROFILE_URL_PREFIX[platform] + handle;
}

/** https://www.patreon.com/<name> for a patreon.com URL naming a creator, else ''.
 *  Requires the patreon.com host itself — extractHandle alone would read the first
 *  label of any other host (evil.com/x → "evil.com") as a handle. */
export function flattenPatreonUrl(url: string): string {
	const host = url
		.toLowerCase()
		.replace(/^https?:\/\//, '')
		.replace(/^\/\//, '')
		.replace(/^www\./, '');
	if (!host.startsWith('patreon.com/')) return '';
	const handle = extractHandle('patreon', url);
	if (!HANDLE_CHARS.test(handle)) return '';
	// '.' and '..' are path navigation, not a creator.
	if (/^\.+$/.test(handle)) return '';
	if (RESERVED_SEGMENTS.patreon?.includes(handle.toLowerCase())) return '';
	const flat = PROFILE_URL_PREFIX.patreon + handle;
	return flat.length > MAX_URL_LENGTH ? '' : flat;
}
