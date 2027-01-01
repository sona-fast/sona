import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
// better-sqlite3 ships no bundled types and is a dev-only test dependency here.
// @ts-expect-error - no declaration file for 'better-sqlite3'
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from '$lib/server/db/schema';
import { artists, siteSettings } from '$lib/server/db/schema';
import { REGISTRY_API_KEY_SETTING } from '$lib/server/registry';
import {
	FUZZYSEARCH_API_KEY_SETTING,
	FUZZYSEARCH_KEY_REFUSED_SETTING,
	fuzzysearchRefusedMarker
} from '$lib/server/fuzzysearch';
import { REFURRER_API_KEY_SETTING, REFURRER_KEY_REFUSED_SETTING } from '$lib/server/refurrer';
import {
	getRawSetting,
	setRawSetting,
	parseLines,
	getSupporterKeyStatus,
	clearSupporterKeyStatusCache
} from '$lib/server/settings';
import { stickerTabEnabled, clearStickerTabCache } from '$lib/server/stickers';
import { MAX_SONA_COLORS } from '$lib/palette-merge';
import { DEFAULT_THEME_ID } from '$lib/themes';
import { DEFAULT_LANDING_LAYOUT } from '$lib/landing';
import { resolveAvatarUrl } from '$lib/server/avatar';
import { verifySupporterKey, supporterKeyDisplayRecord } from '$lib/server/supporter-key';
import { EARLY_ACCESS } from '$lib/early-access';
import { hashPassword, hashToken, verifyAdminPassword } from '$lib/server/admin-auth';
import { PASSWORD_RESET_SETTING, hashResetAddress, hashResetPassword, validateResetToken } from '$lib/server/password-reset';
import { actions, load } from './+page.server';

import { makeD1 } from '$lib/server/test/d1';
import { expInDays } from '$lib/server/test/exp-in-days';

// The avatar re-resolve on the bluesky present-branch would otherwise hit the
// Bluesky API; stub just that export so the save is deterministic and offline
// (the real isOurAvatarUrl/shouldWriteAvatar stay so the guards are exercised
// for real). The default return is an OWNED URL — root-relative '/img/…' is
// ours by definition (no-CDN R2 shape) — i.e. a successful re-host.
vi.mock('$lib/server/avatar', async (importActual) => ({
	...(await importActual<typeof import('$lib/server/avatar')>()),
	resolveAvatarUrl: vi.fn(async () => '/img/avatars/owner/derived.jpg')
}));

// Supporter-key verification needs the sona.fast PRIVATE key to mint a passing
// token, which tests can't have — so stub verify and drive the save/remove/load
// branches by its result. The signature crypto itself is covered in
// supporter-key.test.ts with a real in-test keypair. The date formatting stays
// real so the formatted dates are exercised.
vi.mock('$lib/server/supporter-key', async (importActual) =>
	(await import('$lib/server/test/supporter-key-mock')).supporterKeyMockModule(
		importActual as () => Promise<typeof import('$lib/server/supporter-key')>
	)
);

function makeDb() {
	const sqlite = new Database(':memory:');
	// artists: the syncNow action runs the real artist-sync against this table.
	// The other tables let its ledger-only filter run (SONA-236).
	sqlite.exec(`CREATE TABLE site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
	CREATE TABLE artists (
		id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, avatar_url TEXT,
		twitter_url TEXT, bluesky_url TEXT, telegram_url TEXT, furaffinity_url TEXT,
		deviantart_url TEXT, patreon_url TEXT, instagram_url TEXT,
		global_id TEXT UNIQUE, registry_version INTEGER, registry_synced_at TEXT,
		aliases TEXT, avatar_resolved_at TEXT, ledger_private INTEGER NOT NULL DEFAULT 0, refurrer_person_id TEXT, created_at TEXT NOT NULL
	);
	CREATE TABLE images (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL, published INTEGER NOT NULL DEFAULT 1, parent_image_id INTEGER);
	CREATE TABLE stickers (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER, pack_id INTEGER);
	CREATE TABLE sticker_packs (id INTEGER PRIMARY KEY AUTOINCREMENT, manager_artist_id INTEGER, published INTEGER NOT NULL DEFAULT 1);
	CREATE TABLE avatar_credits (avatar_id INTEGER NOT NULL, artist_id INTEGER NOT NULL);
	CREATE TABLE vr_avatars (id INTEGER PRIMARY KEY AUTOINCREMENT, published INTEGER NOT NULL DEFAULT 1);
	CREATE TABLE commissions (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL);`);
	const d1 = makeD1(sqlite);
	return {
		db: drizzle(d1, { schema }),
		platform: { env: { DB: d1 } } as unknown as App.Platform
	};
}

function connectEvent(platform: App.Platform, fields: Record<string, string>) {
	const body = new FormData();
	for (const [k, v] of Object.entries(fields)) body.append(k, v);
	return {
		platform,
		url: new URL('https://taro.surf/admin/settings'),
		request: new Request('https://taro.surf/admin/settings?/connectRegistry', { method: 'POST', body })
	} as never;
}

// Capture the registration request instead of hitting a real registry.
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
	fetchMock = vi.fn(
		async () =>
			new Response(JSON.stringify({ forkId: 'fork-1', key: 'minted-key' }), { status: 201 })
	);
	vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
	vi.unstubAllGlobals();
});

function sentBody(): Record<string, unknown> {
	expect(fetchMock).toHaveBeenCalledTimes(1);
	const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
	expect(String(url)).toContain('/v1/forks');
	return JSON.parse(init.body as string);
}

describe('settings connectRegistry — fork key label', () => {
	it('labels the fork key with the configured site name', async () => {
		const { db, platform } = makeDb();
		await db.insert(siteSettings).values({ key: 'siteName', value: 'Taro Surf' });

		const result = await actions.connectRegistry(connectEvent(platform, { signupToken: 'tok' }));

		expect(result).toMatchObject({ success: true });
		expect(sentBody()).toMatchObject({ signupToken: 'tok', label: 'Taro Surf' });
		// The minted key is persisted so the connection survives without a deploy.
		expect(await getRawSetting(db, REGISTRY_API_KEY_SETTING)).toBe('minted-key');
	});

	it('falls back to the site hostname when no site name is configured', async () => {
		const { platform } = makeDb();

		const result = await actions.connectRegistry(connectEvent(platform, { signupToken: 'tok' }));

		expect(result).toMatchObject({ success: true });
		expect(sentBody()).toMatchObject({ label: 'taro.surf' });
	});
});

describe('settings connectRegistry — refused invite tokens', () => {
	for (const code of ['invite_used', 'invite_invalid'] as const) {
		it(`returns ${code} for the token field and stores no key`, async () => {
			fetchMock.mockResolvedValueOnce(
				new Response(JSON.stringify({ error: 'refused', code }), { status: 401 })
			);
			const { db, platform } = makeDb();

			const result = (await actions.connectRegistry(connectEvent(platform, { signupToken: 'tok' }))) as {
				status: number;
				data: Record<string, unknown>;
			};

			expect(result.status).toBe(400);
			expect(result.data).toEqual({ inviteError: code });
			expect(await getRawSetting(db, REGISTRY_API_KEY_SETTING)).toBeNull();
		});
	}

	it('keeps the general error message for any other refusal', async () => {
		fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'label too long' }), { status: 400 }));
		const { platform } = makeDb();

		const result = (await actions.connectRegistry(connectEvent(platform, { signupToken: 'tok' }))) as {
			status: number;
			data: Record<string, unknown>;
		};

		expect(result.status).toBe(400);
		expect(result.data).toEqual({ error: 'Could not connect: label too long.' });
	});
});

function saveSiteEvent(platform: App.Platform, fields: Record<string, string>) {
	const body = new FormData();
	for (const [k, v] of Object.entries(fields)) body.append(k, v);
	return {
		platform,
		url: new URL('https://taro.surf/admin/settings'),
		request: new Request('https://taro.surf/admin/settings?/saveSite', { method: 'POST', body })
	} as never;
}

