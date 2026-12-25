import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// better-sqlite3 ships no bundled types and is a dev-only test dependency here.
// @ts-expect-error - no declaration file for 'better-sqlite3'
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from '$lib/server/db/schema';
import { artists } from '$lib/server/db/schema';
import { makeD1 } from '$lib/server/test/d1';
import { clearSettingsCache, getRawSetting, setRawSetting } from '$lib/server/settings';
import { REFURRER_API_KEY_SETTING, REFURRER_KEY_REFUSED_SETTING } from '$lib/server/refurrer';
import type { IdentityAnswer } from '$lib/artist-identity';
import { POST } from './+server';

const KEY = 'rfr_test0000invented7m2x';
const REGISTRY = 'https://registry.example';
const DID = 'did:plc:inkfox2222222222222222ab';
const OTHER_DID = 'did:plc:thistle222222222222222ab';

function makeDb() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`CREATE TABLE site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
	CREATE TABLE artists (
		id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, avatar_url TEXT,
		twitter_url TEXT, bluesky_url TEXT, telegram_url TEXT, furaffinity_url TEXT,
		deviantart_url TEXT, patreon_url TEXT, instagram_url TEXT,
		global_id TEXT UNIQUE, registry_version INTEGER, registry_synced_at TEXT,
		aliases TEXT, avatar_resolved_at TEXT, ledger_private INTEGER NOT NULL DEFAULT 0, refurrer_person_id TEXT, created_at TEXT NOT NULL
	);`);
	const d1 = makeD1(sqlite);
	return { db: drizzle(d1, { schema }), d1 };
}

let ctx: ReturnType<typeof makeDb>;
let calls: Array<{ url: URL; init: RequestInit }>;
let registry: (url: URL) => Response;
let refurrer: (url: URL) => Response;

const ok = (value: unknown) => new Response(JSON.stringify(value));
const regArtist = (globalId: string, displayName: string, socials: Record<string, string>, avatarUrl: string | null = null) => ({
	globalId,
	displayName,
	avatarUrl,
	bio: 'private note',
	socials,
	status: 'active',
	mergedInto: null,
	version: 2,
	updatedAt: '2026-12-01'
});
const inkfoxAccount = {
	site: 'furaffinity',
	handle: 'inkfox',
	stable_id: 'inkfox',
	relation: 'main',
	link: 'confirmed'
};
const answersInkfox = (url: URL) =>
	url.pathname === '/api/v1/posts'
		? ok({ posts: [{ account: inkfoxAccount, person: { public_id: 'p1' } }] })
		: ok({
				public_id: 'p1',
				name: 'Inkfox',
				accounts: [inkfoxAccount, { ...inkfoxAccount, handle: 'afterdark', stable_id: 'afterdark', relation: 'alt' }]
			});

