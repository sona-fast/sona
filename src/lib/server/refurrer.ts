// Server-only client for ReFurrer (https://refurrer.com), which knows who is
// behind furry art accounts (SONA-244). "Look up artist" asks it who a matched
// post is by, once the site's own list and the shared registry had no answer.
//
// ReFurrer is sent a post's site and ID and nothing else: never the image, the
// site's name, or anything about the owner. Every call follows an owner's click.
//
// Its answers name other people's accounts, so a body is never logged or stored.
// Only the shape below leaves this file, and artist-identity.ts decides which
// accounts of it a browser may see.

import { discardBody, readBounded, splitBlueskySiteId } from './fuzzysearch';
import { DID_PATTERN, INVALID_HANDLE, RKEY_PATTERN, lookupUserAgent } from './skyseek';
import { getRawSetting } from './settings';
import { stripControlChars } from './validate';
import { isRefurrerPersonId } from '$lib/artist-identity';
import type { LookupSite } from '$lib/artist-lookup';
import type { Database } from './db';

/** site_settings keys. Raw rows, so the key never serializes to the browser. */
export const REFURRER_API_KEY_SETTING = 'refurrerApiKey';
/** ISO date-time of the last refusal of the saved key, or '' once a call works. */
export const REFURRER_KEY_REFUSED_SETTING = 'refurrerKeyRefusedAt';

const ORIGIN = 'https://refurrer.com';
/** For every request of one lookup together, bodies included. */
export const REFURRER_BUDGET_MS = 5000;
/** A collab post names each artist. Past this, the owner is better off looking. */
export const REFURRER_MAX_PEOPLE = 3;
const RESPONSE_BYTES = 1024 * 1024;
const KEY_PREFIX = 'rfr_';

/** The saved key, or null. From Settings only: there is no deploy secret. */
export async function resolveRefurrerKey(db: Database): Promise<string | null> {
	return (await getRawSetting(db, REFURRER_API_KEY_SETTING))?.trim() || null;
}

/** Whether text has the shape of a ReFurrer key. The prefix check also stops a
 * FuzzySearch key pasted here from being sent to ReFurrer. */
export function isRefurrerKeyShape(key: string): boolean {
	return key.length >= 12 && key.length <= 200 && /^rfr_[\x21-\x7e]+$/.test(key);
}

/** Masked record of the saved key: the prefix every key has, eight bullets, and
 * the last four characters, so the mask says nothing about the key's length. */
export function refurrerKeyDisplayRecord(key: string): string {
	return KEY_PREFIX + '•'.repeat(8) + key.slice(-4);
}

/** A matched post as ReFurrer names it, or null when the ID isn't that site's
 * shape. The value goes into a comma-separated query, so the check is strict. */
export function refurrerPostId(site: LookupSite, siteId: string): string | null {
	if (site === 'Bluesky') {
		const { did, rkey } = splitBlueskySiteId(siteId);
		return DID_PATTERN.test(did) && RKEY_PATTERN.test(rkey)
			? `bsky:at://${did}/app.bsky.feed.post/${rkey}`
			: null;
	}
	const prefix = { FurAffinity: 'fa', Weasyl: 'weasyl', e621: 'e621', Twitter: 'twitter' }[site];
	return prefix && /^[0-9]{1,20}$/.test(siteId) ? `${prefix}:${siteId}` : null;
}

export interface RefurrerAccount {
	/** ReFurrer's own site name, e.g. "furaffinity". */
	site: string;
	/** Empty where a Bluesky handle stopped resolving. */
	handle: string;
	/** A DID on Bluesky, the account name on FurAffinity. */
	stableId: string;
	relation: 'main' | 'alt' | 'shared' | null;
	link: 'confirmed' | 'declared' | 'matched' | null;
}

export interface RefurrerPersonRecord {
	id: string;
	name: string;
	accounts: RefurrerAccount[];
	/** Whether ReFurrer lists exactly one account, counting any this file couldn't
	 * read: an alt must not look like someone's only account. */
	sole: boolean;
	/** Set when it lists an account this file couldn't read. */
	unread?: true;
}