describe('settings saveSite — /ai disclosure page (SONA-167)', () => {
	it('stores the toggle and the override text, stamping the override date', async () => {
		const { db, platform } = makeDb();

		const result = await actions.saveSite(
			saveSiteEvent(platform, {
				siteName: 'Taro Surf',
				aiPageEnabledPresent: '1',
				aiPageEnabled: 'on',
				aiPageText: 'My own words about AI.'
			})
		);

		expect(result).toMatchObject({ success: true });
		expect(await getRawSetting(db, 'aiPageEnabled')).toBe('true');
		expect(await getRawSetting(db, 'aiPageText')).toBe('My own words about AI.');
		// Stamped like the privacy/terms overrides, so /ai can date owner text.
		expect(await getRawSetting(db, 'aiPageUpdatedAt')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});

	it('turns the page off when the form carries the marker but no checkbox', async () => {
		const { db, platform } = makeDb();

		await actions.saveSite(
			saveSiteEvent(platform, { siteName: 'Taro Surf', aiPageEnabledPresent: '1' })
		);

		expect(await getRawSetting(db, 'aiPageEnabled')).toBe('false');
	});

	// The #60 absent-means-unmanaged rule: a checkbox posts nothing when
	// unchecked, so without the marker field a partial save would silently
	// disable a page the owner never touched.
	it('leaves the stored toggle alone when the form does not carry it', async () => {
		const { db, platform } = makeDb();
		await setRawSetting(db, 'aiPageEnabled', 'true');

		await actions.saveSite(saveSiteEvent(platform, { siteName: 'Taro Surf' }));

		expect(await getRawSetting(db, 'aiPageEnabled')).toBe('true');
	});
});

describe('settings saveSite — three-path profile fields', () => {
	it('persists the sona profile + contact email and drops malformed swatches', async () => {
		const { db, platform } = makeDb();

		const result = await actions.saveSite(
			saveSiteEvent(platform, {
				siteName: 'Taro Surf',
				splashSubtitle: 'surfing shark',
				contactEmail: 'paws@example.com',
				// Stored verbatim: the save never parses the slash, normalizes the
				// case, or matches it against a list of known sets (SONA-210).
				pronouns: 'they/them',
				sonaSpecies: 'Shark',
				sonaBuild: 'Round',
				sonaKeyFeatures: 'Blue fins',
				sonaDos: 'Any style\nShip art is fine',
				sonaDonts: 'No NSFW',
				sonaColors: JSON.stringify([
					{ name: 'Blue', hex: '#3A6EA5' },
					{ name: 'Bad', hex: 'not-a-hex' }
				])
			})
		);

		expect(result).toMatchObject({ success: true });
		expect(await getRawSetting(db, 'contactEmail')).toBe('paws@example.com');
		expect(await getRawSetting(db, 'pronouns')).toBe('they/them');
		expect(await getRawSetting(db, 'splashSubtitle')).toBe('surfing shark');
		expect(await getRawSetting(db, 'sonaSpecies')).toBe('Shark');
		// Multipart form encoding normalizes newlines to CRLF (as browsers do);
		// assert through parseLines, which is how /art consumes the value.
		expect(parseLines((await getRawSetting(db, 'sonaDos'))!)).toEqual([
			'Any style',
			'Ship art is fine'
		]);
		// The swatch JSON is re-parsed server-side; entries without a valid hex are dropped.
		expect(JSON.parse((await getRawSetting(db, 'sonaColors'))!)).toEqual([
			{ name: 'Blue', hex: '#3A6EA5' }
		]);
	});

	it('drops duplicate swatches on save (case-insensitive, first wins)', async () => {
		const { db, platform } = makeDb();

		await actions.saveSite(
			saveSiteEvent(platform, {
				sonaColors: JSON.stringify([
					{ name: 'Plum', hex: '#9A5363' },
					{ name: 'Orange', hex: '#F5A572' },
					{ name: 'Plum again', hex: '#9a5363' }
				])
			})
		);

		expect(JSON.parse((await getRawSetting(db, 'sonaColors'))!)).toEqual([
			{ name: 'Plum', hex: '#9A5363' },
			{ name: 'Orange', hex: '#F5A572' }
		]);
	});

	it('clamps the saved swatches to the palette cap', async () => {
		const { db, platform } = makeDb();
		const swatches = Array.from({ length: MAX_SONA_COLORS + 4 }, (_, i) => ({
			name: `c${i}`,
			hex: `#${i.toString(16).padStart(2, '0').repeat(3)}`
		}));

		await actions.saveSite(saveSiteEvent(platform, { sonaColors: JSON.stringify(swatches) }));

		const saved = JSON.parse((await getRawSetting(db, 'sonaColors'))!);
		expect(saved).toHaveLength(MAX_SONA_COLORS);
		expect(saved).toEqual(swatches.slice(0, MAX_SONA_COLORS));
	});

	it('caps a swatch name like any other text field', async () => {
		const { db, platform } = makeDb();

		await actions.saveSite(
			saveSiteEvent(platform, { sonaColors: JSON.stringify([{ name: 'r'.repeat(10_000), hex: '#b45309' }]) })
		);

		const [saved] = JSON.parse((await getRawSetting(db, 'sonaColors'))!);
		expect(saved).toEqual({ name: 'r'.repeat(60), hex: '#b45309' });
	});
});

describe('settings saveSite — siteUrl + emailLanguage', () => {
	it('saves a valid absolute https URL, normalizing away a trailing slash', async () => {
		const { db, platform } = makeDb();

		const result = await actions.saveSite(
			saveSiteEvent(platform, { siteUrl: 'https://taro.surf/' })
		);

		expect(result).toMatchObject({ success: true });
		expect(await getRawSetting(db, 'siteUrl')).toBe('https://taro.surf');
	});

	it('rejects a non-https / non-absolute URL and persists nothing', async () => {
		const { db, platform } = makeDb();

		const result = await actions.saveSite(saveSiteEvent(platform, { siteUrl: 'taro.surf' }));

		expect(result).toMatchObject({ status: 400 });
		expect(await getRawSetting(db, 'siteUrl')).toBeNull();

		// http (non-https) is also rejected.
		const httpResult = await actions.saveSite(
			saveSiteEvent(platform, { siteUrl: 'http://taro.surf' })
		);
		expect(httpResult).toMatchObject({ status: 400 });
		expect(await getRawSetting(db, 'siteUrl')).toBeNull();
	});

	it('allows an empty siteUrl (falls back to the request origin at send time)', async () => {
		const { db, platform } = makeDb();
		await setRawSetting(db, 'siteUrl', 'https://old.example');

		const result = await actions.saveSite(saveSiteEvent(platform, { siteUrl: '' }));

		expect(result).toMatchObject({ success: true });
		expect(await getRawSetting(db, 'siteUrl')).toBe('');
	});

	it('coerces an unknown emailLanguage to the base locale', async () => {
		const { db, platform } = makeDb();

		await actions.saveSite(saveSiteEvent(platform, { emailLanguage: 'zz' }));
		expect(await getRawSetting(db, 'emailLanguage')).toBe('en');

		await actions.saveSite(saveSiteEvent(platform, { emailLanguage: 'ja' }));
		expect(await getRawSetting(db, 'emailLanguage')).toBe('ja');
	});
});

function saveStorageEvent(platform: App.Platform, fields: Record<string, string>) {
	const body = new FormData();
	for (const [k, v] of Object.entries(fields)) body.append(k, v);
	return {
		platform,
		request: new Request('https://taro.surf/admin/settings?/saveStorage', { method: 'POST', body })
	} as never;
}

describe('settings saveStorage — r2PublicUrl must be origin-only', () => {
	// A path-bearing base would make orphan cleanup derive keys like
	// 'cdn/artwork/x.png' that never match stored keys — every referenced
	// object would look like an orphan on the next sweep.
	it('rejects a base with a path', async () => {
		const { db, platform } = makeDb();

		const result = await actions.saveStorage(
			saveStorageEvent(platform, { storageProvider: 'r2', r2PublicUrl: 'https://example.com/cdn' })
		);

		expect(result).toMatchObject({ status: 400 });
		expect((result as { data: { error: string } }).data.error).toContain('origin only');
		// A rejected save persists nothing.
		expect((await getRawSetting(db, 'r2PublicUrl')) ?? '').toBe('');
	});

	it('accepts an origin-only base and normalizes a trailing slash', async () => {
		const { db, platform } = makeDb();

		const result = await actions.saveStorage(
			saveStorageEvent(platform, { storageProvider: 'r2', r2PublicUrl: 'https://cdn.example.com/' })
		);

		expect(result).toMatchObject({ success: true });
		expect(await getRawSetting(db, 'r2PublicUrl')).toBe('https://cdn.example.com');
	});
});

function saveSecurityEmailEvent(platform: App.Platform, adminEmail: string) {
	const body = new FormData();
	body.append('adminEmail', adminEmail);
	return {
		platform,
		request: new Request('https://taro.surf/admin/settings?/saveSecurityEmail', { method: 'POST', body })
	} as never;
}

describe('settings saveSecurityEmail — admin recovery address', () => {
	it('persists a submitted address and reports it saved', async () => {
		const { db, platform } = makeDb();

		const result = await actions.saveSecurityEmail(saveSecurityEmailEvent(platform, 'new@x.y'));

		expect(result).toEqual({ recoveryEmailSaved: true });
		expect(await getRawSetting(db, 'adminEmail')).toBe('new@x.y');
	});

	it('clears the stored address when saved empty (disables email reset)', async () => {
		const { db, platform } = makeDb();
		await setRawSetting(db, 'adminEmail', 'old@x.y');

		const result = await actions.saveSecurityEmail(saveSecurityEmailEvent(platform, ''));

		expect(result).toEqual({ recoveryEmailSaved: true });
		expect(await getRawSetting(db, 'adminEmail')).toBe('');
	});

	it('rejects a value that does not look like an email and leaves the stored address untouched', async () => {
		const { db, platform } = makeDb();
		await setRawSetting(db, 'adminEmail', 'old@x.y');

		const result = await actions.saveSecurityEmail(saveSecurityEmailEvent(platform, 'not-an-email'));

		expect(result).toMatchObject({ status: 400 });
		expect(await getRawSetting(db, 'adminEmail')).toBe('old@x.y');
	});
});

// A reset link mailed before the operator changed their password or recovery
// address must stop working: otherwise whoever holds that email can still set
// a password over the new one and sign the operator out.
describe('settings — pending reset link is revoked', () => {
	const TOKEN = 'pending-reset-token';
	const OLD_PASSWORD = 'old-password-123';
	const NEW_PASSWORD = 'brand-new-password-456';

	async function seedPendingReset() {
		const sqlite = new Database(':memory:');
		sqlite.exec(`CREATE TABLE site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE sessions (token TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL);`);
		const d1 = makeD1(sqlite);
		const db = drizzle(d1, { schema });
		const platform = { env: { DB: d1 } } as unknown as App.Platform;
		const oldHash = await hashPassword(OLD_PASSWORD);
		await setRawSetting(db, 'adminPasswordHash', oldHash);
		await setRawSetting(db, 'adminEmail', 'old@x.y');
		await setRawSetting(
			db,
			PASSWORD_RESET_SETTING,
			JSON.stringify({
				tokenHash: await hashToken(TOKEN),
				expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
				requestedAt: new Date().toISOString(),
				emailHash: await hashResetAddress('old@x.y'),
				pwHash: await hashResetPassword(oldHash)
			})
		);
		expect(await validateResetToken(db, TOKEN)).toBe(true);
		return { db, platform };
	}

	function changePasswordEvent(platform: App.Platform, fields: Record<string, string>) {
		const body = new FormData();
		for (const [k, v] of Object.entries(fields)) body.append(k, v);
		return {
			platform,
			cookies: { set: () => {}, get: () => undefined, delete: () => {} },
			request: new Request('https://taro.surf/admin/settings?/changePassword', { method: 'POST', body })
		} as never;
	}

	it('a password change invalidates the pending reset link', async () => {
		const { db, platform } = await seedPendingReset();

		const result = await actions.changePassword(
			changePasswordEvent(platform, {
				currentPassword: OLD_PASSWORD,
				newPassword: NEW_PASSWORD,
				confirmPassword: NEW_PASSWORD
			})
		);

		expect(result).not.toMatchObject({ status: expect.any(Number) });
		expect(await getRawSetting(db, PASSWORD_RESET_SETTING)).toBeNull();
		expect(await validateResetToken(db, TOKEN)).toBe(false);
		// Only the reset row goes: a delete missing its key filter would also wipe
		// the new hash and the recovery address, and still void the link.
		expect(await verifyAdminPassword(db, platform.env, NEW_PASSWORD)).toBe(true);
		expect(await verifyAdminPassword(db, platform.env, OLD_PASSWORD)).toBe(false);
		expect(await getRawSetting(db, 'adminEmail')).toBe('old@x.y');
		expect(await db.select().from(schema.sessions)).toHaveLength(1);
	});

	it('a refused password change leaves the pending reset link alone', async () => {
		const { db, platform } = await seedPendingReset();

		const result = await actions.changePassword(
			changePasswordEvent(platform, {
				currentPassword: 'wrong-password',
				newPassword: 'brand-new-password-456',
				confirmPassword: 'brand-new-password-456'
			})
		);

		expect(result).toMatchObject({ status: 401 });
		expect(await validateResetToken(db, TOKEN)).toBe(true);
	});

	it('changing the recovery address invalidates the pending reset link', async () => {
		const { db, platform } = await seedPendingReset();

		const result = await actions.saveSecurityEmail(saveSecurityEmailEvent(platform, 'new@x.y'));

		expect(result).toEqual({ recoveryEmailSaved: true });
		expect(await getRawSetting(db, 'adminEmail')).toBe('new@x.y');
		expect(await getRawSetting(db, PASSWORD_RESET_SETTING)).toBeNull();
		expect(await validateResetToken(db, TOKEN)).toBe(false);
	});

	it('clearing the recovery address invalidates the pending reset link', async () => {
		const { db, platform } = await seedPendingReset();

		const result = await actions.saveSecurityEmail(saveSecurityEmailEvent(platform, ''));

		expect(result).toEqual({ recoveryEmailSaved: true });
		expect(await getRawSetting(db, 'adminEmail')).toBe('');
		expect(await getRawSetting(db, PASSWORD_RESET_SETTING)).toBeNull();
		expect(await validateResetToken(db, TOKEN)).toBe(false);
	});

	it('an invalid recovery address leaves the pending reset link alone', async () => {
		const { db, platform } = await seedPendingReset();

		const result = await actions.saveSecurityEmail(saveSecurityEmailEvent(platform, 'not-an-email'));

		expect(result).toMatchObject({ status: 400 });
		expect(await validateResetToken(db, TOKEN)).toBe(true);
	});
});

// Schema for tests that drive the full load (which also resolves the ref-sheet
// image for the palette picker, touching images/characters/tags/image_tags).
const LOAD_DDL = `CREATE TABLE site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
	CREATE TABLE images (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, slug TEXT,
		image_url TEXT, thumbnail_url TEXT, width INTEGER, height INTEGER, file_size INTEGER,
		md5hash TEXT, nsfw INTEGER NOT NULL DEFAULT 0, published INTEGER NOT NULL DEFAULT 1,
		source_post_url TEXT, artist_id INTEGER, collection_id INTEGER, commissioned_at TEXT,
		parent_image_id INTEGER, variant_label TEXT, featured INTEGER NOT NULL DEFAULT 0,
		featured_order INTEGER, created_at TEXT);
	CREATE TABLE characters (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
		is_owner INTEGER NOT NULL DEFAULT 0, reference_image_id INTEGER, created_at TEXT);
	CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, created_at TEXT);
	CREATE TABLE image_tags (image_id INTEGER NOT NULL, tag_id INTEGER NOT NULL);
	CREATE TABLE artists (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, avatar_url TEXT,
		twitter_url TEXT, bluesky_url TEXT, telegram_url TEXT, furaffinity_url TEXT,
		deviantart_url TEXT, patreon_url TEXT, instagram_url TEXT, global_id TEXT UNIQUE,
		registry_version INTEGER, registry_synced_at TEXT, aliases TEXT,
		avatar_resolved_at TEXT, ledger_private INTEGER NOT NULL DEFAULT 0, refurrer_person_id TEXT, created_at TEXT NOT NULL);`;

const LOAD_URL = new URL('https://taro.surf/admin/settings');

// The load and the supporter-key action render the expiry date and its countdown
// in the operator's zone, which hooks resolves onto locals (SONA-119). 'UTC' is
// what an absent or unusable cookie yields, and what the fixed-date assertions
// below expect.
function loadEvent(platform: App.Platform, tz = 'UTC') {
	return { platform, url: LOAD_URL, locals: { timeZone: tz } } as never;
}

describe('settings load — adminEmail is raw, never in public settings', () => {
	it('surfaces the raw adminEmail and keeps it out of the settings object', async () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(LOAD_DDL);
		const d1 = makeD1(sqlite);
		const db = drizzle(d1, { schema });
		const platform = { env: { DB: d1 } } as unknown as App.Platform;
		await setRawSetting(db, 'adminEmail', 'recover@taro.surf');

		const result = (await load(loadEvent(platform))) as {
			adminEmail: string;
			settings: Record<string, unknown>;
		};

		expect(result.adminEmail).toBe('recover@taro.surf');
		// adminEmail must never leak into the client-exposed SiteSettings.
		expect(result.settings.adminEmail).toBeUndefined();
	});
});

function makeLoadDb(env: Record<string, unknown> = {}) {
	const sqlite = new Database(':memory:');
	sqlite.exec(LOAD_DDL);
	const d1 = makeD1(sqlite);
	return {
		db: drizzle(d1, { schema }),
		platform: { env: { DB: d1, ...env } } as unknown as App.Platform
	};
}

describe('settings load — Resend config exposes presence only', () => {
	it('reports both secrets as set without echoing their values', async () => {
		const { platform } = makeLoadDb({
			RESEND_API_KEY: 're_secret_value',
			RESEND_FROM: 'Sona <hi@example.com>'
		});

		const result = (await load(loadEvent(platform))) as unknown as Record<string, unknown>;

		expect(result.resendKeySet).toBe(true);
		expect(result.resendFromSet).toBe(true);
		// Presence only — the secret strings must never appear anywhere in the payload.
		expect(JSON.stringify(result)).not.toContain('re_secret_value');
		expect(JSON.stringify(result)).not.toContain('hi@example.com');
	});

	it('reports both secrets as unset when the env vars are absent', async () => {
		const { platform } = makeLoadDb({});

		const result = (await load(loadEvent(platform))) as unknown as Record<string, unknown>;

		expect(result.resendKeySet).toBe(false);
		expect(result.resendFromSet).toBe(false);
	});

	it('treats an empty-string secret as unset (a blank binding is not configured)', async () => {
		const { platform } = makeLoadDb({ RESEND_API_KEY: '', RESEND_FROM: '' });

		const result = (await load(loadEvent(platform))) as unknown as Record<string, unknown>;

		expect(result.resendKeySet).toBe(false);
		expect(result.resendFromSet).toBe(false);
	});
});

describe('settings load — ref-sheet picker source', () => {
	it('is null when no reference sheet exists (the UI shows a designate-one hint)', async () => {
		const { platform } = makeLoadDb();

		const result = (await load(loadEvent(platform))) as unknown as {
			refImageSrc: unknown;
		};

		expect(result.refImageSrc).toBeNull();
	});

	it('resolves the newest published reference-tagged image with a client strategy', async () => {
		const { db, platform } = makeLoadDb();
		const img = await db
			.insert(schema.images)
			.values({
				title: 'ref',
				slug: 'ref',
				imageUrl: 'https://abc12.ufs.sh/f/key',
				artistId: 1,
				createdAt: '2026-01-01'
			})
			.returning({ id: schema.images.id })
			.get();
		const tag = await db.insert(schema.tags).values({ name: 'reference' }).returning({ id: schema.tags.id }).get();
		await db.insert(schema.imageTags).values({ imageId: img.id, tagId: tag.id });

		const result = (await load(loadEvent(platform))) as unknown as {
			refImageSrc: { src: string; crossorigin: boolean };
		};

		// UploadThing host → raw URL + crossorigin (see ref-image.test.ts for the
		// full strategy matrix; this just proves the load wires it through).
		expect(result.refImageSrc).toEqual({ src: 'https://abc12.ufs.sh/f/key', crossorigin: true });
	});
});

