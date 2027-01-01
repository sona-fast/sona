import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { adminLogin, LOGIN_BUDGET, openConnectionsTab, waitForHydration } from './admin-login';
import { dropOn, waitForDropAttachment } from './drop-files';
import { stubSuggestions } from './tag-suggestions-helpers';

// "Look up artist" on the upload page (SONA-156), driven in a real browser.
// Nothing renders Svelte under vitest, so the unit suite can only grep the
// source; whether the panel actually appears, what it fills, and whether a tag
// clears when the field is edited are only answerable here.
//
// /api/admin/artist-lookup and /api/admin/artist-identity are ALWAYS stubbed with
// page.route — this spec never calls FuzzySearch, ReFurrer, or the registry, and
// the key it saves is a throwaway string that no request
// ever carries anywhere.
//
// Runs on the "upload" project (its own dev server + seeded DB, workers: 1):
// the button's presence is decided by a site_settings row, and saving one on
// the shared server would race every other spec. The last test removes the key
// again, leaving the DB as the seed built it.

// Matches ADMIN_PASSWORD in tests/e2e/wrangler.e2e-uploadthing.toml.
const PASSWORD = 'e2e-admin-password';
// Printable ASCII, over eight characters: passes the save action's shape check.
// Not a real key — nothing in this file calls out.
const FAKE_KEY = 'e2e-artist-lookup-key-01';

const POST_URL = 'https://www.furaffinity.net/view/12345/';

/** One confident FurAffinity match, with the seeded artist behind it. */
function matchedBody(over: Record<string, unknown> = {}) {
	return {
		enabled: true,
		matches: [
			{
				site: 'FurAffinity',
				siteId: '12345',
				handles: ['kuttoya'],
				distance: 0,
				band: 'exact',
				postedAt: '2026-03-04T10:00:00Z',
				rating: 'general',
				postUrl: POST_URL
			}
		],
		localArtists: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }],
		nameMatches: [],
		sourceClash: null,
		// Both services answered, as the endpoint says on every whole result. A
		// body without it reads as "Bluesky was not searched" and draws that notice.
		blueskySearched: true,
		// The endpoint sends it on every result. A body without it reads as a
		// possible post nobody checked against the gallery, and offers nothing.
		possibleClashChecked: true,
		...over
	};
}

// A made-up Bluesky post, as the endpoint builds one from a Skyseek match: no
// distance, band or rating, the id is DID + record key, and the link names the
// account by DID.
const BLUESKY_DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const BLUESKY_POST = `https://bsky.app/profile/${BLUESKY_DID}/post/3mwwswjznmk25`;
/** A Bluesky post with no distance: a row to follow, never a value to fill. */
const BLUESKY_LEAD = {
	site: 'Bluesky',
	siteId: `${BLUESKY_DID}/3mwwswjznmk25`,
	handles: ['artist.example'],
	distance: null,
	band: null,
	postedAt: '2026-10-03T02:15:28.000Z',
	rating: null,
	postUrl: BLUESKY_POST
};
/** The same post as an exact match, which Skyseek's distance makes confident. */
const BLUESKY_EXACT = { ...BLUESKY_LEAD, distance: 0, band: 'exact' };
/** The notice's first sentence when FuzzySearch gave no rows, for any reason. */
const FUZZY_PARTIAL =
	"FuzzySearch didn't return results, so Sona only has Bluesky posts to show. It couldn't check FurAffinity, Weasyl, e621, or Twitter.";

/** A lookup that found that one Bluesky post and nothing else. */
function blueskyOnlyBody(match: Record<string, unknown>, over: Record<string, unknown> = {}) {
	return {
		enabled: true,
		matches: [match],
		localArtists: [],
		nameMatches: [],
		sourceClash: null,
		blueskySearched: true,
		possibleClashChecked: true,
		...over
	};
}

// An X status the tag-suggestion pill also recognises. The two features only
// meet on a post BOTH of them can read: FuzzySearch matches it, and the pill
// runs on Bluesky and X links alone — so a FurAffinity match leaves the
// suggestion control refusing and only one pill on the page.
const X_POST = 'https://x.com/kuttoya/status/1789012345678901234';

const X_MATCH = {
	site: 'Twitter',
	siteId: '1789012345678901234',
	handles: ['kuttoya'],
	distance: 0,
	band: 'exact',
	postedAt: '2026-03-04T10:00:00Z',
	rating: 'adult',
	postUrl: X_POST
};

/** One confident match on that X post, rated adult, so the lookup fills the
 * source field with a URL the suggestion pill will accept. `over` changes that
 * one match, which is how the repeat-lookup tests name another post without
 * restating the other seven fields. */
function xMatchBody(over: Record<string, unknown> = {}) {
	return matchedBody({ matches: [{ ...X_MATCH, ...over }] });
}

// A second X status, for the case where a repeat lookup lands somewhere else.
const X_POST_2 = 'https://x.com/kuttoya/status/1789012345678909999';
const X_SITE_ID_2 = '1789012345678909999';
/** The same match on that second post: what a repeat lookup that lands
 * elsewhere comes back with. */
const SECOND_POST = {
	siteId: X_SITE_ID_2,
	postUrl: X_POST_2,
	postedAt: '2026-03-05T10:00:00Z'
};

/** The clash row itself: a piece that already claims the matched post. */
function sourceClash(imageId: number, title: string) {
	return {
		imageId,
		title,
		isVariant: false,
		parentImageId: null,
		variantCount: 0,
		thumbnailUrl: null,
		artistName: 'Test Artist',
		width: 1200,
		height: 900
	};
}

/** The same confident match, plus a source clash on a piece the page never
 * loaded an option for. */
function clashBody(imageId: number, title: string) {
	return matchedBody({ sourceClash: sourceClash(imageId, title) });
}

async function stubLookup(page: Page, body: unknown, status = 200) {
	await page.route('**/api/admin/artist-lookup', (route) =>
		route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
	);
}

// Who drew the post (SONA-244). Every artist, handle, and ID here is made up.
const E621_POST = 'https://e621.net/posts/4100244';
const INKFOX = {
	id: 'p1nkf0x',
	url: 'https://refurrer.com/people/p1nkf0x',
	name: 'Inkfox',
	account: { site: 'FurAffinity', handle: 'inkfox' },
	prefill: { furaffinity: 'https://www.furaffinity.net/user/inkfox/', bluesky: 'https://bsky.app/profile/inkfox.example' }
};
/** A registry artist, with the account the panel may name. */
function registryArtist(name: string, handle: string) {
	return {
		globalId: `registry-${handle}`,
		name,
		version: 2,
		avatarUrl: null,
		socials: { furAffinityUrl: `https://www.furaffinity.net/user/${handle}/` },
		account: { site: 'FurAffinity', handle }
	};
}

/** A confident match by an artist the site doesn't have: on e621, or elsewhere
 * with `over`. */
function strangerBody(handle: string, over: Record<string, unknown> = {}) {
	return matchedBody({
		matches: [
			{
				site: 'e621',
				siteId: '4100244',
				handles: [handle],
				distance: 0,
				band: 'exact',
				postedAt: '2024-11-14T10:00:00Z',
				rating: 'adult',
				postUrl: E621_POST,
				...over
			}
		],
		localArtists: []
	});
}

/** What the identity endpoint answers. Both services answered, on a site where
 * ReFurrer names the artist, unless `over` says otherwise. */
function identityBody(finding: Record<string, unknown>, over: Record<string, unknown> = {}) {
	return { finding, registry: 'checked', refurrer: 'answered', retryAfter: null, credits: true, ...over };
}
const NOBODY = { kind: 'none', similar: null };

/** Answer each identity request with the next body, repeating the last. Returns
 * what was sent. */
async function stubIdentity(page: Page, ...bodies: unknown[]) {
	const sent: Record<string, unknown>[] = [];
	await page.route('**/api/admin/artist-identity', (route) => {
		sent.push(route.request().postDataJSON());
		return route.fulfill({ json: bodies[Math.min(sent.length, bodies.length) - 1] });
	});
	return sent;
}

/** Record what is saved through POST /api/artists, and answer with that artist.
 * Nothing reaches the database, so no other test sees them. */
async function stubSaveArtist(page: Page, id = 9001, status = 'created') {
	const saved: Record<string, unknown>[] = [];
	await page.route('**/api/artists', (route) => {
		const body = route.request().postDataJSON();
		saved.push(body);
		return route.fulfill({ json: { id, name: body.name, status, hasTelegram: false } });
	});
	return saved;
}

/** Load the upload page as a site connected to the registry. The connection is a
 * stored key that other specs on this server must not see, so the page's own data
 * is changed on its way to the browser. `artists` answers the dialog's search. */
async function connectRegistry(page: Page, artists: unknown[] = []) {
	await page.route('**/admin/upload', async (route) => {
		const res = await route.fetch();
		const html = await res.text();
		expect(html).toContain('registryEnabled:false');
		// The policy allows the page's inline script by hash, and this changes it.
		const { 'content-security-policy': _, ...headers } = res.headers();
		await route.fulfill({
			status: res.status(),
			headers,
			body: html.replace('registryEnabled:false', 'registryEnabled:true')
		});
	});
	await page.route('**/api/registry/import', (route) => route.fulfill({ json: { enabled: false } }));
	await page.route('**/api/registry/search**', (route) => route.fulfill({ json: { artists } }));
}

/** A lookup stub the test releases by hand. The role a tile plays is only
 * readable at two different moments if the request can be held open while the
 * operator moves the parent or the group mode under it. */
async function deferredLookup(page: Page, body: unknown, status = 200) {
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route('**/api/admin/artist-lookup', async (route) => {
		await held;
		await route.fulfill({
			status,
			contentType: 'application/json',
			body: JSON.stringify(body)
		});
	});
	return release;
}

/** Stub the upload path and get one tile to `done` on the upload page. */
async function oneDoneTile(page: Page) {
	await page.route('**/api/upload', (route) =>
		route.fulfill({ contentType: 'application/json', body: JSON.stringify({ url: '/x1.png' }) })
	);
	// Retried whole, the way the tab opener and the save step are: in `vite dev`
	// the first request compiles the route, and a navigation or a drop that lands
	// mid-hydration would otherwise sink the rest of the serial block. The goto
	// is inside the block, so each attempt starts from a clean upload page.
	await expect(async () => {
		await page.goto('/admin/upload');
		await waitForDropAttachment(page, '.dropzone');
		await dropOn(page, '.dropzone', [{ name: 'piece.png', type: 'image/png' }]);
		await expect(page.locator('input[name="imageUrl_0"]')).toHaveValue('/x1.png', {
			timeout: 15_000
		});
	}).toPass({ timeout: 30_000 });
}

/** Two done tiles: the first is the parent, the second a variant. The whole
 * multi-tile half of the spec (per-tile lookups, the parent split) only exists
 * above one file. */
async function twoDoneTiles(page: Page) {
	await page.route('**/api/upload', (route) =>
		route.fulfill({ contentType: 'application/json', body: JSON.stringify({ url: '/x1.png' }) })
	);
	// Same retry shape as oneDoneTile, for the same reason.
	await expect(async () => {
		await page.goto('/admin/upload');
		await waitForDropAttachment(page, '.dropzone');
		await dropOn(page, '.dropzone', [
			{ name: 'front.png', type: 'image/png' },
			{ name: 'back.png', type: 'image/png' }
		]);
		await expect(page.locator('input[name="imageUrl_1"]')).toHaveValue('/x1.png', {
			timeout: 15_000
		});
	}).toPass({ timeout: 30_000 });
}

/** A confident match whose local artist is somebody else — what the variant
 * tile's "Different artist" line is about. */
function otherArtistBody() {
	return matchedBody({
		localArtists: [{ matchIndex: 0, artists: [{ id: 2, name: 'Avatar Artist' }] }]
	});
}

const tileLookup = (page: Page) => page.locator('button.tile-lookup');
const sourceInput = (page: Page) => page.locator('input[name="sourcePostUrl"]');
const dateInput = (page: Page) => page.locator('input[name="commissionedAt"]');
// Seeded by tests/e2e/fixtures/seed.sql, credited to Avatar Artist (id 2).
const EDIT_IMAGE = '/admin/images/10/edit';

/** In `vite dev` the client modules stream in, so a click fired right after
 * goto can land before Svelte attaches its handlers — and a value typed before
 * hydration is thrown away by it. Wait for hydration before handing the page
 * back. */
async function gotoEditHydrated(page: Page, path = EDIT_IMAGE) {
	// The first request to this route compiles it, which can outrun goto's own
	// timeout and leave nothing to click. Three tries, and the compile the timed
	// out attempt started carries into the next one.
	for (let attempt = 1; ; attempt++) {
		try {
			await page.goto(path);
			break;
		} catch (e) {
			if (attempt === 3) throw e;
		}
	}
	// A goto that timed out on the route compile can leave that navigation still
	// in flight; waiting for the page's own select once settles it, so the
	// hydration wait below reads the document that stays.
	await expect(page.locator('select[name="artistId"]')).toBeVisible({ timeout: 30_000 });
	await waitForHydration(page);
}

const section = (page: Page) => page.locator('section.lookup-section');

// SAVE_KEY_BUDGET caps saveLookupKey's retry loop, and LOGIN_BUDGET
// (admin-login.ts) caps the beforeAll's login. The beforeAll's timeout is their
// sum plus HOOK_MARGIN, so the loop always gets its full budget. The afterAll's
// login is capped the same way.
const SAVE_KEY_BUDGET = 90_000;
// Opening and closing the hook's own page.
const HOOK_MARGIN = 5_000;
// What the afterAll gets past its login, to remove a key left behind: 10s goto,
// 15s hydration, 2.5s for the tab click, 5s for the section, 2.5s for each of
// the two clicks, the 0.55s pause between them and 15s for the key field to
// come back is 53.05s, plus HOOK_MARGIN.
const REMOVE_KEY_MARGIN = 54_000 + HOOK_MARGIN;

/** Log in from a hook, retried within LOGIN_BUDGET. A cold run can bounce back
 * to /admin/login; each attempt starts signed out and is capped at
 * LOGIN_ATTEMPT, so two attempts fit the budget. Not loginRetrying: its
 * test.setTimeout would replace the hook's own timeout. */
async function hookLogin(page: Page) {
	await expect(async () => {
		await page.context().clearCookies();
		await adminLogin(page, PASSWORD, { bounded: true });
	}).toPass({ timeout: LOGIN_BUDGET });
}

/** Save the throwaway key on the settings page, unless it is already there.
 * openConnectionsTab has waited for hydration, so the submit goes through
 * use:enhance rather than posting natively. The retry covers what that gate
 * cannot: a D1 write slower than the 5s the connected state gets, or a load
 * that never hydrates. Every attempt is bounded, so a stuck one hands control
 * back for a fresh load, and every attempt starts by checking for the saved
 * key, so a save that landed late is not made twice.
 * One attempt is at most 42.5s: 10s goto (the login has already warmed the
 * server), 15s hydration, 2.5s for the tab click, 5s for the section, 2.5s each
 * for the fill and the click, and 5s for the connected state. Two fit
 * SAVE_KEY_BUDGET with 5s over. */
async function saveLookupKey(page: Page) {
	await expect(async () => {
		await page.goto('/admin/settings', { timeout: 10_000 });
		// 15s rather than the default 30s, so two attempts fit in the budget.
		await openConnectionsTab(page, section(page), 15_000, 2_500);
		if ((await section(page).locator('button.btn-remove').count()) > 0) return;
		await section(page)
			.locator('input[name="fuzzysearchApiKey"]')
			.fill(FAKE_KEY, { timeout: 2_500 });
		await section(page)
			.locator('form[action="?tab=connections&/saveFuzzysearchKey"] button[type="submit"]')
			.click({ timeout: 2_500 });
		await expect(section(page).locator('.key-eyebrow.connected')).toBeVisible({ timeout: 5_000 });
	}).toPass({ timeout: SAVE_KEY_BUDGET });
}

const pill = (page: Page) => page.locator('button.lookup-pill');
// The tag-suggestion control's own pill, beside the Tags field (SONA-220).
const suggestPill = (page: Page) => page.getByRole('button', { name: 'Suggest tags', exact: true });
// The page's own polite region (the admin layout has a separate one, a <p>).
const LIVE_REGION = 'div.sr-only[aria-live="polite"]';

/** The suggestion every chips test stubs: three tags and a rating, from the X
 * post the lookup fills the source field with. */
const THREE_TAG_SUGGESTION = {
	source: 'x',
	tags: ['mammal', 'canine', 'fox'],
	rating: 'explicit',
	imageCount: 1
};

const panel = (page: Page) => page.getByRole('region', { name: 'Artist lookup' });
/** The partial notice's warning sentence, and the reason and advice beneath it.
 * Found through the panel's status region, so a split that moved either out of
 * it would fail here. */
const noticeLead = (page: Page) => panel(page).getByRole('status').locator('.lookup-partial-lead');
const noticeRest = (page: Page) => panel(page).getByRole('status').locator('.lookup-partial-rest');
/** Every button in the panel's footer, in order. Waiting on the whole list is a
 * positive signal that the footer rendered, so a missing Try again is read from
 * a finished render and not from one still on its way. */
const footerButtons = (page: Page) => panel(page).locator('.lookup-actions').getByRole('button');

/** The sentence a parent move onto a tile with no lookup of its own leaves on
 * screen. The panel's status region draws it and speaks it, so it is one node:
 * visible, drawn as a report of what the two fields just did rather than in the
 * muted colour the advice lines use, and left in the accessibility tree instead
 * of spoken and gone (4.1.3). */
async function expectMovedEmptiedSentence(page: Page) {
	const emptied = panel(page)
		.locator('p.lookup-status')
		.filter({
			hasText: 'cleared the source post URL and commissioned date the last lookup filled'
		});
	await expect(emptied).toBeVisible();
	await expect(emptied).toHaveClass(/lookup-emptied/);
	await expect(emptied).not.toHaveAttribute('aria-hidden', /.*/);
	// And the panel is the open card, not the collapsed idle one it would be
	// with nothing to draw.
	await expect(panel(page)).toBeVisible();
}

test('without a key there is no button, only a pointer at Settings', async ({ page }) => {
	test.setTimeout(60_000);
	await adminLogin(page, PASSWORD);
	await oneDoneTile(page);

	await expect(pill(page)).toHaveCount(0);
	const hint = page.locator('#lookup-hint');
	await expect(hint).toContainText('add a FuzzySearch key in');
	await expect(hint.getByRole('link', { name: 'Settings' })).toHaveAttribute(
		'href',
		'/admin/settings?tab=connections'
	);
	// A new tab, like the other two Settings remedies: the batch on this page
	// would go with a same-tab navigation, and the name says where the click goes.
	await expect(hint.getByRole('link', { name: 'Settings' })).toHaveAttribute('target', '_blank');
	await expect(hint.getByRole('link', { name: 'Settings' })).toHaveAttribute(
		'rel',
		'noopener noreferrer'
	);
	await expect(hint.getByRole('link', { name: 'Settings' })).toHaveAccessibleName(
		'Settings (opens in a new tab)'
	);
});

// Serial: every test below runs against one settings row — the first saves it,
// the last takes it away, and the ones in between need it there.
test.describe.configure({ mode: 'serial' });

test.describe('with a key saved', () => {
	// The key is what puts the button on the page, so every test here needs it
	// saved. It used to be the first test that saved it, which made a filtered
	// run (`-g`) fail on whatever it selected: the row was never written.
	test.beforeAll(async ({ browser }) => {
		// A beforeAll has its own timeout, separate from the tests'. This one covers
		// a login plus saveLookupKey's full retry loop.
		test.setTimeout(LOGIN_BUDGET + SAVE_KEY_BUDGET + HOOK_MARGIN);
		const page = await browser.newPage();
		try {
			await hookLogin(page);
			await saveLookupKey(page);
		} finally {
			await page.close();
		}
	});

	test.beforeEach(async ({ page }) => {
		test.setTimeout(90_000);
		await adminLogin(page, PASSWORD);
		// No answer unless a test gives one, which leaves a result as it reads
		// without the check. A test's own stub is added later, so it wins.
		await page.route('**/api/admin/artist-identity', (route) => route.fulfill({ status: 500, json: {} }));
	});

	test('the saved key puts the button on the upload page', async ({ page }) => {
		await page.goto('/admin/settings');
		await openConnectionsTab(page, section(page));
		// What the save left behind: the section reports the connection and offers
		// to take it away again.
		await expect(section(page).locator('.key-eyebrow.connected')).toBeVisible();
		await expect(section(page).locator('button.btn-remove')).toBeVisible();

		await oneDoneTile(page);
		await expect(pill(page)).toBeVisible();
	});

	// The operator's other Bluesky accounts (SONA-243): one field adds, each row
	// removes, and whatever was typed is shown as the account it names.
	test("the operator's other Bluesky accounts are added and removed one at a time", async ({
		page
	}, testInfo) => {
		await page.goto('/admin/settings');
		await openConnectionsTab(page, section(page));
		const accounts = section(page).locator('.own-accounts');
		const rows = accounts.locator('.own-accounts-list li');
		const field = accounts.getByLabel('Add an account');
		const addButton = accounts.getByRole('button', { name: 'Add account' });
		// A rerun finds what the last one left: start from an empty list.
		while ((await rows.count()) > 0) {
			const left = await rows.count();
			await rows.first().getByRole('button').click();
			await expect(rows).toHaveCount(left - 1);
		}
		await expect(accounts).toContainText('No other accounts yet.');

		// A pasted profile link is stored and shown as its handle.
		await field.fill('https://bsky.app/profile/Second.Example');
		await addButton.click();
		await expect(rows).toHaveCount(1);
		await expect(rows.first().getByRole('link')).toHaveText('@second.example');
		await expect(field).toHaveValue('');
		await expect(field).toBeFocused();

		// The same account, written another way, is refused and the typing stays.
		await field.fill('@second.example');
		await addButton.click();
		await expect(accounts.getByRole('alert')).toHaveText('That account is already on the list.');
		await expect(field).toHaveValue('@second.example');
		await expect(rows).toHaveCount(1);

		// Not an account: said in the field's own error, nothing saved.
		await field.fill('nodots');
		await addButton.click();
		await expect(accounts.getByRole('alert')).toContainText("That isn't a Bluesky handle");
		await expect(field).toHaveAttribute('aria-invalid', 'true');

		await field.fill('third.example');
		await addButton.click();
		await expect(rows).toHaveCount(2);
		await expect(accounts.getByRole('alert')).toHaveCount(0);
		await testInfo.attach('other-bluesky-accounts', {
			body: await section(page).screenshot(),
			contentType: 'image/png'
		});

		// The list is stored: a reload shows both.
		await page.reload();
		await openConnectionsTab(page, section(page));
		await expect(rows).toHaveCount(2);

		// The tenth account takes the field away, and focus lands on its row.
		for (let i = 0; i < 8; i++) {
			await field.fill(`filler${i}.example`);
			await addButton.click();
			await expect(rows).toHaveCount(3 + i);
		}
		await expect(field).toHaveCount(0);
		await expect(accounts).toContainText('The list holds 10 accounts.');
		await expect(accounts.getByRole('button', { name: 'Remove @filler7.example' })).toBeFocused();
		for (let i = 0; i < 8; i++) {
			await accounts.getByRole('button', { name: `Remove @filler${i}.example` }).click();
			await expect(rows).toHaveCount(9 - i);
		}

		await accounts.getByRole('button', { name: 'Remove @second.example' }).click();
		await expect(rows).toHaveCount(1);
		await expect(rows.first().getByRole('link')).toHaveText('@third.example');
		await accounts.getByRole('button', { name: 'Remove @third.example' }).click();
		await expect(accounts).toContainText('No other accounts yet.');
	});

	test('a match prefills the source URL and date, and tags both fields', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);

		await expect(pill(page)).toBeVisible();
		await pill(page).click();

		await expect(panel(page)).toBeVisible();
		await expect(page.locator('input[name="sourcePostUrl"]')).toHaveValue(POST_URL);
		await expect(page.locator('input[name="commissionedAt"]')).toHaveValue('2026-03-04');
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveText('From lookup');
		// The tag describes the input; it is not part of its name.
		await expect(page.locator('input[name="sourcePostUrl"]')).toHaveAttribute(
			'aria-describedby',
			'source-lookup-tag'
		);
		// The date's hint is a sibling of its input rather than inside the label,
		// so it reaches a screen reader only through aria-describedby. The tag
		// joins the hint instead of replacing it.
		await expect(page.locator('input[name="commissionedAt"]')).toHaveAttribute(
			'aria-describedby',
			'commissioned-hint commissioned-lookup-tag'
		);
		await expect(page.locator('input[name="commissionedAt"]')).toHaveAccessibleDescription(
			/Any date that's meaningful to you works here/
		);
		// The result link opens elsewhere without handing over the opener.
		const link = panel(page).getByRole('link', { name: /View post/ });
		await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
		await expect(link).toHaveAttribute('target', '_blank');
	});

	// SONA-243: the same click searches Skyseek, and a Bluesky post comes back as
	// a row of its own. The endpoint sorts a FuzzySearch match ahead of a Bluesky
	// one that is exactly as close, so the form is filled from FurAffinity here.
	test('a Bluesky post is listed with the other matches, which still fill the form', async ({
		page
	}, testInfo) => {
		const base = matchedBody();
		await stubLookup(page, { ...base, matches: [...base.matches, BLUESKY_EXACT], blueskySearched: true });
		await oneDoneTile(page);
		await pill(page).click();

		const rows = panel(page).locator('.match-row');
		await expect(rows).toHaveCount(2);
		await expect(rows.nth(0)).toContainText('kuttoya on FurAffinity');
		await expect(rows.nth(1)).toContainText('artist.example on Bluesky');
		await expect(rows.nth(1).locator('.match-meta')).toHaveText('Exact match · Posted 2026-10-03');
		const link = rows.nth(1).getByRole('link', { name: /View post on Bluesky/ });
		await expect(link).toHaveAttribute('href', BLUESKY_POST);
		await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
		await expect(panel(page)).toContainText('Found on 2 sites');
		await expect(page.locator('input[name="sourcePostUrl"]')).toHaveValue(POST_URL);
		await expect(page.locator('input[name="commissionedAt"]')).toHaveValue('2026-03-04');
		await testInfo.attach('bluesky-match-row', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});
	});

	// No distance, so no band: the post is shown and nothing is done with it.
	test('a Bluesky post with no distance is shown, with nothing filled or offered', async ({
		page
	}) => {
		// No handle resolved for this one either: the row still links the post.
		await stubLookup(page, blueskyOnlyBody({ ...BLUESKY_LEAD, handles: [] }));
		await oneDoneTile(page);
		await pill(page).click();

		await expect(panel(page).locator('.match-row')).toHaveCount(1);
		await expect(panel(page)).toContainText('Unknown poster on Bluesky');
		// No band to claim: the row carries the post date and nothing about
		// confidence.
		await expect(panel(page).locator('.match-meta')).toHaveText('Posted 2026-10-03');
		await expect(panel(page).getByRole('link', { name: /View post/ })).toHaveAttribute(
			'href',
			BLUESKY_POST
		);
		await expect(page.locator('input[name="sourcePostUrl"]')).toHaveValue('');
		await expect(page.locator('input[name="commissionedAt"]')).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(panel(page).getByRole('button', { name: /^(Use|Add) / })).toHaveCount(0);
		await expect(panel(page).getByRole('button', { name: 'Close' })).toBeVisible();
	});

	// An exact Bluesky match is a confident one: it fills the source link and the
	// date, and a poster already in the artist list is offered like any other.
	test('an exact Bluesky match fills the source link and date, and offers its local artist', async ({
		page
	}, testInfo) => {
		await stubLookup(
			page,
			blueskyOnlyBody(BLUESKY_EXACT, {
				localArtists: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }]
			})
		);
		await oneDoneTile(page);
		await pill(page).click();

		await expect(page.locator('input[name="sourcePostUrl"]')).toHaveValue(BLUESKY_POST);
		await expect(page.locator('input[name="commissionedAt"]')).toHaveValue('2026-10-03');
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page)).toContainText(
			'artist.example is already in your artist list as Test Artist.'
		);
		await expect(panel(page)).toContainText(
			'Sona filled the source post URL and commissioned date from the Bluesky post.'
		);
		// The one artist the result names is selected with no click.
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();
		await testInfo.attach('bluesky-exact-match', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});
	});

	// Whoever posted a picture on Bluesky may have commissioned or reposted it, so
	// a poster Sona does not know is named and never offered as a new artist.
	test('an exact Bluesky match by an unknown poster fills the form and offers no new artist', async ({
		page
	}) => {
		await stubLookup(page, blueskyOnlyBody(BLUESKY_EXACT));
		await oneDoneTile(page);
		await pill(page).click();

		await expect(page.locator('input[name="sourcePostUrl"]')).toHaveValue(BLUESKY_POST);
		await expect(page.locator('input[name="commissionedAt"]')).toHaveValue('2026-10-03');
		await expect(panel(page)).toContainText(
			"artist.example posted this on Bluesky and isn't in your artist list. Check the post before you credit them, because the poster isn't always the artist."
		);
		await expect(panel(page)).not.toContainText('Weasyl or e621');
		await expect(panel(page).getByRole('button', { name: /^(Use|Add) / })).toHaveCount(0);
		await expect(panel(page).getByRole('button', { name: 'Close' })).toBeVisible();
	});

	// A Bluesky handle is a hostname, up to 253 characters with no space in it,
	// and a dot is not somewhere a browser breaks a line. Unwrapped it runs under
	// "View post" or widens the page, in the row and again in the sentence below
	// that repeats it.
	test('a long Bluesky handle wraps inside the panel at phone width', async ({ page }, testInfo) => {
		const handle = 'averyveryverylongunbrokenhandlelabelthatkeepsgoingandgoingon.example';
		expect(handle.length).toBeGreaterThan(60);
		await stubLookup(page, blueskyOnlyBody({ ...BLUESKY_EXACT, handles: [handle] }));
		await oneDoneTile(page);
		await page.setViewportSize({ width: 390, height: 900 });
		await pill(page).click();

		const who = panel(page).locator('.match-who');
		const link = panel(page).locator('.match-link');
		const outcome = panel(page).locator('.outcome');
		await expect(who).toContainText(`${handle} on Bluesky`);
		await expect(outcome).toContainText(`${handle} posted this on Bluesky`);
		await testInfo.attach('long-handle-390', {
			body: await page.screenshot({ fullPage: true }),
			contentType: 'image/png'
		});

		const boxOf = async (locator: typeof who, name: string) => {
			const box = await locator.boundingBox();
			if (!box) throw new Error(`${name} has no box`);
			return box;
		};
		const panelBox = await boxOf(panel(page), 'the panel');
		const whoBox = await boxOf(who, 'the handle line');
		const linkBox = await boxOf(link, 'the View post link');
		const outcomeBox = await boxOf(outcome, 'the outcome line');
		const iconBox = await boxOf(outcome.locator('svg'), 'the outcome icon');

		// The page does not scroll sideways.
		const overflow = await page.evaluate(() => {
			const el = document.scrollingElement;
			return el ? el.scrollWidth - el.clientWidth : 0;
		});
		expect(overflow).toBeLessThanOrEqual(0);
		// The handle and the link each have their own space: the two boxes do not
		// intersect, and the link is still wholly inside the panel.
		const overlapX =
			Math.min(whoBox.x + whoBox.width, linkBox.x + linkBox.width) - Math.max(whoBox.x, linkBox.x);
		const overlapY =
			Math.min(whoBox.y + whoBox.height, linkBox.y + linkBox.height) - Math.max(whoBox.y, linkBox.y);
		expect(overlapX <= 0 || overlapY <= 0, 'the handle runs under "View post"').toBe(true);
		expect(linkBox.x + linkBox.width).toBeLessThanOrEqual(panelBox.x + panelBox.width + 1);
		expect(whoBox.x + whoBox.width).toBeLessThanOrEqual(panelBox.x + panelBox.width + 1);
		// The sentence that repeats the handle stays inside the panel too.
		expect(outcomeBox.x + outcomeBox.width).toBeLessThanOrEqual(panelBox.x + panelBox.width + 1);
		// It runs to several lines here, and its icon sits on the first of them, at
		// full size, rather than halfway down the block.
		const lineHeight = await outcome.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
		expect(outcomeBox.height).toBeGreaterThan(lineHeight * 2);
		expect(iconBox.y + iconBox.height).toBeLessThanOrEqual(outcomeBox.y + lineHeight + 1);
		expect(iconBox.width).toBeCloseTo(14, 0);
	});

	// The fix for the wrapped sentence must not move the icon on the outcomes that
	// fit on one line: it stays centred on the text beside it.
	test('a one-line outcome keeps its icon centred on the line', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		await pill(page).click();

		const outcome = panel(page).locator('.outcome');
		await expect(outcome).toContainText('kuttoya is already in your artist list as Test Artist.');
		const outcomeBox = await outcome.boundingBox();
		const iconBox = await outcome.locator('svg').boundingBox();
		if (!outcomeBox || !iconBox) throw new Error('the outcome line or its icon has no box');
		const lineHeight = await outcome.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
		// One line, so the block's centre is the line's.
		expect(outcomeBox.height).toBeLessThan(lineHeight * 1.5);
		const offCentre =
			iconBox.y + iconBox.height / 2 - (outcomeBox.y + outcomeBox.height / 2);
		expect(Math.abs(offCentre)).toBeLessThanOrEqual(1);
		// A short handle's row is one line with the link beside it, as before.
		const whoBox = await panel(page).locator('.match-who').boundingBox();
		const linkBox = await panel(page).locator('.match-link').boundingBox();
		if (!whoBox || !linkBox) throw new Error('the match row has no box');
		expect(whoBox.height).toBeLessThan(lineHeight * 1.5);
		expect(linkBox.x).toBeGreaterThanOrEqual(whoBox.x + whoBox.width - 1);
	});

	// "Nothing matched" lists the sites that were checked, and Bluesky is on the
	// list only when the endpoint says Skyseek answered.
	test('a no-match names Bluesky only when it was searched', async ({ page }) => {
		await stubLookup(page, { enabled: true, matches: [], blueskySearched: true });
		await oneDoneTile(page);
		await pill(page).click();
		await expect(panel(page)).toContainText(
			'Nothing matched on FurAffinity, Weasyl, e621, Twitter, or Bluesky.'
		);

		await stubLookup(page, { enabled: true, matches: [], blueskySearched: false });
		await panel(page).getByRole('button', { name: 'Try again' }).click();
		await expect(panel(page)).toContainText(
			'Nothing matched on FurAffinity, Weasyl, e621, or Twitter.'
		);
		// Leaving Bluesky off the list is not enough: the panel says it was skipped.
		await expect(panel(page)).toContainText(
			"Skyseek didn't return results, so Sona couldn't check Bluesky."
		);
		await expect(panel(page)).not.toContainText('or Bluesky');
	});

	// Nothing matched on FuzzySearch's sites, and Skyseek refused the file. The
	// no-match says why Bluesky went unchecked, and drops Try again: Skyseek
	// refuses the same file again. A rate limit keeps it, since the limit lifts.
	test('a no-match where Skyseek refused the file says why, and offers no retry', async ({
		page
	}, testInfo) => {
		const skyLine = "Skyseek didn't return results, so Sona couldn't check Bluesky.";
		await stubLookup(page, {
			enabled: true,
			matches: [],
			blueskySearched: false,
			skyseekFailure: 'rate_limited'
		});
		await oneDoneTile(page);
		await pill(page).click();
		await expect(panel(page).locator('.lookup-status').first()).toHaveText(skyLine);
		// A rate limit says when to try again.
		await expect(panel(page).locator('.lookup-status').nth(1)).toHaveText('Try again in a minute.');
		await expect(footerButtons(page)).toHaveText(['Try again', 'Add New Artist', 'Close']);

		await stubLookup(page, {
			enabled: true,
			matches: [],
			blueskySearched: false,
			skyseekFailure: 'too_large'
		});
		await panel(page).getByRole('button', { name: 'Try again' }).click();
		await expect(panel(page).locator('.lookup-status')).toHaveText([
			skyLine,
			'This file is too large for Skyseek.',
			'Add the artist by hand, or try again with the original file.'
		]);
		await expect(footerButtons(page)).toHaveText(['Add New Artist', 'Close']);
		await testInfo.attach('no-match-skyseek-too-large', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});
	});

	// A variant tile's no-match has no result line, so it carries the notice on
	// its own, reason included, and the announcement speaks it.
	test('a variant tile says Bluesky was not checked on a no-match', async ({ page }) => {
		const skyLine =
			"Skyseek didn't return results, so Sona couldn't check Bluesky. Skyseek couldn't read this file.";
		await stubLookup(page, {
			enabled: true,
			matches: [],
			blueskySearched: false,
			skyseekFailure: 'invalid_image'
		});
		await twoDoneTiles(page);

		await tileLookup(page).nth(1).click();

		await expect(page.locator('.tile-lookup-reason')).toHaveText(skyLine);
		await expect(page.locator(LIVE_REGION)).toContainText('back.png: no match.');
		await expect(page.locator(LIVE_REGION)).toContainText(skyLine);

		// Bluesky searched this time: the notice goes with the reason for it.
		await stubLookup(page, { enabled: true, matches: [], blueskySearched: true });
		const answered = page.waitForResponse('**/api/admin/artist-lookup');
		await tileLookup(page).nth(1).click();
		await answered;
		await expect(tileLookup(page).nth(1)).toContainText('Looked up');
		await expect(page.locator('.tile-lookup-reason')).toHaveCount(0);
	});

	// SONA-243: one service down is not a failed lookup. The rows of the one that
	// answered are shown and work, and the panel says which sites they do not
	// cover. The reason picks the advice and the routes, as it does when the
	// whole lookup fails.
	test('FuzzySearch down still shows the Bluesky posts, and says what was not searched', async ({
		page
	}, testInfo) => {
		const notice = panel(page).locator('.lookup-partial');
		const partial = (reason: string) =>
			blueskyOnlyBody(BLUESKY_EXACT, {
				localArtists: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }],
				fuzzysearchFailure: reason
			});
		await stubLookup(page, partial('unavailable'));
		await oneDoneTile(page);
		await pill(page).click();

		// A result, not a failure: the row, the fill and the offer are all there.
		await expect(panel(page).locator('.match-row')).toHaveCount(1);
		await expect(panel(page).locator('.match-row')).toContainText('artist.example on Bluesky');
		await expect(sourceInput(page)).toHaveValue(BLUESKY_POST);
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();
		await expect(panel(page)).not.toContainText('Lookup failed');
		await expect(noticeLead(page)).toHaveText(FUZZY_PARTIAL);
		await expect(noticeRest(page)).toHaveCount(0);
		// The notice is read before the rows it is about.
		const noticeBox = await notice.boundingBox();
		const rowBox = await panel(page).locator('.match-row').boundingBox();
		if (!noticeBox || !rowBox) throw new Error('notice or row not laid out');
		expect(noticeBox.y).toBeLessThan(rowBox.y);
		await expect(panel(page).getByRole('link', { name: 'Open Settings' })).toHaveCount(0);
		await testInfo.attach('fuzzysearch-down-partial', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});

		// A rate limit says so, and keeps Try again: the limit lifts.
		await stubLookup(page, partial('rate_limited'));
		await panel(page).getByRole('button', { name: 'Try again' }).click();
		await expect(noticeLead(page)).toHaveText(FUZZY_PARTIAL);
		await expect(noticeRest(page)).toHaveText(
			'FuzzySearch is limiting how often your site can search right now. Try again in a minute.'
		);
		// Only the lead is the warning: the reason and advice are in the body style.
		const colour = (el: Element) => getComputedStyle(el).color;
		expect(await noticeRest(page).evaluate(colour)).not.toBe(
			await noticeLead(page).evaluate(colour)
		);
		expect(await noticeRest(page).evaluate(colour)).toBe(
			await panel(page).locator('.lookup-status').first().evaluate(colour)
		);
		await expect(panel(page).getByRole('button', { name: 'Try again' })).toBeVisible();
		await expect(panel(page).getByRole('link', { name: 'Open Settings' })).toHaveCount(0);

		// Try again really asks again: with both services back the notice goes,
		// and so does the retry, which a whole result has no use for.
		const base = matchedBody();
		await stubLookup(page, { ...base, matches: [...base.matches, BLUESKY_EXACT] });
		await panel(page).getByRole('button', { name: 'Try again' }).click();
		await expect(panel(page).locator('.match-row')).toHaveCount(2);
		await expect(notice).toHaveCount(0);
		await expect(panel(page).getByRole('button', { name: 'Try again' })).toHaveCount(0);
	});

	// FuzzySearch answered and refused: the key, or the file. The notice says
	// which, and Try again is gone, because a second send gets the same answer.
	// A refused key keeps the route to Settings the failed state has. A refused
	// file does not order the artist by hand: "Using Test Artist" sits below.
	for (const [reason, reasonText, settings] of [
		['key_refused', "FuzzySearch didn't accept your API key. Check the key in Settings.", true],
		['too_large', 'This file is too large for FuzzySearch. If none of these is the artist, add the artist by hand.', false],
		['invalid_image', "FuzzySearch couldn't read this file. If none of these is the artist, add the artist by hand.", false]
	] as const) {
		test(`a partial answer with FuzzySearch reason ${reason} says why and offers no retry`, async ({
			page
		}, testInfo) => {
			await stubLookup(
				page,
				blueskyOnlyBody(BLUESKY_EXACT, {
					localArtists: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }],
					fuzzysearchFailure: reason
				})
			);
			await oneDoneTile(page);
			await pill(page).click();

			await expect(panel(page).locator('.match-row')).toContainText('artist.example on Bluesky');
			await expect(noticeLead(page)).toHaveText(FUZZY_PARTIAL);
			await expect(noticeRest(page)).toHaveText(reasonText);
			await expect(footerButtons(page)).toHaveText(['Using Test Artist', 'Close']);
			await expect(panel(page).getByRole('button', { name: 'Try again' })).toHaveCount(0);
			const settingsLink = panel(page).getByRole('link', { name: 'Open Settings' });
			if (settings) {
				await expect(settingsLink).toHaveAttribute('href', '/admin/settings?tab=connections');
				await expect(settingsLink).toHaveAttribute('target', '_blank');
			} else {
				await expect(settingsLink).toHaveCount(0);
			}
			await testInfo.attach(`partial-${reason}`, {
				body: await panel(page).screenshot(),
				contentType: 'image/png'
			});
		});
	}

	// With no rows at all (FuzzySearch refused the file and Skyseek had no row to
	// show), a refused file still says to add the artist by hand, as the line
	// under the reason. A second send is refused again and no key is at fault, so
	// the footer holds Close alone: no Try again, no Open Settings.
	for (const [reason, status, lead] of [
		['too_large', 413, 'This file is too large for FuzzySearch.'],
		['invalid_image', 422, "FuzzySearch couldn't read this file."]
	] as const) {
		test(`a failed lookup with reason ${reason} says why, then to add the artist by hand`, async ({
			page
		}) => {
			await stubLookup(page, { enabled: true, error: reason, forwarded: true }, status);
			await oneDoneTile(page);
			await pill(page).click();

			await expect(panel(page).locator('.lookup-lead')).toHaveText(lead);
			await expect(panel(page).locator('.lookup-status')).toHaveText('Add the artist by hand.');
			await expect(footerButtons(page)).toHaveText(['Close']);
			await expect(panel(page).getByRole('button', { name: 'Try again' })).toHaveCount(0);
			await expect(panel(page).getByRole('link', { name: 'Open Settings' })).toHaveCount(0);
		});
	}

	// Skyseek refuses a file the way FuzzySearch does, and a second send is
	// refused again, so the FuzzySearch rows come with the notice and no retry.
	test('Skyseek refusing the file says Bluesky was not searched, and offers no retry', async ({
		page
	}) => {
		await stubLookup(page, matchedBody({ blueskySearched: false, skyseekFailure: 'too_large' }));
		await oneDoneTile(page);
		await pill(page).click();

		await expect(panel(page).locator('.match-row')).toContainText('kuttoya on FurAffinity');
		await expect(noticeLead(page)).toHaveText(
			"Skyseek didn't return results, so Sona couldn't check Bluesky."
		);
		// The reason, since nothing else says why there is no retry.
		await expect(noticeRest(page)).toHaveText('This file is too large for Skyseek.');
		await expect(footerButtons(page)).toHaveText(['Using Test Artist', 'Close']);
		await expect(panel(page).getByRole('button', { name: 'Try again' })).toHaveCount(0);
	});

	test('Skyseek down says Bluesky was not searched, over the matches that did come back', async ({
		page
	}, testInfo) => {
		await stubLookup(page, matchedBody({ blueskySearched: false }));
		await oneDoneTile(page);
		await pill(page).click();

		await expect(panel(page).locator('.match-row')).toContainText('kuttoya on FurAffinity');
		await expect(noticeLead(page)).toHaveText(
			"Skyseek didn't return results, so Sona couldn't check Bluesky."
		);
		await expect(noticeRest(page)).toHaveCount(0);
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();
		await expect(panel(page).getByRole('link', { name: 'Open Settings' })).toHaveCount(0);
		await testInfo.attach('skyseek-down-partial', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});

		await stubLookup(page, matchedBody());
		await panel(page).getByRole('button', { name: 'Try again' }).click();
		await expect(panel(page).locator('.lookup-partial')).toHaveCount(0);
		await expect(panel(page).locator('.match-row')).toHaveCount(1);
	});

	test('the edit page shows a partial answer with its notice and a retry', async ({ page }) => {
		await stubLookup(page, blueskyOnlyBody(BLUESKY_EXACT, { fuzzysearchFailure: 'unavailable' }));
		await gotoEditHydrated(page);
		await pill(page).click();

		await expect(panel(page).locator('.match-row')).toContainText('artist.example on Bluesky');
		await expect(noticeLead(page)).toHaveText(FUZZY_PARTIAL);

		await stubLookup(page, matchedBody());
		await panel(page).getByRole('button', { name: 'Try again' }).click();
		await expect(panel(page).locator('.match-row')).toContainText('kuttoya on FurAffinity');
		await expect(panel(page).locator('.lookup-partial')).toHaveCount(0);
	});

	// Try again swaps the button it sits in for the searching arm. Focus lands on
	// that arm's Cancel instead of dropping to <body>, from every state that
	// offers a retry. Cancel goes when the lookup settles, so focus moves on to
	// Close, the one control every settled arm draws.
	for (const [state, body, status] of [
		['a partial result', blueskyOnlyBody(BLUESKY_EXACT, { fuzzysearchFailure: 'unavailable' }), 200],
		['a no-match', { enabled: true, matches: [], blueskySearched: true }, 200],
		['a failed lookup', { enabled: true, error: 'unavailable', forwarded: true }, 502]
	] as const) {
		test(`Try again from ${state} moves focus to Cancel`, async ({ page }) => {
			await stubLookup(page, body, status);
			await oneDoneTile(page);
			await pill(page).click();
			const retry = panel(page).getByRole('button', { name: 'Try again' });
			await expect(retry).toBeVisible();

			const release = await deferredLookup(page, matchedBody());
			await retry.click();
			const cancel = panel(page).getByRole('button', { name: 'Cancel lookup' });
			await expect(cancel).toBeFocused();
			release();
			await expect(panel(page).locator('.match-row')).toContainText('kuttoya on FurAffinity');
			await expect(panel(page).getByRole('button', { name: 'Close' })).toBeFocused();
		});
	}

	// The edit page mounts the same panel, so a retry there settles onto Close
	// too. Focus the operator moved elsewhere while the search was out stays put.
	test('Try again on the edit page lands on Close when the lookup settles', async ({ page }) => {
		await stubLookup(page, blueskyOnlyBody(BLUESKY_EXACT, { fuzzysearchFailure: 'unavailable' }));
		await gotoEditHydrated(page);
		await pill(page).click();
		const retry = panel(page).getByRole('button', { name: 'Try again' });

		let release = await deferredLookup(page, matchedBody());
		await retry.click();
		await expect(panel(page).getByRole('button', { name: 'Cancel lookup' })).toBeFocused();
		release();
		await expect(panel(page).locator('.match-row')).toContainText('kuttoya on FurAffinity');
		await expect(panel(page).getByRole('button', { name: 'Close' })).toBeFocused();

		await stubLookup(page, blueskyOnlyBody(BLUESKY_EXACT, { fuzzysearchFailure: 'unavailable' }));
		await pill(page).click();
		await expect(noticeLead(page)).toHaveText(FUZZY_PARTIAL);
		release = await deferredLookup(page, matchedBody());
		await retry.click();
		await expect(panel(page).getByRole('button', { name: 'Cancel lookup' })).toBeFocused();
		const source = page.locator('input[name="sourcePostUrl"]');
		await source.focus();
		release();
		await expect(panel(page).locator('.match-row')).toContainText('kuttoya on FurAffinity');
		await expect(source).toBeFocused();
	});

	// Below 480px a results footer stacks its actions full width, so Close is not
	// left alone on a ragged third row. Wider, they stay on one row.
	test('a results footer stacks its actions full width on a narrow screen', async ({
		page
	}, testInfo) => {
		await stubLookup(
			page,
			blueskyOnlyBody(BLUESKY_EXACT, {
				localArtists: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }],
				fuzzysearchFailure: 'rate_limited'
			})
		);
		await page.setViewportSize({ width: 390, height: 900 });
		await oneDoneTile(page);
		await pill(page).click();
		await expect(footerButtons(page)).toHaveText(['Using Test Artist', 'Try again', 'Close']);

		const footer = await panel(page).locator('.lookup-actions').boundingBox();
		if (!footer) throw new Error('the footer has no box');
		const boxes = await footerButtons(page).evaluateAll((els) =>
			els.map((el) => {
				const r = el.getBoundingClientRect();
				return { x: r.x, y: r.y, width: r.width };
			})
		);
		for (const box of boxes) {
			expect(box.x).toBeCloseTo(footer.x, 0);
			expect(box.width).toBeCloseTo(footer.width, 0);
		}
		expect(boxes[1].y).toBeGreaterThan(boxes[0].y);
		expect(boxes[2].y).toBeGreaterThan(boxes[1].y);
		await testInfo.attach('results-footer-390', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});

		await page.setViewportSize({ width: 1280, height: 900 });
		const wide = await footerButtons(page).evaluateAll((els) =>
			els.map((el) => el.getBoundingClientRect().y)
		);
		expect(new Set(wide.map(Math.round)).size).toBe(1);
	});

	// A variant tile's result is a line on the tile, outside the panel, so the
	// tile carries the notice itself and the announcement speaks it.
	test('a variant tile says which service its result is missing', async ({ page }) => {
		await stubLookup(page, blueskyOnlyBody(BLUESKY_EXACT, { fuzzysearchFailure: 'rate_limited' }));
		await twoDoneTiles(page);

		await tileLookup(page).nth(1).click();

		await expect(page.locator('.tile-result')).toHaveText('artist.example on Bluesky · Exact match');
		// The reason and the advice ride on the same line, as the panel's notice says them.
		const pausedLine = `${FUZZY_PARTIAL} FuzzySearch is limiting how often your site can search right now. Try again in a minute.`;
		await expect(page.locator('.tile-lookup-reason')).toHaveText(pausedLine);
		// More space under the match line than the tile's 8px rhythm, so the notice
		// does not read as that line's metadata.
		const resultBox = await page.locator('.tile-result').boundingBox();
		const partialBox = await page.locator('.tile-lookup-reason').boundingBox();
		if (!resultBox || !partialBox) throw new Error('the tile lines have no box');
		expect(partialBox.y - (resultBox.y + resultBox.height)).toBeGreaterThanOrEqual(11);
		await expect(page.locator(LIVE_REGION)).toContainText('back.png: artist.example on Bluesky');
		await expect(page.locator(LIVE_REGION)).toContainText(pausedLine);
		// Still a result: the tile's button re-runs the lookup, not a failed retry.
		await expect(page.locator('.tile-lookup-failed')).toHaveCount(0);
		// No key is at fault, so there is no route to Settings.
		await expect(page.getByRole('link', { name: /Open Settings/ })).toHaveCount(0);

		// A refused key is fixed in Settings, so the tile says so and links there,
		// the way it does for a failed lookup with the same reason.
		await stubLookup(page, blueskyOnlyBody(BLUESKY_EXACT, { fuzzysearchFailure: 'key_refused' }));
		await tileLookup(page).nth(1).click();
		const refusedLine = `${FUZZY_PARTIAL} FuzzySearch didn't accept your API key. Check the key in Settings.`;
		await expect(page.locator('.tile-lookup-reason')).toHaveText(refusedLine);
		await expect(page.locator(LIVE_REGION)).toContainText(refusedLine);
		const settingsLink = page.getByRole('link', { name: /Open Settings/ });
		await expect(settingsLink).toHaveAttribute('href', '/admin/settings?tab=connections');
		await expect(settingsLink).toHaveAttribute('target', '_blank');

		await stubLookup(page, matchedBody());
		await tileLookup(page).nth(1).click();
		await expect(page.locator('.tile-result')).toHaveText('kuttoya on FurAffinity · Exact match');
		await expect(page.locator('.tile-lookup-reason')).toHaveCount(0);
	});

	// FurAffinity names one artist in the list and Bluesky names another. Neither
	// wins: the operator picks, and nothing is applied before they do.
	test('two sites naming two local artists ask which one, and apply only the pick', async ({
		page
	}, testInfo) => {
		const base = matchedBody();
		await stubLookup(page, {
			...base,
			matches: [...base.matches, BLUESKY_EXACT],
			localArtists: [
				{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist', pieces: 3 }] },
				{ matchIndex: 1, artists: [{ id: 2, name: 'Avatar Artist', pieces: 1 }] }
			]
		});
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		const before = await select.inputValue();
		await pill(page).click();

		await expect(panel(page)).toContainText('These matches point to 2 artists in your list.');
		const rows = panel(page).locator('.pick-row');
		await expect(rows).toHaveCount(2);
		await expect(rows.nth(0)).toContainText('Test Artist');
		await expect(rows.nth(0)).toContainText('via FurAffinity');
		await expect(rows.nth(1)).toContainText('Avatar Artist');
		await expect(rows.nth(1)).toContainText('via Bluesky');
		// The pick list is the question, so the different-accounts callout stays out.
		await expect(panel(page)).not.toContainText('come from different accounts');
		// Nothing chosen for the operator: no single-artist offer, and the select
		// is where it was.
		await expect(panel(page).getByRole('button', { name: /^Use (Test|Avatar) Artist$/ })).toHaveCount(0);
		await expect(panel(page).getByRole('button', { name: 'Use selected artist' })).toBeDisabled();
		await expect(select).toHaveValue(before);
		// The form is still filled from the FurAffinity post.
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await testInfo.attach('cross-source-pick', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});

		// The Bluesky one, which the removed leads-only rule would not have offered.
		await rows.nth(1).getByRole('radio').check();
		await panel(page).getByRole('button', { name: 'Use selected artist' }).click();
		await expect(panel(page).getByRole('button', { name: 'Using Avatar Artist' })).toBeVisible();
		await expect(select).toHaveValue('2');
	});

	// Two confident matches by two accounts, only one of them (or neither) in the
	// artist list. The offer is what it would be anyway; the callout says to look
	// at both posts before taking it.
	test('matches from different accounts say so, and apply nothing until the click', async ({
		page
	}, testInfo) => {
		const base = matchedBody();
		const callout = panel(page).locator('p.callout');
		const select = page.locator('select[name="artistId"]');
		// FurAffinity's poster is in the list, the Bluesky poster is somebody else.
		await stubLookup(page, {
			...base,
			matches: [...base.matches, { ...BLUESKY_EXACT, handles: ['bob.example'] }]
		});
		await oneDoneTile(page);
		const before = await select.inputValue();
		await pill(page).click();

		await expect(panel(page)).toContainText('kuttoya is already in your artist list as Test Artist.');
		await expect(callout).toHaveText(
			'These matches come from different accounts: kuttoya on FurAffinity and bob.example on Bluesky. Check both posts before you credit either one.'
		);
		await expect(select).toHaveValue(before);
		// Under the rows, above the offer it qualifies, and able to break a long
		// handle the way a result row does.
		const lastRow = await panel(page).locator('.match-row').last().boundingBox();
		const calloutBox = await callout.boundingBox();
		const outcomeBox = await panel(page).locator('p.outcome').boundingBox();
		if (!lastRow || !calloutBox || !outcomeBox) throw new Error('panel parts not laid out');
		expect(calloutBox.y).toBeGreaterThanOrEqual(lastRow.y + lastRow.height);
		expect(calloutBox.y + calloutBox.height).toBeLessThanOrEqual(outcomeBox.y);
		await expect(callout).toHaveCSS('overflow-wrap', 'anywhere');
		await testInfo.attach('different-accounts-callout', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});
		// The unknown account is a Bluesky poster, so it is never offered as a new
		// artist: "Use Test Artist" is the only offer.
		await expect(panel(page).getByRole('button', { name: /as a new artist/ })).toHaveCount(0);
		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();
		await expect(select).toHaveValue('1');

		// Neither poster is in the list: still the new-artist offer, with the callout.
		await stubLookup(page, {
			...base,
			matches: [...base.matches, { ...BLUESKY_EXACT, handles: ['bob.example'] }],
			localArtists: []
		});
		await pill(page).click();
		await expect(panel(page)).toContainText("kuttoya isn't in your artist list yet.");
		await expect(callout).toContainText('kuttoya on FurAffinity and bob.example on Bluesky');
		await expect(panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' })).toBeVisible();

		// The same person under each site's spelling of them is not a disagreement.
		await stubLookup(page, {
			...base,
			matches: [...base.matches, { ...BLUESKY_EXACT, handles: ['Kuttoya.bsky.social'] }],
			localArtists: []
		});
		await pill(page).click();
		await expect(panel(page).locator('.match-row')).toContainText(['kuttoya on FurAffinity', 'Kuttoya.bsky.social on Bluesky']);
		await expect(callout).toHaveCount(0);

		// The Bluesky row is the local artist by DID, with no handle resolved: the
		// callout names that side by the artist, and the FurAffinity poster, who
		// fills the form, is offered beside it.
		await stubLookup(page, {
			...base,
			matches: [...base.matches, { ...BLUESKY_EXACT, handles: [] }],
			localArtists: [{ matchIndex: 1, artists: [{ id: 1, name: 'Test Artist' }] }]
		});
		await pill(page).click();
		await expect(panel(page)).toContainText('This poster is already in your artist list as Test Artist.');
		await expect(callout).toHaveText(
			'These matches come from different accounts: Test Artist on Bluesky and kuttoya on FurAffinity. Check both posts before you credit either one.'
		);
		await expect(panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' })).toBeVisible();
	});

	// The reverse: the Bluesky poster is in the list and the FurAffinity poster,
	// whose post fills the form, is not. Both answers are one click away and the
	// operator picks; nothing is applied before the click.
	test('a local Bluesky poster beside an unknown FurAffinity poster offers both', async ({
		page
	}, testInfo) => {
		await page.route('**/api/artists', (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ id: 77, name: 'kuttoya' })
			});
		});
		const base = matchedBody();
		await stubLookup(page, {
			...base,
			matches: [...base.matches, { ...BLUESKY_EXACT, handles: ['bob.example'] }],
			localArtists: [{ matchIndex: 1, artists: [{ id: 1, name: 'Test Artist' }] }]
		});
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		const before = await select.inputValue();
		await pill(page).click();

		await expect(panel(page)).toContainText('bob.example is already in your artist list as Test Artist.');
		await expect(panel(page).locator('p.callout')).toHaveText(
			'These matches come from different accounts: bob.example on Bluesky and kuttoya on FurAffinity. Check both posts before you credit either one.'
		);
		const use = panel(page).getByRole('button', { name: 'Use Test Artist' });
		const addNew = panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' });
		await expect(use).toBeVisible();
		await expect(addNew).toBeVisible();
		await expect(addNew).toHaveClass(/btn-secondary/);
		// "Use" comes first, then the add offer, then Close.
		await expect(panel(page).locator('.lookup-actions button')).toHaveText([
			'Use Test Artist',
			'Add kuttoya as a new artist',
			'Close'
		]);
		await expect(select).toHaveValue(before);
		await testInfo.attach('differing-accounts-both-offers', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});

		// The add offer opens the new-artist dialog seeded with the FurAffinity
		// poster, not the Bluesky one.
		await addNew.click();
		await expect(page.locator('#new-artist-name')).toHaveValue('kuttoya');
		await expect(select).toHaveValue(before);
		await page.getByRole('button', { name: 'Create Artist' }).click();
		await expect(select).toHaveValue('77');
		// The new artist is recorded on the FurAffinity row, so the result is now
		// the pick between the two, and the add offer is gone.
		await expect(addNew).toHaveCount(0);
		await expect(panel(page)).toContainText('These matches point to 2 artists in your list.');
		expect(await page.evaluate(() => document.activeElement?.tagName ?? '')).not.toBe('BODY');
	});

	// The operator's own post mentions two accounts: the friend whose character
	// is in the piece, then the artist. Nothing says which is which, so the panel
	// asks, and the first handle is never offered as the artist by itself.
	const CREDITED_TWO = {
		...BLUESKY_EXACT,
		handles: ['friend.example', 'drawer.example'],
		creditedDids: ['did:plc:dddddddddddddddddddddddd', 'did:plc:cccccccccccccccccccccccc']
	};
	function creditedBody(drawerArtists: Array<{ id: number; name: string; pieces?: number }> = []) {
		return {
			...matchedBody(),
			matches: [CREDITED_TWO],
			localArtists: drawerArtists.length ? [{ matchIndex: 0, artists: drawerArtists }] : [],
			nameMatches: [],
			creditedAccounts: [
				{
					matchIndex: 0,
					accounts: [
						{ did: CREDITED_TWO.creditedDids[0], handle: 'friend.example', artists: [] },
						{ did: CREDITED_TWO.creditedDids[1], handle: 'drawer.example', artists: drawerArtists }
					]
				}
			]
		};
	}

	test('a post that credits two accounts asks which one made the piece, and adds the pick', async ({
		page
	}, testInfo) => {
		await page.route('**/api/artists', (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ id: 77, name: 'Drawer' })
			});
		});
		await stubLookup(page, creditedBody());
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		const before = await select.inputValue();
		await pill(page).click();

		await expect(panel(page)).toContainText(
			'friend.example, drawer.example, mentioned in your Bluesky post'
		);
		await expect(panel(page)).toContainText(
			'Your Bluesky post mentions 2 accounts. Pick the one that made this piece.'
		);
		const picks = panel(page).getByRole('radio');
		await expect(picks).toHaveCount(2);
		await expect(panel(page).locator('.pick-row')).toHaveText([
			/friend\.example\s*Not in your artist list yet/,
			/drawer\.example\s*Not in your artist list yet/
		]);
		// Nothing is picked for the operator, and nothing can be applied yet.
		await expect(panel(page).getByRole('radio', { checked: true })).toHaveCount(0);
		await expect(panel(page).getByRole('button', { name: 'Use selected artist' })).toBeDisabled();
		await expect(panel(page).getByRole('button', { name: /as a new artist/ })).toHaveCount(0);

		await picks.nth(1).check();
		const addNew = panel(page).getByRole('button', { name: 'Add drawer.example as a new artist' });
		await expect(addNew).toBeVisible();
		await testInfo.attach('credited-two-accounts-pick', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});

		// The dialog is seeded with the picked account, not the first one mentioned.
		await addNew.click();
		await expect(page.locator('#new-artist-name')).toHaveValue('drawer.example');
		await expect(select).toHaveValue(before);
		await page.getByRole('button', { name: 'Create Artist' }).click();
		await expect(select).toHaveValue('77');
		// The account is now its artist: the add offer is gone, the pick stays on
		// it, and the button says it is in use.
		await expect(addNew).toHaveCount(0);
		await expect(panel(page).getByRole('button', { name: 'Using Drawer' })).toBeVisible();
		await expect(panel(page).getByRole('radio', { checked: true })).toHaveCount(1);
		await expect(panel(page).locator('.pick-row').nth(1)).toContainText('Drawer');
		expect(await page.evaluate(() => document.activeElement?.tagName ?? '')).not.toBe('BODY');
	});

	test('a post that credits two accounts opens on the one already in the artist list', async ({
		page
	}) => {
		await stubLookup(page, creditedBody([{ id: 1, name: 'Test Artist', pieces: 3 }]));
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		const before = await select.inputValue();
		await pill(page).click();

		await expect(panel(page).locator('.pick-row').nth(1)).toContainText(
			/Test Artist\s*drawer\.example, in your artist list/
		);
		await expect(panel(page).getByRole('radio').nth(1)).toBeChecked();
		// One of the two accounts is in the artist list, so it is selected with
		// no click.
		expect(before).toBe('');
		await expect(select).toHaveValue('1');
		await expect(page.locator('#artist-lookup-tag')).toBeVisible();
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();

		// The friend can still be picked in the artist's place.
		await panel(page).getByRole('radio').nth(0).check();
		await expect(
			panel(page).getByRole('button', { name: 'Add friend.example as a new artist' })
		).toBeVisible();
	});

	// Bluesky serves the operator's own copy of a piece a few bits off, so the
	// row comes back as a possible match. The credit is still the operator's own
	// word, so the panel offers the account rather than only showing the row.
	const CREDITED_POSSIBLE = {
		...BLUESKY_EXACT,
		distance: 5,
		band: 'possible',
		handles: ['drawer.example'],
		creditedDids: ['did:plc:cccccccccccccccccccccccc']
	};

	test('a possible match on a post that credits one account offers it as a new artist', async ({
		page
	}, testInfo) => {
		await stubLookup(page, {
			...matchedBody(),
			matches: [CREDITED_POSSIBLE],
			localArtists: [],
			nameMatches: []
		});
		await oneDoneTile(page);
		await pill(page).click();

		await expect(panel(page)).toContainText('drawer.example, mentioned in your Bluesky post');
		await expect(panel(page)).toContainText('Possible match');
		const addNew = panel(page).getByRole('button', { name: 'Add drawer.example as a new artist' });
		await expect(addNew).toBeVisible();
		await testInfo.attach('credited-possible-match-offer', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});
		await addNew.click();
		await expect(page.locator('#new-artist-name')).toHaveValue('drawer.example');
	});

	const creditedKnownBody = () => ({
		...matchedBody(),
		matches: [CREDITED_POSSIBLE],
		localArtists: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }],
		nameMatches: []
	});

	// The reported case, once the account is in the artist list: the operator
	// does not click anything. The select, its tag, the panel's sentence, and
	// the button all say Sona chose the artist.
	test('a possible match on a post that credits a known artist selects that artist', async ({
		page
	}, testInfo) => {
		await stubLookup(page, creditedKnownBody());
		await oneDoneTile(page);
		// By its label: the pill beside it must not join the select's name.
		const select = page.getByRole('combobox', { name: 'Artist', exact: true });
		await expect(select).toHaveValue('');
		await pill(page).click();

		await expect(panel(page)).toContainText(
			'drawer.example is already in your artist list as Test Artist.'
		);
		await expect(select).toHaveValue('1');
		await expect(page.locator('#artist-lookup-tag')).toHaveText('From lookup');
		await expect(select).toHaveAccessibleDescription('From lookup');
		await expect(panel(page)).toContainText(
			'This is a possible match. Open the post to check that it shows this piece.'
		);
		await expect(panel(page)).toContainText(
			'Sona set the artist to Test Artist. You can change it before you save.'
		);
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();
		await testInfo.attach('credited-possible-match-artist-selected', {
			body: await page.locator('fieldset.artist-section').screenshot(),
			contentType: 'image/png'
		});

		// Changed by hand, the select is the operator's: the tag and the sentence
		// go, and the button offers the artist again.
		await select.selectOption('2');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		await expect(select).toHaveAccessibleDescription('');
		await expect(panel(page)).not.toContainText('Sona set the artist');
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toBeVisible();
	});

	// A strong match from another site fills the form, and the possible match
	// on the operator's own post is what names the artist. The check is about
	// the row behind the selection, so it still shows.
	test('the possible-match check shows when the possible row names the selected artist', async ({
		page
	}) => {
		const base = matchedBody();
		await stubLookup(page, {
			...base,
			matches: [{ ...base.matches[0], handles: ['drawer'] }, CREDITED_POSSIBLE],
			localArtists: [{ matchIndex: 1, artists: [{ id: 1, name: 'Test Artist' }] }],
			nameMatches: []
		});
		await oneDoneTile(page);
		await pill(page).click();

		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(panel(page)).toContainText(
			'This is a possible match. Open the post to check that it shows this piece.'
		);
	});

	// A possible match on somebody else's post (SONA-243). It used to show the
	// row and Close alone. It now offers the one account it names, and fills
	// nothing until the operator clicks.
	const POSSIBLE_POST = 'https://twitter.com/mossfern_art/status/1540000000000000001';
	// The endpoint builds a Twitter post URL from the row's handle, so a row by
	// another account carries that account's URL.
	const possiblePost = (handle: string) => `https://twitter.com/${handle}/status/1540000000000000001`;
	/** One Twitter row, a few bits off, by a made-up account. `artists` are the
	 * local artists that account is. */
	function possibleBody(
		handle: string,
		artists: Array<{ id: number; name: string }>,
		over: Record<string, unknown> = {}
	) {
		return matchedBody({
			matches: [
				{
					site: 'Twitter',
					siteId: '1540000000000000001',
					handles: [handle],
					distance: 5,
					band: 'possible',
					postedAt: '2022-06-21T08:00:00Z',
					rating: 'general',
					postUrl: possiblePost(handle)
				}
			],
			localArtists: artists.length ? [{ matchIndex: 0, artists }] : [],
			...over
		});
	}
	const POSSIBLE_CHECK =
		'This is a possible match. Open the post to check that it shows this piece.';
	/** Nothing on the form came from the lookup. */
	async function expectNothingFilled(page: Page) {
		await expect(page.locator('select[name="artistId"]')).toHaveValue('');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
	}

	test('a possible match by an artist in the list offers Use, and fills on the click', async ({
		page
	}, testInfo) => {
		await stubLookup(page, possibleBody('mossfern_art', [{ id: 1, name: 'Test Artist' }]));
		await oneDoneTile(page);
		await pill(page).click();

		await expect(panel(page).locator('.outcome')).toHaveText(
			'mossfern_art is already in your artist list as Test Artist.'
		);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);
		await expect(footerButtons(page)).toHaveText(['Use Test Artist', 'Close']);
		// The button carries the check, for an operator who tabs straight to it.
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toHaveAccessibleDescription(
			POSSIBLE_CHECK
		);
		// The offer is all the result did.
		await expectNothingFilled(page);
		await expect(panel(page).locator('p.lookup-status')).toHaveText([POSSIBLE_CHECK]);
		await testInfo.attach('possible-known-artist', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		// The click sets the artist as the operator's own pick, and fills the two
		// fields from that post with their tags.
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		await expect(sourceInput(page)).toHaveValue(POSSIBLE_POST);
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeFocused();
		await expect(panel(page)).toContainText(
			'Sona filled the source post URL and commissioned date from the Twitter post. You can change both before you save.'
		);
		// The click was the check the sentence asked for.
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
		await testInfo.attach('possible-known-artist-used', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});
	});

	// A Bluesky post whose handle did not resolve, by an artist saved by DID, as
	// the endpoint answers it. With no handle it can only compare the post under
	// its DID spelling, so a free post comes back unchecked, and only a clash
	// found under that spelling counts as checked.
	function didOnlyPossibleBody(over: Record<string, unknown> = {}) {
		const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
		return matchedBody({
			matches: [
				{
					site: 'Bluesky',
					siteId: `${did}/3possible`,
					handles: [],
					distance: 5,
					band: 'possible',
					postedAt: '2022-06-21T08:00:00Z',
					rating: null,
					postUrl: `https://bsky.app/profile/${did}/post/3possible`
				}
			],
			localArtists: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }],
			...over
		});
	}

	// The offer names the artist alone: there is no handle to put in the line.
	// The post is already in the gallery under its DID link, so accepting it
	// opens the clash and fills no source link.
	test('a possible Bluesky match with no handle offers the artist its DID names', async ({ page }, testInfo) => {
		await stubLookup(page, didOnlyPossibleBody({ possibleClash: sourceClash(1, 'Test Image') }));
		await oneDoneTile(page);
		await pill(page).click();

		await expect(panel(page).locator('.outcome')).toHaveText(
			'This poster is already in your artist list as Test Artist.'
		);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);
		await expect(footerButtons(page)).toHaveText(['Use Test Artist', 'Close']);
		await expectNothingFilled(page);
		await testInfo.attach('possible-did-only-artist', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();
		await expect(panel(page).locator('.lookup-eyebrow')).toHaveText('Source already in your gallery');
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
	});

	// The same post with no clash under its DID link: the endpoint could not
	// rule out a piece saved under the handle link, so the panel makes no offer.
	test('a possible Bluesky match with no handle and no clash says the gallery check missed it', async ({
		page
	}) => {
		await stubLookup(page, didOnlyPossibleBody({ possibleClashChecked: false }));
		await oneDoneTile(page);
		await pill(page).click();

		await expect(panel(page).locator('.lookup-partial-lead')).toHaveText(
			"Sona couldn't check this post against your gallery, so it can't offer the artist. Try again."
		);
		await expect(footerButtons(page)).toHaveText(['Try again', 'Close']);
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toHaveCount(0);
		await expect(panel(page).locator('.outcome')).toHaveCount(0);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
		await expectNothingFilled(page);
	});

	// The row's small print wraps between its parts on a phone. Broken inside
	// the date, it read "Posted 2022-" on one line and "06-21" on the next.
	test('the row meta never breaks inside the date', async ({ page }, testInfo) => {
		await stubLookup(page, possibleBody('mossfern_art', [{ id: 1, name: 'Test Artist' }]));
		await oneDoneTile(page);
		await pill(page).click();
		const meta = panel(page).locator('.match-meta').first();
		await expect(meta).toHaveText('Possible match · Posted 2022-06-21 · General');
		/** The distinct line tops "Posted 2022-06-21" is drawn on. */
		const dateLines = () =>
			meta.evaluate((el) => {
				const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
				for (let node = walker.nextNode(); node; node = walker.nextNode()) {
					const text = node.textContent ?? '';
					const start = text.indexOf('Posted');
					if (start === -1) continue;
					const range = document.createRange();
					range.setStart(node, start);
					range.setEnd(node, text.indexOf('2022-06-21') + '2022-06-21'.length);
					return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
				}
				return 0;
			});
		for (let width = 320; width <= 480; width += 10) {
			await page.setViewportSize({ width, height: 900 });
			expect(await dateLines(), `the date at ${width}px`).toBe(1);
		}
		await page.setViewportSize({ width: 390, height: 900 });
		await testInfo.attach('possible-row-meta-390', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});
	});

	test('a possible match by an unknown account offers it as a new artist, and fills once it is saved', async ({
		page
	}, testInfo) => {
		let creates = 0;
		await page.route('**/api/artists', (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			creates += 1;
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ id: 78, name: 'inkpaw_art' })
			});
		});
		await stubLookup(page, possibleBody('inkpaw_art', []));
		await oneDoneTile(page);
		await pill(page).click();

		await expect(panel(page).locator('.outcome')).toHaveText(
			"inkpaw_art isn't in your artist list yet."
		);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);
		await expect(footerButtons(page)).toHaveText(['Add inkpaw_art as a new artist', 'Close']);
		await expect(
			panel(page).getByRole('button', { name: 'Add inkpaw_art as a new artist' })
		).toHaveAccessibleDescription(POSSIBLE_CHECK);
		await expectNothingFilled(page);
		await testInfo.attach('possible-new-artist', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});

		const addNew = panel(page).getByRole('button', { name: 'Add inkpaw_art as a new artist' });
		await addNew.click();
		await expect(page.locator('#new-artist-name')).toHaveValue('inkpaw_art');
		// Opening the dialog is not the answer yet.
		await expect(sourceInput(page)).toHaveValue('');
		await page.getByRole('button', { name: 'Create Artist' }).click();

		await expect(page.locator('select[name="artistId"]')).toHaveValue('78');
		await expect(sourceInput(page)).toHaveValue(possiblePost('inkpaw_art'));
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveText('From lookup');
		// The offer is gone, so a second click cannot make the artist twice.
		await expect(addNew).toHaveCount(0);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
		await expect(panel(page).getByRole('button', { name: 'Using inkpaw_art' })).toBeFocused();
		expect(creates).toBe(1);
	});

	test('accepting a possible match leaves what the operator typed alone', async ({ page }) => {
		await stubLookup(page, possibleBody('mossfern_art', [{ id: 1, name: 'Test Artist' }]));
		await oneDoneTile(page);
		await dateInput(page).fill('2020-01-02');
		await page.locator('select[name="artistId"]').selectOption('2');
		await pill(page).click();
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toBeVisible();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('2');

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(dateInput(page)).toHaveValue('2020-01-02');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		await expect(sourceInput(page)).toHaveValue(POSSIBLE_POST);
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
	});

	// The endpoint checks that post against the gallery and holds the answer
	// until the offer is accepted. The source link then stays out, as on any
	// clash, and the panel offers the variant.
	test('accepting a possible match on a post already in the gallery fills no source link', async ({
		page
	}) => {
		await stubLookup(
			page,
			possibleBody('mossfern_art', [{ id: 1, name: 'Test Artist' }], {
				possibleClash: sourceClash(1, 'Test Image')
			})
		);
		await oneDoneTile(page);
		await pill(page).click();
		// Not a clash while it is only an offer.
		await expect(panel(page).locator('.lookup-eyebrow')).toHaveText('Found on 1 site');
		await expect(footerButtons(page)).toHaveText(['Use Test Artist', 'Close']);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(panel(page).locator('.lookup-eyebrow')).toHaveText('Source already in your gallery');
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		await expect(footerButtons(page)).toHaveText(['Add as a variant', 'Using Test Artist', 'Close']);
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeFocused();
	});

	test('the edit page fills no source link when it accepts a possible match on a post in the gallery', async ({
		page
	}) => {
		await stubLookup(
			page,
			possibleBody('mossfern_art', [{ id: 1, name: 'Test Artist' }], {
				possibleClash: sourceClash(1, 'Test Image')
			})
		);
		await gotoEditHydrated(page);
		await pill(page).click();
		await expect(panel(page).locator('.lookup-eyebrow')).toHaveText('Found on 1 site');
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(panel(page).locator('.lookup-eyebrow')).toHaveText('Source already in your gallery');
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
	});

	/** The accepted post's date was cleared by the lookup that offered it, before
	 * the click. The click fills the form again from that post, and the date it
	 * has none for is still one this lookup emptied: the sentence says so rather
	 * than that the date was left as it was (SONA-220). */
	async function acceptingADatelessPossibleKeepsTheDateItCleared(page: Page) {
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator('#commissioned-lookup-tag')).toBeVisible();

		const artists = [{ id: 1, name: 'Test Artist' }];
		const [row] = possibleBody('mossfern_art', artists).matches;
		await stubLookup(
			page,
			possibleBody('mossfern_art', artists, { matches: [{ ...row, postedAt: null }] })
		);
		await pill(page).click();
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		await expect(panel(page)).toContainText(
			'Sona cleared the source post URL and commissioned date the last lookup filled, because this lookup filled neither one.'
		);

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(sourceInput(page)).toHaveValue(POSSIBLE_POST);
		await expect(dateInput(page)).toHaveValue('');
		await expect(
			panel(page).locator('p.lookup-status').filter({ hasText: 'source post URL' })
		).toHaveText(
			'Sona filled the source post URL from the Twitter post and cleared the commissioned date the last lookup filled, because that post has no date. You can change the URL before you save.'
		);
		await expect(panel(page)).not.toContainText('left the commissioned date as it was');
	}

	test('accepting a possible match with no date still says the date was cleared', async ({
		page
	}) => {
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await oneDoneTile(page);
		await acceptingADatelessPossibleKeepsTheDateItCleared(page);
	});

	test('the edit page still says the date was cleared after accepting a dateless possible match', async ({
		page
	}) => {
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await gotoEditHydrated(page);
		await acceptingADatelessPossibleKeepsTheDateItCleared(page);
	});

	/** The same accept, with a date typed into the field the lookup cleared and
	 * deleted again before the click. The empty field is the operator's own from
	 * then on, so accepting the same result must not say Sona cleared it. */
	async function acceptingAfterTheOperatorEmptiedTheDate(page: Page) {
		await pill(page).click();
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		const artists = [{ id: 1, name: 'Test Artist' }];
		const [row] = possibleBody('mossfern_art', artists).matches;
		await stubLookup(
			page,
			possibleBody('mossfern_art', artists, { matches: [{ ...row, postedAt: null }] })
		);
		await pill(page).click();
		await expect(dateInput(page)).toHaveValue('');
		await expect(panel(page)).toContainText(
			'Sona cleared the source post URL and commissioned date the last lookup filled'
		);
		await dateInput(page).fill('2020-01-02');
		await dateInput(page).fill('');
		await expect(panel(page)).not.toContainText('commissioned date the last lookup filled');

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(sourceInput(page)).toHaveValue(POSSIBLE_POST);
		await expect(dateInput(page)).toHaveValue('');
		await expect(
			panel(page).locator('p.lookup-status').filter({ hasText: 'source post URL' })
		).toHaveText('Sona filled the source post URL from the Twitter post. You can change it before you save.');
		await expect(panel(page)).not.toContainText('cleared the commissioned date');
	}

	test('accepting a possible match keeps a date the operator emptied as theirs', async ({ page }) => {
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await oneDoneTile(page);
		await acceptingAfterTheOperatorEmptiedTheDate(page);
	});

	test('the edit page keeps a date the operator emptied as theirs after accepting a possible match', async ({
		page
	}) => {
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await gotoEditHydrated(page);
		await acceptingAfterTheOperatorEmptiedTheDate(page);
	});

	// The gallery read for the possible post failed, so the panel cannot offer
	// the artist. It says why rather than hiding the offer, and Try again asks
	// again.
	test('a possible match the gallery check missed says so, and Try again asks again', async ({
		page
	}, testInfo) => {
		const artists = [{ id: 1, name: 'Test Artist' }];
		await stubLookup(page, possibleBody('mossfern_art', artists, { possibleClashChecked: false }));
		await oneDoneTile(page);
		await pill(page).click();

		await expect(panel(page).locator('.lookup-partial-lead')).toHaveText(
			"Sona couldn't check this post against your gallery, so it can't offer the artist. Try again."
		);
		await expect(footerButtons(page)).toHaveText(['Try again', 'Close']);
		await expect(panel(page).locator('.outcome')).toHaveCount(0);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
		await expectNothingFilled(page);
		await testInfo.attach('possible-unchecked', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});

		await stubLookup(page, possibleBody('mossfern_art', artists));
		await panel(page).getByRole('button', { name: 'Try again' }).click();
		await expect(footerButtons(page)).toHaveText(['Use Test Artist', 'Close']);
		await expect(panel(page).locator('.lookup-partial-lead')).toHaveCount(0);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);
	});

	// The offer fills from one post. With the account's posts on two sites, the
	// check names the site of that post. Two posts on one site would leave the
	// operator unable to tell which one, so they stay a list.
	test('a possible offer names the site to check, and two posts on one site stay a list', async ({
		page
	}, testInfo) => {
		const artists = [{ id: 1, name: 'Test Artist' }];
		const twoSites = possibleBody('mossfern_art', artists);
		twoSites.matches.push({
			...twoSites.matches[0],
			site: 'FurAffinity',
			siteId: '424242',
			postUrl: 'https://www.furaffinity.net/view/424242/'
		});
		await stubLookup(page, twoSites);
		await oneDoneTile(page);
		await pill(page).click();

		const siteCheck = 'This is a possible match. Open the Twitter post to check that it shows this piece.';
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(siteCheck);
		await expect(footerButtons(page)).toHaveText(['Use Test Artist', 'Close']);
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toHaveAccessibleDescription(
			siteCheck
		);
		await testInfo.attach('possible-check-site', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});
		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();
		await expect(sourceInput(page)).toHaveValue(POSSIBLE_POST);

		const twoPosts = possibleBody('mossfern_art', artists);
		twoPosts.matches.push({
			...twoPosts.matches[0],
			siteId: '1540000000000000002',
			postUrl: 'https://twitter.com/mossfern_art/status/1540000000000000002'
		});
		await stubLookup(page, twoPosts);
		await pill(page).click();
		await expect(panel(page).locator('.match-list > li')).toHaveCount(2);
		await expect(footerButtons(page)).toHaveText(['Close']);
		await expect(panel(page).locator('.outcome')).toHaveCount(0);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
	});

	// The same loss under a clash: the click fills the date back but never the
	// URL, so the URL this lookup emptied is still said.
	test('the edit page still says the URL was cleared after accepting a possible match on a post in the gallery', async ({
		page
	}) => {
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await gotoEditHydrated(page);
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);

		await stubLookup(
			page,
			possibleBody('mossfern_art', [{ id: 1, name: 'Test Artist' }], {
				possibleClash: sourceClash(1, 'Test Image')
			})
		);
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(panel(page)).toContainText(
			'Sona cleared the source post URL and commissioned date the last lookup filled'
		);

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(panel(page).locator('.lookup-eyebrow')).toHaveText('Source already in your gallery');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		await expect(panel(page).locator('#lookup-clash-status')).toHaveText(
			'Sona filled the commissioned date and cleared the source post URL the last lookup filled. You can change the date.'
		);
	});

	test('possible matches by two different accounts stay a list, as does one beside a confident match', async ({
		page
	}) => {
		const two = possibleBody('mossfern_art', [{ id: 1, name: 'Test Artist' }]);
		two.matches.push({
			...two.matches[0],
			site: 'FurAffinity',
			siteId: '424242',
			handles: ['inkpaw_art'],
			postUrl: 'https://www.furaffinity.net/view/424242/'
		});
		await stubLookup(page, two);
		await oneDoneTile(page);
		await pill(page).click();
		await expect(panel(page).locator('.match-list > li')).toHaveCount(2);
		await expect(footerButtons(page)).toHaveText(['Close']);
		await expect(panel(page).locator('.outcome')).toHaveCount(0);
		await expectNothingFilled(page);

		// A confident row decides the result. The possible row beside it names an
		// artist in the list and still offers nobody.
		const beside = matchedBody({ localArtists: [] });
		beside.matches.push(two.matches[0]);
		beside.localArtists = [{ matchIndex: 1, artists: [{ id: 2, name: 'Avatar Artist' }] }];
		await stubLookup(page, beside);
		await pill(page).click();
		await expect(footerButtons(page)).toHaveText(['Add kuttoya as a new artist', 'Close']);
		await expect(panel(page).getByRole('button', { name: /Avatar Artist/ })).toHaveCount(0);
		// The confident footer hides the possible offer's button either way; the
		// check line is what would show if the offer were still made.
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
		await expect(page.locator('select[name="artistId"]')).toHaveValue('');
		await expect(sourceInput(page)).toHaveValue(POST_URL);
	});

	// The edit page mounts the same panel. The button sets the artist there the
	// way "Use {name}" always has, and the click fills only what is empty.
	test('the edit page offers the artist of a possible match too', async ({ page }) => {
		await stubLookup(page, possibleBody('mossfern_art', [{ id: 1, name: 'Test Artist' }]));
		await gotoEditHydrated(page);
		const select = page.locator('select[name="artistId"]');
		await expect(select).toHaveValue('2');
		await expect(sourceInput(page)).toHaveValue('');

		await pill(page).click();
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);
		await expect(footerButtons(page)).toHaveText(['Use Test Artist', 'Close']);
		// The edit page says what the click does, as it does for a confident
		// match, and the button carries that and the check.
		await expect(panel(page).locator('#lookup-artist-hint')).toHaveText('Sets the artist to Test Artist.');
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toHaveAccessibleDescription(
			`Sets the artist to Test Artist. ${POSSIBLE_CHECK}`
		);
		await expect(select).toHaveValue('2');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();
		await expect(select).toHaveValue('1');
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeFocused();
		await expect(sourceInput(page)).toHaveValue(POSSIBLE_POST);
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		// The click was the check the sentence asked for.
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
	});

	// "Add {handle} as a new artist" is the operator's word that the post shows
	// the piece, the same as "Use": the empty fields fill from that post, and the
	// seed sentence says what went into the new artist's fields.
	test('the edit page accepts a possible match when its account is added as a new artist', async ({
		page
	}) => {
		await stubLookup(page, possibleBody('inkpaw_art', []));
		await gotoEditHydrated(page);
		await pill(page).click();
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);
		await expect(footerButtons(page)).toHaveText(['Add inkpaw_art as a new artist', 'Close']);
		// Nothing filled on arrival.
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);

		await panel(page).getByRole('button', { name: 'Add inkpaw_art as a new artist' }).click();

		// The form flips to a new artist, seeded from the account.
		await expect(page.locator('select[name="artistId"]')).toHaveCount(0);
		await expect(page.locator('input[name="artistName"]')).toHaveValue('inkpaw_art');
		// The button clicked was swapped out, so focus lands on the field it seeded.
		await expect(page.locator('input[name="artistName"]')).toBeFocused();
		await expect(page.locator('#new-artist-twitter')).toHaveValue('https://twitter.com/inkpaw_art');
		await expect(page.locator('#twitter-lookup-tag')).toHaveText('From lookup');
		// And the two fields fill from the post, tagged.
		await expect(sourceInput(page)).toHaveValue(possiblePost('inkpaw_art'));
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page)).toContainText(
			"Sona filled the new artist's name and Twitter link."
		);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
	});

	// The confident 'new' outcome asks about an artist whose name matches the
	// handle, and the possible offer asks the same, with the same two buttons.
	test('a possible match whose handle names an artist in the list asks about them', async ({
		page
	}) => {
		await stubLookup(
			page,
			possibleBody('mossfern_art', [], {
				nameMatches: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }]
			})
		);
		await oneDoneTile(page);
		await pill(page).click();

		await expect(panel(page).locator('.outcome')).toHaveText(
			"mossfern_art isn't in your artist list yet."
		);
		await expect(panel(page).locator('.callout')).toHaveText(
			'mossfern_art may already be in your list as Test Artist.'
		);
		await expect(footerButtons(page)).toHaveText([
			'Use Test Artist',
			'Add as a new artist instead',
			'Close'
		]);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);
		// Both buttons accept the possible match, so both carry the check.
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toHaveAccessibleDescription(
			POSSIBLE_CHECK
		);
		await expect(
			panel(page).getByRole('button', { name: 'Add as a new artist instead' })
		).toHaveAccessibleDescription(POSSIBLE_CHECK);
		await expectNothingFilled(page);

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(sourceInput(page)).toHaveValue(POSSIBLE_POST);
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeFocused();
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
	});

	test('the edit page uses a possible name match too', async ({ page }) => {
		await stubLookup(
			page,
			possibleBody('mossfern_art', [], {
				nameMatches: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }]
			})
		);
		await gotoEditHydrated(page);
		const select = page.locator('select[name="artistId"]');
		await expect(select).toHaveValue('2');
		await pill(page).click();

		await expect(panel(page).locator('.callout')).toHaveText(
			'mossfern_art may already be in your list as Test Artist.'
		);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(select).toHaveValue('1');
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeFocused();
		await expect(sourceInput(page)).toHaveValue(POSSIBLE_POST);
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
	});

	// The pair's other button: the account is added, and the post fills the form
	// once the artist is saved, as the plain "Add {handle}" offer does.
	test('a possible name match adds the account instead when asked', async ({ page }) => {
		let creates = 0;
		await page.route('**/api/artists', (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			creates += 1;
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ id: 79, name: 'mossfern_art' })
			});
		});
		await stubLookup(
			page,
			possibleBody('mossfern_art', [], {
				nameMatches: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }]
			})
		);
		await oneDoneTile(page);
		await pill(page).click();
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);

		await panel(page).getByRole('button', { name: 'Add as a new artist instead' }).click();
		await expect(page.locator('#new-artist-name')).toHaveValue('mossfern_art');
		await page.getByRole('button', { name: 'Create Artist' }).click();

		await expect(page.locator('select[name="artistId"]')).toHaveValue('79');
		await expect(sourceInput(page)).toHaveValue(POSSIBLE_POST);
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
		expect(creates).toBe(1);
	});

	test('the edit page adds a possible name match as a new artist too', async ({ page }) => {
		await stubLookup(
			page,
			possibleBody('mossfern_art', [], {
				nameMatches: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }]
			})
		);
		await gotoEditHydrated(page);
		await pill(page).click();
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);

		await panel(page).getByRole('button', { name: 'Add as a new artist instead' }).click();

		await expect(page.locator('input[name="artistName"]')).toHaveValue('mossfern_art');
		await expect(page.locator('input[name="artistName"]')).toBeFocused();
		await expect(page.locator('#new-artist-twitter')).toHaveValue('https://twitter.com/mossfern_art');
		await expect(page.locator('#twitter-lookup-tag')).toHaveText('From lookup');
		await expect(sourceInput(page)).toHaveValue(POSSIBLE_POST);
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
	});

	// A name match on a post already in the gallery. Use turns the panel into the
	// clash panel, whose row drew no button for a name-matched artist: the one
	// clicked went, focus fell to <body>, and nothing said the artist applied.
	function possibleNameClashBody(imageId: number, title: string) {
		return possibleBody('mossfern_art', [], {
			nameMatches: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }],
			possibleClash: sourceClash(imageId, title)
		});
	}

	test('a possible name match on a post in the gallery keeps Using in the clash row', async ({
		page
	}) => {
		await stubLookup(page, possibleNameClashBody(1, 'Test Image'));
		await oneDoneTile(page);
		await pill(page).click();
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(panel(page).locator('.lookup-eyebrow')).toHaveText('Source already in your gallery');
		await expect(footerButtons(page)).toHaveText(['Add as a variant', 'Using Test Artist', 'Close']);
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeFocused();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
	});

	test('the edit page keeps Using in the clash row after a possible name match', async ({
		page
	}) => {
		await stubLookup(page, possibleNameClashBody(1, 'Test Image'));
		await gotoEditHydrated(page);
		await expect(page.locator('select[name="artistId"]')).toHaveValue('2');
		await pill(page).click();
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(panel(page).locator('.lookup-eyebrow')).toHaveText('Source already in your gallery');
		await expect(footerButtons(page)).toHaveText(['Add as a variant', 'Using Test Artist', 'Close']);
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeFocused();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);

		// Image 1 already has a variant, so its row has no variant offer, and the
		// applied button is all that stands before Close.
		await stubLookup(page, possibleNameClashBody(10, 'Lookup Edit Target'));
		await gotoEditHydrated(page, '/admin/images/1/edit');
		await pill(page).click();
		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(panel(page)).toContainText(
			"The image you're editing already has variants of its own"
		);
		await expect(footerButtons(page)).toHaveText(['Using Test Artist', 'Close']);
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeFocused();
	});

	// A confident name match under a clash still offers no Use: the clash body
	// draws no name-match callout to explain one.
	test('a confident name match under a clash offers only the variant and Close', async ({
		page
	}) => {
		await stubLookup(
			page,
			matchedBody({
				localArtists: [],
				nameMatches: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }],
				sourceClash: sourceClash(1, 'Test Image')
			})
		);
		await oneDoneTile(page);
		await pill(page).click();
		await expect(panel(page).locator('.lookup-eyebrow')).toHaveText('Source already in your gallery');
		await expect(footerButtons(page)).toHaveText(['Add as a variant', 'Close']);
	});

	test('a lookup never replaces an artist the operator already picked', async ({ page }) => {
		await stubLookup(page, creditedKnownBody());
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		await select.selectOption('2');
		await pill(page).click();

		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toBeVisible();
		await expect(select).toHaveValue('2');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		await expect(panel(page)).not.toContainText('Sona set the artist');
	});

	// A lookup-selected artist is the lookup's to take back, the way a tagged
	// field is: the next result that names nobody empties the select and says so.
	test('a later result that names no single artist takes the selected one back out', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		await pill(page).click();
		await expect(select).toHaveValue('1');
		await expect(page.locator('#artist-lookup-tag')).toHaveText('From lookup');
		// An exact match asks for no check: the possible-match sentence is only for
		// a possible one.
		await expect(panel(page)).toContainText('Sona set the artist to Test Artist.');
		await expect(panel(page)).not.toContainText('This is a possible match.');

		await stubLookup(page, matchedBody({ localArtists: [], nameMatches: [] }));
		await pill(page).click();
		await expect(select).toHaveValue('');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		await expect(panel(page)).toContainText(
			'Sona cleared the artist the last lookup selected. You can pick one before you save.'
		);
	});

	test('a later result that names another artist replaces the selected one', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		await pill(page).click();
		await expect(select).toHaveValue('1');

		await stubLookup(page, otherArtistBody());
		await pill(page).click();
		await expect(select).toHaveValue('2');
		await expect(page.locator('#artist-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page)).toContainText('Sona set the artist to Avatar Artist.');
	});

	test('a no-match after a selecting result takes the artist back out', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		await pill(page).click();
		await expect(select).toHaveValue('1');

		await stubLookup(page, { enabled: true, matches: [], blueskySearched: true });
		await pill(page).click();
		await expect(panel(page)).toContainText('Nothing matched on FurAffinity');
		await expect(select).toHaveValue('');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		// The no-match arm draws the sentence itself, since it has no status line.
		await expect(panel(page)).toContainText(
			'Sona cleared the artist the last lookup selected. You can pick one before you save.'
		);
	});

	// A failure has no answer about the artist, so the one the last result
	// selected stays, still tagged as the lookup's.
	test('a failed lookup after a selecting result leaves the artist as it was', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		await pill(page).click();
		await expect(select).toHaveValue('1');
		await expect(page.locator('#artist-lookup-tag')).toHaveText('From lookup');

		await stubLookup(page, { enabled: true, error: 'unavailable', forwarded: true }, 502);
		await pill(page).click();
		await expect(panel(page).getByRole('button', { name: 'Try again' })).toBeVisible();
		await expect(select).toHaveValue('1');
		await expect(page.locator('#artist-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page)).not.toContainText('Sona cleared the artist');
	});

	// The artist a lookup selected describes the file it read. With that file
	// gone, a leftover artist would save with the next piece unnoticed.
	test('removing the file takes the artist its lookup selected back out', async ({ page }) => {
		await stubLookup(page, creditedKnownBody());
		await twoDoneTiles(page);
		const select = page.locator('select[name="artistId"]');
		await tileLookup(page).nth(0).click();
		await expect(select).toHaveValue('1');

		await page.getByRole('button', { name: 'Remove front.png' }).click();
		await expect(select).toHaveValue('');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		await expect(panel(page)).toContainText(
			'Sona cleared the artist the last lookup selected. You can pick one before you save.'
		);
	});

	// A Bluesky row matches a local artist by DID with no handle resolved. The
	// line names only the artist, never the FurAffinity poster's handle.
	test('a local artist matched by DID alone is named with no handle from another row', async ({
		page
	}) => {
		const base = matchedBody();
		await stubLookup(page, {
			...base,
			matches: [...base.matches, { ...BLUESKY_EXACT, handles: [] }],
			localArtists: [{ matchIndex: 1, artists: [{ id: 1, name: 'Test Artist' }] }]
		});
		await oneDoneTile(page);
		await pill(page).click();

		await expect(panel(page)).toContainText(
			'This poster is already in your artist list as Test Artist.'
		);
		await expect(panel(page)).not.toContainText('kuttoya is already in your artist list');
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toBeVisible();
	});

	test('editing a tagged field drops its tag', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		await pill(page).click();
		await expect(page.locator('#commissioned-lookup-tag')).toBeVisible();

		// The status line names the fields still attributable to the lookup, so it
		// says both until one of them is typed over.
		await expect(panel(page)).toContainText(
			'Sona filled the source post URL and commissioned date'
		);

		await page.fill('input[name="commissionedAt"]', '2026-05-06');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		await expect(page.locator('input[name="commissionedAt"]')).not.toHaveAttribute(
			'aria-describedby',
			'commissioned-lookup-tag'
		);
		// The tag goes, the hint stays described.
		await expect(page.locator('input[name="commissionedAt"]')).toHaveAccessibleDescription(
			/Any date that's meaningful to you works here/
		);
		// The other field's tag is untouched, and so is its half of the line. The
		// edited date is neither claimed nor called untouched: "left the commissioned
		// date as it was" would be a false claim about a date Sona filled itself.
		await expect(page.locator('#source-lookup-tag')).toBeVisible();
		await expect(panel(page)).toContainText(
			'Sona filled the source post URL from the FurAffinity post. You can change it before you save.'
		);
		await expect(panel(page)).not.toContainText('left the commissioned date as it was');

		// Typing over the second filled field leaves nothing attributable, so the
		// line goes away rather than claiming a field the operator now owns.
		await page.fill('input[name="sourcePostUrl"]', 'https://example.com/mine');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(panel(page)).not.toContainText('Sona filled the source post URL');
	});

	test('Use artist applies it, and changing the select by hand reverts the button', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		await pill(page).click();
		// The result selects the artist itself. Emptied by hand, the select is the
		// operator's and the button is theirs to click.
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await page.selectOption('select[name="artistId"]', '');

		const use = panel(page).getByRole('button', { name: 'Use Test Artist' });
		await expect(use).toBeVisible();
		await use.click();

		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();
		// The swap destroys the button that was just clicked, so without a landing
		// spot focus falls to <body> and the next Tab restarts at the top (2.4.3).
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeFocused();

		// Back to the empty option: the panel stops claiming its artist is in use.
		await page.selectOption('select[name="artistId"]', '');
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toBeVisible();
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toHaveCount(0);
	});

	// The artist options are a page-load snapshot too. An artist created in
	// another tab since then comes back as a candidate the select has no option
	// for, so Use said "Using {name}" over an empty select and `required` refused
	// the save the operator was told had been set up.
	test('Use holds an artist the upload page never loaded an option for', async ({ page }) => {
		await stubLookup(
			page,
			matchedBody({
				localArtists: [{ matchIndex: 0, artists: [{ id: 987, name: 'Made In Another Tab' }] }]
			})
		);
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		await expect(select.locator('option[value="987"]')).toHaveCount(0);

		await pill(page).click();
		// Selected with no click, and the option is carried in for that too.
		await expect(select).toHaveValue('987');
		await expect(select.locator('option[value="987"]')).toHaveText('Made In Another Tab');
		// The click does the same, and makes the artist the operator's own.
		await select.selectOption('');
		await panel(page).getByRole('button', { name: 'Use Made In Another Tab' }).click();

		await expect(select).toHaveValue('987');
		await expect(select.locator('option[value="987"]')).toHaveCount(1);

		// And it stays. A carried clash parent belongs to the lookup that found it
		// and goes when the next result does not name it, but an artist is a global
		// record: once this page knows it exists it is in the list, and a second
		// lookup must not take the operator's chosen artist away.
		await stubLookup(page, matchedBody());
		await pill(page).click();
		await expect(panel(page)).toContainText('kuttoya');
		await expect(select.locator('option[value="987"]')).toHaveCount(1);
		await expect(select).toHaveValue('987');
	});

	// The clash row renders the same Use button from the same snippet, so it
	// destroys its own button too. The landing spot lives in the panel rather
	// than in either page, which is what makes both rows behave the same.
	// The select holds the operator's own pick here, which a lookup never
	// replaces, so the button is still the way to take the artist the post names.
	test('Use under a clash lands focus on the applied button too', async ({ page }) => {
		await stubLookup(page, matchedBody({ sourceClash: sourceClash(1, 'Test Image') }));
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		await select.selectOption('2');
		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		// The clash row's own action is there, so this is the clash branch and not
		// the plain "existing artist" one.
		await expect(panel(page).getByRole('button', { name: 'Add as a variant' })).toBeVisible();
		await expect(select).toHaveValue('2');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(select).toHaveValue('1');
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeFocused();
	});

	// The panel for a post that is already the source of a piece (SONA-243). The
	// piece and the post are one list, the piece's title is the link that opens
	// it, one short line says what to do, and the artist the post names is
	// selected like on any other result, so the row is the variant offer and
	// Close.
	test('a clash selects the artist and offers the variant and Close', async ({ page }, testInfo) => {
		await stubLookup(
			page,
			matchedBody({
				sourceClash: {
					...sourceClash(1, 'Test Image'),
					variantCount: 2,
					// A grey square, so the screenshot shows the thumbnail's slot filled.
					thumbnailUrl:
						"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='%23888'/%3E%3C/svg%3E"
				}
			})
		);
		await oneDoneTile(page);
		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(panel(page).locator('.lookup-eyebrow')).toHaveText('Source already in your gallery');

		// The artist: selected with no click, tagged, and said so by the panel,
		// in the one status line a clash draws.
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(page.locator('#artist-lookup-tag')).toHaveText('From lookup');
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(panel(page).locator('p.lookup-status')).toHaveText([
			'Sona set the artist to Test Artist and filled the commissioned date. You can change both.'
		]);
		// So the row has nothing left to apply: the variant offer, then Close.
		await expect(footerButtons(page)).toHaveText(['Add as a variant', 'Close']);
		await expect(panel(page).getByRole('button', { name: /Test Artist/ })).toHaveCount(0);

		// The piece's title opens the piece, in a new tab, and says so in its name.
		const title = panel(page).getByRole('link', { name: 'Test Image' });
		await expect(title).toHaveAttribute('href', '/admin/images/1/edit');
		await expect(title).toHaveAttribute('target', '_blank');
		await expect(title).toHaveAttribute('rel', 'noopener noreferrer');
		await expect(title).toHaveAccessibleName('Test Image (opens in a new tab)');
		await expect(title.locator('svg')).toHaveAttribute('aria-hidden', 'true');
		// It replaced the action row's own link to the piece.
		await expect(panel(page).getByRole('link', { name: /^Open / })).toHaveCount(0);
		// The piece comes first, in the same list as the post, with its variants
		// counted on its own line.
		const rows = panel(page).locator('.match-list > li');
		await expect(rows).toHaveCount(2);
		await expect(rows.nth(0)).toContainText('Test Image');
		// A screen reader hears which row is the piece and which is the post.
		await expect(rows.nth(0)).toContainText('In your gallery: Test Image');
		await expect(rows.nth(0).locator('.match-meta')).toHaveText(
			'Test Artist · 1200 × 900 · 2 variants'
		);
		await expect(rows.nth(1)).toContainText('kuttoya on FurAffinity');

		// One short instruction, and the title printed once, as the link.
		await expect(panel(page).locator('.lookup-lead')).toHaveText(
			'If this is a new version, add it as a variant.'
		);
		await expect(panel(page).getByText('Test Image')).toHaveCount(1);
		await expect(panel(page)).not.toContainText('already the source of');
		await expect(panel(page)).not.toContainText('Uploaded');

		// One leading column: the title and the handle start on the same edge.
		const left = async (selector: string) => {
			const box = await panel(page).locator(selector).boundingBox();
			if (!box) throw new Error(`${selector} has no box`);
			return box.x;
		};
		expect(Math.abs((await left('.clash-title')) - (await left('.match-who')))).toBeLessThanOrEqual(1);
		await testInfo.attach('clash-panel', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});

		// At the narrowest phone width the row still fits: "View post" stays inside
		// the panel and the page does not scroll sideways.
		await page.setViewportSize({ width: 320, height: 900 });
		expect(Math.abs((await left('.clash-title')) - (await left('.match-who')))).toBeLessThanOrEqual(1);
		const panelBox = await panel(page).boundingBox();
		const linkBox = await panel(page).locator('.match-link').boundingBox();
		if (!panelBox || !linkBox) throw new Error('the panel or its View post link has no box');
		expect(linkBox.x + linkBox.width).toBeLessThanOrEqual(panelBox.x + panelBox.width + 1);
		const overflow = await page.evaluate(() => {
			const el = document.scrollingElement;
			return el ? el.scrollWidth - el.clientWidth : 0;
		});
		expect(overflow).toBeLessThanOrEqual(0);
		await testInfo.attach('clash-panel-320', {
			body: await panel(page).screenshot(),
			contentType: 'image/png'
		});
	});

	// Which post is already a source has to be readable from the panel: the
	// FurAffinity post sits with the piece, and the Twitter post the same search
	// found goes under its own label instead of a third row in one list.
	test('a clash keeps the gallery post with the piece and labels the other posts', async ({
		page
	}, testInfo) => {
		const body = matchedBody({ sourceClash: sourceClash(1, 'Test Image') });
		body.matches.push({
			site: 'Twitter',
			siteId: '4242',
			handles: ['kuttoya'],
			distance: 2,
			band: 'strong',
			postedAt: '2026-03-05T10:00:00Z',
			rating: 'general',
			postUrl: 'https://twitter.com/kuttoya/status/4242'
		});
		await stubLookup(page, body);
		await oneDoneTile(page);
		await pill(page).click();
		await expect(panel(page).locator('.lookup-eyebrow')).toHaveText('Source already in your gallery');

		const groups = panel(page).locator('ul.match-list');
		await expect(groups).toHaveCount(2);
		const first = groups.nth(0).locator(':scope > li');
		await expect(first).toHaveCount(2);
		await expect(first.nth(0)).toContainText('In your gallery: Test Image');
		await expect(first.nth(1)).toContainText('kuttoya on FurAffinity');

		const others = panel(page).getByRole('list', { name: 'Other matches' });
		await expect(others).toBeVisible();
		await expect(others.locator(':scope > li')).toHaveCount(1);
		await expect(others).toContainText('kuttoya on Twitter');
		await expect(others.getByRole('link', { name: /View post/ })).toHaveAttribute(
			'href',
			'https://twitter.com/kuttoya/status/4242'
		);
		// Written to the output folder, so a passing run keeps it to look at.
		const shot = testInfo.outputPath('clash-other-matches.png');
		await panel(page).screenshot({ path: shot });
		await testInfo.attach('clash-other-matches', { path: shot, contentType: 'image/png' });

		// Without a clash the same two posts are one list with no label.
		await stubLookup(page, { ...body, sourceClash: null });
		await panel(page).getByRole('button', { name: 'Close' }).click();
		await pill(page).click();
		await expect(panel(page).locator('.lookup-eyebrow')).not.toHaveText('Source already in your gallery');
		await expect(panel(page).locator('ul.match-list')).toHaveCount(1);
		await expect(panel(page).locator('ul.match-list > li')).toHaveCount(2);
		await expect(panel(page).getByText('Other matches')).toHaveCount(0);
	});

	// The edit page never sets the artist itself, so under a clash the click is
	// still the operator's and the button stays.
	test('the edit page still offers Use under a clash', async ({ page }) => {
		await stubLookup(page, matchedBody({ sourceClash: sourceClash(1, 'Test Image') }));
		await gotoEditHydrated(page);
		const select = page.locator('select[name="artistId"]');
		await expect(select).toHaveValue('2');

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(select).toHaveValue('2');
		await expect(footerButtons(page)).toHaveText(['Add as a variant', 'Use Test Artist', 'Close']);
		await expect(
			panel(page).getByRole('link', { name: 'Test Image (opens in a new tab)', exact: true })
		).toHaveAttribute('href', '/admin/images/1/edit');
	});

	// The third row that applies an artist: the handle is in nobody's list, but
	// an artist already carries that name. It rendered its own Use button, so it
	// never swapped to "Using" and looked like the click did nothing.
	test('a name match swaps to Using and keeps focus, like the other rows', async ({ page }) => {
		await stubLookup(
			page,
			matchedBody({
				localArtists: [],
				nameMatches: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }]
			})
		);
		await oneDoneTile(page);
		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		// The 'new' outcome's other action, so this is the name-match row.
		await expect(
			panel(page).getByRole('button', { name: 'Add as a new artist instead' })
		).toBeVisible();

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();

		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeFocused();
	});

	test('the rating shows beside NSFW without touching the checkbox', async ({ page }) => {
		await stubLookup(
			page,
			matchedBody({
				matches: [
					{
						site: 'FurAffinity',
						siteId: '12345',
						handles: ['kuttoya'],
						distance: 0,
						band: 'exact',
						postedAt: null,
						rating: 'adult',
						postUrl: POST_URL
					}
				]
			})
		);
		await oneDoneTile(page);
		const nsfw = page.locator('input[name="nsfw"]');
		await expect(nsfw).not.toBeChecked();

		await pill(page).click();

		const tag = page.locator('#shared-rating-tag');
		await expect(tag).toHaveText('Rated Adult on FurAffinity');
		await expect(nsfw).not.toBeChecked();
		await expect(nsfw).toHaveAttribute('aria-describedby', 'shared-rating-tag');
		// The pill is a sibling, so clicking it must not toggle the box.
		await tag.click();
		await expect(nsfw).not.toBeChecked();
	});

	// ---- Both rating pills at once (SONA-156 + SONA-220) --------------------
	// The merge put two classifiers beside ONE checkbox, and nothing here or in
	// tag-suggestions.spec.ts had ever drawn them together: that spec's server
	// holds no FuzzySearch key, so the lookup pill is not even on its page.
	// These run here, where the key is saved, with the suggestion endpoint
	// stubbed the same way it is over there.

	test('both rating pills sit beside the one NSFW box, and neither ticks it', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await stubSuggestions(page, 200, THREE_TAG_SUGGESTION);
		await oneDoneTile(page);
		const nsfw = page.locator('input[name="nsfw"]');

		// The lookup fills the source field with the post it matched, which is what
		// lets the suggestion run on the same piece without anything being typed.
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await expect(page.locator('#shared-rating-tag')).toHaveText('Rated Adult on Twitter');

		await expect(suggestPill(page)).toHaveAttribute('aria-disabled', 'false');
		await suggestPill(page).click();
		await expect(page.locator('#tags-rating')).toHaveText('Rated explicit by entail.dev.');

		// Both on screen, and the box points at BOTH of them: pinned to one id, the
		// describedby silently drops whichever classifier ran second.
		await expect(page.locator('#shared-rating-tag')).toBeVisible();
		const described = (await nsfw.getAttribute('aria-describedby'))?.split(' ') ?? [];
		expect(described).toContain('shared-rating-tag');
		expect(described).toContain('tags-rating');
		await expect(nsfw).toHaveAccessibleDescription(/Rated Adult on Twitter/);
		await expect(nsfw).toHaveAccessibleDescription(/Rated explicit by entail.dev/);
		// Two guesses about the artwork, still no decision about the gallery.
		await expect(nsfw).not.toBeChecked();

		// On a phone the row wraps, and everything that wraps lines up under the
		// label text rather than under the checkbox. Read as the indent rather than
		// as two boxes: the pill can now shrink its own text, so which line it
		// lands on depends on how long the site list is, while the indent that
		// decides where it lands when it wraps is the same either way. The
		// suggestion's note and button already had it; the lookup's pill did not.
		await page.setViewportSize({ width: 390, height: 900 });
		await expect(page.locator('#shared-rating-tag')).toHaveCSS('margin-left', '24px');
		await expect(page.locator('#tags-rating')).toHaveCSS('margin-left', '24px');
		await expect(page.getByRole('button', { name: 'Mark it NSFW' })).toHaveCSS(
			'margin-left',
			'24px'
		);
		// Whatever did wrap shares one left edge with the rest of the wrapped row.
		const rowTop = (await page.locator('.tag-check-row .checkbox-label').boundingBox())?.y ?? 0;
		const wrapped: number[] = [];
		for (const id of ['#shared-rating-tag', '#tags-rating']) {
			const box = await page.locator(id).boundingBox();
			if (!box) throw new Error(`${id} has no box`);
			if (box.y > rowTop) wrapped.push(box.x);
		}
		expect(wrapped.length).toBeGreaterThan(0);
		for (const x of wrapped) expect(Math.abs(x - wrapped[0])).toBeLessThanOrEqual(1);

		// And on the narrowest phone the long pill wraps its own text rather than
		// pushing the document sideways.
		await page.setViewportSize({ width: 320, height: 900 });
		await expect(page.locator('#shared-rating-tag')).toBeVisible();
		const overflow = await page.evaluate(() => {
			const el = document.scrollingElement;
			return el ? el.scrollWidth - el.clientWidth : 0;
		});
		expect(overflow).toBeLessThanOrEqual(0);
	});

	test('the edit page draws both pills on one row too', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await stubSuggestions(page, 200, THREE_TAG_SUGGESTION);
		// 1280 first: what the operator is most likely on, and the width the two
		// forms disagreed at.
		await page.setViewportSize({ width: 1280, height: 900 });
		await gotoEditHydrated(page);
		const nsfw = page.locator('input[name="nsfw"]');

		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await expect(page.locator('#lookup-rating-tag')).toHaveText('Rated Adult on Twitter');

		await expect(suggestPill(page)).toHaveAttribute('aria-disabled', 'false');
		await suggestPill(page).click();
		await expect(page.locator('#tags-rating')).toHaveText('Rated explicit by entail.dev.');

		const described = (await nsfw.getAttribute('aria-describedby'))?.split(' ') ?? [];
		expect(described).toContain('lookup-rating-tag');
		expect(described).toContain('tags-rating');
		await expect(nsfw).toHaveAccessibleDescription(/Rated Adult on Twitter/);
		await expect(nsfw).toHaveAccessibleDescription(/Rated explicit by entail.dev/);
		await expect(nsfw).not.toBeChecked();

		// All four items hold one row at this width. They want about 606px in a
		// 600px column, and flex breaks a line on content size however shrinkable
		// an item is, so "Mark it NSFW" used to drop to a row of its own here while
		// the upload form, 800px wide, kept it inline. The two pills give up the
		// difference instead and wrap their own text (SONA-220).
		await expect(page.locator('#lookup-rating-tag')).toBeVisible();
		await expect(page.locator('#tags-rating')).toBeVisible();
		// Every width below is measured in the theme's own face, so wait for the
		// self-hosted JetBrains Mono to load before reading a box (SONA-181).
		await page.evaluate(() => document.fonts.ready);
		// And say so if it did not: fonts.ready resolves on a failed fetch too, and
		// a missing face would otherwise fail below as an unexplained wrap. load()
		// returns the faces that matched, so a declaration that went missing
		// returns none; check() would say true for a fallback.
		const faces = await page.evaluate(async () =>
			(await document.fonts.load('11px "JetBrains Mono"')).map((face) => face.status)
		);
		expect(faces, 'no loaded JetBrains Mono face matched the pills').toContain('loaded');
		// Compared by centre, not by top: the row centres its items, and the button
		// is 36px tall beside an 18px label, so equal tops would be the wrong test
		// for "same row" — they were never equal, even before the button wrapped.
		const centre = async (selector: string) => {
			const box = await page.locator(selector).boundingBox();
			if (!box) throw new Error(`${selector} has no box`);
			return box.y + box.height / 2;
		};
		const labelCentre = await centre('.tag-check-row .checkbox-label');
		for (const selector of [
			'#lookup-rating-tag',
			'#tags-rating',
			'.tag-check-row .btn'
		]) {
			expect(Math.abs((await centre(selector)) - labelCentre)).toBeLessThanOrEqual(1);
		}
		await expect(page.locator('.tag-check-row .btn')).toHaveText('Mark it NSFW');
		// One line each, not just one row. The note wrapped "entail.dev." onto a
		// second line for an 8px shortfall, which the row's own gap pays for: three
		// gaps at 4px instead of 8px buys back 12px (SONA-220).
		// Measured against the space each item got, not a fixed height: Chromium
		// positions glyphs at subpixel offsets on macOS but rounds every advance to
		// a whole pixel on Linux at 1x, so the same text is about 6% wider on the
		// CI runner and the 600px column has a few pixels of slack. A pill that
		// wraps because the column is too narrow for its platform's text is not
		// what this test is about; a pill that wraps with room to spare is.
		const button = await page.locator('.tag-check-row .btn').boundingBox();
		if (!button) throw new Error('the button has no box');
		expect(button.height).toBeLessThan(44);
		// The row's items all want a width on one line; the sum, plus the gaps, is
		// what the row would need to hold every item unwrapped. Each item's want is
		// read from a nowrap clone at max-content, because a wrapped element's own
		// scrollWidth reports the width it was given, not the width it needs.
		const fit = await page.locator('.tag-check-row').evaluate((row) => {
			const items = Array.from(row.children).filter(
				(el): el is HTMLElement => el instanceof HTMLElement
			);
			const wants = items.map((el) => {
				const probe = el.cloneNode(true) as HTMLElement;
				probe.style.position = 'absolute';
				probe.style.width = 'max-content';
				probe.style.whiteSpace = 'nowrap';
				row.appendChild(probe);
				const style = getComputedStyle(probe);
				const width =
					probe.getBoundingClientRect().width +
					parseFloat(style.marginLeft) +
					parseFloat(style.marginRight);
				probe.remove();
				return width;
			});
			const gap = parseFloat(getComputedStyle(row).columnGap) * (items.length - 1);
			return { need: wants.reduce((a, b) => a + b, 0) + gap, have: row.clientWidth };
		});
		expect(fit.have).toBeGreaterThan(0);
		// The row could hold every item on one line, so a wrapped pill is a real
		// defect. When it could not (Linux at 1x, or a longer locale), the wrap is
		// the platform's text, not the layout's fault, and the height is not judged.
		if (fit.need <= fit.have) {
			for (const selector of ['#tags-rating', '#lookup-rating-tag']) {
				const box = await page.locator(selector).boundingBox();
				if (!box) throw new Error(`${selector} has no box`);
				expect(box.height).toBeLessThan(24);
			}
		}
		await expect(page.locator('.tag-check-row')).toHaveCSS('gap', '4px');
		// The 4px is between the two rating items, which report the same kind of
		// thing. The action after them takes some of that separation back, and all
		// four still hold one line each — 8px here wrapped the note.
		await expect(page.locator('.tag-check-row .btn')).toHaveCSS('margin-left', '4px');
		const wideNote = await page.locator('#tags-rating').boundingBox();
		const wideButton = await page.locator('.tag-check-row .btn').boundingBox();
		if (!wideNote || !wideButton) throw new Error('the wide row has no box');
		expect(wideButton.x - (wideNote.x + wideNote.width)).toBeGreaterThanOrEqual(7);
		// And the phone is untouched by that: shrinking the pills is a rule for the
		// wide row only, so at 320 the row still wraps whole items, each onto its
		// own line under the label text rather than under the checkbox.
		await page.setViewportSize({ width: 320, height: 900 });
		const label = await page.locator('.tag-check-row .checkbox-label').boundingBox();
		if (!label) throw new Error('the checkbox label has no box');
		for (const selector of [
			'#lookup-rating-tag',
			'#tags-rating',
			'.tag-check-row .btn'
		]) {
			const box = await page.locator(selector).boundingBox();
			if (!box) throw new Error(`${selector} has no box`);
			expect(box.y).toBeGreaterThan(label.y);
			expect(box.x).toBeCloseTo(label.x + 24, 0);
		}
		// Wrapped rather than pushed: the page still does not scroll sideways.
		const overflow = await page.evaluate(() => {
			const el = document.scrollingElement;
			return el ? el.scrollWidth - el.clientWidth : 0;
		});
		expect(overflow).toBeLessThanOrEqual(0);

		// 900px: the layout is still two columns here, so this form's column is
		// 284px — far narrower than the window. That is the range the row's
		// wrapping has to be keyed to. A viewport-keyed shrink rule let both
		// rating items collapse to about one character per line in that column.
		await page.setViewportSize({ width: 900, height: 900 });
		for (const selector of ['#lookup-rating-tag', '#tags-rating']) {
			const box = await page.locator(selector).boundingBox();
			if (!box) throw new Error(`${selector} has no box`);
			// One line is 18px for the pill and 16px for the note, and each extra
			// line adds about the same again, so 60px is inside three lines. The
			// shattered state measured 88px and taller.
			expect(box.height).toBeLessThanOrEqual(60);
			// And no item is squeezed under its floor, which is what shattered the
			// text in the first place.
			expect(box.width).toBeGreaterThanOrEqual(60);
		}
		const narrowOverflow = await page.evaluate(() => {
			const el = document.scrollingElement;
			return el ? el.scrollWidth - el.clientWidth : 0;
		});
		expect(narrowOverflow).toBeLessThanOrEqual(0);

		// 1024: a wide window whose column is still under 560px. Wrapping put the
		// 24px indent on items that had not wrapped, so the row read as inline with
		// 32px gaps between its items. Stacked, every item that carries the indent
		// is on a line of its own and they share one left edge.
		await page.setViewportSize({ width: 1024, height: 900 });
		const pillBox = await page.locator('#lookup-rating-tag').boundingBox();
		const noteBox = await page.locator('#tags-rating').boundingBox();
		const buttonBox = await page.locator('.tag-check-row .btn').boundingBox();
		if (!pillBox || !noteBox || !buttonBox) throw new Error('the stacked row has no box');
		expect(buttonBox.x).toBeCloseTo(pillBox.x, 0);
		expect(noteBox.x).toBeCloseTo(pillBox.x, 0);
		// Stacked, not inline: each one sits below the one before it.
		expect(noteBox.y).toBeGreaterThan(pillBox.y);
		expect(buttonBox.y).toBeGreaterThan(noteBox.y);
	});

	// ---- The Source Post URL field's own two descriptions --------------------
	// That field can be described twice at once as well: the suggestion control's
	// hint refusing the link it holds (SONA-220) and the "From lookup" tag on the
	// value a lookup wrote into it (SONA-156). Neither spec had ever put both
	// there, so the join could have dropped one and stayed green.

	/** Lookup first so the source URL is filled AND tagged, then a refused
	 * suggestion on that same URL so the hint points at the field too. The other
	 * order pins nothing: a refusal leaves the operator's own URL in the field,
	 * which the lookup then declines to overwrite, so no tag is ever added. */
	async function bothSourceDescriptions(page: Page) {
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');

		await expect(suggestPill(page)).toHaveAttribute('aria-disabled', 'false');
		await suggestPill(page).click();
		await expect(page.locator('#tags-hint')).toHaveText(
			"Sona can't look up this link. Check the source post URL."
		);

		// Both ids, space-separated, in one attribute — and both still resolve to
		// something on the page, which is what an id in describedby is worth.
		await expect(sourceInput(page)).toHaveAttribute(
			'aria-describedby',
			'tags-hint source-lookup-tag'
		);
		await expect(page.locator('#tags-hint')).toBeVisible();
		await expect(page.locator('#source-lookup-tag')).toBeVisible();
		// Read as one description rather than as two ids, the way a screen reader
		// would announce it on focus.
		await expect(sourceInput(page)).toHaveAccessibleDescription(
			/Sona can't look up this link[\s\S]*From lookup/
		);
	}

	test('the source URL field carries the refusal and the lookup tag at once', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await stubSuggestions(page, 422, { error: 'unsupported_source' });
		await oneDoneTile(page);
		await bothSourceDescriptions(page);
	});

	test('the edit page joins the same two descriptions on that field', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await stubSuggestions(page, 422, { error: 'unsupported_source' });
		await gotoEditHydrated(page);
		await bothSourceDescriptions(page);
	});

	/** A repeat lookup on the SAME post, then one that fails outright. Neither is
	 * a reason to disturb the source URL field, and the suggestion standing on it
	 * survives both. The source URL used to be blanked the moment the second
	 * lookup started and refilled only when it came back, so the control saw the
	 * post change and threw away chips the operator was still choosing from. */
	async function chipsSurviveARepeatLookup(page: Page) {
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await suggestPill(page).click();
		await expect(page.locator('.tag-chip')).toHaveCount(3);

		await pill(page).click();
		await expect(panel(page)).toContainText('kuttoya');
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await expect(page.locator('.tag-chip')).toHaveCount(3);
		await expect(page.locator('#tags-rating')).toHaveText('Rated explicit by entail.dev.');

		// And a lookup that fails outright leaves the field as it was, rather than
		// emptying it with nothing to put back.
		await stubLookup(page, { enabled: true, error: 'rate_limited', forwarded: true }, 429);
		await pill(page).click();
		await expect(panel(page)).toContainText(
			'FuzzySearch is limiting how often your site can search right now.'
		);
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator('.tag-chip')).toHaveCount(3);

		// Nothing was ever set aside, so nothing said it was. The control announces
		// that only when the post under it really changes, and neither a repeat of
		// the same post nor a failed lookup is that.
		await expect(page.locator('#tags-status')).not.toContainText('set that lookup aside');
	}

	test('a second lookup that lands on the same post keeps the suggested chips', async ({
		page
	}) => {
		await stubLookup(page, xMatchBody());
		await stubSuggestions(page, 200, THREE_TAG_SUGGESTION);
		await oneDoneTile(page);
		await chipsSurviveARepeatLookup(page);
	});

	/** The other half of the same rule: keeping the field through the round trip
	 * must not turn into keeping a URL the new result disagrees with. The
	 * replacement happens when the result lands, and the suggestion about the old
	 * post goes then — not at the click, and not never. */
	async function aRepeatLookupElsewhereReplacesTheURL(page: Page) {
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await suggestPill(page).click();
		await expect(page.locator('.tag-chip')).toHaveCount(3);

		await stubLookup(page, xMatchBody(SECOND_POST));
		await pill(page).click();

		await expect(sourceInput(page)).toHaveValue(X_POST_2);
		await expect(dateInput(page)).toHaveValue('2026-03-05');
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		// The suggestion was about the old post, so it goes with it — and says so.
		await expect(page.locator('.tag-chip')).toHaveCount(0);
		await expect(page.locator('#tags-rating')).toHaveCount(0);
		await expect(page.locator('#tags-status')).toHaveText(
			'The source post URL changed, so Sona set that lookup aside.'
		);
	}

	test('a second lookup that lands elsewhere replaces the URL, and the chips go with it', async ({
		page
	}) => {
		await stubLookup(page, xMatchBody());
		await stubSuggestions(page, 200, THREE_TAG_SUGGESTION);
		await oneDoneTile(page);
		await aRepeatLookupElsewhereReplacesTheURL(page);
	});

	test('the edit page replaces the URL when the repeat lookup lands elsewhere', async ({
		page
	}) => {
		await stubLookup(page, xMatchBody());
		await stubSuggestions(page, 200, THREE_TAG_SUGGESTION);
		await gotoEditHydrated(page);
		await aRepeatLookupElsewhereReplacesTheURL(page);
	});

	// The click-time reset was narrowed so a repeat lookup keeps the field it is
	// about to refill. Moving the PARENT is a different question with the same
	// shape, and it keeps the full reset: the shared fields describe whichever
	// tile is parent now, so a URL filled from the old parent's post must not
	// survive under the new one still wearing "From lookup".
	test('moving the parent still clears what the last lookup filled', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await twoDoneTiles(page);

		// In a set the lookup is per tile, and the first tile is the parent.
		await tileLookup(page).first().click();
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// The second tile has no result of its own, so there is nothing to
		// re-derive and the fields go back to empty rather than keeping the first
		// tile's post.
		await page.getByRole('radio', { name: 'Parent: back.png' }).check();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		// And it says so. The new parent has no result, so the panel's idle arm is
		// what carries the sentence for the two fields that just emptied under the
		// operator (4.1.3).
		await expectMovedEmptiedSentence(page);
		// The artist the first tile's result selected goes with its fields.
		await expect(page.locator('select[name="artistId"]')).toHaveValue('');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		await expect(panel(page)).toContainText(
			'Sona cleared the artist the last lookup selected. You can pick one before you save.'
		);
	});

	// The tile the radio lands on has its own result naming one artist, so the
	// move selects that artist in place of the first tile's.
	test("moving the parent selects the artist the new parent's result names", async ({ page }) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);
		const select = page.locator('select[name="artistId"]');
		await tileLookup(page).nth(0).click();
		await expect(select).toHaveValue('1');

		// Looked up as a variant: the result lands on the tile, not the form.
		await stubLookup(page, otherArtistBody());
		await tileLookup(page).nth(1).click();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'false');
		await expect(select).toHaveValue('1');

		await page.getByRole('radio', { name: 'Parent: back.png' }).check();
		await expect(select).toHaveValue('2');
		await expect(page.locator('#artist-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page)).toContainText('Sona set the artist to Avatar Artist.');
	});

	test('a clash after a lookup says it emptied the field, not that it was empty', async ({
		page
	}) => {
		// The previous lookup's value is nobody's to keep, so it is not "your" URL
		// — and this result blanked it under the operator, so the clash sentence
		// has to say it cleared the field rather than claim the date alone
		// (SONA-220).
		await stubLookup(page, xMatchBody());
		await oneDoneTile(page);

		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');

		// The X match with a clash on it: the post already belongs to another
		// piece, so the prefill deliberately puts no source URL back.
		await stubLookup(page, { ...xMatchBody(), sourceClash: sourceClash(9001, 'Clash Piece') });
		await pill(page).click();

		await expect(panel(page).locator('#lookup-clash-status')).toHaveText(
			'Sona set the artist to Test Artist, filled the commissioned date, and cleared the source post URL the last lookup filled. You can change the artist and date.'
		);
		await expect(panel(page)).not.toContainText('left your source post URL as it was');
		// And drawn as a report of what just happened to the field, like every
		// other sentence that says one went blank, rather than in the muted colour
		// the advice lines use.
		await expect(
			panel(page)
				.locator('p.lookup-status')
				.filter({ hasText: 'cleared the source post URL the last lookup filled' })
		).toHaveClass(/lookup-emptied/);
		// And the sentence matches the field: the tagged value the first lookup
		// wrote is gone, because this result had nothing to put in its place.
		await expect(sourceInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);

		// The operator types a URL into the field the clash emptied. The clearing
		// is no longer theirs to be told about, so the line claims the date and
		// the artist and says nothing about the URL (SONA-220).
		await sourceInput(page).fill('https://www.furaffinity.net/view/999999/');
		await expect(panel(page).locator('#lookup-clash-status')).toHaveText(
			'Sona set the artist to Test Artist and filled the commissioned date. You can change both.'
		);
		await expect(panel(page)).not.toContainText('cleared the source post URL');
		await expect(sourceInput(page)).toHaveValue('https://www.furaffinity.net/view/999999/');
	});

	/** A no-match is a result too, and it prefills nothing. It used to return
	 * before the clearing branches, so the first lookup's URL and date stayed on
	 * the form, still tagged "From lookup", under a panel saying Sona found
	 * nothing — the values and the sentence disagreeing on the same screen. */
	async function aNoMatchEmptiesWhatTheLastLookupFilled(page: Page) {
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator('#source-lookup-tag')).toBeVisible();
		await expect(page.locator('#commissioned-lookup-tag')).toBeVisible();

		await stubLookup(page, { enabled: true, matches: [], blueskySearched: true });
		await pill(page).click();

		await expect(panel(page)).toContainText('Nothing matched on FurAffinity');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		// The no-match arm carries no status line of its own, so the sentence is
		// rendered there beside the body rather than only under a result.
		await expect(panel(page)).toContainText(
			'Sona cleared the source post URL and commissioned date the last lookup filled, because this lookup filled neither one.'
		);
	}

	test('a no-match empties the fields the last lookup filled', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await oneDoneTile(page);
		await aNoMatchEmptiesWhatTheLastLookupFilled(page);
	});

	test('the edit page empties them on a no-match too', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await gotoEditHydrated(page);
		await aNoMatchEmptiesWhatTheLastLookupFilled(page);
	});

	// The record of what that no-match emptied is worked out once and rendered on
	// every frame after. The operator is free to type into either field, and the
	// sentence for a cleared one invites them to fill in something already
	// sitting in the input — so each half goes as its field is filled, and when
	// both are the panel says nothing about them at all (SONA-220).
	async function typingIntoAnEmptiedFieldDropsItsHalfOfTheSentence(page: Page) {
		await aNoMatchEmptiesWhatTheLastLookupFilled(page);

		await sourceInput(page).fill('https://www.furaffinity.net/view/999999/');
		// Half the sentence goes with it. The date is still Sona's doing, so that
		// half stands, and the URL is named by nothing.
		await expect(panel(page)).toContainText(
			'Sona cleared the commissioned date the last lookup filled, because this lookup filled no date in its place.'
		);
		await expect(panel(page)).not.toContainText('cleared the source post URL');

		await dateInput(page).fill('2026-05-06');
		await expect(panel(page)).not.toContainText('the last lookup filled');
		// And the no-match itself is still on screen: only the sentence about the
		// two fields went.
		await expect(panel(page)).toContainText('Nothing matched on FurAffinity');

		// Deleting what they typed does not hand the clearing back to Sona. The
		// field is empty again, but the operator emptied it this time, and the
		// sentence would re-attribute their own deletion — so the flag stays down
		// once their first keystroke put it there (SONA-220).
		await sourceInput(page).fill('');
		await dateInput(page).fill('');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(panel(page)).not.toContainText('cleared the source post URL');
		await expect(panel(page)).not.toContainText('cleared the commissioned date');
		await expect(panel(page)).not.toContainText('the last lookup filled');
		await expect(panel(page)).toContainText('Nothing matched on FurAffinity');
	}

	test('typing into an emptied field stops the panel naming it', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await oneDoneTile(page);
		await typingIntoAnEmptiedFieldDropsItsHalfOfTheSentence(page);
	});

	test('the edit page stops naming an emptied field the operator fills too', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await gotoEditHydrated(page);
		await typingIntoAnEmptiedFieldDropsItsHalfOfTheSentence(page);
	});

	// The branch that empties the commissioned date had no test of its own: a
	// second result that carries a post but no date leaves the field the first one
	// filled with nothing to refill it, so it goes when the result lands — and the
	// panel's role="status" has to say so rather than "left the date as it was".
	test('a repeat lookup on a dateless post empties the date it filled', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await oneDoneTile(page);

		await pill(page).click();
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator('#commissioned-lookup-tag')).toBeVisible();

		await stubLookup(page, xMatchBody({ ...SECOND_POST, postedAt: null }));
		await pill(page).click();

		// The URL took the new post, and the date it can no longer stand behind is
		// empty rather than left describing the old one.
		await expect(sourceInput(page)).toHaveValue(X_POST_2);
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page)).toContainText(
			'Sona filled the source post URL from the Twitter post and cleared the commissioned date the last lookup filled, because that post has no date.'
		);
		await expect(panel(page)).not.toContainText('left the commissioned date as it was');
	});

	// Dropping the cleared flag off a field the operator filled must not reroute
	// the sentence to url_only, which says the date was "left as it was" — this
	// result emptied it under them, and the flag going does not undo that. The
	// kept sentence claims the URL and says nothing about the date (SONA-220).
	test('a date typed over an emptied one keeps the sentence off it', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await oneDoneTile(page);

		await pill(page).click();
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		await stubLookup(page, xMatchBody({ ...SECOND_POST, postedAt: null }));
		await pill(page).click();
		await expect(dateInput(page)).toHaveValue('');
		await expect(panel(page)).toContainText('cleared the commissioned date the last lookup filled');

		await dateInput(page).fill('2026-05-06');
		await expect(panel(page)).toContainText(
			'Sona filled the source post URL from the Twitter post. You can change it before you save.'
		);
		await expect(panel(page)).not.toContainText('cleared the commissioned date');
		await expect(panel(page)).not.toContainText('left the commissioned date as it was');
		// The date they typed is still theirs, and the URL the lookup wrote is
		// still tagged as its own.
		await expect(dateInput(page)).toHaveValue('2026-05-06');
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
	});

	/** Four lookups on the same tile, and the operator typing between two of
	 * them. The typed-into latch keeps their own text out of Sona's cleared
	 * claim, and on the upload page it outlived the result it was raised
	 * against: the parent tile has no per-lookup reset, so a latch raised while
	 * one field sat empty was still up two results later, over a URL the next
	 * lookup had refilled and tagged. The result after that blanked the field and
	 * the stale latch dropped its own cleared flag, so the panel said nothing
	 * about a field the operator watched go blank. applyShared recomputes both
	 * latches against each result now; the edit page reaches the same place
	 * through resetLookupPrefill, which runs at every lookup start (SONA-220).
	 *
	 * Both endings run the same four lookups, so the sequence lives here once and
	 * the caller supplies the refill body, the result that closes it, and what
	 * the panel has to say about the URL afterwards. `absent` is the sentence
	 * that ending must NOT produce. */
	async function aRefilledUrlIsStillSonas(
		page: Page,
		opts: { refill: unknown; closing: unknown; says: string; absent?: string }
	) {
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');

		// A no-match takes it away again, and says so. Only the URL half of that
		// sentence is pinned: the clash ending's stubs carry a date, so its
		// no-match names the date here as well.
		await stubLookup(page, { enabled: true, matches: [], blueskySearched: true });
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(panel(page)).toContainText('Sona cleared the source post URL');

		// A URL typed and deleted. The field is empty and theirs, which is exactly
		// the state the latch exists for.
		await sourceInput(page).fill('https://www.furaffinity.net/view/999999/');
		await sourceInput(page).fill('');

		// A matching lookup puts the URL back and tags it. Nothing in the field is
		// theirs any more.
		await stubLookup(page, opts.refill);
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');

		// And the fourth result empties it. Under the stale latch the panel said
		// nothing at all about a field that had just gone blank.
		await stubLookup(page, opts.closing);
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(panel(page)).toContainText(opts.says);
		if (opts.absent) await expect(panel(page)).not.toContainText(opts.absent);
	}

	/** The no-match ending: every stub has no posted date, so each sentence is
	 * about the URL alone. */
	const goesBackToBeingSonas = {
		refill: xMatchBody({ postedAt: null }),
		closing: { enabled: true, matches: [], blueskySearched: true },
		says: 'Sona cleared the source post URL the last lookup filled, because this lookup filled nothing in its place.'
	};

	/** The clash ending, which is the worse half: the stale latch dropped the
	 * cleared flag, and with a date to report the clash sentence then read "left
	 * your source post URL as it was" over a field the same result had just
	 * blanked (SONA-220). The clash fills the date and has nowhere to put its
	 * URL. */
	const isNotLeftAsItWasByAClash = {
		refill: xMatchBody(),
		closing: { ...xMatchBody(), sourceClash: sourceClash(9001, 'Clash Piece') },
		says: 'Sona filled the commissioned date and cleared the source post URL the last lookup filled. You can change the date.',
		absent: 'left your source post URL as it was'
	};

	test('a fourth lookup still says it cleared a URL the operator once typed in', async ({
		page
	}) => {
		await stubLookup(page, xMatchBody({ postedAt: null }));
		await oneDoneTile(page);
		await aRefilledUrlIsStillSonas(page, goesBackToBeingSonas);
	});

	test('the edit page says so too', async ({ page }) => {
		await stubLookup(page, xMatchBody({ postedAt: null }));
		await gotoEditHydrated(page);
		await aRefilledUrlIsStillSonas(page, goesBackToBeingSonas);
	});

	// The upload page selected the artist the clash names, so its one line says
	// that as well.
	test('and a clash after one does not say it left their URL as it was', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await oneDoneTile(page);
		await aRefilledUrlIsStillSonas(page, {
			...isNotLeftAsItWasByAClash,
			says: 'Sona set the artist to Test Artist, filled the commissioned date, and cleared the source post URL the last lookup filled. You can change the artist and date.'
		});
	});

	test('the edit page does not say it either', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await gotoEditHydrated(page);
		await aRefilledUrlIsStillSonas(page, isNotLeftAsItWasByAClash);
	});

	// The same three cases on the edit page, which ran its full reset at the click
	// until now: a repeat lookup there dropped the chips and the rating of a
	// suggestion about the very post it was on its way back with.
	test('the edit page keeps the suggested chips through a repeat lookup', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await stubSuggestions(page, 200, THREE_TAG_SUGGESTION);
		await gotoEditHydrated(page);
		await chipsSurviveARepeatLookup(page);
	});

	test('the edit page empties both fields when the result has nothing to put back', async ({
		page
	}) => {
		await stubLookup(page, xMatchBody());
		await gotoEditHydrated(page);

		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(X_POST);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator('#source-lookup-tag')).toBeVisible();
		await expect(page.locator('#commissioned-lookup-tag')).toBeVisible();

		// Nothing confident enough to prefill from: the second result offers no
		// post at all, so both fields the first one filled are emptied when it
		// lands — and the panel names them rather than claiming they were kept.
		await stubLookup(page, xMatchBody({ band: 'possible' }));
		await pill(page).click();

		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		await expect(panel(page)).toContainText(
			'Sona cleared the source post URL and commissioned date the last lookup filled, because this lookup filled neither one.'
		);
		await expect(panel(page)).not.toContainText('left the source post URL as it was');
	});

	test('a refused key says so and offers Settings, not a retry', async ({ page }) => {
		await stubLookup(page, { enabled: true, error: 'key_refused', forwarded: true }, 424);
		await oneDoneTile(page);
		await pill(page).click();

		await expect(panel(page)).toContainText("FuzzySearch didn't accept your API key.");
		await expect(panel(page).getByRole('link', { name: 'Open Settings' })).toHaveAttribute(
			'href',
			'/admin/settings?tab=connections'
		);
		// A new tab: the remedy must not navigate the upload away, batch and all —
		// and the name says so, the way every other new-tab link on the admin does.
		await expect(panel(page).getByRole('link', { name: 'Open Settings' })).toHaveAttribute(
			'target',
			'_blank'
		);
		await expect(panel(page).getByRole('link', { name: 'Open Settings' })).toHaveAccessibleName(
			'Open Settings (opens in a new tab)'
		);
		await expect(panel(page).getByRole('button', { name: 'Try again' })).toHaveCount(0);
		// Nothing was filled.
		await expect(page.locator('input[name="sourcePostUrl"]')).toHaveValue('');
	});

	test('a rate limit pauses the lookup and keeps the upload usable', async ({ page }) => {
		await stubLookup(page, { enabled: true, error: 'rate_limited', forwarded: true }, 429);
		await oneDoneTile(page);
		// Private, so the file leaving for a lookup that then FAILED still has to
		// be disclosed — the notice is not for results only (SONA-156 round 1).
		await page.check('input[name="published"]');
		await pill(page).click();

		await expect(panel(page)).toContainText(
			'FuzzySearch is limiting how often your site can search right now.'
		);
		await expect(panel(page)).toContainText(
			'Sona sent this file to FuzzySearch and Skyseek while it was marked private.'
		);
		await expect(panel(page).getByRole('button', { name: 'Try again' })).toBeVisible();

		// Close puts the panel away and leaves the form alone. The region itself
		// stays mounted (collapsed to nothing) so its next message is announced.
		await panel(page).getByRole('button', { name: 'Close' }).click();
		await expect(panel(page)).toBeHidden();
		await expect(page.locator('form.upload-form button[type="submit"]')).toBeEnabled();
	});

	// The rule the module's own comment calls the one thing the operator cannot
	// undo with a click. Everything else here fills EMPTY fields; this is the
	// case where they are not empty, on both pages.
	test('a lookup never overwrites what the operator typed first', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);

		await sourceInput(page).fill('https://example.test/mine/');
		await dateInput(page).fill('2020-01-02');
		await pill(page).click();

		await expect(panel(page)).toBeVisible();
		// The negatives below are only worth anything against a lookup that
		// demonstrably found something: a failure panel would satisfy them all.
		await expect(panel(page)).toContainText('kuttoya');
		await expect(panel(page)).toContainText('Exact match');
		await expect(sourceInput(page)).toHaveValue('https://example.test/mine/');
		await expect(dateInput(page)).toHaveValue('2020-01-02');
		// Nothing was filled, so nothing is tagged as filled.
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		// And the status line claims no field either.
		await expect(panel(page)).not.toContainText('Sona filled');
	});

	test('the edit page keeps the values already on the image', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await gotoEditHydrated(page);
		await sourceInput(page).fill('https://example.test/mine/');
		await dateInput(page).fill('2020-01-02');

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		// Same reason as above: prove the lookup landed a match before reading
		// anything into the fields it left alone.
		await expect(panel(page)).toContainText('kuttoya');
		await expect(panel(page)).toContainText('Exact match');
		await expect(sourceInput(page)).toHaveValue('https://example.test/mine/');
		await expect(dateInput(page)).toHaveValue('2020-01-02');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		// The hint under the date is a sibling of the input here too, so it is
		// described with no tag on the field at all.
		await expect(dateInput(page)).toHaveAccessibleDescription(
			/Any date that's meaningful to you works here/
		);
	});

	// The upload page's own pair, the same two orders as the edit page's below.
	// The notice used to read the live Private box, so ticking it after a
	// resolved lookup claimed a send that was not marked private.
	test('the upload page does not call a published lookup private after the fact', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		// Settled, not just open: a result still pending when Private is ticked
		// would let a live-checkbox regression pass both absence checks.
		await expect(panel(page)).toContainText('kuttoya on FurAffinity');
		await expect(panel(page)).not.toContainText('Sona sent this file to FuzzySearch');

		await page.check('input[name="published"]');
		await expect(page.locator('#lookup-hint')).toContainText('This image is private.');
		await expect(panel(page)).not.toContainText('Sona sent this file to FuzzySearch');
	});

	// And back the other way: the file that went out was the private one, so
	// unticking cannot rewrite that. The hint is about the NEXT click, so it goes.
	test('the upload page keeps the notice after Private is unticked', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);

		const privateBox = page.locator('input[name="published"]');
		await privateBox.check();
		await expect(page.locator('#lookup-hint')).toContainText('This image is private.');

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(panel(page)).toContainText(
			'Sona sent this file to FuzzySearch and Skyseek while it was marked private.'
		);

		await privateBox.uncheck();
		await expect(page.locator('#lookup-hint')).not.toContainText('This image is private.');
		await expect(panel(page)).toContainText('Sona sent this file to FuzzySearch');
	});

	// The same snapshot on a variant tile, whose notice renders on the tile
	// itself rather than in the panel.
	test('a variant tile holds its own private disclosure', async ({ page }) => {
		await stubLookup(page, otherArtistBody());
		await twoDoneTiles(page);

		const privateBox = page.locator('input[name="published"]');
		await privateBox.check();
		await tileLookup(page).nth(1).click();
		await expect(page.locator('.tile-private-notice')).toContainText(
			'Sona sent this file to FuzzySearch and Skyseek while it was marked private.'
		);
		// The notice is a plain paragraph outside any live region, so the spoken
		// outcome has to carry the disclosure with it.
		await expect(page.locator(LIVE_REGION)).toHaveText(
			'back.png: kuttoya on FurAffinity, Exact match. Sona sent this file to FuzzySearch and Skyseek while it was marked private.'
		);

		// Unticking leaves the send that already happened described as it was.
		await privateBox.uncheck();
		await expect(page.locator('.tile-private-notice')).toHaveCount(1);

		// And the parent tile, never looked up, never claims a send.
		await tileLookup(page).nth(0).click();
		await expect(panel(page)).toBeVisible();
		// Settled on the parent's own result before the absence check, like the
		// two tests above: a pending lookup would pass it either way.
		await expect(panel(page).locator('.lookup-eyebrow')).toContainText('front.png');
		await expect(panel(page)).not.toContainText('Sona sent this file to FuzzySearch');
	});

	// The disclosure used to read the image as it was last SAVED, so an operator
	// who ticked Private and then ran the lookup was told nothing either before
	// the click or after it, while the file went to FuzzySearch just the same.
	// Image 1 is published in the seed, so ticking the box is a real change; the
	// spec never saves, so the row stays as seeded.
	test('the edit page discloses a lookup on an image just ticked Private', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await gotoEditHydrated(page, '/admin/images/1/edit');
		const privateBox = page.locator('input[name="published"]');
		await expect(page.locator('#lookup-hint')).not.toContainText('This image is private.');

		await privateBox.check();
		await expect(page.locator('#lookup-hint')).toContainText('This image is private.');

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(panel(page)).toContainText(
			'Sona sent this file to FuzzySearch and Skyseek while it was marked private.'
		);

		// And back the other way. The hint is about the NEXT click, so it goes;
		// the notice describes the file that already went out, which was the
		// private one, so unticking cannot rewrite it.
		await privateBox.uncheck();
		await expect(page.locator('#lookup-hint')).not.toContainText('This image is private.');
		await expect(panel(page)).toContainText('Sona sent this file to FuzzySearch');
	});

	// The other order. Read live, the notice claimed a private file had been sent
	// when the file that actually went out was the published one.
	test('the edit page does not call a published lookup private after the fact', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await gotoEditHydrated(page, '/admin/images/1/edit');

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		// Settled, not just open: a result still pending when Private is ticked
		// would let a live-checkbox regression pass both absence checks.
		await expect(panel(page)).toContainText('kuttoya on FurAffinity');
		await expect(panel(page)).not.toContainText('Sona sent this file to FuzzySearch');

		await page.locator('input[name="published"]').check();
		await expect(page.locator('#lookup-hint')).toContainText('This image is private.');
		await expect(panel(page)).not.toContainText('Sona sent this file to FuzzySearch');
	});

	// Image 10 is unpublished in the seed. Unticking Private says what the next
	// save should do; until it happens the stored row still hides the file, so
	// the lookup is still a private-file lookup and both lines have to say so.
	test('the edit page discloses a lookup on an unpublished row with Private unticked', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await gotoEditHydrated(page);
		const privateBox = page.locator('input[name="published"]');
		await expect(privateBox).toBeChecked();
		await expect(page.locator('#lookup-hint')).toContainText('This image is private.');

		await privateBox.uncheck();
		await expect(page.locator('#lookup-hint')).toContainText('This image is private.');

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(panel(page)).toContainText(
			'Sona sent this file to FuzzySearch and Skyseek while it was marked private.'
		);
	});

	// Art from a commission entry is refused before anything is read (SONA-236).
	// The button is only here when the piece was linked after the page loaded,
	// so the panel has to say why, offer nothing that would try again, and not
	// claim a private file went out.
	test('the edit page explains a lookup refused for art from a commission entry', async ({
		page
	}) => {
		await stubLookup(page, { enabled: true, error: 'from_commission', forwarded: false }, 409);
		await gotoEditHydrated(page);
		await expect(page.locator('input[name="published"]')).toBeChecked();
		const artist = page.locator('select[name="artistId"]');
		const before = {
			source: await sourceInput(page).inputValue(),
			date: await dateInput(page).inputValue(),
			artist: await artist.inputValue()
		};

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(panel(page)).toContainText('Lookup not available');
		await expect(panel(page)).toContainText(
			"Look up artist isn't available for art you added from a commission entry. The entry already names the artist."
		);
		await expect(panel(page).getByRole('button', { name: 'Try again' })).toHaveCount(0);
		await expect(panel(page).getByRole('link', { name: /Open Settings/ })).toHaveCount(0);
		await expect(panel(page)).not.toContainText('Sona sent this file to FuzzySearch');
		await expect(sourceInput(page)).toHaveValue(before.source);
		await expect(dateInput(page)).toHaveValue(before.date);
		await expect(artist).toHaveValue(before.artist);

		await panel(page).getByRole('button', { name: 'Close' }).click();
		await expect(panel(page)).toBeHidden();
	});

	// A second lookup used to read the first one's URL as something the operator
	// typed, fill nothing, and leave a "From lookup" tag sitting on a value from
	// the other post. Only the source pin can see the reset exists; this is what
	// proves the second result actually replaces the first.
	test('a second lookup replaces what the first one filled', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await gotoEditHydrated(page);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(page.locator('#source-lookup-tag')).toBeVisible();

		const second = 'https://www.furaffinity.net/view/67890/';
		await stubLookup(
			page,
			matchedBody({
				matches: [
					{
						site: 'FurAffinity',
						siteId: '67890',
						handles: ['kuttoya'],
						distance: 0,
						band: 'exact',
						postedAt: '2026-05-06T10:00:00Z',
						rating: 'general',
						postUrl: second
					}
				]
			})
		);
		await pill(page).click();
		await expect(panel(page)).toContainText('Exact match');
		await expect(sourceInput(page)).toHaveValue(second);
		await expect(dateInput(page)).toHaveValue('2026-05-06');
		// One tag, on the value the second lookup wrote.
		await expect(page.locator('#source-lookup-tag')).toHaveCount(1);
	});

	// A retry that comes back with FuzzySearch rate limited and only a Bluesky
	// lead says nothing against the post the first lookup filled in. The lead is
	// shown under its notice, and the fields stay, as they do on a failed lookup.
	test('a partial answer with no confident match keeps what the last lookup filled', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await gotoEditHydrated(page);
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		const filledDate = await dateInput(page).inputValue();
		expect(filledDate).not.toBe('');

		await stubLookup(
			page,
			matchedBody({ matches: [BLUESKY_LEAD], localArtists: [], fuzzysearchFailure: 'rate_limited' })
		);
		await pill(page).click();
		await expect(panel(page)).toContainText("FuzzySearch didn't return results");
		await expect(panel(page)).toContainText('artist.example');
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue(filledDate);
		await expect(page.locator('#source-lookup-tag')).toBeVisible();
	});

	// The same for a no-match where Skyseek never answered: the filled post may
	// be a Bluesky one, and nobody looked for it this time.
	test('a no-match with Bluesky unsearched keeps what the last lookup filled', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await gotoEditHydrated(page);
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);

		await stubLookup(page, {
			enabled: true,
			matches: [],
			blueskySearched: false,
			skyseekFailure: 'rate_limited'
		});
		await pill(page).click();
		await expect(panel(page)).toContainText("Skyseek didn't return results");
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(page.locator('#source-lookup-tag')).toBeVisible();
	});

	// The reset only undoes what the LAST lookup wrote. A URL the operator typed
	// over the filled one carries no tag, so the second lookup has to leave it
	// alone while still replacing the date it does still own.
	test('a second lookup leaves a URL typed over the first one alone', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await gotoEditHydrated(page);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// Typing over the filled URL drops its tag; the date keeps its own.
		await sourceInput(page).fill('https://example.test/mine/');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toBeVisible();

		await stubLookup(
			page,
			matchedBody({
				matches: [
					{
						site: 'FurAffinity',
						siteId: '67890',
						handles: ['kuttoya'],
						distance: 0,
						band: 'exact',
						postedAt: '2026-05-06T10:00:00Z',
						rating: 'general',
						postUrl: 'https://www.furaffinity.net/view/67890/'
					}
				]
			})
		);
		await pill(page).click();
		await expect(panel(page)).toContainText('Exact match');
		await expect(sourceInput(page)).toHaveValue('https://example.test/mine/');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		// The date was still the lookup's, so the second result replaces it.
		await expect(dateInput(page)).toHaveValue('2026-05-06');
		await expect(page.locator('#commissioned-lookup-tag')).toBeVisible();
	});

	// Image 1 already has a variant (image 2 in the seed), so it can't become
	// one: the panel drops "Add as a variant" and says why instead.
	test('a piece that already has variants is told why it cannot be one', async ({ page }) => {
		await stubLookup(
			page,
			matchedBody({
				sourceClash: {
					imageId: 10,
					title: 'Lookup Edit Target',
					isVariant: false,
					parentImageId: null,
					variantCount: 0,
					thumbnailUrl: null,
					artistName: 'Avatar Artist',
					width: 900,
					height: 700
				}
			})
		);
		await gotoEditHydrated(page, '/admin/images/1/edit');

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(panel(page)).toContainText('Lookup Edit Target');
		await expect(panel(page)).toContainText(
			"The image you're editing already has variants of its own"
		);
		// That sentence stands in for the instruction to add a variant.
		await expect(panel(page)).not.toContainText('add it as a variant');
		await expect(panel(page).getByRole('button', { name: 'Add as a variant' })).toHaveCount(0);
	});

	// Image 5 is a character's reference sheet in the seed, with no parent and no
	// variants. The save refuses to make a reference sheet a variant, so the
	// panel gives the same reason the duplicate-link dialog does (SONA-245)
	// instead of offering a button whose save would fail.
	test('a reference sheet is told why it cannot be a variant', async ({ page }) => {
		await stubLookup(
			page,
			matchedBody({
				sourceClash: {
					imageId: 10,
					title: 'Lookup Edit Target',
					isVariant: false,
					parentImageId: null,
					variantCount: 0,
					thumbnailUrl: null,
					artistName: 'Avatar Artist',
					width: 900,
					height: 700
				}
			})
		);
		await gotoEditHydrated(page, '/admin/images/5/edit');

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(panel(page)).toContainText('Lookup Edit Target');
		await expect(panel(page)).toContainText(
			/This image is .+'s reference sheet, so it can't become a variant of another piece\. Clear the reference sheet first\./
		);
		await expect(panel(page)).not.toContainText('add it as a variant');
		await expect(panel(page).getByRole('button', { name: 'Add as a variant' })).toHaveCount(0);
	});

	// A clash answers "this post is already here"; it says nothing about WHICH of
	// two same-named artists drew it. The pick list belongs inside the clash body
	// for that reason, and the source URL still stays out of the form — the post
	// URL already belongs to the other piece.
	test('asks which artist under a clash, and fills no source URL either way', async ({ page }) => {
		await stubLookup(
			page,
			matchedBody({
				// The picked artist is listed SECOND on purpose: the select already
				// holds the first one, so a build that applied candidates[0] instead
				// of the radio would pass a test that picked the first row.
				localArtists: [
					{
						matchIndex: 0,
						artists: [
							{ id: 2, name: 'Avatar Artist', pieces: 1 },
							{ id: 1, name: 'Test Artist', pieces: 3 }
						]
					}
				],
				sourceClash: {
					imageId: 1,
					title: 'Test Image',
					isVariant: false,
					parentImageId: null,
					variantCount: 0,
					thumbnailUrl: null,
					artistName: 'Test Artist',
					width: 1200,
					height: 900
				}
			})
		);
		await gotoEditHydrated(page);
		const select = page.locator('select[name="artistId"]');
		await expect(select).toHaveValue('2');

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(panel(page)).toContainText('Test Image');
		// The radios render under the clash, not only in the plain ambiguous state.
		const picks = panel(page).locator('.pick-list input[type="radio"]');
		await expect(picks).toHaveCount(2);

		const useSelected = panel(page).getByRole('button', { name: 'Use selected artist' });
		await expect(useSelected).toBeDisabled();

		await panel(page).locator('.pick-row', { hasText: 'Test Artist' }).first().click();
		await expect(useSelected).toBeEnabled();
		await useSelected.click();
		await expect(select).toHaveValue('1');
		// Applying swaps this button the way the other rows swap, and focus lands
		// on the replacement — it used to sit unchanged with focus on <body>.
		const applied = panel(page).getByRole('button', { name: 'Using Test Artist' });
		await expect(applied).toBeVisible();
		await expect(applied).toBeFocused();
		await expect(
			panel(page).getByRole('button', { name: 'Use selected artist' })
		).toHaveCount(0);
		// The clash's whole point: the post URL already belongs to another piece.
		await expect(sourceInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
	});

	// prefillForResult skips the source URL on ANY clash, whatever the field
	// holds, so the "left it empty" sentence was a false claim to an operator who
	// pasted one first — the field is visibly not empty.
	test('does not call a pasted source URL empty under a clash', async ({ page }) => {
		await stubLookup(
			page,
			matchedBody({
				sourceClash: {
					imageId: 1,
					title: 'Test Image',
					isVariant: false,
					parentImageId: null,
					variantCount: 0,
					thumbnailUrl: null,
					artistName: 'Test Artist',
					width: 1200,
					height: 900
				}
			})
		);
		await gotoEditHydrated(page);
		const pasted = 'https://www.furaffinity.net/view/99999/';
		await sourceInput(page).fill(pasted);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();

		// The URL the operator pasted is still there, untagged and unclaimed.
		await expect(sourceInput(page)).toHaveValue(pasted);
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		// A field the lookup left alone gets no sentence: the line is the date.
		const status = panel(page).locator('#lookup-clash-status');
		await expect(status).toHaveText('Sona filled the commissioned date. You can change it.');

		// The sentence describes what the lookup did, once. Clearing the field now
		// is the operator's doing, and the panel must not restate it as Sona's.
		await sourceInput(page).fill('');
		await expect(status).toHaveText('Sona filled the commissioned date. You can change it.');
		await expect(panel(page)).not.toContainText('source post URL');
	});

	// The parent options are built when the page loads. A clash piece uploaded in
	// another tab since then matches none of them, so the select fell back to
	// blank with the panel already closed: the operator asked for a variant and
	// the save stored no parent at all.
	test('adds a clash the page never loaded as a variant parent anyway', async ({ page }) => {
		await stubLookup(
			page,
			matchedBody({
				sourceClash: {
					// No such image in the seed, so no option was rendered for it.
					imageId: 999,
					title: 'Uploaded In Another Tab',
					isVariant: false,
					parentImageId: null,
					variantCount: 0,
					thumbnailUrl: null,
					artistName: 'Test Artist',
					width: 1200,
					height: 900
				}
			})
		);
		await gotoEditHydrated(page);
		const parent = page.locator('select[name="parentImageId"]');
		await expect(parent.locator('option[value="999"]')).toHaveCount(0);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await panel(page).getByRole('button', { name: 'Add as a variant' }).click();

		await expect(parent).toHaveValue('999');
		await expect(parent.locator('option[value="999"]')).toHaveText('Uploaded In Another Tab');
	});

	// Same snapshot problem one control over: the artist the lookup names can be
	// one created in another tab since this page loaded.
	test('Use holds an artist the edit page never loaded an option for', async ({ page }) => {
		await stubLookup(
			page,
			matchedBody({
				localArtists: [{ matchIndex: 0, artists: [{ id: 987, name: 'Made In Another Tab' }] }]
			})
		);
		await gotoEditHydrated(page);
		const select = page.locator('select[name="artistId"]');
		await expect(select.locator('option[value="987"]')).toHaveCount(0);

		await pill(page).click();
		await panel(page).getByRole('button', { name: 'Use Made In Another Tab' }).click();

		await expect(select).toHaveValue('987');
		await expect(select.locator('option[value="987"]')).toHaveText('Made In Another Tab');

		// And it stays. A carried clash parent belongs to the lookup that found it
		// and goes when the next result does not name it, but an artist is a global
		// record: once this page knows it exists it is in the list, and a second
		// lookup must not take the operator's chosen artist away.
		await stubLookup(page, matchedBody());
		await pill(page).click();
		await expect(panel(page)).toContainText('kuttoya');
		await expect(select.locator('option[value="987"]')).toHaveCount(1);
		await expect(select).toHaveValue('987');
	});

	// A carried option belongs to the lookup that found it. The edit page's reset
	// on a repeat lookup used to skip them, so the first clash stayed on offer
	// for a result that no longer names it — and dropping the one the operator
	// chose would blank the select instead, which is what carrying it in
	// prevented.
	test('a second lookup keeps a chosen clash parent and drops an unchosen one', async ({
		page
	}) => {
		await stubLookup(page, clashBody(999, 'Uploaded In Another Tab'));
		await gotoEditHydrated(page);
		const parent = page.locator('select[name="parentImageId"]');

		await pill(page).click();
		await panel(page).getByRole('button', { name: 'Add as a variant' }).click();
		await expect(parent).toHaveValue('999');

		// Second lookup, a different clash, and the operator's pick untouched.
		await stubLookup(page, clashBody(998, 'Also In Another Tab'));
		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(parent).toHaveValue('999');
		await expect(parent.locator('option[value="999"]')).toHaveCount(1);

		// Off the carried option, and now a third lookup has no reason to keep it.
		await parent.selectOption('');
		await stubLookup(page, matchedBody());
		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(parent.locator('option[value="999"]')).toHaveCount(0);
		await expect(parent).toHaveValue('');
	});

	test('the edit page never changes the artist without a click', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await gotoEditHydrated(page);
		const select = page.locator('select[name="artistId"]');
		await expect(select).toHaveValue('2');

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		// The result names Test Artist (id 1); the select is untouched until the
		// operator says so. Read once the result has landed, which the Use button
		// marks, and the panel does not claim Sona set anything.
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toBeVisible();
		await expect(select).toHaveValue('2');
		await expect(page.locator('body')).not.toContainText('Sona set the artist');

		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();
		await expect(select).toHaveValue('1');
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();
	});

	// Both directions of the same switch on the edit page. The name-match result
	// offers Use and "Add as a new artist instead" together, so the form can
	// change hands twice without a second lookup.
	test('the edit form shows each panel sentence only in the mode its fields are in', async ({
		page
	}) => {
		await stubLookup(
			page,
			matchedBody({
				localArtists: [],
				nameMatches: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }]
			})
		);
		await gotoEditHydrated(page);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await panel(page).getByRole('button', { name: 'Add as a new artist instead' }).click();
		await expect(page.locator('input[name="artistName"]')).toHaveValue('kuttoya');
		await expect(page.locator('#artist-name-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator('#furaffinity-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page)).toContainText(
			"Sona filled the new artist's name and FurAffinity link."
		);

		// Use puts the select back, unmounting the fields the seed sentence is
		// about: the sentence went on naming a name and a link that were gone.
		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(page.locator('input[name="artistName"]')).toHaveCount(0);
		await expect(panel(page)).not.toContainText("Sona filled the new artist's");
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();

		// And back: the save now posts artistId=new and creates somebody else, so
		// nothing is applied any more. The panel kept saying "Using Test Artist".
		await panel(page).getByRole('button', { name: 'Add as a new artist instead' }).click();
		// The inline fields come back with their values, their "From lookup" tags,
		// and the sentence naming them together. Cleared on Use, they would have
		// come back as Sona's values with nothing saying where they came from.
		await expect(page.locator('input[name="artistName"]')).toHaveValue('kuttoya');
		await expect(page.locator('#artist-name-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator('#furaffinity-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page)).toContainText(
			"Sona filled the new artist's name and FurAffinity link."
		);
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toHaveCount(0);
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toBeVisible();

		// The toggle above the form is the same flip by hand, and it reaches the
		// panel the same way: back on the select the artist is applied again,
		// because the select is what saves; in new-artist mode it is not.
		await page.getByRole('button', { name: 'Select Existing' }).click();
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();
		await expect(panel(page)).not.toContainText("Sona filled the new artist's");
		await page.getByRole('button', { name: 'Add New Artist' }).click();
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toHaveCount(0);
		await expect(page.locator('input[name="artistName"]')).toHaveValue('kuttoya');
		await expect(page.locator('#artist-name-lookup-tag')).toHaveText('From lookup');
		await expect(panel(page)).toContainText(
			"Sona filled the new artist's name and FurAffinity link."
		);
	});

	// The other half of the same rule. resetLookupPrefill undoes only what is
	// still tagged, so tags dropped on Use would put the first handle's name and
	// link out of the next lookup's reach: the form would come back holding a
	// name from the superseded result, and the save would create an artist
	// called that.
	test('a second lookup after Use clears the first handle from the inline form', async ({
		page
	}) => {
		await stubLookup(
			page,
			matchedBody({
				localArtists: [],
				nameMatches: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }]
			})
		);
		await gotoEditHydrated(page);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await panel(page).getByRole('button', { name: 'Add as a new artist instead' }).click();
		await expect(page.locator('input[name="artistName"]')).toHaveValue('kuttoya');
		await expect(page.locator('input[name="furaffinity"]')).toHaveValue(
			/kuttoya/
		);
		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');

		await stubLookup(
			page,
			matchedBody({
				matches: [
					{
						site: 'FurAffinity',
						siteId: '67890',
						handles: ['sabaudon'],
						distance: 0,
						band: 'exact',
						postedAt: '2026-05-06T10:00:00Z',
						rating: 'general',
						postUrl: 'https://www.furaffinity.net/view/67890/'
					}
				],
				localArtists: [],
				nameMatches: [{ matchIndex: 0, artists: [{ id: 1, name: 'Test Artist' }] }]
			})
		);
		await pill(page).click();
		await expect(panel(page)).toContainText('Exact match');

		// Opened by hand, the form holds nothing from the first result.
		await page.getByRole('button', { name: 'Add New Artist' }).click();
		await expect(page.locator('input[name="artistName"]')).toHaveValue('');
		await expect(page.locator('input[name="furaffinity"]')).toHaveValue('');

		// And the second result seeds its own handle into it.
		await panel(page).getByRole('button', { name: 'Add as a new artist instead' }).click();
		await expect(page.locator('input[name="artistName"]')).toHaveValue('sabaudon');
		await expect(page.locator('input[name="furaffinity"]')).toHaveValue(/sabaudon/);
		await expect(page.locator('input[name="furaffinity"]')).not.toHaveValue(/kuttoya/);
	});

	// The image already has an artist, and a handle Sona does not hold is a
	// suggestion about it. Flipping the form here would insert a duplicate
	// artist and re-credit the piece on the next save.
	test('the edit page keeps its artist when the result is a new one', async ({ page }) => {
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await gotoEditHydrated(page);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(panel(page)).toContainText("kuttoya isn't in your artist list yet.");
		// Still the select, still the image's own artist, and no inline form.
		await expect(page.locator('select[name="artistId"]')).toHaveValue('2');
		await expect(page.locator('input[name="artistName"]')).toHaveCount(0);

		// Only the panel's own action opens the form and seeds it.
		await panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' }).click();
		await expect(page.locator('input[name="artistName"]')).toHaveValue('kuttoya');
		await expect(page.locator('#artist-name-lookup-tag')).toBeVisible();
	});

	test('the edit page keeps a new-artist name the operator typed', async ({ page }) => {
		// No local artist behind the handle: the `new` outcome, whose action opens
		// the inline new-artist form and seeds it.
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await gotoEditHydrated(page);
		await page.getByRole('button', { name: 'Add New Artist' }).click();
		await page.fill('input[name="artistName"]', 'My Own Name');

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' }).click();
		// The typed name survives and carries no tag; the empty link field is
		// filled and tagged.
		await expect(page.locator('input[name="artistName"]')).toHaveValue('My Own Name');
		await expect(page.locator('#artist-name-lookup-tag')).toHaveCount(0);
		await expect(page.locator('input[name="furaffinity"]')).toHaveValue(
			'https://www.furaffinity.net/user/kuttoya/'
		);
		await expect(page.locator('#furaffinity-lookup-tag')).toBeVisible();
		await expect(panel(page)).toContainText("Sona filled the new artist's FurAffinity link.");

		// Editing the seeded field drops its tag, like every other lookup tag —
		// and with it the sentence, which has no seeded field left to name.
		await page.fill('input[name="furaffinity"]', 'furaffinity.net/user/someone/');
		await expect(page.locator('#furaffinity-lookup-tag')).toHaveCount(0);
		await expect(panel(page)).not.toContainText("Sona filled the new artist's");
	});

	// The per-field seed merge and the second click's announcement were pinned by
	// source regexes only. A second click must write nothing and say so, and a
	// re-seed after the operator clears ONE field must not retract the other
	// field's value, its tag, or the sentence naming it.
	test('a second add-new click says it wrote nothing, and a partial re-seed keeps the rest', async ({
		page
	}) => {
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await gotoEditHydrated(page);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		const addNew = panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' });
		await addNew.click();
		await expect(page.locator('input[name="artistName"]')).toHaveValue('kuttoya');
		await expect(page.locator('input[name="furaffinity"]')).toHaveValue(
			'https://www.furaffinity.net/user/kuttoya/'
		);
		await expect(panel(page)).toContainText(
			"Sona filled the new artist's name and FurAffinity link."
		);

		// Both fields are taken now, so this click writes nothing anywhere. The
		// panel's sentence cannot change to report that, so the live region does.
		await addNew.click();
		await expect(page.locator(LIVE_REGION)).toHaveText(
			"The new artist's fields already have values, so Sona left them alone."
		);

		// Clearing the name drops its tag, so the sentence stops claiming it.
		await page.fill('input[name="artistName"]', '');
		await expect(page.locator('#artist-name-lookup-tag')).toHaveCount(0);
		await expect(panel(page)).toContainText("Sona filled the new artist's FurAffinity link.");

		// The re-seed writes the name back and nothing else. Replaced rather than
		// merged, the record would drop the FurAffinity link while the field kept
		// its value and its tag.
		await addNew.click();
		await expect(page.locator('input[name="artistName"]')).toHaveValue('kuttoya');
		await expect(page.locator('input[name="furaffinity"]')).toHaveValue(
			'https://www.furaffinity.net/user/kuttoya/'
		);
		await expect(page.locator('#furaffinity-lookup-tag')).toBeVisible();
		// And the sentence claims both fields again. That swap is what answers this
		// click: the panel body is an atomic role="status", so it is announced.
		await expect(panel(page)).toContainText(
			"Sona filled the new artist's name and FurAffinity link."
		);
	});

	// The no_match action carries no handle, so it never had anything to fill.
	// Answered with the seed-kept line, it claimed fields "already have values,
	// so Sona left them alone" while the FurAffinity field sat empty.
	test('a repeat no-match add-new click says the form is open, not that it kept fields', async ({
		page
	}) => {
		await stubLookup(page, matchedBody({ matches: [], localArtists: [], nameMatches: [] }));
		await gotoEditHydrated(page);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		const addNew = panel(page).getByRole('button', { name: 'Add New Artist' });
		await addNew.click();
		await expect(page.locator(LIVE_REGION)).toHaveText(
			'Switched to the new artist form. Add the artist by hand.'
		);

		// The operator's own name, and no lookup wrote it.
		await page.fill('input[name="artistName"]', 'Hand Typed');
		await expect(page.locator('#artist-name-lookup-tag')).toHaveCount(0);

		await addNew.click();
		await expect(page.locator(LIVE_REGION)).toHaveText('The new artist form is already open.');
		await expect(page.locator(LIVE_REGION)).not.toContainText('left them alone');
		// The name is the operator's, and the click still wrote nothing.
		await expect(page.locator('input[name="artistName"]')).toHaveValue('Hand Typed');
		await expect(page.locator('input[name="furaffinity"]')).toHaveValue('');
	});

	// Weasyl is a site Sona holds no artist column for (SONA-219), so the seed
	// carries a name and never a profile URL. A repeat click answered with the
	// seed-kept line claimed the plural: fields "already have values, so Sona
	// left them alone", with the FurAffinity field empty and never a candidate.
	test('a repeat add-new click on an unlinked site says the form is open, not that it kept fields', async ({
		page
	}) => {
		await stubLookup(
			page,
			matchedBody({
				matches: [
					{
						site: 'Weasyl',
						siteId: '12345',
						handles: ['kuttoya'],
						distance: 0,
						band: 'exact',
						postedAt: '2026-03-04T10:00:00Z',
						rating: 'general',
						postUrl: 'https://www.weasyl.com/~kuttoya/submissions/12345/piece'
					}
				],
				localArtists: [],
				nameMatches: []
			})
		);
		await gotoEditHydrated(page);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		const addNew = panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' });

		// The first click fills the name and nothing else: there is no link to
		// offer for this site.
		await addNew.click();
		await expect(page.locator('input[name="artistName"]')).toHaveValue('kuttoya');
		await expect(page.locator('input[name="furaffinity"]')).toHaveValue('');
		await expect(panel(page)).toContainText("Sona filled the new artist's name.");

		// The name is taken and the link was never on offer, so this click writes
		// nothing. The answer names the form, not fields it never touched.
		await addNew.click();
		await expect(page.locator(LIVE_REGION)).toHaveText('The new artist form is already open.');
		await expect(page.locator(LIVE_REGION)).not.toContainText('left them alone');
		await expect(page.locator('input[name="furaffinity"]')).toHaveValue('');
	});

	// SvelteKit reuses one component across a route-param change, so an edit page
	// that moved to another image in the same tab would otherwise keep the
	// previous image's applied artist, filled fields and "From lookup" tags. The
	// source pin can only see that a reset exists; this is the only thing that
	// proves it runs.
	test('moving to another image in the same tab drops the previous lookup', async ({ page }) => {
		// A result whose local artist is somebody OTHER than the destination
		// image's own artist, so the select cannot read right by accident.
		await stubLookup(page, otherArtistBody());
		await page.goto('/admin/images/3/edit');
		await expect(async () => {
			await pill(page).click();
			await expect(panel(page)).toBeVisible({ timeout: 1000 });
		}).toPass({ timeout: 30_000 });

		await panel(page).getByRole('button', { name: 'Use Avatar Artist' }).click();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('2');
		await expect(page.locator('#source-lookup-tag')).toBeVisible();
		// Image 3 is published in the seed, so this tick is a real change to carry
		// (or not) across the move.
		await page.locator('input[name="published"]').check();

		// A same-tab link between two edit pages: SvelteKit's router intercepts
		// clicks on any same-origin anchor, so this is the client-side navigation
		// the reset exists for. The flag proves the page did not simply reload,
		// which would reset everything by remounting and prove nothing.
		await page.evaluate(() => {
			(window as unknown as { __e2eSameTab?: boolean }).__e2eSameTab = true;
			const link = document.createElement('a');
			link.href = '/admin/images/1/edit';
			link.id = 'e2e-inapp-link';
			link.textContent = 'go';
			document.body.appendChild(link);
		});
		await page.click('#e2e-inapp-link');
		await expect(page.locator('h1')).toBeVisible();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		// The tick is a seed like the rest: the destination image is published, so
		// it reads that image's own state rather than the previous one's.
		await expect(page.locator('input[name="published"]')).not.toBeChecked();
		expect(
			await page.evaluate(() => (window as unknown as { __e2eSameTab?: boolean }).__e2eSameTab)
		).toBe(true);

		// Nothing of the previous image's lookup survives the move: the region is
		// back to idle (it stays mounted by design) and holds no result.
		await expect(panel(page)).toHaveClass(/idle/);
		await expect(panel(page)).not.toContainText('kuttoya');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		await expect(sourceInput(page)).toHaveValue('');
	});

	// Left at the 'new' outcome, the panel kept offering "Add kuttoya as a new
	// artist" after the artist existed, and POST /api/artists enforces no name
	// uniqueness on a non-registry create — so the second click made a duplicate
	// row the operator then had to find and merge.
	test('stops offering to add an artist it just created', async ({ page }) => {
		let creates = 0;
		// POSTs only: the count is pinning the create, and a GET added to this URL
		// later would otherwise fail this test for a reason it says nothing about.
		await page.route('**/api/artists', (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			creates += 1;
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ id: 77, name: 'kuttoya' })
			});
		});
		// No local artist behind the handle: the 'new' outcome, whose action opens
		// the dialog.
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await oneDoneTile(page);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		const addNew = panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' });
		await addNew.click();

		// The dialog's fields carry ids rather than names, and this one arrives
		// seeded with the handle the panel offered.
		await expect(page.locator('#new-artist-name')).toHaveValue('kuttoya');
		await page.getByRole('button', { name: 'Create Artist' }).click();

		// The select holds the artist that was just created.
		await expect(page.locator('select[name="artistId"]')).toHaveValue('77');
		// And the panel has moved off the 'new' outcome, so there is nothing left
		// to click a second time.
		await expect(addNew).toHaveCount(0);
		await expect(panel(page)).toContainText('kuttoya');
		expect(creates).toBe(1);
		// That swap destroyed the button the dialog captured as its opener, so
		// without a deliberate landing spot focus falls to <body> and the next Tab
		// restarts at the top of the page (2.4.3).
		expect(await page.evaluate(() => document.activeElement?.tagName ?? '')).not.toBe('BODY');
		await expect(
			panel(page).getByRole('button', { name: 'Using kuttoya' })
		).toBeFocused();
	});

	// The same dialog opens from the standalone "+ Add New Artist" button above
	// the panel, with no lookup seed. An artist created there has nothing to do
	// with the match on screen: credited to it, the panel claimed the handle was
	// "already in your artist list as <unrelated name>" and the real add-new
	// action disappeared.
	test('does not credit the result with an artist created beside it', async ({ page }) => {
		await page.route('**/api/artists', (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ id: 78, name: 'Bob Smith' })
			});
		});
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await oneDoneTile(page);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		const addNew = panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' });
		await expect(addNew).toBeVisible();

		// The standalone button, not the panel's action: no seed, so the dialog
		// opens empty.
		await page.getByRole('button', { name: 'Add New Artist' }).click();
		await expect(page.locator('#new-artist-name')).toHaveValue('');
		await page.locator('#new-artist-name').fill('Bob Smith');
		await page.getByRole('button', { name: 'Create Artist' }).click();

		await expect(page.locator('select[name="artistId"]')).toHaveValue('78');
		// The result is untouched: it still offers the artist it actually found,
		// and never says kuttoya is Bob Smith.
		await expect(addNew).toBeVisible();
		await expect(panel(page)).not.toContainText('Bob Smith');
	});

	// The dialog is a plain overlay with no focus trap, so the Parent radio
	// behind it stays reachable from the keyboard while it is open. Read back at
	// close, the parent was whichever tile the radio had moved to: the created
	// artist was credited to a result that never named the handle, and the tile
	// that did name it kept offering to add the artist, where the second click
	// creates the duplicate.
	test('folds a created artist into the tile that offered the handle', async ({ page }) => {
		let creates = 0;
		await page.route('**/api/artists', (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			creates += 1;
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ id: 79, name: 'kuttoya' })
			});
		});
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await twoDoneTiles(page);

		// front.png is the parent, so its lookup is the one driving the panel, and
		// the handle on offer is its result's.
		await tileLookup(page).nth(0).click();
		const addNew = panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' });
		await addNew.click();
		await expect(page.locator('#new-artist-name')).toHaveValue('kuttoya');

		// Focus, not a click: the backdrop swallows a pointer, but nothing holds
		// the keyboard inside the dialog, so a few Tabs land here for real.
		await page.getByRole('radio', { name: 'Parent: back.png' }).focus();
		await page.keyboard.press(' ');
		await expect(page.getByRole('radio', { name: 'Parent: back.png' })).toBeChecked();

		await page.getByRole('button', { name: 'Create Artist' }).click();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('79');

		// The fold's usual landing spot is the panel's "Using {name}" button, and
		// the panel is showing back.png by now. Focus goes to the tile the handle
		// came from instead of into another tile's result, or on down to <body>
		// (2.4.3).
		expect(await page.evaluate(() => document.activeElement?.tagName ?? '')).not.toBe('BODY');
		await expect(tileLookup(page).nth(0)).toBeFocused();

		// back.png never ran a lookup, so it has no result for the new artist to
		// be folded into and nothing about it changed.
		await expect(page.getByRole('radio', { name: 'Parent: front.png' })).not.toBeChecked();
		await expect(addNew).toHaveCount(0);

		// front.png's result is where the artist landed: back on it, the panel has
		// moved off the 'new' outcome and there is nothing to click a second time.
		await page.getByRole('radio', { name: 'Parent: front.png' }).check();
		await expect(panel(page)).toBeVisible();
		await expect(addNew).toHaveCount(0);
		await expect(panel(page)).toContainText('kuttoya');
		expect(creates).toBe(1);
	});

	// The same move, with the tile the radio lands on holding a result of its
	// own that names the artist being created. The panel then renders the
	// "Using kuttoya" button the fold reaches for by id — but it belongs to
	// back.png's result, and front.png is where the handle came from, so
	// following the id would drop the operator into an unrelated part of the
	// page (2.4.3).
	test('lands focus on the seed tile when the parent moved onto a matching result', async ({
		page
	}) => {
		await page.route('**/api/artists', (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ id: 82, name: 'kuttoya' })
			});
		});
		// back.png looks up first and already knows the artist by the id the
		// create returns; front.png's result is the 'new' outcome whose action
		// opens the dialog.
		let calls = 0;
		await page.route('**/api/admin/artist-lookup', (route) => {
			calls += 1;
			const body =
				calls === 1
					? matchedBody({ localArtists: [{ matchIndex: 0, artists: [{ id: 82, name: 'kuttoya' }] }] })
					: matchedBody({ localArtists: [] });
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify(body)
			});
		});
		await twoDoneTiles(page);

		// The variant's result stays on its own tile while front.png is parent.
		await tileLookup(page).nth(1).click();
		await expect(page.locator('.tile-result')).toHaveCount(1);

		await tileLookup(page).nth(0).click();
		const addNew = panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' });
		await addNew.click();
		await expect(page.locator('#new-artist-name')).toHaveValue('kuttoya');

		// Focus, not a click: the backdrop swallows a pointer, but the keyboard
		// reaches the radio behind the dialog for real.
		await page.getByRole('radio', { name: 'Parent: back.png' }).focus();
		await page.keyboard.press(' ');
		await expect(page.getByRole('radio', { name: 'Parent: back.png' })).toBeChecked();

		// back.png's result names one artist in the list, so the move selects
		// them before anything is created: neither the select nor the applied
		// button says the create has finished.
		await expect(page.locator('select[name="artistId"]')).toHaveValue('82');
		await page.getByRole('button', { name: 'Create Artist' }).click();
		await expect(page.locator('#new-artist-name')).toHaveCount(0);
		await expect(page.locator('select[name="artistId"] option[value="82"]')).toHaveCount(1);

		// The id the fold used to follow is on screen, and it is back.png's.
		await expect(panel(page).locator('#lookup-applied-artist')).toBeVisible();
		// The retrying check first: the focus move waits a tick after the dialog
		// closes, and nothing above waits for it any more.
		await expect(tileLookup(page).nth(0)).toBeFocused();
		expect(await page.evaluate(() => document.activeElement?.tagName ?? '')).not.toBe('BODY');
		// Focus is on a button that says nothing about the artist, and the select
		// that took them is elsewhere, so the live region has to carry the news.
		await expect(page.locator(LIVE_REGION)).toContainText('Using kuttoya as the artist.');
	});

	// Nothing holds the keyboard inside the dialog, so the tile's own "Look up
	// artist" button is reachable behind it and a restart puts that tile back on
	// "searching". The result the dialog was opened from is gone by the time it
	// closes, taking the add-new button the dialog captured as its opener — the
	// same hole as a removed tile, which the create path used to handle only for
	// removal. Focus has to land somewhere, or the next Tab restarts at the top
	// of the admin page (2.4.3).
	test('lands focus on the tile when its lookup restarted behind the dialog', async ({
		page
	}) => {
		await page.route('**/api/artists', (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ id: 80, name: 'kuttoya' })
			});
		});
		// No local artist behind the handle: the 'new' outcome, whose action opens
		// the dialog.
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await twoDoneTiles(page);

		// front.png is the parent, so the panel is showing its result.
		await tileLookup(page).nth(0).click();
		const addNew = panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' });
		await addNew.click();
		await expect(page.locator('#new-artist-name')).toHaveValue('kuttoya');

		// Registered second, so this one answers the restart; held open, the tile
		// is still on 'searching' when the dialog closes.
		const release = await deferredLookup(page, matchedBody({ localArtists: [] }));
		// Focus and Enter, not a click: the backdrop swallows a pointer, but the
		// keyboard reaches the tile for real.
		await tileLookup(page).nth(0).focus();
		await page.keyboard.press('Enter');
		await expect(tileLookup(page).nth(0)).toHaveAttribute('aria-busy', 'true');
		await expect(addNew).toHaveCount(0);

		await page.getByRole('button', { name: 'Create Artist' }).click();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('80');

		// The opener is gone with the result, so this is the landing spot.
		expect(await page.evaluate(() => document.activeElement?.tagName ?? '')).not.toBe('BODY');
		await expect(tileLookup(page).nth(0)).toBeFocused();

		release();
	});

	// The restarted lookup can also settle before the dialog closes. Its result is
	// not the one that offered the handle, and here it names a Bluesky poster Sona
	// does not know, so crediting the new artist to it would offer that poster as
	// the artist.
	test('does not credit a result that replaced the seed behind the dialog', async ({ page }) => {
		await page.route('**/api/artists', (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ id: 81, name: 'kuttoya' })
			});
		});
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await twoDoneTiles(page);
		await tileLookup(page).nth(0).click();
		await panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' }).click();
		await expect(page.locator('#new-artist-name')).toHaveValue('kuttoya');

		// The keyboard reaches the tile behind the dialog; the backdrop only stops
		// a pointer.
		await stubLookup(page, blueskyOnlyBody(BLUESKY_EXACT));
		await tileLookup(page).nth(0).focus();
		await page.keyboard.press('Enter');
		await expect(panel(page).locator('.match-row')).toContainText('artist.example on Bluesky');

		await page.getByRole('button', { name: 'Create Artist' }).click();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('81');
		await expect(panel(page)).not.toContainText('is already in your artist list');
		await expect(panel(page)).toContainText(
			"artist.example posted this on Bluesky and isn't in your artist list."
		);
		await expect(panel(page).getByRole('button', { name: /^Use / })).toHaveCount(0);
		await expect(tileLookup(page).nth(0)).toBeFocused();
	});

	// The other way the opener disappears while the dialog is open: the tile the
	// handle came from is removed outright, taking its whole result with it.
	// There is no lookup button left to land on then, so the select holding the
	// artist that was just created is the landing spot (2.4.3).
	test('lands focus on the select when the seed tile is removed behind the dialog', async ({
		page
	}) => {
		await page.route('**/api/artists', (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ id: 81, name: 'kuttoya' })
			});
		});
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		const addNew = panel(page).getByRole('button', { name: 'Add kuttoya as a new artist' });
		await addNew.click();
		await expect(page.locator('#new-artist-name')).toHaveValue('kuttoya');

		// Keyboard, not a click: the backdrop swallows a pointer, and the Remove
		// button behind it is reachable from the keyboard for real.
		await page.getByRole('button', { name: 'Remove front.png' }).focus();
		await page.keyboard.press('Enter');
		await expect(tileLookup(page)).toHaveCount(0);

		await page.getByRole('button', { name: 'Create Artist' }).click();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('81');

		expect(await page.evaluate(() => document.activeElement?.tagName ?? '')).not.toBe('BODY');
		await expect(page.locator('select[name="artistId"]')).toBeFocused();
	});

	test('a variant tile rates its own tile and leaves the shared fields alone', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		// The second tile is not the parent, so its result is its own.
		await tileLookup(page).nth(1).click();
		const tileTag = page.locator('.tile-nsfw-row .rating-tag');
		await expect(tileTag).toHaveCount(1);
		await expect(tileTag).toHaveText('Rated General on FurAffinity');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#shared-rating-tag')).toHaveCount(0);

		// Removing the tile discards the result with it. Each Remove button names
		// its own file, so no nth() is needed to tell them apart.
		await page.getByRole('button', { name: 'Remove back.png' }).click();
		await expect(page.locator('.tile-nsfw-row .rating-tag')).toHaveCount(0);
	});

	// The label field used to be identified by its placeholder alone, which a
	// typed value takes away, so a screen reader had nothing to tell one tile's
	// field from another's. The name has to name the file and survive a value.
	test('the variant label field is named after the file it belongs to', async ({ page }) => {
		await twoDoneTiles(page);

		const label = page.getByRole('textbox', { name: 'Variant label for back.png' });
		await expect(label).toHaveCount(1);
		await label.fill('Transparent BG');
		await expect(page.getByRole('textbox', { name: 'Variant label for back.png' })).toHaveValue(
			'Transparent BG'
		);
		// The parent tile carries no label field, so no second name collides.
		await expect(page.getByRole('textbox', { name: 'Variant label for front.png' })).toHaveCount(0);
	});

	test('the parent drives the shared fields, and moving it re-derives them', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator('#source-lookup-tag')).toBeVisible();

		// The shared fields describe whatever the parent is now: the second tile
		// has no result of its own, so they clear rather than keep the first's.
		await page.locator('input[name="parentPick"]').nth(1).check();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
	});

	// A parent move empties both shared fields, and the new parent's result puts
	// only one of them back. The panel used to reach url_only and call the date
	// "left as it was", over an input the operator had just watched go blank, and
	// the live region said nothing at all because the URL had been written
	// (4.1.3).
	test('a parent move that refills the URL reports the cleared date once', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// The second tile's own post: a different one, carrying no date.
		const DATELESS_POST = 'https://www.furaffinity.net/view/54321/';
		await stubLookup(
			page,
			matchedBody({
				matches: [
					{
						site: 'FurAffinity',
						siteId: '54321',
						handles: ['kuttoya'],
						distance: 0,
						band: 'exact',
						postedAt: null,
						rating: 'general',
						postUrl: DATELESS_POST
					}
				]
			})
		);
		await tileLookup(page).nth(1).click();
		await expect(page.locator('.tile-nsfw-row .rating-tag')).toHaveText(
			'Rated General on FurAffinity'
		);

		await page.locator('input[name="parentPick"]').nth(1).check();

		// The URL is the new parent's, and the date it had no replacement for is
		// gone rather than left pointing at the first tile's post.
		await expect(sourceInput(page)).toHaveValue(DATELESS_POST);
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toBeVisible();
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);

		// The panel says which field went, and never says it was left alone.
		await expect(panel(page)).toContainText(
			'Sona filled the source post URL from the FurAffinity post and cleared the commissioned date the last lookup filled, because that post has no date.'
		);
		await expect(panel(page)).not.toContainText('left the commissioned date as it was');
		// Drawn as a report of what just happened, like the standalone cleared
		// sentence, rather than in the muted colour the advice lines use.
		await expect(
			panel(page).locator('p.lookup-status').filter({ hasText: 'cleared the commissioned date' })
		).toHaveClass(/lookup-emptied/);
		// And the announcer does not say it a second time. The panel's own status
		// region carries that sentence, and the announcement it used to make said
		// only half of what happened — the clearing, never the refill.
		await expect(page.locator(LIVE_REGION)).not.toContainText(
			"Sona cleared the commissioned date the last lookup filled."
		);
	});

	// A parent with no lookup of its own used to draw no sentence at all: the
	// panel under it is idle, and the two fields went blank with nothing on
	// screen saying why (4.1.3). The idle arm draws it now, inside the panel's
	// own status region, so one node both shows the sentence and speaks it.
	test('a parent move onto a tile with no lookup says what it emptied', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		await page.locator('input[name="parentPick"]').nth(1).check();

		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expectMovedEmptiedSentence(page);
		// And nothing says it a second time: the page's own live region is the
		// other place this sentence could come from.
		await expect(page.locator(LIVE_REGION)).not.toContainText('the last lookup filled');
	});

	// And starting that tile's own lookup must not say it again. The searching
	// arm renders the same sentence off the same record, and the panel's status
	// region is atomic, so the move would be told a second time — beside the
	// announcement still standing in the live region (4.1.3).
	test('a lookup started on that tile does not repeat what the move emptied', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		await page.locator('input[name="parentPick"]').nth(1).check();
		await expectMovedEmptiedSentence(page);

		// The second tile is the parent now and has never been looked up. Held
		// open, so the searching arm is what is on screen.
		const release = await deferredLookup(page, matchedBody());
		await tileLookup(page).nth(1).click();
		await expect(panel(page)).toContainText('Looking up');
		await expect(panel(page)).not.toContainText('the last lookup filled');
		// And nothing was queued into the page's live region behind it either, so
		// the move was never told twice.
		await expect(page.locator(LIVE_REGION)).not.toContainText('the last lookup filled');

		release();

		// The result then fills both fields and the panel says so, the way it does
		// after any other lookup.
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(panel(page)).toContainText(
			'Sona filled the source post URL and commissioned date from the FurAffinity post.'
		);
	});

	// No parent move involved: a plain second lookup on a settled tile. The
	// no-match before it emptied the two fields and the panel said so, and that
	// record has to go at the start of the next search — it describes a lookup
	// that is over, and this one has changed nothing yet. Left standing, the
	// searching arm re-renders the same sentence into the panel's atomic status
	// region and the clearing is spoken a second time (4.1.3).
	test('a repeat lookup does not re-speak what the last result cleared', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);

		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// A no-match next, which fills neither field and so empties both.
		await stubLookup(page, { enabled: true, matches: [], blueskySearched: true });
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(panel(page)).toContainText(
			'Sona cleared the source post URL and commissioned date the last lookup filled, because this lookup filled neither one.'
		);
		const spoken = (await page.locator(LIVE_REGION).textContent()) ?? '';

		// Held open, so the searching arm is what is on screen. The tile is
		// settled rather than idle, which is the case the first gate let through.
		const release = await deferredLookup(page, matchedBody());
		await pill(page).click();
		await expect(panel(page)).toContainText('Looking up');
		await expect(panel(page)).not.toContainText('the last lookup filled');
		// And nothing was queued into the live region behind it either.
		await expect(page.locator(LIVE_REGION)).toHaveText(spoken);

		release();

		// The result then refills both fields and the panel reports that, with no
		// clearing left over from the no-match.
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(panel(page)).toContainText(
			'Sona filled the source post URL and commissioned date from the FurAffinity post.'
		);
		await expect(panel(page)).not.toContainText('the last lookup filled');
	});

	// A move onto a tile that is still SEARCHING is NOT that case: the searching
	// arm renders the same sentence, and its region is atomic, so the panel
	// re-speaks whole when the sentence appears in it. The move stays quiet there
	// — an announcement alongside it would be the second telling.
	test('a move onto a searching tile says it once, in the panel and not the live region', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// The second tile's own post, on another date, held open across the move.
		const SECOND_POST_URL = 'https://www.furaffinity.net/view/54321/';
		const release = await deferredLookup(
			page,
			matchedBody({
				matches: [
					{
						site: 'FurAffinity',
						siteId: '54321',
						handles: ['kuttoya'],
						distance: 0,
						band: 'exact',
						postedAt: '2026-04-05T10:00:00Z',
						rating: 'general',
						postUrl: SECOND_POST_URL
					}
				]
			})
		);
		await tileLookup(page).nth(1).click();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'true');

		await page.locator('input[name="parentPick"]').nth(1).check();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		const spoken =
			"Sona cleared the source post URL and commissioned date the last lookup filled.";
		// It is on screen while the search is still out. The searching arm rendered
		// nothing about the fields until the result landed, so a sighted operator
		// watched both go blank with only the progress line to read. The sentence
		// is the reasonless one, word for word: the status line's version blames a
		// lookup that has not answered yet.
		await expect(panel(page)).toContainText('Looking up');
		await expect(panel(page)).toContainText(spoken);
		await expect(panel(page)).not.toContainText('because this lookup filled neither one');
		// And the announcer stays out of it, still holding what the upload left
		// there. The panel's status region is atomic, so rendering that sentence
		// re-speaks the panel whole; a say() alongside would be the same move
		// told twice.
		await expect(page.locator(LIVE_REGION)).toHaveText('Upload finished.');

		release();

		// The result fills both fields back, and its own sentence is the panel's
		// to say — the announcer never had a line here to be repeated.
		await expect(sourceInput(page)).toHaveValue(SECOND_POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-04-05');
		await expect(panel(page)).toContainText(
			'Sona filled the source post URL and commissioned date from the FurAffinity post.'
		);
		await expect(page.locator(LIVE_REGION)).toHaveText('Upload finished.');
	});

	// The move empties the fields while that tile's own lookup is still out, and
	// the result that lands afterwards calls applyShared again knowing nothing
	// about the move. It used to overwrite the record with one saying nothing was
	// emptied, so the failure showed no cleared sentence over two blank fields.
	test('a move onto a searching tile keeps the cleared sentence when its lookup fails', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		const release = await deferredLookup(
			page,
			{ enabled: true, error: 'rate_limited', forwarded: true },
			429
		);
		await tileLookup(page).nth(1).click();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'true');

		await page.locator('input[name="parentPick"]').nth(1).check();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		const spoken =
			"Sona cleared the source post URL and commissioned date the last lookup filled.";
		// The searching arm carries it, and the announcer stays quiet beside it,
		// still holding what the upload left there.
		await expect(panel(page)).toContainText(spoken);
		await expect(page.locator(LIVE_REGION)).toHaveText('Upload finished.');

		release();

		await expect(panel(page)).toContainText('Lookup paused');
		// The failure fills nothing, so what the move emptied is still the whole
		// story about the two fields — and the panel is where it is read now.
		await expect(panel(page)).toContainText(
			'Sona cleared the source post URL and commissioned date the last lookup filled, because this lookup filled neither one. You can fill them in before you save.'
		);
		// Said once, by the panel. The announcer never had a line here to repeat.
		await expect(page.locator(LIVE_REGION)).toHaveText('Upload finished.');
	});

	// The move's record is held until that tile's own result lands, and the
	// operator is free to type into a field it emptied while the search is still
	// out. Unanswered, the flag had the panel report a URL Sona cleared while the
	// operator's own typing sat in the input — and the sentence for a cleared
	// field is chosen before the one that says a field was held, so the typing
	// never got a word in. The record keeps the raw fact that the move emptied
	// the field; their typing is carried alongside it and applied where the
	// sentence speaks about the screen (SONA-220).
	test('a URL typed while the search is out is not reported as cleared', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// The second tile's result, held open across the move AND the typing.
		const release = await deferredLookup(page, matchedBody());
		await tileLookup(page).nth(1).click();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'true');

		await page.locator('input[name="parentPick"]').nth(1).check();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');

		// Typed by hand into the field the move emptied. This URL is the
		// operator's, and no lookup tagged it.
		const TYPED_URL = 'https://www.furaffinity.net/view/999999/';
		await sourceInput(page).fill(TYPED_URL);

		release();

		// The result has a date to fill and nowhere to put its URL, so the typed
		// one stays. The sentence claims the date and says nothing about the URL:
		// the panel speaks for the move as well as the result, and the move blanked
		// that field, so "left the source post URL as it was" would be a false
		// report of a field the operator watched empty (SONA-220).
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(sourceInput(page)).toHaveValue(TYPED_URL);
		await expect(panel(page)).toContainText(
			'Sona filled the commissioned date from the FurAffinity post. You can change it before you save.'
		);
		await expect(panel(page)).not.toContainText('cleared the source post URL');
		await expect(panel(page)).not.toContainText('left the source post URL as it was');
	});

	// The mirror, on the other field.
	test('a date typed while the search is out is not reported as cleared', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		const release = await deferredLookup(page, matchedBody());
		await tileLookup(page).nth(1).click();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'true');

		await page.locator('input[name="parentPick"]').nth(1).check();
		await expect(dateInput(page)).toHaveValue('');

		await dateInput(page).fill('2026-05-06');

		release();

		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-05-06');
		await expect(panel(page)).toContainText(
			'Sona filled the source post URL from the FurAffinity post. You can change it before you save.'
		);
		await expect(panel(page)).not.toContainText('cleared the commissioned date');
		await expect(panel(page)).not.toContainText('left the commissioned date as it was');
	});

	// Cancelling that search means its result is never coming, so the record the
	// move left with it goes too. Held on, the NEXT lookup on the same tile
	// consumed it and reported two fields as just emptied that had been blank
	// since the move.
	test('a cancelled search drops the record the parent move left with it', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		const release = await deferredLookup(page, matchedBody());
		await tileLookup(page).nth(1).click();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'true');

		await page.locator('input[name="parentPick"]').nth(1).check();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');

		await panel(page).getByRole('button', { name: 'Cancel lookup' }).click();
		release();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'false');

		// A second search on that tile, with nothing to show for it. Both fields
		// have been empty since the move, so this result emptied neither.
		await stubLookup(page, { enabled: true, matches: [], blueskySearched: true });
		await tileLookup(page).nth(1).click();
		await expect(panel(page)).toContainText('Nothing matched on FurAffinity');
		await expect(panel(page)).not.toContainText('the last lookup filled');
	});

	// The same record, carried through a group-mode round trip instead of a
	// cancel. Dropped only where the parent branch consumes it, the record
	// survived: the flip into the existing-piece mode made the landing result a
	// variant's, the flip back bailed because that tile has no results to
	// re-derive from, and the NEXT lookup on it — parent again — consumed a
	// record several steps old and re-reported a clearing the operator had
	// already been told about (SONA-220).
	test('a group-mode round trip drops the record the parent move left', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// The second tile's search is still out when the parent moves onto it, so
		// the move's record is held for the result on its way.
		const release = await deferredLookup(page, { enabled: true, matches: [], blueskySearched: true });
		await tileLookup(page).nth(1).click();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'true');

		await page.locator('input[name="parentPick"]').nth(1).check();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		const move =
			"Sona cleared the source post URL and commissioned date the last lookup filled.";
		await expect(panel(page)).toContainText(move);
		await expect(page.locator(LIVE_REGION)).toHaveText('Upload finished.');

		// Into the existing-piece mode while that search is out: no tile is the
		// parent there, so the result lands as a variant tile's.
		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();
		release();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'false');

		// Back to the new-set mode. The tile's lookup is a no-match, so the
		// re-derivation bails and nothing else looks at the record either.
		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		// What the panel says now is true: the move emptied both fields and that
		// no-match put nothing back.
		await expect(panel(page)).toContainText(
			'Sona cleared the source post URL and commissioned date the last lookup filled, because this lookup filled neither one.'
		);

		// A second search on that tile, with nothing to show for it either. Both
		// fields have been empty since the move, so THIS result emptied neither
		// and the panel has no clearing left to report.
		const releaseAgain = await deferredLookup(page, { enabled: true, matches: [], blueskySearched: true });
		await tileLookup(page).nth(1).click();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'true');
		releaseAgain();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'false');
		await expect(panel(page)).toContainText('Nothing matched on FurAffinity');
		await expect(panel(page)).not.toContainText('the last lookup filled');
		// And the move's line was not said a second time: it belongs to the panel
		// on this path, and the announcer never carried it.
		await expect(page.locator(LIVE_REGION)).not.toContainText('lookup filled');
	});

	// A move onto a tile whose lookup FAILED empties the fields too: the failure
	// has nothing to put back. That arm carries no status line of its own, so the
	// two fields went blank with the panel talking only about the failure.
	test('a parent move onto a failed tile says what it emptied, above the advice', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		await stubLookup(page, { enabled: true, error: 'rate_limited', forwarded: true }, 429);
		await tileLookup(page).nth(1).click();
		await expect(page.locator('.tile-lookup-failed')).toHaveText('Lookup paused');

		await page.locator('input[name="parentPick"]').nth(1).check();

		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		const emptied =
			'Sona cleared the source post URL and commissioned date the last lookup filled, because this lookup filled neither one. You can fill them in before you save.';
		await expect(panel(page)).toContainText(emptied);
		// Above the "try again in a minute" advice: what happened to the form is
		// read before what to do about the failure.
		const lines = await panel(page).locator('p.lookup-status').allInnerTexts();
		expect(lines.indexOf(emptied)).toBeGreaterThanOrEqual(0);
		expect(lines.indexOf(emptied)).toBeLessThan(
			lines.findIndex((l) => l.includes('Try again in a minute'))
		);
		// The panel reports it, so the announcer does not repeat it.
		await expect(page.locator(LIVE_REGION)).not.toContainText(
			"Sona cleared the source post URL and commissioned date the last lookup filled."
		);
	});

	// The tile is about 170px wide and the pill's text grows with the number of
	// sites. The consolidated rule's break-word does not shrink an item's
	// min-content width, so a four-site rating pushed the tile — and the document
	// — wider than a phone's viewport (SONA-220).
	test('a four-site rating wraps inside the tile rather than widening the page', async ({
		page
	}) => {
		const sites = ['FurAffinity', 'Weasyl', 'e621', 'Twitter'];
		await stubLookup(
			page,
			matchedBody({
				matches: sites.map((site, i) => ({
					site,
					siteId: `9000${i}`,
					handles: ['kuttoya'],
					distance: 0,
					band: 'exact',
					postedAt: '2026-03-04T10:00:00Z',
					rating: 'adult',
					postUrl: `https://example.invalid/${i}`
				}))
			})
		);
		await twoDoneTiles(page);
		await page.setViewportSize({ width: 390, height: 900 });

		// The variant tile, which is where the tile pill renders.
		await tileLookup(page).nth(1).click();
		const tag = page.locator('.tile-nsfw-row .rating-tag');
		await expect(tag).toHaveText('Rated Adult on FurAffinity, Weasyl, e621, Twitter');
		await expect(tag).toHaveCSS('overflow-wrap', 'anywhere');

		// Inside its own tile, to the pixel.
		const tile = await page.locator('.tile').nth(1).boundingBox();
		const box = await tag.boundingBox();
		if (!tile || !box) throw new Error('the tile or its pill has no box');
		expect(box.x + box.width).toBeLessThanOrEqual(tile.x + tile.width + 1);
		// And the page still does not scroll sideways.
		const overflow = await page.evaluate(() => {
			const el = document.scrollingElement;
			return el ? el.scrollWidth - el.clientWidth : 0;
		});
		expect(overflow).toBeLessThanOrEqual(0);
	});

	// The role used to be snapshotted when the request fired, so a lookup started
	// on the parent and then demoted mid-flight still wrote its post URL and date
	// into the shared fields — under a panel already pointing at the tile the
	// operator had just made the parent, and into a save that would credit that
	// tile with this one's post.
	test('a late result from a demoted tile leaves the shared fields alone', async ({ page }) => {
		await twoDoneTiles(page);
		const release = await deferredLookup(page, matchedBody());

		await tileLookup(page).nth(0).click();
		await expect(tileLookup(page).nth(0)).toHaveAttribute('aria-busy', 'true');

		// The parent moves while the first tile's request is still out.
		await page.locator('input[name="parentPick"]').nth(1).check();
		release();
		await expect(tileLookup(page).nth(0)).toHaveAttribute('aria-busy', 'false');

		// A demoted tile's outcome renders as plain text outside any live region,
		// so this is the only thing that tells a screen-reader operator the lookup
		// they started finished. The whole region is that one message, naming the
		// file it is about: applying it to the shared fields as well would have
		// said the same result twice, under two different names.
		await expect(page.locator(LIVE_REGION)).toHaveText(
			'front.png: kuttoya on FurAffinity, Exact match.'
		);

		// The result landed on the tile that asked for it, as a variant's does.
		await expect(page.locator('.tile-nsfw-row .rating-tag')).toHaveText(
			'Rated General on FurAffinity'
		);
		// And nowhere near the shared fields, which now describe the second tile.
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#shared-rating-tag')).toHaveCount(0);
		await expect(panel(page)).not.toContainText('kuttoya');
	});

	// The other half of the same rule. A result that lands while the group is
	// "a variant of an existing piece" has no shared fields to fill, so coming
	// back to a new set used to show a results panel over empty fields.
	test('returning to a new set re-derives the shared fields from the parent', async ({ page }) => {
		await oneDoneTile(page);
		const release = await deferredLookup(page, matchedBody());

		await pill(page).click();
		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		release();
		// The pill is gone with the group mode; the tile's own button reports the
		// request finishing.
		await expect(tileLookup(page).first()).toHaveAttribute('aria-busy', 'false');
		await expect(sourceInput(page)).toHaveValue('');

		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(panel(page)).toContainText('kuttoya');
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator('#source-lookup-tag')).toBeVisible();
		// The panel and its status region are mounted by this same swap, so a
		// region inserted together with its first content is commonly missed: two
		// fields the operator may save were refilled with nothing said.
		await expect(page.locator(LIVE_REGION)).toContainText(
			"Sona filled the shared fields from the parent image's result."
		);

		// And the artist the panel applied is still applied: the reset behind the
		// re-derivation used to relabel the button over a select that still held
		// that artist.
		// Applied by the operator's own click, which is the case the reset used to
		// lose: emptied first, because the result selects the artist itself.
		await page.selectOption('select[name="artistId"]', '');
		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();
		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();
	});

	// The round trip mounts the panel with its content, so its status region is
	// commonly missed. The artist the re-derivation selected is said in the same
	// single line as the refill, or a second say() would overwrite the first.
	test('returning to a new set names the artist it selected in the same line', async ({ page }) => {
		await oneDoneTile(page);
		const release = await deferredLookup(page, matchedBody());
		const select = page.locator('select[name="artistId"]');

		await pill(page).click();
		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		release();
		await expect(tileLookup(page).first()).toHaveAttribute('aria-busy', 'false');
		await expect(select).toHaveValue('');

		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(select).toHaveValue('1');
		await expect(page.locator('#artist-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator(LIVE_REGION)).toHaveText(
			"Sona filled the shared fields from the parent image's result. Sona set the artist to Test Artist. You can change it before you save."
		);
	});

	test('returning to a new set names the artist it took back out', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		await pill(page).click();
		await expect(select).toHaveValue('1');

		// Looked up again outside a new set, so the result lands on the tile. It
		// names no local artist.
		await stubLookup(page, matchedBody({ localArtists: [], nameMatches: [] }));
		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await tileLookup(page).nth(0).click();
		await expect(tileLookup(page).nth(0)).toHaveAttribute('aria-busy', 'false');
		await expect(select).toHaveValue('1');

		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(select).toHaveValue('');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		await expect(page.locator(LIVE_REGION)).toHaveText(
			"Sona filled the shared fields from the parent image's result. Sona cleared the artist the last lookup selected. You can pick one before you save."
		);
	});

	// A round trip that empties both fields, takes the artist out and fills
	// nothing back says so in the one sentence the removal path says.
	test('returning to a new set names the fields and artist it cleared in one sentence', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		await pill(page).click();
		await expect(select).toHaveValue('1');
		await expect(sourceInput(page)).toHaveValue(POST_URL);

		// Looked up again outside a new set: the post is another piece's source,
		// it carries no date, and it names no local artist, so the way back puts
		// nothing in place of what the first lookup filled.
		const base = matchedBody();
		await stubLookup(
			page,
			matchedBody({
				matches: [{ ...base.matches[0], postedAt: null }],
				localArtists: [],
				sourceClash: sourceClash(9001, 'Clash Piece')
			})
		);
		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await tileLookup(page).nth(0).click();
		await expect(tileLookup(page).nth(0)).toHaveAttribute('aria-busy', 'false');

		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(select).toHaveValue('');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator(LIVE_REGION)).toHaveText(
			'Sona cleared the source post URL and commissioned date the last lookup filled, and the artist it selected.'
		);
	});

	// Outside a new set, removing the parent file does not re-derive anything,
	// so the removed file's artist stayed selected and tagged, and saved with
	// the piece unless the operator went back to a new set first. The removal
	// itself takes it out now, while the mode is still "existing".
	test('an artist selected from a file removed outside a new set goes on the way back', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);
		const select = page.locator('select[name="artistId"]');
		await tileLookup(page).nth(0).click();
		await expect(select).toHaveValue('1');

		const existing = page.getByRole('radio', { name: 'Add as variants of an existing piece' });
		await existing.check();
		await page.getByRole('button', { name: 'Remove front.png' }).click();

		// Still outside a new set: the panel is not rendered, so the live region
		// is the only place that says why the select went empty. The same lookup
		// filled the two fields, which go in the same removal and the same line.
		const moved =
			'Sona cleared the artist the last lookup selected. You can pick one before you save.';
		await expect(existing).toBeChecked();
		await expect(select).toHaveValue('');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		await expect(page.locator(LIVE_REGION)).toHaveText(
			'Sona cleared the source post URL and commissioned date the last lookup filled, and the artist it selected.'
		);

		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(select).toHaveValue('');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		await expect(panel(page)).toContainText(moved);
	});

	// The operator typed both fields, so the lookup that selected the artist
	// wrote neither and owns no prefill. A partial answer on the same file must
	// not cost that artist on the way back.
	test('a partial answer found outside a new set keeps the artist the same file selected', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		await sourceInput(page).fill('https://example.com/mine');
		await dateInput(page).fill('2026-01-02');
		const select = page.locator('select[name="artistId"]');
		await pill(page).click();
		await expect(select).toHaveValue('1');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);

		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await stubLookup(
			page,
			blueskyOnlyBody(
				{ ...BLUESKY_EXACT, distance: 5, band: 'possible' },
				{ fuzzysearchFailure: 'unavailable' }
			)
		);
		await tileLookup(page).first().click();
		await expect(tileLookup(page).first()).toHaveAttribute('aria-busy', 'false');

		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(panel(page)).toBeVisible();
		await expect(select).toHaveValue('1');
		await expect(page.locator('#artist-lookup-tag')).toBeVisible();
	});

	// A lookup run while adding variants of an existing piece lands on the tile,
	// not on the shared fields. When it finds nothing, the artist the earlier
	// lookup selected used to stay selected and tagged under "Nothing matched".
	test('a no-match found outside a new set takes the selected artist out on the way back', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');
		await pill(page).click();
		await expect(select).toHaveValue('1');

		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await stubLookup(page, { enabled: true, matches: [], blueskySearched: true });
		await tileLookup(page).first().click();
		await expect(tileLookup(page).first()).toHaveAttribute('aria-busy', 'false');
		// Nothing applies a tile's result outside a new set.
		await expect(select).toHaveValue('1');

		await page.getByRole('radio', { name: 'New piece' }).check();
		const moved =
			'Sona cleared the artist the last lookup selected. You can pick one before you save.';
		await expect(panel(page)).toContainText('Nothing matched on FurAffinity');
		await expect(select).toHaveValue('');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		await expect(panel(page)).toContainText(moved);
		await expect(page.locator(LIVE_REGION)).toHaveText(moved);
	});

	// The round trip can refill one field and leave the other blank, and the two
	// halves used to be announced separately: the clearing went out first and the
	// refill overwrote it in the same tick, so the region held "filled the source
	// post URL" and the operator never heard that the date had gone (4.1.3). One
	// sentence now, the panel's own, naming both halves.
	test('returning to a new set names the refill and the clearing in one line', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// The same tile, looked up again while no tile is the parent — so the
		// result lands on the tile and not on the shared fields, which keep what
		// the first lookup filled. Its post carries no date.
		const DATELESS_POST = 'https://www.furaffinity.net/view/54321/';
		await stubLookup(
			page,
			matchedBody({
				matches: [
					{
						site: 'FurAffinity',
						siteId: '54321',
						handles: ['kuttoya'],
						distance: 0,
						band: 'exact',
						postedAt: null,
						rating: 'general',
						postUrl: DATELESS_POST
					}
				]
			})
		);
		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await tileLookup(page).nth(0).click();
		await expect(tileLookup(page).nth(0)).toHaveAttribute('aria-busy', 'false');
		await expect(sourceInput(page)).toHaveValue(POST_URL);

		await page.getByRole('radio', { name: 'New piece' }).check();

		// The re-derivation empties both and puts only the URL back.
		await expect(sourceInput(page)).toHaveValue(DATELESS_POST);
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		// One line, naming both: the field that was filled and the field that was
		// emptied. The panel says the same thing, but its region is mounted by this
		// same mode swap and a region inserted with its first content is missed.
		await expect(page.locator(LIVE_REGION)).toHaveText(
			'Sona filled the source post URL from the FurAffinity post and cleared the commissioned date the last lookup filled, because that post has no date. You can change the URL before you save.'
		);
	});

	// The mixed line is the panel's own sentence, and it used to be picked by
	// hand: a second result that is a DATED clash refills the date and empties the
	// URL, and the hand-picked branch said the result had no link to put there
	// while the panel said the post already belonged to another piece (SONA-220).
	test('returning to a new set names a dated clash the same way the panel does', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);

		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// Out of new-piece mode, so this second result lands on the tile rather
		// than on the shared fields. It claims the same post for another piece.
		await stubLookup(page, clashBody(9001, 'Clash Piece'));
		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await tileLookup(page).nth(0).click();
		await expect(tileLookup(page).nth(0)).toHaveAttribute('aria-busy', 'false');

		await page.getByRole('radio', { name: 'New piece' }).check();

		// The clash fills the date and has no URL to offer, so the one the first
		// lookup filled is gone from the form.
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		const sentence =
			'Sona filled the commissioned date and cleared the source post URL the last lookup filled. You can change the date.';
		// The region says what the round trip did to the fields, off the same
		// mapping the panel reads. The clash names the artist the first lookup
		// selected, so the round trip puts the same one back and the region says
		// nothing about the select. The panel's one clash line names that artist
		// too, in the sentence that covers both.
		await expect(page.locator(LIVE_REGION)).toHaveText(sentence);
		await expect(panel(page).locator('#lookup-clash-status')).toHaveText(
			'Sona set the artist to Test Artist, filled the commissioned date, and cleared the source post URL the last lookup filled. You can change the artist and date.'
		);
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(page.locator('#artist-lookup-tag')).toHaveText('From lookup');
		// Neither blames a match with no link when Sona found one and declined it.
		await expect(page.locator(LIVE_REGION)).not.toContainText('no link to put there');
		// The date it filled is not the subject: the field that went blank is, so
		// the line is drawn as a report rather than as advice.
		await expect(
			panel(page)
				.locator('p.lookup-status')
				.filter({ hasText: 'cleared the source post URL the last lookup filled' })
		).toHaveClass(/lookup-emptied/);
	});

	// The refill is announced because it happened. applyShared never overwrites a
	// field the operator typed over, so the same round trip run over two typed
	// fields writes nothing — and used to say Sona had filled them anyway.
	test('returning to a new set says nothing when it refills nothing', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);

		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);

		// Typed over, so the tags go and the values are the operator's.
		await sourceInput(page).fill('https://www.furaffinity.net/view/999999/');
		await dateInput(page).fill('2026-05-06');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);

		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(panel(page)).toContainText('kuttoya');

		// What the operator typed is still there, untagged, and nothing claimed a
		// refill that did not happen.
		await expect(sourceInput(page)).toHaveValue('https://www.furaffinity.net/view/999999/');
		await expect(dateInput(page)).toHaveValue('2026-05-06');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		await expect(page.locator(LIVE_REGION)).not.toContainText('Sona filled the shared fields');
	});

	// The same typed-over fields, with a second result that names a different
	// local artist. The round trip writes no field and changes only the artist,
	// so the region holds the artist sentence and nothing joined to it.
	test('a group-mode round trip that changes only the artist says only that', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		const select = page.locator('select[name="artistId"]');

		await pill(page).click();
		await expect(select).toHaveValue('1');
		await sourceInput(page).fill('https://www.furaffinity.net/view/999999/');
		await dateInput(page).fill('2026-05-06');

		// Looked up again outside a new set, so the result lands on the tile.
		await stubLookup(page, otherArtistBody());
		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await tileLookup(page).nth(0).click();
		await expect(tileLookup(page).nth(0)).toHaveAttribute('aria-busy', 'false');
		await expect(select).toHaveValue('1');

		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(select).toHaveValue('2');
		await expect(sourceInput(page)).toHaveValue('https://www.furaffinity.net/view/999999/');
		await expect(dateInput(page)).toHaveValue('2026-05-06');
		await expect(page.locator(LIVE_REGION)).toHaveText(
			'Sona set the artist to Avatar Artist. You can change it before you save.'
		);
	});

	// One field typed over, one still the lookup's. The round trip rewrites only
	// the one it cleared, and the plural sentence claimed the operator's own URL
	// had been replaced too.
	test('returning to a new set names the one field it refilled', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);

		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// Only the URL is typed over, so only its tag goes.
		await sourceInput(page).fill('https://www.furaffinity.net/view/999999/');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toBeVisible();

		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(panel(page)).toContainText('kuttoya');

		await expect(sourceInput(page)).toHaveValue('https://www.furaffinity.net/view/999999/');
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator(LIVE_REGION)).toContainText(
			"Sona filled the commissioned date from the parent image's result."
		);
		await expect(page.locator(LIVE_REGION)).not.toContainText('the shared fields');
	});

	// The mirror image, so each of the two singular sentences is pinned to the
	// field it is about rather than to whichever branch ran first.
	test('returning to a new set names the source URL when that is all it refilled', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);

		await pill(page).click();
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		await dateInput(page).fill('2026-05-06');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#source-lookup-tag')).toBeVisible();

		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(panel(page)).toContainText('kuttoya');

		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-05-06');
		await expect(page.locator(LIVE_REGION)).toContainText(
			"Sona filled the source post URL from the parent image's result."
		);
		await expect(page.locator(LIVE_REGION)).not.toContainText('the shared fields');
	});

	// The same rule from the other end: fields the operator filled BEFORE the
	// lookup are never overwritten either, so the round trip writes nothing.
	test('returning to a new set says nothing over fields filled before the lookup', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);

		await sourceInput(page).fill('https://www.furaffinity.net/view/888888/');
		await dateInput(page).fill('2026-01-02');
		await pill(page).click();
		await expect(panel(page)).toContainText('kuttoya');
		await expect(sourceInput(page)).toHaveValue('https://www.furaffinity.net/view/888888/');

		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(panel(page)).toContainText('kuttoya');

		await expect(sourceInput(page)).toHaveValue('https://www.furaffinity.net/view/888888/');
		await expect(dateInput(page)).toHaveValue('2026-01-02');
		await expect(page.locator(LIVE_REGION)).not.toContainText('Sona filled the shared fields');
	});

	// And the case where the result itself fills nothing: every match sits in the
	// possible band, so pickPrefillMatch returns null over two empty fields.
	test('returning to a new set says nothing when the result is too weak to fill', async ({
		page
	}) => {
		await stubLookup(
			page,
			matchedBody({
				matches: [
					{
						site: 'FurAffinity',
						siteId: '12345',
						handles: ['kuttoya'],
						distance: 6,
						band: 'possible',
						postedAt: '2026-03-04T10:00:00Z',
						rating: 'general',
						postUrl: POST_URL
					}
				]
			})
		);
		await oneDoneTile(page);

		await pill(page).click();
		await expect(panel(page)).toContainText('kuttoya');
		await expect(sourceInput(page)).toHaveValue('');

		await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		await page.getByRole('radio', { name: 'New piece' }).check();
		await expect(panel(page)).toContainText('kuttoya');

		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator(LIVE_REGION)).not.toContainText('Sona filled the shared fields');
	});

	// Closing the panel puts the tile's lookup back to idle and leaves the fields
	// it filled on screen. The round trip re-derived unconditionally: it cleared
	// both tagged fields, then applied an idle lookup that filled nothing.
	test('a group-mode round trip keeps fields a closed lookup filled', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await panel(page).getByRole('button', { name: 'Close' }).click();
		await expect(panel(page)).toBeHidden();

		// Each toggle re-renders the block the radios live in, so a radio can
		// detach between the locator and the click. Retry the check itself, and
		// wait for the mode's own content before asking for the other radio:
		// existing mode brings the parent select with it.
		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();
		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator('#source-lookup-tag')).toBeVisible();
	});

	// A retry that came back with FuzzySearch missing and only a Bluesky lead
	// keeps the fields the first lookup filled, and the round trip must not
	// empty them: that result refills nothing.
	test('a group-mode round trip keeps fields a partial answer left alone', async ({ page }) => {
		await stubLookup(page, matchedBody({ blueskySearched: false, skyseekFailure: 'rate_limited' }));
		await oneDoneTile(page);
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);

		await stubLookup(
			page,
			matchedBody({ matches: [BLUESKY_LEAD], localArtists: [], fuzzysearchFailure: 'rate_limited' })
		);
		await panel(page).getByRole('button', { name: 'Try again' }).click();
		await expect(panel(page)).toContainText("FuzzySearch didn't return results");
		await expect(sourceInput(page)).toHaveValue(POST_URL);

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();
		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator('#source-lookup-tag')).toBeVisible();
	});

	// Kept only while the fields are that tile's own. With the tile that filled
	// them removed in existing mode, the next parent's partial answer must not
	// inherit another file's URL and date on the way back to a new piece.
	test('a group-mode round trip does not hand a removed tile\'s prefill to the next parent', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);
		// With two tiles each has its own lookup button; the first is the parent.
		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);

		await stubLookup(
			page,
			matchedBody({ matches: [BLUESKY_LEAD], localArtists: [], fuzzysearchFailure: 'rate_limited' })
		);
		const answered = page.waitForResponse('**/api/admin/artist-lookup');
		await tileLookup(page).nth(1).click();
		await answered;
		// Rendered on its tile, not just answered: a result still landing after
		// the mode switch below could empty the fields itself and hide a removal
		// that left them in place.
		await expect(page.locator('.tile-result')).toBeVisible();

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();
		await page.getByRole('button', { name: 'Remove front.png' }).click();
		await expect(page.getByRole('button', { name: 'Remove front.png' })).toHaveCount(0);
		// The removal empties them, still in existing-piece mode, where they
		// would save with the files that remain. Going back to a new piece is
		// not what clears them.
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
	});

	// Close puts the lookup back to idle, and the idle arm draws whatever that
	// lookup emptied. The record left standing, Close left the panel on screen as
	// a bordered card holding that sentence, with no way to dismiss it (SONA-220).
	test('closing a lookup that emptied the fields collapses the panel', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await oneDoneTile(page);
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// A no-match is a result with nothing to prefill, so it empties both fields
		// and the panel says so.
		await stubLookup(page, { enabled: true, matches: [], blueskySearched: true });
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(panel(page)).toContainText(
			'Sona cleared the source post URL and commissioned date the last lookup filled, because this lookup filled neither one.'
		);

		await panel(page).getByRole('button', { name: 'Close' }).click();
		await expect(panel(page)).toBeHidden();
	});

	// Cancel does NOT end that way. The searching arm it ends is the one arm that
	// draws a parent move's record, and the two fields the move emptied are still
	// blank after the cancel: dropping the record collapsed the panel and took
	// the only reason for those blank fields with it (4.1.3). The panel falls to
	// its idle arm holding the sentence, and Close is the way out of it
	// (SONA-220).
	test('cancelling a lookup that emptied the fields keeps the sentence until Close', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// The parent moves onto the second tile while its search is still out, so
		// the move empties both fields and the searching arm says so.
		const release = await deferredLookup(page, matchedBody());
		await tileLookup(page).nth(1).click();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'true');

		await page.locator('input[name="parentPick"]').nth(1).check();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		const moved = 'Sona cleared the source post URL and commissioned date the last lookup filled.';
		await expect(panel(page)).toContainText(moved);

		await panel(page).getByRole('button', { name: 'Cancel lookup' }).click();
		release();

		// The idle arm: the sentence still on screen over the two fields it
		// describes, with Close as its one action and nothing left to cancel.
		await expectMovedEmptiedSentence(page);
		await expect(panel(page).getByRole('button', { name: 'Cancel lookup' })).toHaveCount(0);
		const close = panel(page).getByRole('button', { name: 'Close' });
		await expect(close).toBeVisible();
		// And the page's own live region does not say it a second time: the panel's
		// status region is where this sentence lives.
		await expect(page.locator(LIVE_REGION)).not.toContainText('the last lookup filled');

		await close.click();
		await expect(panel(page)).toBeHidden();
		await expect(page.locator('body')).not.toContainText(moved);
	});

	// The other way into that idle card, and the one with no test on it: a parent
	// move onto a tile that was never looked up. No lookup runs, no result lands,
	// so the card the sentence sits in has only its own Close to go by — without
	// one the operator's ways out were typing into a field or starting another
	// lookup (SONA-220).
	test('the idle card a parent move leaves closes on its own Close', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// The second tile has never been looked up, so the move empties both fields
		// with no result on its way and the idle arm is what says so.
		await page.locator('input[name="parentPick"]').nth(1).check();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expectMovedEmptiedSentence(page);

		await panel(page).getByRole('button', { name: 'Close' }).click();
		await expect(panel(page)).toBeHidden();
		await expect(page.locator('body')).not.toContainText('the last lookup filled');
	});

	// The edit page's two drops, which only source assertions covered: Close and
	// "Add as a variant" both go idle with a record standing, and the idle arm
	// draws it there too (SONA-220).
	test('the edit page collapses the panel on Close too', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await gotoEditHydrated(page);
		await aNoMatchEmptiesWhatTheLastLookupFilled(page);

		await panel(page).getByRole('button', { name: 'Close' }).click();
		await expect(panel(page)).toBeHidden();
	});

	test('the edit page collapses the panel when the clash becomes the parent', async ({ page }) => {
		await stubLookup(page, xMatchBody());
		await gotoEditHydrated(page);

		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(X_POST);

		// The same post, now claimed by another piece: the prefill puts no URL
		// back, so the field the first lookup filled empties and the panel says so.
		await stubLookup(page, { ...xMatchBody(), sourceClash: sourceClash(9001, 'Clash Piece') });
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(panel(page)).toContainText('cleared the source post URL the last lookup filled');

		await panel(page).getByRole('button', { name: 'Add as a variant' }).click();
		await expect(page.locator('select[name="parentImageId"]')).toHaveValue('9001');
		await expect(panel(page)).toBeHidden();
	});

	// parentIndex is submitted as the hidden field the server picks the parent
	// with, so a tile removed ahead of the parent must move it along: otherwise
	// the piece that saves is a different file than the shared artist, date and
	// source URL describe.
	test('removing a tile ahead of the parent keeps the parent and its fields', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await page.route('**/api/upload', (route) =>
			route.fulfill({ contentType: 'application/json', body: JSON.stringify({ url: '/x1.png' }) })
		);
		await page.goto('/admin/upload');
		await waitForDropAttachment(page, '.dropzone');
		await dropOn(page, '.dropzone', [
			{ name: 'first.png', type: 'image/png' },
			{ name: 'middle.png', type: 'image/png' },
			{ name: 'last.png', type: 'image/png' }
		]);
		await expect(page.locator('input[name="imageUrl_2"]')).toHaveValue('/x1.png', {
			timeout: 15_000
		});

		// The middle tile is the parent, and its result fills the shared fields.
		await page.getByRole('radio', { name: 'Parent: middle.png' }).check();
		await tileLookup(page).nth(1).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		await page.getByRole('button', { name: 'Remove first.png' }).click();
		// The button removed itself with its tile, so focus lands on the Remove
		// button of the tile that slid into its place rather than on <body>.
		await expect(page.getByRole('button', { name: 'Remove middle.png' })).toBeFocused();

		await expect(page.getByRole('radio', { name: 'Parent: middle.png' })).toBeChecked();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator('#source-lookup-tag')).toBeVisible();
	});

	// Removing the parent tile itself routes through the same pickParent the
	// radio does, so the fields re-derive from the tile the parent pick lands on.
	// The tile that lands there has no lookup of its own, and the panel's idle arm
	// is what says why the two fields just went blank (4.1.3).
	test('removing the parent tile re-derives the fields and says what it emptied', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await page.route('**/api/upload', (route) =>
			route.fulfill({ contentType: 'application/json', body: JSON.stringify({ url: '/x1.png' }) })
		);
		await page.goto('/admin/upload');
		await waitForDropAttachment(page, '.dropzone');
		await dropOn(page, '.dropzone', [
			{ name: 'first.png', type: 'image/png' },
			{ name: 'second.png', type: 'image/png' }
		]);
		await expect(page.locator('input[name="imageUrl_1"]')).toHaveValue('/x1.png', {
			timeout: 15_000
		});

		// The first tile is the parent, and its result fills the shared fields.
		await tileLookup(page).first().click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator('#source-lookup-tag')).toBeVisible();

		await page.getByRole('button', { name: 'Remove first.png' }).click();
		await expect(page.getByRole('button', { name: 'Remove first.png' })).toHaveCount(0);

		// The surviving tile is the parent now, and it has no result: the fields
		// describe whatever the parent is, so they empty rather than keep the
		// removed tile's post.
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		// Said once, and by the panel: its idle arm draws the sentence and its
		// status region speaks it.
		await expectMovedEmptiedSentence(page);
		await expect(page.locator(LIVE_REGION)).not.toContainText('the last lookup filled');
	});

	// In the existing-piece mode no tile is the parent and the panel is not
	// rendered, but the two fields are still on the form and still submitted. A
	// removed file's lookup-filled source URL and date used to stay there, tagged
	// "From lookup", and save with the files that remained (SONA-243). The
	// removal takes them out now, with the artist that lookup selected, and says
	// all of it in one line.
	test('removing the file whose lookup filled the fields outside a new set clears them', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		// The first tile is the parent, and its result fills the shared fields.
		await tileLookup(page).first().click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();

		await page.getByRole('button', { name: 'Remove front.png' }).click();
		await expect(page.getByRole('button', { name: 'Remove front.png' })).toHaveCount(0);

		// Still outside a new set, where a save would have carried them.
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		// The whole text of the region: one sentence for the fields and the artist.
		const fields = 'Sona cleared the source post URL and commissioned date the last lookup filled.';
		await expect(page.locator(LIVE_REGION)).toHaveText(
			'Sona cleared the source post URL and commissioned date the last lookup filled, and the artist it selected.'
		);

		// The surviving tile has no result, so the way back refills nothing, and
		// the panel it mounts shows what the removal emptied.
		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		await expect(panel(page)).toContainText(fields);
	});

	// The fields describe the first file, so a different file going leaves them.
	test('removing another file outside a new set leaves the lookup-filled fields', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);
		await tileLookup(page).first().click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();

		await page.getByRole('button', { name: 'Remove back.png' }).click();
		await expect(page.getByRole('button', { name: 'Remove back.png' })).toHaveCount(0);

		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveText('From lookup');
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await expect(page.locator(LIVE_REGION)).not.toContainText('cleared');
	});

	// The record of what the first removal cleared is the panel's sentence on the
	// way back to a new piece. A second removal, of a file whose lookup filled
	// nothing, has nothing of its own to record and must not wipe that one.
	test('removing a second file outside a new set keeps what the first removal cleared', async ({
		page
	}) => {
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await page.route('**/api/upload', (route) =>
			route.fulfill({ contentType: 'application/json', body: JSON.stringify({ url: '/x1.png' }) })
		);
		await expect(async () => {
			await page.goto('/admin/upload');
			await waitForDropAttachment(page, '.dropzone');
			await dropOn(page, '.dropzone', [
				{ name: 'first.png', type: 'image/png' },
				{ name: 'middle.png', type: 'image/png' },
				{ name: 'last.png', type: 'image/png' }
			]);
			await expect(page.locator('input[name="imageUrl_2"]')).toHaveValue('/x1.png', {
				timeout: 15_000
			});
		}).toPass({ timeout: 30_000 });

		await tileLookup(page).first().click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();

		const fields = 'Sona cleared the source post URL and commissioned date the last lookup filled.';
		await page.getByRole('button', { name: 'Remove first.png' }).click();
		await expect(page.getByRole('button', { name: 'Remove first.png' })).toHaveCount(0);
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator(LIVE_REGION)).toHaveText(fields);

		// Every write to the region from here on. The announcer keys its node on
		// each say(), so even the same line said again is a mutation.
		await page.evaluate((selector) => {
			const region = document.querySelector(selector)!;
			const w = window as unknown as { __regionWrites: number };
			w.__regionWrites = 0;
			new MutationObserver((records) => {
				w.__regionWrites += records.length;
			}).observe(region, { childList: true, characterData: true, subtree: true });
		}, LIVE_REGION);
		await page.getByRole('button', { name: 'Remove middle.png' }).click();
		await expect(page.getByRole('button', { name: 'Remove middle.png' })).toHaveCount(0);
		// Nothing new said: the region still holds the first removal's line, and
		// nothing was written to it, not even that line again.
		await expect(page.locator(LIVE_REGION)).toHaveText(fields);
		expect(
			await page.evaluate(() => (window as unknown as { __regionWrites: number }).__regionWrites)
		).toBe(0);

		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(panel(page)).toContainText(fields);
	});

	// A date the operator typed after the removal is theirs. The way back lands on
	// a file whose result fills nothing, and its one line names only the field
	// the removal emptied that is still empty, not the date on screen.
	test('returning to a new set does not call a date typed after a removal cleared', async ({
		page
	}) => {
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await twoDoneTiles(page);
		await tileLookup(page).first().click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		// The second file's result is a possible match: it fills nothing.
		await stubLookup(
			page,
			matchedBody({
				matches: [
					{
						site: 'FurAffinity',
						siteId: '12345',
						handles: ['kuttoya'],
						distance: 6,
						band: 'possible',
						postedAt: '2026-03-04T10:00:00Z',
						rating: 'general',
						postUrl: POST_URL
					}
				],
				localArtists: []
			})
		);
		await tileLookup(page).nth(1).click();
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-busy', 'false');
		await expect(sourceInput(page)).toHaveValue(POST_URL);

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();

		await page.getByRole('button', { name: 'Remove front.png' }).click();
		await expect(page.getByRole('button', { name: 'Remove front.png' })).toHaveCount(0);
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator(LIVE_REGION)).toHaveText(
			'Sona cleared the source post URL and commissioned date the last lookup filled.'
		);

		await dateInput(page).fill('2025-01-02');

		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(dateInput(page)).toHaveValue('2025-01-02');
		await expect(sourceInput(page)).toHaveValue('');
		await expect(page.locator(LIVE_REGION)).toHaveText(
			'Sona cleared the source post URL the last lookup filled.'
		);
	});

	// An artist the operator picked by hand is theirs, whichever file's lookup
	// selected the one it replaced. Removing that file takes its fields only.
	test('removing the looked-up file outside a new set keeps an artist picked by hand', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);
		const select = page.locator('select[name="artistId"]');
		await tileLookup(page).first().click();
		await expect(select).toHaveValue('1');
		await expect(page.locator('#artist-lookup-tag')).toHaveText('From lookup');

		await select.selectOption('2');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();

		await page.getByRole('button', { name: 'Remove front.png' }).click();
		await expect(page.getByRole('button', { name: 'Remove front.png' })).toHaveCount(0);

		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');
		await expect(select).toHaveValue('2');
		await expect(page.locator('#artist-lookup-tag')).toHaveCount(0);
		await expect(page.locator(LIVE_REGION)).toHaveText(
			'Sona cleared the source post URL and commissioned date the last lookup filled.'
		);
	});

	// "Use Test Artist" is the operator's own pick, so the removal keeps it in the
	// select. The file that stays has a possible match of its own naming the same
	// artist, and nobody has checked that post: the panel keeps it an offer with
	// its check, because accepting it fills the date and URL from that post.
	test('removing the looked-up file outside a new set keeps the other file\'s possible match an offer', async ({
		page
	}) => {
		await stubLookup(page, possibleBody('mossfern_art', [{ id: 1, name: 'Test Artist' }]));
		await twoDoneTiles(page);
		const select = page.locator('select[name="artistId"]');
		await tileLookup(page).nth(0).click();
		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();
		await expect(select).toHaveValue('1');
		await expect(sourceInput(page)).toHaveValue(POSSIBLE_POST);
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();

		// The file that stays has a result naming the same artist, so the panel
		// offers them again once it is the parent.
		const answered = page.waitForResponse('**/api/admin/artist-lookup');
		await tileLookup(page).nth(1).click();
		await answered;

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();
		await page.getByRole('button', { name: 'Remove front.png' }).click();
		await expect(page.getByRole('button', { name: 'Remove front.png' })).toHaveCount(0);
		await expect(sourceInput(page)).toHaveValue('');
		await expect(select).toHaveValue('1');

		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(select).toHaveValue('1');
		const use = panel(page).getByRole('button', { name: 'Use Test Artist' });
		await expect(use).toBeVisible();
		await expect(use).toHaveAccessibleDescription(POSSIBLE_CHECK);
		await expect(panel(page).locator('#lookup-possible-check')).toHaveText(POSSIBLE_CHECK);
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toHaveCount(0);
		await expect(sourceInput(page)).toHaveValue('');

		// The click is the check: it fills from this file's post and says so.
		await use.click();
		await expect(sourceInput(page)).toHaveValue(POSSIBLE_POST);
		await expect(dateInput(page)).toHaveValue('2022-06-21');
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();
		await expect(panel(page).locator('#lookup-possible-check')).toHaveCount(0);
	});

	// The same removal where the file that stays has a confident result naming
	// that artist: the panel keeps saying the operator's pick is in use, where it
	// read "Use Test Artist" over a select that already held them.
	test('removing the looked-up file outside a new set keeps "Using" on an artist the operator chose', async ({
		page
	}) => {
		await stubLookup(page, possibleBody('mossfern_art', [{ id: 1, name: 'Test Artist' }]));
		await twoDoneTiles(page);
		const select = page.locator('select[name="artistId"]');
		await tileLookup(page).nth(0).click();
		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();
		await expect(select).toHaveValue('1');
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();

		await page.unroute('**/api/admin/artist-lookup');
		await stubLookup(page, xMatchBody(SECOND_POST));
		const answered = page.waitForResponse('**/api/admin/artist-lookup');
		await tileLookup(page).nth(1).click();
		await answered;

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();
		await page.getByRole('button', { name: 'Remove front.png' }).click();
		await expect(page.getByRole('button', { name: 'Remove front.png' })).toHaveCount(0);
		await expect(select).toHaveValue('1');

		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(select).toHaveValue('1');
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toHaveCount(0);
	});

	// The tag is the record that a field is still the lookup's. A URL the
	// operator typed over is theirs, so only the date goes, and the line names
	// only the date. No artist in this result, so the line is that one sentence.
	test('a field the operator typed over stays when its file is removed outside a new set', async ({
		page
	}) => {
		await stubLookup(page, matchedBody({ localArtists: [] }));
		await twoDoneTiles(page);
		await tileLookup(page).first().click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		const own = 'https://art.example/posts/77';
		await sourceInput(page).fill(own);
		await expect(page.locator('#source-lookup-tag')).toHaveCount(0);

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();

		await page.getByRole('button', { name: 'Remove front.png' }).click();
		await expect(page.getByRole('button', { name: 'Remove front.png' })).toHaveCount(0);

		await expect(sourceInput(page)).toHaveValue(own);
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator('#commissioned-lookup-tag')).toHaveCount(0);
		await expect(page.locator(LIVE_REGION)).toHaveText(
			'Sona cleared the commissioned date the last lookup filled.'
		);

		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(sourceInput(page)).toHaveValue(own);
		await expect(dateInput(page)).toHaveValue('');
	});

	// The file that remains has a result of its own, read while it was a variant.
	// Back in a new set it is the parent, and the fields take its post and date
	// in place of the ones the removal emptied.
	test("a remaining file's own result fills the fields on the way back to a new set", async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);
		await tileLookup(page).nth(0).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);

		await page.unroute('**/api/admin/artist-lookup');
		await stubLookup(page, xMatchBody(SECOND_POST));
		const answered = page.waitForResponse('**/api/admin/artist-lookup');
		await tileLookup(page).nth(1).click();
		await answered;
		// Applied, not only answered: the fields below must come from the way back
		// to a new set, not from a lookup that lands after the switch.
		await expect(page.locator('.tile-result')).toBeVisible();
		await expect(sourceInput(page)).toHaveValue(POST_URL);

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();
		await page.getByRole('button', { name: 'Remove front.png' }).click();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');

		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(sourceInput(page)).toHaveValue(X_POST_2);
		await expect(dateInput(page)).toHaveValue('2026-03-05');
		await expect(page.locator('#source-lookup-tag')).toHaveText('From lookup');
	});

	// The removal emptied both fields, and the remaining file's post has a URL
	// but no date. The way back fills the URL, and the date is still one the
	// removal cleared: the panel must not say it was left as it was.
	test("the way back to a new set still says the removal cleared a date the remaining file's post lacks", async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);
		await tileLookup(page).nth(0).click();
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		await page.unroute('**/api/admin/artist-lookup');
		await stubLookup(page, xMatchBody({ ...SECOND_POST, postedAt: null }));
		await tileLookup(page).nth(1).click();
		await expect(page.locator('.tile-result')).toBeVisible();

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();
		await page.getByRole('button', { name: 'Remove front.png' }).click();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');

		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(sourceInput(page)).toHaveValue(X_POST_2);
		await expect(dateInput(page)).toHaveValue('');
		await expect(panel(page)).toContainText(
			'Sona filled the source post URL from the Twitter post and cleared the commissioned date the last lookup filled, because that post has no date.'
		);
		await expect(panel(page)).not.toContainText('left the commissioned date as it was');
		// The live region says the same: the operator never touched the date.
		await expect(page.locator(LIVE_REGION)).toContainText(
			'cleared the commissioned date the last lookup filled'
		);

		// A second round trip with nothing changed: the panel still draws the
		// record, but the live region does not report the same clear again.
		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();
		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(sourceInput(page)).toHaveValue(X_POST_2);
		await expect(panel(page)).toContainText('cleared the commissioned date the last lookup filled');
		await expect(page.locator(LIVE_REGION)).toContainText('Sona filled the source post URL');
		await expect(page.locator(LIVE_REGION)).not.toContainText('cleared the commissioned date');
	});

	// The same way back, with a date typed into the emptied field and deleted
	// again before it. The empty date is the operator's from then on, so neither
	// the panel nor the live region may say Sona cleared it.
	test('the way back to a new set keeps a date the operator emptied after the removal as theirs', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);
		await tileLookup(page).nth(0).click();
		await expect(dateInput(page)).toHaveValue('2026-03-04');

		await page.unroute('**/api/admin/artist-lookup');
		await stubLookup(page, xMatchBody({ ...SECOND_POST, postedAt: null }));
		await tileLookup(page).nth(1).click();
		await expect(page.locator('.tile-result')).toBeVisible();

		await expect(async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(page.getByRole('combobox', { name: 'Variant of' })).toBeVisible();
		await page.getByRole('button', { name: 'Remove front.png' }).click();
		await expect(sourceInput(page)).toHaveValue('');
		await expect(dateInput(page)).toHaveValue('');

		await dateInput(page).fill('2020-01-02');
		await dateInput(page).fill('');

		await expect(async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
		}).toPass({ timeout: 10_000 });
		await expect(sourceInput(page)).toHaveValue(X_POST_2);
		await expect(dateInput(page)).toHaveValue('');
		await expect(page.locator(LIVE_REGION)).toContainText('Sona filled the source post URL');
		await expect(panel(page)).not.toContainText('cleared the commissioned date');
		await expect(page.locator(LIVE_REGION)).not.toContainText('cleared the commissioned date');
	});

	// The declined-duplicate path used to drop the tile with a bare array filter,
	// skipping the parent bookkeeping every other removal goes through. With the
	// second tile picked as parent and the first declined, parentIndex stayed at
	// 1 with one tile left: the shared panel went quiet and the save action
	// dereferenced a tile that was no longer there.
	test('a declined duplicate leaves the parent pick pointing at a real tile', async ({ page }) => {
		let releaseFirst = () => {};
		const firstChecked = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		// Held until the operator has picked the second tile as the parent, so the
		// decline lands while the group is already two tiles wide.
		await page.route('**/api/check-duplicate', async (route) => {
			const body = route.request().postDataJSON() as { fileName?: string };
			if (body?.fileName !== 'first.png') {
				return route.fulfill({
					contentType: 'application/json',
					body: JSON.stringify({ exists: false })
				});
			}
			await firstChecked;
			return route.fulfill({
				contentType: 'application/json',
				body: JSON.stringify({ exists: true })
			});
		});
		await stubLookup(page, matchedBody());
		await page.route('**/api/upload', (route) =>
			route.fulfill({ contentType: 'application/json', body: JSON.stringify({ url: '/x1.png' }) })
		);
		// Dismissing the confirm is declining the duplicate.
		page.on('dialog', (dialog) => void dialog.dismiss());

		await page.goto('/admin/upload');
		await waitForDropAttachment(page, '.dropzone');
		await dropOn(page, '.dropzone', [
			{ name: 'first.png', type: 'image/png' },
			{ name: 'second.png', type: 'image/png' }
		]);
		// Both tiles exist from the first render, so the parent can be picked while
		// the first file is still held on its duplicate check. Uploads run one at a
		// time within a batch, so nothing has finished yet.
		const secondRadio = page.getByRole('radio', { name: 'Parent: second.png' });
		await expect(secondRadio).toBeVisible({ timeout: 15_000 });
		await secondRadio.check();

		releaseFirst();

		// One tile left, and it is the one the parent field names. Stale, the index
		// still reads 1 and points past the end of a one-tile group.
		await expect(page.locator('input[name="imageUrl_1"]')).toHaveCount(0);
		await expect(page.locator('input[name="imageUrl_0"]')).toHaveValue('/x1.png', {
			timeout: 15_000
		});
		await expect(page.locator('input[name="parentIndex"]')).toHaveValue('0');
		// The shared panel still works, which it cannot when parentIndex points
		// past the end: the lookup fills the shared fields from the tile that is
		// actually there. One tile left, so it is the shared pill, not a per-tile
		// button.
		await pill(page).click();
		await expect(sourceInput(page)).toHaveValue(POST_URL);
		await expect(dateInput(page)).toHaveValue('2026-03-04');
	});

	// Same as the edit page's: the option list is a page-load snapshot, and the
	// clash the panel is offering can postdate it.
	test('adds a clash the upload page never loaded as a variant parent anyway', async ({
		page
	}) => {
		await stubLookup(
			page,
			matchedBody({
				sourceClash: {
					imageId: 999,
					title: 'Uploaded In Another Tab',
					isVariant: false,
					parentImageId: null,
					variantCount: 0,
					thumbnailUrl: null,
					artistName: 'Test Artist',
					width: 1200,
					height: 900
				}
			})
		);
		await oneDoneTile(page);

		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await panel(page).getByRole('button', { name: 'Add as a variant' }).click();

		// The panel closed and the group switched to "a variant of an existing
		// piece", so this select is what the save reads the parent from. Found by
		// its accessible name: focus lands here with an option this page never
		// loaded, and a screen reader has to be able to say what field holds it.
		const parent = page.getByRole('combobox', { name: 'Variant of' });
		await expect(parent).toHaveValue('999');
		await expect(parent.locator('option[value="999"]')).toHaveText('Uploaded In Another Tab');
		await expect(page.locator('input[name="existingParentId"]')).toHaveValue('999');
	});

	// The same rule as the edit page's: a second lookup drops a carried option
	// the operator did not choose, and keeps the one they did — dropping that
	// would blank the select and save no parent at all.
	test('a second upload lookup keeps a chosen clash parent and drops an unchosen one', async ({
		page
	}) => {
		await stubLookup(page, clashBody(999, 'Uploaded In Another Tab'));
		await oneDoneTile(page);

		await pill(page).click();
		await panel(page).getByRole('button', { name: 'Add as a variant' }).click();
		const parent = page.getByRole('combobox', { name: 'Variant of' });
		await expect(parent).toHaveValue('999');

		// "Add as a variant" switched the group to an existing piece, which takes
		// the fieldset pill away. Back to a new piece to run the second lookup.
		const backToNew = async () => {
			await page.getByRole('radio', { name: 'New piece' }).check();
			await expect(pill(page)).toBeVisible();
		};
		const backToExisting = async () => {
			await page.getByRole('radio', { name: 'Add as variants of an existing piece' }).check();
		};

		await backToNew();
		await stubLookup(page, clashBody(998, 'Also In Another Tab'));
		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await backToExisting();
		await expect(parent).toHaveValue('999');
		await expect(parent.locator('option[value="999"]')).toHaveCount(1);

		// Off the carried option, and the next lookup has no reason to keep it.
		await parent.selectOption('');
		await backToNew();
		await stubLookup(page, matchedBody());
		await pill(page).click();
		await expect(panel(page)).toBeVisible();
		await backToExisting();
		await expect(parent.locator('option[value="999"]')).toHaveCount(0);
		await expect(parent).toHaveValue('');
	});

	// "Using {name}" is about the result on screen. Sparing it in the prefill
	// reset — which every lookup runs — carried it onto the NEXT result, so a
	// second lookup opened already claiming an artist had been applied to it.
	// Only the group-mode round trip, which re-shows the same result, holds it.
	test('a second lookup opens unapplied even when the select still holds that artist', async ({
		page
	}) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).click();
		// The artist is the operator's own pick here: the select is emptied and
		// the button clicked. One the result selected itself is selected again
		// by the next result, and "Using" is then true of that result.
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		await page.selectOption('select[name="artistId"]', '');
		await panel(page).getByRole('button', { name: 'Use Test Artist' }).click();
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toBeVisible();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');

		// Same artist, new result: the select keeps him, the panel does not claim
		// he has been applied to this one.
		await tileLookup(page).nth(0).click();
		await expect(panel(page).getByRole('button', { name: 'Use Test Artist' })).toBeVisible();
		await expect(panel(page).getByRole('button', { name: 'Using Test Artist' })).toHaveCount(0);
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');

		// And a result naming somebody else offers them unapplied, with no stale
		// "Using" left anywhere in the panel.
		await stubLookup(page, otherArtistBody());
		await tileLookup(page).nth(0).click();
		await expect(panel(page).getByRole('button', { name: 'Use Avatar Artist' })).toBeVisible();
		await expect(panel(page).getByRole('button', { name: /^Using / })).toHaveCount(0);
		// The operator's pick is not replaced by the artist this result names.
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');
		// The "Sets the artist to {name}." hint is the edit page's: the upload
		// page never passes editMode, so it renders nowhere here.
		await expect(panel(page)).not.toContainText('Sets the artist to');
	});

	test('a variant crediting somebody else says so on its tile', async ({ page }) => {
		await stubLookup(page, matchedBody());
		await twoDoneTiles(page);

		// The parent's result selects its artist, and the warn line compares
		// against it.
		await tileLookup(page).nth(0).click();
		await expect(page.locator('select[name="artistId"]')).toHaveValue('1');

		// The later route wins: the variant's match names a different artist.
		await stubLookup(page, otherArtistBody());
		await tileLookup(page).nth(1).click();
		await expect(page.locator('.tile-result-warn')).toHaveText(
			'Different artist: kuttoya on FurAffinity'
		);
	});

	// The shared artist is far more often picked from the select than applied
	// from the panel, and the warning used to be silent in exactly that case.
	test('says so for an artist picked from the select by hand', async ({ page }) => {
		await twoDoneTiles(page);
		await page.locator('select[name="artistId"]').selectOption({ label: 'Test Artist' });

		await stubLookup(page, otherArtistBody());
		await tileLookup(page).nth(1).click();
		await expect(page.locator('.tile-result-warn')).toHaveText(
			'Different artist: kuttoya on FurAffinity'
		);
	});

	// A key removed in another tab comes back as enabled:false on the next
	// lookup. The tile used to call that "Lookup failed · Try again", and the
	// retry met the same missing key every time; then the remedy replaced the
	// button, and because it opens in a new tab the operator who saved a key and
	// came back had nothing left to click. Both controls, now.
	test('a variant tile whose key went away offers Settings beside its retry', async ({ page }) => {
		await stubLookup(page, { enabled: false });
		await twoDoneTiles(page);

		await tileLookup(page).nth(1).focus();
		await tileLookup(page).nth(1).click();

		await expect(page.locator('.tile-lookup-failed')).toHaveText('No key');
		await expect(page.locator('.tile-lookup-reason')).toHaveText(
			'This site no longer has a FuzzySearch key. Add one in Settings, or add the artist by hand.'
		);
		const settings = page.locator('a.tile-settings-link');
		await expect(settings).toHaveAttribute('href', '/admin/settings?tab=connections');
		// A new tab, or following the remedy would throw the batch away — and the
		// name says so out loud, the way every other new-tab link on the admin does.
		await expect(settings).toHaveAttribute('target', '_blank');
		await expect(settings).toHaveAttribute('rel', 'noopener noreferrer');
		await expect(settings).toHaveAccessibleName('Open Settings (opens in a new tab)');
		// The key is read per request, so the tile keeps the retry that picks the
		// lookup back up, and focus stays on the button the operator clicked.
		await expect(tileLookup(page)).toHaveCount(2);
		await expect(tileLookup(page).nth(1)).toContainText('Try again');
		await expect(tileLookup(page).nth(1)).toBeFocused();
		// The reason rides in the button's description, or a screen-reader
		// operator coming back to the tile hears only "Try again for back.png" —
		// and it joins the lookup hint rather than replacing it, so the retry still
		// says out loud that it sends the file to an outside service.
		await expect(tileLookup(page).nth(1)).toHaveAccessibleDescription(
			'No key This site no longer has a FuzzySearch key. Add one in Settings, or add the artist by hand.' +
				" Sona sends each image to FuzzySearch and Skyseek to find who posted it. The parent's result fills the shared fields below; a variant's result only rates that variant."
		);
		// The link beside it repeats none of that: the reason is the line right
		// above it and its own name says where it goes.
		await expect(settings).toHaveAccessibleDescription('');

		// The operator saves a key in that other tab and comes back: the click
		// that was still there runs a lookup that works.
		await stubLookup(page, matchedBody());
		await tileLookup(page).nth(1).click();

		await expect(page.locator('.tile-result')).toHaveCount(1);
		await expect(page.locator('.tile-lookup-failed')).toHaveCount(0);
		await expect(settings).toHaveCount(0);
		await expect(tileLookup(page).nth(1)).toContainText('Looked up');
		await expect(tileLookup(page).nth(1)).toHaveAttribute('aria-describedby', 'lookup-hint');
	});

	// An expired session states itself above the tile's button and keeps it.
	// Settings is not the remedy, and the sign-in happens in another tab — so the
	// tile has to still offer the click that picks the lookup back up. Taking the
	// button away left that tile with no control at all.
	test('a variant tile whose session expired says to sign in again', async ({ page }) => {
		await stubLookup(page, {}, 401);
		await twoDoneTiles(page);

		await tileLookup(page).nth(1).click();

		await expect(page.locator('.tile-lookup-failed')).toHaveText('Signed out');
		await expect(page.locator('.tile-lookup-reason')).toHaveText(
			'Your admin session expired. Sign in again, then look up the artist.'
		);
		// The reason is on those lines, so the button under them is a plain retry.
		await expect(tileLookup(page).nth(1)).toContainText('Try again');
		await expect(tileLookup(page).nth(1)).not.toContainText('Signed out');
		await expect(page.getByRole('link', { name: 'Open Settings' })).toHaveCount(0);
		await expect(tileLookup(page)).toHaveCount(2);
	});

	// The other retryable reason, and the one the label used to wrap on: a paused
	// lookup names itself on the tile's own lines too, so the tile says what the
	// announcement says rather than reading as a dead lookup.
	test('a paused variant tile names the pause and keeps a plain retry', async ({ page }) => {
		await stubLookup(page, { enabled: true, error: 'rate_limited', forwarded: true }, 429);
		await twoDoneTiles(page);

		await tileLookup(page).nth(1).click();

		await expect(page.locator('.tile-lookup-failed')).toHaveText('Lookup paused');
		await expect(page.locator('.tile-lookup-reason')).toHaveText(
			'FuzzySearch is limiting how often your site can search right now.'
		);
		await expect(tileLookup(page).nth(1)).toContainText('Try again');
		await expect(tileLookup(page).nth(1)).not.toContainText('Lookup paused');
		await expect(tileLookup(page)).toHaveCount(2);
	});

	// The parent tile keeps its button whatever the reason: its failure is the
	// shared panel's to report, and that button is where the panel's Close sends
	// focus back to. Swapping it for the tile's own reason line left the close
	// with nothing to focus and dropped focus to the body (2.4.3).
	test('a parent tile whose key went away keeps the button Close returns to', async ({ page }) => {
		await stubLookup(page, { enabled: false });
		await twoDoneTiles(page);

		await tileLookup(page).nth(0).focus();
		await tileLookup(page).nth(0).click();

		// Both tiles still offer a button, and the parent's is untouched by the
		// failure: the panel reports it, so the label neither names the reason nor
		// invites a retry.
		await expect(tileLookup(page)).toHaveCount(2);
		await expect(tileLookup(page).nth(0)).toContainText('Look up artist');
		await expect(tileLookup(page).nth(0)).not.toContainText('No key');
		await expect(tileLookup(page).nth(0)).not.toContainText('Try again');
		// The tile itself says nothing: the panel carries the reason and remedy.
		await expect(page.locator('.tile-lookup-failed')).toHaveCount(0);
		await expect(page.locator('a.tile-settings-link')).toHaveCount(0);
		await expect(panel(page)).toContainText(
			'This site no longer has a FuzzySearch key. Add one in Settings, or add the artist by hand.'
		);
		await expect(panel(page).getByRole('link', { name: 'Open Settings' })).toHaveAttribute(
			'target',
			'_blank'
		);
		await expect(panel(page).getByRole('link', { name: 'Open Settings' })).toHaveAccessibleName(
			'Open Settings (opens in a new tab)'
		);

		await panel(page).getByRole('button', { name: 'Close' }).click();
		await expect(tileLookup(page).nth(0)).toBeFocused();
	});

	// The artist behind a post the site doesn't know (SONA-244). One test for each
	// approved card, named by its letter, then the states the cards don't draw.
	test.describe('who drew it', () => {
		// The theme the approved cards are drawn in.
		test.use({ colorScheme: 'dark' });

		/** Press a button an answer brought in, by keyboard: for half a second the
		 * panel ignores a pointer there. */
		const act = (page: Page, name: string) => button(page, name).press('Enter');
		const outcomeLine = (page: Page) => panel(page).getByRole('status').locator('.outcome');
		const warning = (page: Page) => panel(page).getByRole('status').locator('.lookup-partial-lead');
		const button = (page: Page, name: string) => panel(page).getByRole('button', { name, exact: true });
		const dialog = (page: Page) => page.getByRole('dialog', { name: 'New Artist' });
		const artistSelect = (page: Page) => page.locator('select[name="artistId"]');

		/** Attach what the operator sees, with the panel or the dialog in view. Not
		 * the full page, which draws the dialog's backdrop over part of it. */
		async function shot(page: Page, testInfo: TestInfo, name: string, mobile = false) {
			for (const [suffix, width] of mobile ? ([['', 1280], ['-mobile', 390]] as const) : ([['', 1280]] as const)) {
				await page.setViewportSize({ width, height: 900 });
				const path = testInfo.outputPath(`${name}${suffix}.png`);
				await panel(page).evaluate((el) => el.scrollIntoView({ block: 'center' }));
				// All but a spinner, which never ends.
				const moving = () =>
					document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).length;
				await expect.poll(() => page.evaluate(moving)).toBe(0);
				await page.screenshot({ path });
				await testInfo.attach(`${name}${suffix}`, { path, contentType: 'image/png' });
				if (width === 390) {
					const spill = await page.evaluate(
						() => document.documentElement.scrollWidth - document.documentElement.clientWidth
					);
					expect(spill, 'the page scrolls sideways on a phone').toBeLessThanOrEqual(0);
				}
			}
			await page.setViewportSize({ width: 1280, height: 900 });
		}

		/** Look up again on the same tile, for a test that walks through answers. */
		async function lookUp(page: Page) {
			await pill(page).click();
			await expect(button(page, 'Close')).toBeVisible();
		}

		/** Longer than the panel ignores a pointer on a button an answer brought in. */
		const REFLEX_MS = 600;

		/** Release an answer and click `arriving` with the mouse as soon as it can be
		 * hit, at the middle of `aim` as it stood before. */
		async function clickOnArrival(page: Page, aim: string, arriving: string, answer: () => void) {
			await panel(page).locator('.lookup-actions').evaluate((el) => el.scrollIntoView({ block: 'center' }));
			const box = (await button(page, aim).boundingBox())!;
			answer();
			await expect(button(page, arriving)).toBeVisible();
			const x = box.x + box.width / 2;
			const y = box.y + box.height / 2;
			const hit = await page.evaluate(
				([px, py]) => document.elementFromPoint(px, py)?.closest('button')?.textContent?.trim(),
				[x, y]
			);
			expect(hit).toBe(arriving);
			await page.mouse.click(x, y);
		}

		const waiting = 'Looking for the artist…';
		const statusLine = (page: Page) => panel(page).getByRole('status').getByText(waiting);

		/** Hold every identity request until `answer` is called, which fulfils the
		 * ones that are out and lets the later ones straight through. */
		async function holdIdentity(page: Page, body: unknown) {
			let answer!: () => void;
			const held = new Promise<void>((resolve) => (answer = resolve));
			let asked = 0;
			await page.route('**/api/admin/artist-identity', async (route) => {
				asked++;
				await held;
				await route.fulfill({ json: body });
			});
			return { answer, asked: () => asked };
		}
		/** The next identity request the page gives up on. Well within the request's own
		 * time limit, which ends it too. */
		const givenUp = (page: Page) =>
			page.waitForEvent('requestfailed', {
				predicate: (request) => request.url().endsWith('/api/admin/artist-identity'),
				timeout: 5_000
			});

		test('shows the matches at once, and the artist when the answer is in', async ({ page }, testInfo) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			const { answer } = await holdIdentity(page, identityBody({ kind: 'new', person: INKFOX }));
			await oneDoneTile(page);
			await lookUp(page);

			await expect(statusLine(page)).toBeVisible();
			await expect(panel(page).getByRole('link', { name: /View post/ })).toBeVisible();
			await expect(sourceInput(page)).toHaveValue(E621_POST);
			await expect(dateInput(page)).toHaveValue('2024-11-14');
			// Nothing that the answer could take back.
			await expect(outcomeLine(page)).toHaveCount(0);
			await expect(footerButtons(page)).toHaveText(['Close']);
			await shot(page, testInfo, 'waiting', true);

			// Focus stays where the owner put it, and a screen reader hears only what
			// changed: the matches are the same nodes in a region that isn't atomic.
			await sourceInput(page).focus();
			await expect(panel(page).getByRole('status')).toHaveAttribute('aria-atomic', 'false');
			const list = await panel(page).locator('.match-list').elementHandle();
			answer();
			await expect(outcomeLine(page)).toContainText('ReFurrer credits this post to Inkfox');
			await expect(statusLine(page)).toHaveCount(0);
			await expect(footerButtons(page)).toHaveText(['Add Inkfox as a new artist', 'Close']);
			await expect(sourceInput(page)).toBeFocused();
			expect(await list!.evaluate((el) => el.isConnected)).toBe(true);
		});

		for (const [where, open] of [
			['upload', oneDoneTile],
			['edit', gotoEditHydrated]
		] as const) {
			test(`${where} page: an answer that never comes ends the wait, not the lookup`, async ({ page }) => {
				await page.clock.install();
				await stubLookup(page, strangerBody('thistle'));
				await holdIdentity(page, null);
				await open(page);
				await lookUp(page);
				await expect(statusLine(page)).toBeVisible();
				await expect(sourceInput(page)).toHaveValue(E621_POST);
				await expect(footerButtons(page)).toHaveText(['Close']);
				await page.clock.fastForward(15_000);
				await expect(outcomeLine(page)).toHaveText("Sona can't link Weasyl or e621 handles to your artist list yet.");
				await expect(footerButtons(page)).toHaveText(['Add thistle as a new artist', 'Close']);
				await expect(statusLine(page)).toHaveCount(0);
			});

			test(`${where} page: the answer leaves what the owner did while it was out`, async ({ page }) => {
				await stubLookup(page, strangerBody('inkfoxart'));
				const { answer } = await holdIdentity(page, identityBody({ kind: 'new', person: INKFOX }));
				await open(page);
				await lookUp(page);
				await expect(statusLine(page)).toBeVisible();
				await artistSelect(page).selectOption('1');
				await sourceInput(page).fill('https://example.com/mine');
				await dateInput(page).fill('');
				answer();
				await expect(outcomeLine(page)).toContainText('ReFurrer credits this post to Inkfox');
				await expect(artistSelect(page)).toHaveValue('1');
				await expect(sourceInput(page)).toHaveValue('https://example.com/mine');
				await expect(dateInput(page)).toHaveValue('');
			});

			test(`${where} page: closing while it waits drops the request`, async ({ page }) => {
				await stubLookup(page, strangerBody('inkfoxart'));
				const { answer, asked } = await holdIdentity(page, identityBody({ kind: 'new', person: INKFOX }));
				await open(page);
				await lookUp(page);
				await expect(statusLine(page)).toBeVisible();
				const dropped = givenUp(page);
				await button(page, 'Close').click();
				await dropped;
				await expect(panel(page).getByRole('button')).toHaveCount(0);

				// The next lookup asks for itself, and waits for its own answer.
				await lookUp(page);
				await expect(statusLine(page)).toBeVisible();
				await expect.poll(asked).toBe(2);
				answer();
				await expect(button(page, 'Add Inkfox as a new artist')).toBeVisible();
			});
		}

		test('a variant that becomes the parent while its answer is out waits, then shows it', async ({ page }) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			const { answer, asked } = await holdIdentity(page, identityBody({ kind: 'new', person: INKFOX }));
			await twoDoneTiles(page);
			await tileLookup(page).nth(1).click();
			await expect.poll(asked).toBe(1);
			await page.locator('input[name="parentPick"]').nth(1).check();
			await expect(statusLine(page)).toBeVisible();
			await expect(footerButtons(page)).toHaveText(['Close']);
			answer();
			await expect(button(page, 'Add Inkfox as a new artist')).toBeVisible();
			// Asked by the click on the tile alone.
			await page.locator('input[name="parentPick"]').nth(0).check();
			await page.locator('input[name="parentPick"]').nth(1).check();
			await expect(button(page, 'Add Inkfox as a new artist')).toBeVisible();
			expect(asked()).toBe(1);
		});

		test('removing a file while its answer is out drops the request', async ({ page }) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			const { asked } = await holdIdentity(page, null);
			await twoDoneTiles(page);
			await tileLookup(page).nth(1).click();
			await expect.poll(asked).toBe(1);
			const dropped = givenUp(page);
			await page.getByRole('button', { name: 'Remove back.png' }).click();
			await dropped;
		});

		test('an artist added while Try again is out belongs to the new answer', async ({ page }) => {
			await connectRegistry(page);
			await stubLookup(page, strangerBody('inkfoxart'));
			const named = { kind: 'new', person: INKFOX };
			let answer!: () => void;
			const held = new Promise<void>((resolve) => (answer = resolve));
			let asked = 0;
			await page.route('**/api/admin/artist-identity', async (route) => {
				if (++asked === 2) await held;
				return route.fulfill({ json: identityBody(named, asked === 1 ? { registry: 'failed' } : {}) });
			});
			await stubSaveArtist(page);
			await oneDoneTile(page);
			await lookUp(page);
			await act(page, 'Try again');
			await expect.poll(() => asked).toBe(2);
			await act(page, 'Add Inkfox as a new artist');
			await expect(dialog(page)).toBeVisible();
			const landed = page.waitForResponse('**/api/admin/artist-identity');
			answer();
			await (await landed).finished();
			// Only the second answer takes Try again away: the first had a registry that failed.
			await expect(panel(page).locator('button', { hasText: 'Try again' })).toHaveCount(0);
			await expect(warning(page)).toHaveCount(0);
			await dialog(page).getByRole('button', { name: 'Create Artist' }).click();
			await expect(outcomeLine(page)).toHaveText('Inkfox is saved to your artist list and set as the artist.');
			await expect(footerButtons(page)).toHaveText(['Share with the registry', 'Close']);
			await expect(artistSelect(page)).toHaveValue('9001');
		});

		for (const [where, open] of [
			['upload', oneDoneTile],
			['edit', gotoEditHydrated]
		] as const) {
			test(`${where} page: an import that is saving outlasts the answer to Try again`, async ({ page }) => {
				await stubLookup(page, strangerBody('inkfoxart'));
				const artist = registryArtist('Inkfox', 'inkfox');
				const choices = [
					{ kind: 'registry', artist },
					{ kind: 'person', person: INKFOX }
				];
				const release: (() => void)[] = [];
				const until = () => new Promise<void>((resolve) => release.push(resolve));
				let asked = 0;
				await page.route('**/api/admin/artist-identity', async (route) => {
					if (++asked === 2) await until();
					const body = identityBody({ kind: 'choose', why: 'mismatch', choices }, { registry: 'failed' });
					return route.fulfill({ json: body });
				});
				let saves = 0;
				await page.route('**/api/artists', async (route) => {
					saves++;
					await until();
					return route.fulfill({ json: { id: 9001, name: 'Inkfox', status: 'created', hasTelegram: false } });
				});
				await open(page);
				await lookUp(page);
				await panel(page).getByRole('radio').first().check();
				await act(page, 'Try again');
				await expect.poll(() => release.length).toBe(1);
				await act(page, 'Use selected artist');
				await expect.poll(() => release.length).toBe(2);
				const landed = page.waitForResponse('**/api/admin/artist-identity');
				release[0]();
				await (await landed).finished();
				// Try again stands while it asks too: its answer is in once it can be pressed.
				await expect(button(page, 'Try again')).toHaveAttribute('aria-disabled', 'false');
				// The answer doesn't end the save, so picking again doesn't start another.
				await panel(page).getByRole('radio').first().check();
				await act(page, 'Importing…');
				release[1]();
				await expect(button(page, 'Using Inkfox')).toBeVisible();
				await expect(artistSelect(page)).toHaveValue('9001');
				expect(saves).toBe(1);
			});

			test(`${where} page: an import that fails after the answer to Try again says so`, async ({ page }) => {
				await stubLookup(page, strangerBody('inkfoxart'));
				const artist = registryArtist('Inkfox', 'inkfox');
				const choices = [
					{ kind: 'registry', artist },
					{ kind: 'person', person: INKFOX }
				];
				const release: (() => void)[] = [];
				const until = () => new Promise<void>((resolve) => release.push(resolve));
				let asked = 0;
				await page.route('**/api/admin/artist-identity', async (route) => {
					if (++asked === 2) await until();
					const body = identityBody({ kind: 'choose', why: 'mismatch', choices }, { registry: 'failed' });
					return route.fulfill({ json: body });
				});
				await page.route('**/api/artists', async (route) => {
					await until();
					return route.fulfill({ status: 500, json: { error: 'down' } });
				});
				await open(page);
				await lookUp(page);
				await panel(page).getByRole('radio').first().check();
				await act(page, 'Try again');
				await expect.poll(() => release.length).toBe(1);
				await act(page, 'Use selected artist');
				await expect.poll(() => release.length).toBe(2);
				release[0]();
				// Try again stands while it asks too: its answer is in once it can be pressed.
				await expect(button(page, 'Try again')).toHaveAttribute('aria-disabled', 'false');
				release[1]();
				await expect(panel(page).getByText("Sona couldn't import this artist. Try again.")).toBeVisible();
			});
		}

		test('an artist added before Try again answers stays set', async ({ page }) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			let answer!: () => void;
			const held = new Promise<void>((resolve) => (answer = resolve));
			let asked = 0;
			await page.route('**/api/admin/artist-identity', async (route) => {
				if (++asked === 2) await held;
				return route.fulfill({ json: identityBody({ kind: 'new', person: INKFOX }, { registry: 'failed' }) });
			});
			await stubSaveArtist(page);
			await oneDoneTile(page);
			await lookUp(page);
			await act(page, 'Try again');
			await expect.poll(() => asked).toBe(2);
			await act(page, 'Add Inkfox as a new artist');
			await dialog(page).getByRole('button', { name: 'Create Artist' }).click();
			await expect(button(page, 'Using Inkfox')).toBeVisible();
			// Once the answer is in, Try again puts focus that dropped back on the artist.
			// Nothing else on screen changes, and the network says only that it arrived.
			await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
			answer();
			await expect(button(page, 'Using Inkfox')).toBeFocused();
			await expect(footerButtons(page)).toHaveText(['Using Inkfox', 'Close']);
			await expect(artistSelect(page)).toHaveValue('9001');
		});

		test('edit page: the poster replaces a person the form was filled from', async ({ page }) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			await stubIdentity(
				page,
				identityBody({ kind: 'new', person: INKFOX }, { registry: 'failed' }),
				identityBody(NOBODY)
			);
			await gotoEditHydrated(page);
			await lookUp(page);
			await act(page, 'Add Inkfox as a new artist');
			await expect(page.locator('#new-artist-furaffinity')).toHaveValue(INKFOX.prefill.furaffinity);
			await act(page, 'Try again');
			await act(page, 'Add inkfoxart as a new artist');
			await expect(page.locator('#artistName')).toHaveValue('inkfoxart');
			await expect(page.locator('#new-artist-furaffinity')).toHaveValue('');
			await expect(page.locator('#new-artist-bluesky')).toHaveValue('');
			await expect(page.locator('input[name="refurrerPersonId"]')).toHaveCount(0);
		});

		test('edit page: a second person replaces what the first one filled', async ({ page }) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			const person = (id: string, name: string, prefill: Record<string, string>) => ({
				kind: 'person',
				person: { ...INKFOX, id, name, url: `https://refurrer.com/people/${id}`, prefill }
			});
			const fa = (handle: string) => `https://www.furaffinity.net/user/${handle}/`;
			await stubIdentity(
				page,
				identityBody({
					kind: 'choose',
					why: 'several',
					choices: [
						person('p1', 'Inkfox', { furaffinity: fa('inkfox'), twitter: 'https://twitter.com/inkfox' }),
						person('p2', 'Thistle', { furaffinity: fa('thistle') })
					]
				})
			);
			await gotoEditHydrated(page);
			await lookUp(page);
			const pick = async (name: string) => {
				await panel(page).getByRole('radio', { name: new RegExp(name) }).check();
				await act(page, 'Use selected artist');
			};
			const twitter = page.locator('#new-artist-twitter');
			await pick('Inkfox');
			await expect(twitter).toHaveValue(/inkfox/);
			await pick('Thistle');
			await expect(page.locator('#artistName')).toHaveValue('Thistle');
			await expect(page.locator('#new-artist-furaffinity')).toHaveValue(fa('thistle'));
			await expect(twitter).toHaveValue('');
			await expect(page.locator('#twitter-lookup-tag')).toHaveCount(0);
			await expect(page.locator('input[name="refurrerPersonId"]')).toHaveValue('p2');

			// What the owner typed stays.
			await twitter.fill('https://twitter.com/mine');
			await pick('Inkfox');
			await expect(twitter).toHaveValue('https://twitter.com/mine');
			await expect(page.locator('#new-artist-furaffinity')).toHaveValue(fa('inkfox'));
			// The owner's link goes to another account on a site where Inkfox has one.
			await expect(page.locator('input[name="refurrerPersonId"]')).toHaveCount(0);
			// Inkfox's own account, typed by the owner, ties the form to them.
			await twitter.fill('https://x.com/InkFox');
			await expect(page.locator('input[name="refurrerPersonId"]')).toHaveValue('p1');
		});

		test('edit page: a link left from someone else keeps the next person\'s ID out', async ({ page }) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			const fa = (handle: string) => `https://www.furaffinity.net/user/${handle}/`;
			const person = (id: string, handle: string) => ({
				kind: 'person',
				person: { ...INKFOX, id, url: `https://refurrer.com/people/${id}`, prefill: { furaffinity: fa(handle) } }
			});
			await stubIdentity(
				page,
				identityBody({ kind: 'choose', why: 'several', choices: [person('p1', 'inkfox'), person('p2', 'inkfoxwren')] })
			);
			await gotoEditHydrated(page);
			await lookUp(page);
			const pick = async (nth: number) => {
				await panel(page).getByRole('radio').nth(nth).check();
				await act(page, 'Use selected artist');
			};
			const id = page.locator('input[name="refurrerPersonId"]');
			const furaffinity = page.locator('#new-artist-furaffinity');
			await pick(0);
			await expect(id).toHaveValue('p1');
			// Touched, so the link is the owner's now and stays.
			await furaffinity.fill(fa('inkfox'));
			await expect(id).toHaveValue('p1');
			// Another Inkfox, whose FurAffinity is another account.
			await pick(1);
			await expect(page.locator('#artistName')).toHaveValue('Inkfox');
			await expect(furaffinity).toHaveValue(fa('inkfox'));
			await expect(id).toHaveCount(0);
		});

		test('edit page: adding the same person again keeps a link changed to another account', async ({ page }) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			await stubIdentity(page, identityBody({ kind: 'new', person: INKFOX }));
			await gotoEditHydrated(page);
			await lookUp(page);
			await act(page, 'Add Inkfox as a new artist');
			const id = page.locator('input[name="refurrerPersonId"]');
			const furaffinity = page.locator('#new-artist-furaffinity');
			await expect(id).toHaveValue(INKFOX.id);
			await furaffinity.fill('https://www.furaffinity.net/user/maincat/');
			await expect(id).toHaveCount(0);
			await act(page, 'Add Inkfox as a new artist');
			await expect(page.locator('#artistName')).toHaveValue('Inkfox');
			await expect(furaffinity).toHaveValue('https://www.furaffinity.net/user/maincat/');
			await expect(id).toHaveCount(0);
		});

		test("edit page: saves the ID when the owner typed the person's own link under another name", async ({ page }) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			await stubIdentity(page, identityBody({ kind: 'new', person: INKFOX }));
			await gotoEditHydrated(page);
			await lookUp(page);
			await act(page, 'Add Inkfox as a new artist');
			// Typed over, so every field is the owner's: none is Sona's any more.
			await page.locator('#artistName').fill('Ink');
			await page.locator('#new-artist-furaffinity').fill(INKFOX.prefill.furaffinity);
			await page.locator('#new-artist-bluesky').fill(INKFOX.prefill.bluesky);
			await act(page, 'Add Inkfox as a new artist');
			await expect(page.locator('#artistName')).toHaveValue('Ink');
			await expect(page.locator('input[name="refurrerPersonId"]')).toHaveValue(INKFOX.id);
		});

		test('edit page: saves no ReFurrer ID once a filled link goes to another account', async ({ page }) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			await stubIdentity(page, identityBody({ kind: 'new', person: INKFOX }));
			await gotoEditHydrated(page);
			await lookUp(page);
			await act(page, 'Add Inkfox as a new artist');
			const id = page.locator('input[name="refurrerPersonId"]');
			const furaffinity = page.locator('#new-artist-furaffinity');
			await expect(id).toHaveValue(INKFOX.id);
			// The same account written another way is still them.
			await furaffinity.fill('https://sfw.furaffinity.net/user/InkFox');
			await expect(id).toHaveValue(INKFOX.id);
			// Another artist with the same name.
			await furaffinity.fill('https://www.furaffinity.net/user/inkfoxwren/');
			await expect(page.locator('#artistName')).toHaveValue('Inkfox');
			await expect(id).toHaveCount(0);
		});

		// 320px is a phone held upright, or a desktop window at 400% zoom.
		for (const name of ['Brindlewhisker Thornhollows', 'Brindlewhiskerthornhollowmoonharbour']) {
			test(`keeps a ${name.length}-character name inside its buttons at 320px`, async ({ page }, testInfo) => {
				const person = { ...INKFOX, name, account: { site: 'FurAffinity', handle: name.toLowerCase().replace(' ', '') } };
				const artist = registryArtist(name, person.account.handle);
				/** Text past the edge of its button, link, or line, and a sideways scroll. */
				async function expectNoSpill(label: string) {
					await page.setViewportSize({ width: 320, height: 800 });
					const spilled = await page.evaluate(() => {
						const out: string[] = [];
						for (const el of document.querySelectorAll('main .btn, main .lookup-panel p, .modal .btn, .modal p, .modal a')) {
							const box = el.getBoundingClientRect();
							const range = document.createRange();
							range.selectNodeContents(el);
							const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
							while (walk.nextNode()) {
								if (!walk.currentNode.textContent?.trim() || walk.currentNode.parentElement?.closest('.sr-only')) continue;
								range.selectNodeContents(walk.currentNode);
								for (const r of range.getClientRects()) {
									const past = r.right > box.right + 1 || r.left < box.left - 1 || r.bottom > box.bottom + 1 || r.top < box.top - 1;
									if (past || r.right > innerWidth) out.push((el.textContent ?? '').trim());
								}
							}
						}
						const root = document.documentElement;
						if (root.scrollWidth > root.clientWidth) out.push(`page scrolls sideways by ${root.scrollWidth - root.clientWidth}px`);
						for (const modal of document.querySelectorAll('.modal')) {
							if (modal.scrollWidth > modal.clientWidth) out.push('the dialog scrolls sideways');
						}
						return [...new Set(out)];
					});
					expect(spilled, label).toEqual([]);
					const path = testInfo.outputPath(`${label}.png`);
					if (!(await dialog(page).isVisible())) {
						await panel(page).locator('.lookup-actions').evaluate((el) => el.scrollIntoView({ block: 'center' }));
					}
					await page.screenshot({ path });
					await testInfo.attach(label, { path, contentType: 'image/png' });
					await page.setViewportSize({ width: 1280, height: 900 });
				}

				await connectRegistry(page);
				await stubLookup(page, strangerBody('inkfoxart'));
				await stubIdentity(
					page,
					identityBody({ kind: 'registry', artist, via: 'refurrer' }),
					identityBody({ kind: 'choose', why: 'mismatch', choices: [{ kind: 'registry', artist }, { kind: 'person', person }] }),
					identityBody({ kind: 'local', artist: { id: 1, name } }),
					identityBody({ kind: 'new', person }, { registry: 'failed' })
				);
				await stubSaveArtist(page);
				await oneDoneTile(page);
				for (const kind of ['registry', 'choose', 'local', 'new']) {
					await lookUp(page);
					await expect(outcomeLine(page)).toContainText(name);
					await expectNoSpill(`320-${kind}`);
					if (kind === 'new') break;
					await button(page, 'Close').click();
				}
				await act(page, `Add ${name} as a new artist`);
				await expect(dialog(page)).toBeVisible();
				await expectNoSpill('320-dialog');
				await dialog(page).getByRole('button', { name: 'Create Artist' }).click();
				await expect(button(page, 'Share with the registry')).toBeVisible();
				await expectNoSpill('320-share');

				await gotoEditHydrated(page);
				await lookUp(page);
				await act(page, `Add ${name} as a new artist`);
				await expect(page.locator('#artistName')).toHaveValue(name);
				await expectNoSpill('320-edit');
			});
		}

		test('ac: imports the registry artist with this account', async ({ page }, testInfo) => {
			await stubLookup(page, strangerBody('inkfox', { site: 'FurAffinity', siteId: '778899', postUrl: POST_URL }));
			const sent = await stubIdentity(
				page,
				identityBody(
					{ kind: 'registry', artist: registryArtist('Inkfox', 'inkfox'), via: 'post' },
					{ refurrer: 'not_asked', credits: false }
				)
			);
			await oneDoneTile(page);
			await lookUp(page);

			await expect(outcomeLine(page)).toHaveText('Inkfox is in the shared registry with this FurAffinity account.');
			await expect(footerButtons(page)).toHaveText(['Import Inkfox', 'Close']);
			expect(sent).toEqual([{ site: 'FurAffinity', siteId: '778899', handles: ['inkfox'] }]);
			await shot(page, testInfo, 'ac-registry-match', true);

			// A save that fails says so and keeps the button.
			await page.route('**/api/artists', (route) => route.fulfill({ status: 500, body: 'no' }));
			await act(page, 'Import Inkfox');
			await expect(panel(page).getByRole('status')).toContainText("Sona couldn't import this artist. Try again.");
			await expect(button(page, 'Import Inkfox')).toBeFocused();
			await expect(artistSelect(page)).toHaveValue('');

			// Held open and pressed twice: one artist is saved.
			const saved = await stubSaveArtist(page);
			let release!: () => void;
			const held = new Promise<void>((resolve) => (release = resolve));
			await page.route('**/api/artists', async (route) => {
				await held;
				await route.fallback();
			});
			await act(page, 'Import Inkfox');
			await expect(button(page, 'Importing…')).toBeFocused();
			await page.keyboard.press('Enter');
			release();
			await expect(button(page, 'Using Inkfox')).toBeFocused();
			await expect(artistSelect(page)).toHaveValue('9001');
			expect(saved).toHaveLength(1);
			expect(saved[0]).toMatchObject({
				name: 'Inkfox',
				globalId: 'registry-inkfox',
				registryVersion: 2,
				furaffinity: 'https://www.furaffinity.net/user/inkfox/'
			});
			expect(saved[0]).not.toHaveProperty('refurrerPersonId');
		});

		test('u, ae, af: adds the artist ReFurrer names, then shares them', async ({ page }, testInfo) => {
			await connectRegistry(page);
			await stubLookup(page, strangerBody('inkfoxart'));
			await stubIdentity(page, identityBody({ kind: 'new', person: INKFOX }));
			const saved = await stubSaveArtist(page);
			await oneDoneTile(page);
			await lookUp(page);

			await expect(outcomeLine(page)).toHaveText(
				"The shared registry couldn't confirm who inkfoxart is, so Sona asked ReFurrer. ReFurrer credits this post to Inkfox, who isn't in your artist list yet."
			);
			const view = panel(page).getByRole('link', { name: 'View Inkfox on ReFurrer (opens in a new tab)' });
			await expect(view).toHaveAttribute('href', INKFOX.url);
			await expect(view).toHaveAttribute('rel', 'noopener noreferrer');
			await expect(footerButtons(page)).toHaveText(['Add Inkfox as a new artist', 'Close']);
			await shot(page, testInfo, 'u-new-artist');

			await act(page, 'Add Inkfox as a new artist');
			await expect(dialog(page)).toBeVisible();
			await expect(dialog(page).locator('#lookup-guess-lines')).toHaveText(
				/^\s*Sona filled the name, FurAffinity link, and Bluesky link from ReFurrer\. They're a guess until you check them, and you're the one publishing them\.\s+Picking a registry match replaces what Sona filled\.\s*$/
			);
			await expect(dialog(page).locator('#new-artist-name')).toHaveValue('Inkfox');
			await expect(dialog(page).getByLabel('FurAffinity')).toHaveValue(INKFOX.prefill.furaffinity);
			await expect(dialog(page).getByLabel('Bluesky')).toHaveValue('inkfox.example');
			await expect(dialog(page).getByLabel('Twitter')).toHaveValue('');
			await expect(dialog(page).locator('#lookup-prefill-mark')).toHaveText(/From ReFurrer\s+FurAffinity and Bluesky/);
			await expect(dialog(page).getByRole('link', { name: /View Inkfox on ReFurrer/ })).toHaveAttribute('href', INKFOX.url);
			await expect(dialog(page).locator('#new-artist-name-hint')).toHaveText(
				'No registry match — a new artist will be created.'
			);
			await shot(page, testInfo, 'ae-prefill', true);

			await dialog(page).getByRole('button', { name: 'Create Artist' }).click();
			const share = button(page, 'Share with the registry');
			await expect(share).toBeFocused();
			expect(saved).toHaveLength(1);
			expect(saved[0]).toMatchObject({ name: 'Inkfox', bluesky: 'inkfox.example', refurrerPersonId: 'p1nkf0x' });
			await expect(artistSelect(page)).toHaveValue('9001');
			await expect(outcomeLine(page)).toHaveText('Inkfox is saved to your artist list and set as the artist.');
			const status = panel(page).getByRole('status');
			await expect(status).toContainText(
				'You can share Inkfox with the registry so other Sona sites can credit them. A moderator reviews each request, and yours will say ReFurrer suggested this artist.'
			);
			await expect(status.locator('p', { hasText: 'To share later' })).toHaveText(
				'To share later, use the Share button in Artists (opens in a new tab).'
			);
			await expect(footerButtons(page)).toHaveText(['Share with the registry', 'Close']);
			await shot(page, testInfo, 'af-share');

			// Refused, then asked about Keep private, then accepted. The last is held
			// open and pressed twice.
			const shares: string[] = [];
			let release!: () => void;
			const held = new Promise<void>((resolve) => (release = resolve));
			await page.route('**/admin/artists?/submitToRegistry', async (route) => {
				shares.push(route.request().postData() ?? '');
				if (shares.length === 1) {
					return route.fulfill({
						json: { type: 'failure', status: 502, data: JSON.stringify([{ error: 1 }, 'The queue is full']) }
					});
				}
				if (shares.length === 2) {
					return route.fulfill({
						json: { type: 'failure', status: 409, data: JSON.stringify([{ confirmPrivate: 1 }, true]) }
					});
				}
				await held;
				return route.fulfill({
					json: { type: 'success', status: 200, data: JSON.stringify([{ submitted: 1 }, true]) }
				});
			});
			await share.click();
			await expect(status).toContainText("Sona couldn't share Inkfox with the registry.");
			await expect(status).toContainText('Reason: The queue is full');
			await expect(share).toBeFocused();
			await shot(page, testInfo, 'share-failed');

			await share.click();
			const anyway = button(page, 'Share anyway');
			await expect(status).toContainText('This artist is marked Keep private.');
			await expect(anyway).toBeFocused();
			await shot(page, testInfo, 'share-keep-private');

			await anyway.click();
			const sending = button(page, 'Sharing…');
			await expect(sending).toHaveAttribute('aria-disabled', 'true');
			await expect(sending).toBeFocused();
			await page.keyboard.press('Enter');
			await shot(page, testInfo, 'share-sending');
			release();
			await expect(status).toContainText('Sona sent Inkfox to the registry.');
			await expect(footerButtons(page)).toHaveText(['Close']);
			await expect(button(page, 'Close')).toBeFocused();
			expect(shares).toHaveLength(3);
			for (const body of shares) expect(body).toMatch(/name="id"\s+9001/);
			// Only the click under the question says yes to it, with the value the
			// action reads.
			expect(shares.map((body) => /name="confirmPrivate"\s+(\S+)/.exec(body)?.[1])).toEqual([undefined, undefined, '1']);
			await shot(page, testInfo, 'share-sent');
		});

		test("saves no ReFurrer ID once the form isn't about that person", async ({ page }) => {
			await connectRegistry(page, [registryArtist('Inkfox Studio', 'inkfoxstudio')]);
			await stubLookup(page, strangerBody('inkfoxart'));
			await stubIdentity(page, identityBody({ kind: 'new', person: INKFOX }));
			const saved = await stubSaveArtist(page);
			await oneDoneTile(page);
			await lookUp(page);

			// Every filled value replaced by hand.
			await act(page, 'Add Inkfox as a new artist');
			await dialog(page).getByLabel('FurAffinity').fill('');
			await dialog(page).getByLabel('Bluesky').fill('thistle.example');
			await dialog(page).locator('#new-artist-name').fill('Thistle');
			await dialog(page).getByRole('button', { name: 'Create Artist' }).click();
			// No ID, so nothing to tell the registry about: no share step either.
			await expect(button(page, 'Using Thistle')).toBeFocused();
			await expect(button(page, 'Share with the registry')).toHaveCount(0);

			// A registry match picked in the dialog.
			await button(page, 'Close').click();
			await lookUp(page);
			await act(page, 'Add Inkfox as a new artist');
			await dialog(page).getByRole('option', { name: /Inkfox Studio/ }).click();
			await dialog(page).getByRole('button', { name: 'Import artist' }).click();
			await expect(button(page, 'Using Inkfox Studio')).toBeFocused();
			await expect(button(page, 'Share with the registry')).toHaveCount(0);

			expect(saved.map((x) => [x.name, x.globalId, x.refurrerPersonId])).toEqual([
				['Thistle', undefined, undefined],
				['Inkfox Studio', 'registry-inkfoxstudio', undefined]
			]);
		});

		test('saves no ReFurrer ID once a filled link goes to another artist of that name', async ({ page }) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			await stubIdentity(page, identityBody({ kind: 'new', person: INKFOX }));
			const saved = await stubSaveArtist(page);
			await oneDoneTile(page);
			await lookUp(page);
			await act(page, 'Add Inkfox as a new artist');
			await dialog(page).getByLabel('FurAffinity').fill('https://www.furaffinity.net/user/inkfoxwren/');
			await expect(dialog(page).locator('#new-artist-name')).toHaveValue('Inkfox');
			await dialog(page).getByRole('button', { name: 'Create Artist' }).click();
			await expect(button(page, 'Using Inkfox')).toBeFocused();
			expect(saved).toHaveLength(1);
			expect(saved[0]).toMatchObject({ name: 'Inkfox', furaffinity: 'https://www.furaffinity.net/user/inkfoxwren/' });
			expect(saved[0]).not.toHaveProperty('refurrerPersonId');
		});

		test('saves the ReFurrer ID when the link is their account written another way, under another name', async ({ page }) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			await stubIdentity(page, identityBody({ kind: 'new', person: INKFOX }));
			const saved = await stubSaveArtist(page);
			await oneDoneTile(page);
			await lookUp(page);
			await act(page, 'Add Inkfox as a new artist');
			await dialog(page).getByLabel('FurAffinity').fill('https://sfw.furaffinity.net/user/InkFox');
			await dialog(page).locator('#new-artist-name').fill('Ink');
			await dialog(page).getByRole('button', { name: 'Create Artist' }).click();
			await expect(button(page, 'Using Ink')).toBeFocused();
			expect(saved).toHaveLength(1);
			expect(saved[0]).toMatchObject({ name: 'Ink', furaffinity: 'https://sfw.furaffinity.net/user/InkFox' });
			expect(saved[0].refurrerPersonId).toBe('p1nkf0x');
		});

		test('fills the name alone, and offers no share without the registry', async ({ page }, testInfo) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			await stubIdentity(
				page,
				identityBody({ kind: 'new', person: { ...INKFOX, account: null, prefill: {} } }, { registry: 'off' })
			);
			const saved = await stubSaveArtist(page);
			await oneDoneTile(page);
			await lookUp(page);
			await expect(outcomeLine(page)).toHaveText(
				"Sona asked ReFurrer about this post. ReFurrer credits this post to Inkfox, who isn't in your artist list yet."
			);
			await act(page, 'Add Inkfox as a new artist');
			await expect(dialog(page).locator('#lookup-guess-lines')).toHaveText(
				"Sona filled the name from ReFurrer. It's a guess until you check it, and you're the one publishing it."
			);
			await expect(dialog(page).locator('#lookup-prefill-mark')).toHaveCount(0);
			await expect(dialog(page).getByRole('link', { name: /View Inkfox on ReFurrer/ })).toBeVisible();
			await shot(page, testInfo, 'ae-name-only');
			await dialog(page).getByRole('button', { name: 'Create Artist' }).click();
			await expect(button(page, 'Using Inkfox')).toBeFocused();
			await expect(button(page, 'Share with the registry')).toHaveCount(0);
			expect(saved[0].refurrerPersonId).toBe('p1nkf0x');
		});

		test('t: uses the artist who is already in the list', async ({ page }, testInfo) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			await stubIdentity(page, identityBody({ kind: 'local', artist: { id: 1, name: 'Test Artist' } }));
			await oneDoneTile(page);
			await lookUp(page);
			await expect(outcomeLine(page)).toHaveText("ReFurrer's answer matches Test Artist, who is in your artist list.");
			// Nothing about the person behind it, whose alt the post could be by.
			await expect(panel(page).getByRole('link', { name: /on ReFurrer/ })).toHaveCount(0);
			await expect(footerButtons(page)).toHaveText(['Use Test Artist', 'Close']);
			// Another service's word is an offer. The page doesn't pick them itself.
			await expect(artistSelect(page)).toHaveValue('');
			await shot(page, testInfo, 't-known-artist');
			await act(page, 'Use Test Artist');
			await expect(button(page, 'Using Test Artist')).toBeFocused();
			await expect(artistSelect(page)).toHaveValue('1');
		});

		test('ad: asks which one when the registry and ReFurrer disagree', async ({ page }, testInfo) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			const choices = [
				{ kind: 'registry', artist: registryArtist('Inkfoxart', 'inkfox_art') },
				{ kind: 'person', person: INKFOX }
			];
			await stubIdentity(
				page,
				identityBody({ kind: 'choose', choices, why: 'mismatch' }),
				identityBody({ kind: 'choose', choices, why: 'incomparable' }),
				identityBody({
					kind: 'choose',
					why: 'several',
					choices: [
						{ kind: 'local', artist: { id: 1, name: 'Test Artist' } },
						{ kind: 'person', person: INKFOX }
					]
				}),
				identityBody({
					kind: 'choose',
					why: 'same_name',
					choices: [
						{ kind: 'local', artist: { id: 1, name: 'Test Artist' } },
						{ kind: 'person', person: { ...INKFOX, name: 'test_artist' } }
					]
				})
			);
			const saved = await stubSaveArtist(page);
			await oneDoneTile(page);
			await lookUp(page);

			await expect(outcomeLine(page)).toHaveText(
				'Inkfoxart in the shared registry could match this post, but none of their links is a confirmed main account of the artist ReFurrer credits. Check the post before you pick one.'
			);
			const picker = panel(page).getByRole('group', { name: 'Which one?' });
			const rows = picker.getByRole('radio');
			await expect(rows).toHaveCount(2);
			await expect(rows.nth(0)).toHaveAccessibleName(/^Inkfoxart\s*Shared registry · inkfox_art on FurAffinity$/);
			await expect(rows.nth(1)).toHaveAccessibleName(/^Inkfox\s*ReFurrer credits this post · inkfox on FurAffinity$/);
			for (const row of await rows.all()) await expect(row).not.toBeChecked();
			const use = button(page, 'Use selected artist');
			await expect(use).toBeDisabled();
			await shot(page, testInfo, 'ad-mismatch', true);

			await rows.nth(1).check();
			await act(page, 'Use selected artist');
			await expect(dialog(page).locator('#new-artist-name')).toHaveValue('Inkfox');
			await dialog(page).getByRole('button', { name: 'Cancel' }).click();
			await expect(use).toBeFocused();
			expect(saved).toHaveLength(0);

			await rows.nth(0).check();
			await act(page, 'Use selected artist');
			await expect(button(page, 'Using Inkfoxart')).toBeFocused();
			expect(saved).toHaveLength(1);
			expect(saved[0]).toMatchObject({ globalId: 'registry-inkfox_art' });

			// Nothing to compare.
			await button(page, 'Close').click();
			await lookUp(page);
			await expect(outcomeLine(page)).toHaveText(
				"Inkfoxart in the shared registry could match this post. Sona couldn't compare this registry artist with the one ReFurrer credits. Check the post before you pick one."
			);
			await expect(use).toBeDisabled();
			await shot(page, testInfo, 'choose-incomparable');

			// Several people, one of them in the list already.
			await button(page, 'Close').click();
			await lookUp(page);
			await expect(outcomeLine(page)).toHaveText(
				'More than one artist could match this post. Check the post before you pick one.'
			);
			await expect(rows.nth(0)).toHaveAccessibleName(/^Test Artist\s*In your artist list$/);
			await expect(panel(page).getByRole('link', { name: /on ReFurrer/ })).toHaveCount(1);
			await shot(page, testInfo, 'choose-several');
			await rows.nth(0).check();
			await act(page, 'Use selected artist');
			await expect(button(page, 'Using Test Artist')).toBeFocused();
			await expect(artistSelect(page)).toHaveValue('1');

			// Somebody new with the name of an artist who is already there.
			await artistSelect(page).selectOption('');
			await button(page, 'Close').click();
			await lookUp(page);
			await expect(outcomeLine(page)).toHaveText(
				'You already have an artist named Test Artist. Check the post before you pick one.'
			);
			await expect(rows.nth(0)).toHaveAccessibleName(/^Test Artist\s*In your artist list$/);
			await expect(rows.nth(1)).toHaveAccessibleName(/^test_artist\s*ReFurrer credits this post/);
			for (const row of await rows.all()) await expect(row).not.toBeChecked();
			await shot(page, testInfo, 'choose-same-name', true);
			await rows.nth(0).check();
			await act(page, 'Use selected artist');
			await expect(button(page, 'Using Test Artist')).toBeFocused();
			await expect(artistSelect(page)).toHaveValue('1');
			expect(saved).toHaveLength(1);
		});

		// The poster's handle, the artist's name, and the artist's links all differ, as
		// they do when the post is by somebody's alt.
		const maincat = registryArtist('Maincat', 'maincat_art');
		const byAfterdark = strangerBody('afterdark', { site: 'FurAffinity', siteId: '778899', postUrl: POST_URL });
		const importStates = [
			{
				name: 'from ReFurrer',
				body: identityBody({ kind: 'registry', artist: maincat, via: 'refurrer' }, { credits: false }),
				line: 'Maincat is in your artist list.'
			},
			{
				name: 'picked in "Which one?"',
				body: identityBody(
					{
						kind: 'choose',
						why: 'mismatch',
						choices: [
							{ kind: 'registry', artist: maincat },
							{ kind: 'person', person: INKFOX }
						]
					},
					{ credits: false }
				),
				line: 'Maincat is in your artist list.'
			},
			{
				name: 'with this account',
				body: identityBody(
					{ kind: 'registry', artist: maincat, via: 'post' },
					{ refurrer: 'not_asked', credits: false }
				),
				line: 'afterdark is already in your artist list as Maincat.'
			}
		];
		const save = async (page: Page) => {
			// The action is there once the answer is, so the radio is checked for too.
			const action = panel(page).getByRole('button', { name: /^(Import Maincat|Use selected artist)$/ });
			await expect(action).toBeVisible();
			const row = panel(page).getByRole('radio', { name: /^Maincat/ });
			if (await row.count()) await row.check();
			await action.press('Enter');
		};

		for (const [where, open] of [
			['upload', oneDoneTile],
			['edit', gotoEditHydrated]
		] as const) {
			for (const { name, body, line } of importStates) {
				test(`${where} page: what an artist imported ${name} is called`, async ({ page }, testInfo) => {
					await stubLookup(page, byAfterdark);
					await stubIdentity(page, body);
					await stubSaveArtist(page);
					await open(page);
					await lookUp(page);
					await expect(outcomeLine(page)).toContainText('Maincat');
					await save(page);
					await expect(button(page, 'Using Maincat')).toBeFocused();
					await expect(artistSelect(page)).toHaveValue('9001');
					await expect(outcomeLine(page)).toHaveText(line);
					// Nor does any other line, button, or announcement put the two together.
					const both = page
						.locator('p, button, span, [aria-live]:not(:has(p))')
						.filter({ hasText: 'afterdark' })
						.filter({ hasText: 'Maincat' });
					if (!line.includes('afterdark')) await expect(both).toHaveCount(0);
					await shot(page, testInfo, `imported-${where}-${name.replace(/\W+/g, '-').toLowerCase()}`);
				});
			}

			// One test each, so the second starts from "Test Artist" and not from the
			// first one's rename.
			for (const [status, toast] of [
				['linked', 'Linked to your existing artist "Maincat"'],
				['reused', 'Using your existing registry-linked artist "Maincat"']
			]) {
				test(`${where} page: an import that changes a saved artist (${status}) says so and renames them`, async ({
					page
				}, testInfo) => {
					await stubLookup(page, byAfterdark);
					await stubIdentity(page, importStates[0].body);
					await open(page);
					const options = artistSelect(page).locator('option');
					await expect(options.filter({ hasText: /^\s*Test Artist\s*$/ })).toHaveCount(1);
					const before = await options.count();
					await stubSaveArtist(page, 1, status);
					await lookUp(page);
					await save(page);
					await expect(page.getByText(toast)).toBeVisible();
					await expect(button(page, 'Using Maincat')).toBeVisible();
					await expect(artistSelect(page)).toHaveValue('1');
					await expect(artistSelect(page).locator('option:checked')).toHaveText('Maincat');
					await expect(options.filter({ hasText: /^\s*Test Artist\s*$/ })).toHaveCount(0);
					await expect(options).toHaveCount(before);
					await shot(page, testInfo, `import-${status}-${where}`);
					await button(page, 'Close').click();
				});
			}

			test(`${where} page: an artist picked while an import saves is kept`, async ({ page }) => {
				await stubLookup(page, byAfterdark);
				await stubIdentity(page, importStates[0].body);
				const release = await holdSave(page);
				await open(page);
				await lookUp(page);
				await save(page);
				await expect(button(page, 'Importing…')).toBeVisible();
				await artistSelect(page).selectOption('1');
				release();
				await expect(artistSelect(page).locator('option', { hasText: 'Maincat' })).toHaveCount(1);
				await expect(artistSelect(page)).toHaveValue('1');
			});

			test(`${where} page: an artist picked and put back while an import saves is kept`, async ({ page }) => {
				await stubLookup(page, byAfterdark);
				await stubIdentity(page, importStates[0].body);
				const release = await holdSave(page);
				await open(page);
				const before = await artistSelect(page).inputValue();
				await lookUp(page);
				await save(page);
				await expect(button(page, 'Importing…')).toBeVisible();
				await artistSelect(page).selectOption(before === '1' ? '' : '1');
				await artistSelect(page).selectOption(before);
				release();
				await expect(artistSelect(page).locator('option', { hasText: 'Maincat' })).toHaveCount(1);
				await expect(artistSelect(page)).toHaveValue(before);
			});

			test(`${where} page: another pick in "Which one?" waits for the import that is saving`, async ({ page }) => {
				await stubLookup(page, byAfterdark);
				await stubIdentity(page, importStates[1].body);
				const release = await holdSave(page);
				await open(page);
				await lookUp(page);
				await save(page);
				await expect(button(page, 'Importing…')).toBeVisible();
				await panel(page).getByRole('radio', { name: /^Inkfox/ }).check();
				await act(page, 'Importing…');
				release();
				await expect(artistSelect(page)).toHaveValue('9001');
				await expect(page.getByRole('dialog', { name: 'New Artist' })).toHaveCount(0);
			});
		}

		for (const [where, open] of [
			['upload', oneDoneTile],
			['edit', gotoEditHydrated]
		] as const) {
			test(`${where} page: a click meant for Close doesn't import the artist who took its place`, async ({ page }) => {
				await stubLookup(page, byAfterdark);
				const { answer } = await holdIdentity(page, importStates[0].body);
				const saved = await stubSaveArtist(page);
				await open(page);
				await lookUp(page);
				await expect(statusLine(page)).toBeVisible();
				const before = await artistSelect(page).inputValue();
				const importButton = button(page, 'Import Maincat');

				// Clicked in the frame that shows the button, sooner than a person could.
				await clickOnArrival(page, 'Close', 'Import Maincat', answer);
				await expect(button(page, 'Close')).toBeVisible();
				await expect(importButton).toHaveAttribute('aria-disabled', 'false');
				expect(saved).toHaveLength(0);
				await expect(artistSelect(page)).toHaveValue(before);

				await page.waitForTimeout(REFLEX_MS);
				await importButton.click();
				await expect(button(page, 'Using Maincat')).toBeVisible();
				expect(saved).toHaveLength(1);
			});

			test(`${where} page: Try again's answer gets the same guard, and the keyboard none`, async ({ page }) => {
				// Widths where Import lands on the spot Try again had, under a Bluesky post.
				await page.setViewportSize({ width: where === 'upload' ? 390 : 880, height: 900 });
				const name = 'Brindlewhisker Thornhollows';
				await stubLookup(page, blueskyOnlyBody({ ...BLUESKY_EXACT, handles: ['poster.example'] }));
				const down = identityBody(NOBODY, { refurrer: 'unavailable', credits: false });
				const found = identityBody(
					{ kind: 'registry', artist: registryArtist(name, 'brindle'), via: 'refurrer' },
					{ credits: false }
				);
				let answer!: () => void;
				const held = new Promise<void>((resolve) => (answer = resolve));
				let asked = 0;
				await page.route('**/api/admin/artist-identity', async (route) => {
					if (++asked === 2) await held;
					return route.fulfill({ json: asked === 1 ? down : found });
				});
				const saved = await stubSaveArtist(page);
				await open(page);
				await lookUp(page);
				await act(page, 'Try again');
				await expect.poll(() => asked).toBe(2);
				await clickOnArrival(page, 'Try again', `Import ${name}`, answer);
				await expect(button(page, `Import ${name}`)).toHaveAttribute('aria-disabled', 'false');
				expect(saved).toHaveLength(0);
				// Straight after it, and well inside the guard.
				await button(page, `Import ${name}`).press('Enter');
				await expect(button(page, `Using ${name}`)).toBeVisible();
				expect(saved).toHaveLength(1);
			});
		}

		/** Hold what is saved through POST /api/artists until the returned call. */
		async function holdSave(page: Page) {
			let release!: () => void;
			const held = new Promise<void>((resolve) => (release = resolve));
			await stubSaveArtist(page);
			await page.route('**/api/artists', async (route) => {
				await held;
				await route.fallback();
			});
			return release;
		}

		// The name and a link sit in separate blocks of the form; each one counts alone.
		for (const [field, typed] of [
			['#artistName', 'Rowan'],
			['input[name="telegram"]', 't.me/rowan_draws']
		] as const) {
			test(`edit page: ${field} typed into the new-artist form while an import saves is kept`, async ({ page }) => {
				await stubLookup(page, byAfterdark);
				await stubIdentity(page, importStates[0].body);
				const release = await holdSave(page);
				await gotoEditHydrated(page);
				// New-artist mode before the import starts, so the mode switch is not what it sees.
				await page.locator('.artist-toggle').getByRole('button', { name: 'Add New Artist' }).click();
				await lookUp(page);
				await save(page);
				await expect(button(page, 'Importing…')).toBeVisible();
				await page.locator(field).fill(typed);
				release();
				await expect(button(page, 'Importing…')).toHaveCount(0);
				await expect(page.locator(field)).toHaveValue(typed);
			});
		}

		test('an import that outlasts its panel only adds the artist to the list', async ({ page }) => {
			await stubLookup(page, byAfterdark);
			await stubIdentity(page, importStates[0].body);
			const release = await holdSave(page);
			await oneDoneTile(page);
			await lookUp(page);
			await save(page);
			await expect(button(page, 'Importing…')).toBeVisible();
			await button(page, 'Close').click();
			release();
			await expect(artistSelect(page).locator('option', { hasText: 'Maincat' })).toHaveCount(1);
			await expect(artistSelect(page)).toHaveValue('');
			await expect(panel(page).getByRole('button')).toHaveCount(0);
		});

		test('an import that outlasts its tile being the parent leaves the new parent alone', async ({
			page
		}, testInfo) => {
			await stubLookup(page, byAfterdark);
			await stubIdentity(page, importStates[0].body);
			const release = await holdSave(page);
			await twoDoneTiles(page);
			await tileLookup(page).nth(0).click();
			await save(page);
			await expect(button(page, 'Importing…')).toBeVisible();
			await page.locator('input[name="parentPick"]').nth(1).check();
			release();
			await expect(artistSelect(page).locator('option', { hasText: 'Maincat' })).toHaveCount(1);
			await expect(artistSelect(page)).toHaveValue('');

			// The tile now warns about the artist, not about who posted.
			await artistSelect(page).selectOption('1');
			await expect(page.locator('main').getByText('Different artist: Maincat', { exact: true }).first()).toBeVisible();
			await expect(page.locator('body')).not.toContainText('Different artist: afterdark');
			await tileLookup(page).nth(0).evaluate((el) => el.scrollIntoView({ block: 'center' }));
			const path = testInfo.outputPath('variant-different-artist.png');
			await page.screenshot({ path });
			await testInfo.attach('variant-different-artist', { path, contentType: 'image/png' });
		});

		// The panel moves between files' results. Each keeps its own request out, so
		// going back to one can't send it twice, and one landing doesn't end another.
		const pickParent = (page: Page, nth: number) => page.locator('input[name="parentPick"]').nth(nth).check();

		test('Try again out on two files stays out on each until its own answer', async ({ page }) => {
			await stubLookup(page, strangerBody('thistle'));
			const down = identityBody(NOBODY, { refurrer: 'unavailable' });
			const held: (() => void)[] = [];
			let asked = 0;
			await page.route('**/api/admin/artist-identity', async (route) => {
				// Each file's lookup answers at once, and each Try again is held open.
				if (++asked % 2 === 0) await new Promise<void>((resolve) => held.push(resolve));
				return route.fulfill({ json: down });
			});
			const tryAgain = (page: Page) => button(page, 'Try again');
			await twoDoneTiles(page);
			await tileLookup(page).nth(0).click();
			await act(page, 'Try again');
			await expect.poll(() => held.length).toBe(1);
			await pickParent(page, 1);
			await tileLookup(page).nth(1).click();
			await expect(tryAgain(page)).toHaveAttribute('aria-disabled', 'false');
			await act(page, 'Try again');
			await expect.poll(() => held.length).toBe(2);

			await pickParent(page, 0);
			await expect(tryAgain(page)).toHaveAttribute('aria-disabled', 'true');
			await act(page, 'Try again');
			held[0]();
			await expect(tryAgain(page)).toHaveAttribute('aria-disabled', 'false');
			await pickParent(page, 1);
			await expect(tryAgain(page)).toHaveAttribute('aria-disabled', 'true');
			held[1]();
			await expect(tryAgain(page)).toHaveAttribute('aria-disabled', 'false');
			expect(asked).toBe(4);
		});

		test('an import out on two files stays out on each until its own save', async ({ page }) => {
			await stubLookup(page, byAfterdark);
			await stubIdentity(page, importStates[0].body);
			const held: (() => void)[] = [];
			await page.route('**/api/artists', async (route) => {
				const body = route.request().postDataJSON();
				await new Promise<void>((resolve) => held.push(resolve));
				return route.fulfill({ json: { id: 9001, name: body.name, status: 'created', hasTelegram: false } });
			});
			await twoDoneTiles(page);
			await tileLookup(page).nth(0).click();
			await save(page);
			await expect.poll(() => held.length).toBe(1);
			await pickParent(page, 1);
			await tileLookup(page).nth(1).click();
			await save(page);
			await expect.poll(() => held.length).toBe(2);

			await pickParent(page, 0);
			await expect(button(page, 'Importing…')).toBeVisible();
			await act(page, 'Importing…');
			held[0]();
			await expect(button(page, 'Importing…')).toHaveCount(0);
			await pickParent(page, 1);
			await expect(button(page, 'Importing…')).toBeVisible();
			held[1]();
			await expect(button(page, 'Importing…')).toHaveCount(0);
			expect(held).toHaveLength(2);
		});

		test("a failed import still says so after another file's import starts", async ({ page }) => {
			await stubLookup(page, byAfterdark);
			await stubIdentity(page, importStates[0].body);
			const failed = "Sona couldn't import this artist. Try again.";
			let saves = 0;
			let release!: () => void;
			const held = new Promise<void>((resolve) => (release = resolve));
			await page.route('**/api/artists', async (route) => {
				if (++saves === 1) return route.fulfill({ status: 500, json: { error: 'down' } });
				await held;
				return route.fulfill({ json: { id: 9001, name: 'Maincat', status: 'created', hasTelegram: false } });
			});
			await twoDoneTiles(page);
			await tileLookup(page).nth(0).click();
			await save(page);
			await expect(panel(page).getByText(failed)).toBeVisible();
			await pickParent(page, 1);
			await tileLookup(page).nth(1).click();
			await save(page);
			await expect(button(page, 'Importing…')).toBeVisible();
			await expect(panel(page).getByText(failed)).toHaveCount(0);

			await pickParent(page, 0);
			await expect(panel(page).getByText(failed)).toBeVisible();
			release();
			await pickParent(page, 1);
			await expect(button(page, 'Importing…')).toHaveCount(0);
		});

		test('v: says so when neither service names an artist', async ({ page }, testInfo) => {
			await stubLookup(page, strangerBody('thistle'));
			await stubIdentity(page, identityBody(NOBODY));
			await oneDoneTile(page);
			await lookUp(page);
			await expect(outcomeLine(page)).toHaveText(
				'Neither the shared registry nor ReFurrer has an artist Sona can suggest for this post.'
			);
			await expect(footerButtons(page)).toHaveText(['Add thistle as a new artist', 'Close']);
			await shot(page, testInfo, 'v-no-artist');
			// Today's dialog, from the match and not from ReFurrer.
			await act(page, 'Add thistle as a new artist');
			await expect(dialog(page).locator('#lookup-guess-lines')).toContainText('from an image match');
		});

		test('w: Try again asks about the post and never sends the image', async ({ page }, testInfo) => {
			let lookups = 0;
			await page.route('**/api/admin/artist-lookup', (route) => {
				lookups++;
				return route.fulfill({ json: strangerBody('thistle') });
			});
			const down = identityBody(NOBODY, { refurrer: 'unavailable' });
			const sent = await stubIdentity(page, down, down, identityBody({ kind: 'new', person: INKFOX }));
			await oneDoneTile(page);
			await lookUp(page);

			await expect(warning(page)).toHaveText("ReFurrer didn't answer, so Sona couldn't find out who drew this.");
			await expect(outcomeLine(page)).toHaveText('The shared registry has no match for thistle.');
			await expect(footerButtons(page)).toHaveText(['Add thistle as a new artist', 'Try again', 'Close']);
			await shot(page, testInfo, 'w-refurrer-down');

			// Still down: the button stays, and so does focus.
			await act(page, 'Try again');
			await expect.poll(() => sent.length).toBe(2);
			await expect(button(page, 'Try again')).toHaveAttribute('aria-disabled', 'false');
			await expect(button(page, 'Try again')).toBeFocused();

			await act(page, 'Try again');
			await expect(footerButtons(page)).toHaveText(['Add Inkfox as a new artist', 'Close']);
			await expect(button(page, 'Close')).toBeFocused();
			expect(sent).toHaveLength(3);
			expect(sent[2]).toEqual({ site: 'e621', siteId: '4100244', handles: ['thistle'] });
			expect(lookups).toBe(1);
		});

		test('a late answer to Try again stays with the result it was asked about', async ({ page }) => {
			await stubLookup(page, strangerBody('thistle'));
			const down = identityBody(NOBODY, { refurrer: 'unavailable' });
			const held: (() => void)[] = [];
			let asked = 0;
			await page.route('**/api/admin/artist-identity', async (route) => {
				asked++;
				// The first lookup, then Try again held open, then the other tile's own.
				if (asked === 2 || asked === 4) {
					await new Promise<void>((resolve) => held.push(resolve));
					return route.fulfill({ json: identityBody({ kind: 'new', person: INKFOX }) });
				}
				return route.fulfill({ json: asked === 3 ? identityBody(NOBODY) : down });
			});
			await twoDoneTiles(page);
			await tileLookup(page).nth(0).click();
			await expect(warning(page)).toBeVisible();
			await act(page, 'Try again');
			await expect.poll(() => held.length).toBe(1);

			// Another tile becomes the parent, with its own answer on screen.
			await page.locator('input[name="parentPick"]').nth(1).check();
			await tileLookup(page).nth(1).click();
			const neither = 'Neither the shared registry nor ReFurrer has an artist Sona can suggest for this post.';
			await expect(outcomeLine(page)).toHaveText(neither);
			held[0]();
			// It landed on the tile that asked, and not on the one on screen when it came.
			await page.locator('input[name="parentPick"]').nth(0).check();
			await expect(button(page, 'Add Inkfox as a new artist')).toBeVisible();
			await page.locator('input[name="parentPick"]').nth(1).check();
			await expect(outcomeLine(page)).toHaveText(neither);
			await page.locator('input[name="parentPick"]').nth(0).check();
			await expect(button(page, 'Add Inkfox as a new artist')).toBeVisible();

			// Closed and looked up again while a retry is out: the new result stands.
			await page.unroute('**/api/admin/artist-identity');
			asked = 0;
			let release!: () => void;
			const out = new Promise<void>((resolve) => (release = resolve));
			await page.route('**/api/admin/artist-identity', async (route) => {
				if (++asked === 2) {
					await out;
					return route.fulfill({ json: identityBody({ kind: 'new', person: INKFOX }) });
				}
				return route.fulfill({ json: asked === 1 ? down : identityBody(NOBODY) });
			});
			await button(page, 'Close').click();
			await tileLookup(page).nth(0).click();
			await act(page, 'Try again');
			await expect.poll(() => asked).toBe(2);
			const dropped = givenUp(page);
			await button(page, 'Close').click();
			await tileLookup(page).nth(0).click();
			await expect(outcomeLine(page)).toHaveText(neither);
			release();
			await dropped;
			await expect(outcomeLine(page)).toHaveText(neither);
		});

		test("says what couldn't be checked, and where to fix it", async ({ page }, testInfo) => {
			const add = 'Add thistle as a new artist';
			const settings = 'Open Settings (opens in a new tab)';
			const noMatch = 'The shared registry has no match for thistle.';
			const unlinked = "Sona can't link Weasyl or e621 handles to your artist list yet.";
			const states = [
				{
					name: 'rate-limited',
					body: identityBody(NOBODY, { refurrer: 'rate_limited', retryAfter: 45 }),
					notice: "ReFurrer has had too many requests from your account, so Sona couldn't ask about this post. Try again in 45 seconds.",
					line: noMatch,
					actions: [add, 'Try again', 'Close']
				},
				{
					name: 'key-refused',
					body: identityBody(NOBODY, { refurrer: 'key_refused' }),
					notice: "ReFurrer didn't accept your key, so Sona couldn't ask about this post. Save a new key in Settings, then try again.",
					line: noMatch,
					actions: [add, 'Try again', 'Close'],
					settings: true
				},
				{
					name: 'no-permission',
					body: identityBody(NOBODY, { refurrer: 'no_permission' }),
					notice: "Your ReFurrer account doesn't have permission to look up posts and people. Ask ReFurrer to give the account that made your key both permissions, then try again.",
					line: noMatch,
					actions: [add, 'Try again', 'Close']
				},
				{
					name: 'registry-failed',
					body: identityBody(NOBODY, { registry: 'failed' }),
					notice: "Sona couldn't finish searching the shared registry, so the artist might still be in it.",
					line: 'ReFurrer has no artist Sona can suggest for this post.',
					actions: [add, 'Try again', 'Close']
				},
				{
					name: 'registry-partial',
					body: identityBody({ kind: 'none', similar: 'Inkfoxart' }, { registry: 'failed' }),
					notice: "The shared registry didn't answer every search, so it may have a closer match.",
					line: "Inkfoxart in the shared registry could match this post, but Sona couldn't confirm it.",
					actions: [add, 'Try again', 'Close']
				},
				{
					name: 'registry-failed-no-key',
					body: identityBody(NOBODY, { registry: 'failed', refurrer: 'off' }),
					notice: "Sona couldn't finish searching the shared registry, so the artist might still be in it.",
					line: unlinked,
					actions: [add, 'Try again', 'Close']
				},
				{
					name: 'similar-name',
					body: identityBody({ kind: 'none', similar: 'Inkfoxart' }, { refurrer: 'unavailable' }),
					notice: "ReFurrer didn't answer, so Sona couldn't find out who drew this.",
					line: "Inkfoxart in the shared registry could match this post, but Sona couldn't confirm it.",
					actions: [add, 'Try again', 'Close']
				},
				{ name: 'no-key', body: identityBody(NOBODY, { refurrer: 'off' }), line: noMatch, actions: [add, 'Close'] },
				// Neither service connected reads as it did before.
				{
					name: 'not-connected',
					body: identityBody(NOBODY, { registry: 'off', refurrer: 'off' }),
					line: unlinked,
					actions: [add, 'Close']
				},
				{ name: 'unreadable', body: { finding: 'x' }, line: unlinked, actions: [add, 'Close'] }
			];
			await stubLookup(page, strangerBody('thistle'));
			await stubIdentity(page, ...states.map((x) => x.body));
			await oneDoneTile(page);
			for (const state of states) {
				await test.step(state.name, async () => {
					await lookUp(page);
					await expect(outcomeLine(page)).toHaveText(state.line);
					const notice = panel(page).getByRole('status').locator('.lookup-partial');
					if (state.notice) {
						await expect
							.poll(async () => (await notice.innerText()).replace(/\s+/g, ' ').trim())
							.toBe(state.notice);
					} else await expect(notice).toHaveCount(0);
					await expect(footerButtons(page)).toHaveText(state.actions);
					const link = panel(page).getByRole('link', { name: settings });
					await expect(link).toHaveCount(state.settings ? 1 : 0);
					if (state.settings) await expect(link).toHaveAttribute('href', '/admin/settings?tab=connections');
					await shot(page, testInfo, `state-${state.name}`);
					await button(page, 'Close').click();
				});
			}
		});

		test("never offers a Bluesky poster as new, and doesn't say ReFurrer credits a poster", async ({
			page
		}, testInfo) => {
			await stubLookup(page, blueskyOnlyBody({ ...BLUESKY_EXACT, handles: ['poster.example'] }));
			await stubIdentity(page, identityBody({ kind: 'new', person: INKFOX }, { credits: false }));
			await oneDoneTile(page);
			await lookUp(page);
			await expect(outcomeLine(page)).toContainText("the poster isn't always the artist");
			await expect(footerButtons(page)).toHaveText(['Close']);
			await expect(panel(page)).not.toContainText('Inkfox');

			await button(page, 'Close').click();
			await stubLookup(page, strangerBody('inkfoxart', { site: 'FurAffinity', siteId: '778899', postUrl: POST_URL }));
			await lookUp(page);
			await expect(outcomeLine(page)).toHaveText(
				"The shared registry couldn't confirm who inkfoxart is, so Sona asked ReFurrer. ReFurrer says this account belongs to Inkfox, who isn't in your artist list yet."
			);
			await shot(page, testInfo, 'new-from-account');
		});

		test('edit page: fills the inline form and drops the ID with its last value', async ({ page }, testInfo) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			const down = identityBody(NOBODY, { refurrer: 'unavailable' });
			await stubIdentity(page, down, identityBody({ kind: 'new', person: INKFOX }));
			await gotoEditHydrated(page);
			await pill(page).click();
			// The answer can change under a form the first one filled.
			await act(page, 'Add inkfoxart as a new artist');
			const name = page.locator('#artistName');
			await expect(name).toHaveValue('inkfoxart');
			await act(page, 'Try again');
			await act(page, 'Add Inkfox as a new artist');

			await expect(name).toHaveValue('Inkfox');
			await expect(page.locator('#new-artist-furaffinity')).toHaveValue(INKFOX.prefill.furaffinity);
			await expect(page.locator('#new-artist-bluesky')).toHaveValue('inkfox.example');
			await expect(page.locator('#new-artist-twitter')).toHaveValue('');
			for (const tag of ['artist-name', 'furaffinity', 'bluesky']) {
				await expect(page.locator(`#${tag}-lookup-tag`)).toHaveText('From lookup');
			}
			await expect(page.locator('#twitter-lookup-tag')).toHaveCount(0);
			await expect(panel(page).getByRole('status')).toContainText(
				'Sona filled the name, FurAffinity link, and Bluesky link from ReFurrer.'
			);
			await expect(button(page, 'Share with the registry')).toHaveCount(0);
			const id = page.locator('input[name="refurrerPersonId"]');
			await expect(id).toHaveValue('p1nkf0x');
			await shot(page, testInfo, 'edit-new-artist');

			await name.fill('Thistle');
			await page.locator('#new-artist-furaffinity').fill('');
			await expect(id).toHaveValue('p1nkf0x');
			await expect(panel(page).getByRole('status')).toContainText('Sona filled the Bluesky link from ReFurrer.');
			await page.locator('#new-artist-bluesky').fill('thistle.example');
			await expect(id).toHaveCount(0);
			await expect(panel(page).getByRole('status')).not.toContainText('from ReFurrer');
		});

		test("edit page: leaves the owner's own values, and imports a registry artist", async ({ page }) => {
			await stubLookup(page, strangerBody('inkfoxart'));
			await stubIdentity(
				page,
				identityBody({ kind: 'new', person: INKFOX }),
				identityBody({ kind: 'registry', artist: registryArtist('Inkfox', 'inkfox'), via: 'refurrer' })
			);
			const saved = await stubSaveArtist(page);
			await gotoEditHydrated(page);
			await pill(page).click();
			await act(page, 'Add Inkfox as a new artist');
			await page.locator('#artistName').fill('Ink');
			await page.locator('#new-artist-bluesky').fill('');
			await act(page, 'Add Inkfox as a new artist');
			await expect(page.locator('#artistName')).toHaveValue('Ink');
			await expect(page.locator('#new-artist-bluesky')).toHaveValue('inkfox.example');

			await button(page, 'Close').click();
			await pill(page).click();
			await expect(outcomeLine(page)).toHaveText(
				"ReFurrer's answer matches Inkfox, who is in the shared registry."
			);
			await act(page, 'Import Inkfox');
			await expect(button(page, 'Using Inkfox')).toBeFocused();
			await expect(artistSelect(page)).toHaveValue('9001');
			await expect(page.locator('input[name="refurrerPersonId"]')).toHaveCount(0);
			expect(saved).toHaveLength(1);
		});
	});

	// Last: leaves the DB as the seed built it, for whatever runs next on this
	// server. It stays a test rather than becoming a hook, because it also
	// asserts what removal does to the upload page, and a hook failure is silent
	// about which state it left behind. The hook below covers the runs where
	// this test never gets to happen.
	test('removing the key takes the button away again', async ({ page }) => {
		await page.goto('/admin/settings');
		await openConnectionsTab(page, section(page));
		await section(page).locator('button.btn-remove').click();
		// The confirmation ignores a click for its first half second.
		await page.waitForTimeout(550);
		await section(page)
			.locator('.remove-confirm')
			.getByRole('button', { name: 'Remove', exact: true })
			.click();
		await expect(section(page).locator('input[name="fuzzysearchApiKey"]')).toBeVisible({
			timeout: 15_000
		});

		await oneDoneTile(page);
		await expect(pill(page)).toHaveCount(0);
	});

	// This describe is serial, so one flaky login skips every test after it —
	// including the removal above. The key then survives the run and the next
	// spec on this server sees a connected site: fuzzysearch-key.spec.ts opens
	// with the unconnected state and would fail for a reason that has nothing to
	// do with it. The hook runs whether or not the chain finished, and it says
	// what it did rather than removing the key silently.
	test.afterAll(async ({ browser }) => {
		// The 30s default is too short. After a failed beforeAll, the login here can
		// use all of it, and then the key stays saved and the retry of "without a
		// key there is no button" fails on it.
		test.setTimeout(LOGIN_BUDGET + REMOVE_KEY_MARGIN);
		const page = await browser.newPage();
		try {
			await hookLogin(page);
			await page.goto('/admin/settings', { timeout: 10_000 });
			await openConnectionsTab(page, section(page), 15_000, 2_500);
			// The test above already removed it on a run that got that far.
			if ((await section(page).locator('button.btn-remove').count()) === 0) return;
			console.warn('artist-lookup: the serial chain left the key behind; removing it here');
			await section(page).locator('button.btn-remove').click({ timeout: 2_500 });
			await page.waitForTimeout(550);
			await section(page)
				.locator('.remove-confirm')
				.getByRole('button', { name: 'Remove', exact: true })
				.click({ timeout: 2_500 });
			await expect(section(page).locator('input[name="fuzzysearchApiKey"]')).toBeVisible({
				timeout: 15_000
			});
		} finally {
			await page.close();
		}
	});
});