/** One person ReFurrer ties to the post. `postedBy` is the account behind the
 * post, and is null on sites where ReFurrer names the artist of the work. */
export interface RefurrerCredit {
	person: RefurrerPersonRecord;
	postedBy: Pick<RefurrerAccount, 'site' | 'stableId'> | null;
}

export type RefurrerFailure = 'unavailable' | 'rate_limited' | 'key_refused' | 'no_permission';

export type RefurrerResult =
	| { ok: true; credits: RefurrerCredit[] }
	| { ok: false; reason: RefurrerFailure; retryAfter: number | null };

/** Thrown inside this file only, so one failed call ends the whole lookup. */
class RefurrerError extends Error {
	constructor(
		readonly reason: RefurrerFailure,
		readonly retryAfter: number | null = null
	) {
		super(reason);
	}
}

const unavailable = () => new RefurrerError('unavailable');

/** Whole seconds from Retry-After, capped at an hour. Null when it has none. */
function retryAfterSeconds(res: Response): number | null {
	const raw = res.headers.get('retry-after')?.trim() ?? '';
	if (!/^\d{1,9}$/.test(raw)) return null;
	return Math.min(Math.max(Number(raw), 1), 3600);
}

interface Session {
	key: string;
	fetchFn: typeof fetch;
	signal: AbortSignal;
}

async function get(session: Session, path: string): Promise<Response> {
	const { fetchFn } = session;
	let res: Response;
	try {
		res = await fetchFn(ORIGIN + path, {
			headers: {
				authorization: `Bearer ${session.key}`,
				accept: 'application/json',
				'user-agent': lookupUserAgent()
			},
			// Never follow a redirect: fetch could replay the key at another host.
			redirect: 'manual',
			signal: session.signal
		});
	} catch {
		// Not logged: the error can carry the request, and the request the key.
		throw unavailable();
	}
	if (res.ok || res.status === 301 || res.status === 404) return res;
	await discardBody(res);
	if (res.status === 401) throw new RefurrerError('key_refused');
	// The key works and its owner lacks a permission, which a new key won't fix.
	// A challenge page from the zone in front is a 403 too, and isn't about the key.
	if (res.status === 403 && !res.headers.get('cf-mitigated')) throw new RefurrerError('no_permission');
	if (res.status === 429) throw new RefurrerError('rate_limited', retryAfterSeconds(res));
	throw unavailable();
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
	const text = await readBounded(res, RESPONSE_BYTES);
	try {
		const body: unknown = text === null ? null : JSON.parse(text);
		if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
	} catch {
		// not JSON
	}
	throw unavailable();
}

/** A value ReFurrer adds later reads as `unknown`, the least trusted of the known
 * ones, so an account of a new kind is never shown or filled in. */
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], unknown: T): T | null =>
	value === null || value === undefined ? null : (allowed.find((x) => x === value) ?? unknown);

/** Third-party text as one clean line. Too long is wrong, not something to cut. */
function cleanText(value: unknown, max: number): string {
	if (typeof value !== 'string' || value.length > max) return '';
	return stripControlChars(value).trim();
}

function parseAccount(raw: unknown): RefurrerAccount | null {
	if (!raw || typeof raw !== 'object') return null;
	const a = raw as Record<string, unknown>;
	const site = cleanText(a.site, 40);
	const handle = cleanText(a.handle, 253).replace(/^@+/, '');
	const stableId = cleanText(a.stable_id, 253);
	if (!site || !stableId) return null;
	return {
		site,
		// The same placeholder for every such account, so it must not match anybody.
		handle: handle.toLowerCase() === INVALID_HANDLE ? '' : handle,
		stableId,
		relation: oneOf(a.relation, ['main', 'alt', 'shared'] as const, 'shared'),
		link: oneOf(a.link, ['confirmed', 'declared', 'matched'] as const, 'matched')
	};
}