describe('settings load — con card (SONA-115)', () => {
	type ConCard = {
		name: string;
		species: string;
		pronouns: string;
		colors: Array<{ name: string; hex: string }>;
		handles: Array<{ platform: string; value: string }>;
		avatarSrc: string | null;
		artCredit: string | null;
		connectUrl: string;
		displayDomain: string;
	};

	async function conCard(db: ReturnType<typeof drizzle>, platform: App.Platform): Promise<ConCard> {
		const result = (await load(loadEvent(platform))) as unknown as { conCard: ConCard };
		return result.conCard;
	}

	/** A reference sheet by the given artist, resolved the same way /art does. */
	async function seedRefSheet(db: ReturnType<typeof drizzle>, artist: Record<string, string>) {
		const row = await db
			.insert(schema.artists)
			.values({ ...artist, createdAt: '2026-01-01' } as typeof schema.artists.$inferInsert)
			.returning({ id: schema.artists.id })
			.get();
		const img = await db
			.insert(schema.images)
			.values({
				title: 'ref',
				slug: 'ref',
				imageUrl: 'https://abc12.ufs.sh/f/key',
				artistId: row.id,
				createdAt: '2026-01-01'
			})
			.returning({ id: schema.images.id })
			.get();
		const tag = await db
			.insert(schema.tags)
			.values({ name: 'reference' })
			.returning({ id: schema.tags.id })
			.get();
		await db.insert(schema.imageTags).values({ imageId: img.id, tagId: tag.id });
	}

	it('points the QR at /connect, never at the /connect/qr scan target', async () => {
		const { db, platform } = makeLoadDb();

		const card = await conCard(db, platform);

		// A printed card outlives the app, and /connect is never gated.
		expect(card.connectUrl).toBe('https://taro.surf/connect');
		expect(card.connectUrl).not.toContain('/connect/qr');
	});

	it('prefers the configured canonical origin over the host the admin opened', async () => {
		const { db, platform } = makeLoadDb();
		// The request in loadEvent is https://taro.surf; the card must carry the
		// canonical domain instead, since it is printed once.
		await setRawSetting(db, 'siteUrl', 'https://taro.example/');

		const card = await conCard(db, platform);

		expect(card.connectUrl).toBe('https://taro.example/connect');
		expect(card.displayDomain).toBe('taro.example');
	});

	it('carries the sona profile, with the owner name winning over the site name', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, 'siteName', 'Taro Surf');
		await setRawSetting(db, 'ownerName', 'Taro');
		await setRawSetting(db, 'sonaSpecies', 'Red panda');
		await setRawSetting(db, 'sonaColors', JSON.stringify([{ name: 'Rust', hex: '#b45309' }]));

		const card = await conCard(db, platform);

		expect(card.name).toBe('Taro');
		expect(card.species).toBe('Red panda');
		expect(card.colors).toEqual([{ name: 'Rust', hex: '#b45309' }]);
	});

	it('carries the pronouns setting, and an empty string when it is unset (SONA-210)', async () => {
		const { db, platform } = makeLoadDb();

		// Unset is the shape the card reads to decide whether to offer a toggle at
		// all, so it has to be '' rather than null or undefined.
		expect((await conCard(db, platform)).pronouns).toBe('');

		await setRawSetting(db, 'pronouns', 'they/them');

		expect((await conCard(db, platform)).pronouns).toBe('they/them');
	});

	it('offers every configured social, in card order', async () => {
		const { db, platform } = makeLoadDb();
		// All six socials the settings hold. Each draws its own mark on the card,
		// so none of them is worth withholding from the picker.
		await setRawSetting(db, 'blueskyUrl', 'https://bsky.app/profile/taro.surf');
		await setRawSetting(db, 'telegramUrl', 'https://t.me/taro_tg');
		await setRawSetting(db, 'twitterUrl', 'https://twitter.com/taro_x');
		await setRawSetting(db, 'furAffinityUrl', 'https://www.furaffinity.net/user/taro_fa');
		await setRawSetting(db, 'furtrackUrl', 'https://furtrack.com/user/taro_ft');
		await setRawSetting(db, 'instagramUrl', 'https://instagram.com/taro_ig');

		const card = await conCard(db, platform);

		// The platform id rather than its name: the card draws the platform as its
		// icon, and the settings UI resolves the name it shows from the same id.
		expect(card.handles).toEqual([
			{ platform: 'bluesky', value: '@taro.surf' },
			{ platform: 'telegram', value: '@taro_tg' },
			{ platform: 'twitter', value: '@taro_x' },
			{ platform: 'furaffinity', value: '@taro_fa' },
			{ platform: 'furtrack', value: '@taro_ft' },
			{ platform: 'instagram', value: '@taro_ig' }
		]);
	});

	it('drops a setting with no handle in it', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, 'blueskyUrl', 'https://bsky.app/profile/taro.surf');
		// A bare platform URL carries no account (social-label rule 2). On a card
		// that row would tell a stranger nothing, so it must not be there at all.
		await setRawSetting(db, 'twitterUrl', 'https://twitter.com');
		await setRawSetting(db, 'furtrackUrl', 'https://furtrack.com');

		const card = await conCard(db, platform);

		expect(card.handles).toEqual([{ platform: 'bluesky', value: '@taro.surf' }]);
	});

	it('sends the persona avatar for the front, same-origin so the page can read it', async () => {
		const { db, platform } = makeLoadDb();
		// The front holds the persona's face, not the reference sheet: the card is
		// worn, and what a stranger matches against is a head.
		await setRawSetting(db, 'adminAvatarUrl', '/img/avatars/owner/face.jpg');

		expect((await conCard(db, platform)).avatarSrc).toBe('/img/avatars/owner/face.jpg');
	});

	it('leaves the avatar null when none is set, so the front falls back to an initial', async () => {
		const { db, platform } = makeLoadDb();

		expect((await conCard(db, platform)).avatarSrc).toBeNull();
	});

	it('routes a hotlinked avatar through the byte proxy, so the face still prints', async () => {
		const { db, platform } = makeLoadDb();
		// A hotlink we never re-hosted has no same-origin form, and the download
		// paths read the avatar's bytes through fetch, which connect-src confines
		// to our origin. Handing the card the raw URL is what used to put an
		// initial where the operator's face belongs — on a badge whose whole job
		// is letting someone confirm they met the right person.
		await setRawSetting(db, 'adminAvatarUrl', 'https://cdn.bsky.app/img/avatar/plain/x');

		expect((await conCard(db, platform)).avatarSrc).toBe('/api/admin/avatar');
	});

	it('proxies an avatar that only a crossorigin <img> could read', async () => {
		const { db, platform } = makeLoadDb();
		// storedImageSource answers for the ref-sheet picker, which loads through
		// an <img> and can set crossorigin. The card uses fetch, so that answer is
		// right for the picker and unreadable here. UploadThing serves
		// Access-Control-Allow-Origin: * and it makes no difference: CORS is not
		// what blocks this, connect-src is.
		await setRawSetting(db, 'adminAvatarUrl', 'https://utfs.io/f/abc123');

		expect((await conCard(db, platform)).avatarSrc).toBe('/api/admin/avatar');
	});

	it('credits the reference sheet by the artist handle when there is one', async () => {
		const { db, platform } = makeLoadDb();
		await seedRefSheet(db, { name: 'Nori', blueskyUrl: 'https://bsky.app/profile/nori.art' });

		expect((await conCard(db, platform)).artCredit).toBe('@nori.art');
	});

	it('falls back to the artist name, and to no credit at all without an artist', async () => {
		const withName = makeLoadDb();
		await seedRefSheet(withName.db, { name: 'Nori' });
		expect((await conCard(withName.db, withName.platform)).artCredit).toBe('Nori');

		const bare = makeLoadDb();
		expect((await conCard(bare.db, bare.platform)).artCredit).toBeNull();
	});
});

describe('settings connectRegistry — reconnect guard', () => {
	it('refuses to mint a second key while one is already stored', async () => {
		const { db, platform } = makeDb();
		await db.insert(siteSettings).values({ key: REGISTRY_API_KEY_SETTING, value: 'existing-key' });

		const result = await actions.connectRegistry(connectEvent(platform, { signupToken: 'tok' }));

		expect(result).toMatchObject({ status: 400, data: { alreadyConnected: true } });
		// No registration request went out, and the stored key is untouched.
		expect(fetchMock).not.toHaveBeenCalled();
		expect(await getRawSetting(db, REGISTRY_API_KEY_SETTING)).toBe('existing-key');
	});
});

