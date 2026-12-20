import { test, expect, type Page } from '@playwright/test';
import { gotoAfterLogin, gotoRetrying, loginRetrying, waitForHydration } from './admin-login';

// The duplicate source link check on save (SONA-245). The upload and edit
// actions answer 409 with every other piece using the link; the page shows the
// dialog, Keep editing keeps the form, Save anyway resubmits once with
// confirmSourceClash=1, and the row button moves this piece under the other
// one. The unit suite covers the actions and the matching; only a browser
// proves the enhance callbacks, the dialog, and the resubmits line up,
// including a second question (Keep private) on the same save.
//
// Runs on the registry-sync project (playwright.config.ts), beside
// unhide-private-artist: that server's specs already write pieces and artists,
// and its one worker keeps these saves from racing anything else. Every link is
// a FurAffinity one, so the save makes no Bluesky request.

// Matches ADMIN_PASSWORD in tests/e2e/wrangler.e2e-registry.toml (throwaway value).
const PASSWORD = 'e2e-admin-password';
const ONE = 'Another piece already uses this source link';
// A real picture on the dev server, so the dialog's thumbnails render.
const PICTURE = '/e2e-face.png';

/** A FurAffinity post no other run has used. */
const freshLink = () => `https://www.furaffinity.net/view/${Date.now()}${Math.floor(Math.random() * 1000)}/`;

async function artist(page: Page, label: string, ledgerPrivate = false) {
	const name = `${label} ${Date.now()}`;
	const created = await page.request.post('/api/artists', { data: { name, ledgerPrivate } });
	expect(created.ok()).toBe(true);
	const { id } = (await created.json()) as { id: number };
	return { id, name };
}

/** A piece saved through the upload action; returns its id. */
async function piece(page: Page, baseURL: string, fields: Record<string, string> & { title?: string }): Promise<number> {
	const upload = await page.request.post('/admin/upload', {
		form: { count: '1', imageUrl_0: PICTURE, width_0: '2400', height_0: '3200', confirmSourceClash: '1', ...fields },
		headers: { origin: baseURL },
		maxRedirects: 0
	});
	// Without Accept: text/html SvelteKit answers the action as JSON, a 200 whose
	// body says what the action did; with it, a plain 302. Either way it saved.
	const saved =
		upload.status() === 302 ||
		(upload.status() === 200 && ((await upload.json()) as { type?: string }).type === 'redirect');
	expect(saved, `seed upload answered ${upload.status()}: ${await upload.text()}`).toBe(true);
	// A variant has no title of its own to find it by, and no caller needs its id.
	if (fields.existingParentId) return 0;
	await gotoAfterLogin(page, '/admin/images?sort=uploaded&dir=desc');
	const href = await page
		.getByRole('table')
		.getByRole('row')
		.filter({ hasText: fields.title! })
		.first()
		.getByRole('link', { name: 'Edit image' })
		.getAttribute('href');
	return Number(/\/admin\/images\/(\d+)\/edit/.exec(href!)![1]);
}

function imageRows(page: Page, title: string) {
	return page.getByRole('table').getByRole('row').filter({ hasText: title });
}

// A 1x1 PNG, so the upload page's dimension probe decodes it.
const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
	'base64'
);

/** The upload page with one tile uploaded, the title, artist and link filled. */
async function fillUpload(page: Page, fields: { title: string; artist: string; link: string }) {
	await page.route('**/api/upload', (route) =>
		route.fulfill({ contentType: 'application/json', body: JSON.stringify({ url: PICTURE }) })
	);
	await gotoAfterLogin(page, '/admin/upload');
	await waitForHydration(page);
	// setInputFiles' own change event doesn't reach Svelte's delegated handler
	// (see upload.spec.ts), so dispatch one.
	await page.setInputFiles('input[type="file"]', { name: 'clash.png', mimeType: 'image/png', buffer: PNG });
	await page.evaluate(() =>
		document.querySelector('input[type="file"]')!.dispatchEvent(new Event('change', { bubbles: true }))
	);
	await expect(page.locator('input[name="imageUrl_0"]')).toHaveValue(PICTURE);
	await page.locator('input[name="title"]').fill(fields.title);
	await page.locator('select[name="artistId"]').selectOption({ label: fields.artist });
	await page.locator('input[name="sourcePostUrl"]').fill(fields.link);
}

