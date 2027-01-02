import { test, expect, type Page } from '@playwright/test';
import { failOnPageErrors } from './page-errors';
import { countViewTransitions, inPlaceState, markWindow } from './in-place';
import { waitForHydration } from './admin-login';
import { contrastRatio, overlayColors } from './contrast';
import { expectBlurred, expectUnblurred } from './blur';

// A gallery filter change has to feel like the page updating in place, not a
// reload. A visitor reported "the page refreshes on many of the dropdowns".
// The document never actually reloaded; four things together made it look
// like it did:
//   1. a whole-page View Transition faded the document out and back in,
//   2. the navigation scrolled back to the top,
//   3. focus left the select for the body,
//   4. the unkeyed grid reused card elements by position and swapped their
//      src, so every card flashed to a different image.
// The card test covers the second report: a ~290px card downloaded the
// 800px transform. Seed: tests/e2e/fixtures/seed.sql, which publishes five
// top-level images, newest first: mature-ref-sheet, ref-sheet, parent-piece,
// caption-piece-nsfw, caption-piece-sfw. mature-ref-sheet and
// caption-piece-nsfw are the NSFW cards, and only ref-sheet is tagged
// 'reference'. Under NSFW only, parent-piece and caption-piece-sfw show
// through their NSFW variants.

failOnPageErrors();

const sortSelect = (page: Page) => page.getByRole('combobox', { name: 'Sort by' });
const cardLinks = (page: Page) => page.locator('.grid a.card');
// Card links carry the grid's filters and sort as a query (SONA-179), so match
// the piece by path.
const cardHref = (slug: string) => new RegExp(`^/gallery/${slug}(\\?|$)`);

// In `vite dev`, a change made before hydration does nothing, and rewriting
// srcset before it makes Svelte log hydration_attribute_changed. The search
// box shows at every width (the filter selects hide below 768px). Before
// hydration a change there does nothing (there is no form); after it, the
// change navigates to ?q=. Each attempt types a new value, so a retry still
// fires `change`. Clearing it again brings back the full grid.
async function gotoHydrated(page: Page) {
	await page.goto('/gallery');
	const search = page.locator('input[type="search"]');
	let attempt = 0;
	await expect(async () => {
		attempt++;
		await search.fill(`e2e-probe-${attempt}`);
		await search.press('Enter');
		await expect(page).toHaveURL(new RegExp(`[?&]q=e2e-probe-${attempt}(&|$)`), { timeout: 1500 });
	}).toPass({ timeout: 45_000 });
	await search.fill('');
	await search.press('Enter');
	await expect(page).not.toHaveURL(/[?&]q=/);
	await expect(cardLinks(page)).toHaveCount(5);
}