describe('settings syncNow — a refusal is a localizable reason, not a raw message', () => {
	function syncEvent(platform: App.Platform) {
		return { platform } as never;
	}

	/** N local artists with a handle and no globalId — i.e. N backfill searches. */
	async function seedUnlinked(db: ReturnType<typeof makeDb>['db'], n: number) {
		const now = new Date().toISOString();
		await db.insert(artists).values(
			Array.from({ length: n }, (_, i) => ({
				name: `a${i}`,
				twitterUrl: `https://twitter.com/a${i}`,
				createdAt: now
			}))
		);
	}

	const JSON_HEADERS = { 'content-type': 'application/json' };
	const emptyDelta = () =>
		new Response(JSON.stringify({ artists: [], nextCursor: null }), {
			status: 200,
			headers: JSON_HEADERS
		});
	const emptySearch = () =>
		new Response(JSON.stringify({ artists: [] }), { status: 200, headers: JSON_HEADERS });

	/**
	 * Route registry HTTP by endpoint, so a test states only the half it is about.
	 * Either side may answer with a rejection instead of a response.
	 */
	function mockRegistry(opts: {
		search?: () => Response | Promise<Response>;
		delta?: () => Response | Promise<Response>;
	}) {
		vi.mocked(fetch).mockImplementation((input: RequestInfo | URL) =>
			Promise.resolve(
				String(input).includes('/v1/artists/search')
					? (opts.search ?? emptySearch)()
					: (opts.delta ?? emptyDelta)()
			)
		);
	}

	// The action must hand back a REASON, not the thrown message: the page wraps it in
	// m.admin_settings_sync_refused so a Japanese operator doesn't get English internals.
	it('502s with the registry reason (and no raw message) when the fork key is refused', async () => {
		const { db, platform } = makeDb();
		await db.insert(siteSettings).values({ key: REGISTRY_API_KEY_SETTING, value: 'revoked-key' });
		vi.mocked(fetch).mockImplementation((input: RequestInfo | URL) =>
			Promise.resolve(
				String(input).includes('/v1/artists?')
					? new Response(JSON.stringify({ error: 'invalid fork key' }), {
							status: 401,
							headers: { 'content-type': 'application/json' }
						})
					: new Response(JSON.stringify({ artists: [] }), { status: 200 })
			)
		);

		const result = (await actions.syncNow(syncEvent(platform))) as {
			status: number;
			data: { syncRefusedReason?: string; syncUpstreamReason?: string; error?: string };
		};

		expect(result.status).toBe(502);
		expect(result.data.syncRefusedReason).toBe('invalid fork key');
		// The key really is the problem here, so it takes the key-specific toast.
		expect(result.data.syncUpstreamReason).toBeUndefined();
		// No untranslated internals ("registry delta refused: HTTP 401 …") in the payload.
		expect(result.data.error).toBeUndefined();
	});

	// A blocked search is not a key problem. Routing it through syncRefusedReason told
	// the operator to "check the registry connection below" while the key was fine, so
	// an unreachable registry gets its own reason field and its own wording.
	it('502s with an upstream reason (not a key refusal) when every search is challenged', async () => {
		const { db, platform } = makeDb();
		await db.insert(siteSettings).values({ key: REGISTRY_API_KEY_SETTING, value: 'good-key' });
		await seedUnlinked(db, 3);
		mockRegistry({
			search: () => new Response('<html/>', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
		});

		const result = (await actions.syncNow(syncEvent(platform))) as {
			status: number;
			data: { syncRefusedReason?: string; syncUpstreamReason?: string; error?: string };
		};

		expect(result.status).toBe(502);
		expect(result.data.syncUpstreamReason).toMatch(/blocked by a Cloudflare challenge/);
		expect(result.data.syncRefusedReason).toBeUndefined();
		expect(result.data.error).toBeUndefined();
	});

	// The 2026-09-17 incident on the admin surface: the delta feed itself answered with
	// a challenge page. That refusal is fatal (nothing got through) but it is not a key
	// problem, so it must NOT take the "check this site's key" wording.
	it('502s with the unreachable-registry wording when a challenge page answers the delta feed', async () => {
		const { db, platform } = makeDb();
		await db.insert(siteSettings).values({ key: REGISTRY_API_KEY_SETTING, value: 'good-key' });
		vi.stubGlobal(
			'fetch',
			vi.fn(() =>
				Promise.resolve(
					new Response('<html/>', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
				)
			)
		);

		const result = (await actions.syncNow(syncEvent(platform))) as {
			status: number;
			data: { syncRefusedReason?: string; syncUpstreamReason?: string };
		};

		expect(result.status).toBe(502);
		expect(result.data.syncUpstreamReason).toMatch(/blocked by a Cloudflare challenge/);
		expect(result.data.syncRefusedReason).toBeUndefined();
	});

	// The reason is an upstream string we don't control, and it lands on an admin screen
	// (and in a screenshot, and in a support paste). It gets the same redaction the cron
	// body gets.
	it('redacts an email echoed back inside the registry reason', async () => {
		const { db, platform } = makeDb();
		await db.insert(siteSettings).values({ key: REGISTRY_API_KEY_SETTING, value: 'revoked-key' });
		vi.mocked(fetch).mockImplementation((input: RequestInfo | URL) =>
			Promise.resolve(
				String(input).includes('/v1/artists?')
					? new Response(JSON.stringify({ error: 'no fork for owner@example.com' }), {
							status: 401,
							headers: { 'content-type': 'application/json' }
						})
					: new Response(JSON.stringify({ artists: [] }), { status: 200 })
			)
		);

		const result = (await actions.syncNow(syncEvent(platform))) as {
			status: number;
			data: { syncRefusedReason?: string };
		};

		expect(result.data.syncRefusedReason).not.toContain('owner@example.com');
		expect(result.data.syncRefusedReason).toContain('[redacted]');
	});

	// Same redaction on the OTHER reason field: a network error's message carries
	// whatever the runtime put in it, and this one lands on an admin screen (and in a
	// screenshot, and in a support paste).
	it('redacts an email echoed back inside the search failure reason', async () => {
		const { db, platform } = makeDb();
		await db.insert(siteSettings).values({ key: REGISTRY_API_KEY_SETTING, value: 'good-key' });
		await seedUnlinked(db, 3);
		mockRegistry({
			search: () => Promise.reject(new Error('connect ECONNREFUSED for owner@example.com'))
		});

		const result = (await actions.syncNow(syncEvent(platform))) as {
			status: number;
			data: { syncUpstreamReason?: string };
		};

		expect(result.status).toBe(502);
		expect(result.data.syncUpstreamReason).not.toContain('owner@example.com');
		expect(result.data.syncUpstreamReason).toContain('[redacted]');
	});

	it('400s when the shared registry is not configured', async () => {
		const { platform } = makeDb();

		const result = await actions.syncNow(syncEvent(platform));
		expect(result).toMatchObject({ status: 400 });
	});

	it('succeeds with a summary on a healthy sync', async () => {
		const { db, platform } = makeDb();
		await db.insert(siteSettings).values({ key: REGISTRY_API_KEY_SETTING, value: 'good-key' });
		vi.mocked(fetch).mockImplementation(() =>
			Promise.resolve(
				new Response(JSON.stringify({ artists: [], nextCursor: null }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				})
			)
		);

		const result = (await actions.syncNow(syncEvent(platform))) as {
			success: boolean;
			syncCounts: { refreshed: number; linked: number };
			syncDegraded?: { failed: number; rateLimited: number };
		};
		expect(result.success).toBe(true);
		// Counts, not a sentence: the toast wording is localized on the page.
		expect(result.syncCounts).toEqual({ refreshed: 0, linked: 0 });
		expect(result.syncDegraded).toBeUndefined();
	});

	// "0 refreshed, 0 newly linked" is the same sentence whether there was nothing to
	// do or nothing got through. Pass the failure count so the toast can say which.
	it('reports how many registry calls failed on a partially degraded run', async () => {
		const { db, platform } = makeDb();
		await db.insert(siteSettings).values({ key: REGISTRY_API_KEY_SETTING, value: 'good-key' });
		await seedUnlinked(db, 2);
		let searches = 0;
		mockRegistry({
			search: () => (searches++ === 0 ? new Response('bad gateway', { status: 502 }) : emptySearch())
		});

		const result = (await actions.syncNow(syncEvent(platform))) as {
			success: boolean;
			syncDegraded?: { failed: number; rateLimited: number };
		};
		expect(result.success).toBe(true);
		expect(result.syncDegraded).toEqual({ failed: 1, rateLimited: 0 });
	});

	// A rate limit never fails the run, but a run whose every search was 429'd did no
	// backfill at all — reporting it as a clean "0 refreshed, 0 newly linked" is the
	// silent empty result the rest of this change exists to prevent.
	it('reports rate-limited calls separately on a run that was all back-pressure', async () => {
		const { db, platform } = makeDb();
		await db.insert(siteSettings).values({ key: REGISTRY_API_KEY_SETTING, value: 'good-key' });
		await seedUnlinked(db, 3);
		mockRegistry({ search: () => new Response('slow down', { status: 429 }) });

		const result = (await actions.syncNow(syncEvent(platform))) as {
			success: boolean;
			syncDegraded?: { failed: number; rateLimited: number };
		};
		expect(result.success).toBe(true);
		expect(result.syncDegraded).toEqual({ failed: 0, rateLimited: 3 });
	});
});

// saveSite must distinguish a field ABSENT from the POST (skip — the posting
// form doesn't manage that setting) from a field PRESENT but blank (deliberate
// clear). Conditionally-rendered fields (splash subtitle, sona sheet, theme
// pickers) were otherwise silently blanked by saves from forms that don't
// render them (#60: a splash subtitle kept reverting to the fallback).
async function seed(db: ReturnType<typeof makeDb>['db'], key: string, value: string) {
	await db.insert(siteSettings).values({ key, value });
}

describe('saveSite — absent fields are skipped, blank fields clear (#60)', () => {
	it('a POST omitting splashSubtitle leaves the stored value intact', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'splashSubtitle', 'shiba supreme');

		await actions.saveSite(saveSiteEvent(platform, { siteName: 'sheeb.net' }));

		expect(await getRawSetting(db, 'splashSubtitle')).toBe('shiba supreme');
		expect(await getRawSetting(db, 'siteName')).toBe('sheeb.net');
	});

	it('a POST with splashSubtitle present-but-blank clears it deliberately', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'splashSubtitle', 'shiba supreme');

		await actions.saveSite(saveSiteEvent(platform, { siteName: 'sheeb.net', splashSubtitle: '' }));

		expect(await getRawSetting(db, 'splashSubtitle')).toBe('');
	});

	it('a POST omitting themeId/landingLayout does not reset them to defaults', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'themeId', 'terracotta');
		await seed(db, 'landingLayout', 'threePath');

		await actions.saveSite(saveSiteEvent(platform, { ownerName: 'Test Owner' }));

		expect(await getRawSetting(db, 'themeId')).toBe('terracotta');
		expect(await getRawSetting(db, 'landingLayout')).toBe('threePath');
	});

	it('a POST omitting bluesky leaves blueskyUrl and the derived avatar alone', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'blueskyUrl', 'https://bsky.app/profile/sona.e2e.example');
		await seed(db, 'adminAvatarUrl', 'https://cdn.bsky.app/img/avatar/plain/x');

		await actions.saveSite(saveSiteEvent(platform, { siteName: 'sheeb.net' }));

		expect(await getRawSetting(db, 'blueskyUrl')).toBe('https://bsky.app/profile/sona.e2e.example');
		expect(await getRawSetting(db, 'adminAvatarUrl')).toBe('https://cdn.bsky.app/img/avatar/plain/x');
	});

	it('a POST omitting sonaColors keeps the stored swatches', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'sonaColors', '[{"name":"fur","hex":"#DD5131"}]');

		await actions.saveSite(saveSiteEvent(platform, { siteName: 'sheeb.net' }));

		expect(await getRawSetting(db, 'sonaColors')).toBe('[{"name":"fur","hex":"#DD5131"}]');
	});
});

describe('settings saveSite — legal "last updated" stamps', () => {
	it('does not stamp when a non-legal field changes', async () => {
		const { db, platform } = makeDb();

		await actions.saveSite(saveSiteEvent(platform, { siteName: 'New' }));

		// No legal field in the POST → neither page's stamp is written.
		expect(await getRawSetting(db, 'privacyUpdatedAt')).toBeNull();
		expect(await getRawSetting(db, 'termsUpdatedAt')).toBeNull();
	});

	it('does not re-stamp when the policy text is unchanged', async () => {
		const { db, platform } = makeDb();
		await setRawSetting(db, 'privacyPolicy', 'X');
		await setRawSetting(db, 'privacyUpdatedAt', '2026-01-01');

		await actions.saveSite(saveSiteEvent(platform, { privacyPolicy: 'X', siteName: 'New' }));

		expect(await getRawSetting(db, 'privacyUpdatedAt')).toBe('2026-01-01');
	});

	it('stamps only the page whose text changed', async () => {
		const { db, platform } = makeDb();
		await setRawSetting(db, 'privacyPolicy', 'X');
		await setRawSetting(db, 'privacyUpdatedAt', '2026-01-01');

		await actions.saveSite(
			saveSiteEvent(platform, { privacyPolicy: 'X', termsOfService: 'Brand new terms' })
		);

		// Privacy text unchanged → its stamp stays; terms changed → stamped today.
		expect(await getRawSetting(db, 'privacyUpdatedAt')).toBe('2026-01-01');
		expect(await getRawSetting(db, 'termsUpdatedAt')).toBe(new Date().toISOString().slice(0, 10));
	});

	it('stamps the changed policy with today\'s date', async () => {
		const { db, platform } = makeDb();

		await actions.saveSite(saveSiteEvent(platform, { privacyPolicy: 'A fresh custom policy' }));

		expect(await getRawSetting(db, 'privacyUpdatedAt')).toBe(new Date().toISOString().slice(0, 10));
	});

	it('does not stamp when an override is cleared to empty', async () => {
		const { db, platform } = makeDb();
		await setRawSetting(db, 'privacyPolicy', 'X');
		await setRawSetting(db, 'privacyUpdatedAt', '2026-01-01');

		// Present-but-blank clears the override back to the built-in defaults; the
		// stamp is left untouched (and unread) rather than advanced to today.
		await actions.saveSite(saveSiteEvent(platform, { privacyPolicy: '' }));

		expect(await getRawSetting(db, 'privacyUpdatedAt')).toBe('2026-01-01');
	});
});

// The social() helper is absent → skip, present-blank → clear, present-value →
// save. normalizeSocialUrl is unit-tested on its own; these pin the three
// directions at the action level (twitter stands in for the non-bluesky
// socials, which share the exact same code path).
describe('settings saveSite — social() field directions', () => {
	it('a POST omitting a social leaves the stored value intact', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'twitterUrl', 'https://twitter.com/sona.e2e.example');

		await actions.saveSite(saveSiteEvent(platform, { siteName: 'sheeb.net' }));

		expect(await getRawSetting(db, 'twitterUrl')).toBe('https://twitter.com/sona.e2e.example');
	});

	it('a POST with a social present-but-blank clears it', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'twitterUrl', 'https://twitter.com/sona.e2e.example');

		await actions.saveSite(saveSiteEvent(platform, { twitter: '' }));

		expect(await getRawSetting(db, 'twitterUrl')).toBe('');
	});

	it('a POST with a social present-value normalizes and saves it', async () => {
		const { db, platform } = makeDb();

		await actions.saveSite(saveSiteEvent(platform, { twitter: 'sona.e2e.example' }));

		// A bare handle is normalized to the canonical profile URL before storage.
		expect(await getRawSetting(db, 'twitterUrl')).toBe('https://twitter.com/sona.e2e.example');
	});

	it('saves the instagram field under the instagramUrl key', async () => {
		const { db, platform } = makeDb();

		await actions.saveSite(saveSiteEvent(platform, { instagram: 'sona.e2e.example' }));

		expect(await getRawSetting(db, 'instagramUrl')).toBe('https://www.instagram.com/sona.e2e.example');
	});
});