test('upload: the dialog links the other piece, Keep editing keeps the form, and Add as a variant saves under it', async ({
	page,
	baseURL
}, testInfo) => {
	await loginRetrying(page, PASSWORD);
	await page.waitForLoadState('load');
	const kirin = await artist(page, 'Clash Kirin');
	const link = freshLink();
	const existingTitle = `Beach day ${Date.now()}`;
	const existingId = await piece(page, baseURL!, { title: existingTitle, artistId: String(kirin.id), sourcePostUrl: link });

	const title = `Beach day again ${Date.now()}`;
	// Another spelling of the same post: no www, no trailing slash, a query.
	const typed = link.replace('https://www.', 'http://').replace(/\/$/, '?view=full');
	await fillUpload(page, { title, artist: kirin.name, link: typed });
	const submit = page.getByRole('button', { name: 'Upload Artwork' });
	const dialog = page.getByRole('dialog', { name: ONE });

	await submit.click();
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole('button', { name: 'Keep editing' })).toBeFocused();
	await expect(dialog).toContainText(typed);
	const pieceLink = dialog.getByRole('link', { name: new RegExp(existingTitle) });
	await expect(pieceLink).toHaveAttribute('href', `/admin/images/${existingId}/edit`);
	await expect(pieceLink).toHaveAttribute('target', '_blank');
	await expect(dialog).toContainText(`${kirin.name} · 2400 × 3200`);
	await expect(dialog).toContainText(/Added \d{4}-\d{2}-\d{2}/);
	// The thumbnail is the piece's own picture, decoded before the shots.
	await expect
		.poll(() => dialog.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
		.toBe(true);
	// .btn eases its fill over 150ms on a theme switch, so the shot waits it out.
	const theme = async (mode: 'dark' | 'light') => {
		await page.evaluate((m) => document.documentElement.setAttribute('data-theme', m), mode);
		await page.waitForTimeout(400);
	};
	await page.setViewportSize({ width: 1280, height: 900 });
	await theme('dark');
	await page.screenshot({ path: testInfo.outputPath('upload-dialog-dark.png') });
	await theme('light');
	await page.screenshot({ path: testInfo.outputPath('upload-dialog-light.png') });
	await theme('dark');
	await page.setViewportSize({ width: 390, height: 844 });
	await page.screenshot({ path: testInfo.outputPath('upload-dialog-mobile.png') });
	await page.setViewportSize({ width: 1280, height: 900 });

	// Keep editing: nothing saved, every field as typed, the tile still there.
	await dialog.getByRole('button', { name: 'Keep editing' }).click();
	await expect(dialog).toHaveCount(0);
	await expect(page).toHaveURL(/\/admin\/upload$/);
	await expect(page.locator('input[name="imageUrl_0"]')).toHaveValue(PICTURE);
	await expect(page.locator('input[name="title"]')).toHaveValue(title);
	await expect(page.locator('input[name="sourcePostUrl"]')).toHaveValue(typed);
	await expect(submit).toBeEnabled();
	await expect(submit).toBeFocused();

	// Add as a variant: the form switches to that piece as the parent, and the
	// save then goes through without asking, as one of its variants.
	await submit.click();
	await expect(dialog).toBeVisible();
	await dialog.getByRole('button', { name: `Add as a variant of ${existingTitle}` }).click();
	await expect(dialog).toHaveCount(0);
	await expect(page.getByRole('radio', { name: 'Add as variants of an existing piece' })).toBeChecked();
	const parentSelect = page.getByRole('combobox', { name: 'Variant of' });
	await expect(parentSelect).toHaveValue(String(existingId));
	await expect(parentSelect).toBeFocused();
	await submit.click();
	await expect(page).toHaveURL(/\/admin\/images$/);
	await gotoRetrying(page, '/admin/images?sort=uploaded&dir=desc');
	// Saved as the piece's first variant, under its title, and not as a piece
	// of its own.
	await expect(imageRows(page, `${existingTitle} (Variant 1)`)).toHaveCount(1);
	await expect(imageRows(page, title)).toHaveCount(0);
});

