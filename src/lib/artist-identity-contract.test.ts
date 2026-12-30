import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// better-sqlite3 ships no bundled types and is a dev-only test dependency here.
// @ts-expect-error - no declaration file for 'better-sqlite3'
import Database from 'better-sqlite3';
import * as devalue from 'devalue';
import { isActionFailure } from '@sveltejs/kit';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from '$lib/server/db/schema';
import { makeD1 } from '$lib/server/test/d1';
import { PUBLIC_WORK_TABLES } from '$lib/server/test/public-work-tables';
import { clearSettingsCache, setRawSetting } from '$lib/server/settings';
import { REFURRER_API_KEY_SETTING } from '$lib/server/refurrer';
import type { IdentityFinding } from '$lib/artist-identity';
import { askIdentity, runLookup, type LookupResponse, type LookupSite } from '$lib/artist-lookup';
import { importRegistryArtist, shareArtist } from '$lib/artist-identity-actions';
import { identityView } from '$lib/artist-identity-view';

// The browser's half and the server's half of finding out who drew a post, run
// against each other. Each has tests of its own with the other made up, so a
// renamed route, field, or form value would pass both.

// Only SvelteKit's build has $app/forms. This reads what `respond` writes below, as
// SvelteKit does for an action's answer.
vi.mock('$app/forms', () => ({
	deserialize: (text: string) => {
		const result = JSON.parse(text);
		return { ...result, data: result.data && devalue.parse(result.data) };
	}
}));

const KEY = 'rfr_test0000invented7m2x';
const REGISTRY = 'https://registry.example';
const DID = 'did:plc:inkfox2222222222222222ab';

// Found by the address in the request, as SvelteKit does, so a route folder that
// moves away from its caller fails here.
const endpoints = import.meta.glob('/src/routes/api/**/+server.ts');
const pages = import.meta.glob('/src/routes/admin/**/+page.server.ts');

let ctx: ReturnType<typeof makeDb>;
let registry: (url: URL, init: RequestInit) => Response;
let refurrer: (url: URL) => Response;
let lookup: unknown;

function makeDb() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`CREATE TABLE site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
	CREATE TABLE artists (
		id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, avatar_url TEXT,
		twitter_url TEXT, bluesky_url TEXT, telegram_url TEXT, furaffinity_url TEXT,
		deviantart_url TEXT, patreon_url TEXT, instagram_url TEXT,
		global_id TEXT UNIQUE, registry_version INTEGER, registry_synced_at TEXT,
		aliases TEXT, avatar_resolved_at TEXT, ledger_private INTEGER NOT NULL DEFAULT 0, refurrer_person_id TEXT, created_at TEXT NOT NULL
	);
	CREATE TABLE images (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL, published INTEGER NOT NULL DEFAULT 1, parent_image_id INTEGER);
	CREATE TABLE stickers (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL, pack_id INTEGER);
	CREATE TABLE sticker_packs (id INTEGER PRIMARY KEY AUTOINCREMENT, manager_artist_id INTEGER, published INTEGER NOT NULL DEFAULT 1);
	CREATE TABLE avatar_credits (
		avatar_id INTEGER NOT NULL, artist_id INTEGER NOT NULL, role TEXT NOT NULL,
		role_label TEXT, position INTEGER NOT NULL DEFAULT 0
	);
	CREATE TABLE vr_avatars (id INTEGER PRIMARY KEY AUTOINCREMENT, published INTEGER NOT NULL DEFAULT 1);
	CREATE TABLE commissions (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL);`);
	sqlite.exec(PUBLIC_WORK_TABLES);
	const d1 = makeD1(sqlite);
	return { db: drizzle(d1, { schema }), d1 };
}

/** The browser's fetch, answered by the site's own handlers. The image search is
 * the one part made up: it's a paid service, and not what this file is about. */
