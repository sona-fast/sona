import {
	test,
	expect,
	type Browser,
	type Page,
	type Request,
	type Route,
	type TestInfo
} from '@playwright/test';
import { adminLogin, openConnectionsTab } from './admin-login';
import { waitForNavHeight } from './site-chrome-helpers';

// Artist lookup key settings (SONA-156), driven in a real browser: the four
// states of the section on the Connections tab, and the two transitions that
// only exist client-side — the removal confirmation opening, and Keep putting
// the connected state back. Nothing renders Svelte under vitest, so the unit
// suite can only grep the source for these (page.server.test.ts does); whether
// the states actually swap is only answerable here.
//
// Mutating, and deliberately narrow about it: this spec submits exactly two
// actions, saveFuzzysearchKey and removeFuzzysearchKey, and ends with the key
// removed — which is the seeded state every other spec sees. The invalid-key
// submission below persists nothing (it fails the shape check server-side).
// Because every copy shares that one row, stress-running this file with
// --repeat-each needs --workers=1; parallel copies race each other over the
// key and fail for that reason alone. CI runs it once.

// Matches ADMIN_PASSWORD in tests/e2e/wrangler.e2e.toml (throwaway local value).
const PASSWORD = 'e2e-admin-password';

// Printable ASCII, over eight characters: passes the action's shape check. Not
// a real FuzzySearch key — nothing here calls out.
const FAKE_KEY = 'e2e-fuzzysearch-key-8901';

const section = (page: Page) => page.locator('section.lookup-section');
const keyInput = (page: Page) => page.locator('input[name="fuzzysearchApiKey"]');
const saveButton = (page: Page) =>
	page.locator('form[action="?tab=connections&/saveFuzzysearchKey"] button[type="submit"]');
const removeButton = (page: Page) =>
	section(page).getByRole('button', { name: 'Remove key for FuzzySearch' });
const confirmPanel = (page: Page) => section(page).locator('.remove-confirm');
const keyRecord = (page: Page) => section(page).locator('.key-record');
const replaceLine = (page: Page) => section(page).locator('.replace-line');

// The confirmation ignores a click for the first half second it is open, so
// every deliberate confirm in this file waits the guard out first.
const REFLEX_GUARD_MS = 550;
async function confirmRemoval(page: Page) {
	await page.waitForTimeout(REFLEX_GUARD_MS);
	await confirmPanel(page).getByRole('button', { name: 'Remove', exact: true }).click();
}