test('upload: two other pieces are listed in id order, and Save anyway then Make public saves one piece', async ({
	page,
	baseURL
}, testInfo) => {
	await loginRetrying(page, PASSWORD);
	await page.waitForLoadState('load');
	const moth = await artist(page, 'Clash Moth');
	const link = freshLink();
	const first = `Pool party ${Date.now()}`;
	const second = `Pool party, page 2 ${Date.now()}`;
	const firstId = await piece(page, baseURL!, { title: first, artistId: String(moth.id), sourcePostUrl: link });
	const secondId = await piece(page, baseURL!, { title: second, artistId: String(moth.id), sourcePostUrl: link });
	expect(secondId).toBeGreaterThan(firstId);

	// A Keep private artist with nothing public, so this save asks twice.
	const quiet = await artist(page, 'Clash Private', true);
	const title = `Pool party, page 3 ${Date.now()}`;
	await fillUpload(page, { title, artist: quiet.name, link });
	const dialog = page.getByRole('dialog', { name: '2 other pieces already use this source link' });
	await page.getByRole('button', { name: 'Upload Artwork' }).click();
	await expect(dialog).toBeVisible();
	await expect(dialog).toContainText('One post can hold several different pieces, so this may be fine.');
	const titles = await dialog.getByRole('listitem').getByRole('link').allTextContents();
	expect(titles.map((t) => t.replace(/\s*\(opens in a new tab\)$/, ''))).toEqual([first, second]);
	await expect(dialog.getByRole('button', { name: /^Add as a variant of/ })).toHaveCount(2);
	await page.screenshot({ path: testInfo.outputPath('upload-two-pieces.png') });

	// Save anyway, then the Keep private question, then one save: the first
	// answer rides on the second resubmit instead of being asked again.
	await dialog.getByRole('button', { name: 'Save anyway' }).click();
	const unhide = page.getByRole('dialog', { name: 'Make a private artist public?' });
	await expect(unhide).toBeVisible();
	await expect(dialog).toHaveCount(0);
	await unhide.getByRole('button', { name: 'Make public' }).click();
	await expect(page).toHaveURL(/\/admin\/images$/);
	await gotoRetrying(page, '/admin/images?sort=uploaded&dir=desc');
	await expect(imageRows(page, title)).toHaveCount(1);
});

// CodeRabbit on #541: the answer is for the link the 409 named. A link edited
// behind the dialog must be checked again, not saved on the old answer.
test('upload: Save anyway after the link changed behind the dialog checks the new link', async ({ page, baseURL }) => {
	await loginRetrying(page, PASSWORD);
	await page.waitForLoadState('load');
	const fox = await artist(page, 'Clash Edited');
	const linkA = freshLink();
	const linkB = freshLink();
	const titleA = `Edited A ${Date.now()}`;
	const titleB = `Edited B ${Date.now()}`;
	await piece(page, baseURL!, { title: titleA, artistId: String(fox.id), sourcePostUrl: linkA });
	await piece(page, baseURL!, { title: titleB, artistId: String(fox.id), sourcePostUrl: linkB });

	const title = `Edited new ${Date.now()}`;
	await fillUpload(page, { title, artist: fox.name, link: linkA });
	const dialog = page.getByRole('dialog', { name: ONE });
	await page.getByRole('button', { name: 'Upload Artwork' }).click();
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole('link', { name: new RegExp(titleA) })).toBeVisible();

	// The field sits behind the modal, so it's set the way typing would set it.
	await page.evaluate((link) => {
		const field = document.querySelector<HTMLInputElement>('input[name="sourcePostUrl"]')!;
		field.value = link;
		field.dispatchEvent(new Event('input', { bubbles: true }));
	}, linkB);
	await dialog.getByRole('button', { name: 'Save anyway' }).click();

	// Asked again, about B and the piece that uses it, and nothing saved yet.
	await expect(dialog.getByRole('link', { name: new RegExp(titleB) })).toBeVisible();
	await expect(dialog).toContainText(linkB);
	await expect(page).toHaveURL(/\/admin\/upload$/);

	// Answering for B saves, with B.
	await dialog.getByRole('button', { name: 'Save anyway' }).click();
	await expect(page).toHaveURL(/\/admin\/images$/);
	await gotoRetrying(page, '/admin/images?sort=uploaded&dir=desc');
	await expect(imageRows(page, title)).toHaveCount(1);
});

