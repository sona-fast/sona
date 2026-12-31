/**
 * A URL slug for `title`: lowercase ASCII letters and digits in hyphen-separated
 * runs, plus a random suffix. A title with no ASCII letters or digits, such as
 * one written only in Japanese, uses `fallback` as the readable part instead of
 * leaving a slug that is only a hyphen and the suffix.
 */
export function slugify(title: string, fallback = 'untitled'): string {
	const base =
		title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-|-$/g, '')
			.slice(0, 60) || fallback;

	const suffix = Math.random().toString(36).slice(2, 6);
	return `${base}-${suffix}`;
}
