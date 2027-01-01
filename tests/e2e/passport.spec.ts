import { test, expect, type Page } from '@playwright/test';
import { gotoRetrying, waitForHydration } from './admin-login';
import { expectHeaderTogglesWork, expectSkipLinkReachesMain, waitForNavHeight } from './site-chrome-helpers';
import { countViewTransitions, inPlaceState, markWindow } from './in-place';

// The passport homepage (landingLayout = 'passport'), end to end. This file runs
// under two projects, each on its own seeded server (see playwright.config.ts):
//
//   passport        the shared fixture plus fixtures/passport.sql: six
//                   published pieces by one artist, only one of them in the
//                   picture pool (two NSFW, three tagged with a character who
//                   is not the owner), six published VR avatars, two
//                   socials, a confirmed convention running today and one
//                   upcoming, one fursuit photo from a past event, and one
//                   from a past convention linked to its event tag (FurTrack
//                   in mock mode).
//   passport-empty  the same fixture with every piece, avatar, convention,
//                   social and the pronouns taken away (fixtures/
//                   passport-empty.sql): a fresh fork.
//
// Read-only throughout: no login and no writes. This asserts markup, not
// pixels, apart from the card's offset below the header, which the mock fixes.

// The artist list opens on client input, so retry until hydration has wired it.
// The listbox shares the combobox's label, so the lookup fails if it loses its name.
async function expectArtistEmptyState(page: Page, label: string, expectedText: string) {
	const artist = page.getByRole('combobox', { name: label, exact: true });
	await expect(async () => {
		await artist.fill('zzqx no such artist');
		await expect(page.getByRole('listbox', { name: label, exact: true })).toContainText(expectedText, { timeout: 1000 });
	}).toPass();
	return artist;
}