// CodeRabbit on #541, round 2: "Make public" is about the artist the request
// named. An artist changed behind the dialog is asked about again, not
// published on the first artist's answer.
test('upload: Make public after the artist changed behind the dialog asks about the new artist', async ({
	page,
	baseURL
}) => {
	await loginRetrying(page, PASSWORD);
	await page.waitForLoadState('load');
	const owner = await artist(page, 'Clash Seed');
	const first = await artist(page, 'Clash Quiet One', true);
	const second = await artist(page, 'Clash Quiet Two', true);
	const link = freshLink();
	await piece(page, baseURL!, { title: `Artist swap seed ${Date.now()}`, artistId: String(owner.id), sourcePostUrl: link });

	const title = `Artist swap ${Date.now()}`;
	await fillUpload(page, { title, artist: first.name, link });
	await page.getByRole('button', { name: 'Upload Artwork' }).click();
	const clash = page.getByRole('dialog', { name: ONE });
	await expect(clash).toBeVisible();
	await clash.getByRole('button', { name: 'Save anyway' }).click();
	const unhide = page.getByRole('dialog', { name: 'Make a private artist public?' });
	await expect(unhide).toContainText(first.name);

	// The select sits behind the modal, so it's set the way picking would set it.
	await page.evaluate((id) => {
		const select = document.querySelector<HTMLSelectElement>('select[name="artistId"]')!;
		select.value = id;
		select.dispatchEvent(new Event('change', { bubbles: true }));
	}, String(second.id));
	await unhide.getByRole('button', { name: 'Make public' }).click();

	// Asked again, about the second artist, and nothing saved yet. The link's
	// answer still holds, so the duplicate question doesn't come back.
	await expect(unhide).toContainText(second.name);
	await expect(unhide).not.toContainText(first.name);
	await expect(clash).toHaveCount(0);
	await expect(page).toHaveURL(/\/admin\/upload$/);

	await unhide.getByRole('button', { name: 'Make public' }).click();
	await expect(page).toHaveURL(/\/admin\/images$/);
	await gotoRetrying(page, '/admin/images?sort=uploaded&dir=desc');
	await expect(imageRows(page, title)).toHaveCount(1);
});

// CodeRabbit on #541, round 2: the dialog is about the image it was opened
// on. A client-side move to another image's edit page closes it.
test("edit: Back from one image's dialog to another image's edit page closes the dialog", async ({ page, baseURL }) => {
	await loginRetrying(page, PASSWORD);
	await page.waitForLoadState('load');
	const owner = await artist(page, 'Clash Back');
	const link = freshLink();
	await piece(page, baseURL!, { title: `Back other ${Date.now()}`, artistId: String(owner.id), sourcePostUrl: link });
	const clashingId = await piece(page, baseURL!, { title: `Back clashing ${Date.now()}`, artistId: String(owner.id), sourcePostUrl: link });
	const plainTitle = `Back plain ${Date.now()}`;
	const plainId = await piece(page, baseURL!, { title: plainTitle, artistId: String(owner.id) });

	await gotoRetrying(page, `/admin/images/${plainId}/edit`);
	await waitForHydration(page);
	// A client-side move: SvelteKit routes an in-app link click without a reload,
	// so Back later reuses the same page component.
	await page.evaluate((href) => {
		const a = document.createElement('a');
		a.href = href;
		a.textContent = 'go';
		document.body.append(a);
		a.click();
	}, `/admin/images/${clashingId}/edit`);
	await expect(page).toHaveURL(new RegExp(`/admin/images/${clashingId}/edit$`));
	await page.getByRole('button', { name: 'Save Changes' }).click();
	const dialog = page.getByRole('dialog', { name: ONE });
	await expect(dialog).toBeVisible();

	await page.goBack();
	await expect(page).toHaveURL(new RegExp(`/admin/images/${plainId}/edit$`));
	await expect(page.locator('input[name="title"]')).toHaveValue(plainTitle);
	await expect(dialog).toHaveCount(0);
});

