// Asking who drew a matched post (SONA-244). Everything that comes back is checked
// here before a page renders it.

import {
	isRefurrerPersonId,
	type IdentityAnswer,
	type IdentityChoice,
	type IdentityFinding,
	type IdentityRequest,
	type LocalArtist,
	type RefurrerPerson,
	type RefurrerStatus,
	type RegistryCandidate,
	type RegistryStatus,
	type ShownAccount
} from './artist-identity';

const REFURRER_PEOPLE = 'https://refurrer.com/people/';
/** Longer than the endpoint's own worst case, about 13 seconds. Past it the
 * matches that already came back are shown without an answer. */
export const IDENTITY_TIMEOUT_MS = 15_000;

const REGISTRY_STATUSES: readonly RegistryStatus[] = ['off', 'checked', 'failed'];
const REFURRER_STATUSES: readonly RefurrerStatus[] = [
	'off',
	'not_asked',
	'answered',
	'unavailable',
	'rate_limited',
	'key_refused',
	'no_permission'
];

type Raw = Record<string, unknown>;
const isObject = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

function parseAccount(raw: unknown): ShownAccount | null {
	return isObject(raw) && isText(raw.site) && isText(raw.handle) ? { site: raw.site, handle: raw.handle } : null;
}

function parseLocal(raw: unknown): LocalArtist | null {
	if (!isObject(raw) || typeof raw.id !== 'number' || !isText(raw.name)) return null;
	return { id: raw.id, name: raw.name };
}

/** A Bluesky profile link as the handle it names, which is how the forms show one.
 * Done here, so every later check compares the same value the form was given. A
 * link by DID has no handle and stays a link. */
function blueskyHandle(value: string): string {
	const [, handle] = /^https:\/\/bsky\.app\/profile\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)\/?$/i.exec(value) ?? [];
	return handle ?? value;
}

function parsePerson(raw: unknown): RefurrerPerson | null {
	if (!isObject(raw) || !isRefurrerPersonId(raw.id) || !isText(raw.name)) return null;
	// The one link drawn from this answer: that person's own page and nothing else.
	if (raw.url !== REFURRER_PEOPLE + raw.id) return null;
	const links = isObject(raw.prefill) ? raw.prefill : {};
	const prefill: RefurrerPerson['prefill'] = {};
	for (const key of ['furaffinity', 'bluesky', 'twitter'] as const) {
		const value = links[key];
		if (isText(value)) prefill[key] = key === 'bluesky' ? blueskyHandle(value) : value;
	}
	return { id: raw.id, url: raw.url, name: raw.name, account: parseAccount(raw.account), prefill };
}

function parseRegistry(raw: unknown): RegistryCandidate | null {
	if (!isObject(raw) || !isText(raw.globalId) || !isText(raw.name) || typeof raw.version !== 'number') return null;
	const socials: Record<string, string> = {};
	for (const [key, value] of Object.entries(isObject(raw.socials) ? raw.socials : {})) {
		if (typeof value === 'string') socials[key] = value;
	}
	return {
		globalId: raw.globalId,
		name: raw.name,
		version: raw.version,
		avatarUrl: typeof raw.avatarUrl === 'string' && raw.avatarUrl.startsWith('https://') ? raw.avatarUrl : null,
		socials,
		account: parseAccount(raw.account)
	};
}

function parseChoice(raw: unknown): IdentityChoice | null {
	if (!isObject(raw)) return null;
	if (raw.kind === 'registry') {
		const artist = parseRegistry(raw.artist);
		return artist && { kind: 'registry', artist };
	}
	if (raw.kind === 'local') {
		const artist = parseLocal(raw.artist);
		return artist && { kind: 'local', artist };
	}
	if (raw.kind !== 'person') return null;
	const person = parsePerson(raw.person);
	return person && { kind: 'person', person };
}

function parseFinding(raw: unknown): IdentityFinding | null {
	if (!isObject(raw)) return null;
	switch (raw.kind) {
		case 'registry': {
			const artist = parseRegistry(raw.artist);
			return artist && { kind: 'registry', artist, via: raw.via === 'refurrer' ? 'refurrer' : 'post' };
		}
		case 'local': {
			const artist = parseLocal(raw.artist);
			return artist && { kind: 'local', artist };
		}
		case 'new': {
			const person = parsePerson(raw.person);
			return person && { kind: 'new', person };
		}
		case 'choose': {
			const why = (['mismatch', 'incomparable', 'same_name', 'several'] as const).find((x) => x === raw.why);
			if (!why || !Array.isArray(raw.choices)) return null;
			const choices = raw.choices.map(parseChoice).filter((x): x is IdentityChoice => x !== null);
			// The same artist twice would crash the keyed list.
			const unique = uniqueChoices(choices);
			return unique.length ? { kind: 'choose', choices: unique, why } : null;
		}
		case 'none':
			return { kind: 'none', similar: isText(raw.similar) ? raw.similar : null };
		default:
			return null;
	}
}

/** What tells one row of "Which one?" from another. */
export function choiceKey(choice: IdentityChoice): string {
	if (choice.kind === 'registry') return `registry:${choice.artist.globalId}`;
	return choice.kind === 'local' ? `local:${choice.artist.id}` : `person:${choice.person.id}`;
}

/** Each artist once, where they first came up. */
export function uniqueChoices(choices: IdentityChoice[]): IdentityChoice[] {
	return [...new Map(choices.map((x) => [choiceKey(x), x])).values()];
}

/** The answer when "Which one?" has one row: that artist, with nothing to choose. */
export function onlyChoice(choice: IdentityChoice): IdentityFinding {
	if (choice.kind === 'person') return { kind: 'new', person: choice.person };
	return choice.kind === 'local' ? choice : { ...choice, via: 'refurrer' };
}

/** The endpoint's answer, or null when it isn't one. A status this client doesn't
 * know is refused too: it can't say what was checked. */
export function parseIdentity(raw: unknown): IdentityAnswer | null {
	if (!isObject(raw)) return null;
	const finding = parseFinding(raw.finding);
	const registry = REGISTRY_STATUSES.find((x) => x === raw.registry);
	const refurrer = REFURRER_STATUSES.find((x) => x === raw.refurrer);
	if (!finding || !registry || !refurrer) return null;
	const wait = raw.retryAfter;
	return {
		finding,
		registry,
		refurrer,
		retryAfter: typeof wait === 'number' && Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : null,
		credits: raw.credits === true
	};
}

/** Ask who drew a matched post. Null on any failure, a cancel included: the
 * matches are already on the page and work without it. Only the post goes out,
 * never the image. */
export async function fetchIdentity(
	post: IdentityRequest,
	options: { signal?: AbortSignal; fetchFn?: typeof fetch; timeoutMs?: number } = {}
): Promise<IdentityAnswer | null> {
	const { signal, fetchFn = fetch, timeoutMs = IDENTITY_TIMEOUT_MS } = options;
	const controller = new AbortController();
	const stop = () => controller.abort();
	if (signal?.aborted) return null;
	signal?.addEventListener('abort', stop, { once: true });
	const timer = setTimeout(stop, timeoutMs);
	try {
		const res = await fetchFn('/api/admin/artist-identity', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(post),
			signal: controller.signal
		});
		return res.ok ? parseIdentity(await res.json()) : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener('abort', stop);
	}
}