test.describe('populated passport', () => {
	test.beforeEach(({}, info) => {
		test.skip(info.project.name !== 'passport', 'runs on the populated passport server');
	});

	// The passport homepage escapes the (public) layout, so it carries its own
	// main landmark, which the skip link has to reach.
	test('starts with a skip link that moves focus into the main content', async ({ page }) => {
		await page.goto('/');
		await expectSkipLinkReachesMain(page, { main: 'main.passport#main-content' });
	});

	test('renders the data page: one h1, the details, and the piece of the day', async ({ page }) => {
		await page.goto('/');

		await expect(page.locator('h1')).toHaveCount(1);
		const data = page.getByRole('region', { name: 'E2E', exact: true });
		await expect(data.getByRole('heading', { level: 1, name: 'E2E' })).toBeVisible();

		// Pronouns speak once, with the hidden prefix.
		await expect(data.locator('.f-value', { hasText: 'they/them' })).toHaveText('Pronouns: they/them');
		const details = data.locator('dl');
		await expect(details).toContainText('Species');
		await expect(details).toContainText('Red fox');
		await expect(details).toContainText(new URL(page.url()).host);
		await expect(details).toContainText('Commissioning since');
		await expect(details).toContainText('2019');
		await expect(data.getByText('A red fox in a blue jacket, seeded for the browser tests.')).toBeVisible();

		// The one piece in the pool (the loader unit tests own which pieces the
		// pool leaves out). Linked to its piece page, named by its title, eager,
		// and with no NSFW gate.
		const picture = data.locator('a.photo-frame');
		await expect(picture).toHaveAttribute('href', '/gallery/e2e-daily-piece');
		await expect(picture).toHaveAccessibleName('E2E Daily Piece');
		await expect(data.getByRole('link', { name: 'E2E Daily Piece', exact: true })).toHaveCount(1);
		const img = picture.locator('img');
		await expect(img).toHaveAttribute('alt', 'E2E Daily Piece');
		await expect(img).toHaveAttribute('loading', 'eager');
		await expect(img).toHaveAttribute('fetchpriority', 'high');
		await expect(picture.locator('.gate, button')).toHaveCount(0);
		await expect(img).toHaveCSS('filter', 'none');
		// The caption is the credit alone: no title and no "Ref sheet".
		const caption = data.locator('figcaption');
		await expect(caption).toHaveText('Art by Test Artist');
		await expect(caption.getByRole('link', { name: 'Test Artist' })).toHaveAttribute(
			'href',
			'/gallery?artist=Test%20Artist'
		);
		await expect(data).not.toContainText('Ref sheet');

		// Socials open in a new tab and say so.
		const instagram = data.getByRole('link', { name: 'Instagram (opens in a new tab)' });
		await expect(instagram).toHaveAttribute('target', '_blank');
		await expect(instagram).toHaveAttribute('rel', 'noopener noreferrer');
	});

	// The pool is SFW only, so the piece of the day is always the link preview.
	test('advertises the piece of the day as the link preview', async ({ page }) => {
		await page.goto('/');

		const ogImage = await page.locator('meta[property="og:image"]').getAttribute('content');
		expect(ogImage).toMatch(/\/e2e-avatar\.svg$/);
	});

	// The mock puts the card 28px below the header on desktop and 16px below
	// it on mobile, where the header keeps only the name and the toggles.
	test('places the card where the mock does', async ({ page }) => {
		const gap = () =>
			page.evaluate(
				() =>
					document.querySelector('.book')!.getBoundingClientRect().top -
					document.querySelector('header')!.getBoundingClientRect().bottom
			);
		await page.setViewportSize({ width: 1280, height: 900 });
		await page.goto('/');
		expect(await gap()).toBe(28);

		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto('/');
		expect(await gap()).toBe(16);

		await waitForNavHeight(page);
		// The gap is measured from a header that is really there on a phone, with
		// both toggles in it and working.
		await expect(page.getByRole('banner')).toBeVisible();
		await expectHeaderTogglesWork(page);
	});

	// With the Stamps heading hidden and no note under it, the stamps page's
	// first visible item sits level with the data page's "Passport" label: the
	// Here now stamp when a convention is live, otherwise the "On this site"
	// label. The fixture has a live convention, so the second half takes the
	// Here now stamp out of the page to reach the other state.
	test('starts the stamps page level with the Passport label', async ({ page }) => {
		await page.setViewportSize({ width: 1280, height: 900 });
		await page.goto('/');
		const tops = () =>
			page.evaluate(() => ({
				passport: document.querySelector('.page--data .page-label')!.getBoundingClientRect().top,
				stamps: document.querySelector('.page--stamps')!.getBoundingClientRect().top,
				live: document.querySelector('.page--stamps .live')?.getBoundingClientRect().top ?? null,
				site: document.querySelector('#pp-site')!.getBoundingClientRect().top
			}));
		let t = await tops();
		expect(t.live).toBe(t.passport);
		// 28px of page padding, as in the mock.
		expect(t.passport - t.stamps).toBe(28);

		await page.evaluate(() => document.querySelector('.page--stamps .live')!.remove());
		t = await tops();
		expect(t.site).toBe(t.passport);

		// On a phone the stamps page sits under the data page, and its first
		// item starts at the mock's 20px page padding plus the 1px divider above it.
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto('/');
		t = await tops();
		expect(t.live! - t.stamps).toBe(21);
		await page.evaluate(() => document.querySelector('.page--stamps .live')!.remove());
		t = await tops();
		expect(t.site - t.stamps).toBe(21);
	});

	// The name steps down from 36px to the mock's 28px on a phone-width page,
	// and a stamp's kicker and its date keep the mock's 1.5 line height (12px
	// on 18px, 14px on 21px).
	test('sizes the name and the stamp lines as the mock does', async ({ page }) => {
		const measure = () =>
			page.evaluate(() => ({
				name: getComputedStyle(document.querySelector('h1.name')!).fontSize,
				kicker: getComputedStyle(document.querySelector('.stamp .kicker')!).lineHeight,
				date: getComputedStyle(document.querySelector('.stamp .date')!).lineHeight,
				// The mock's font shorthand resets the Elsewhere rows to normal.
				socials: getComputedStyle(document.querySelector('.socials')!).lineHeight
			}));
		const lines = { kicker: '18px', date: '21px', socials: 'normal' };

		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto('/');
		expect(await measure()).toEqual({ name: '28px', ...lines });

		await page.setViewportSize({ width: 1280, height: 900 });
		await page.goto('/');
		expect(await measure()).toEqual({ name: '36px', ...lines });
	});

	test('renders every stamp as a link named for its feature and count', async ({ page }) => {
		await page.goto('/');

		// The heading names the region for screen readers and shows nothing, and
		// no note sits under it.
		const stamps = page.getByRole('region', { name: 'Stamps', exact: true });
		const heading = stamps.getByRole('heading', { level: 2, name: 'Stamps', exact: true });
		await expect(heading).toHaveCount(1);
		await expect(heading).toHaveClass(/\bsr-only\b/);
		await expect(heading).toHaveCSS('clip', 'rect(0px, 0px, 0px, 0px)');
		expect(await heading.evaluate((el) => el.getBoundingClientRect().width)).toBeLessThanOrEqual(1);
		await expect(page.getByText('Each stamp opens that part of the site.')).toHaveCount(0);

		// The live convention leads the page, linked to /connect.
		const live = stamps.getByRole('link', { name: /^Here now: E2E Live Con, Denver, CO, until / });
		await expect(live).toHaveAttribute('href', '/connect');

		const site = stamps.getByRole('list', { name: 'On this site' });
		await expect(site.getByRole('link')).toHaveCount(4);
		await expect(site.getByRole('link', { name: 'Gallery, 6 pieces by 1 artist' })).toHaveAttribute('href', '/gallery');
		const fursuit = site.getByRole('link', { name: 'Fursuit photos, 2 photos by 1 photographer' });
		await expect(fursuit).toHaveAttribute('href', '/gallery?view=fursuit');
		await expect(fursuit).toHaveClass(/stamp--rect/);
		await expect(site.getByRole('link', { name: 'VR avatars, 6 avatars' })).toHaveAttribute('href', '/vr');
		await expect(site.getByRole('link', { name: 'About, Links and upcoming conventions' })).toHaveAttribute('href', '/about');

		// No sticker pack and no collection in this fixture: those stamps are
		// absent, never shown with a zero.
		await expect(stamps.getByRole('link', { name: /Stickers|Collections/ })).toHaveCount(0);
		await expect(stamps).not.toContainText(/\b0 /);

		// Next (dashed) before the past events, newest photo first; the live
		// convention is not repeated here.
		const cons = stamps.getByRole('list', { name: 'Conventions' });
		await expect(cons.getByRole('link')).toHaveCount(3);
		const next = cons.getByRole('link').nth(0);
		await expect(next).toHaveAccessibleName(/^Next: E2E Next Con, [A-Z][a-z]{2} \d{4}$/);
		await expect(next).toHaveAttribute('href', '/connect');
		await expect(next).toHaveClass(/stamp--next/);
		const past = cons.getByRole('link').nth(1);
		await expect(past).toHaveAccessibleName('E2E Past Con 2025, Jun 2025, 1 photo');
		await expect(past).toHaveAttribute('href', '/gallery?view=fursuit&event=E2E%20Past%20Con%202025');
		await expect(past).toHaveClass(/stamp--past/);
		// The linked tag reads as its convention: the convention's name, start
		// month and place, the tag's photo count, and the tag's filtered view.
		// The month keeps the date line to itself; the place takes a line of its
		// own above the count, spoken as its own phrase.
		const linked = cons.getByRole('link').nth(2);
		await expect(linked).toHaveAccessibleName('E2E Linked Con 2024, Nov 2024, Rosemont, IL, 1 photo');
		await expect(linked).toHaveAttribute('href', '/gallery?view=fursuit&event=E2E%20Linked%20Tag%202024');
		await expect(linked).toHaveClass(/stamp--past/);
		await expect(linked.locator('.date')).toHaveText('Nov 2024');
		await expect(linked.locator('.line')).toHaveText(['Rosemont, IL', '1 photo']);
		await expect(cons).not.toContainText('E2E Linked Tag 2024');
		await expect(cons).not.toContainText('E2E Live Con');
		await expect(stamps.getByText('This passport has no stamps yet.')).toHaveCount(0);
	});

	// Japanese punctuates the accessible names and the caption with its own
	// full-width forms, and runs on after 。 with no space. The paraglide locale
	// cookie switches the SSR locale, as in vr-guide.spec.ts.
	test('punctuates the stamps and the caption for Japanese', async ({ page }) => {
		await page.context().addCookies([{ name: 'PARAGLIDE_LOCALE', value: 'ja', domain: 'localhost', path: '/' }]);
		await page.goto('/');
		await expect(page.locator('html')).toHaveAttribute('lang', 'ja');

		const stamps = page.getByRole('region', { name: '査証', exact: true });
		await expect(
			stamps.getByRole('link', { name: 'ギャラリー、作品 6点、アーティスト 1人', exact: true })
		).toHaveAttribute('href', '/gallery');
		const next = stamps.locator('a.stamp--next');
		await expect(next).toHaveAccessibleName(/^次回：E2E Next Con、\d{4}年\d{1,2}月$/);
		// The place is its own phrase after the month, so a 読点 joins it on both
		// sides; it keeps its own ASCII comma inside.
		await expect(stamps.locator('a[href$="E2E%20Linked%20Tag%202024"]')).toHaveAccessibleName(
			'E2E Linked Con 2024、2024年11月、Rosemont, IL、写真 1枚'
		);
		// The place keeps its own ASCII comma, so a space, not a 読点, joins it to
		// the date.
		await expect(stamps.locator('a.stamp--live')).toHaveAccessibleName(
			/^参加中：E2E Live Con、Denver, CO \d{1,2}月\d{1,2}日\(.\)まで$/
		);
		// The About line's zero-width space is a visual break point only: the
		// visible text keeps it, the spoken name drops it. toHaveAccessibleName
		// and toHaveText strip U+200B before comparing, so the raw attribute and
		// textContent are what show the strip happened.
		const about = stamps.locator('a[href="/about"]');
		await expect(about).toHaveAttribute('aria-label', 'サイトについて、リンクと参加予定のコン');
		const raw = await about.evaluate((el) => ({
			label: el.getAttribute('aria-label') ?? '',
			line: el.querySelector('.line')?.textContent ?? ''
		}));
		expect(raw.label).not.toContain('\u200b');
		expect(raw.line).toBe('リンクと\u200b参加予定のコン');

		// The full-width colon runs straight on into the artist's name.
		const data = page.getByRole('region', { name: 'E2E', exact: true });
		await expect(data.locator('a.photo-frame')).toHaveAccessibleName('E2E Daily Piece');
		await expect(data.locator('figcaption')).toHaveText('作者：Test Artist');
		await expect(data).not.toContainText('設定画');

		// At 1440 the linked stamp's month, 2024年11月, fills the past stamp's
		// width: it keeps to one line instead of breaking before 月.
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto('/');
		const date = stamps.locator('a[href$="E2E%20Linked%20Tag%202024"] .date');
		await expect(date).toHaveText('2024年11月');
		const box = await date.evaluate((el) => ({
			height: el.getBoundingClientRect().height,
			line: parseFloat(getComputedStyle(el).lineHeight)
		}));
		expect(box.height).toBeLessThan(box.line * 1.5);
	});

	// The header and the phone tab bar say which page this is ("page") on the
	// Gallery itself, and only which section ("true") on a piece inside it. The
	// root and an unrelated page (About) mark only their own links. navCurrent
	// itself is unit-tested in src/lib/nav.test.ts.
	test('marks the Gallery nav links as the current page or the current section', async ({ page }) => {
		const links = () => [page.locator('header a.nav-link[href="/gallery"]'), page.locator('nav.mobile-nav a[href="/gallery"]')];
		const aboutLinks = () => [page.locator('header a.nav-link[href="/about"]'), page.locator('nav.mobile-nav a[href="/about"]')];

		await page.goto('/');
		await expect(page.locator('header a.logo')).toHaveAttribute('aria-current', 'page');
		await expect(page.locator('nav.mobile-nav a[href="/"]')).toHaveAttribute('aria-current', 'page');
		for (const link of links()) await expect(link).not.toHaveAttribute('aria-current');

		await gotoRetrying(page, '/gallery');
		for (const link of links()) await expect(link).toHaveAttribute('aria-current', 'page');
		for (const link of aboutLinks()) await expect(link).not.toHaveAttribute('aria-current');
		// The card titles sit straight under the page h1, so they are h2s.
		await expect(page.locator('a.card h2.card-title').first()).toBeVisible();
		await expect(page.locator('a.card h3')).toHaveCount(0);

		await page.goto('/gallery/mature-ref-sheet');
		for (const link of links()) await expect(link).toHaveAttribute('aria-current', 'true');

		// Stickers and VR avatars are tabs of the gallery, so their pages sit in
		// the Gallery section too. This server has fursuit photos, so their tab
		// bars carry the Fursuit Photos tab as well.
		for (const path of ['/stickers', '/vr']) {
			await page.goto(path);
			for (const link of links()) await expect(link, path).toHaveAttribute('aria-current', 'true');
			const fursuitTab = page
				.getByRole('navigation', { name: 'Gallery', exact: true })
				.getByRole('link', { name: 'Fursuit Photos' });
			await expect(fursuitTab, path).toHaveAttribute('href', '/gallery?view=fursuit');
		}

		await page.goto('/about');
		for (const link of aboutLinks()) await expect(link).toHaveAttribute('aria-current', 'page');
		for (const link of links()) await expect(link).not.toHaveAttribute('aria-current');
	});

	// A public page shows the same fixed bottom nav on a phone as admin does,
	// so a fresh load keeps room clear above it for a focused control or a
	// scrolled-to element, as tall as the bar itself plus 6px for a focus ring;
	// a wide screen has no nav and keeps none.
	test('keeps room clear above the phone nav on a fresh public load', async ({ page }) => {
		const kept = () => page.evaluate(() => getComputedStyle(document.documentElement).scrollPaddingBottom);
		const navHeight = () =>
			page.locator('nav.mobile-nav').evaluate((nav) => (nav as HTMLElement).offsetHeight);
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto('/gallery');
		await expect(page.locator('nav.mobile-nav')).toBeVisible();
		await waitForNavHeight(page);
		expect(await kept()).toBe(`${(await navHeight()) + 6}px`);
		// A phone with a home indicator adds its inset to the nav's bottom
		// padding, so the room kept grows by the same amount and still clears
		// the whole bar. Chromium fakes the inset through the DevTools protocol.
		const before = await navHeight();
		const cdp = await page.context().newCDPSession(page);
		await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34 } });
		await expect.poll(navHeight).toBeGreaterThan(before);
		await waitForNavHeight(page);
		expect(await kept()).toBe(`${(await navHeight()) + 6}px`);
		await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: {} });
		await page.setViewportSize({ width: 1280, height: 900 });
		await expect(page.locator('nav.mobile-nav')).toBeHidden();
		expect(await kept()).toBe('auto');
	});

	// The gallery's filter row: every input and select has a name, the view toggle says
	// which view is on without colour, and the view switch is plain links marked
	// like the nav, not a tablist with no tabpanels.
	test('names the gallery filters and marks the current view and layout', async ({ page }) => {
		await page.goto('/gallery');
		for (const name of ['Tag', 'Artist', 'Character', 'Sort by']) {
			await expect(page.getByRole('combobox', { name, exact: true })).toBeVisible();
		}
		// The artist list's empty state is a translated message.
		const artist = await expectArtistEmptyState(page, 'Artist', 'No matching artists');
		// The listbox's children are options: the empty state is one that can't be
		// picked, and no bare list item sits between the listbox and its options.
		const empty = page.getByRole('option', { name: 'No matching artists' });
		await expect(empty).toBeVisible();
		await expect(empty).toHaveAttribute('aria-disabled', 'true');
		await artist.fill('');
		await expect(page.getByRole('listbox').getByRole('option').first()).toBeVisible();
		await expect(page.getByRole('listbox').getByRole('listitem')).toHaveCount(0);
		await artist.press('Escape');
		await expect(page.getByRole('searchbox', { name: 'Search artworks', exact: true })).toBeVisible();
		await expect(page.locator('.filters :is(input, select):not([aria-label])')).toHaveCount(0);
		// The search and artist-chevron icons are decorative, so they stay out of
		// the accessibility tree instead of reading as unnamed images.
		await expect(page.locator('.filters :is(.search-wrapper, .combobox)').getByRole('img')).toHaveCount(0);
		await expect(page.getByRole('button', { name: 'Grid view' })).toHaveAttribute('aria-pressed', 'true');
		await expect(page.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'false');
		// The toggle is a client action: retry until the click lands after
		// hydration. A second click on List view is harmless.
		await expect(async () => {
			await page.getByRole('button', { name: 'List view' }).click();
			await expect(page.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true', { timeout: 1000 });
		}).toPass();
		await expect(page.getByRole('button', { name: 'Grid view' })).toHaveAttribute('aria-pressed', 'false');

		const tabs = page.getByRole('navigation', { name: 'Gallery', exact: true });
		await expect(page.getByRole('tablist')).toHaveCount(0);
		await expect(tabs.getByRole('link', { name: 'Artwork' })).toHaveAttribute('aria-current', 'page');
		await expect(tabs.locator('[aria-current]')).toHaveCount(1);

		// Fursuit Photos is a link like the rest. The artwork search does nothing
		// there, so the link drops it.
		await page.goto('/gallery?q=zzz');
		await expect(tabs.getByRole('link', { name: 'Fursuit Photos' })).toHaveAttribute('href', '/gallery?view=fursuit');
		await page.goto('/gallery?view=fursuit');
		await expect(tabs.getByRole('link', { name: 'Fursuit Photos' })).toHaveAttribute('aria-current', 'page');
		await expect(tabs.locator('[aria-current]')).toHaveCount(1);
		for (const name of ['Photographer', 'Event']) {
			await expect(page.getByRole('combobox', { name, exact: true })).toBeVisible();
		}

		// Japanese gets its own empty-state message, not the English one.
		await page.context().addCookies([{ name: 'PARAGLIDE_LOCALE', value: 'ja', domain: 'localhost', path: '/' }]);
		await page.goto('/gallery');
		await expectArtistEmptyState(page, 'アーティスト', '一致するアーティストはいません');
	});

	// The Artwork and Fursuit Photos tabs are links built from the current URL,
	// so a filter changed in place (no new page load) has to reach their hrefs
	// too. Each tab keeps only its own view's filters: the views share none, so
	// an artwork search stays off the Fursuit link and a photographer stays off
	// the Artwork link. The switch happens in place and replaces the history
	// entry.
	test("keeps each view's own filters, changed in place, off the other view's tab", async ({ page }, testInfo) => {
		await page.goto('/gallery');
		await waitForHydration(page);
		const tabs = page.getByRole('navigation', { name: 'Gallery', exact: true });
		const fursuit = tabs.getByRole('link', { name: 'Fursuit Photos' });
		const artwork = tabs.getByRole('link', { name: 'Artwork' });
		await expect(fursuit).toHaveAttribute('href', '/gallery?view=fursuit');
		const historyBefore = await page.evaluate(() => history.length);

		const search = page.getByRole('searchbox', { name: 'Search artworks', exact: true });
		await search.fill('sheet');
		await search.press('Enter');
		await expect(page).toHaveURL(/\/gallery\?q=sheet$/);
		// The current tab keeps the search; the Fursuit link leaves it behind.
		await expect(artwork).toHaveAttribute('href', '/gallery?q=sheet');
		await expect(fursuit).toHaveAttribute('href', '/gallery?view=fursuit');

		await fursuit.click();
		await expect(page).toHaveURL(/\/gallery\?view=fursuit$/);
		await expect(fursuit).toHaveAttribute('aria-current', 'page');
		const photographer = page.getByRole('combobox', { name: 'Photographer', exact: true });
		await expect(photographer).toBeVisible();

		await photographer.selectOption('E2E Lens');
		await expect(page).toHaveURL(/\/gallery\?view=fursuit&photographer=E2E\+Lens$/);
		await expect(fursuit).toHaveAttribute('href', '/gallery?view=fursuit&photographer=E2E+Lens');
		await expect(artwork).toHaveAttribute('href', '/gallery');
		await page.screenshot({ path: testInfo.outputPath('fursuit-filter-off-artwork-tab.png') });

		await artwork.click();
		await expect(page).toHaveURL(/\/gallery$/);
		await expect(artwork).toHaveAttribute('aria-current', 'page');
		await expect(page.getByRole('searchbox', { name: 'Search artworks', exact: true })).toHaveValue('');

		// Every step replaced the history entry rather than pushing one, as the
		// filters do: Back leaves the views and the filters behind together.
		expect(await page.evaluate(() => history.length)).toBe(historyBefore);
		await page.goBack();
		await expect(page).not.toHaveURL(/\/gallery/);
	});

	// The Fursuit view marks a set filter like the Artwork view (SONA-257): a
	// semibold value with the accent caret, and Clear filters on the count line,
	// which drops the filter, keeps the view, and moves focus to the first
	// select, since the link itself unmounts.
	test('marks a set fursuit filter and clears it, keeping the view', async ({ page }, testInfo) => {
		const weight = (el: ReturnType<Page['locator']>) => el.evaluate((e) => getComputedStyle(e).fontWeight);
		const caret = (el: ReturnType<Page['locator']>) => el.evaluate((e) => getComputedStyle(e).backgroundImage);
		const clear = page.getByRole('link', { name: 'Clear filters' });
		const photographer = page.getByRole('combobox', { name: 'Photographer', exact: true });
		const event = page.getByRole('combobox', { name: 'Event', exact: true });
		const cards = page.locator('.grid a.card');

		await page.goto('/gallery?view=fursuit');
		await expect(cards).toHaveCount(2);
		await expect(clear).toHaveCount(0);

		await page.goto('/gallery?view=fursuit&event=E2E%20Past%20Con%202025');
		await waitForHydration(page);
		await expect(cards).toHaveCount(1);
		expect(await weight(event)).toBe('600');
		expect(await weight(photographer)).not.toBe('600');
		expect(await caret(event)).not.toBe(await caret(photographer));
		await expect(clear).toBeVisible();
		await page.screenshot({ path: testInfo.outputPath('fursuit-filter-set.png') });

		await clear.click();
		await expect(page).not.toHaveURL(/[?&]event=/);
		expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({ view: 'fursuit' });
		await expect(cards).toHaveCount(2);
		await expect(event).toHaveValue('');
		await expect(clear).toHaveCount(0);
		await expect(photographer).toBeFocused();
		expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');
	});

	// A phone hides the Photographer and Event selects, so Clear filters can't
	// hand focus to one of them: it goes to the count line, which is on screen
	// and takes focus without becoming a tab stop.
	test('moves focus to a visible element when a phone clears a fursuit filter', async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 844 });
		const clear = page.getByRole('link', { name: 'Clear filters' });
		await page.goto('/gallery?view=fursuit&event=E2E%20Past%20Con%202025');
		await waitForHydration(page);
		await expect(page.getByRole('combobox', { name: 'Photographer', exact: true })).toBeHidden();
		await expect(clear).toBeVisible();

		await clear.click();
		await expect(page).not.toHaveURL(/[?&]event=/);
		await expect(clear).toHaveCount(0);
		const focused = page.locator(':focus');
		await expect(focused).toBeVisible();
		await expect(focused).toBeInViewport();
		await expect(focused).toHaveClass(/\bcount\b/);
		expect(await focused.evaluate((e) => (e as HTMLElement).tabIndex)).toBe(-1);
		expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');
	});

	// The Artwork/Fursuit switch stays on /gallery, so it updates in place like
	// a filter change (#515): no scroll to the top, focus stays on the tab, and
	// no new history entry. Leaving for /vr is a new page.
	test('switches Artwork and Fursuit Photos in place by keyboard, and leaves for VR normally', async ({
		page
	}, testInfo) => {
		await page.setViewportSize({ width: 1280, height: 420 });
		await countViewTransitions(page);
		await page.goto('/gallery');
		await waitForHydration(page);
		await markWindow(page);
		const tabs = page.getByRole('navigation', { name: 'Gallery', exact: true });
		const fursuit = tabs.getByRole('link', { name: 'Fursuit Photos' });
		const artwork = tabs.getByRole('link', { name: 'Artwork' });

		// Scrolled a little, with the tab bar still on screen.
		await page.evaluate(() => window.scrollTo(0, 40));
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(40);
		await expect(fursuit).toBeInViewport();
		const historyBefore = await page.evaluate(() => history.length);
		const activeTab = () =>
			page.evaluate(() => {
				const el = document.activeElement as HTMLAnchorElement | null;
				return { tag: el?.tagName, text: el?.textContent?.trim(), href: el?.getAttribute('href') };
			});

		await fursuit.focus();
		await page.keyboard.press('Enter');
		await expect(page).toHaveURL(/\/gallery\?view=fursuit$/);
		await expect(fursuit).toHaveAttribute('aria-current', 'page');
		await expect(artwork).not.toHaveAttribute('aria-current');
		await expect(page.getByRole('combobox', { name: 'Photographer', exact: true })).toBeVisible();
		expect(await page.evaluate(() => window.scrollY)).toBe(40);
		expect(await activeTab()).toEqual({ tag: 'A', text: 'Fursuit Photos', href: '/gallery?view=fursuit' });
		expect(await page.evaluate(() => history.length)).toBe(historyBefore);
		expect(await inPlaceState(page)).toEqual({ sameWindow: true, transitions: 0 });
		await page.screenshot({ path: testInfo.outputPath('in-place-switch-fursuit.png') });

		await artwork.focus();
		await page.keyboard.press('Enter');
		await expect(page).toHaveURL(/\/gallery$/);
		await expect(artwork).toHaveAttribute('aria-current', 'page');
		await expect(fursuit).not.toHaveAttribute('aria-current');
		expect(await page.evaluate(() => window.scrollY)).toBe(40);
		expect(await activeTab()).toEqual({ tag: 'A', text: 'Artwork', href: '/gallery' });
		expect(await page.evaluate(() => history.length)).toBe(historyBefore);
		expect(await inPlaceState(page)).toEqual({ sameWindow: true, transitions: 0 });

		// VR is another page (this server has avatars, not stickers): it pushes
		// history and starts at the top.
		await tabs.getByRole('link', { name: 'VR Avatars' }).click();
		await expect(page).toHaveURL(/\/vr$/);
		expect(await page.evaluate(() => history.length)).toBe(historyBefore + 1);
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
	});

	// Strict line-break gives way when a word cannot fit its box, so at 320px
	// with 200% text the oval must be roomy enough for "ギャラリー" on one line.
	test('never starts a line of the Japanese Gallery oval with the long-vowel mark', async ({ page }) => {
		await page.setViewportSize({ width: 320, height: 800 });
		await page.context().addCookies([{ name: 'PARAGLIDE_LOCALE', value: 'ja', domain: 'localhost', path: '/' }]);
		await page.goto('/');
		await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
		const name = page.locator('a.stamp--oval .name');
		await expect(name).toHaveText('ギャラリー');
		const lineStarts = await name.evaluate((el) => {
			const text = el.firstChild as Text;
			const starts: string[] = [];
			let top: number | null = null;
			for (let i = 0; i < text.length; i++) {
				const range = document.createRange();
				range.setStart(text, i);
				range.setEnd(text, i + 1);
				const t = range.getClientRects()[0]?.top ?? 0;
				if (top === null || t > top + 1) starts.push(text.data[i]);
				top = t;
			}
			return starts;
		});
		expect(lineStarts).not.toContain('ー');
	});

	// The language buttons' ring as rendered, not just as written in the CSS
	// source. Tab there for real: :focus-visible does not match a programmatic
	// .focus(), which would make the ring assertion vacuous.
	test('rings a keyboard-focused language button in the foreground colour', async ({ page }) => {
		await page.goto('/');
		let reached = false;
		for (let i = 0; i < 40 && !reached; i++) {
			await page.keyboard.press('Tab');
			reached = await page.evaluate(() => !!document.activeElement?.matches('.lang-toggle button'));
		}
		expect(reached).toBe(true);
		const ring = await page.evaluate(() => {
			const el = document.activeElement as HTMLElement;
			const style = getComputedStyle(el);
			// Resolve --foreground to the same rgb() form outline-color computes to.
			const probe = document.createElement('div');
			probe.style.color = 'var(--foreground)';
			document.body.append(probe);
			const foreground = getComputedStyle(probe).color;
			probe.remove();
			return { style: style.outlineStyle, width: style.outlineWidth, color: style.outlineColor, foreground };
		});
		expect(ring).toEqual({ style: 'solid', width: '2px', color: ring.foreground, foreground: ring.foreground });
		expect(ring.foreground).not.toBe('rgba(0, 0, 0, 0)');
	});
});