test.describe('gallery filter change', () => {
	// Short enough that the seeded grid scrolls; wide enough that the filter
	// selects show (they hide below 768px).
	test.use({ viewport: { width: 1280, height: 420 } });
	test.beforeEach(() => test.slow());

	test('updates in place: no reload, no fade, same scroll, same focus, same cards', async ({ page }) => {
		await countViewTransitions(page);
		await gotoHydrated(page);
		await expect(cardLinks(page).first()).toHaveAttribute('href', cardHref('mature-ref-sheet'));

		// Tag the window, and remember each card's img element by the piece it shows.
		await markWindow(page);
		await page.evaluate(() => {
			const w = window as unknown as { __imgs: Record<string, [Element, string]> };
			w.__imgs = {};
			for (const a of document.querySelectorAll('.grid a.card')) {
				const img = a.querySelector('img')!;
				w.__imgs[new URL((a as HTMLAnchorElement).href).pathname] = [img, img.getAttribute('src')!];
			}
		});
		const before = await page.evaluate(() => Object.keys((window as unknown as { __imgs: object }).__imgs));
		expect(before).toHaveLength(5);

		await sortSelect(page).focus();
		await page.evaluate(() => window.scrollTo(0, 150));
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(150);
		const documents: string[] = [];
		page.on('request', (r) => {
			if (r.resourceType() === 'document') documents.push(r.url());
		});

		await sortSelect(page).selectOption('oldest');
		await expect(page).toHaveURL(/[?&]sort=oldest(&|$)/);
		await expect(cardLinks(page).first()).toHaveAttribute('href', cardHref('caption-piece-sfw'));

		// (a) No document load: the window is the same one, and no HTML was
		// fetched. No whole-page fade either.
		expect(await inPlaceState(page)).toEqual({ sameWindow: true, transitions: 0 });
		expect(documents).toEqual([]);
		// (b) The page stays where the visitor scrolled it.
		expect(await page.evaluate(() => window.scrollY)).toBe(150);
		// (c) Focus stays on the select they just changed.
		await expect(sortSelect(page)).toBeFocused();
		// (d) Every card that was there before keeps its own img element and src,
		// so none of them flashes to another image.
		const kept = await page.evaluate(() => {
			const w = window as unknown as { __imgs: Record<string, [Element, string]> };
			return Object.fromEntries(
				[...document.querySelectorAll('.grid a.card')].map((a) => {
					const href = new URL((a as HTMLAnchorElement).href).pathname;
					const img = a.querySelector('img')!;
					const [was, src] = w.__imgs[href] ?? [];
					return [href, { sameElement: img === was, sameSrc: img.getAttribute('src') === src }];
				})
			);
		});
		expect(kept).toEqual(
			Object.fromEntries(before.map((href) => [href, { sameElement: true, sameSrc: true }]))
		);

		// Kept with the test output so a pass can be checked afterwards. (Not
		// settledShot: the footer badge's ember animation loops forever.)
		await page.screenshot({ path: test.info().outputPath('gallery-after-sort.png') });
	});

	test('an NSFW reveal stays with its image when the sort moves it', async ({ page }) => {
		await gotoHydrated(page);
		const hrefs = () => cardLinks(page).evaluateAll((as) => as.map((a) => new URL((a as HTMLAnchorElement).href).pathname));
		const blurredHrefs = () =>
			cardLinks(page).evaluateAll((as) =>
				as.filter((a) => a.querySelector('img.blurred')).map((a) => new URL((a as HTMLAnchorElement).href).pathname)
			);
		const mature = page.locator('.grid a.card[href^="/gallery/mature-ref-sheet"]');

		expect(await hrefs()).toHaveLength(5);
		expect((await hrefs())[0]).toBe('/gallery/mature-ref-sheet');
		const nsfwBefore = await blurredHrefs();
		expect(nsfwBefore).toContain('/gallery/mature-ref-sheet');
		await expectBlurred(mature.locator('img'));

		await mature.locator('.nsfw-overlay').click();
		await expect(page).toHaveURL(/\/gallery(\?|$)/);
		await expectUnblurred(mature.locator('img'));

		await sortSelect(page).selectOption('oldest');
		await expect(page).toHaveURL(/[?&]sort=oldest(&|$)/);
		await expect(cardLinks(page).first()).toHaveAttribute('href', cardHref('caption-piece-sfw'));

		// The revealed card moved, and is still revealed.
		expect((await hrefs()).indexOf('/gallery/mature-ref-sheet')).toBeGreaterThan(0);
		await expectUnblurred(mature.locator('img'));
		await expect(mature.locator('.nsfw-overlay')).toHaveCount(0);
		// And no other NSFW card took the reveal: every one still blurred.
		const stillBlurred = nsfwBefore.filter((h) => h !== '/gallery/mature-ref-sheet');
		expect((await blurredHrefs()).sort()).toEqual(stillBlurred.sort());
		for (const href of stillBlurred) await expectBlurred(page.locator(`.grid a.card[href^="${href}"] img`));

		await page.screenshot({ path: test.info().outputPath('gallery-reveal-after-sort.png') });
	});

	// Focus stays on the filter, so a screen reader hears the change from a
	// status region. It names the sort and the filters as well as the count,
	// so a change that keeps the count (a sort) still changes what it says.
	test('announces the results, the filters, and the sort, since focus stays on the filter', async ({ page }) => {
		await gotoHydrated(page);
		const status = page.locator('[role="status"].sr-only');
		await expect(status).toHaveText(/^5 artworks, Sort by: /);
		const before = await status.textContent();

		await sortSelect(page).focus();
		await sortSelect(page).selectOption('oldest');
		await expect(page).toHaveURL(/[?&]sort=oldest(&|$)/);
		await expect(status).toHaveText('5 artworks, Sort by: Oldest upload');
		expect(await status.textContent()).not.toBe(before);

		const tagSelect = page.getByRole('combobox', { name: 'Tag', exact: true });
		await tagSelect.focus();
		await tagSelect.selectOption('reference');
		await expect(page).toHaveURL(/[?&]tag=reference(&|$)/);
		await expect(tagSelect).toBeFocused();
		await expect(status).toHaveText('1 artwork, Tag: reference, Sort by: Oldest upload');
		// The visible count is plain text, not a second live region.
		await expect(page.locator('p.count')).toHaveText('1 artwork');
		await expect(page.locator('p.count')).not.toHaveAttribute('role');
	});
});

