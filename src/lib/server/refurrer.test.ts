import { afterEach, describe, expect, it, vi } from 'vitest';
import { askRefurrer, isRefurrerKeyShape, refurrerKeyDisplayRecord, refurrerPostId } from './refurrer';

const KEY = 'rfr_test0000invented7m2x';
const DID = 'did:plc:inkfox2222222222222222ab';

type Reply = Response | (() => Response | Promise<Response>);

/** A ReFurrer that answers by path, and records every request it gets. */
function fakeRefurrer(replies: Record<string, Reply>) {
	const calls: Array<{ url: URL; init: RequestInit }> = [];
	const fetchFn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const url = new URL(String(input));
		calls.push({ url, init });
		const reply = replies[url.pathname];
		if (!reply) throw new Error(`unexpected ${url}`);
		return typeof reply === 'function' ? reply() : reply;
	}) as unknown as typeof fetch;
	return { fetchFn, calls };
}

const body = (value: unknown, init?: ResponseInit) => new Response(JSON.stringify(value), init);
const status = (code: number, headers: Record<string, string> = {}) => new Response('nope', { status: code, headers });

const post = (personId: string | null, account: unknown = null) => ({
	site: 'furaffinity',
	account,
	person: personId ? { public_id: personId } : null
});
const account = (over: Record<string, unknown> = {}) => ({
	site: 'furaffinity',
	handle: 'Inkfox',
	stable_id: 'inkfox',
	relation: 'main',
	link: 'confirmed',
	...over
});
const person = (id: string, over: Record<string, unknown> = {}) => ({
	public_id: id,
	name: 'Inkfox',
	accounts: [account()],
	...over
});

afterEach(() => vi.restoreAllMocks());

describe('refurrerPostId', () => {
	it.each([
		['FurAffinity', '123', 'fa:123'],
		['Weasyl', '123', 'weasyl:123'],
		['e621', '123', 'e621:123'],
		['Twitter', '1234567890123456789', 'twitter:1234567890123456789'],
		['Bluesky', `${DID}/3kabc`, `bsky:at://${DID}/app.bsky.feed.post/3kabc`]
	] as const)('names a %s post the way ReFurrer does', (site, id, expected) => {
		expect(refurrerPostId(site, id)).toBe(expected);
	});

	it.each([
		['FurAffinity', '1,e621:2'],
		['FurAffinity', '12a'],
		['Twitter', ''],
		['e621', '../people/x'],
		['Bluesky', DID],
		['Bluesky', '123'],
		['Bluesky', `${DID}/3k,fa:1`],
		['Bluesky', 'did:key:abc/3kabc']
	] as const)('refuses %s id %j', (site, id) => {
		expect(refurrerPostId(site, id)).toBeNull();
	});
});

describe('the key', () => {
	it('keeps the prefix and last four characters in the mask, whatever the length', () => {
		expect(refurrerKeyDisplayRecord(KEY)).toBe('rfr_••••••••7m2x');
		expect(refurrerKeyDisplayRecord(`rfr_${'a'.repeat(100)}7m2x`)).toBe('rfr_••••••••7m2x');
	});

	it('accepts only a ReFurrer key', () => {
		expect(isRefurrerKeyShape(KEY)).toBe(true);
		for (const bad of ['', 'rfr_', 'rfr_short', 'fs-live-abcdef3k9q', 'rfr_has a space', `rfr_${'x'.repeat(200)}`]) {
			expect(isRefurrerKeyShape(bad), bad).toBe(false);
		}
	});
});