// Opening the confirmation can put the destructive button under the pointer:
// the section is the last block on the tab, so focusing Keep scrolls the page
// up under a stationary pointer, and one more wrapped line in the confirmation
// sentence is enough for confirm Remove to land on the pixel Remove key was
// just clicked. Geometry cannot be made safe for every wrap, so what is proved
// here is the guard: a second click at that same pixel, straight away, removes
// nothing.
// The click goes through page.mouse at a point measured after centring the
// button, because locator.click() scrolls the button into view itself — after
// which the point belongs to a frame nothing else was measured in, and at 390px
// the button's centre sits under the bottom tab bar, so the click that "worked"
// was a click at some other pixel entirely.
async function openConfirmAndReflexClick(page: Page) {
	await removeButton(page).evaluate((el) => el.scrollIntoView({ block: 'center' }));
	const box = await removeButton(page).boundingBox();
	if (!box) throw new Error('Remove key has no bounding box');
	const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
	// The pixel has to belong to Remove key itself, or the click below opens the
	// panel from somewhere else and the comparison proves nothing.
	const owner = await page.evaluate(
		({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.className ?? '',
		point
	);
	expect(owner, `the clicked pixel is Remove key at ${page.viewportSize()?.width}px`).toContain(
		'btn-remove'
	);
	const frame = await page.evaluate(() => window.scrollY);
	await page.mouse.click(point.x, point.y);
	await expect(confirmPanel(page)).toBeVisible();
	// The mechanism that holds the block still: the replace line stays rendered
	// while the confirmation is open, so the swap does not pull the block up.
	await expect(replaceLine(page)).toBeVisible();
	// Checked here rather than after the click below, which takes focus off Keep
	// wherever it lands: every button involved unmounts as the panel opens, so
	// without this a keyboard user is back on <body>.
	await expect(confirmPanel(page).getByRole('button', { name: 'Keep', exact: true })).toBeFocused();
	const confirm = confirmPanel(page).getByRole('button', { name: 'Remove', exact: true });
	const after = await confirm.boundingBox();
	if (!after) throw new Error('Remove (confirm) has no bounding box');
	// Both boxes are viewport-relative, which is the frame the pointer lives in:
	// focusing Keep can scroll the page, and whatever that scroll brings under
	// the pointer is exactly what a second click would hit. Reported for
	// diagnosis only — whether the confirm covers the point varies with the
	// font metrics that decide how the sentence wraps, and either way the key
	// has to survive the click below.
	const scrolled = (await page.evaluate(() => window.scrollY)) - frame;
	const covers =
		point.x >= after.x &&
		point.x <= after.x + after.width &&
		point.y >= after.y &&
		point.y <= after.y + after.height;
	const where = `at ${page.viewportSize()?.width}px (page scrolled ${scrolled}px, confirm Remove ${covers ? 'covers' : 'clears'} the clicked point)`;

	// The reflex second click: same pixel, no pause. The listener pins the guard
	// at the wire rather than through the sleep — a swallowed click never submits,
	// so no removal POST may leave the page while the window is open.
	const removePosts: string[] = [];
	const watchRemovePosts = (request: Request) => {
		if (
			request.method() === 'POST' &&
			decodeURIComponent(request.url()).includes('/removeFuzzysearchKey')
		)
			removePosts.push(request.url());
	};
	page.on('request', watchRemovePosts);
	await page.mouse.click(point.x, point.y);
	// Asserted after the guard window, not before it: an unguarded removal takes
	// a moment to come back, and checking too early passes while it is in flight.
	// The wait doubles as the one the caller needs before clicking for real.
	await page.waitForTimeout(REFLEX_GUARD_MS);
	page.off('request', watchRemovePosts);
	expect(removePosts, `the reflex click submitted nothing ${where}`).toEqual([]);
	await expect(confirmPanel(page), `the confirmation stayed open ${where}`).toBeVisible();
	await expect(keyRecord(page), `the key was not removed ${where}`).toContainText('8901');
	await expect(replaceLine(page), `the block held still ${where}`).toBeVisible();
}

// Take the key away if one is saved, leaving the section unconnected. The
// Connections tab has to be open already. Returns whether it removed anything,
// so a caller can say where the leftover came from.
async function removeSavedKey(page: Page): Promise<boolean> {
	if ((await removeButton(page).count()) === 0) return false;
	await removeButton(page).click();
	await confirmRemoval(page);
	await expect(keyInput(page)).toBeVisible({ timeout: 15_000 });
	return true;
}

// The ReFurrer key is a second row this file writes. Left behind, it would put a
// second Remove key button in the section, which artist-lookup.spec.ts reads as one.
async function removeSavedRefurrerKey(page: Page): Promise<boolean> {
	const refurrer = section(page).locator('.refurrer-key');
	const remove = refurrer.getByRole('button', { name: 'Remove key for ReFurrer' });
	if ((await remove.count()) === 0) return false;
	await remove.click();
	await page.waitForTimeout(REFLEX_GUARD_MS);
	await refurrer.getByRole('button', { name: 'Remove', exact: true }).click();
	await expect(remove).toHaveCount(0);
	await expect(refurrer.locator('.key-record')).toHaveCount(0);
	return true;
}

// Without script, login can't run, so each no-JS check reuses the signed-in
// session in a second context with script off.
async function withoutScript(
	page: Page,
	browser: Browser,
	testInfo: TestInfo,
	run: (noScript: Page) => Promise<void>
) {
	const context = await browser.newContext({
		baseURL: testInfo.project.use.baseURL,
		storageState: await page.context().storageState(),
		javaScriptEnabled: false
	});
	try {
		await run(await context.newPage());
	} finally {
		await context.close();
	}
}

// Shows the FuzzySearch key as refused without asking FuzzySearch: the page's
// own data is rewritten on the way in, for full page loads only.
async function showFuzzysearchKeyRefused(page: Page) {
	await page.route(
		(url) => url.pathname === '/admin/settings',
		async (route) => {
			if (route.request().method() !== 'GET') return route.fallback();
			const res = await route.fetch();
			const html = await res.text();
			expect(html).toContain('fuzzysearchKeyRefusedAt:null');
			const { 'content-security-policy': _, ...headers } = res.headers();
			await route.fulfill({
				status: res.status(),
				headers,
				body: html.replace('fuzzysearchKeyRefusedAt:null', 'fuzzysearchKeyRefusedAt:"1 Dec 2026"')
			});
		}
	);
}

// Serial: the tests below share one settings row, and each one's starting
// point is the state the seed leaves behind.
test.describe.configure({ mode: 'serial' });

test.describe('admin settings artist lookup key', () => {
	// Every test here starts from the unconnected state, whoever left the row
	// otherwise. The saving test writes the shared row, so a failure part way
	// through it used to hand the next run a connected section: under serial
	// retries the block restarts at the unconnected-state test, which then fails
	// for a reason that has nothing to do with it. Removing here rather than
	// only in afterAll makes each test's starting point its own (the shape
	// artist-lookup.spec.ts uses for the same row).
	test.beforeEach(async ({ page }) => {
		await adminLogin(page, PASSWORD);
		await page.goto('/admin/settings');
		await openConnectionsTab(page, section(page));
		if (await removeSavedRefurrerKey(page)) {
			console.warn('fuzzysearch-key: a ReFurrer key was saved before this test; removed it');
		}
		if (await removeSavedKey(page)) {
			console.warn('fuzzysearch-key: a key was saved before this test; removed it');
			await openConnectionsTab(page, section(page));
		}
	});

	test('the unconnected state discloses what leaves the site and takes a key', async ({
		page
	}) => {
		// The disclosure is the reason the section leads with prose: an operator
		// has to read what gets sent before pasting a key.
		await expect(section(page)).toContainText('sends that image file to FuzzySearch and Skyseek');
		// The handle lookup to Bluesky is disclosed as well (SONA-243).
		await expect(section(page)).toContainText(
			'Sona then asks Bluesky for the handles of the accounts that posted the matches.'
		);
		await expect(section(page)).toContainText('independent services, not part of Sona');
		await expect(keyInput(page)).toBeVisible();
		// Nothing saved yet: no masked record, no removal action.
		await expect(keyRecord(page)).toHaveCount(0);
		await expect(removeButton(page)).toHaveCount(0);
		// The link to a key comes before the button that wants one.
		const hint = section(page).locator('.hint');
		await expect(hint).toContainText('api.fuzzysearch.net/selfserve');
	});

	test('a malformed key is refused with the error wired to the field', async ({ page }) => {
		await keyInput(page).fill('nope');
		await saveButton(page).click();

		const error = section(page).locator('.field-error#fuzzysearch-key-error');
		await expect(error).toHaveText(/That doesn't look like a key\./);
		await expect(keyInput(page)).toHaveAttribute('aria-invalid', 'true');
		await expect(keyInput(page)).toHaveAttribute('aria-describedby', 'fuzzysearch-key-error');
		// Rejected before the write: the section is still the unconnected one.
		await expect(keyRecord(page)).toHaveCount(0);
	});

	test('saving connects, Keep backs out of removal, and Remove disconnects', async ({ page }) => {
		// Save is hydration-sensitive the same way the tab is: a click that lands
		// before use:enhance is attached posts the form natively, and the reload
		// resets the tab — the connected eyebrow is then in the DOM but hidden, so
		// every assertion below fails and the key stays saved in the shared seeded
		// DB. Retry until the save goes through the enhanced path: the marker only
		// survives if the page never reloaded.
		await expect(async () => {
			// Start every attempt from a known page: a retry that died with the
			// removal confirmation open would otherwise never see the Remove
			// button (it lives in the panel's else branch) and spin to the timeout.
			await page.goto('/admin/settings');
			await openConnectionsTab(page, section(page));
			// The aborted attempt saved the key: put the section back to
			// unconnected before trying again.
			if (await removeSavedKey(page)) await openConnectionsTab(page, section(page));
			await page.evaluate(() => {
				(window as unknown as Record<string, boolean>).__sonaSaveMarker = true;
			});
			await keyInput(page).fill(FAKE_KEY);
			await saveButton(page).click();
			// Connected: the eyebrow, and the mask — never the key itself.
			await expect(section(page).locator('.key-eyebrow.connected')).toBeVisible({
				timeout: 1500
			});
			expect(
				await page.evaluate(
					() => (window as unknown as Record<string, boolean>).__sonaSaveMarker === true
				),
				'Save posted through use:enhance rather than reloading the page'
			).toBe(true);
		}).toPass();

		await expect(keyRecord(page)).toContainText('8901');
		await expect(keyRecord(page)).not.toContainText('e2e-fuzzysearch');
		await expect(keyInput(page)).toHaveCount(0);
		// The save form unmounts and takes the focused Save button with it, so the
		// button that replaces it has to pick focus up.
		await expect(removeButton(page)).toBeFocused();

		// Removal asks first, moves focus onto the safe choice, and swallows the
		// reflex second click at the pixel Remove key was on (both checked in the
		// helper).
		await openConfirmAndReflexClick(page);

		// Keep restores the connected state and hands focus back.
		const keptAt = page.url();
		await confirmPanel(page).getByRole('button', { name: 'Keep', exact: true }).click();
		await expect(confirmPanel(page)).toHaveCount(0);
		await expect(keyRecord(page)).toContainText('8901');
		await expect(removeButton(page)).toBeFocused();

		// Again at 390, where the block is taller and the shift used to be larger.
		const desktop = page.viewportSize();
		await page.setViewportSize({ width: 390, height: 844 });
		// The page reflows after the resize, as the bottom nav publishes its
		// height; measuring before that reads a frame the click never lands in.
		await waitForNavHeight(page);
		await openConfirmAndReflexClick(page);
		await confirmPanel(page).getByRole('button', { name: 'Keep', exact: true }).click();
		await expect(confirmPanel(page)).toHaveCount(0);
		if (desktop) await page.setViewportSize(desktop);
		// Keep is a GET form; a submitted one would have moved the address by now.
		expect(page.url()).toBe(keptAt);

		// The guard is pointer-only, and the keyboard is the one modality that
		// cannot suffer the hazard: Shift+Tab from Keep onto confirm Remove and
		// press Enter with no pause at all — the key goes.
		await removeButton(page).click();
		await expect(
			confirmPanel(page).getByRole('button', { name: 'Keep', exact: true })
		).toBeFocused();
		await page.keyboard.press('Shift+Tab');
		const confirmRemove = confirmPanel(page).getByRole('button', { name: 'Remove', exact: true });
		await expect(confirmRemove).toBeFocused();
		await page.keyboard.press('Enter');
		await expect(keyRecord(page)).toHaveCount(0);
		await expect(keyInput(page)).toBeVisible();

		// Put the key back so the deliberate pointer removal below still has
		// something to remove. The page is hydrated by now (every click above went
		// through the enhanced path), so this needs no retry.
		await keyInput(page).fill(FAKE_KEY);
		await saveButton(page).click();
		await expect(keyRecord(page)).toContainText('8901');

		// Remove, confirmed, clears the key and returns the section to its
		// unconnected state — the state the seed hands every other spec.
		await removeButton(page).click();
		await confirmRemoval(page);
		await expect(keyRecord(page)).toHaveCount(0);
		await expect(keyInput(page)).toBeVisible();
		// Both confirmation buttons are gone, so focus has to land on the field
		// that replaced them rather than on <body>.
		await expect(keyInput(page)).toBeFocused();
	});

	// Without script every form posts and the page reloads. It has to come back
	// on Connections, and Remove key has to reach its question, which the server
	// renders from ?confirm= (SONA-261).
	test('without JavaScript, the FuzzySearch key saves, asks before removal, and goes', async ({
		page,
		browser
	}, testInfo) => {
		await withoutScript(page, browser, testInfo, async (noScript) => {
			// A question about a key that isn't saved is never asked.
			for (const confirm of ['fuzzysearch-remove', 'refurrer-remove']) {
				await noScript.goto(`/admin/settings?tab=connections&confirm=${confirm}`);
				await expect(keyInput(noScript)).toBeVisible();
				await expect(confirmPanel(noScript)).toHaveCount(0);
			}

			await keyInput(noScript).fill('nope');
			await saveButton(noScript).click();
			await expect(noScript).toHaveURL(/[?&]tab=connections/);
			await expect(section(noScript).locator('#fuzzysearch-key-error')).toHaveText(
				/That doesn't look like a key\./
			);

			await keyInput(noScript).fill(FAKE_KEY);
			await saveButton(noScript).click();
			await expect(noScript).toHaveURL(/[?&]tab=connections/);
			await expect(keyRecord(noScript).first()).toContainText('8901');

			await removeButton(noScript).click();
			await expect(noScript).toHaveURL(/[?&]confirm=fuzzysearch-remove/);
			// The reload lands on the question, not the top of the page.
			await expect(noScript).toHaveURL(/#fuzzysearch-remove-confirm$/);
			await expect(confirmPanel(noScript)).toBeVisible();
			await expect(confirmPanel(noScript)).toContainText('Remove the key? Look up artist disappears');
			await testInfo.attach('fuzzysearch-remove-no-js', {
				body: await section(noScript).screenshot(),
				contentType: 'image/png'
			});
			await confirmPanel(noScript).getByRole('button', { name: 'Keep', exact: true }).click();
			await expect(noScript).toHaveURL(/[?&]tab=connections/);
			await expect(noScript).not.toHaveURL(/confirm=/);
			// And Keep lands back on Remove key.
			await expect(noScript).toHaveURL(/#fuzzysearch-remove$/);
			await expect(confirmPanel(noScript)).toHaveCount(0);
			await expect(keyRecord(noScript).first()).toContainText('8901');

			await removeButton(noScript).click();
			await confirmPanel(noScript).getByRole('button', { name: 'Remove', exact: true }).click();
			await expect(noScript).toHaveURL(/[?&]tab=connections/);
			await expect(keyRecord(noScript)).toHaveCount(0);
			await expect(keyInput(noScript)).toBeVisible();
		});
	});

	test('without JavaScript, a ReFurrer key saves, asks before removal, and goes', async ({
		page,
		browser
	}, testInfo) => {
		// The ReFurrer field shows only with a FuzzySearch key saved.
		await keyInput(page).fill(FAKE_KEY);
		await saveButton(page).click();
		await expect(removeButton(page)).toBeVisible();
		await withoutScript(page, browser, testInfo, async (noScript) => {
			await noScript.goto('/admin/settings?tab=connections');
			const refurrer = section(noScript).locator('.refurrer-key');
			const field = refurrer.locator('#refurrer-key');
			const panel = refurrer.locator('.remove-confirm');
			await field.fill('nope');
			await refurrer.getByRole('button', { name: 'Save key' }).click();
			await expect(noScript).toHaveURL(/[?&]tab=connections/);
			await expect(refurrer.getByRole('alert')).toContainText('It starts with rfr_.');
			// A save posted while a question is open comes back with it closed: the
			// form's address drops ?confirm=, so the question can't outlive the page.
			await removeButton(noScript).click();
			await expect(confirmPanel(noScript)).toBeVisible();
			await field.fill('rfr_e2e0000invented7m2x');
			await refurrer.getByRole('button', { name: 'Save key' }).click();
			await expect(noScript).toHaveURL(/[?&]tab=connections/);
			await expect(noScript).not.toHaveURL(/confirm=/);
			await expect(confirmPanel(noScript)).toHaveCount(0);
			await expect(refurrer.locator('.key-record')).toContainText('rfr_••••••••7m2x');

			await refurrer.getByRole('button', { name: 'Remove key for ReFurrer' }).click();
			await expect(noScript).toHaveURL(/[?&]confirm=refurrer-remove/);
			await expect(noScript).toHaveURL(/[?&]tab=connections/);
			await expect(noScript).toHaveURL(/#refurrer-remove-confirm$/);
			await expect(panel).toContainText('Sona stops asking ReFurrer');
			// Only the ReFurrer question: the FuzzySearch key is not the one going.
			await expect(confirmPanel(noScript)).toHaveCount(1);
			await panel.getByRole('button', { name: 'Keep', exact: true }).click();
			await expect(noScript).toHaveURL(/[?&]tab=connections/);
			await expect(noScript).not.toHaveURL(/confirm=/);
			await expect(noScript).toHaveURL(/#refurrer-remove$/);
			await expect(panel).toHaveCount(0);
			await expect(refurrer.locator('.key-record')).toContainText('7m2x');

			await refurrer.getByRole('button', { name: 'Remove key for ReFurrer' }).click();
			await panel.getByRole('button', { name: 'Remove', exact: true }).click();
			await expect(noScript).toHaveURL(/[?&]tab=connections/);
			await expect(refurrer.locator('.key-record')).toHaveCount(0);
			await expect(field).toBeVisible();
			// The FuzzySearch key stays.
			await expect(keyRecord(noScript).first()).toContainText('8901');
		});
	});

	// A refused key shows the save form and Remove key together. A replacement
	// saved with the question open closes it: the question was about the old key.
	test('saving over a refused FuzzySearch key closes the removal question', async ({ page }) => {
		await keyInput(page).fill(FAKE_KEY);
		await saveButton(page).click();
		await expect(removeButton(page)).toBeVisible();

		// With script only: the refusal is faked in the page's data, which a page
		// without script never reads, and nothing else here can store one. The
		// no-script save from an open question is covered by the ReFurrer test above.
		// A ?confirm= load opens the question, and saving closes it.
		await showFuzzysearchKeyRefused(page);
		await expect(async () => {
			await page.goto('/admin/settings?tab=connections&confirm=fuzzysearch-remove');
			await expect(confirmPanel(page)).toBeVisible();
			// Hydrated: the param is dropped from the address once script runs.
			await expect(page).not.toHaveURL(/confirm=/, { timeout: 1500 });
		}).toPass();
		await keyInput(page).fill(FAKE_KEY);
		await saveButton(page).click();
		await expect(confirmPanel(page)).toHaveCount(0);
		await expect(keyRecord(page).first()).toContainText('8901');
		await expect(removeButton(page)).toBeFocused();
		await page.unrouteAll({ behavior: 'wait' });

		// And Keep closes a question opened from the address, for good.
		await page.goto('/admin/settings?tab=connections&confirm=fuzzysearch-remove');
		await expect(confirmPanel(page)).toBeVisible();
		await expect(page).not.toHaveURL(/confirm=/);
		await confirmPanel(page).getByRole('button', { name: 'Keep', exact: true }).click();
		await expect(confirmPanel(page)).toHaveCount(0);
		// A tab click rewrites the address too, and must not bring the param back.
		await page.getByRole('tab', { name: 'Site', exact: true }).click();
		await expect(page).not.toHaveURL(/confirm=/);
		await page.reload();
		await openConnectionsTab(page, section(page));
		await expect(confirmPanel(page)).toHaveCount(0);
		await expect(keyRecord(page).first()).toContainText('8901');

		// Nor does Back onto the entry the param was dropped from. The router keeps
		// its own copy of each entry's URL, so a stale one would ask again here.
		// The step away stays on this page: Back from another admin page onto
		// settings is broken for other reasons (SONA-262).
		await page.goto('/admin/settings?tab=connections&confirm=fuzzysearch-remove');
		await expect(confirmPanel(page)).toBeVisible();
		await expect(page).not.toHaveURL(/confirm=/);
		await confirmPanel(page).getByRole('button', { name: 'Keep', exact: true }).click();
		await expect(confirmPanel(page)).toHaveCount(0);
		// The URL Back will restore: the router's own copy after a shallow
		// replaceState, else the address. A stale copy reopens the question, but
		// only after Back settles, so checking the panel alone can pass too early.
		const restores = await page.evaluate(
			() => (history.state as Record<string, string> | null)?.['sveltekit:pageurl'] ?? location.href
		);
		expect(restores).not.toMatch(/confirm=/);
		await page.evaluate(() => {
			(window as unknown as { sameDocument: boolean }).sameDocument = true;
			const away = document.createElement('a');
			away.href = '/admin/settings?tab=account';
			document.body.append(away);
			away.click();
		});
		await expect(page).toHaveURL(/[?&]tab=account/);
		await page.goBack();
		await expect(page).toHaveURL(/[?&]tab=connections/);
		await expect(page).not.toHaveURL(/confirm=/);
		// Still the same document: the router handled both steps, not a reload.
		expect(await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument)).toBe(true);
		await expect(keyRecord(page).first()).toContainText('8901');
		await expect(confirmPanel(page)).toHaveCount(0);
	});

	// A ?confirm=refurrer-remove load with script opens ReFurrer's question only
	// with a ReFurrer key saved, drops the param, and focuses Keep (SONA-261).
	test('a ReFurrer question opened from the address needs a saved key', async ({ page }) => {
		const refurrer = section(page).locator('.refurrer-key');
		const field = refurrer.locator('#refurrer-key');
		const keep = refurrer.getByRole('button', { name: 'Keep', exact: true });
		// The ReFurrer field shows only with a FuzzySearch key saved.
		await keyInput(page).fill(FAKE_KEY);
		await saveButton(page).click();
		await expect(removeButton(page)).toBeVisible();

		// No ReFurrer key: nothing opens, checked after script has dropped the
		// param, so the hydrated page is the one asserted on.
		await expect(async () => {
			await page.goto('/admin/settings?tab=connections&confirm=refurrer-remove');
			await expect(page).not.toHaveURL(/confirm=/, { timeout: 1500 });
		}).toPass();
		await expect(field).toBeVisible();
		await expect(confirmPanel(page)).toHaveCount(0);

		await field.fill('rfr_e2e0000invented7m2x');
		await refurrer.getByRole('button', { name: 'Save key' }).click();
		await expect(refurrer.locator('.key-record')).toContainText('7m2x');

		// With one: the question opens, the param goes, and Keep has focus.
		await expect(async () => {
			await page.goto('/admin/settings?tab=connections&confirm=refurrer-remove');
			await expect(refurrer.locator('.remove-confirm')).toBeVisible();
			await expect(page).not.toHaveURL(/confirm=/, { timeout: 1500 });
		}).toPass();
		await expect(page).toHaveURL(/[?&]tab=connections/);
		// Only ReFurrer's: the FuzzySearch key is not the one asked about.
		await expect(confirmPanel(page)).toHaveCount(1);
		await expect(keep).toBeFocused();
		await keep.click();
		await expect(confirmPanel(page)).toHaveCount(0);
		await expect(refurrer.locator('.key-record')).toContainText('7m2x');
		await removeSavedRefurrerKey(page);
	});

	// The ReFurrer key sits in the same section and is saved, refused, and removed
	// on its own (SONA-244). Nothing here calls ReFurrer: saving a key doesn't.
	test('a ReFurrer key saves and goes without touching the FuzzySearch one', async ({ page }, testInfo) => {
		const refurrer = section(page).locator('.refurrer-key');
		const field = page.getByLabel('ReFurrer API key');
		const save = refurrer.getByRole('button', { name: 'Save key' });
		const remove = refurrer.getByRole('button', { name: 'Remove key for ReFurrer' });
		const shoot = async (name: string) =>
			testInfo.attach(name, { body: await section(page).screenshot(), contentType: 'image/png' });

		// Only the lookup uses the key, so there's no field while the lookup is off.
		await expect(refurrer).toHaveCount(0);
		await expect(async () => {
			await page.goto('/admin/settings');
			await openConnectionsTab(page, section(page));
			if ((await removeButton(page).count()) === 0) {
				await keyInput(page).fill(FAKE_KEY);
				await saveButton(page).click();
			}
			await expect(removeButton(page)).toBeVisible({ timeout: 1500 });
		}).toPass();

		await field.fill(FAKE_KEY);
		await save.click();
		await expect(refurrer.getByRole('alert')).toContainText('It starts with rfr_.');
		await expect(field).toHaveAttribute('aria-invalid', 'true');
		await expect(field).toBeFocused();
		await shoot('refurrer-key-invalid');

		// An edit on another tab that isn't saved yet outlasts saving and removing the key.
		const siteName = page.locator('input[name="siteName"]');
		await page.getByRole('tab', { name: 'Site', exact: true }).click();
		await siteName.fill('Thistle draft');
		await openConnectionsTab(page, section(page));

		await field.fill('rfr_e2e0000invented7m2x');
		await save.click();
		await expect(refurrer.locator('.key-record')).toContainText('rfr_••••••••7m2x');
		await expect(remove).toBeFocused();
		await expect(siteName).toHaveValue('Thistle draft');
		await expect(section(page)).not.toContainText('invented');
		await shoot('refurrer-key-connected');
		await page.setViewportSize({ width: 390, height: 844 });
		await waitForNavHeight(page);
		await shoot('refurrer-key-connected-390');

		await remove.click();
		await expect(refurrer.getByRole('button', { name: 'Keep', exact: true })).toBeFocused();
		await shoot('refurrer-key-remove');
		// Keep closes the question in place: its GET form must not submit.
		const keptAt = page.url();
		await refurrer.getByRole('button', { name: 'Keep', exact: true }).click();
		await expect(refurrer.locator('.remove-confirm')).toHaveCount(0);
		await expect(page).not.toHaveURL(/confirm=/);
		await expect(remove).toBeFocused();
		await expect(refurrer.locator('.key-record')).toContainText('rfr_••••••••7m2x');
		await remove.click();
		await expect(refurrer.getByRole('button', { name: 'Keep', exact: true })).toBeFocused();
		await page.waitForTimeout(REFLEX_GUARD_MS);
		// A submitted Keep would have landed on ?tab=connections by now.
		expect(page.url()).toBe(keptAt);
		await refurrer.getByRole('button', { name: 'Remove', exact: true }).click();
		await expect(field).toBeFocused();
		await expect(field).toHaveValue('');
		await expect(removeButton(page)).toBeVisible();
		await expect(siteName).toHaveValue('Thistle draft');
		// And a reload shows what was saved: no key.
		await page.reload();
		await openConnectionsTab(page, section(page));
		await expect(refurrer.locator('.key-record')).toHaveCount(0);
		await expect(field).toBeVisible();

		await removeButton(page).click();
		await confirmRemoval(page);
		await expect(refurrer).toHaveCount(0);
	});

	// A refused key shows the save form and the removal together. With one out,
	// the other waits, so the page shows what a reload shows once both settle.
	for (const first of ['save', 'removal'] as const) {
		test(`a refused ReFurrer key shows what is stored after a ${first} and then the other`, async ({ page }) => {
			const refurrer = section(page).locator('.refurrer-key');
			const field = refurrer.locator('#refurrer-key');
			const save = refurrer.getByRole('button', { name: 'Save key' });
			const record = refurrer.locator('.key-record');
			await expect(async () => {
				await page.goto('/admin/settings');
				await openConnectionsTab(page, section(page));
				if ((await removeButton(page).count()) === 0) {
					await keyInput(page).fill(FAKE_KEY);
					await saveButton(page).click();
				}
				await expect(removeButton(page)).toBeVisible({ timeout: 1500 });
			}).toPass();
			await field.fill('rfr_e2e0000invented7m2x');
			await save.click();
			await expect(record).toContainText('7m2x');

			// Refused, without asking ReFurrer: the page's own data says so.
			const refused = async (route: Route) => {
				if (route.request().method() !== 'GET') return route.fallback();
				const res = await route.fetch();
				const html = await res.text();
				expect(html).toContain('refurrerKeyRefusedAt:null');
				const { 'content-security-policy': _, ...headers } = res.headers();
				await route.fulfill({
					status: res.status(),
					headers,
					body: html.replace('refurrerKeyRefusedAt:null', 'refurrerKeyRefusedAt:"Dec 1, 2026"')
				});
			};
			await page.route('**/admin/settings', refused);
			await page.reload();
			await openConnectionsTab(page, section(page));
			await expect(refurrer.locator('.lapsed-line')).toBeVisible();

			// The first reaches the server, and its answer is held until the other is sent.
			const held = first === 'save' ? '?tab=connections&/saveRefurrerKey' : '?tab=connections&/removeRefurrerKey';
			let answer!: () => void;
			const holding = new Promise<void>((resolve) => (answer = resolve));
			let reached = false;
			await page.route(
				(url) => url.search === held,
				async (route) => {
					const res = await route.fetch();
					reached = true;
					await holding;
					await route.fulfill({ response: res });
				}
			);
			const submitSave = async () => {
				await field.fill('rfr_e2e0000invented9q4z');
				await save.click();
			};
			const submitRemoval = async () => {
				await refurrer.getByRole('button', { name: 'Remove key for ReFurrer' }).click();
				await page.waitForTimeout(REFLEX_GUARD_MS);
				await refurrer.getByRole('button', { name: 'Remove', exact: true }).click();
			};
			await (first === 'save' ? submitSave : submitRemoval)();
			await expect.poll(() => reached).toBe(true);
			// The other is refused in the page while the first is out: it sends nothing.
			const other = first === 'save' ? '?tab=connections&/removeRefurrerKey' : '?tab=connections&/saveRefurrerKey';
			const sent = page
				.waitForRequest((req) => new URL(req.url()).search === other, { timeout: 3000 })
				.then(() => true, () => false);
			await (first === 'save' ? submitRemoval : submitSave)();
			expect(await sent).toBe(false);
			answer();
			await expect(refurrer.locator('[aria-busy="true"]')).toHaveCount(0);
			// A save that lands with the removal question open closes it: the question
			// was about the key the save replaced.
			if (first === 'save') {
				await expect(refurrer.locator('.remove-confirm')).toHaveCount(0);
				await expect(refurrer.getByRole('button', { name: 'Remove key for ReFurrer' })).toBeFocused();
			}
			const shown = (await record.count()) ? await record.innerText() : null;

			await page.unroute('**/admin/settings', refused);
			await page.reload();
			await openConnectionsTab(page, section(page));
			await expect(field.or(record).first()).toBeVisible();
			expect((await record.count()) ? await record.innerText() : null).toBe(shown);
			// The first one sent is the one that stands.
			if (first === 'save') expect(shown).toContain('9q4z');
			else expect(shown).toBeNull();

			await removeSavedRefurrerKey(page);
			await removeButton(page).click();
			await confirmRemoval(page);
			await expect(refurrer).toHaveCount(0);
		});
	}
});

// The save above writes to the SHARED seeded DB. If anything between it and the
// final Remove fails, the key stays saved and every later spec sees a connected
// section — the beforeEach only covers the tests in this file. Put the row back
// the way this file found it (legal.spec.ts carries the same guard for
// privacyPolicy).
test.afterAll(async ({ browser }) => {
	const page = await browser.newPage();
	try {
		await adminLogin(page, PASSWORD);
		await page.goto('/admin/settings');
		await openConnectionsTab(page, section(page));
		await removeSavedRefurrerKey(page);
		if (await removeSavedKey(page)) {
			console.warn('fuzzysearch-key: the serial chain left the key behind; removed it here');
		}
	} finally {
		await page.close();
	}
});