// SONA-257: the Content select narrows the grid to SFW or NSFW pieces, in
// place like the other filters. In the seed, mature-ref-sheet and
// caption-piece-nsfw are the NSFW cards. parent-piece and caption-piece-sfw
// are SFW, each with an NSFW variant (variant-piece, caption-sfw-extra-alt): they
// show under SFW only as themselves, and under NSFW only through that variant.
test.describe('gallery Content filter', () => {
	test.use({ viewport: { width: 1280, height: 900 } });
	test.beforeEach(() => test.slow());

	const contentSelect = (page: Page) => page.getByRole('combobox', { name: 'Content', exact: true });
	const cardPaths = (page: Page) =>
		cardLinks(page).evaluateAll((as) => as.map((a) => new URL((a as HTMLAnchorElement).href).pathname).sort());

	test('SFW only and NSFW only narrow the grid in place, and the status names the filter', async ({ page }) => {
		await gotoHydrated(page);
		const status = page.locator('[role="status"].sr-only');
		await expect(contentSelect(page)).toHaveValue('');

		await contentSelect(page).focus();
		await contentSelect(page).selectOption('sfw');
		await expect(page).toHaveURL(/[?&]rating=sfw(&|$)/);
		await expect(cardLinks(page)).toHaveCount(3);
		expect(await cardPaths(page)).toEqual([
			'/gallery/caption-piece-sfw',
			'/gallery/parent-piece',
			'/gallery/ref-sheet'
		]);
		await expect(contentSelect(page)).toBeFocused();
		await expect(status).toHaveText(/^3 artworks, Content: SFW only, Sort by: /);
		await expect(page.locator('p.count')).toHaveText('3 artworks');
		// Card links carry the filter, so the detail page pages the same set.
		await expect(cardLinks(page).first()).toHaveAttribute('href', /\?rating=sfw$/);
		await page.screenshot({ path: test.info().outputPath('gallery-content-sfw-only.png') });

		await contentSelect(page).selectOption('nsfw');
		await expect(page).toHaveURL(/[?&]rating=nsfw(&|$)/);
		await expect(cardLinks(page)).toHaveCount(4);
		expect(await cardPaths(page)).toEqual([
			'/gallery/caption-piece-nsfw',
			'/gallery/caption-sfw-extra-alt',
			'/gallery/mature-ref-sheet',
			'/gallery/variant-piece'
		]);
		await expect(status).toHaveText(/^4 artworks, Content: NSFW only, Sort by: /);
		// Choosing NSFW only reveals nothing: every card stays blurred, the
		// variant cards included, and each shows its variant's own thumbnail.
		for (const img of await cardLinks(page).locator('img').all()) await expectBlurred(img);
		await expect(page.locator('.grid a.card[href^="/gallery/variant-piece"] img')).toHaveAttribute(
			'src',
			/variantpiece/
		);
		await expect(page.locator('.grid a.card[href^="/gallery/caption-sfw-extra-alt"] img')).toHaveAttribute(
			'src',
			/captionsfwextra/
		);
		await page.screenshot({ path: test.info().outputPath('gallery-content-nsfw-only.png') });

		await contentSelect(page).selectOption('');
		await expect(page).not.toHaveURL(/[?&]rating=/);
		await expect(cardLinks(page)).toHaveCount(5);
		await expect(status).not.toHaveText(/Content/);
	});

	test('an empty filtered grid links back to all content, keeping the other filters', async ({ page }) => {
		// ref-sheet is the only 'reference' piece, and it is SFW.
		await page.goto('/gallery?tag=reference&rating=nsfw&page=1');
		await waitForHydration(page);
		await expect(cardLinks(page)).toHaveCount(0);
		const empty = page.locator('p.empty');
		await expect(empty).toContainText('No artwork found.');
		const showAll = empty.getByRole('link', { name: 'Show all content' });
		await expect(showAll).toHaveAttribute('href', '/gallery?tag=reference');
		await page.screenshot({ path: test.info().outputPath('gallery-content-empty.png') });

		await showAll.click();
		await expect(page).toHaveURL(/\/gallery\?tag=reference$/);
		await expect(cardLinks(page)).toHaveCount(1);
		await expect(contentSelect(page)).toHaveValue('');
	});

	test('an empty grid the other filters empty too gets no Show all content link', async ({ page }) => {
		// No 'reference' piece's title matches the search, so dropping the
		// rating would land on another empty grid.
		await page.goto('/gallery?tag=reference&q=zzznomatch&rating=nsfw');
		await expect(cardLinks(page)).toHaveCount(0);
		const empty = page.locator('p.empty');
		await expect(empty).toHaveText('No artwork found.');
		await expect(empty.getByRole('link')).toHaveCount(0);
		await page.screenshot({ path: test.info().outputPath('gallery-content-empty-no-link.png') });
	});

	test("the piece page's Gallery breadcrumb goes back to the grid it came from", async ({ page }) => {
		const params = (url: string) => Object.fromEntries(new URL(url, 'http://x').searchParams);
		const grid = { tag: 'reference', rating: 'sfw', sort: 'oldest' };
		await page.goto('/gallery?tag=reference&rating=sfw&sort=oldest');
		await expect(cardLinks(page)).toHaveCount(1);
		await cardLinks(page).first().click();
		await expect(page).toHaveURL(/\/gallery\/ref-sheet\?/);

		const crumb = page.locator('nav.breadcrumb').getByRole('link', { name: 'Gallery', exact: true });
		expect(params((await crumb.getAttribute('href'))!)).toEqual(grid);
		await page.screenshot({ path: test.info().outputPath('gallery-breadcrumb-detail.png') });
		await crumb.click();
		await expect(page).toHaveURL(/\/gallery\?/);
		expect(params(page.url())).toEqual(grid);
		await expect(cardLinks(page)).toHaveCount(1);
		await expect(cardLinks(page).first()).toHaveAttribute('href', cardHref('ref-sheet'));
		await expect(contentSelect(page)).toHaveValue('sfw');
		await expect(sortSelect(page)).toHaveValue('oldest');

		// A piece outside the link's filter shows unfiltered, and its
		// breadcrumb drops the filter with the rest of its links.
		await page.goto('/gallery/mature-ref-sheet?rating=sfw&sort=oldest');
		expect(params((await crumb.getAttribute('href'))!)).toEqual({ sort: 'oldest' });
	});

	test('an empty grid with no Content filter keeps its plain empty line', async ({ page }) => {
		await page.goto('/gallery?q=no-such-artwork-e2e');
		await expect(page.locator('p.empty')).toHaveText('No artwork found.');
		await expect(page.locator('p.empty').getByRole('link')).toHaveCount(0);
	});

	test('ignores an unknown rating and shows the whole grid', async ({ page }) => {
		await page.goto('/gallery?rating=SFW');
		await expect(cardLinks(page)).toHaveCount(5);
		await expect(contentSelect(page)).toHaveValue('');
	});

	// A shared link unfurls with og:image unblurred, so the preview must never
	// be an NSFW piece. mature-ref-sheet is the newest card; under NSFW only
	// the other cards are caption-piece-nsfw and the SFW pieces' NSFW variants.
	// ref-sheet is the newest SFW card.
	const ogImage = (page: Page) => page.locator('meta[property="og:image"]');

	test('the link preview skips NSFW cards', async ({ page }) => {
		await page.goto('/gallery');
		await expect(cardLinks(page).first()).toHaveAttribute('href', cardHref('mature-ref-sheet'));
		await expect(ogImage(page)).toHaveAttribute('content', /\/e2e\/refsheet\.png$/);

		await page.goto('/gallery?rating=nsfw');
		await expect(cardLinks(page)).toHaveCount(4);
		await expect(ogImage(page)).toHaveCount(0);
	});
});