const site = (async (path: string, init: RequestInit) => {
	const url = new URL(path, 'https://taro.surf');
	if (url.pathname === '/api/admin/artist-lookup') return Response.json(lookup);
	const event = {
		platform: { env: { DB: ctx.d1, REGISTRY_URL: REGISTRY, REGISTRY_API_KEY: 'fork-key' } },
		url,
		request: new Request(url, init)
	};
	const endpoint = endpoints[`/src/routes${url.pathname}/+server.ts`];
	if (endpoint) {
		const handlers = (await endpoint()) as Record<string, (event: unknown) => Promise<Response>>;
		return handlers[init.method ?? 'GET'](event);
	}
	const page = pages[`/src/routes${url.pathname}/+page.server.ts`];
	if (!page) throw new Error(`no route at ${url.pathname}`);
	const { actions } = (await page()) as { actions: Record<string, (event: unknown) => Promise<unknown>> };
	const result = await actions[url.search.replace('?/', '')](event);
	const [type, status, data] = isActionFailure(result) ? ['failure', result.status, result.data] : ['success', 200, result];
	return Response.json({ type, status, data: devalue.stringify(data) });
}) as typeof fetch;

const regArtist = (globalId: string, displayName: string, handle: string) => ({
	globalId,
	displayName,
	avatarUrl: 'https://registry.example/a.png',
	bio: null,
	socials: { furAffinityUrl: `https://www.furaffinity.net/user/${handle}` },
	status: 'active',
	mergedInto: null,
	version: 2,
	updatedAt: '2026-12-01'
});
const account = (o: Record<string, unknown> = {}) => ({
	site: 'furaffinity',
	handle: 'inkfox',
	stable_id: 'inkfox',
	relation: 'main',
	link: 'confirmed',
	...o
});
/** ReFurrer names Inkfox, whichever of these accounts posted. */
const names = (accounts: Record<string, unknown>[]) => (url: URL) =>
	url.pathname === '/api/v1/posts'
		? Response.json({ posts: [{ account: accounts[0], person: { public_id: 'p1' }, credits: [{ public_id: 'p1' }] }] })
		: Response.json({ public_id: 'p1', name: 'Inkfox', accounts });