// The absent-bluesky branch is covered above; these pin the present branch,
// where the derived avatar is paired to the bluesky field.
describe('settings saveSite — bluesky present-branch re-resolves the avatar', () => {
	it('a present bluesky updates both blueskyUrl and the derived avatar', async () => {
		const { db, platform } = makeDb();
		vi.mocked(resolveAvatarUrl).mockClear();

		await actions.saveSite(saveSiteEvent(platform, { bluesky: 'sona.e2e.example' }));

		expect(await getRawSetting(db, 'blueskyUrl')).toBe(
			'https://bsky.app/profile/sona.e2e.example'
		);
		expect(resolveAvatarUrl).toHaveBeenCalledWith(
			{ blueskyUrl: 'https://bsky.app/profile/sona.e2e.example' },
			expect.objectContaining({ keyHint: 'owner', origin: 'https://taro.surf' })
		);
		expect(await getRawSetting(db, 'adminAvatarUrl')).toBe('/img/avatars/owner/derived.jpg');
	});

	// healOwnerAvatar in avatar.ts re-reads blueskyUrl alone before it writes
	// adminAvatarUrl. That guard is safe only while a save writes both keys in
	// one D1 batch, so a reader never sees the new handle with the old avatar.
	it('writes blueskyUrl and adminAvatarUrl in one batch, which the avatar heal guard relies on', async () => {
		const { platform } = makeDb();
		// Record the first bound parameter (the site_settings key) of each
		// statement, grouped by the batch call that runs it.
		const d1 = platform.env!.DB;
		const realPrepare = d1.prepare.bind(d1);
		const realBatch = d1.batch.bind(d1);
		const batches: unknown[][] = [];
		d1.prepare = ((query: string) => {
			const stmt = realPrepare(query);
			return {
				...stmt,
				bind: (...params: unknown[]) => ({ ...stmt.bind(...params), key: params[0] })
			};
		}) as typeof d1.prepare;
		d1.batch = ((stmts: Array<{ key: unknown }>) => {
			batches.push(stmts.map((s) => s.key));
			return realBatch(stmts as never);
		}) as typeof d1.batch;

		await actions.saveSite(saveSiteEvent(platform, { bluesky: 'sona.e2e.example' }));

		const withHandle = batches.filter((keys) => keys.includes('blueskyUrl'));
		expect(withHandle).toHaveLength(1);
		expect(withHandle[0]).toContain('adminAvatarUrl');
	});

	it('a present-but-blank bluesky clears both blueskyUrl and the avatar', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'blueskyUrl', 'https://bsky.app/profile/sona.e2e.example');
		await seed(db, 'adminAvatarUrl', 'https://cdn.bsky.app/img/avatar/plain/x');
		vi.mocked(resolveAvatarUrl).mockClear();

		await actions.saveSite(saveSiteEvent(platform, { bluesky: '' }));

		expect(await getRawSetting(db, 'blueskyUrl')).toBe('');
		expect(await getRawSetting(db, 'adminAvatarUrl')).toBe('');
		// No avatar lookup when bluesky is cleared — the avatar clears with it.
		expect(resolveAvatarUrl).not.toHaveBeenCalled();
	});

	// The site tab posts the bluesky field on every save, blank when no handle
	// is set. A fork with an avatar but no handle (the e2e seed is one) used to
	// lose it to any unrelated save, because blank-to-blank read as a clear.
	it('a blank bluesky with no stored handle keeps the avatar', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'adminAvatarUrl', '/img/avatars/owner/face.jpg');
		vi.mocked(resolveAvatarUrl).mockClear();

		await actions.saveSite(saveSiteEvent(platform, { siteName: 'Taro Surf', bluesky: '' }));

		expect(await getRawSetting(db, 'adminAvatarUrl')).toBe('/img/avatars/owner/face.jpg');
		expect(await getRawSetting(db, 'siteName')).toBe('Taro Surf');
		expect(resolveAvatarUrl).not.toHaveBeenCalled();
	});

	// getSettings answers a failed read with blank defaults, so deciding the clear
	// from it read a D1 error as "no stored handle": the handle blanked and the
	// avatar it produced stayed. A failed read must stop the save instead.
	it('a blank bluesky whose stored-handle read fails saves nothing', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'blueskyUrl', 'https://bsky.app/profile/sona.e2e.example');
		await seed(db, 'adminAvatarUrl', '/img/avatars/owner/face.jpg');

		// Fail the first settings read, the way a transient D1 error would.
		const d1 = platform.env!.DB;
		const realPrepare = d1.prepare.bind(d1);
		let failed = false;
		d1.prepare = ((query: string) => {
			if (!failed && /^select\b.*"site_settings"/i.test(query)) {
				failed = true;
				throw new Error('D1_ERROR: network connection lost');
			}
			return realPrepare(query);
		}) as typeof d1.prepare;

		const result = await actions.saveSite(
			saveSiteEvent(platform, { siteName: 'Taro Surf', bluesky: '' })
		);
		d1.prepare = realPrepare;

		expect(result).toMatchObject({ status: 503 });
		expect(await getRawSetting(db, 'blueskyUrl')).toBe(
			'https://bsky.app/profile/sona.e2e.example'
		);
		expect(await getRawSetting(db, 'adminAvatarUrl')).toBe('/img/avatars/owner/face.jpg');
		expect(await getRawSetting(db, 'siteName')).toBeNull();
	});

	// Unchanged-handle guard (#187): the site tab posts bluesky on EVERY save, so
	// an unrelated save (a transient resolve failure included) must not degrade an
	// owned re-hosted copy — the refresh cron would heal it back, but a day later
	// and only from a hotlink, so don't create the damage. With the handle
	// unchanged AND the avatar already ours, nothing could change, so the resolve
	// is skipped entirely (which is also what keeps a transient failure harmless).
	it('an UNCHANGED handle with an owned avatar skips re-resolution and keeps the avatar', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'blueskyUrl', 'https://bsky.app/profile/sona.e2e.example');
		// Root-relative '/img/…' is ours by definition (no-CDN R2 shape).
		await seed(db, 'adminAvatarUrl', '/img/avatars/owner/owned.jpg');
		vi.mocked(resolveAvatarUrl).mockClear();

		await actions.saveSite(saveSiteEvent(platform, { bluesky: 'sona.e2e.example' }));

		expect(resolveAvatarUrl).not.toHaveBeenCalled(); // no profile lookup, no re-host
		expect(await getRawSetting(db, 'adminAvatarUrl')).toBe('/img/avatars/owner/owned.jpg');
	});

	it('an unchanged handle still re-hosts when the stored avatar is a hotlink (skip is ownership-gated)', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'blueskyUrl', 'https://bsky.app/profile/sona.e2e.example');
		await seed(db, 'adminAvatarUrl', 'https://cdn.bsky.app/img/avatar/plain/rot.jpg');
		vi.mocked(resolveAvatarUrl).mockClear();

		await actions.saveSite(saveSiteEvent(platform, { bluesky: 'sona.e2e.example' }));

		expect(resolveAvatarUrl).toHaveBeenCalledTimes(1);
		expect(await getRawSetting(db, 'adminAvatarUrl')).toBe('/img/avatars/owner/derived.jpg');
	});

	// A handle CHANGE is authoritative (#197 review): when the new handle can't be
	// resolved+re-hosted, the OLD account's face must not persist under it.
	it('a CHANGED handle clears the owner avatar when resolution fails (null)', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'blueskyUrl', 'https://bsky.app/profile/old.bsky.social');
		await seed(db, 'adminAvatarUrl', '/img/avatars/owner/owned.jpg');
		vi.mocked(resolveAvatarUrl).mockResolvedValueOnce(null);

		await actions.saveSite(saveSiteEvent(platform, { bluesky: 'new.bsky.social' }));

		expect(await getRawSetting(db, 'blueskyUrl')).toBe('https://bsky.app/profile/new.bsky.social');
		expect(await getRawSetting(db, 'adminAvatarUrl')).toBe('');
	});

	it('a CHANGED handle clears instead of writing a hotlink fallback', async () => {
		const { db, platform } = makeDb();
		await seed(db, 'blueskyUrl', 'https://bsky.app/profile/old.bsky.social');
		await seed(db, 'adminAvatarUrl', '/img/avatars/owner/owned.jpg');
		// Re-host failed → resolveAvatarUrl falls back to the new account's hotlink;
		// storing a rot-prone hotlink for the owner is worse than clearing and
		// re-saving once storage recovers (the cron's heal is a slower backstop, not
		// a reason to store one).
		vi.mocked(resolveAvatarUrl).mockResolvedValueOnce(
			'https://cdn.bsky.app/img/avatar/plain/hotlink'
		);

		await actions.saveSite(saveSiteEvent(platform, { bluesky: 'new.bsky.social' }));

		expect(await getRawSetting(db, 'adminAvatarUrl')).toBe('');
	});
});

// The omit case is covered above. Settings COERCES an invalid enum to the
// default (unlike the wizard, which fail(400)s per #34); asserted only in the
// wizard's separate copy before now, so a settings-only regression would pass.
describe('settings saveSite — themeId/landingLayout present-branch', () => {
	it('saves a valid themeId and landingLayout as submitted', async () => {
		const { db, platform } = makeDb();

		await actions.saveSite(
			saveSiteEvent(platform, { themeId: 'terracotta', landingLayout: 'threePath' })
		);

		expect(await getRawSetting(db, 'themeId')).toBe('terracotta');
		expect(await getRawSetting(db, 'landingLayout')).toBe('threePath');
	});

	// The layout list comes from LANDING_LAYOUTS, so a new layout needs no change
	// to the action, only an entry in the registry.
	it('saves the passport layout from the registry', async () => {
		const { db, platform } = makeDb();

		await actions.saveSite(saveSiteEvent(platform, { landingLayout: 'passport' }));

		expect(await getRawSetting(db, 'landingLayout')).toBe('passport');
	});

	it('coerces an unrecognized themeId and landingLayout to their defaults', async () => {
		const { db, platform } = makeDb();

		await actions.saveSite(saveSiteEvent(platform, { themeId: 'neon', landingLayout: 'hero' }));

		expect(await getRawSetting(db, 'themeId')).toBe(DEFAULT_THEME_ID);
		expect(await getRawSetting(db, 'landingLayout')).toBe(DEFAULT_LANDING_LAYOUT);
	});
});

function saveSupporterKeyEvent(platform: App.Platform, key: string, tz = 'UTC') {
	const body = new FormData();
	body.append('supporterKey', key);
	return {
		platform,
		locals: { timeZone: tz },
		request: new Request('https://taro.surf/admin/settings?/saveSupporterKey', { method: 'POST', body })
	} as never;
}

function removeSupporterKeyEvent(platform: App.Platform) {
	return {
		platform,
		request: new Request('https://taro.surf/admin/settings?/removeSupporterKey', {
			method: 'POST',
			body: new FormData()
		})
	} as never;
}

describe('settings saveSupporterKey — store only verified, in-date keys (SONA-105)', () => {
	it('stores a key that verifies and is not expired, whitespace stripped', async () => {
		const { db, platform } = makeDb();
		vi.mocked(verifySupporterKey).mockResolvedValueOnce({
			valid: true,
			login: 'sparky',
			tier: 2,
			expiresAt: new Date('2026-09-01T00:00:00Z')
		});

		// Paste carries display-wrap whitespace; the stored value is stripped.
		const result = await actions.saveSupporterKey(saveSupporterKeyEvent(platform, 'head.\n tail '));

		expect(result).toEqual({ supporterKeySaved: true });
		expect(await getRawSetting(db, 'supporterKey')).toBe('head.tail');
	});

	it('dates the expired-paste error in the tz cookie zone', async () => {
		const { platform } = makeDb();
		vi.mocked(verifySupporterKey).mockResolvedValueOnce({
			valid: false,
			reason: 'expired',
			login: 'sparky',
			tier: 1,
			expiresAt: new Date('2026-08-18T00:00:00Z')
		});

		const result = await actions.saveSupporterKey(
			saveSupporterKeyEvent(platform, 'head.tail', 'Asia/Tokyo')
		);

		expect(result).toMatchObject({
			data: { supporterKeyError: 'expired', supporterKeyExpiredDate: '2026.08.18' }
		});
	});

	it('rejects an unverifiable key with the invalid error and stores nothing', async () => {
		const { db, platform } = makeDb();
		vi.mocked(verifySupporterKey).mockResolvedValueOnce({ valid: false, reason: 'bad-signature' });

		const result = await actions.saveSupporterKey(saveSupporterKeyEvent(platform, 'bogus.token'));

		expect(result).toMatchObject({ status: 400, data: { supporterKeyError: 'invalid' } });
		expect(await getRawSetting(db, 'supporterKey')).toBeNull();
	});

	it('rejects an expired paste with the dated expired error and stores nothing', async () => {
		const { db, platform } = makeDb();
		vi.mocked(verifySupporterKey).mockResolvedValueOnce({
			valid: false,
			reason: 'expired',
			login: 'sparky',
			tier: 1,
			expiresAt: new Date('2026-07-11T00:00:00Z')
		});

		const result = await actions.saveSupporterKey(saveSupporterKeyEvent(platform, 'old.token'));

		expect(result).toMatchObject({
			status: 400,
			data: { supporterKeyError: 'expired', supporterKeyExpiredDate: '2026.07.10' }
		});
		expect(await getRawSetting(db, 'supporterKey')).toBeNull();
	});

	it('rejects an empty submission as invalid', async () => {
		const { platform } = makeDb();
		vi.mocked(verifySupporterKey).mockClear();

		const result = await actions.saveSupporterKey(saveSupporterKeyEvent(platform, '   '));

		expect(result).toMatchObject({ status: 400, data: { supporterKeyError: 'invalid' } });
		expect(verifySupporterKey).not.toHaveBeenCalled();
	});
});

describe('settings removeSupporterKey — clears the stored key', () => {
	it('clears a stored supporter key', async () => {
		const { db, platform } = makeDb();
		await setRawSetting(db, 'supporterKey', 'head.tail');

		const result = await actions.removeSupporterKey(removeSupporterKeyEvent(platform));

		expect(result).toEqual({ supporterKeyRemoved: true });
		expect(await getRawSetting(db, 'supporterKey')).toBe('');
	});
});

// The admin layout's expiry notice reads a memoized status (SONA-118). Both
// actions write the key row, so both must drop that memo — otherwise the notice
// keeps describing the previous key for up to a minute after the operator acted.
describe('supporter-key actions — invalidate the memoized status (SONA-118)', () => {
	// Unlike the other two suites this file has no file-level memo hook, and every
	// test here opens by priming the memo — so clear it on both sides.
	beforeEach(() => {
		clearSupporterKeyStatusCache();
	});

	afterEach(() => {
		// These stub verification for a whole test (not once), so undo both the
		// standing stub and the memo they primed.
		vi.mocked(verifySupporterKey).mockReset();
		clearSupporterKeyStatusCache();
	});

	it('saveSupporterKey makes the next status resolution see the new key', async () => {
		const { db, platform } = makeDb();
		const now = new Date();
		// Prime the memo while no key is stored.
		expect(await getSupporterKeyStatus(db, now, 'UTC')).toBeNull();

		vi.mocked(verifySupporterKey).mockResolvedValue({
			valid: true,
			login: 'sparky',
			tier: 2,
			expiresAt: new Date(now.getTime() + 30 * 86_400_000)
		});
		await actions.saveSupporterKey(saveSupporterKeyEvent(platform, 'head.tail'));

		expect(await getSupporterKeyStatus(db, now, 'UTC')).toMatchObject({ state: 'valid' });
	});

	it('the settings page load reads past the memo rather than answering from it', async () => {
		// The page keeps its own read + verify so it can never render a transient D1
		// error as "no key" (decision of 2026-08-07). Prime the memo with "no key
		// stored", then store one: a page load switched over to the memo — the
		// tempting edit now that this file imports the cache helpers — would answer
		// from that stale null instead.
		const { db, platform } = makeLoadDb();
		const now = new Date();
		expect(await getSupporterKeyStatus(db, now, 'UTC')).toBeNull();

		await setRawSetting(db, 'supporterKey', 'head.tail');
		vi.mocked(verifySupporterKey).mockResolvedValue({
			valid: true,
			login: 'sparky',
			tier: 2,
			expiresAt: new Date(now.getTime() + 30 * 86_400_000)
		});

		const result = (await load(loadEvent(platform))) as unknown as {
			supporterKey: { state: string } | null;
		};

		expect(result.supporterKey).toMatchObject({ state: 'valid' });
	});

	it('removeSupporterKey makes the next status resolution see no key', async () => {
		const { db, platform } = makeDb();
		const now = new Date();
		await setRawSetting(db, 'supporterKey', 'head.tail');
		vi.mocked(verifySupporterKey).mockResolvedValue({
			valid: true,
			login: 'sparky',
			tier: 2,
			expiresAt: new Date(now.getTime() + 30 * 86_400_000)
		});
		expect(await getSupporterKeyStatus(db, now, 'UTC')).toMatchObject({ state: 'valid' });

		await actions.removeSupporterKey(removeSupporterKeyEvent(platform));

		expect(await getSupporterKeyStatus(db, now, 'UTC')).toBeNull();
	});
});