/**
 * Saves a piece whose link another one uses, then goes Back to a plain piece's
 * edit page while that save is still out. `answer()` lets its 409 through and
 * resolves once the page has handled it.
 */
async function leaveMidSave(page: Page, baseURL: string) {
	await loginRetrying(page, PASSWORD);
	await page.waitForLoadState('load');
	const owner = await artist(page, 'Clash Late');
	const link = freshLink();
	await piece(page, baseURL, { title: `Late other ${Date.now()}`, artistId: String(owner.id), sourcePostUrl: link });
	const clashingId = await piece(page, baseURL, { title: `Late clashing ${Date.now()}`, artistId: String(owner.id), sourcePostUrl: link });
	const plainTitle = `Late plain ${Date.now()}`;
	const plainId = await piece(page, baseURL, { title: plainTitle, artistId: String(owner.id) });

	await gotoRetrying(page, `/admin/images/${plainId}/edit`);
	await waitForHydration(page);
	await page.evaluate((href) => {
		const a = document.createElement('a');
		a.href = href;
		a.textContent = 'go';
		document.body.append(a);
		a.click();
	}, `/admin/images/${clashingId}/edit`);
	await expect(page).toHaveURL(new RegExp(`/admin/images/${clashingId}/edit$`));

	// Hold the save's answer until the page has moved on.
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	const isSave = (url: URL) => url.pathname === `/admin/images/${clashingId}/edit` && url.search.includes('/save');
	await page.route(isSave, async (route) => {
		await held;
		await route.continue();
	});
	// A marker for "the page has handled the answer". enhance reads the body
	// with response.text(), then runs the result callback and Svelte flushes, all
	// in microtasks; a task queued once text() resolves runs after all of them,
	// so by then a dialog the answer opened is already in the DOM.
	await page.evaluate((path) => {
		const w = window as unknown as { __saveHandled: boolean };
		w.__saveHandled = false;
		const fetch = window.fetch;
		window.fetch = async (...args: Parameters<typeof window.fetch>) => {
			const res = await fetch(...args);
			const url = new URL(args[0] instanceof Request ? args[0].url : String(args[0]), location.href);
			if (url.pathname === path && url.search.includes('/save')) {
				const text = res.text.bind(res);
				res.text = () =>
					text().then((body) => {
						setTimeout(() => (w.__saveHandled = true), 0);
						return body;
					});
			}
			return res;
		};
	}, `/admin/images/${clashingId}/edit`);
	const answered = page.waitForResponse((res) => res.request().method() === 'POST' && isSave(new URL(res.url())));
	await page.getByRole('button', { name: 'Save Changes' }).click();
	await page.goBack();
	await expect(page).toHaveURL(new RegExp(`/admin/images/${plainId}/edit$`));
	await expect(page.locator('input[name="title"]')).toHaveValue(plainTitle);

	const answer = async () => {
		release();
		// enhance's request gets its 409 as a 200 whose body is the failure.
		const response = await answered;
		expect(response.status()).toBe(200);
		expect(((await response.json()) as { type: string; status: number })).toMatchObject({ type: 'failure', status: 409 });
		await page.waitForFunction(() => (window as unknown as { __saveHandled: boolean }).__saveHandled);
	};
	return { clashingId, plainId, answer };
}

