import { expect, type Locator } from '@playwright/test';

// An NSFW image's blur, checked as rendered: the `blurred` class alone still
// passes when its CSS stops blurring. Both poll, so a filter transition that is
// still running settles first.

/** A computed filter with a nonzero blur(). */
const BLURRED = /blur\((?!0(px)?\))/;

export async function expectBlurred(img: Locator) {
	await expect(img).toHaveClass(/\bblurred\b/);
	await expect(img).toHaveCSS('filter', BLURRED);
}

export async function expectUnblurred(img: Locator) {
	await expect(img).not.toHaveClass(/\bblurred\b/);
	await expect(img).toHaveCSS('filter', 'none');
}