describe('settings load — supporter key is raw + verified, never in public settings', () => {
	it('surfaces a verified key as valid and keeps the token out of settings', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, 'supporterKey', 'head.tail');
		vi.mocked(verifySupporterKey).mockResolvedValueOnce({
			valid: true,
			login: 'sparky',
			tier: 2,
			expiresAt: new Date('2026-11-01T00:00:00Z')
		});

		// A synthetic in-window flag for this test only (restored in the finally),
		// with a GA date far enough out that the assertion below never turns into
		// a comparison of two empty lists as the shipped registry empties.
		EARLY_ACCESS['probe'] = { gaDate: '2999-01-01', label: () => 'Probe' };
		// Frozen inside the commission-ledger window. earlyAccessActive is a
		// comparison against the wall clock, so on the real one this test goes red
		// the morning the flag GAs, which is the day it is least worth reading a
		// red suite.
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-10-20T12:00:00Z'));
		try {
			const result = (await load(loadEvent(platform))) as unknown as {
				supporterKey: { keyRecord: string; state: string; validUntil: string } | null;
				earlyAccess: unknown[];
				settings: Record<string, unknown>;
			};

			// Exact shape on purpose: any NEW field added to the payload must be
			// re-reviewed here before it rides to the client. 'head.tail' is under the
			// masking threshold, so it passes through — the mask itself is covered in
			// supporter-key.test.ts and the "never ships the full token" test below.
			expect(result.supporterKey).toEqual({
				keyRecord: 'head.tail',
				state: 'valid',
				validUntil: '2026.10.31',
				// UTC-pinned twin of validUntil; keys the dismissal cookie (SONA-119).
				dismissKey: '2026.10.31',
				// Reviewed for this guard: which half of the warning window the key is
				// in. Two values, derived from the expiry the payload already carries —
				// it tells the client nothing the token or the dates don't.
				dismissPhase: expect.stringMatching(/^(early|final)$/),
				daysRemaining: expect.any(Number),
				expiringSoon: expect.any(Boolean)
			});
			// Each flag inside its window surfaces as flag + display-formatted GA
			// date — and nothing else rides along (a NEW field in the mapping must
			// be re-reviewed here first).
			//
			// Reviewed for this guard: 'commission-ledger' is the shipped
			// registry's entry (SONA-236). Its gaDate is a placeholder that release
			// prep resets, so update this line with it. The clock above is frozen
			// inside that window, so this stays true after the date passes in the
			// real world.
			expect(result.earlyAccess).toEqual([
				{ flag: 'commission-ledger', gaDate: '2026.11.11' },
				{ flag: 'probe', gaDate: '2999.01.01' }
			]);
			// The token must never leak into the client-exposed SiteSettings.
			expect(result.settings.supporterKey).toBeUndefined();
		} finally {
			vi.useRealTimers();
			delete EARLY_ACCESS['probe'];
		}
	});

	it('surfaces an expired key as expired (still shown, with its date)', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, 'supporterKey', 'old.token');
		vi.mocked(verifySupporterKey).mockResolvedValueOnce({
			valid: false,
			reason: 'expired',
			login: 'sparky',
			tier: 1,
			expiresAt: new Date('2026-07-11T00:00:00Z')
		});

		const result = (await load(loadEvent(platform))) as unknown as {
			supporterKey: { state: string; validUntil: string } | null;
		};

		expect(result.supporterKey).toMatchObject({ state: 'expired', validUntil: '2026.07.10' });
	});

	it('falls through to no key when a stored token no longer verifies', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, 'supporterKey', 'corrupt');
		vi.mocked(verifySupporterKey).mockResolvedValueOnce({ valid: false, reason: 'malformed' });

		const result = (await load(loadEvent(platform))) as unknown as {
			supporterKey: unknown;
		};

		expect(result.supporterKey).toBeNull();
	});

	it('ships the mask and never the stored token, anywhere in the payload', async () => {
		// The page used to send the whole signed key and truncate at render, which
		// put a working key in the SSR payload and the client bundle. Scanning the
		// SERIALIZED payload is the check that survives a refactor: any field that
		// carries the token back — under any name — fails here.
		const token = `${'a'.repeat(60)}.${'b'.repeat(86)}`;
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, 'supporterKey', token);
		vi.mocked(verifySupporterKey).mockResolvedValueOnce({
			valid: true,
			login: 'sparky',
			tier: 2,
			expiresAt: new Date('2026-09-01T00:00:00Z')
		});

		const result = (await load(loadEvent(platform))) as unknown as {
			supporterKey: { keyRecord: string } | null;
		};

		expect(result.supporterKey?.keyRecord).toBe(supporterKeyDisplayRecord(token));
		expect(JSON.stringify(result)).not.toContain(token);
	});
});

describe('settings load — expiring-soon boundary (SONA-114)', () => {

	async function loadWithExpiry(expiresAt: Date) {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, 'supporterKey', 'head.tail');
		vi.mocked(verifySupporterKey).mockResolvedValueOnce({
			valid: true,
			login: 'sparky',
			tier: 2,
			expiresAt
		});
		return (await load(loadEvent(platform))) as unknown as {
			supporterKey: { state: string; daysRemaining: number; expiringSoon: boolean } | null;
		};
	}

	it('flags a key just inside the 7-day window', async () => {
		// 7 calendar days out — the last value inside the window.
		const result = await loadWithExpiry(expInDays(7));
		expect(result.supporterKey).toMatchObject({ state: 'valid', daysRemaining: 7, expiringSoon: true });
	});

	it('does not flag a key just outside the window', async () => {
		// 8 calendar days out — the first value outside.
		const result = await loadWithExpiry(expInDays(8));
		expect(result.supporterKey).toMatchObject({ state: 'valid', daysRemaining: 8, expiringSoon: false });
	});

	it('reports 1 day remaining on the key\'s last covered day', async () => {
		const result = await loadWithExpiry(expInDays(1));
		expect(result.supporterKey).toMatchObject({ state: 'valid', daysRemaining: 1, expiringSoon: true });
	});

	// SONA-119: the load dates the card in the operator's zone, so the date and
	// the countdown next to it are read off one instant in one zone. Without the
	// cookie reaching resolveSupporterKeyStatus this stays on UTC for everyone.
	it('dates the card in the tz cookie zone', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, 'supporterKey', 'head.tail');
		// Once per load below — a persistent mock would leak into later tests if an
		// assertion here threw before the reset.
		const verified = {
			valid: true,
			login: 'sparky',
			tier: 2,
			// Last covered instant 2026-08-17T23:59:59Z — the 17th in UTC, already
			// the 18th anywhere east of it.
			expiresAt: new Date('2026-08-18T00:00:00Z')
		} as const;
		vi.mocked(verifySupporterKey).mockResolvedValueOnce(verified).mockResolvedValueOnce(verified);

		const utc = (await load(loadEvent(platform))) as unknown as {
			supporterKey: { validUntil: string };
		};
		const tokyo = (await load(loadEvent(platform, 'Asia/Tokyo'))) as unknown as {
			supporterKey: { validUntil: string };
		};

		expect(utc.supporterKey.validUntil).toBe('2026.08.17');
		expect(tokyo.supporterKey.validUntil).toBe('2026.08.18');
	});

	it('an expired key is expired, never expiring-soon', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, 'supporterKey', 'old.token');
		vi.mocked(verifySupporterKey).mockResolvedValueOnce({
			valid: false,
			reason: 'expired',
			login: 'sparky',
			tier: 1,
			expiresAt: expInDays(-1)
		});

		const result = (await load(loadEvent(platform))) as unknown as {
			supporterKey: { state: string; daysRemaining: number; expiringSoon: boolean } | null;
		};

		expect(result.supporterKey).toMatchObject({ state: 'expired', daysRemaining: 0, expiringSoon: false });
	});
});

describe('deleteAll — every content table in the backup is wiped', () => {
	// Full-schema in-memory DB with REAL foreign keys and one row in every table.
	function seededSite() {
	const sqlite = new Database(':memory:');
	sqlite.pragma('foreign_keys = ON');
	sqlite.exec(`
		CREATE TABLE site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE artists (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, created_at TEXT);
		CREATE TABLE characters (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, created_at TEXT);
		CREATE TABLE images (id INTEGER PRIMARY KEY AUTOINCREMENT, image_url TEXT NOT NULL);
		CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
		CREATE TABLE collections (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
		CREATE TABLE image_tags (image_id INTEGER NOT NULL, tag_id INTEGER NOT NULL);
		CREATE TABLE image_characters (image_id INTEGER NOT NULL, character_id INTEGER NOT NULL);
		CREATE TABLE vr_avatars (
			id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL, name TEXT NOT NULL,
			character_id INTEGER NOT NULL REFERENCES characters(id),
			model_url TEXT, downloadable INTEGER NOT NULL DEFAULT 0, nsfw INTEGER NOT NULL DEFAULT 0,
			published INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
		);
		CREATE TABLE avatar_credits (
			avatar_id INTEGER NOT NULL REFERENCES vr_avatars(id) ON DELETE CASCADE,
			artist_id INTEGER NOT NULL REFERENCES artists(id),
			role TEXT NOT NULL, role_label TEXT, position INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE avatar_media (
			avatar_id INTEGER NOT NULL REFERENCES vr_avatars(id) ON DELETE CASCADE,
			kind TEXT NOT NULL, url TEXT NOT NULL, width INTEGER, height INTEGER,
			position INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE avatar_platforms (
			avatar_id INTEGER NOT NULL REFERENCES vr_avatars(id) ON DELETE CASCADE,
			platform TEXT NOT NULL
		);
		CREATE TABLE sticker_packs (
			id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, slug TEXT NOT NULL,
			character_id INTEGER NOT NULL REFERENCES characters(id),
			manager_artist_id INTEGER REFERENCES artists(id),
			source TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 1, created_at TEXT
		);
		CREATE TABLE stickers (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			pack_id INTEGER NOT NULL REFERENCES sticker_packs(id) ON DELETE CASCADE,
			artist_id INTEGER REFERENCES artists(id),
			image_url TEXT NOT NULL
		);
		CREATE TABLE sticker_emojis (
			sticker_id INTEGER NOT NULL REFERENCES stickers(id) ON DELETE CASCADE,
			emoji TEXT NOT NULL
		);
		CREATE TABLE fursuit_photos (
			id INTEGER PRIMARY KEY AUTOINCREMENT, furtrack_post_id INTEGER NOT NULL,
			character TEXT NOT NULL, image_url TEXT NOT NULL, photographer TEXT NOT NULL,
			license TEXT NOT NULL, furtrack_url TEXT NOT NULL, created_at TEXT NOT NULL
		);
		CREATE TABLE conventions (
			id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
			start_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'confirmed', created_at TEXT NOT NULL
		);
		CREATE TABLE commissions (
			id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL REFERENCES artists(id),
			title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'applied', payment TEXT NOT NULL DEFAULT 'unpaid',
			image_id INTEGER REFERENCES images(id) ON DELETE SET NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL
		);
		CREATE TABLE commission_characters (
			commission_id INTEGER NOT NULL REFERENCES commissions(id) ON DELETE CASCADE,
			character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE
		);
	`);
	sqlite.prepare('INSERT INTO characters (id, name) VALUES (1, ?)').run('Taro');
	sqlite.prepare('INSERT INTO artists (id, name) VALUES (1, ?)').run('Alba');
	sqlite
		.prepare(
			"INSERT INTO vr_avatars (id, slug, name, character_id, model_url, created_at) VALUES (1, 'taro', 'Taro', 1, '/img/vr-models/taro.vrm', '2026-08-01')"
		)
		.run();
	sqlite.prepare("INSERT INTO avatar_credits (avatar_id, artist_id, role) VALUES (1, 1, 'modeler')").run();
	sqlite.prepare("INSERT INTO avatar_media (avatar_id, kind, url) VALUES (1, 'image', '/img/vr-media/a.png')").run();
	sqlite.prepare("INSERT INTO avatar_platforms (avatar_id, platform) VALUES (1, 'vrchat')").run();
	sqlite
		.prepare(
			"INSERT INTO sticker_packs (id, name, slug, character_id, manager_artist_id, source) VALUES (1, 'Taro Pack', 'taro-pack', 1, 1, 'self-hosted')"
		)
		.run();
	sqlite.prepare("INSERT INTO stickers (id, pack_id, artist_id, image_url) VALUES (1, 1, 1, '/img/stickers/a.webp')").run();
	sqlite.prepare("INSERT INTO sticker_emojis (sticker_id, emoji) VALUES (1, '🦊')").run();
	sqlite
		.prepare(
			"INSERT INTO fursuit_photos (furtrack_post_id, character, image_url, photographer, license, furtrack_url, created_at) VALUES (7, 'Taro', '/f.jpg', 'Cam', 'cc-by', 'https://furtrack.example/7', '2026-08-01')"
		)
		.run();
	sqlite.prepare("INSERT INTO conventions (name, start_date, created_at) VALUES ('FC', '2027-01-14', '2026-08-01')").run();
	sqlite.prepare("INSERT INTO images (id, image_url) VALUES (1, '/img/uploads/a.png')").run();
	sqlite.prepare("INSERT INTO tags (id, name) VALUES (1, 'fox')").run();
	sqlite.prepare("INSERT INTO collections (id, name) VALUES (1, 'Faves')").run();
	sqlite.prepare('INSERT INTO image_tags (image_id, tag_id) VALUES (1, 1)').run();
	sqlite.prepare('INSERT INTO image_characters (image_id, character_id) VALUES (1, 1)').run();
	// A ledger entry linked to the artist, the character, and the image: the
	// artist reference has no cascade, so the entries must go first.
	sqlite
		.prepare(
			"INSERT INTO commissions (id, artist_id, title, image_id, created_at, updated_at) VALUES (1, 1, 'Ref sheet', 1, '2026-10-01', '2026-10-01')"
		)
		.run();
	sqlite.prepare('INSERT INTO commission_characters (commission_id, character_id) VALUES (1, 1)').run();
		return sqlite;
	}

	it('removes VR avatars, sticker packs, fursuit photos and conventions (FK order + cascades)', async () => {
		// Full-schema in-memory DB with REAL foreign keys: vr_avatars.character_id,
		// sticker_packs.character_id and *.artist_id reference characters/artists
		// WITHOUT cascade, so if deleteAll ordered the characters/artists deletes
		// first, this test fails with a FOREIGN KEY constraint error — the
		// regression it exists to catch. The child tables prove the ON DELETE
		// cascades instead (credits/media/platforms; stickers → sticker_emojis).
		const sqlite = seededSite();

		const d1 = makeD1(sqlite);
		const platform = { env: { DB: d1 } } as unknown as App.Platform;
		// Prime a nav-probe cache with pre-wipe truth: a published pack exists.
		const probeDb = drizzle(d1, { schema });
		clearStickerTabCache();
		expect(await stickerTabEnabled(probeDb)).toBe(true);

		const result = (await actions.deleteAll({ platform } as never)) as { success?: boolean };
		expect(result).toMatchObject({ success: true });

		// deleteAll must clear the per-isolate probe caches — without it, this
		// still serves the primed `true` (a ghost Stickers pill) for up to the TTL.
		expect(await stickerTabEnabled(probeDb)).toBe(false);

		for (const table of [
			'vr_avatars',
			'avatar_credits',
			'avatar_media',
			'avatar_platforms',
			'sticker_packs',
			'stickers',
			'sticker_emojis',
			'fursuit_photos',
			'conventions',
			'images',
			'image_tags',
			'image_characters',
			'tags',
			'collections',
			'characters',
			'artists',
			'commissions',
			'commission_characters'
		]) {
			const row = sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
			expect(row.n, `${table} should be empty after deleteAll`).toBe(0);
		}
	});

	it('leaves every row in place when a delete fails part-way', async () => {
		const sqlite = seededSite();
		// The artists delete runs last; failing it must roll back the earlier ones.
		sqlite.exec("CREATE TRIGGER fail_artist_delete BEFORE DELETE ON artists BEGIN SELECT RAISE(ABORT, 'boom'); END;");
		const platform = { env: { DB: makeD1(sqlite) } } as unknown as App.Platform;

		await expect(actions.deleteAll({ platform } as never)).rejects.toThrow(/boom/);

		for (const table of ['commissions', 'commission_characters', 'vr_avatars', 'images', 'characters', 'artists']) {
			const row = sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
			expect(row.n, `${table} should be untouched`).toBe(1);
		}
	});
});