test.describe('fresh-site passport', () => {
	test.beforeEach(({}, info) => {
		test.skip(info.project.name !== 'passport-empty', 'runs on the fresh-site passport server');
	});

	test('shows one page: the profile picture, the name and host, and no stamps', async ({ page }) => {
		await page.goto('/');

		await expect(page.locator('h1')).toHaveCount(1);
		const data = page.getByRole('region', { name: 'E2E', exact: true });
		await expect(data.locator('.photo-frame img')).toHaveAttribute('alt', 'E2E, profile picture');
		await expect(data.locator('.photo-frame a, a.photo-frame')).toHaveCount(0);
		await expect(data.locator('figcaption')).toHaveText('Profile picture, unattributed');
		// With no piece in the pool, the admin avatar is the link preview too.
		const ogImage = await page.locator('meta[property="og:image"]').getAttribute('content');
		expect(ogImage).toMatch(/\/e2e-face\.png$/);
		await expect(data.locator('dl')).toContainText(new URL(page.url()).host);
		// Unset rows are not rendered at all.
		await expect(data).not.toContainText('Pronouns');
		await expect(data).not.toContainText('Species');
		await expect(data).not.toContainText('Elsewhere');
		await expect(data).not.toContainText('Commissioning since');
		// The shipped default about sentence stays hidden.
		await expect(data).not.toContainText('A personal gallery for collecting');

		const stamps = page.getByRole('region', { name: 'Stamps', exact: true });
		await expect(stamps.getByText('This passport has no stamps yet.')).toBeVisible();
		// The mock's body line height, 1.5 of 16px.
		await expect(stamps.locator('.stamps-empty')).toHaveCSS('font-size', '16px');
		await expect(stamps.locator('.stamps-empty')).toHaveCSS('line-height', '24px');
		await expect(stamps.getByRole('link')).toHaveCount(0);
		await expect(stamps.getByRole('heading', { level: 3 })).toHaveCount(0);
		await expect(page.locator('.book')).toHaveClass(/book--single/);
	});
});
