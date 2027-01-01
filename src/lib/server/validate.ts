/**
 * stripControlChars and sanitizeUrl. Defined in $lib/social-url so the browser can
 * read a typed link the way the server will store it; re-exported here because
 * this is where every other validator lives.
 */
export { sanitizeUrl, stripControlChars } from '$lib/social-url';

/**
 * Normalize a site URL used to build links in outgoing email (e.g. the password
 * reset): require an absolute https URL and strip any trailing slash. Returns
 * null for empty input or anything that isn't a valid absolute https URL — so a
 * value `new URL()` would later throw on never gets stored, then swallowed at
 * send time. Shared by the admin Settings save and the setup-CLI seed so both
 * accept/reject identically.
 */
export function normalizeHttpsUrl(value: string | null | undefined): string | null {
	if (!value) return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	try {
		if (new URL(trimmed).protocol !== 'https:') return null;
	} catch {
		return null;
	}
	return trimmed.replace(/\/+$/, '');
}

/**
 * Minimal email shape check (not full RFC 5322) — just enough to catch a typo
 * before it silently breaks password-recovery delivery at send time.
 */
export function isValidEmail(email: string): boolean {
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/**
 * Sanitize a text input — trim, enforce max length.
 *
 * slice() counts UTF-16 code units, so a cap landing inside an astral character
 * (an emoji, most of them two units) would leave a lone high surrogate at the
 * end. That string is not well-formed UTF-8, and encodeURIComponent throws on
 * it — which is how a stray emoji in a 100-character field takes out the con
 * card's PNG save. Drop the half character instead — anywhere in the string, and
 * either half, matching what the card's own renderer strips. Whole pairs match
 * first so that real emoji survive.
 */
export function sanitizeText(text: string | null | undefined, maxLength = 500): string {
	if (!text) return '';
	return text
		.trim()
		.slice(0, maxLength)
		.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (m) => (m.length === 2 ? m : ''));
}

/**
 * Sanitize a tag name — lowercase, alphanumeric + hyphens only. Defined in
 * $lib/tags so the tag suggestion chips in the browser can compare against the
 * Tags input with the rule the server enforces; re-exported here because this
 * is where every other validator lives.
 */
export { sanitizeTag } from '$lib/tags';

/** Far past any real gallery: a page this high just renders empty. */
const MAX_PAGE = 1_000_000;

/**
 * A `?page=` query value as a 1-based page number. Anything that isn't a safe
 * integer once floored (`abc`, `Infinity`, `1e20`, an empty value) is page 1
 * rather than NaN or a value whose OFFSET overflows, either of which would fail
 * the query instead of serving a page. A larger page is clamped to MAX_PAGE.
 */
export function parsePageParam(raw: string | null): number {
	const n = Math.floor(Number(raw));
	return Number.isSafeInteger(n) && n > 1 ? Math.min(n, MAX_PAGE) : 1;
}