describe('settings load — storage breakdown (SONA-192)', () => {
	function stubBucket(pages: { key: string; size: number }[][]) {
		let calls = 0;
		return {
			list: vi.fn(async () => {
				const objects = pages[calls];
				calls += 1;
				return {
					objects,
					truncated: calls < pages.length,
					cursor: calls < pages.length ? String(calls) : undefined
				};
			})
		};
	}

	it('skips the bucket listing entirely on UploadThing (breakdown null, list never called)', async () => {
		const bucket = stubBucket([[]]);
		const { db, platform } = makeLoadDb({ IMAGES: bucket });
		await setRawSetting(db, 'storageProvider', 'uploadthing');

		const result = (await load(loadEvent(platform))) as unknown as { breakdown: unknown };

		expect(result.breakdown).toBeNull();
		expect(bucket.list).not.toHaveBeenCalled();
	});

	it('collects the paginated breakdown on R2 with matching totals', async () => {
		const bucket = stubBucket([
			[
				{ key: 'artwork/a.png', size: 100 },
				{ key: 'vr-media/clip.webm', size: 700 }
			],
			[{ key: 'stickers/p/s.webp', size: 10 }]
		]);
		const { db, platform } = makeLoadDb({ IMAGES: bucket });
		await setRawSetting(db, 'storageProvider', 'r2');

		const result = (await load(loadEvent(platform))) as unknown as {
			breakdown: {
				totalBytes: number;
				totalCount: number;
				kinds: Record<string, { bytes: number; count: number }>;
			} | null;
		};

		expect(bucket.list).toHaveBeenCalledTimes(2);
		expect(result.breakdown).toMatchObject({ totalBytes: 810, totalCount: 3 });
		expect(result.breakdown!.kinds.vrVideo).toEqual({ bytes: 700, count: 1 });
	});

	it('degrades to breakdown null (payload intact, no throw) when the R2 list rejects', async () => {
		const bucket = {
			list: vi.fn(async (): Promise<never> => {
				throw new Error('R2 down: artwork/some-object-key.png');
			})
		};
		const { db, platform } = makeLoadDb({ IMAGES: bucket });
		await setRawSetting(db, 'storageProvider', 'r2');
		// Seed the D1-backed fields the load resolves BEFORE the bucket listing:
		// the listing runs last (free-plan subrequest budget — see the loader
		// comment), so a listing failure must never cost these.
		await setRawSetting(db, 'adminEmail', 'recover@taro.surf');
		await setRawSetting(db, 'supporterKey', 'head.tail');
		vi.mocked(verifySupporterKey).mockResolvedValueOnce({
			valid: true,
			login: 'sparky',
			tier: 2,
			expiresAt: new Date('2026-09-01T00:00:00Z')
		});

		const result = (await load(loadEvent(platform))) as unknown as {
			breakdown: unknown;
			breakdownTooLarge: boolean;
			settings: Record<string, unknown>;
			imageCount: number;
			storageStatus: { r2: boolean };
			adminEmail: string;
			supporterKey: { state: string } | null;
			registryEnabled: boolean;
		};

		expect(result.breakdown).toBeNull();
		// A FAILED listing is not the too-large case — the page keys its two
		// R2 no-breakdown notes on this flag.
		expect(result.breakdownTooLarge).toBe(false);
		// The rest of the payload still rides — the tab keeps its aggregate bar,
		// and every D1-dependent field resolved before the listing failed.
		expect(result.settings.storageProvider).toBe('r2');
		expect(result.imageCount).toBe(0);
		expect(result.storageStatus.r2).toBe(true);
		expect(result.adminEmail).toBe('recover@taro.surf');
		expect(result.supporterKey).toMatchObject({ state: 'valid' });
		expect(result.registryEnabled).toBe(false);
		// Key-privacy invariant: an R2 error can echo an object key, and that
		// key must never ride anywhere in the page payload.
		expect(JSON.stringify(result)).not.toContain('some-object-key');
	});

	it('surfaces the too-large discriminant when the bucket outgrows the page cap', async () => {
		// Endlessly truncated: every page says there's more. The collector stops
		// at its cap and the loader maps that to breakdownTooLarge instead of a
		// breakdown (or a failure).
		let calls = 0;
		const bucket = {
			list: vi.fn(async () => {
				calls += 1;
				return {
					objects: [{ key: 'artwork/a.png', size: 1 }],
					truncated: true,
					cursor: String(calls)
				};
			})
		};
		const { db, platform } = makeLoadDb({ IMAGES: bucket });
		await setRawSetting(db, 'storageProvider', 'r2');

		const result = (await load(loadEvent(platform))) as unknown as {
			breakdown: unknown;
			breakdownTooLarge: boolean;
		};

		expect(result.breakdown).toBeNull();
		expect(result.breakdownTooLarge).toBe(true);
		// The cap still bounds the subrequests: exactly the default 20 pages.
		expect(bucket.list).toHaveBeenCalledTimes(20);
	});

	it('degrades to breakdown null when the listing never settles (5s deadline)', async () => {
		vi.useFakeTimers();
		try {
			// A bucket whose list() hangs forever — only the deadline can win.
			const bucket = { list: vi.fn(() => new Promise<never>(() => {})) };
			const { db, platform } = makeLoadDb({ IMAGES: bucket });
			await setRawSetting(db, 'storageProvider', 'r2');

			const pending = load(loadEvent(platform)) as Promise<{
				breakdown: unknown;
				settings: Record<string, unknown>;
				storageStatus: { r2: boolean };
			}>;
			await vi.advanceTimersByTimeAsync(5000);
			const result = await pending;

			expect(result.breakdown).toBeNull();
			expect(result.settings.storageProvider).toBe('r2');
			expect(result.storageStatus.r2).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});

// Artist lookup (SONA-156). The FuzzySearch key is a raw setting, so the load
// exposes a MASK and a presence flag, never the key — and the deploy secret,
// when set, sends nothing derived from itself at all.
describe('settings — FuzzySearch key', () => {
	function keyEvent(platform: App.Platform, fields: Record<string, string>) {
		const body = new FormData();
		for (const [k, v] of Object.entries(fields)) body.append(k, v);
		return {
			platform,
			url: LOAD_URL,
			request: new Request('https://taro.surf/admin/settings?/saveFuzzysearchKey', {
				method: 'POST',
				body
			})
		} as never;
	}

	it('saves a well-formed key and clears any standing refusal', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, FUZZYSEARCH_KEY_REFUSED_SETTING, '2026-09-01T00:00:00.000Z');

		const result = await actions.saveFuzzysearchKey(
			keyEvent(platform, { fuzzysearchApiKey: '  fs-live-abcdef3k9q  ' })
		);

		expect(result).toEqual({ fuzzysearchKeySaved: true });
		expect(await getRawSetting(db, FUZZYSEARCH_API_KEY_SETTING)).toBe('fs-live-abcdef3k9q');
		expect(await getRawSetting(db, FUZZYSEARCH_KEY_REFUSED_SETTING)).toBe('');
	});

	it('accepts the shortest and longest keys the shape check allows', async () => {
		const { db, platform } = makeLoadDb();
		for (const ok of ['12345678', 'x'.repeat(200)]) {
			expect(
				await actions.saveFuzzysearchKey(keyEvent(platform, { fuzzysearchApiKey: ok })),
				String(ok.length)
			).toEqual({ fuzzysearchKeySaved: true });
			expect(await getRawSetting(db, FUZZYSEARCH_API_KEY_SETTING)).toBe(ok);
		}
	});

	it('refuses a key that is too short, too long, or not printable ASCII', async () => {
		const { db, platform } = makeLoadDb();
		for (const bad of ['short12', 'x'.repeat(201), 'has space here', 'smart“quote”key']) {
			const result = (await actions.saveFuzzysearchKey(
				keyEvent(platform, { fuzzysearchApiKey: bad })
			)) as unknown as { status: number; data: { fuzzysearchKeyError: string } };
			expect(result.status, bad).toBe(400);
			expect(result.data.fuzzysearchKeyError).toBe('invalid');
		}
		expect(await getRawSetting(db, FUZZYSEARCH_API_KEY_SETTING)).toBeNull();
	});

	describe("the operator's other Bluesky accounts", () => {
		const add = (platform: App.Platform, value: string) =>
			actions.addBlueskyOtherAccount(keyEvent(platform, { account: value }));
		const remove = (platform: App.Platform, value: string) =>
			actions.removeBlueskyOtherAccount(keyEvent(platform, { account: value }));
		const refusal = (result: unknown) =>
			result as { status: number; data: { blueskyAccountError: string; blueskyAccountDraft: string } };

		it('stores a handle, an @handle, a profile link and a DID as the account each names', async () => {
			const { db, platform } = makeLoadDb();
			expect(await add(platform, ' @Second.Example ')).toEqual({
				blueskyAccountAdded: 'second.example',
				blueskyOtherAccounts: 'second.example'
			});
			expect(await add(platform, 'https://bsky.app/profile/third.example/')).toEqual({
				blueskyAccountAdded: 'third.example',
				blueskyOtherAccounts: 'second.example\nthird.example'
			});
			await add(platform, 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa');
			const stored = 'second.example\nthird.example\ndid:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
			expect(await getRawSetting(db, 'blueskyOtherAccounts')).toBe(stored);
			const data = (await load(loadEvent(platform))) as unknown as {
				blueskyOtherAccounts: string;
				settings: Record<string, unknown>;
			};
			expect(data.blueskyOtherAccounts).toBe(stored);
			// A raw setting: it is not one of the settings the public pages receive.
			expect(JSON.stringify(data.settings)).not.toContain('second.example');
		});

		it('refuses an account already on the list, however it is written', async () => {
			const { db, platform } = makeLoadDb();
			await setRawSetting(db, 'blueskyOtherAccounts', 'second.example');
			for (const again of ['second.example', '@SECOND.example', 'bsky.app/profile/second.example']) {
				const result = refusal(await add(platform, again));
				expect(result.status, again).toBe(400);
				expect(result.data.blueskyAccountError, again).toBe('duplicate');
			}
			expect(await getRawSetting(db, 'blueskyOtherAccounts')).toBe('second.example');
		});

		it('refuses what is not one account, says which way, and hands the typing back', async () => {
			const { db, platform } = makeLoadDb();
			await setRawSetting(db, 'blueskyOtherAccounts', 'second.example');
			const cases: [string, string][] = [
				['', 'empty'],
				['   ', 'empty'],
				['nodots', 'invalid'],
				['not a handle!', 'invalid'],
				['did:plc:short', 'invalid'],
				['https://example.com/profile/third.example', 'invalid'],
				['third.example fourth.example', 'invalid']
			];
			for (const [typed, reason] of cases) {
				const result = refusal(await add(platform, typed));
				expect(result.status, typed).toBe(400);
				expect(result.data.blueskyAccountError, typed).toBe(reason);
				expect(result.data.blueskyAccountDraft, typed).toBe(typed.trim());
			}
			expect(await getRawSetting(db, 'blueskyOtherAccounts')).toBe('second.example');
		});

		it('refuses an eleventh account and keeps the ten', async () => {
			const { db, platform } = makeLoadDb();
			const ten = Array.from({ length: 10 }, (_, i) => `account${i}.example`).join('\n');
			await setRawSetting(db, 'blueskyOtherAccounts', ten);
			const result = refusal(await add(platform, 'eleventh.example'));
			expect(result.status).toBe(400);
			expect(result.data.blueskyAccountError).toBe('full');
			expect(await getRawSetting(db, 'blueskyOtherAccounts')).toBe(ten);
		});

		it('keeps both changes when two overlap, with or without a saved list', async () => {
			const { db, platform } = makeLoadDb();
			// No row yet: both adds read an empty list before either writes.
			await Promise.all([add(platform, 'a.example'), add(platform, 'b.example')]);
			const afterAdds = ((await getRawSetting(db, 'blueskyOtherAccounts')) ?? '').split('\n');
			expect([...afterAdds].sort()).toEqual(['a.example', 'b.example']);
			// A removal and an add that read the same list.
			await Promise.all([remove(platform, 'a.example'), add(platform, 'c.example')]);
			const afterBoth = ((await getRawSetting(db, 'blueskyOtherAccounts')) ?? '').split('\n');
			expect([...afterBoth].sort()).toEqual(['b.example', 'c.example']);
		});

		it('removes one account and leaves the rest in order', async () => {
			const { db, platform } = makeLoadDb();
			await setRawSetting(db, 'blueskyOtherAccounts', 'a.example\nb.example\nc.example');
			expect(await remove(platform, 'b.example')).toEqual({
				blueskyAccountRemoved: 'b.example',
				blueskyOtherAccounts: 'a.example\nc.example'
			});
			expect(await getRawSetting(db, 'blueskyOtherAccounts')).toBe('a.example\nc.example');
			// Already gone (removed in another tab): the list comes back unchanged.
			expect(await remove(platform, 'b.example')).toEqual({
				blueskyAccountRemoved: 'b.example',
				blueskyOtherAccounts: 'a.example\nc.example'
			});
			await remove(platform, 'a.example');
			await remove(platform, 'c.example');
			expect(await getRawSetting(db, 'blueskyOtherAccounts')).toBe('');
		});
	});

	it('removes the key and the refusal marker together', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, FUZZYSEARCH_API_KEY_SETTING, 'fs-live-abcdef3k9q');
		await setRawSetting(db, FUZZYSEARCH_KEY_REFUSED_SETTING, '2026-09-01T00:00:00.000Z');

		expect(await actions.removeFuzzysearchKey({ platform } as never)).toEqual({
			fuzzysearchKeyRemoved: true
		});
		expect(await getRawSetting(db, FUZZYSEARCH_API_KEY_SETTING)).toBe('');
		expect(await getRawSetting(db, FUZZYSEARCH_KEY_REFUSED_SETTING)).toBe('');
	});

	it('keeps the old key and its refusal when saving the new one fails part way', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, FUZZYSEARCH_API_KEY_SETTING, 'fs-old-key-kept');
		await setRawSetting(db, FUZZYSEARCH_KEY_REFUSED_SETTING, '2026-09-01T00:00:00.000Z');
		failingWriteOf(platform, FUZZYSEARCH_KEY_REFUSED_SETTING);
		await expect(
			actions.saveFuzzysearchKey(keyEvent(platform, { fuzzysearchApiKey: 'fs-live-abcdef3k9q' }))
		).rejects.toThrow();
		expect(await getRawSetting(db, FUZZYSEARCH_API_KEY_SETTING)).toBe('fs-old-key-kept');
		expect(await getRawSetting(db, FUZZYSEARCH_KEY_REFUSED_SETTING)).toBe('2026-09-01T00:00:00.000Z');
	});

	it('keeps the key when removing it fails part way', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, FUZZYSEARCH_API_KEY_SETTING, 'fs-old-key-kept');
		failingWriteOf(platform, FUZZYSEARCH_KEY_REFUSED_SETTING);
		await expect(actions.removeFuzzysearchKey({ platform } as never)).rejects.toThrow();
		expect(await getRawSetting(db, FUZZYSEARCH_API_KEY_SETTING)).toBe('fs-old-key-kept');
	});

	it('exposes a mask and presence, never the key itself', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, FUZZYSEARCH_API_KEY_SETTING, 'fs-live-abcdef3k9q');

		const result = (await load(loadEvent(platform))) as unknown as Record<string, unknown>;

		expect(result.fuzzysearchKeySet).toBe(true);
		expect(result.fuzzysearchKeyFromEnv).toBe(false);
		expect(result.fuzzysearchKeyRecord).toBe('••••••••3k9q');
		expect(JSON.stringify(result)).not.toContain('fs-live-abcdef3k9q');
	});

	it('reports the deploy secret without deriving anything from it', async () => {
		const { platform } = makeLoadDb({ FUZZYSEARCH_API_KEY: 'fs-live-fromdeploy' });

		const result = (await load(loadEvent(platform))) as unknown as Record<string, unknown>;

		expect(result.fuzzysearchKeySet).toBe(true);
		expect(result.fuzzysearchKeyFromEnv).toBe(true);
		expect(result.fuzzysearchKeyRecord).toBeNull();
		expect(JSON.stringify(result)).not.toContain('fromdeploy');
	});

	it('keeps the stored key out of the payload while the deploy secret is in use', async () => {
		const { db, platform } = makeLoadDb({ FUZZYSEARCH_API_KEY: 'fs-live-fromdeploy' });
		await setRawSetting(db, FUZZYSEARCH_API_KEY_SETTING, 'fs-live-abcdef3k9q');

		const result = (await load(loadEvent(platform))) as unknown as Record<string, unknown>;

		expect(result.fuzzysearchKeyFromEnv).toBe(true);
		// Nothing derived from the dormant stored key travels — not the mask, not
		// its last four — but the page still knows a key exists here.
		expect(result.fuzzysearchKeyRecord).toBeNull();
		expect(result.fuzzysearchKeySet).toBe(true);
		const payload = JSON.stringify(result);
		expect(payload).not.toContain('3k9q');
		expect(payload).not.toContain('fromdeploy');
	});

	it('surfaces a formatted refusal date only while a key is saved', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(
			db,
			FUZZYSEARCH_KEY_REFUSED_SETTING,
			fuzzysearchRefusedMarker('stored', new Date('2026-09-01T10:20:30.000Z'))
		);

		const orphan = (await load(loadEvent(platform))) as unknown as Record<string, unknown>;
		expect(orphan.fuzzysearchKeyRefusedAt).toBeNull();

		await setRawSetting(db, FUZZYSEARCH_API_KEY_SETTING, 'fs-live-abcdef3k9q');
		const refused = (await load(loadEvent(platform))) as unknown as Record<string, unknown>;
		expect(refused.fuzzysearchKeyRefusedAt).toBe('2026.09.01');
	});

	// A refusal recorded against the DEPLOY SECRET has no remedy on this page:
	// there is no key here to remove or replace. Surfacing it would render a
	// "Key refused" state with nothing the operator could do about it.
	it('never reports a refusal for a key that came from the deploy secret', async () => {
		const { db, platform } = makeLoadDb({ FUZZYSEARCH_API_KEY: 'fs-live-fromdeploy' });
		await setRawSetting(db, FUZZYSEARCH_API_KEY_SETTING, 'fs-live-abcdef3k9q');
		await setRawSetting(db, FUZZYSEARCH_KEY_REFUSED_SETTING, '2026-09-01T10:20:30.000Z');

		const result = (await load(loadEvent(platform))) as unknown as Record<string, unknown>;

		expect(result.fuzzysearchKeyFromEnv).toBe(true);
		expect(result.fuzzysearchKeyRefusedAt).toBeNull();
	});

	// The marker is global, the card is not: a refusal recorded while the deploy
	// secret was in use must not be shown against a stored key once the secret
	// is dropped — that key was never turned away.
	it('never reports a refusal recorded against the secret once it is gone', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, FUZZYSEARCH_API_KEY_SETTING, 'fs-live-abcdef3k9q');
		await setRawSetting(
			db,
			FUZZYSEARCH_KEY_REFUSED_SETTING,
			fuzzysearchRefusedMarker('env', new Date('2026-09-01T10:20:30.000Z'))
		);

		const result = (await load(loadEvent(platform))) as unknown as Record<string, unknown>;

		expect(result.fuzzysearchKeyFromEnv).toBe(false);
		expect(result.fuzzysearchKeyRefusedAt).toBeNull();
	});
});