// On a phone the other filter selects hide to save room, but the Content
// select stays, on its own row under the search box: a shared ?rating= link
// must show the filter it applies, and a visitor must be able to clear it.
test.describe('gallery Content filter on a phone', () => {
	test.use({ viewport: { width: 390, height: 844 } });
	test.beforeEach(() => test.slow());

	test('shows the Content select and hides the other filter selects', async ({ page }) => {
		await gotoHydrated(page);
		const content = page.getByRole('combobox', { name: 'Content', exact: true });
		await expect(content).toBeVisible();
		// iOS Safari zooms the page when a field under 16px takes focus.
		const search = page.locator('.filters input[type="search"]');
		for (const field of [content, search]) {
			const fontSize = await field.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
			expect(fontSize).toBeGreaterThanOrEqual(16);
		}
		const [searchBox, contentBox] = [await search.boundingBox(), await content.boundingBox()];
		// Its own full-width row, directly under the search box.
		expect(contentBox!.y).toBeGreaterThan(searchBox!.y + searchBox!.height - 1);
		expect(Math.abs(contentBox!.width - searchBox!.width)).toBeLessThanOrEqual(1);
		for (const hidden of [
			page.locator('.filters select[aria-label="Tag"]'),
			page.locator('.filters input[aria-label="Artist"]'),
			page.locator('.filters select[aria-label="Character"]'),
			page.locator('.filters select[aria-label="Sort by"]')
		]) {
			await expect(hidden).toHaveCount(1);
			await expect(hidden).toBeHidden();
		}

		await content.selectOption('sfw');
		await expect(page).toHaveURL(/[?&]rating=sfw(&|$)/);
		await expect(cardLinks(page)).toHaveCount(3);
		await expect(cardLinks(page).first()).toHaveAttribute('href', cardHref('ref-sheet'));
		await page.screenshot({ path: test.info().outputPath('gallery-content-phone.png'), fullPage: true });
	});
});

