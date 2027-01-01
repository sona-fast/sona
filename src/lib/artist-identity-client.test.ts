import { describe, expect, it } from 'vitest';
import { fetchIdentity, parseIdentity } from './artist-identity-client';

const PERSON = {
	id: 'p1nkf0x',
	url: 'https://refurrer.com/people/p1nkf0x',
	name: 'Inkfox',
	account: { site: 'FurAffinity', handle: 'inkfox' },
	prefill: { furaffinity: 'https://www.furaffinity.net/user/inkfox/', bluesky: 'inkfox.example' }
};
const ARTIST = {
	globalId: 'g-1',
	name: 'Inkfoxart',
	version: 3,
	avatarUrl: null,
	socials: { furAffinityUrl: 'https://www.furaffinity.net/user/inkfox_art/' },
	account: { site: 'FurAffinity', handle: 'inkfox_art' }
};

function answer(finding: unknown, over: Record<string, unknown> = {}) {
	return { finding, registry: 'checked', refurrer: 'answered', retryAfter: null, credits: true, ...over };
}

const POST = { site: 'e621', siteId: '4100244', handles: ['inkfoxart'] } as const;
const ask = (respond: (init: RequestInit) => Response | Promise<Response>, options = {}) =>
	fetchIdentity(
		{ ...POST, handles: [...POST.handles] },
		{ fetchFn: ((_url: string, init: RequestInit) => Promise.resolve(respond(init))) as typeof fetch, ...options }
	);
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('parseIdentity', () => {
	it('keeps a well-formed answer of every kind', () => {
		const local = { id: 4, name: 'Inkfox' };
		for (const finding of [
			{ kind: 'registry', artist: ARTIST, via: 'refurrer' },
			{ kind: 'local', artist: local },
			{ kind: 'new', person: PERSON },
			{
				kind: 'choose',
				why: 'mismatch',
				choices: [
					{ kind: 'registry', artist: ARTIST },
					{ kind: 'person', person: PERSON },
					{ kind: 'local', artist: local }
				]
			},
			{
				kind: 'choose',
				why: 'same_name',
				choices: [
					{ kind: 'local', artist: local },
					{ kind: 'person', person: PERSON }
				]
			},
			{ kind: 'none', similar: 'Inkfoxart' }
		]) {
			expect(parseIdentity(answer(finding))).toEqual(answer(finding));
		}
	});

	it('turns a Bluesky link into its handle, and leaves a link by DID alone', () => {
		const filled = (bluesky: string) => {
			const parsed = parseIdentity(answer({ kind: 'new', person: { ...PERSON, prefill: { bluesky } } }));
			return parsed?.finding.kind === 'new' ? parsed.finding.person.prefill.bluesky : null;
		};
		expect(filled('https://bsky.app/profile/inkfox.example')).toBe('inkfox.example');
		expect(filled('https://bsky.app/profile/inkfox.example/')).toBe('inkfox.example');
		for (const link of ['https://bsky.app/profile/did:plc:abc', 'https://elsewhere.example/profile/inkfox.example']) {
			expect(filled(link)).toBe(link);
		}
	});

	it('refuses a person link that leaves the ReFurrer people pages', () => {
		for (const url of [
			'javascript:alert(1)',
			'https://refurrer.com.example/people/p1nkf0x',
			'http://refurrer.com/people/p1nkf0x',
			'//refurrer.com/people/p1nkf0x',
			// Another person's page than the ID that would be saved.
			'https://refurrer.com/people/someoneelse',
			'https://refurrer.com/people/../logout'
		]) {
			expect(parseIdentity(answer({ kind: 'new', person: { ...PERSON, url } }))).toBeNull();
		}
	});

	it('refuses an ID the forms could not save, and drops an avatar that is not https', () => {
		expect(parseIdentity(answer({ kind: 'new', person: { ...PERSON, id: '../x' } }))).toBeNull();
		const parsed = parseIdentity(
			answer({ kind: 'registry', via: 'post', artist: { ...ARTIST, avatarUrl: 'http://x.example/a.png' } })
		);
		expect(parsed?.finding).toMatchObject({ kind: 'registry', artist: { avatarUrl: null } });
	});

	it('refuses statuses it does not know, since the panel could not say what was checked', () => {
		const none = { kind: 'none', similar: null };
		expect(parseIdentity(answer(none, { registry: 'maybe' }))).toBeNull();
		expect(parseIdentity(answer(none, { refurrer: undefined }))).toBeNull();
		expect(parseIdentity(answer({ kind: 'mystery' }))).toBeNull();
		for (const body of [null, [], 'ok', 7]) expect(parseIdentity(body)).toBeNull();
	});

	it('lists each artist once and drops rows it cannot read', () => {
		const parsed = parseIdentity(
			answer({
				kind: 'choose',
				why: 'several',
				choices: [
					{ kind: 'person', person: PERSON },
					{ kind: 'person', person: PERSON },
					{ kind: 'person', person: { ...PERSON, name: '' } },
					null
				]
			})
		);
		expect(parsed?.finding.kind === 'choose' && parsed.finding.choices).toHaveLength(1);
		expect(parseIdentity(answer({ kind: 'choose', why: 'several', choices: [null] }))).toBeNull();
		const nameless = { kind: 'local', artist: { id: 4, name: '' } };
		expect(parseIdentity(answer({ kind: 'choose', why: 'several', choices: [nameless] }))).toBeNull();
	});

	it('reads a wait only when it is a positive number, and credits only when true', () => {
		const wait = (retryAfter: unknown) =>
			parseIdentity(answer({ kind: 'none', similar: null }, { retryAfter }))?.retryAfter;
		expect(wait(29.2)).toBe(30);
		for (const value of [0, -5, '30', null, undefined]) expect(wait(value)).toBeNull();
		expect(parseIdentity(answer({ kind: 'none', similar: null }, { credits: 'yes' }))?.credits).toBe(false);
	});
});

describe('fetchIdentity', () => {
	it('sends the post as JSON and nothing else', async () => {
		let sent: unknown;
		const got = await ask((init) => {
			sent = JSON.parse(String(init.body));
			return json(answer({ kind: 'new', person: PERSON }));
		});
		expect(sent).toEqual(POST);
		expect(got?.finding.kind).toBe('new');
	});

	it('answers null for an error status, a body that is not JSON, and a dropped connection', async () => {
		expect(await ask(() => json({ error: 'no' }, 500))).toBeNull();
		expect(await ask(() => new Response('<html>'))).toBeNull();
		expect(await ask(() => Promise.reject(new Error('offline')))).toBeNull();
	});

	const hang = (init: RequestInit) =>
		new Promise<Response>((_, reject) => {
			if (init.signal?.aborted) reject(new Error('aborted'));
			init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
		});

	it('gives up after its time limit, and when the lookup is cancelled', async () => {
		expect(await ask(hang, { timeoutMs: 5 })).toBeNull();
		const controller = new AbortController();
		const pending = ask(hang, { signal: controller.signal });
		controller.abort();
		expect(await pending).toBeNull();
	});

	it('sends nothing for a lookup that is already cancelled', async () => {
		let calls = 0;
		const signal = AbortSignal.abort();
		expect(await ask(() => (calls++, json({})), { signal })).toBeNull();
		expect(calls).toBe(0);
	});
});
