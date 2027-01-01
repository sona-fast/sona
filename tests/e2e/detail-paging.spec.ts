import { test, expect, type Page } from '@playwright/test';
import { waitForHydration } from './admin-login';
import { failOnPageErrors } from './page-errors';
import { settledShot } from './settled-shot';

// SONA-179: previous/next paging, by visible controls and by Left/Right arrows,
// on the art detail page (through the grid the visitor came from) and across
// one VR avatar's looks; plus the one-ahead preload of the next piece's hero.
//
// Runs on the SHARED read-only server: it only reads seeded rows
// (fixtures/seed.sql). The grid there holds five published, non-variant
// pieces, newest first: Mature Ref Sheet (07-05), Ref Sheet (07-03), Parent
// Piece SFW (07-01), Caption Piece NSFW (06-02), Caption Piece SFW (06-01).
// A variant never gets a card of its own; under NSFW only an SFW parent's
// first NSFW variant stands in for its card (SONA-257).

failOnPageErrors();

const h1 = (page: Page) => page.locator('.image-meta h1');
const pager = (page: Page) => page.getByRole('navigation', { name: 'Browse the gallery' });
const prevLink = (page: Page) => pager(page).getByRole('link', { name: /^Previous:/ });
const nextLink = (page: Page) => pager(page).getByRole('link', { name: /^Next:/ });

/** Opens `path` fresh and waits for the app to hydrate, so the arrow-key
 *  listener and the client router are attached before the first keypress.
 *  Reduced motion is asked for on the page: the config's `use.reducedMotion`
 *  reaches no browser (see tag-suggestions.spec.ts), and without it the
 *  footer badge's endless glow keeps settledShot from ever settling. */
async function open(page: Page, path: string) {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await page.goto(path);
	await waitForHydration(page);
}

/**
 * Focuses a text input the test adds to the page, presses `key` there, and
 * reports whether anything consumed the key (the pager calls preventDefault
 * when it pages). The flag is read synchronously after dispatch, so there is
 * no wait-and-hope window. The detail pages have no text field of their own.
 */
async function pressInTextInput(page: Page, key: string): Promise<boolean> {
	await page.evaluate(() => {
		const input = document.createElement('input');
		input.type = 'text';
		input.id = 'e2e-paging-input';
		input.value = 'caret here';
		document.querySelector('main')!.prepend(input);
		window.addEventListener('keydown', (e) => {
			(window as unknown as { __pagingConsumed: boolean }).__pagingConsumed = e.defaultPrevented;
		});
	});
	await page.locator('#e2e-paging-input').focus();
	await page.keyboard.press(key);
	const consumed = await page.evaluate(() => (window as unknown as { __pagingConsumed: boolean }).__pagingConsumed);
	await page.evaluate(() => document.getElementById('e2e-paging-input')!.remove());
	return consumed;
}