function parsePerson(body: Record<string, unknown>): RefurrerPersonRecord | null {
	const name = cleanText(body.name, 200);
	// Nobody to offer without a name. The rest of the answer still counts.
	if (!isRefurrerPersonId(body.public_id) || !name) return null;
	if (!Array.isArray(body.accounts)) throw unavailable();
	const accounts = body.accounts.map(parseAccount).filter((a): a is RefurrerAccount => a !== null);
	return {
		id: body.public_id,
		name,
		accounts,
		sole: body.accounts.length === 1,
		...(accounts.length < body.accounts.length ? { unread: true as const } : {})
	};
}

const personPath = (id: string) => `/api/v1/people/${id}`;

/** The ID a merged person's redirect names. The path is rebuilt from it, so a
 * Location can't point the key anywhere else. */
function movedTo(res: Response, path: string): string {
	try {
		const target = new URL(res.headers.get('location') ?? '', ORIGIN + path);
		const id = /^\/api\/v1\/people\/([a-z0-9]{1,32})$/.exec(target.pathname)?.[1];
		if (target.origin === ORIGIN && isRefurrerPersonId(id)) return id;
	} catch {
		// not a URL
	}
	throw unavailable();
}

async function fetchPerson(session: Session, id: string): Promise<RefurrerPersonRecord | null> {
	let res = await get(session, personPath(id));
	if (res.status === 301) {
		await discardBody(res);
		res = await get(session, personPath(movedTo(res, personPath(id))));
	}
	if (res.status === 404) {
		await discardBody(res);
		return null;
	}
	if (!res.ok) {
		await discardBody(res);
		throw unavailable();
	}
	return parsePerson(await readJson(res));
}

async function creditsFor(session: Session, postId: string): Promise<RefurrerCredit[]> {
	const res = await get(session, `/api/v1/posts?ids=${encodeURIComponent(postId)}`);
	if (!res.ok) {
		await discardBody(res);
		throw unavailable();
	}
	const { posts } = await readJson(res);
	if (!Array.isArray(posts)) throw unavailable();

	// One entry for each account or person credited, so a person can repeat.
	const postedBy = new Map<string, RefurrerCredit['postedBy']>();
	for (const post of posts as Array<Record<string, unknown> | null>) {
		const id = (post?.person as Record<string, unknown> | null | undefined)?.public_id;
		if (!isRefurrerPersonId(id) || postedBy.has(id)) continue;
		const account = parseAccount(post?.account);
		postedBy.set(id, account ? { site: account.site, stableId: account.stableId } : null);
	}
	const people = await Promise.all(
		[...postedBy].slice(0, REFURRER_MAX_PEOPLE).map(async ([id, account]) => ({
			person: await fetchPerson(session, id),
			postedBy: account
		}))
	);
	// Two old IDs can redirect to one person after a merge.
	const seen = new Set<string>();
	return people.filter((x): x is RefurrerCredit => {
		if (!x.person || seen.has(x.person.id)) return false;
		seen.add(x.person.id);
		return true;
	});
}

/**
 * Who ReFurrer ties to a post, from a `refurrerPostId`. An empty list is an
 * answer: it doesn't know the post, or names nobody for it. Any failed call
 * fails the whole lookup, so half an answer never reads as "nobody else".
 *
 * `fetchFn` is injected so tests drive this without globals.
 */
export async function askRefurrer(
	postId: string,
	key: string,
	fetchFn: typeof fetch = fetch,
	budgetMs = REFURRER_BUDGET_MS
): Promise<RefurrerResult> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	// Raced as well as aborted, so a body that ignores the signal can't outlast it.
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(unavailable());
			controller.abort();
		}, budgetMs);
	});
	try {
		const work = creditsFor({ key, fetchFn, signal: controller.signal }, postId);
		return { ok: true, credits: await Promise.race([work, expired]) };
	} catch (e) {
		// Ends any call still out, such as a second person after the first failed.
		controller.abort();
		const failure = e instanceof RefurrerError ? e : unavailable();
		return { ok: false, reason: failure.reason, retryAfter: failure.retryAfter };
	} finally {
		clearTimeout(timer);
	}
}