// The same move while the save is still out: its 409 lands after the page has
// moved to the other image. It must not open a dialog there, nor re-enable the
// Save button while that image's own save is out.
test("edit: a save's answer that lands after a move to another image leaves that image's form alone", async ({ page, baseURL }) => {
	const { plainId, answer } = await leaveMidSave(page, baseURL!);
	// This image's own save goes out, and stays out until the first is handled.
	let releasePlain!: () => void;
	const heldPlain = new Promise<void>((resolve) => (releasePlain = resolve));
	await page.route(
		(url) => url.pathname === `/admin/images/${plainId}/edit` && url.search.includes('/save'),
		async (route) => {
			await heldPlain;
			await route.continue();
		}
	);
	await page.getByRole('button', { name: 'Save Changes' }).click();
	const pending = page.getByRole('button', { name: 'Saving' });
	await expect(pending).toBeDisabled();
	await answer();
	await expect(page.getByRole('dialog', { name: ONE })).toHaveCount(0);
	await expect(page).toHaveURL(new RegExp(`/admin/images/${plainId}/edit$`));
	// A one-time read: the marker has fired, so a wrong re-enable is already here.
	expect(await pending.isDisabled({ timeout: 1000 }).catch(() => false), 'the second save still shows as pending').toBe(true);
	const plainAnswered = page.waitForResponse(
		(res) => res.request().method() === 'POST' && new URL(res.url()).pathname === `/admin/images/${plainId}/edit`
	);
	releasePlain();
	expect((await plainAnswered).status()).toBe(200);
	await expect(pending).toHaveCount(0);
});

// Back on the first image before its answer lands, the form is a new one: the
// old save's dialog would confirm a form that's gone.
test("edit: a save's answer that lands after a move away and back opens no dialog", async ({ page, baseURL }) => {
	const { clashingId, answer } = await leaveMidSave(page, baseURL!);
	await page.goForward();
	await expect(page).toHaveURL(new RegExp(`/admin/images/${clashingId}/edit$`));
	await expect(page.locator('input[name="title"]')).toHaveValue(/^Late clashing/);
	await answer();
	// A one-time read: the marker has fired, so a wrong dialog is already here.
	expect(await page.getByRole('dialog', { name: ONE }).count()).toBe(0);
	await expect(page.getByRole('button', { name: 'Save Changes' })).toBeEnabled();
});

// CodeRabbit on #541, round 3: the pieces listed depend on the parent the save
// leaves the image under. A parent changed behind the dialog is checked again.
test('edit: Save anyway after the parent changed behind the dialog checks again', async ({ page, baseURL }) => {
	await loginRetrying(page, PASSWORD);
	await page.waitForLoadState('load');
	const owner = await artist(page, 'Clash Parent Swap');
	const link = freshLink();
	const parentTitle = `Swap parent ${Date.now()}`;
	const otherTitle = `Swap other ${Date.now()}`;
	const parentId = await piece(page, baseURL!, { title: parentTitle, artistId: String(owner.id), sourcePostUrl: link });
	await piece(page, baseURL!, { title: otherTitle, artistId: String(owner.id), sourcePostUrl: link });
	const id = await piece(page, baseURL!, { title: `Swap edited ${Date.now()}`, artistId: String(owner.id), sourcePostUrl: link });

	await gotoRetrying(page, `/admin/images/${id}/edit`);
	await waitForHydration(page);
	await page.getByRole('button', { name: 'Save Changes' }).click();
	const dialog = page.getByRole('dialog', { name: '2 other pieces already use this source link' });
	await expect(dialog).toBeVisible();

	// The parent select sits behind the modal, so it's set the way picking would.
	await page.evaluate((value) => {
		const select = document.querySelector<HTMLSelectElement>('select[name="parentImageId"]')!;
		select.value = value;
		select.dispatchEvent(new Event('change', { bubbles: true }));
	}, String(parentId));
	await dialog.getByRole('button', { name: 'Save anyway' }).click();

	// Under that parent only the other piece is a duplicate, and the server says so.
	const again = page.getByRole('dialog', { name: ONE });
	await expect(again.getByRole('link', { name: new RegExp(otherTitle) })).toBeVisible();
	await expect(again.getByRole('link', { name: new RegExp(parentTitle) })).toHaveCount(0);
	await expect(page).toHaveURL(new RegExp(`/admin/images/${id}/edit$`));
});