// A set filter reads as set (SONA-257, option A3): Tag, Artist, Character and
// Content show their value semibold with an accent caret, and "Clear filters"
// on the count line drops them all while keeping the sort. Sort always has a
// value, so it never reads as set.
const clearFilters = (page: Page) => page.getByRole('link', { name: 'Clear filters' });
const urlParams = (url: string) => Object.fromEntries(new URL(url, 'http://x').searchParams);
const weight = (el: ReturnType<Page['locator']>) => el.evaluate((e) => getComputedStyle(e).fontWeight);

test.describe('a set gallery filter', () => {
	test.use({ viewport: { width: 1280, height: 900 } });
	test.beforeEach(() => test.slow());

	test('marks each set filter and clears them all, keeping the sort', async ({ page }) => {
		await page.goto('/gallery?tag=reference&rating=sfw&sort=oldest&page=1');
		await waitForHydration(page);
		const tag = page.locator('.filters select[aria-label="Tag"]');
		const content = page.locator('.filters select[aria-label="Content"]');
		const unset = [
			page.locator('.filters input[aria-label="Artist"]'),
			page.locator('.filters select[aria-label="Character"]'),
			page.locator('.filters select[aria-label="Sort by"]')
		];
		for (const set of [tag, content]) {
			await expect(set).toHaveClass(/\binput-active\b/);
			expect(await weight(set)).toBe('600');
		}
		for (const field of unset) {
			await expect(field).not.toHaveClass(/\binput-active\b/);
			expect(await weight(field)).not.toBe('600');
		}
		// The accent caret differs from the plain one.
		const caret = (el: typeof tag) => el.evaluate((e) => getComputedStyle(e).backgroundImage);
		expect(await caret(tag)).not.toBe(await caret(unset[2]));
		await expect(clearFilters(page)).toBeVisible();
		await page.screenshot({ path: test.info().outputPath('gallery-filter-set.png') });

		await clearFilters(page).click();
		await expect(page).not.toHaveURL(/[?&](tag|rating)=/);
		expect(urlParams(page.url())).toEqual({ sort: 'oldest' });
		await expect(cardLinks(page)).toHaveCount(5);
		await expect(tag).toHaveValue('');
		await expect(content).toHaveValue('');
		await expect(page.locator('.filters select[aria-label="Sort by"]')).toHaveValue('oldest');
		await expect(clearFilters(page)).toHaveCount(0);
		for (const field of [tag, content]) await expect(field).not.toHaveClass(/\binput-active\b/);
		// The link unmounts, so focus moves to the search box, not the body
		// (WCAG 2.4.3), and the status no longer names the cleared filters.
		await expect(page.locator('.filters input[type="search"]')).toBeFocused();
		expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');
		const status = page.locator('[role="status"].sr-only');
		await expect(status).toHaveText('5 artworks, Sort by: Oldest upload');
		await expect(status).not.toContainText('Tag:');
		await expect(status).not.toContainText('Content:');
	});

	test('marks a set artist and counts a search as a filter', async ({ page }) => {
		const artist = page.locator('.filters input[aria-label="Artist"]');
		const chevronColor = () =>
			artist.locator('xpath=..').locator('.select-chevron').evaluate((e) => getComputedStyle(e).color);
		await page.goto('/gallery');
		const plainChevron = await chevronColor();

		await page.goto('/gallery?artist=Test%20Artist');
		await expect(artist).toHaveClass(/\binput-active\b/);
		expect(await weight(artist)).toBe('600');
		// The accent caret: --primary-text, not the plain caret's colour.
		const accent = await page.evaluate(() => {
			const probe = document.createElement('span');
			probe.style.color = 'var(--primary-text)';
			document.body.append(probe);
			const color = getComputedStyle(probe).color;
			probe.remove();
			return color;
		});
		expect(await chevronColor()).not.toBe(plainChevron);
		expect(await chevronColor()).toBe(accent);
		await expect(clearFilters(page)).toBeVisible();

		await page.goto('/gallery?q=Piece');
		await expect(clearFilters(page)).toHaveAttribute('href', '/gallery');

		await page.goto('/gallery?sort=oldest');
		await expect(clearFilters(page)).toHaveCount(0);
	});

	test('keeps the semibold value in forced colours', async ({ page }) => {
		await page.emulateMedia({ forcedColors: 'active' });
		await page.goto('/gallery?rating=nsfw');
		expect(await weight(page.locator('.filters select[aria-label="Content"]'))).toBe('600');
		await expect(clearFilters(page)).toBeVisible();
		await page.screenshot({ path: test.info().outputPath('gallery-filter-set-forced-colors.png') });
	});
});