describe('askRefurrer', () => {
	it('asks for the post, then the person, and sends nothing but the post and the key', async () => {
		const { fetchFn, calls } = fakeRefurrer({
			'/api/v1/posts': body({ posts: [post('p1', account())] }),
			'/api/v1/people/p1': body(person('p1'))
		});
		const result = await askRefurrer('fa:123', KEY, fetchFn);

		expect(result).toEqual({
			ok: true,
			credits: [
				{
					person: {
						id: 'p1',
						name: 'Inkfox',
						accounts: [
							{ site: 'furaffinity', handle: 'Inkfox', stableId: 'inkfox', relation: 'main', link: 'confirmed' }
						],
						sole: true
					},
					postedBy: { site: 'furaffinity', stableId: 'inkfox' }
				}
			]
		});
		expect(calls.map((c) => c.url.href)).toEqual([
			'https://refurrer.com/api/v1/posts?ids=fa%3A123',
			'https://refurrer.com/api/v1/people/p1'
		]);
		for (const { init } of calls) {
			const headers = new Headers(init.headers);
			expect(headers.get('authorization')).toBe(`Bearer ${KEY}`);
			expect(headers.get('user-agent')).toMatch(/^Sona\/.*sona\.fast\)$/);
			expect(init.body).toBeUndefined();
		}
	});

	it('answers with nobody when the post is unknown or has no person', async () => {
		for (const posts of [[], [post(null, account())]]) {
			const { fetchFn, calls } = fakeRefurrer({ '/api/v1/posts': body({ posts, not_found: [] }) });
			expect(await askRefurrer('fa:1', KEY, fetchFn)).toEqual({ ok: true, credits: [] });
			expect(calls).toHaveLength(1);
		}
	});

	it('looks up each person once, and three at most', async () => {
		const ids = ['p1', 'p1', 'p2', 'p3', 'p4'];
		const { fetchFn, calls } = fakeRefurrer({
			'/api/v1/posts': body({ posts: ids.map((id) => post(id)) }),
			...Object.fromEntries(ids.map((id) => [`/api/v1/people/${id}`, () => body(person(id))]))
		});
		const result = await askRefurrer('e621:1', KEY, fetchFn);
		expect(result.ok && result.credits.map((c) => c.person.id)).toEqual(['p1', 'p2', 'p3']);
		expect(calls).toHaveLength(4);
	});

	it('follows a merged person once, to their new page on ReFurrer', async () => {
		const { fetchFn } = fakeRefurrer({
			'/api/v1/posts': body({ posts: [post('old')] }),
			'/api/v1/people/old': status(301, { location: '/api/v1/people/new' }),
			'/api/v1/people/new': body(person('new'))
		});
		const result = await askRefurrer('fa:1', KEY, fetchFn);
		expect(result.ok && result.credits[0].person.id).toBe('new');
	});

	it.each([
		'https://evil.example/api/v1/people/new',
		'//evil.example/api/v1/people/new',
		'http://refurrer.com/api/v1/people/new',
		'/api/v1/keys'
	])('never takes the key to a redirect at %j', async (location) => {
		const { fetchFn, calls } = fakeRefurrer({
			'/api/v1/posts': body({ posts: [post('old')] }),
			'/api/v1/people/old': status(301, { location })
		});
		expect(await askRefurrer('fa:1', KEY, fetchFn)).toEqual({ ok: false, reason: 'unavailable', retryAfter: null });
		expect(calls).toHaveLength(2);
		// The platform must not follow one by itself either.
		expect(calls.every((c) => c.init.redirect === 'manual')).toBe(true);
	});

	it('gives up on a second redirect', async () => {
		const { fetchFn, calls } = fakeRefurrer({
			'/api/v1/posts': body({ posts: [post('a')] }),
			'/api/v1/people/a': status(301, { location: '/api/v1/people/b' }),
			'/api/v1/people/b': status(301, { location: '/api/v1/people/a' })
		});
		expect(await askRefurrer('fa:1', KEY, fetchFn)).toMatchObject({ ok: false, reason: 'unavailable' });
		expect(calls).toHaveLength(3);
	});

	it.each([
		[status(401), 'key_refused', null],
		[status(403), 'no_permission', null],
		// Cloudflare turning the request away says nothing about the key.
		[status(403, { 'cf-mitigated': 'challenge' }), 'unavailable', null],
		[status(429, { 'retry-after': '42' }), 'rate_limited', 42],
		[status(429, { 'retry-after': '999999' }), 'rate_limited', 3600],
		[status(429, { 'retry-after': '0' }), 'rate_limited', 1],
		[status(429, { 'retry-after': 'soon' }), 'rate_limited', null],
		[status(500), 'unavailable', null],
		[status(302, { location: 'https://evil.example/' }), 'unavailable', null],
		[new Response('<html>'), 'unavailable', null],
		[body([]), 'unavailable', null],
		[body({ posts: 'none' }), 'unavailable', null]
	] as const)('case %#: reads the failure', async (reply, reason, retryAfter) => {
		const { fetchFn, calls } = fakeRefurrer({ '/api/v1/posts': reply });
		expect(await askRefurrer('fa:1', KEY, fetchFn)).toEqual({ ok: false, reason, retryAfter });
		expect(calls).toHaveLength(1);
	});

	it('fails the whole answer when one person cannot be read', async () => {
		const { fetchFn } = fakeRefurrer({
			'/api/v1/posts': body({ posts: [post('p1'), post('p2')] }),
			'/api/v1/people/p1': body(person('p1')),
			'/api/v1/people/p2': status(500)
		});
		expect(await askRefurrer('e621:1', KEY, fetchFn)).toMatchObject({ ok: false, reason: 'unavailable' });
	});

	it('leaves out a person who is gone or has no public name', async () => {
		const { fetchFn } = fakeRefurrer({
			'/api/v1/posts': body({ posts: [post('p1'), post('p2'), post('p3')] }),
			'/api/v1/people/p1': status(404),
			'/api/v1/people/p2': body(person('p2', { name: null })),
			'/api/v1/people/p3': body(person('p3'))
		});
		const result = await askRefurrer('e621:1', KEY, fetchFn);
		expect(result.ok && result.credits.map((c) => c.person.id)).toEqual(['p3']);
	});

	it('trusts a relation or link it does not know the least', async () => {
		const { fetchFn } = fakeRefurrer({
			'/api/v1/posts': body({ posts: [post('p1')] }),
			'/api/v1/people/p1': body(person('p1', { accounts: [account({ relation: 'retired', link: 'imported' })] }))
		});
		const result = await askRefurrer('fa:1', KEY, fetchFn);
		expect(result.ok && result.credits[0].person.accounts[0]).toMatchObject({ relation: 'shared', link: 'matched' });
	});

	it('counts an account it cannot read, so the other never looks like the only one', async () => {
		const { fetchFn } = fakeRefurrer({
			'/api/v1/posts': body({ posts: [post('p1')] }),
			'/api/v1/people/p1': body(person('p1', { accounts: [account(), { site: 'bluesky' }] }))
		});
		const result = await askRefurrer('fa:1', KEY, fetchFn);
		expect(result.ok && result.credits[0].person).toMatchObject({
			sole: false,
			unread: true,
			accounts: [{ handle: 'Inkfox' }]
		});
	});

	it('spends one budget on every call together, a stalled body included', async () => {
		const { fetchFn, calls } = fakeRefurrer({
			'/api/v1/posts': body({ posts: [post('p1')] }),
			// Headers arrive and the body never does.
			'/api/v1/people/p1': new Response(new ReadableStream({}))
		});
		expect(await askRefurrer('fa:1', KEY, fetchFn, 30)).toEqual({
			ok: false,
			reason: 'unavailable',
			retryAfter: null
		});
		expect(calls.at(-1)?.init.signal?.aborted).toBe(true);
	});

	it('logs neither the key nor a body', async () => {
		const spies = (['log', 'warn', 'error', 'info'] as const).map((k) => vi.spyOn(console, k));
		const { fetchFn } = fakeRefurrer({
			'/api/v1/posts': () => {
				throw new Error(`failed with ${KEY}`);
			}
		});
		await askRefurrer('fa:1', KEY, fetchFn);
		for (const spy of spies) expect(spy).not.toHaveBeenCalled();
	});
});