test('edit: Make this a variant fills only the empty fields, and the save then goes through', async ({
	page,
	baseURL
}, testInfo) => {
	await loginRetrying(page, PASSWORD);
	await page.waitForLoadState('load');
	const tavi = await artist(page, 'Clash Tavi');
	const other = await artist(page, 'Clash Other');
	const link = freshLink();
	const parentTitle = `Night market ${Date.now()}`;
	const parentId = await piece(page, baseURL!, {
		title: parentTitle,
		artistId: String(tavi.id),
		sourcePostUrl: link,
		commissionedAt: '2025-08-14'
	});
	const title = `Night market (wip) ${Date.now()}`;
	const id = await piece(page, baseURL!, { title, artistId: String(other.id), sourcePostUrl: link });

	await gotoRetrying(page, `/admin/images/${id}/edit`);
	await waitForHydration(page);
	const save = page.getByRole('button', { name: 'Save Changes' });
	const dialog = page.getByRole('dialog', { name: ONE });
	const date = page.locator('input[name="commissionedAt"]');
	const artistSelect = page.locator('select[name="artistId"]');
	await expect(date).toHaveValue('');

	// The link didn't change, and the save still asks.
	await page.locator('input[name="title"]').fill(`${title} renamed`);
	await save.click();
	await expect(dialog).toBeVisible();
	await expect(dialog).toContainText('make this image a variant of it');
	await expect(dialog.getByRole('link', { name: new RegExp(parentTitle) })).toHaveAttribute(
		'href',
		`/admin/images/${parentId}/edit`
	);
	await page.screenshot({ path: testInfo.outputPath('edit-dialog.png') });

	await dialog.getByRole('button', { name: `Make this a variant of ${parentTitle}` }).click();
	await expect(dialog).toHaveCount(0);
	const parentSelect = page.locator('select[name="parentImageId"]');
	await expect(parentSelect).toHaveValue(String(parentId));
	await expect(parentSelect).toBeFocused();
	// The empty date takes the parent's; the artist this piece has stays.
	await expect(date).toHaveValue('2025-08-14');
	await expect(artistSelect).toHaveValue(String(other.id));
	await expect(page.locator('input[name="title"]')).toHaveValue(`${title} renamed`);

	await save.click();
	await expect(page).toHaveURL(/\/admin\/images$/);
	await gotoRetrying(page, `/admin/images/${id}/edit`);
	await waitForHydration(page);
	await expect(page.locator('select[name="parentImageId"]')).toHaveValue(String(parentId));
	await expect(page.locator('input[name="title"]')).toHaveValue(`${title} renamed`);
});

test('edit: a piece with variants of its own gets the has-variants line instead of the button', async ({
	page,
	baseURL
}, testInfo) => {
	await loginRetrying(page, PASSWORD);
	await page.waitForLoadState('load');
	const tavi = await artist(page, 'Clash Parent');
	const link = freshLink();
	const otherTitle = `Lantern ${Date.now()}`;
	await piece(page, baseURL!, { title: otherTitle, artistId: String(tavi.id), sourcePostUrl: link });
	const title = `Lantern set ${Date.now()}`;
	const id = await piece(page, baseURL!, { title, artistId: String(tavi.id), sourcePostUrl: link });
	// A variant under it, with no link of its own.
	await piece(page, baseURL!, { artistId: String(tavi.id), existingParentId: String(id) });

	await gotoRetrying(page, `/admin/images/${id}/edit`);
	await waitForHydration(page);
	await page.getByRole('button', { name: 'Save Changes' }).click();
	const dialog = page.getByRole('dialog', { name: ONE });
	await expect(dialog).toBeVisible();
	await expect(dialog).toContainText(
		"The image you're editing already has variants of its own, so it can't become a variant of another piece."
	);
	await expect(dialog).toContainText("If it's the same art, fix the source link on one of them.");
	await expect(dialog.getByRole('button', { name: /variant/ })).toHaveCount(0);
	await page.screenshot({ path: testInfo.outputPath('edit-has-variants.png') });

	// Escape is Keep editing.
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	await expect(page).toHaveURL(new RegExp(`/admin/images/${id}/edit$`));
});