beforeEach(() => {
	ctx = makeDb();
	clearSettingsCache();
	calls = [];
	registry = () => ok({ artists: [] });
	refurrer = answersInkfox;
	vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
		const url = new URL(String(input));
		calls.push({ url, init });
		if (url.origin === REGISTRY) return registry(url);
		if (url.origin === 'https://refurrer.com') return refurrer(url);
		throw new Error(`unexpected request to ${url.origin}`);
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const saveKey = () => setRawSetting(ctx.db, REFURRER_API_KEY_SETTING, KEY);
const withRegistry = { REGISTRY_URL: REGISTRY, REGISTRY_API_KEY: 'fork-key' };
const asked = (origin: string) => calls.filter((c) => c.url.origin === origin);

async function send(body: unknown, env: Record<string, string> = {}) {
	const res = await POST({
		platform: { env: { DB: ctx.d1, ...env } },
		request: new Request('https://taro.surf/api/admin/artist-identity', {
			method: 'POST',
			body: typeof body === 'string' ? body : JSON.stringify(body)
		})
	} as never);
	return { status: res.status, text: await res.text() };
}
async function answer(body: unknown, env?: Record<string, string>): Promise<IdentityAnswer> {
	const { status, text } = await send(body, env);
	expect(status).toBe(200);
	return JSON.parse(text);
}

const faPost = { site: 'FurAffinity', siteId: '1', handles: ['inkfox'] };
const bskyPost = { site: 'Bluesky', siteId: `${DID}/3k`, handles: ['inkfox.example'] };

describe('POST /api/admin/artist-identity', () => {
	it.each([
		['not JSON', '{'],
		['no body', null],
		['an unknown site', { ...faPost, site: 'Unknown' }],
		['an id of the wrong shape', { ...faPost, siteId: '1,fa:2' }],
		['a missing handle list', { site: 'FurAffinity', siteId: '1' }],
		['a handle that is not text', { ...faPost, handles: [1] }],
		['credits on another site', { ...faPost, creditedDids: [DID] }],
		['several credited accounts', { ...bskyPost, creditedDids: [DID, OTHER_DID] }],
		['a credited account that is no DID', { ...bskyPost, creditedDids: ['https://evil.example'] }]
	])('refuses %s without asking anybody', async (_, body) => {
		await saveKey();
		expect((await send(body, withRegistry)).status).toBe(400);
		expect(calls).toEqual([]);
	});

	it('asks nobody on a site with no registry and no key', async () => {
		expect(await answer(faPost)).toEqual({
			finding: { kind: 'none', similar: null },
			registry: 'off',
			refurrer: 'off',
			retryAfter: null,
			credits: false
		});
		expect(calls).toEqual([]);
	});

	it('stops at the registry when it has the account, and shapes the artist', async () => {
		await saveKey();
		registry = () =>
			ok({
				artists: [regArtist('g1', 'Inkfox', { furAffinityUrl: 'https://www.furaffinity.net/user/inkfox/' }, 'javascript:alert(1)')]
			});
		const result = await answer(faPost, withRegistry);
		expect(result).toMatchObject({
			finding: { kind: 'registry', via: 'post', artist: { globalId: 'g1', name: 'Inkfox', version: 2, avatarUrl: null } },
			registry: 'checked',
			refurrer: 'not_asked'
		});
		expect(JSON.stringify(result)).not.toContain('private note');
		expect(asked('https://refurrer.com')).toEqual([]);
	});

	it('asks ReFurrer when the registry has nobody, and shows no alt and no key', async () => {
		await saveKey();
		const { status, text } = await send(faPost, withRegistry);
		expect(status).toBe(200);
		expect(JSON.parse(text)).toMatchObject({
			finding: { kind: 'new', person: { id: 'p1', name: 'Inkfox' } },
			registry: 'checked',
			refurrer: 'answered',
			credits: false
		});
		expect(text).not.toContain('afterdark');
		expect(text).not.toContain(KEY);
		// The registry never gets the ReFurrer key, or ReFurrer the registry's.
		for (const { url, init } of calls) {
			const auth = new Headers(init.headers).get('authorization') ?? '';
			expect(auth.includes(KEY)).toBe(url.origin === 'https://refurrer.com');
		}
	});

	it('names an artist already in the list', async () => {
		await saveKey();
		await ctx.db.insert(artists).values({ name: 'Ink', refurrerPersonId: 'p1', createdAt: '2026-01-01' });
		expect((await answer(faPost)).finding).toMatchObject({
			kind: 'local',
			artist: { id: 1, name: 'Ink' }
		});
	});

	it('finds the registry artist by the profile link behind the post, whatever they are called', async () => {
		await saveKey();
		const foxOfInk = regArtist('g1', 'Fox of Ink', { furAffinityUrl: 'https://www.furaffinity.net/user/inkfox/' });
		registry = (url) =>
			ok({ artists: url.searchParams.get('handle')?.includes('furaffinity.net/user/inkfox') ? [foxOfInk] : [] });
		expect((await answer(faPost, withRegistry)).finding).toMatchObject({
			kind: 'registry',
			via: 'post',
			artist: { globalId: 'g1', name: 'Fox of Ink' }
		});
	});

	it.each([
		['by their ReFurrer ID', { refurrerPersonId: 'p1' }],
		['by that link', {}]
	])('never sends the registry the link of a Keep private artist saved %s', async (_, saved) => {
		await saveKey();
		const twitter = { ...inkfoxAccount, site: 'twitter', handle: 'inkfoxart', stable_id: '99' };
		refurrer = (url) =>
			url.pathname === '/api/v1/posts'
				? answersInkfox(url)
				: ok({ public_id: 'p1', name: 'Inkfox', accounts: [inkfoxAccount, twitter] });
		const twitterUrl = 'https://twitter.com/inkfoxart';
		await ctx.db.insert(artists).values({ name: 'Ink', twitterUrl, ledgerPrivate: true, createdAt: '2026-01-01', ...saved });
		expect(await answer(faPost, withRegistry)).toEqual({
			finding: { kind: 'local', artist: { id: 1, name: 'Ink' } },
			registry: 'checked',
			refurrer: 'answered',
			retryAfter: null,
			credits: false
		});
		// The post's own account and name were searched for, and nothing else.
		expect(asked(REGISTRY)).toHaveLength(2);
		expect(asked(REGISTRY).map((c) => c.url.href).join()).not.toContain('inkfoxart');
	});

	it('still asks ReFurrer when the registry is down, and says it was down', async () => {
		await saveKey();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		registry = () => new Response('down', { status: 503 });
		expect(await answer(faPost, withRegistry)).toMatchObject({
			finding: { kind: 'new' },
			registry: 'failed',
			refurrer: 'answered'
		});
	});

	it.each([
		['the link search fails', (url: URL) => url.searchParams.has('handle')],
		['the search for the person fails', (url: URL) => !!url.searchParams.get('handle')?.includes('inkfoxart')]
	])('does not say the registry has no match when %s', async (_, fails) => {
		await saveKey();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const twitter = { ...inkfoxAccount, site: 'twitter', handle: 'inkfoxart', stable_id: '99' };
		refurrer = (url) =>
			url.pathname === '/api/v1/posts'
				? answersInkfox(url)
				: ok({ public_id: 'p1', name: 'Inkfox', accounts: [inkfoxAccount, twitter] });
		registry = (url) =>
			fails(url)
				? new Response('down', { status: 503 })
				: ok({ artists: url.searchParams.has('q') ? [regArtist('g1', 'Inkfox', {})] : [] });
		expect((await answer(faPost, withRegistry)).registry).toBe('failed');
	});

	it('answers when the registry sends something else entirely', async () => {
		registry = () => ok({ artists: 'maintenance' });
		expect(await answer(faPost, withRegistry)).toMatchObject({ finding: { kind: 'none' }, registry: 'failed' });
	});

	it('stops waiting for a registry that stalls on the last search', async () => {
		await saveKey();
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const twitter = { ...inkfoxAccount, site: 'twitter', handle: 'inkfoxart', stable_id: '99' };
			refurrer = (url) =>
				url.pathname === '/api/v1/posts'
					? answersInkfox(url)
					: ok({ public_id: 'p1', name: 'Inkfox', accounts: [inkfoxAccount, twitter] });
			registry = (url) =>
				url.searchParams.get('handle')?.includes('inkfoxart')
					? (new Promise(() => {}) as unknown as Response)
					: ok({ artists: [] });
			const pending = answer(faPost, withRegistry);
			await vi.waitFor(() => expect(calls.at(-1)?.url.href).toContain('inkfoxart'));
			await vi.advanceTimersByTimeAsync(3000);
			expect(await pending).toMatchObject({ finding: { kind: 'new' }, registry: 'failed' });
		} finally {
			vi.useRealTimers();
		}
	});

	it('never sends the owner\'s own post to ReFurrer', async () => {
		await saveKey();
		const body = { ...bskyPost, handles: ['thistle.example'], creditedDids: [OTHER_DID] };
		expect(await answer(body, withRegistry)).toMatchObject({
			finding: { kind: 'none' },
			registry: 'checked',
			refurrer: 'not_asked'
		});
		expect(asked('https://refurrer.com')).toEqual([]);
		// Nor is the registry asked about the owner's account.
		expect(asked(REGISTRY).map((c) => c.url.href).join()).not.toContain('did');
	});

	it('says ReFurrer credits the artist only for e621', async () => {
		await saveKey();
		expect((await answer({ site: 'e621', siteId: '5', handles: ['inkfox'] })).credits).toBe(true);
	});

	// Bluesky answers handle.invalid for every account whose handle stopped resolving,
	// in any letter case, so a link to it could be anybody's.
	describe('a Bluesky account whose handle no longer resolves', () => {
		const placeholder = 'https://bsky.app/profile/handle.invalid';
		const broken = { ...inkfoxAccount, site: 'bluesky', handle: 'Handle.Invalid', stable_id: DID };
		const weasylPost = { site: 'Weasyl', siteId: '1', handles: ['inkfox'] };
		beforeEach(async () => {
			await saveKey();
			refurrer = (url) =>
				url.pathname === '/api/v1/posts'
					? answersInkfox(url)
					: ok({ public_id: 'p1', name: 'Inkfox', accounts: [broken, inkfoxAccount] });
		});

		it('is neither filled in nor shown', async () => {
			const { finding } = await answer(faPost);
			expect(finding.kind === 'new' && finding.person.prefill).toEqual({
				furaffinity: 'https://www.furaffinity.net/user/inkfox'
			});
			expect(finding.kind === 'new' && finding.person.account).toEqual({ site: 'FurAffinity', handle: 'inkfox' });
			const { text } = await send(weasylPost);
			expect(text).not.toMatch(/invalid|bluesky/i);
		});

		it('is nobody else with that link, saved or in the registry', async () => {
			await ctx.db.insert(artists).values({ name: 'Stranger', blueskyUrl: placeholder, createdAt: '2026-01-01' });
			registry = () => ok({ artists: [regArtist('g1', 'Inkfox', { blueskyUrl: placeholder })] });
			expect((await answer(weasylPost)).finding.kind).not.toBe('local');
			expect((await answer(weasylPost, withRegistry)).finding.kind).toBe('choose');
			expect(asked(REGISTRY).map((c) => c.url.href).join().toLowerCase()).not.toContain('handle.invalid');
		});

		it('is still found by its DID', async () => {
			const blueskyUrl = `https://bsky.app/profile/${DID}`;
			await ctx.db.insert(artists).values({ name: 'Ink', blueskyUrl, createdAt: '2026-01-01' });
			expect((await answer(faPost)).finding).toMatchObject({ kind: 'local', artist: { name: 'Ink' } });
		});
	});

	describe('when ReFurrer fails', () => {
		beforeEach(async () => {
			await saveKey();
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			registry = (url) =>
				ok({ artists: url.searchParams.has('q') ? [regArtist('g1', 'Inkfox', {})] : [] });
		});

		it.each([
			[401, {}, 'key_refused', null],
			[403, {}, 'no_permission', null],
			[429, { 'retry-after': '30' }, 'rate_limited', 30],
			[500, { 'retry-after': '30' }, 'unavailable', null]
		] as const)('answers a %i in the body and keeps the registry lead', async (code, headers, reason, retryAfter) => {
			refurrer = () => new Response('secret body', { status: code, headers });
			expect(await answer(faPost, withRegistry)).toEqual({
				finding: { kind: 'none', similar: 'Inkfox' },
				registry: 'checked',
				refurrer: reason,
				retryAfter,
				credits: false
			});
			expect(asked('https://refurrer.com')).toHaveLength(1);
			// Only a refused key marks the key, since no new key fixes the others.
			const marker = await getRawSetting(ctx.db, REFURRER_KEY_REFUSED_SETTING);
			expect(!!marker).toBe(code === 401);
			const logged = JSON.stringify(vi.mocked(console.warn).mock.calls);
			expect(logged).not.toContain('secret body');
			expect(logged).not.toContain(KEY);
		});
	});

	it('clears the refused marker once the key works', async () => {
		await saveKey();
		await setRawSetting(ctx.db, REFURRER_KEY_REFUSED_SETTING, '2026-12-01T00:00:00.000Z');
		await answer(faPost);
		expect(await getRawSetting(ctx.db, REFURRER_KEY_REFUSED_SETTING)).toBe('');
	});
});