// Source pin: the key field must stay a password input, and the refused-key
// state must keep the key removable, say the key lapsed, and relabel the key
// field. Nothing renders Svelte under the pure-TS vitest setup, so grep the file.
describe('artist lookup section markup (SONA-156)', () => {
	const src = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');

	it('takes the key in a password field and never renders a stored key', () => {
		expect(src).toContain('name="fuzzysearchApiKey"');
		// The name alone would still pass if the field became a text input, which
		// puts the key on screen and into the browser's autofill store.
		const field = src.slice(
			src.lastIndexOf('<input', src.indexOf('name="fuzzysearchApiKey"')),
			src.indexOf('/>', src.indexOf('name="fuzzysearchApiKey"'))
		);
		expect(field).toContain('type="password"');
		expect(field).toContain('autocomplete="off"');
		expect(src).toContain('data.fuzzysearchKeyRecord');
		expect(src).not.toContain('data.fuzzysearchApiKey');
	});

	// The refused state is the one a broken key actually lands in, and e2e cannot
	// reach it: only a real 401 from FuzzySearch writes the marker.
	it('keeps Remove key reachable in the refused state', () => {
		// Guarded on the key being SET, never narrowed by the refusal — a refused
		// key the operator cannot remove would be a dead end.
		const guard = '{#if fuzzysearchKeyEditable && data.fuzzysearchKeySet}';
		expect(src).toContain(guard);
		const block = src.slice(src.indexOf(guard) + guard.length);
		const actions = block.slice(0, block.indexOf('</section>'));
		expect(actions).toContain('m.admin_settings_lookup_remove()');
		expect(actions).not.toContain('fuzzysearchKeyRefusedAt');
	});

	it('renders the refused eyebrow, the lapsed line, and a labelled record', () => {
		const refused = src.slice(src.indexOf('{#if fuzzysearchKeyRefusedAt}'));
		const branch = refused.slice(0, refused.indexOf('{:else if data.fuzzysearchKeySet}'));
		expect(branch).toContain('m.admin_settings_lookup_refused_eyebrow()');
		expect(branch).toContain('class="lapsed-line"');
		expect(branch).toContain('m.admin_settings_lookup_refused_line(');
		// The mask's <dt> is visible only here, where the record sits above a "New
		// FuzzySearch API key" field and would otherwise be an unlabelled pill.
		const dt = src.slice(src.indexOf('<dl class="key-dl">'));
		const dtBlock = dt.slice(0, dt.indexOf('</dt>'));
		expect(dtBlock).toContain('record-label');
		expect(dtBlock).toContain('sr-only');
		expect(dtBlock).toContain('m.admin_settings_lookup_refused_key_label()');
	});

	it('renames the key field and drops the self-serve hint when refused', () => {
		const label = src.slice(src.indexOf('m.admin_settings_lookup_new_key_label()'));
		expect(label.slice(0, 120)).toContain('m.admin_settings_lookup_key_label()');
		const hint = src.slice(0, src.indexOf('m.admin_settings_lookup_hint_pre()'));
		expect(hint.slice(-200)).toContain('{#if !fuzzysearchKeyRefusedAt}');
	});
});

// A key and its refusal marker are one change: when the marker write fails,
// the key write is undone with it. Fails every write of `setting`.
const failingWriteOf = (platform: App.Platform, setting: string) => {
	const d1 = platform.env!.DB;
	const realPrepare = d1.prepare.bind(d1);
	d1.prepare = ((query: string) => {
		const stmt = realPrepare(query);
		return {
			...stmt,
			bind: (...params: unknown[]) => {
				const bound = stmt.bind(...params) as unknown as Record<string, unknown>;
				if (params[0] !== setting) return bound;
				const fail = () => {
					throw new Error('D1_ERROR: write failed');
				};
				return { ...bound, run: fail, _run: fail };
			}
		};
	}) as typeof d1.prepare;
};


// The ReFurrer key (SONA-244): a raw setting too, with no deploy-secret form.
describe('settings — ReFurrer key', () => {
	const KEY = 'rfr_test0000invented7m2x';
	const save = (platform: App.Platform, key: string) => {
		const body = new FormData();
		body.append('refurrerApiKey', key);
		return actions.saveRefurrerKey({
			platform,
			url: LOAD_URL,
			request: new Request('https://taro.surf/admin/settings?/saveRefurrerKey', { method: 'POST', body })
		} as never);
	};
	const loaded = async (platform: App.Platform) =>
		(await load(loadEvent(platform))) as unknown as Record<string, unknown>;

	it('saves a key, trimmed, and clears the refusal of the last one', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, REFURRER_KEY_REFUSED_SETTING, '2026-12-01T00:00:00.000Z');
		const saved = await save(platform, `  ${KEY}\n`);
		expect(await getRawSetting(db, REFURRER_API_KEY_SETTING)).toBe(KEY);
		// The page shows the new key from this, without reloading the settings.
		expect(saved).toEqual({ refurrerKeySaved: true, refurrerKeyRecord: (await loaded(platform)).refurrerKeyRecord });
		expect(JSON.stringify(saved)).not.toContain('invented');
		expect((await loaded(platform)).refurrerKeyRefusedAt).toBeNull();
	});

	it('refuses a FuzzySearch key pasted here, and keeps the saved one', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, REFURRER_API_KEY_SETTING, KEY);
		expect(await save(platform, 'fs-live-abcdef3k9q')).toMatchObject({
			status: 400,
			data: { refurrerKeyError: 'invalid' }
		});
		expect(await getRawSetting(db, REFURRER_API_KEY_SETTING)).toBe(KEY);
	});

	it('shows a mask and the refusal date, never the key', async () => {
		const { db, platform } = makeLoadDb();
		expect(await loaded(platform)).toMatchObject({ refurrerKeyRecord: null, refurrerKeyRefusedAt: null });
		await setRawSetting(db, REFURRER_API_KEY_SETTING, KEY);
		await setRawSetting(db, REFURRER_KEY_REFUSED_SETTING, '2026-12-01T10:00:00.000Z');
		const data = await loaded(platform);
		expect(data).toMatchObject({ refurrerKeyRecord: 'rfr_••••••••7m2x', refurrerKeyRefusedAt: '2026.12.01' });
		expect(JSON.stringify(data)).not.toContain('invented');
	});

	it('keeps the old key and its refusal when saving the new one fails part way', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, REFURRER_API_KEY_SETTING, 'rf-old-key-kept');
		await setRawSetting(db, REFURRER_KEY_REFUSED_SETTING, '2026-12-01T00:00:00.000Z');
		failingWriteOf(platform, REFURRER_KEY_REFUSED_SETTING);
		await expect(save(platform, KEY)).rejects.toThrow();
		expect(await getRawSetting(db, REFURRER_API_KEY_SETTING)).toBe('rf-old-key-kept');
		expect(await getRawSetting(db, REFURRER_KEY_REFUSED_SETTING)).toBe('2026-12-01T00:00:00.000Z');
	});

	it('keeps the key when removing it fails part way', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, REFURRER_API_KEY_SETTING, 'rf-old-key-kept');
		failingWriteOf(platform, REFURRER_KEY_REFUSED_SETTING);
		await expect(actions.removeRefurrerKey({ platform } as never)).rejects.toThrow();
		expect(await getRawSetting(db, REFURRER_API_KEY_SETTING)).toBe('rf-old-key-kept');
	});

	it('removes the key and its refusal together', async () => {
		const { db, platform } = makeLoadDb();
		await setRawSetting(db, REFURRER_API_KEY_SETTING, KEY);
		await setRawSetting(db, REFURRER_KEY_REFUSED_SETTING, '2026-12-01T00:00:00.000Z');
		expect(await actions.removeRefurrerKey({ platform } as never)).toEqual({ refurrerKeyRemoved: true });
		expect(await getRawSetting(db, REFURRER_API_KEY_SETTING)).toBe('');
		expect(await getRawSetting(db, REFURRER_KEY_REFUSED_SETTING)).toBe('');
		expect(await loaded(platform)).toMatchObject({ refurrerKeyRecord: null, refurrerKeyRefusedAt: null });
	});
});