test("edit: the owner's reference sheet gets a line instead of the button, since the save would refuse it", async ({
	page,
	baseURL
}, testInfo) => {
	await loginRetrying(page, PASSWORD);
	await page.waitForLoadState('load');
	const owner = await artist(page, 'Clash Ref');
	const link = freshLink();
	await piece(page, baseURL!, { title: `Ref other ${Date.now()}`, artistId: String(owner.id), sourcePostUrl: link });
	const id = await piece(page, baseURL!, { title: `Ref sheet ${Date.now()}`, artistId: String(owner.id), sourcePostUrl: link });

	await gotoRetrying(page, `/admin/images/${id}/edit`);
	await waitForHydration(page);
	await page.getByRole('button', { name: /^Use as .+'s reference sheet$/ }).click();
	const clear = page.getByRole('button', { name: 'Clear reference sheet' });
	await expect(clear).toBeVisible();
	try {
		await page.getByRole('button', { name: 'Save Changes' }).click();
		const dialog = page.getByRole('dialog', { name: ONE });
		await expect(dialog).toBeVisible();
		await expect(dialog).toContainText(/This image is .+'s reference sheet, so it can't become a variant of another piece\. Clear the reference sheet first\./);
		await expect(dialog).toContainText("If it's the same art, fix the source link on one of them.");
		await expect(dialog.getByRole('button', { name: /variant/ })).toHaveCount(0);
		await page.screenshot({ path: testInfo.outputPath('edit-reference-sheet.png') });
		await dialog.getByRole('button', { name: 'Keep editing' }).click();
		await expect(dialog).toHaveCount(0);
	} finally {
		// Give the designation back to the image the seed set (fixtures/seed.sql
		// sets image 5), so nothing else on this server sees it moved.
		await gotoRetrying(page, '/admin/images/5/edit');
		await waitForHydration(page);
		await page.getByRole('button', { name: /^Use as .+'s reference sheet$/ }).click();
		await expect(page.getByRole('button', { name: 'Clear reference sheet' })).toBeVisible();
	}
});

test('the dialog reads in Japanese', async ({ page, baseURL }, testInfo) => {
	await loginRetrying(page, PASSWORD);
	await page.waitForLoadState('load');
	const kirin = await artist(page, 'Clash JA');
	const link = freshLink();
	await piece(page, baseURL!, { title: `JA one ${Date.now()}`, artistId: String(kirin.id), sourcePostUrl: link });
	const id = await piece(page, baseURL!, { title: `JA two ${Date.now()}`, artistId: String(kirin.id), sourcePostUrl: link });
	await page.context().addCookies([{ name: 'PARAGLIDE_LOCALE', value: 'ja', domain: 'localhost', path: '/' }]);
	await gotoRetrying(page, `/admin/images/${id}/edit`);
	await waitForHydration(page);
	await page.locator('form.edit-form button[type="submit"]').click();
	const dialog = page.getByRole('dialog', { name: 'この投稿元リンクはほかの作品ですでに使われています' });
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole('button', { name: '編集を続ける' })).toBeFocused();
	await expect(dialog.getByRole('button', { name: 'このまま保存' })).toBeVisible();
	await expect(dialog.getByRole('button', { name: /^バリエーションにする/ })).toBeVisible();
	await page.screenshot({ path: testInfo.outputPath('ja-dialog.png') });
});