/** Moves focus off whatever has it, back to the page itself. */
async function blurFocus(page: Page) {
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

test.describe('art detail paging', () => {
	test('arrow keys page through the grid in both directions', async ({ page }) => {
		await open(page, '/gallery/ref-sheet');
		await expect(h1(page)).toHaveText('Ref Sheet');

		await page.keyboard.press('ArrowRight');
		await expect(page).toHaveURL(/\/gallery\/parent-piece$/);
		await expect(h1(page)).toHaveText('Parent Piece SFW');

		await page.keyboard.press('ArrowLeft');
		await expect(page).toHaveURL(/\/gallery\/ref-sheet$/);
		await expect(h1(page)).toHaveText('Ref Sheet');

		await page.keyboard.press('ArrowLeft');
		await expect(page).toHaveURL(/\/gallery\/mature-ref-sheet$/);
		await expect(h1(page)).toHaveText('Mature Ref Sheet');
	});

	test('the buttons page, and each end leaves out the side it has run out of', async ({ page }, testInfo) => {
		await open(page, '/gallery/mature-ref-sheet');
		// First card: no previous piece.
		await expect(nextLink(page)).toHaveAccessibleName('Next: Ref Sheet');
		await expect(prevLink(page)).toHaveCount(0);
		// An arrow toward the missing side does nothing.
		await page.keyboard.press('ArrowLeft');
		await expect(h1(page)).toHaveText('Mature Ref Sheet');

		await nextLink(page).click();
		await expect(h1(page)).toHaveText('Ref Sheet');
		await expect(prevLink(page)).toHaveAccessibleName('Previous: Mature Ref Sheet');
		await expect(nextLink(page)).toHaveAccessibleName('Next: Parent Piece SFW');
		await settledShot(page, testInfo.outputPath('art-detail-pager-middle.png'));

		await nextLink(page).click();
		await expect(h1(page)).toHaveText('Parent Piece SFW');
		await nextLink(page).click();
		await expect(h1(page)).toHaveText('Caption Piece NSFW');
		await nextLink(page).click();
		await expect(h1(page)).toHaveText('Caption Piece SFW');
		// Last card: no next piece.
		await expect(nextLink(page)).toHaveCount(0);
		await expect(prevLink(page)).toBeVisible();

		await prevLink(page).click();
		await expect(h1(page)).toHaveText('Caption Piece NSFW');
	});

	test('arrows do nothing while a text input has focus, or with a modifier held', async ({ page }) => {
		await open(page, '/gallery/mature-ref-sheet');

		expect(await pressInTextInput(page, 'ArrowRight')).toBe(false);
		await page.keyboard.press('Shift+ArrowRight');
		await expect(page).toHaveURL(/\/gallery\/mature-ref-sheet$/);

		// Control: with focus back on the page the same key pages exactly one step,
		// so neither press above was queued behind it.
		await blurFocus(page);
		await page.keyboard.press('ArrowRight');
		await expect(h1(page)).toHaveText('Ref Sheet');
		await expect(page).toHaveURL(/\/gallery\/ref-sheet$/);
	});

	test('pages in the order of the grid the visitor came from, and keeps that context', async ({ page }) => {
		await open(page, '/gallery?sort=oldest');
		// Oldest first: Caption Piece SFW, Caption Piece NSFW, Parent Piece SFW,
		// Ref Sheet, Mature Ref Sheet.
		await page.getByRole('link', { name: /Ref Sheet/ }).filter({ hasNotText: 'Mature' }).first().click();
		await expect(h1(page)).toHaveText('Ref Sheet');
		await expect(page).toHaveURL(/\/gallery\/ref-sheet\?sort=oldest$/);
		await expect(prevLink(page)).toHaveAccessibleName('Previous: Parent Piece SFW');
		await expect(nextLink(page)).toHaveAccessibleName('Next: Mature Ref Sheet');

		await page.keyboard.press('ArrowRight');
		await expect(h1(page)).toHaveText('Mature Ref Sheet');
		// The context rides along, so the walk stays in the oldest-first grid.
		await expect(page).toHaveURL(/\/gallery\/mature-ref-sheet\?sort=oldest$/);
		await expect(nextLink(page)).toHaveCount(0);
	});

	test('the list layout links carry the grid context too', async ({ page }) => {
		await open(page, '/gallery?sort=oldest');
		await page.getByRole('button', { name: 'List view' }).click();
		const rows = page.locator('.list').getByRole('link');
		await expect(rows).toHaveCount(5);
		for (const href of await rows.evaluateAll((els) => els.map((el) => el.getAttribute('href')))) {
			expect(href).toMatch(/\?sort=oldest$/);
		}

		await rows.filter({ hasText: 'Ref Sheet' }).filter({ hasNotText: 'Mature' }).click();
		await expect(h1(page)).toHaveText('Ref Sheet');
		await expect(page).toHaveURL(/\/gallery\/ref-sheet\?sort=oldest$/);
		// Oldest first, so the list's context puts Parent Piece SFW before it.
		await expect(prevLink(page)).toHaveAccessibleName('Previous: Parent Piece SFW');
	});

	test('a variant tile keeps the grid context, and pages from its parent', async ({ page }) => {
		await open(page, '/gallery?sort=oldest');
		await page.getByRole('link', { name: /Parent Piece SFW/ }).first().click();
		await expect(page).toHaveURL(/\/gallery\/parent-piece\?sort=oldest$/);
		await page.locator('a.variant-tile[href^="/gallery/variant-piece"]').click();
		await expect(page).toHaveURL(/\/gallery\/variant-piece\?sort=oldest$/);
		// Still the oldest-first grid, where the parent is the third card.
		await expect(nextLink(page)).toHaveAccessibleName('Next: Ref Sheet');
		await expect(prevLink(page)).toHaveAccessibleName('Previous: Caption Piece NSFW');
	});

	// SONA-257: under SFW only, Mature Ref Sheet and Caption Piece NSFW are out
	// of the grid, so Ref Sheet, the newest SFW piece, has no previous and pages
	// on to Parent Piece, then Caption Piece SFW, the last SFW piece.
	test('pages through the SFW-only grid and keeps ?rating=sfw', async ({ page }) => {
		await open(page, '/gallery?rating=sfw');
		await page.getByRole('link', { name: /Ref Sheet/ }).filter({ hasNotText: 'Mature' }).first().click();
		await expect(h1(page)).toHaveText('Ref Sheet');
		await expect(page).toHaveURL(/\/gallery\/ref-sheet\?rating=sfw$/);
		await expect(prevLink(page)).toHaveCount(0);
		await expect(nextLink(page)).toHaveAccessibleName('Next: Parent Piece SFW');

		await page.keyboard.press('ArrowRight');
		await expect(h1(page)).toHaveText('Parent Piece SFW');
		await expect(page).toHaveURL(/\/gallery\/parent-piece\?rating=sfw$/);
		await expect(prevLink(page)).toHaveAccessibleName('Previous: Ref Sheet');
		await expect(nextLink(page)).toHaveAccessibleName('Next: Caption Piece SFW');

		await page.keyboard.press('ArrowRight');
		await expect(h1(page)).toHaveText('Caption Piece SFW');
		await expect(page).toHaveURL(/\/gallery\/caption-piece-sfw\?rating=sfw$/);
		await expect(prevLink(page)).toHaveAccessibleName('Previous: Parent Piece SFW');
		await expect(nextLink(page)).toHaveCount(0);
	});

	// Under NSFW only, parent-piece's card is its NSFW variant, in the
	// parent's place: after Mature Ref Sheet and before Caption Piece NSFW,
	// newest first.
	test('pages through the NSFW-only grid onto a variant card, which has no strip of one', async ({ page }) => {
		await open(page, '/gallery?rating=nsfw');
		// A blurred card's first click reveals it, so follow its link directly.
		const card = page.locator('.grid a.card[href^="/gallery/variant-piece"]');
		await expect(card).toHaveAttribute('href', '/gallery/variant-piece?rating=nsfw');
		await open(page, '/gallery/variant-piece?rating=nsfw');
		await expect(h1(page)).toHaveText('Variant Piece NSFW');
		await expect(prevLink(page)).toHaveAccessibleName('Previous: Mature Ref Sheet');
		await expect(nextLink(page)).toHaveAccessibleName('Next: Caption Piece NSFW');
		// Its SFW parent is out of the NSFW-only strip, which leaves one version.
		await expect(page.locator('a.variant-tile')).toHaveCount(0);

		await page.keyboard.press('ArrowLeft');
		await expect(page).toHaveURL(/\/gallery\/mature-ref-sheet\?rating=nsfw$/);
		await expect(nextLink(page)).toHaveAccessibleName('Next: Variant Piece NSFW');
		await expect(nextLink(page)).toHaveAttribute('href', '/gallery/variant-piece?rating=nsfw');
	});

	test("hides an SFW piece's NSFW variant from the strip under SFW only", async ({ page }) => {
		await open(page, '/gallery/parent-piece?rating=sfw');
		await expect(h1(page)).toHaveText('Parent Piece SFW');
		await expect(page.locator('a.variant-tile')).toHaveCount(0);
		await page.screenshot({ path: test.info().outputPath('detail-sfw-only-no-strip.png') });
		// With no filter, the strip shows both versions.
		await open(page, '/gallery/parent-piece');
		await expect(page.locator('a.variant-tile')).toHaveCount(2);
	});

	test('a link whose piece is out of its Content filter shows it, and drops the filter from its links', async ({
		page
	}) => {
		await open(page, '/gallery/mature-ref-sheet?rating=sfw');
		await expect(h1(page)).toHaveText('Mature Ref Sheet');
		// The unfiltered gallery, newest first: Mature Ref Sheet leads.
		await expect(prevLink(page)).toHaveCount(0);
		await expect(nextLink(page)).toHaveAccessibleName('Next: Ref Sheet');
		await expect(nextLink(page)).toHaveAttribute('href', '/gallery/ref-sheet');
		const hrefs = await page.locator('main a[href^="/gallery/"]').evaluateAll((as) =>
			as.map((a) => a.getAttribute('href'))
		);
		for (const href of hrefs) expect(href).not.toMatch(/[?&]rating=/);
	});

	test('a filtered grid of one piece has nothing to page to', async ({ page }) => {
		await open(page, '/gallery?tag=reference');
		await page.getByRole('link', { name: /Ref Sheet/ }).first().click();
		await expect(page).toHaveURL(/\/gallery\/ref-sheet\?tag=reference$/);
		await expect(h1(page)).toHaveText('Ref Sheet');
		await expect(pager(page)).toHaveCount(0);
	});

	test('preloads exactly the hero the next page renders, and only that one', async ({ page }) => {
		const requested: string[] = [];
		page.on('request', (r) => requested.push(new URL(r.url()).pathname));

		await open(page, '/gallery/ref-sheet');
		const preloads = page.locator('link[rel="preload"][as="image"]');
		await expect(preloads).toHaveCount(1);
		const preload = {
			href: await preloads.getAttribute('href'),
			srcset: await preloads.getAttribute('imagesrcset'),
			sizes: await preloads.getAttribute('imagesizes')
		};
		// The browser actually fetched it, ahead of any navigation.
		await expect.poll(() => requested).toContain(new URL(preload.href!, page.url()).pathname);

		await nextLink(page).click();
		await expect(h1(page)).toHaveText('Parent Piece SFW');
		const hero = page.locator('.image-preview img');
		expect({
			href: await hero.getAttribute('src'),
			srcset: await hero.getAttribute('srcset'),
			sizes: await hero.getAttribute('sizes')
		}).toEqual(preload);

		// The last piece has nothing ahead, so nothing is preloaded.
		await nextLink(page).click();
		await expect(h1(page)).toHaveText('Caption Piece NSFW');
		await nextLink(page).click();
		await expect(h1(page)).toHaveText('Caption Piece SFW');
		await expect(nextLink(page)).toHaveCount(0);
		await expect(preloads).toHaveCount(0);
	});
});

test.describe('VR looks paging', () => {
	// VR pages stay serial and small like the other VR specs: SwiftShader
	// starves parallel workers.
	test.describe.configure({ mode: 'serial' });
	test.use({ viewport: { width: 900, height: 800 } });

	const looksPager = (page: Page) => page.getByRole('group', { name: 'Avatar media' });
	const prevBtn = (page: Page) => looksPager(page).getByRole('button', { name: 'Previous media' });
	const nextBtn = (page: Page) => looksPager(page).getByRole('button', { name: 'Next media' });
	const position = (page: Page) => looksPager(page).getByRole('status');
	const currentThumb = (page: Page) => page.locator('.media-strip .media-thumb[aria-current="true"]');

	test('arrow keys step through the looks in strip order, both ways', async ({ page }) => {
		// e2e-avatar: poster, then a shot, then a clip.
		await open(page, '/vr/e2e-avatar');
		await expect(position(page)).toHaveText('1 of 3');
		await expect(currentThumb(page)).toHaveAccessibleName('Poster');

		await page.keyboard.press('ArrowRight');
		await expect(position(page)).toHaveText('2 of 3');
		await expect(currentThumb(page)).toHaveAccessibleName('E2E VR Avatar — media 1');
		await expect(page.locator('.media-frame img')).toHaveAttribute('src', /vr-media-shot/);

		await page.keyboard.press('ArrowRight');
		await expect(position(page)).toHaveText('3 of 3');
		await expect(page.locator('.media-frame video')).toHaveAttribute('src', /vr-media-clip/);
		// Past the end: stays put.
		await page.keyboard.press('ArrowRight');
		await expect(position(page)).toHaveText('3 of 3');

		await page.keyboard.press('ArrowLeft');
		await expect(position(page)).toHaveText('2 of 3');
		await page.keyboard.press('ArrowLeft');
		await expect(position(page)).toHaveText('1 of 3');
		await expect(currentThumb(page)).toHaveAccessibleName('Poster');
	});

	test('the buttons step too, and are disabled at the ends', async ({ page }, testInfo) => {
		await open(page, '/vr/e2e-avatar');
		await expect(prevBtn(page)).toBeDisabled();
		await expect(nextBtn(page)).toBeEnabled();

		await nextBtn(page).click();
		await expect(position(page)).toHaveText('2 of 3');
		await expect(prevBtn(page)).toBeEnabled();
		await settledShot(page, testInfo.outputPath('vr-looks-pager-middle.png'));

		await nextBtn(page).click();
		await expect(position(page)).toHaveText('3 of 3');
		await expect(nextBtn(page)).toBeDisabled();
		// A disabled end doesn't drop focus to the page.
		await expect(nextBtn(page)).toBeFocused();
		// Activating it there (Playwright won't click a disabled control, a
		// keyboard user still can) does nothing.
		await page.keyboard.press('Enter');
		await expect(position(page)).toHaveText('3 of 3');

		await prevBtn(page).click();
		await expect(position(page)).toHaveText('2 of 3');
	});

	test('arrows do nothing while a text input has focus', async ({ page }) => {
		await open(page, '/vr/e2e-avatar');
		expect(await pressInTextInput(page, 'ArrowRight')).toBe(false);
		await expect(position(page)).toHaveText('1 of 3');

		await blurFocus(page);
		await page.keyboard.press('ArrowRight');
		await expect(position(page)).toHaveText('2 of 3');
	});

	test('a posterless avatar pages from the look it opens on', async ({ page }) => {
		// e2e-posterless: a clip, then a shot; it opens on the shot (the first image).
		await open(page, '/vr/e2e-posterless');
		await expect(position(page)).toHaveText('2 of 2');
		await expect(nextBtn(page)).toBeDisabled();

		await page.keyboard.press('ArrowLeft');
		await expect(position(page)).toHaveText('1 of 2');
		await expect(page.locator('.media-frame video')).toHaveAttribute('src', /vr-media-posterless-clip/);
		await expect(prevBtn(page)).toBeDisabled();
	});

	test('arrows stand down while the 3D stage is up, and page again after it closes', async ({ page }) => {
		// e2e-avatar's model is a stub that fails to parse, which would drop the
		// stage straight back to the poster. Holding the model download open
		// keeps the viewer active (loading) for as long as the test needs.
		await page.route('**/vr/e2e-avatar/model', () => new Promise<void>(() => {}));
		await open(page, '/vr/e2e-avatar');
		await expect(position(page)).toHaveText('1 of 3');

		await page.getByRole('button', { name: 'View in 3D' }).click();
		await expect(page.locator('.loading-panel')).toBeVisible();
		// The arrow goes first, before any assertion on the buttons, so this
		// check alone fails if the guard is gone. Focus sits on Exit 3D, a plain
		// button, so only the page's own guard can keep the arrow from paging.
		await page.keyboard.press('ArrowRight');
		await expect(position(page)).toHaveText('1 of 3');
		await expect(prevBtn(page)).toHaveAttribute('aria-disabled', 'true');
		await expect(nextBtn(page)).toHaveAttribute('aria-disabled', 'true');
		// Playwright won't click an aria-disabled control; a pointer user still can.
		await nextBtn(page).click({ force: true });
		await expect(position(page)).toHaveText('1 of 3');

		await page.getByRole('button', { name: 'Exit 3D' }).click();
		await expect(page.locator('.loading-panel')).toHaveCount(0);
		await expect(nextBtn(page)).toHaveAttribute('aria-disabled', 'false');
		await blurFocus(page);
		await page.keyboard.press('ArrowRight');
		await expect(position(page)).toHaveText('2 of 3');
		await page.unrouteAll({ behavior: 'ignoreErrors' });
	});

	for (const locale of ['en', 'ja'] as const) {
		test(`each pager button's accessible name contains its visible label (${locale})`, async ({ page }, testInfo) => {
			// WCAG 2.5.3: a voice user says what they see.
			await page.context().addCookies([{ name: 'PARAGLIDE_LOCALE', value: locale, url: testInfo.project.use.baseURL! }]);
			await open(page, '/vr/e2e-avatar');
			await expect(page.locator('html')).toHaveAttribute('lang', locale);
			const buttons = page.locator('.look-pager').getByRole('button');
			await expect(buttons).toHaveCount(2);
			for (const button of await buttons.all()) {
				const visible = (await button.innerText()).trim();
				expect(visible).not.toBe('');
				await expect(button).toHaveAccessibleName(new RegExp(visible.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
			}
		});
	}
});