test.describe('a set gallery filter on a phone', () => {
	test.use({ viewport: { width: 390, height: 844 } });
	test.beforeEach(() => test.slow());

	test('shows Clear filters, and it clears the filter', async ({ page }) => {
		await page.goto('/gallery?rating=nsfw&sort=oldest');
		await waitForHydration(page);
		await expect(clearFilters(page)).toBeVisible();
		await page.screenshot({ path: test.info().outputPath('gallery-filter-set-phone.png') });
		await clearFilters(page).click();
		await expect(page).not.toHaveURL(/[?&]rating=/);
		expect(urlParams(page.url())).toEqual({ sort: 'oldest' });
		await expect(cardLinks(page)).toHaveCount(5);
		await expect(clearFilters(page)).toHaveCount(0);
		// The search box is one of the two controls a phone shows, so the focus
		// it takes is on screen.
		await expect(page.locator('.filters input[type="search"]')).toBeFocused();
		await expect(page.locator('.filters input[type="search"]')).toBeVisible();
		await expect(page.locator('[role="status"].sr-only')).not.toContainText('Content:');
	});
});

// The filter row at desktop widths (SONA-257, option B2): the search box and
// the grid/list toggle on row 1, the five selects in an even grid on row 2.
// At 820 the grid holds four columns, so Sort starts a second grid row under
// Tag, at Tag's width.
for (const { width, locale, columns } of [
	{ width: 1024, locale: 'en', columns: 5 },
	{ width: 820, locale: 'en', columns: 4 },
	{ width: 1280, locale: 'ja', columns: 5 }
]) {
	test(`the ${locale} filter row at ${width}px puts search on its own row and the selects in even columns`, async ({
		page
	}) => {
		test.slow();
		await page.setViewportSize({ width, height: 900 });
		await page.context().addCookies([{ name: 'PARAGLIDE_LOCALE', value: locale, domain: 'localhost', path: '/' }]);
		await page.goto('/gallery');
		const box = async (selector: string) => (await page.locator(selector).boundingBox())!;
		const search = await box('.filters .search-wrapper');
		const toggle = await box('.filters .view-toggle');
		const selects = await Promise.all(
			(await page.locator('.filters .select-wrapper').all()).map(async (s) => (await s.boundingBox())!)
		);
		expect(selects).toHaveLength(5);
		// Row 1: search and the toggle, nothing else.
		expect(Math.abs(toggle.y + toggle.height / 2 - (search.y + search.height / 2))).toBeLessThanOrEqual(1);
		expect(toggle.x).toBeGreaterThan(search.x + search.width - 1);
		for (const s of selects) expect(s.y).toBeGreaterThanOrEqual(search.y + search.height);
		// Row 2: `columns` selects share one top at one width.
		const first = selects.slice(0, columns);
		for (const s of first) {
			expect(Math.abs(s.y - selects[0].y)).toBeLessThanOrEqual(1);
			expect(Math.abs(s.width - selects[0].width)).toBeLessThanOrEqual(1);
		}
		// Whatever wraps lines up with the column above it.
		for (const [i, s] of selects.slice(columns).entries()) {
			expect(s.y).toBeGreaterThan(selects[0].y + selects[0].height - 1);
			expect(Math.abs(s.x - selects[i].x)).toBeLessThanOrEqual(1);
			expect(Math.abs(s.width - selects[i].width)).toBeLessThanOrEqual(1);
		}
		const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
		expect(overflow).toBeLessThanOrEqual(0);
		await page.screenshot({ path: test.info().outputPath(`gallery-filter-row-${width}-${locale}.png`) });
	});
}