beforeEach(async () => {
	ctx = makeDb();
	clearSettingsCache();
	await setRawSetting(ctx.db, REFURRER_API_KEY_SETTING, KEY);
	registry = () => Response.json({ artists: [] });
	refurrer = names([account()]);
	vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
		const url = new URL(String(input));
		if (url.origin === REGISTRY) return registry(url, init);
		if (url.origin === 'https://refurrer.com') return refurrer(url);
		throw new Error(`unexpected request to ${url.origin}`);
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const POSTS: Record<LookupSite, { siteId: string; handles: string[] }> = {
	FurAffinity: { siteId: '778899', handles: ['inkfox'] },
	Bluesky: { siteId: `${DID}/3kabcdefghi2x`, handles: ['inkfox.example'] },
	Twitter: { siteId: '1893000000000000001', handles: ['inkfox'] },
	Weasyl: { siteId: '4455', handles: ['inkfox'] },
	e621: { siteId: '4100244', handles: ['inkfox'] }
};

/** One click on Find artist and source, for a match on `on`. */
async function find(on: LookupSite) {
	const post = { site: on, ...POSTS[on] };
	lookup = {
		enabled: true,
		matches: [{ ...post, distance: 0, band: 'exact', postedAt: null, rating: null, postUrl: 'https://example.com/post' }],
		localArtists: []
	};
	const state = await runLookup({ imageId: 1 }, { fetchFn: site });
	if (state.kind !== 'results') throw new Error(`the lookup gave ${state.kind}`);
	const answer = await askIdentity(state.data, { fetchFn: site });
	if (!answer) throw new Error('the identity endpoint gave no answer');
	return answer;
}
function only<K extends IdentityFinding['kind']>(finding: IdentityFinding, kind: K) {
	if (finding.kind !== kind) throw new Error(`expected ${kind}, got ${finding.kind}`);
	return finding as Extract<IdentityFinding, { kind: K }>;
}

describe('asking who drew a post', () => {
	it.each(Object.keys(POSTS) as LookupSite[])('finds the saved artist from a post on %s', async (on) => {
		await ctx.db.insert(schema.artists).values({ name: 'Ink', refurrerPersonId: 'p1', createdAt: '2026-01-01' });
		refurrer = names([
			account({ site: on.toLowerCase(), handle: POSTS[on].handles[0], stable_id: on === 'Bluesky' ? DID : 'inkfox' })
		]);
		const answer = await find(on);
		expect(answer).toMatchObject({ registry: 'checked', refurrer: 'answered', credits: on === 'e621' });
		expect(only(answer.finding, 'local').artist).toEqual({ id: 1, name: 'Ink' });
	});

	it('names somebody new, with what the form fills in', async () => {
		const { person } = only((await find('FurAffinity')).finding, 'new');
		expect(person).toMatchObject({
			id: 'p1',
			name: 'Inkfox',
			account: { site: 'FurAffinity', handle: 'inkfox' },
			prefill: { furaffinity: 'https://www.furaffinity.net/user/inkfox' }
		});
	});

	it('finds an artist in the registry', async () => {
		registry = () => Response.json({ artists: [regArtist('g1', 'Inkfox', 'inkfox')] });
		const answer = await find('FurAffinity');
		expect(answer.refurrer).toBe('not_asked');
		expect(only(answer.finding, 'registry')).toMatchObject({ via: 'post', artist: { globalId: 'g1', name: 'Inkfox', version: 2 } });
	});

	it('asks which one when the two disagree', async () => {
		registry = () => Response.json({ artists: [regArtist('g2', 'Inkfox', 'somebodyelse')] });
		const finding = only((await find('e621')).finding, 'choose');
		expect(finding.why).toBe('mismatch');
		expect(finding.choices.map((x) => x.kind).sort()).toEqual(['person', 'registry']);
	});

	it('takes the saved artist over one in the registry when the same person is both', async () => {
		await ctx.db.insert(schema.artists).values({
			name: 'Ink',
			furAffinityUrl: 'https://www.furaffinity.net/user/inkfox/',
			createdAt: '2026-01-01'
		});
		const blueskyUrl = 'https://bsky.app/profile/inkfox.example';
		registry = (url) =>
			Response.json({ artists: url.searchParams.has('q') ? [{ ...regArtist('g1', 'Inkfox', ''), socials: { blueskyUrl } }] : [] });
		refurrer = names([account(), account({ site: 'bluesky', handle: 'inkfox.example', stable_id: DID })]);
		expect((await find('e621')).finding).toEqual({ kind: 'local', artist: { id: 1, name: 'Ink' } });
	});

	it('names nobody', async () => {
		refurrer = () => Response.json({ posts: [] });
		expect((await find('FurAffinity')).finding).toEqual({ kind: 'none', similar: null });
	});

	it('passes on how long ReFurrer said to wait', async () => {
		refurrer = () => new Response('{}', { status: 429, headers: { 'retry-after': '45' } });
		expect(await find('FurAffinity')).toMatchObject({ refurrer: 'rate_limited', retryAfter: 45 });
	});
});

it('saves the registry artist the owner imports', async () => {
	registry = () => Response.json({ artists: [regArtist('g1', 'Inkfox', 'inkfox')] });
	const { artist } = only((await find('FurAffinity')).finding, 'registry');
	expect(await importRegistryArtist(artist, site)).toEqual({ id: 1, name: 'Inkfox', status: 'created' });
	expect(await ctx.db.select().from(schema.artists)).toMatchObject([
		{
			name: 'Inkfox',
			globalId: 'g1',
			registryVersion: 2,
			furAffinityUrl: 'https://www.furaffinity.net/user/inkfox',
			avatarUrl: 'https://registry.example/a.png',
			refurrerPersonId: null
		}
	]);
});

// An import would link this artist to the registry's, rename them, replace their
// links, and make them public.
describe('a registry artist who is saved here with only another link in common', () => {
	const twitterUrl = 'https://twitter.com/inkfox_art';
	const hit = () => {
		const artist = regArtist('g1', 'Inkfox', 'inkfox');
		return { ...artist, socials: { ...artist.socials, twitterUrl: 'https://x.com/Inkfox_Art' } };
	};
	beforeEach(() => {
		registry = () => Response.json({ artists: [hit()] });
	});
	const save = () =>
		ctx.db.insert(schema.artists).values({ name: 'Ink', twitterUrl, ledgerPrivate: true, createdAt: '2026-01-01' });

	it('is offered as the saved artist, and stays as they are', async () => {
		await save();
		const answer = await find('FurAffinity');
		expect(only(answer.finding, 'local').artist).toEqual({ id: 1, name: 'Ink' });
		const data = { ...(lookup as LookupResponse), nameMatches: [], sourceClash: null, identity: answer };
		expect(identityView(data)?.text).toBe(
			'The shared registry says this FurAffinity account belongs to Ink, who is in your artist list.'
		);
		expect(await ctx.db.select().from(schema.artists)).toMatchObject([
			{ name: 'Ink', twitterUrl, furAffinityUrl: null, globalId: null, ledgerPrivate: true }
		]);
	});

	// What the answer calls saved has to be who the import would write over.
	it.each([
		['telegramUrl', 'https://t.me/inkfox_art'],
		['deviantArtUrl', 'https://www.deviantart.com/inkfox-art'],
		['instagramUrl', 'https://www.instagram.com/inkfox.art']
	])('is the artist the import would link, by %s and the first of two', async (column, link) => {
		const artist = { ...regArtist('g1', 'Inkfox', 'inkfox') };
		registry = () => Response.json({ artists: [{ ...artist, socials: { ...artist.socials, [column]: link } }] });
		const { artist: offered } = only((await find('FurAffinity')).finding, 'registry');
		for (const name of ['Thistle', 'Ink', 'Ink again']) {
			const links = name === 'Thistle' ? {} : { [column]: link };
			await ctx.db.insert(schema.artists).values({ name, ...links, createdAt: '2026-01-01' });
		}
		const { artist: saved } = only((await find('FurAffinity')).finding, 'local');
		expect(saved).toEqual({ id: 2, name: 'Ink' });
		expect(await importRegistryArtist(offered, site)).toEqual({ id: saved.id, name: 'Inkfox', status: 'linked' });
	});

	it('is reported as linked when they were saved after the answer', async () => {
		const { artist } = only((await find('FurAffinity')).finding, 'registry');
		await save();
		expect(await importRegistryArtist(artist, site)).toEqual({ id: 1, name: 'Inkfox', status: 'linked' });
		expect(await importRegistryArtist(artist, site)).toEqual({ id: 1, name: 'Inkfox', status: 'reused' });
	});
});

describe('sharing an artist with the registry', () => {
	let submitted: { path: string; body: Record<string, unknown> }[];
	beforeEach(() => {
		submitted = [];
		registry = (url, init) => {
			submitted.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
			return Response.json({ id: 1, status: 'pending', matchedGlobalId: null });
		};
	});
	const save = (over: Partial<typeof schema.artists.$inferInsert> = {}) =>
		ctx.db.insert(schema.artists).values({ name: 'Inkfox', refurrerPersonId: 'p1', createdAt: '2026-01-01', ...over });

	it('sends them, and says who suggested them', async () => {
		await save();
		expect(await shareArtist(1, false, site)).toEqual({ ok: true });
		expect(submitted).toMatchObject([
			{
				path: '/v1/submissions',
				body: { kind: 'create', suggestedBy: 'refurrer', suggestedRef: 'p1', payload: { displayName: 'Inkfox' } }
			}
		]);
	});

	it('asks before it sends one marked Keep private, and sends it on a yes', async () => {
		await save({ ledgerPrivate: true });
		expect(await shareArtist(1, false, site)).toEqual({ ok: false, reason: null, confirmPrivate: true });
		expect(submitted).toEqual([]);
		expect(await shareArtist(1, true, site)).toEqual({ ok: true });
		expect(submitted).toHaveLength(1);
	});

	it("passes on the registry's reason for a refusal", async () => {
		await save();
		registry = () => Response.json({ error: 'The queue is full' }, { status: 429 });
		expect(await shareArtist(1, false, site)).toEqual({ ok: false, reason: 'The queue is full', confirmPrivate: false });
	});
});
