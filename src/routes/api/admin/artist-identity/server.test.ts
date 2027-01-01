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
import type { IdentityAnswer, IdentityRequest } from '$lib/artist-identity';
import { parseIdentity } from '$lib/artist-identity-client';
import { identityView } from '$lib/artist-identity-view';
import { normalizeHandle } from '$lib/handle-classify';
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
		['by that link', { twitterUrl: 'https://twitter.com/inkfoxart' }]
	])('never sends the registry the link of a Keep private artist saved %s', async (_, saved) => {
		await saveKey();
		const twitter = { ...inkfoxAccount, site: 'twitter', handle: 'inkfoxart', stable_id: '99' };
		refurrer = (url) =>
			url.pathname === '/api/v1/posts'
				? answersInkfox(url)
				: ok({ public_id: 'p1', name: 'Inkfox', accounts: [inkfoxAccount, twitter] });
		await ctx.db.insert(artists).values({ name: 'Ink', ledgerPrivate: true, createdAt: '2026-01-01', ...saved });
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

	it.each([
		['no name', { ...regArtist('g1', 'Inkfox', {}), displayName: null }],
		['socials that are not an object', { ...regArtist('g1', 'Inkfox', {}), socials: 'none' }],
		['no socials', { ...regArtist('g1', 'Inkfox', {}), socials: null }]
	])('still asks ReFurrer when the registry names an active artist with %s, and says it failed', async (_, bad) => {
		await saveKey();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		registry = (url) => ok({ artists: url.searchParams.has('q') ? [bad] : [] });
		const got = await answer({ site: 'e621', siteId: '5', handles: ['inkfox'] }, withRegistry);
		expect(got).toMatchObject({ registry: 'failed', refurrer: 'answered' });
		expect(asked('https://refurrer.com')).not.toEqual([]);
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

	it('asks ReFurrer when the first registry search stalls partway through its answer', async () => {
		await saveKey();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			// The headers arrive, and the body never ends.
			registry = (url) => (url.searchParams.has('handle') ? new Response(new ReadableStream()) : ok({ artists: [] }));
			const pending = answer(faPost, withRegistry);
			await vi.waitFor(() => expect(asked(REGISTRY).length).toBeGreaterThan(0));
			await vi.advanceTimersByTimeAsync(5000);
			await vi.waitFor(() => expect(asked('https://refurrer.com').length).toBeGreaterThan(0));
			await vi.advanceTimersByTimeAsync(3000);
			expect(await pending).toMatchObject({ finding: { kind: 'new' }, registry: 'failed', refurrer: 'answered' });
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

		// The registry stores and matches a Bluesky link written with the DID.
		it('is searched for in the registry by its DID', async () => {
			registry = () => ok({ artists: [] });
			await answer(weasylPost, withRegistry);
			const sent = asked(REGISTRY).flatMap((c) => c.url.searchParams.getAll('handle'));
			expect(sent).toContain(`https://bsky.app/profile/${DID}`);
		});

		it('is the registry artist saved under that DID, not somebody new', async () => {
			const blueskyUrl = `https://bsky.app/profile/${DID}`;
			registry = (url) =>
				ok({ artists: url.searchParams.getAll('handle').includes(blueskyUrl) ? [regArtist('g1', 'Inkfox', { blueskyUrl })] : [] });
			const { finding } = await answer(weasylPost, withRegistry);
			expect(finding).toMatchObject({ kind: 'registry', artist: { globalId: 'g1' } });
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

	// What the owner sees for an answer, read the way the page reads it.
	async function shown(post: IdentityRequest) {
		const result = await answer(post, withRegistry);
		const view = identityView({
			enabled: true,
			matches: [{ ...post, distance: 0, band: 'exact', postedAt: null, rating: null, postUrl: 'https://example.com/1' }],
			localArtists: [],
			nameMatches: [],
			sourceClash: null,
			identity: parseIdentity(result) ?? undefined
		});
		return { result, view, text: view?.text };
	}
	type Account = typeof inkfoxAccount;
	type Person = { id: string; name: string; accounts: Account[] };
	const acct = (site: string, handle: string, over: Partial<Account> = {}): Account => ({
		...inkfoxAccount,
		site,
		handle,
		stable_id: handle,
		...over
	});
	/** ReFurrer ties these people to the post, by the account that posted it. */
	const ties = (people: Person[], poster: Account | null) => (url: URL) => {
		if (url.pathname === '/api/v1/posts') {
			return ok({ posts: people.map(({ id }) => ({ account: poster, person: { public_id: id } })) });
		}
		const person = people.find(({ id }) => url.pathname.endsWith(`/${id}`))!;
		return ok({ public_id: person.id, name: person.name, accounts: person.accounts });
	};
	const link = {
		furaffinity: (user: string) => ({ furAffinityUrl: `https://www.furaffinity.net/user/${user}/` }),
		bluesky: (handle: string) => ({ blueskyUrl: `https://bsky.app/profile/${handle}` }),
		instagram: (user: string) => ({ instagramUrl: `https://www.instagram.com/${user}` })
	};
	/** Searches a link by exactly the spelling the registry stored, and a name by part of it. */
	const holds = (...entries: ReturnType<typeof regArtist>[]) => (url: URL) => {
		const wanted = url.searchParams.get('handle');
		const q = url.searchParams.get('q')?.toLowerCase();
		const platforms = { furAffinityUrl: 'furaffinity', blueskyUrl: 'bluesky' } as const;
		const has = ({ displayName, socials }: (typeof entries)[number]) =>
			wanted
				? Object.entries(platforms).some(
						([key, p]) => socials[key] && normalizeHandle(p, socials[key]) === normalizeHandle(p, wanted)
					)
				: !!q && displayName.toLowerCase().includes(q);
		return ok({ artists: entries.filter(has) });
	};

	/** The registry, except that it's down for links with `user` in them, or never answers. */
	const without = (user: string, how: string, rest: (url: URL) => Response) => (url: URL) => {
		if (!url.searchParams.get('handle')?.includes(user)) return rest(url);
		return how === 'fails' ? new Response('down', { status: 503 }) : (new Promise(() => {}) as unknown as Response);
	};
	/** `shown`, past the time the last search gets. */
	async function shownLate(post: IdentityRequest, user: string) {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const before = calls.length;
			const pending = shown(post);
			await vi.waitFor(() => expect(calls.slice(before).map((c) => c.url.href).join()).toContain(user));
			await vi.advanceTimersByTimeAsync(3000);
			return await pending;
		} finally {
			vi.useRealTimers();
		}
	}

	// The owner mustn't be able to tell an alt from an account ReFurrer doesn't list.
	describe('a poster ReFurrer knows and Sona cannot offer', () => {
		beforeEach(saveKey);
		const kinds = {
			shared: { relation: 'shared' },
			guessed: { link: 'matched' },
			alt: { relation: 'alt', link: 'declared' },
			// The poster of a Bluesky post may be the commissioner.
			main: {}
		};
		const posts = [
			['Twitter', { site: 'Twitter', siteId: '5', handles: ['nightowl'] }, acct('twitter', 'nightowl', { stable_id: '77' })],
			['FurAffinity', { site: 'FurAffinity', siteId: '5', handles: ['nightowl'] }, acct('furaffinity', 'nightowl')],
			[
				'Bluesky',
				{ site: 'Bluesky', siteId: `${DID}/3k`, handles: ['nightowl.example'] },
				acct('bluesky', 'nightowl.example', { stable_id: DID })
			]
		] as const;
		const entries = [
			['no link to compare', link.instagram('nightowl')],
			['a link that differs', link.furaffinity('someoneelse')],
			['links that differ on both sites', { ...link.furaffinity('someoneelse'), ...link.bluesky('someoneelse.example') }]
		] as const;

		it.each(
			posts.flatMap(([site, post, poster]) =>
				entries.flatMap(([links, socials]) =>
					(['shared', 'guessed', 'alt', ...(site === 'Bluesky' ? (['main'] as const) : [])] as const).map(
						(kind) => [site, kind, links, post, poster, socials] as const
					)
				)
			)
		)('on %s, account: %s, beside a registry artist with %s', async (_site, kind, _links, post, poster, socials) => {
			registry = holds(regArtist('g9', 'NightOwl', socials));
			refurrer = ties([], poster);
			const request = { ...post, handles: [...post.handles] };
			const unlisted = await shown(request);
			expect(unlisted.result).toMatchObject({
				finding: { kind: 'none', similar: 'NightOwl' },
				registry: 'checked',
				refurrer: 'answered'
			});
			expect(unlisted.text).toBe("NightOwl in the shared registry could match this post, but Sona couldn't confirm it.");

			const posted = { ...poster, ...kinds[kind] };
			const accounts = [acct('furaffinity', 'maincat'), acct('bluesky', 'maincat.example', { stable_id: OTHER_DID }), posted];
			refurrer = ties([{ id: 'p1', name: 'Maincat', accounts }], posted);
			expect(await shown(request)).toEqual(unlisted);
			// Nor when the search for their own accounts, which nobody unlisted gets, doesn't end well.
			if (kind !== 'alt' && kind !== 'main') return;
			for (const how of ['fails', 'stalls']) {
				registry = without('maincat', how, holds(regArtist('g9', 'NightOwl', socials)));
				expect(await shownLate(request, 'maincat')).toEqual(unlisted);
			}
		});
	});

	describe('an e621 post that credits two people, one of whom Sona cannot offer', () => {
		beforeEach(saveKey);
		const post: IdentityRequest = { site: 'e621', siteId: '5', handles: ['nightowl', 'thistle'] };
		const thistle = { id: 'p2', name: 'Thistle', accounts: [acct('furaffinity', 'thistle')] };
		const maincat = {
			id: 'p1',
			name: 'Maincat',
			accounts: [acct('furaffinity', 'maincat'), acct('furaffinity', 'nightowl', { relation: 'alt', link: 'declared' })]
		};
		const byName = regArtist('g9', 'NightOwl', link.instagram('nightowl'));

		it.each([
			['saved', 'local', [], { name: 'Moss', ...link.furaffinity('thistle') }],
			['saved, beside a registry artist found by name', 'local', [byName], { name: 'Moss', ...link.furaffinity('thistle') }],
			['in the registry', 'registry', [regArtist('g1', 'Wren', link.furaffinity('thistle'))], null],
			['new', 'new', [], null],
			['new, beside a registry artist found by name', 'choose', [byName], null],
			// The tag is on the post, whoever ReFurrer ties to it.
			["new, beside an artist saved under the first one's tag", 'choose', [], { name: 'nightowl' }]
		])('answers as if it credited the other alone, who is %s', async (_, kind, entries, saved) => {
			if (saved) await ctx.db.insert(artists).values({ ...saved, createdAt: '2026-01-01' });
			registry = holds(...entries);
			refurrer = ties([thistle], null);
			const alone = await shown(post);
			expect(alone.result.finding.kind).toBe(kind);
			for (const people of [
				[maincat, thistle],
				[thistle, maincat]
			]) {
				refurrer = ties(people, null);
				registry = holds(...entries);
				expect(await shown(post)).toEqual(alone);
				for (const how of ['fails', 'stalls']) {
					registry = without('maincat', how, holds(...entries));
					expect(await shownLate(post, 'maincat')).toEqual(alone);
				}
			}
		});

		describe('and has only a Twitter account of their own, which nothing can be compared with', () => {
			const onTwitter = { ...maincat, accounts: [acct('twitter', 'maincat', { stable_id: '9' }), maincat.accounts[1]] };
			const sameAsAlone = async (other: Person, why: string) => {
				refurrer = ties([other], null);
				const alone = await shown(post);
				expect(alone.result.finding).toMatchObject({ kind: 'choose', why });
				for (const people of [
					[onTwitter, other],
					[other, onTwitter]
				]) {
					refurrer = ties(people, null);
					expect(await shown(post)).toEqual(alone);
				}
			};

			it('gives the reason that holds for the other one, whose name a saved artist has', async () => {
				// A name no tag has, or the post would tie the saved artist to either of them.
				await ctx.db.insert(artists).values({ name: 'Wren Arts', createdAt: '2026-01-01' });
				registry = holds();
				await sameAsAlone({ ...thistle, name: 'Wren Arts' }, 'same_name');
			});

			it('compares a registry artist found by name with the other one alone', async () => {
				registry = holds(regArtist('g9', 'NightOwl', link.furaffinity('someoneelse')));
				await sameAsAlone(thistle, 'mismatch');
			});
		});

		it('answers as if it credited nobody when neither can be offered', async () => {
			registry = holds(byName);
			refurrer = ties([], null);
			const nobody = await shown(post);
			expect(nobody.result.finding).toEqual({ kind: 'none', similar: 'NightOwl' });
			const other = { ...maincat, id: 'p3', name: 'Inkfox' };
			refurrer = ties([maincat, other], null);
			expect(await shown(post)).toEqual(nobody);
		});
	});

	// The owner can have saved the artist under the handle, with no link, while ReFurrer
	// knows them by another name.
	describe('an artist saved under the name of the account behind the post', () => {
		beforeEach(async () => {
			await saveKey();
			registry = holds();
			await ctx.db.insert(artists).values({ name: 'Ink Fox', createdAt: '2026-01-01' });
		});
		const saved = { kind: 'local', artist: { id: 1, name: 'Ink Fox' } };
		const maincat = acct('bluesky', 'maincat.example', { stable_id: OTHER_DID });

		it.each<[string, IdentityRequest, Account]>([
			['FurAffinity', { site: 'FurAffinity', siteId: '5', handles: ['ink_fox'] }, acct('furaffinity', 'ink_fox', { stable_id: 'inkfox' })],
			['Twitter', { site: 'Twitter', siteId: '5', handles: ['inkfox'] }, acct('twitter', 'inkfox', { stable_id: '77' })],
			['e621', { site: 'e621', siteId: '5', handles: ['ink_fox_(artist)'] }, acct('furaffinity', 'inkfox')]
		])('is listed beside the person ReFurrer names, on %s', async (_, post, poster) => {
			refurrer = ties([{ id: 'p1', name: 'Rowan', accounts: [maincat, poster] }], poster);
			const { result, text } = await shown(post);
			expect(result.finding).toMatchObject({ kind: 'choose', why: 'same_name', choices: [saved, { kind: 'person', person: { name: 'Rowan' } }] });
			expect(text).toBe('You already have an artist named Ink Fox. Check the post before you pick one.');

			// An alt of theirs still answers as if ReFurrer named nobody.
			const alt = { ...poster, relation: 'alt', link: 'declared' };
			refurrer = ties([{ id: 'p1', name: 'Rowan', accounts: [maincat, alt] }], alt);
			const withheld = await shown(post);
			expect(withheld.result.finding).toEqual({ kind: 'none', similar: null });
			refurrer = ties([], poster);
			expect(withheld).toEqual(await shown(post));
		});

		it('is listed once when a post credits several new people', async () => {
			const rowan = { id: 'p1', name: 'Rowan', accounts: [acct('furaffinity', 'inkfox')] };
			const thistle = { id: 'p2', name: 'Thistle', accounts: [acct('furaffinity', 'thistle')] };
			refurrer = ties([rowan, thistle], null);
			const { finding } = (await shown({ site: 'e621', siteId: '5', handles: ['inkfox', 'thistle'] })).result;
			expect(finding).toMatchObject({ kind: 'choose', why: 'several', choices: [saved, { kind: 'person' }, { kind: 'person' }] });
			expect(finding.kind === 'choose' && finding.choices).toHaveLength(3);
		});
	});

	// A main account saved here ends the search, and an alt doesn't, so only the alt's
	// answer could carry a failure.
	it('says the registry was checked for an artist who is known, though the last search failed', async () => {
		await saveKey();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const moss = { name: 'Moss', ...link.bluesky('nightowl.example'), createdAt: '2026-01-01' };
		await ctx.db.insert(artists).values(moss);
		registry = (url) =>
			url.searchParams.get('handle')?.includes('inkfoxart') ? new Response('down', { status: 503 }) : ok({ artists: [] });
		const run = (relation: string) => {
			const nightowl = acct('bluesky', 'nightowl.example', { stable_id: DID, relation });
			const accounts = [inkfoxAccount, acct('twitter', 'inkfoxart', { stable_id: '99' }), nightowl];
			refurrer = ties([{ id: 'p1', name: 'Inkfox', accounts }], inkfoxAccount);
			return shown(faPost as IdentityRequest);
		};
		const main = await run('main');
		expect(main.result).toMatchObject({ finding: { kind: 'local', artist: { name: 'Moss' } }, registry: 'checked' });
		expect(await run('alt')).toEqual(main);

		// The same for one only the registry has.
		await ctx.db.delete(artists);
		const down = registry;
		registry = (url) =>
			url.searchParams.has('q') ? ok({ artists: [regArtist('g1', 'Inkfox', link.bluesky('nightowl.example'))] }) : down(url);
		const found = await run('alt');
		expect(found.result).toMatchObject({ finding: { kind: 'registry', via: 'refurrer' }, registry: 'checked' });
		expect(await run('main')).toEqual(found);
	});

	it('compares registry artists found by name with the new person alone, whichever account tied the known one', async () => {
		await saveKey();
		await ctx.db.insert(artists).values({ name: 'Moss', ...link.bluesky('nightowl.example'), createdAt: '2026-01-01' });
		const byName = [regArtist('g8', 'NightOwl', link.instagram('x')), regArtist('g9', 'Night Owl', link.bluesky('other.example'))];
		registry = (url) => ok({ artists: url.searchParams.has('q') ? byName : [] });
		const thistle = { id: 'p2', name: 'Thistle', accounts: [acct('bluesky', 'thistle.example', { stable_id: OTHER_DID })] };
		const run = (relation: string) => {
			const accounts = [acct('twitter', 'maincat', { stable_id: '9' }), acct('bluesky', 'nightowl.example', { stable_id: DID, relation })];
			refurrer = ties([{ id: 'p1', name: 'Maincat', accounts }, thistle], null);
			return shown({ site: 'e621', siteId: '5', handles: ['nightowl', 'thistle'] });
		};
		const main = await run('main');
		expect(main.result.finding).toMatchObject({ kind: 'choose', why: 'several' });
		expect(await run('alt')).toEqual(main);
	});

	it('names an artist saved with their ReFurrer ID, whichever of their accounts posted', async () => {
		await saveKey();
		await ctx.db.insert(artists).values({ name: 'Ink', refurrerPersonId: 'p1', createdAt: '2026-01-01' });
		const run = (relation: string) => {
			const posted = acct('furaffinity', 'nightowl', { relation });
			refurrer = ties([{ id: 'p1', name: 'Maincat', accounts: [acct('twitter', 'maincat', { stable_id: '9' }), posted] }], posted);
			return shown({ site: 'FurAffinity', siteId: '5', handles: ['nightowl'] });
		};
		const main = await run('main');
		expect(main.result.finding).toEqual({ kind: 'local', artist: { id: 1, name: 'Ink' } });
		expect(await run('alt')).toEqual(main);
	});

	it.each([
		['link', 'handle'],
		['name', 'q']
	])('says the registry failed when only the search by %s did', async (_, param) => {
		await saveKey();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		registry = (url) => (url.searchParams.has(param) ? new Response('down', { status: 503 }) : ok({ artists: [] }));
		refurrer = ties([], inkfoxAccount);
		expect((await answer(faPost, withRegistry)).registry).toBe('failed');
	});

	it('says no more of a failed search for one who is known among several people', async () => {
		await saveKey();
		await ctx.db.insert(artists).values({ name: 'Moss', ...link.bluesky('nightowl.example'), createdAt: '2026-01-01' });
		const thistle = { id: 'p2', name: 'Thistle', accounts: [acct('furaffinity', 'thistle')] };
		const run = (relation: string, down: string) => {
			registry = without(down, 'fails', holds());
			const accounts = [acct('furaffinity', 'maincat'), acct('bluesky', 'nightowl.example', { stable_id: DID, relation })];
			refurrer = ties([{ id: 'p1', name: 'Maincat', accounts }, thistle], null);
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			return shown({ site: 'e621', siteId: '5', handles: ['maincat', 'thistle'] });
		};
		const main = await run('main', 'user/maincat');
		expect(main.result).toMatchObject({ finding: { kind: 'choose', why: 'several' }, registry: 'checked' });
		expect(await run('alt', 'user/maincat')).toEqual(main);
		// Thistle would be new, and the registry may have them.
		const unsure = await run('main', 'user/thistle');
		expect(unsure.result.registry).toBe('failed');
		expect(await run('alt', 'user/thistle')).toEqual(unsure);
	});

	// FurAffinity leaves the underscore out of the profile link, and an artist can have
	// been shared under either spelling.
	describe('a FurAffinity account shown as Thistle_Wren, whose link says thistlewren', () => {
		beforeEach(async () => {
			await saveKey();
			const wren = acct('furaffinity', 'Thistle_Wren', { stable_id: 'thistlewren' });
			refurrer = ties([{ id: 'p1', name: 'Thistle', accounts: [wren] }], wren);
		});
		const e621Post = { site: 'e621', siteId: '5', handles: ['thistle_wren'] };
		const wrenPost = { site: 'FurAffinity', siteId: '5', handles: ['Thistle_Wren'] };

		it.each([
			['an e621 post, stored as the link', e621Post, 'thistlewren'],
			['a FurAffinity post, stored as the link', wrenPost, 'thistlewren'],
			['an e621 post, stored as the name', e621Post, 'Thistle_Wren'],
			['a FurAffinity post, stored as the name', wrenPost, 'Thistle_Wren']
		])('finds the registry artist from %s', async (_, post, stored) => {
			registry = holds(regArtist('g1', 'Wren Arts', link.furaffinity(stored)));
			expect((await answer(post, withRegistry)).finding).toMatchObject({ kind: 'registry', artist: { globalId: 'g1' } });
		});

		it('finds them for a person with an account on every site Sona fills in', async () => {
			const wren = acct('furaffinity', 'Thistle_Wren', { stable_id: 'thistlewren' });
			const accounts = [wren, acct('bluesky', 'wren.example', { stable_id: DID }), acct('twitter', 'wrenarts', { stable_id: '99' })];
			refurrer = ties([{ id: 'p1', name: 'Thistle', accounts }], null);
			registry = holds(regArtist('g1', 'Wren Arts', link.furaffinity('Thistle_Wren')));
			expect((await answer(e621Post, withRegistry)).finding).toMatchObject({ kind: 'registry', artist: { globalId: 'g1' } });
			// Each link was asked for once.
			const links = asked(REGISTRY).flatMap((c) => c.url.searchParams.get('handle')?.toLowerCase() ?? []);
			expect(links).toHaveLength(4);
			expect(new Set(links).size).toBe(4);
		});

		// An import would save them a second time: POST /api/artists compares the links as written.
		it('names the artist saved as the link, not the registry entry stored as the name', async () => {
			await ctx.db.insert(artists).values({ name: 'Wren', ...link.furaffinity('thistlewren'), createdAt: '2026-01-01' });
			registry = holds(regArtist('g1', 'Thistle Wren', link.furaffinity('Thistle_Wren')));
			expect((await answer(e621Post, withRegistry)).finding).toEqual({ kind: 'local', artist: { id: 1, name: 'Wren' } });
		});

		it('fills in the link and shows the name', async () => {
			for (const post of [e621Post, wrenPost]) {
				expect((await answer(post, withRegistry)).finding).toMatchObject({
					kind: 'new',
					person: {
						account: { site: 'FurAffinity', handle: 'Thistle_Wren' },
						prefill: { furaffinity: 'https://www.furaffinity.net/user/thistlewren' }
					}
				});
			}
		});
	});

	// The first search knows only the post, so what it finds can't depend on what ReFurrer
	// calls the account.
	it('finds the registry artist at /user/afterdark for a post by After_Dark, whoever posted it', async () => {
		registry = holds(regArtist('g1', 'Night', link.furaffinity('afterdark')));
		const post: IdentityRequest = { site: 'FurAffinity', siteId: '5', handles: ['After_Dark'] };
		const poster = acct('furaffinity', 'After_Dark', { stable_id: 'afterdark' });
		refurrer = ties([], poster);
		const keyless = await shown(post);
		expect(keyless.result).toMatchObject({ finding: { kind: 'registry', via: 'post', artist: { globalId: 'g1' } }, refurrer: 'off' });

		await saveKey();
		const unlisted = await shown(post);
		expect(unlisted.result.refurrer).toBe('not_asked');
		expect(unlisted.result.finding).toEqual(keyless.result.finding);
		expect(unlisted.text).toBe(keyless.text);
		for (const kind of [{}, { relation: 'alt', link: 'declared' }, { relation: 'shared' }, { link: 'matched' }]) {
			const posted = { ...poster, ...kind };
			refurrer = ties([{ id: 'p1', name: 'Maincat', accounts: [acct('twitter', 'maincat', { stable_id: '9' }), posted] }], posted);
			expect(await shown(post)).toEqual(unlisted);
		}
		expect(asked('https://refurrer.com')).toEqual([]);
	});

	// POST /api/artists tells the two spellings apart, so importing the registry's entry
	// would save the artist a second time.
	describe('an artist saved as /user/thistlewren whom the registry has at /user/Thistle_Wren', () => {
		const onTwitter = { twitterUrl: 'https://twitter.com/wrenarts' };
		const twitter = acct('twitter', 'wrenarts', { stable_id: '99' });
		const local = { kind: 'local', artist: { id: 1, name: 'Wren' } };
		const save = (over: Partial<typeof artists.$inferInsert> = {}) =>
			ctx.db.insert(artists).values({ name: 'Wren', ...link.furaffinity('thistlewren'), createdAt: '2026-01-01', ...over });
		const twitterPost: IdentityRequest = { site: 'Twitter', siteId: '5', handles: ['wrenarts'] };
		const e621Post: IdentityRequest = { site: 'e621', siteId: '5', handles: ['wrenarts'] };
		/** The registry's one artist, found by their Twitter link or by name. */
		const has = (socials: Record<string, string>, name = 'Thistle Wren') => (url: URL) => {
			const byTwitter = socials.twitterUrl && url.searchParams.get('handle') === socials.twitterUrl;
			return byTwitter ? ok({ artists: [regArtist('g1', name, socials)] }) : holds(regArtist('g1', name, socials))(url);
		};
		beforeEach(async () => {
			await saveKey();
			registry = has({ ...link.furaffinity('Thistle_Wren'), ...onTwitter });
			refurrer = ties([{ id: 'p1', name: 'Rowan', accounts: [twitter] }], twitter);
		});

		it.each<[string, IdentityRequest]>([
			['a Twitter post by their Twitter account', twitterPost],
			['an e621 post, when ReFurrer lists only their Twitter account', e621Post],
			['a FurAffinity post by Thistle_Wren', { site: 'FurAffinity', siteId: '5', handles: ['Thistle_Wren'] }]
		])('is the answer to %s', async (_, post) => {
			await save();
			expect((await answer(post, withRegistry)).finding).toEqual(local);
		});

		it('is listed in place of a registry entry found by name only', async () => {
			await save();
			registry = has({ ...link.furaffinity('Thistle_Wren'), ...link.instagram('wren') }, 'wrenarts');
			const { finding } = (await shown(e621Post)).result;
			expect(finding).toMatchObject({ kind: 'choose', choices: [local, { kind: 'person', person: { id: 'p1' } }] });
			expect(finding.kind === 'choose' && finding.choices).toHaveLength(2);
		});

		it('is somebody else when linked to another registry artist', async () => {
			await save({ globalId: 'g7' });
			expect((await answer(twitterPost, withRegistry)).finding).toMatchObject({ kind: 'registry', artist: { globalId: 'g1' } });
		});

		it('comes after an artist who shares a link as it is written', async () => {
			await save();
			await save({ name: 'Rowan', furAffinityUrl: null, ...onTwitter });
			expect((await answer(twitterPost, withRegistry)).finding).toEqual({ kind: 'local', artist: { id: 2, name: 'Rowan' } });
		});

		it('is not looked for by a Twitter name, where an underscore makes it somebody else', async () => {
			await save({ furAffinityUrl: null, twitterUrl: 'https://twitter.com/wren_arts' });
			expect((await answer(twitterPost, withRegistry)).finding).toMatchObject({ kind: 'registry', artist: { globalId: 'g1' } });
		});
	});

	// ReFurrer would name the operator. Only the ReFurrer call is held back: the
	// registry answering about the operator's account tells nobody anything.
	describe("a post by one of the operator's own accounts in the settings", () => {
		const tweet = (handles: string[]) => ({ site: 'Twitter', siteId: '7', handles });
		const saveOwn = (key: string, value: string) => setRawSetting(ctx.db, key, value);
		const sent = async (body: unknown) => {
			calls = [];
			const result = await answer(body, withRegistry);
			return { refurrer: result.refurrer, asked: asked('https://refurrer.com').length > 0 };
		};

		it.each([
			['as it is saved', 'https://twitter.com/Maincat', ['Maincat']],
			['in another letter case', 'https://twitter.com/Maincat', ['MAINCAT']],
			['with an at sign', 'https://twitter.com/Maincat', ['@maincat']],
			['saved as an x.com link with a slash', 'https://x.com/maincat/', ['Maincat']],
			['as a link on the post', 'https://twitter.com/Maincat', ['https://x.com/maincat']]
		])('is not sent to ReFurrer from Twitter, %s', async (_, saved, handles) => {
			await saveKey();
			await saveOwn('twitterUrl', saved);
			expect(await sent(tweet(handles))).toEqual({ refurrer: 'not_asked', asked: false });
			// The registry is still asked.
			expect(asked(REGISTRY).length).toBeGreaterThan(0);
		});

		it('still sends a post by another Twitter account, or one whose underscore makes it somebody else', async () => {
			await saveKey();
			await saveOwn('twitterUrl', 'https://twitter.com/Maincat');
			expect(await sent(tweet(['Rowan']))).toEqual({ refurrer: 'answered', asked: true });
			expect(await sent(tweet(['Main_cat']))).toEqual({ refurrer: 'answered', asked: true });
		});

		it('is not sent from Twitter when the post names no account, since it could be theirs', async () => {
			await saveKey();
			expect(await sent(tweet([]))).toEqual({ refurrer: 'answered', asked: true });
			await saveOwn('twitterUrl', 'https://twitter.com/Maincat');
			expect(await sent(tweet([]))).toEqual({ refurrer: 'not_asked', asked: false });
			// Nor does a handle that reads as no account, beside another one or alone.
			expect(await sent(tweet(['@']))).toEqual({ refurrer: 'not_asked', asked: false });
			expect(await sent(tweet(['https://twitter.com/']))).toEqual({ refurrer: 'not_asked', asked: false });
			expect(await sent(tweet(['Rowan', '@']))).toEqual({ refurrer: 'not_asked', asked: false });
		});

		it('is not sent from FurAffinity, in either spelling of the name', async () => {
			await saveKey();
			await saveOwn('furAffinityUrl', 'https://www.furaffinity.net/user/mainc_at/');
			const fa = (handles: string[]) => ({ site: 'FurAffinity', siteId: '3', handles });
			expect(await sent(fa(['Mainc_at']))).toEqual({ refurrer: 'not_asked', asked: false });
			expect(await sent(fa(['maincat']))).toEqual({ refurrer: 'not_asked', asked: false });
			expect(await sent(fa(['Thorn']))).toEqual({ refurrer: 'answered', asked: true });
			expect(await sent(fa(['@']))).toEqual({ refurrer: 'not_asked', asked: false });
		});

		it('is not sent from Bluesky, by the saved link or another account listed, or with no handle to compare', async () => {
			await saveKey();
			await saveOwn('blueskyUrl', `https://bsky.app/profile/${DID}`);
			await saveOwn('blueskyOtherAccounts', 'wren.example');
			const skeet = (did: string, handles: string[]) => ({ site: 'Bluesky', siteId: `${did}/3k`, handles });
			expect(await sent(skeet(DID, ['inkfox.example']))).toEqual({ refurrer: 'not_asked', asked: false });
			expect(await sent(skeet(OTHER_DID, ['Wren.example']))).toEqual({ refurrer: 'not_asked', asked: false });
			expect(await sent(skeet(OTHER_DID, []))).toEqual({ refurrer: 'not_asked', asked: false });
			expect(await sent(skeet(OTHER_DID, ['@']))).toEqual({ refurrer: 'not_asked', asked: false });
			expect(await sent(skeet(OTHER_DID, ['thistle.example']))).toEqual({ refurrer: 'answered', asked: true });
		});

		it('is not sent when the saved accounts cannot be read', async () => {
			await saveKey();
			const d1 = ctx.d1;
			// Only the read of the operator's accounts fails; the key still reads.
			ctx.d1 = {
				...d1,
				prepare: (sql: string) => {
					const stmt = d1.prepare(sql);
					return {
						...stmt,
						bind: (...params: unknown[]) => {
							if (params.includes('twitterUrl')) throw new Error('D1_ERROR: unavailable');
							return stmt.bind(...params);
						}
					};
				}
			} as typeof d1;
			expect(await sent(tweet(['Rowan']))).toEqual({ refurrer: 'not_asked', asked: false });
		});
	});

	it('clears the refused marker once the key works', async () => {
		await saveKey();
		await setRawSetting(ctx.db, REFURRER_KEY_REFUSED_SETTING, '2026-12-01T00:00:00.000Z');
		await answer(faPost);
		expect(await getRawSetting(ctx.db, REFURRER_KEY_REFUSED_SETTING)).toBe('');
	});
});