test('the artist list opens under its field in the two-row filter bar', async ({ page }) => {
	test.slow();
	await page.setViewportSize({ width: 1024, height: 900 });
	await page.goto('/gallery');
	await waitForHydration(page);
	const artist = page.locator('.filters input[aria-label="Artist"]');
	const list = page.locator('#artist-combobox-list');
	await expect(async () => {
		await artist.click();
		await expect(list).toBeVisible({ timeout: 1500 });
	}).toPass({ timeout: 30_000 });
	const [field, menu] = [(await artist.boundingBox())!, (await list.boundingBox())!];
	expect(menu.y).toBeGreaterThanOrEqual(field.y + field.height);
	expect(Math.abs(menu.x - field.x)).toBeLessThanOrEqual(1);
	expect(Math.abs(menu.width - field.width)).toBeLessThanOrEqual(1);
});

// The worst case for the NSFW card's overlay is white art under the 60% scrim:
// both lines have to read at 4.5:1 there, so neither may be faded.
test('the NSFW card overlay text reads at 4.5:1 over white art', async ({ page }) => {
	await page.goto('/gallery');
	const { scrim, texts } = await overlayColors(page, '.grid a.card[href^="/gallery/mature-ref-sheet"] .nsfw-overlay');
	expect(texts.map((t) => t.text)).toEqual(['NSFW', 'Show anyway']);
	for (const { text, rgb } of texts) {
		expect(contrastRatio(rgb, scrim), `"${text}" on the scrim over white`).toBeGreaterThanOrEqual(4.5);
	}
});

// The card's srcset candidates (see cardImage in src/lib/img.ts).
const CARD_WIDTHS = [400, 800];

// On both /gallery and the home page's recent grid, the first card is the
// newest published top-level piece, mature-ref-sheet, seeded at 1200x900 in
// tests/e2e/fixtures/seed.sql. Its square cover slot paints it at the slot
// height times this aspect, so that is the width it needs.
const FIRST_CARD_ASPECT = 1200 / 900;

// cdnImage hands back the raw URL in dev, so every srcset candidate here is the
// same file and currentSrc can't show which one the browser chose. Swap the
// candidates for distinct URLs, keep the card's own `sizes`, and let the
// browser pick: that is the width a real visitor's browser would download.
//
// The home page has no search box to probe, so it waits on the bottom nav's
// hydration signal instead (see waitForHydration).
async function pickedCardWidth(page: Page, path: '/gallery' | '/') {
	await page.route('**/e2e-card-w*.png', (route) =>
		route.fulfill({ path: 'tests/e2e/fixtures/e2e-thumb.png', contentType: 'image/png' })
	);
	if (path === '/gallery') {
		await gotoHydrated(page);
	} else {
		await page.goto(path);
		await waitForHydration(page);
	}
	await expect(cardLinks(page).first()).toHaveAttribute('href', cardHref('mature-ref-sheet'));
	const img = page.locator('.grid a.card img').first();
	await expect(img).toHaveAttribute('sizes', /\S/);
	const srcset = (await img.getAttribute('srcset')) ?? '';
	const widths = [...srcset.matchAll(/\s(\d+)w(?:,|$)/g)].map((m) => Number(m[1]));
	expect(widths).toEqual(CARD_WIDTHS);

	await img.evaluate((el: HTMLImageElement, ws: number[]) => {
		el.srcset = ws.map((w) => `/e2e-card-w${w}.png ${w}w`).join(', ');
	}, widths);
	// The cards are lazy, and the home grid sits below the banner.
	await img.scrollIntoViewIfNeeded();
	await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.currentSrc)).toMatch(/e2e-card-w\d+\.png/);
	return img.evaluate(
		(el: HTMLImageElement, aspect: number) => ({
			picked: Number(/e2e-card-w(\d+)\.png/.exec(el.currentSrc)![1]),
			needed: el.getBoundingClientRect().width * Math.max(1, aspect) * devicePixelRatio
		}),
		FIRST_CARD_ASPECT
	);
}

test.describe('artwork card image size', () => {
	test.beforeEach(() => test.slow());

	test.describe('desktop, 1x', () => {
		test.use({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });

		test('a ~293px card downloads the 400 variant, not 800', async ({ page }) => {
			const { picked, needed } = await pickedCardWidth(page, '/gallery');
			expect(picked).toBeGreaterThanOrEqual(needed);
			expect(picked).toBe(400);
			await page.screenshot({ path: test.info().outputPath('gallery-desktop-1x.png') });
		});
	});

	for (const deviceScaleFactor of [2, 3]) {
		test.describe(`phone, ${deviceScaleFactor}x`, () => {
			test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor });

			test('a phone card never downloads a variant narrower than it paints', async ({ page }) => {
				const { picked, needed } = await pickedCardWidth(page, '/gallery');
				expect(picked).toBeGreaterThanOrEqual(needed);
				await page.screenshot({ path: test.info().outputPath(`gallery-phone-${deviceScaleFactor}x.png`) });
			});
		});
	}

	// At 1x a two-column phone card needs about 233px, so it should get 400.
	// Sized as one column (100vw × 1.34, about 523px) it would get 800, which
	// the 2x and 3x phones above pick either way. Gallery slot: (390 − 32 − 10)
	// / 2 = 174px; home: (390 − 32 − 12) / 2 = 173px.
	test.describe('phone, 1x, two columns', () => {
		test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });

		for (const [name, path] of [['the gallery', '/gallery'], ['the home page', '/']] as const) {
			test(`a card on ${name} downloads the 400 variant`, async ({ page }) => {
				const { picked, needed } = await pickedCardWidth(page, path);
				expect(picked).toBeGreaterThanOrEqual(needed);
				expect(picked).toBe(400);
				await page.screenshot({ path: test.info().outputPath(`card-phone-1x-${path === '/' ? 'home' : 'gallery'}.png`) });
			});
		}
	});
});
