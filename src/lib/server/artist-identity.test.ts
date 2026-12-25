import { describe, expect, it } from 'vitest';
import {
	decideIdentity,
	personLinks,
	registryQueries,
	sortRegistryHits,
	usablePeople,
	type IdentityInputs,
	type LocalArtistRow
} from './artist-identity';
import type { RefurrerAccount, RefurrerCredit, RefurrerPersonRecord } from './refurrer';
import { refurrerCreditsArtist, type IdentityRequest } from '$lib/artist-identity';
import { choiceMeta, identityView } from '$lib/artist-identity-view';
import type { RegResult } from '$lib/registry-search';

const DID = 'did:plc:inkfox2222222222222222ab';
const OTHER_DID = 'did:plc:thistle222222222222222ab';

const faPost: IdentityRequest = { site: 'FurAffinity', siteId: '1', handles: ['inkfox'] };
const e621Post: IdentityRequest = { site: 'e621', siteId: '1', handles: ['inkfox'] };
const bskyPost: IdentityRequest = { site: 'Bluesky', siteId: `${DID}/3k`, handles: ['inkfox.example'] };

const reg = (globalId: string, name: string, socials: Record<string, string> = {}): RegResult => ({
	globalId,
	name,
	avatarUrl: null,
	version: 1,
	socials
});
const FA = (user: string) => `https://www.furaffinity.net/user/${user}/`;
const BSKY = (handle: string) => `https://bsky.app/profile/${handle}`;

const acct = (over: Partial<RefurrerAccount> = {}): RefurrerAccount => ({
	site: 'furaffinity',
	handle: 'inkfox',
	stableId: over.handle ?? 'inkfox',
	relation: 'main',
	link: 'confirmed',
	...over
});
const human = (accounts: RefurrerAccount[], id = 'p1', name = 'Inkfox'): RefurrerPersonRecord => ({
	id,
	name,
	accounts,
	sole: accounts.length === 1
});
const row = (id: number, over: Partial<LocalArtistRow> = {}): LocalArtistRow => ({
	id,
	name: `Local ${id}`,
	globalId: null,
	refurrerPersonId: null,
	...over
});
const decide = (over: Partial<IdentityInputs>) =>
	decideIdentity({
		post: faPost,
		match: null,
		candidates: [],
		people: [],
		personHits: [],
		rows: [],
		...over
	});

describe('registryQueries', () => {
	it('asks by profile link, which fixes the site, and by the name in the handle', () => {
		expect(registryQueries(faPost)).toEqual({ links: [FA('inkfox')], names: ['inkfox'] });
		expect(registryQueries(bskyPost)).toEqual({ links: [BSKY('inkfox.example')], names: ['inkfox'] });
	});

	it('reads an e621 tag as a name, and has no profile link for the site', () => {
		expect(registryQueries({ ...e621Post, handles: ['thistle_wren_(artist)'] })).toEqual({
			links: [],
			names: ['thistle wren']
		});
	});

	it('falls back to the DID of the credited account, never the one that posted', () => {
		const { links } = registryQueries({ ...bskyPost, handles: [], creditedDids: [OTHER_DID] });
		expect(links.map(decodeURIComponent)).toEqual([BSKY(OTHER_DID)]);
	});
});

describe('sortRegistryHits', () => {
	it('matches the artist whose link is the account behind the post', () => {
		const hit = reg('g1', 'Fox of Ink', { twitterUrl: 'https://x.com/foxofink', furAffinityUrl: 'furaffinity.net/user/InkFox' });
		expect(sortRegistryHits(faPost, [hit], []).match).toMatchObject({
			globalId: 'g1',
			account: { site: 'FurAffinity', handle: 'InkFox' }
		});
	});

	it('treats a handle the artist gave up as a lead, not a match', () => {
		const hit = reg('g1', 'Thistle', { furAffinityUrl: FA('thistle') });
		expect(sortRegistryHits(faPost, [hit], [])).toEqual({ match: null, candidates: [hit] });
	});

	it('does not match the same handle on another site', () => {
		const hit = reg('g1', 'Inkfox', { twitterUrl: 'https://x.com/inkfox' });
		expect(sortRegistryHits(faPost, [], [hit])).toEqual({ match: null, candidates: [hit] });
	});

	it('keeps a name only when the whole name is the same', () => {
		const same = reg('g1', 'Ink Fox');
		const longer = reg('g2', 'Inkfoxington');
		expect(sortRegistryHits(faPost, [], [longer, same]).candidates).toEqual([same]);
	});

	it('keeps an artist both searches found under an unrelated name', () => {
		const hit = reg('g1', 'Inkfoxington');
		expect(sortRegistryHits(faPost, [hit], [{ ...hit }]).candidates).toHaveLength(1);
	});

	it('matches the credited account on the owner\'s own post', () => {
		const credited = { ...bskyPost, handles: ['thistle.example'], creditedDids: [OTHER_DID] };
		const owner = reg('g1', 'Owner', { blueskyUrl: BSKY(DID) });
		const artist = reg('g2', 'Thistle', { blueskyUrl: BSKY('thistle.example') });
		expect(sortRegistryHits(credited, [owner, artist], []).match?.globalId).toBe('g2');
	});
});

describe('usablePeople', () => {
	const credit = (poster: Partial<RefurrerAccount>, others: RefurrerAccount[] = []): RefurrerCredit => {
		const account = acct(poster);
		return {
			person: human([account, ...others]),
			postedBy: { site: account.site, stableId: account.stableId }
		};
	};
	const main = acct({ handle: 'maincat' });

	it('uses a person whose main or only account posted', () => {
		expect(usablePeople([credit({}, [main])], faPost)).toHaveLength(1);
		expect(usablePeople([credit({ relation: null, link: null })], faPost)).toHaveLength(1);
	});

	it('keeps a person whose alt posted, but only to find one already known', () => {
		const poster = { handle: 'afterdark', relation: 'alt' as const, link: 'declared' as const };
		expect(usablePeople([credit(poster, [main])], faPost)).toMatchObject([{ id: 'p1', knownOnly: true }]);
		expect(usablePeople([credit({}, [main])], faPost)[0].knownOnly).toBeFalsy();
	});

	it.each([
		['a shared account', { relation: 'shared' as const }],
		['an account matched by a model', { link: 'matched' as const }],
		['an alt matched by a model', { relation: 'alt' as const, link: 'matched' as const }],
		['an account nobody classified', { relation: null, link: null }]
	])('drops the person when %s posted', (_, poster) => {
		expect(usablePeople([credit({ ...poster, handle: 'afterdark' }, [main])], faPost)).toEqual([]);
	});

	it('drops the person when ReFurrer does not say who posted', () => {
		expect(usablePeople([{ person: human([main]), postedBy: null }], faPost)).toEqual([]);
	});

	it('needs no poster on e621, where ReFurrer names the artist', () => {
		expect(usablePeople([{ person: human([main]), postedBy: null }], e621Post)).toHaveLength(1);
	});
});

describe('decideIdentity', () => {
	const inkfox = human([acct(), acct({ site: 'bluesky', handle: 'inkfox.example', stableId: DID })]);

	it('imports the registry artist behind the post, or names the one already saved', () => {
		const match = { ...reg('g1', 'Inkfox'), account: null };
		expect(decide({ match })).toEqual({ kind: 'registry', artist: match, via: 'post' });
		expect(decide({ match, rows: [row(4, { globalId: 'g1' })] })).toEqual({
			kind: 'local',
			artist: { id: 4, name: 'Local 4' },
			person: null
		});
	});

	it('offers a person nobody has, with links filled from open accounts only', () => {
		const people = [
			human([
				acct({ link: 'declared' }),
				acct({ site: 'twitter', handle: 'inkfox_ad', relation: 'alt' }),
				acct({ site: 'bluesky', handle: 'studio.example', relation: 'shared' })
			])
		];
		const finding = decide({ people });
		expect(finding).toEqual({
			kind: 'new',
			person: {
				id: 'p1',
				url: 'https://refurrer.com/people/p1',
				name: 'Inkfox',
				account: { site: 'FurAffinity', handle: 'inkfox' },
				prefill: { furaffinity: 'https://www.furaffinity.net/user/inkfox' }
			}
		});
	});

	it('never names an alt anywhere in the answer', () => {
		const people = [human([acct({ handle: 'afterdark', relation: 'alt' }), acct({ link: null, handle: 'unsure' })])];
		const finding = decide({ post: e621Post, people });
		expect(finding).toMatchObject({ kind: 'new', person: { account: null, prefill: {} } });
		expect(JSON.stringify(finding)).not.toMatch(/afterdark|unsure/);
	});

	it.each([
		['their saved ReFurrer id', { refurrerPersonId: 'p1' }],
		['a main account', { blueskyUrl: BSKY('inkfox.example') }],
		['a DID link', { blueskyUrl: BSKY(DID) }]
	])('finds an artist already in the list by %s', (_, over) => {
		expect(decide({ people: [inkfox], rows: [row(1), row(2, over)] })).toMatchObject({
			kind: 'local',
			artist: { id: 2 },
			person: { id: 'p1' }
		});
	});

	it('finds an artist already in the list through their registry entry', () => {
		const hit = reg('g1', 'Inkfox', { blueskyUrl: BSKY('inkfox.example') });
		expect(decide({ people: [inkfox], personHits: [hit], rows: [row(3, { globalId: 'g1' })] })).toMatchObject({
			kind: 'local',
			artist: { id: 3 }
		});
	});

	it('takes one link in common as the same person, an alt included', () => {
		const people = [human([acct(), acct({ site: 'bluesky', handle: 'afterdark.example', relation: 'alt' })])];
		const candidates = [reg('g1', 'Inkfox', { blueskyUrl: BSKY('afterdark.example') })];
		expect(decide({ people, candidates })).toMatchObject({
			kind: 'registry',
			artist: { globalId: 'g1' },
			via: 'refurrer'
		});
	});

	it('shows another link when the one that matched is an alt, or none', () => {
		const people = [human([acct(), acct({ site: 'twitter', handle: 'afterdark', relation: 'alt' })])];
		const alt = { twitterUrl: 'https://x.com/afterdark' };
		const shown = (socials: Record<string, string>) => {
			const finding = decide({ people, candidates: [reg('g1', 'Inkfox', socials)] });
			return finding.kind === 'registry' ? finding.artist.account : finding;
		};
		expect(shown(alt)).toBeNull();
		expect(shown({ ...alt, instagramUrl: 'https://instagram.com/inkfoxgram' })).toEqual({
			site: 'Instagram',
			handle: 'inkfoxgram'
		});
	});

	it('asks when no link agrees, with the registry first', () => {
		const candidates = [reg('g1', 'Inkfox', { furAffinityUrl: FA('someoneelse') })];
		expect(decide({ people: [inkfox], candidates })).toMatchObject({
			kind: 'choose',
			why: 'mismatch',
			choices: [
				{ kind: 'registry', artist: { globalId: 'g1', account: { site: 'FurAffinity', handle: 'someoneelse' } } },
				{ kind: 'person', person: { id: 'p1' }, local: null }
			]
		});
	});

	it.each([
		['only Twitter to compare', { twitterUrl: 'https://x.com/someoneelse' }],
		['no links', {}],
		['no site in common', { instagramUrl: 'https://instagram.com/inkfox' }]
	])('says it could not compare with %s', (_, socials) => {
		const people = [human([acct(), acct({ site: 'twitter', handle: 'inkfoxart' })])];
		expect(decide({ people, candidates: [reg('g1', 'Inkfox', socials)] })).toMatchObject({
			kind: 'choose',
			why: 'incomparable'
		});
	});

	it('takes a shared account in common as no evidence either way', () => {
		const people = [human([acct(), acct({ handle: 'studio', relation: 'shared' })])];
		expect(decide({ people, candidates: [reg('g1', 'Inkfox', { furAffinityUrl: FA('studio') })] })).toMatchObject({
			kind: 'choose',
			why: 'incomparable'
		});
	});

	it('leaves out a ruled-out artist when another could still be the one', () => {
		const candidates = [reg('g1', 'Inkfox', { furAffinityUrl: FA('other') }), reg('g2', 'Inkfox')];
		const finding = decide({ people: [inkfox], candidates });
		expect(finding).toMatchObject({ kind: 'choose', why: 'incomparable' });
		expect(finding).toMatchObject({ choices: [{ artist: { globalId: 'g2' } }, { person: { id: 'p1' } }] });
		expect(finding.kind === 'choose' && finding.choices).toHaveLength(2);
	});

	it('asks which one when a post credits several people', () => {
		const thistle = human([acct({ handle: 'thistle' })], 'p2', 'Thistle');
		const wren = human([acct({ handle: 'wren' })], 'p3', 'Wren');
		const finding = decide({
			post: e621Post,
			people: [inkfox, thistle, wren],
			personHits: [reg('g2', 'Thistle', { furAffinityUrl: FA('thistle') })],
			rows: [row(8, { refurrerPersonId: 'p3' })]
		});
		expect(finding).toMatchObject({
			kind: 'choose',
			why: 'several',
			choices: [
				{ kind: 'registry', artist: { globalId: 'g2' } },
				{ kind: 'person', person: { id: 'p1' }, local: null },
				{ kind: 'person', person: { id: 'p3' }, local: { id: 8 } }
			]
		});
	});

	describe('on Bluesky, where the poster may have commissioned the piece', () => {
		it('never offers an unknown poster as a new artist', () => {
			expect(decide({ post: bskyPost, people: [inkfox] })).toEqual({ kind: 'none', similar: null });
			const differs = [reg('g1', 'Inkfox', { furAffinityUrl: FA('other') })];
			expect(decide({ post: bskyPost, people: [inkfox], candidates: differs })).toEqual({ kind: 'none', similar: null });
			expect(decide({ post: bskyPost, people: [inkfox], candidates: [reg('g1', 'Inkfox')] })).toEqual({
				kind: 'none',
				similar: 'Inkfox'
			});
		});

		it('still names one the list or the registry has', () => {
			expect(decide({ post: bskyPost, people: [inkfox], rows: [row(2, { refurrerPersonId: 'p1' })] }).kind).toBe('local');
			const personHits = [reg('g1', 'Inkfox', { furAffinityUrl: FA('inkfox') })];
			expect(decide({ post: bskyPost, people: [inkfox], personHits })).toMatchObject({ kind: 'registry', via: 'refurrer' });
		});
	});

	describe('when an alt posted the piece', () => {
		const people = [{ ...inkfox, knownOnly: true }];

		it('never offers the person as a new artist, alone or among several', () => {
			expect(decide({ people })).toEqual({ kind: 'none', similar: null });
			const differs = [reg('g1', 'Inkfox', { furAffinityUrl: FA('other') })];
			expect(decide({ people, candidates: differs })).toEqual({ kind: 'none', similar: null });
			const thistle = human([acct({ handle: 'thistle' })], 'p2', 'Thistle');
			const finding = decide({ people: [...people, thistle] });
			expect(finding.kind).toBe('choose');
			expect(JSON.stringify(finding)).not.toMatch(/inkfox/i);
		});

		it('still names the artist when the list or the registry has them', () => {
			expect(decide({ people, rows: [row(2, { furAffinityUrl: FA('inkfox') })] })).toMatchObject({
				kind: 'local',
				artist: { id: 2 }
			});
			const personHits = [reg('g1', 'Inkfox', { furAffinityUrl: FA('inkfox') })];
			expect(decide({ people, personHits })).toMatchObject({ kind: 'registry', via: 'refurrer' });
		});
	});

	describe('when only an alt ties the person to a saved artist', () => {
		const person = human([
			acct({ handle: 'maincat' }),
			acct({ site: 'bluesky', handle: 'afterdark.example', relation: 'alt' })
		], 'p1', 'Maincat');
		const rows = [row(2, { name: 'Afterdark', blueskyUrl: BSKY('afterdark.example') })];
		const saved = { id: 2, name: 'Afterdark' };

		it.each([
			['on e621', { post: e621Post, people: [person] }],
			['when an alt posted', { people: [{ ...person, knownOnly: true }] }]
		])('names the saved artist and nothing about the person, %s', (_, over) => {
			expect(decide({ ...over, rows })).toEqual({ kind: 'local', artist: saved, person: null });
		});

		it('says no more among several people', () => {
			const thistle = human([acct({ handle: 'thistle' })], 'p2', 'Thistle');
			const finding = decide({ post: e621Post, people: [person, thistle], rows });
			expect(finding).toMatchObject({ choices: [{ kind: 'local', artist: saved }, { kind: 'person', person: { id: 'p2' } }] });
			expect(JSON.stringify(finding)).not.toMatch(/maincat|p1/i);
		});

		it('names nobody but the saved artist when an alt posted, even with a main link saved', () => {
			const people = [{ ...person, knownOnly: true }];
			const main = [row(2, { name: 'Afterdark', furAffinityUrl: FA('maincat') })];
			expect(decide({ people, rows: main })).toEqual({ kind: 'local', artist: saved, person: null });
		});
	});

	// ReFurrer lists accounts in any order, and an alt can be saved as an artist of
	// its own.
	describe.each([
		['main first', false],
		['alt first', true]
	])('when both a main account and an alt match somebody, %s', (_, reversed) => {
		const accounts = [acct({ handle: 'maincat' }), acct({ handle: 'afterdark', relation: 'alt' })];
		const person = human(reversed ? [...accounts].reverse() : accounts, 'p1', 'Maincat');
		const main = { furAffinityUrl: FA('maincat') };
		const alt = { furAffinityUrl: FA('afterdark') };

		it('takes the saved artist with the main account', () => {
			const rows = [row(1, alt), row(2, main)];
			expect(decide({ post: e621Post, people: [person], rows })).toMatchObject({ kind: 'local', artist: { id: 2 } });
		});

		it('takes the registry artist with the main account', () => {
			const personHits = [reg('g1', 'Afterdark', alt), reg('g2', 'Maincat', main)];
			const people = [person];
			expect(decide({ post: e621Post, people, personHits })).toMatchObject({
				kind: 'registry',
				artist: { globalId: 'g2' }
			});
			// Also over an artist saved under the alt, who is somebody else to the owner.
			expect(decide({ post: e621Post, people, personHits, rows: [row(1, alt)] })).toMatchObject({
				kind: 'registry',
				artist: { globalId: 'g2' }
			});
			expect(decide({ post: e621Post, people, personHits, rows: [row(1, alt), row(2, { globalId: 'g2' })] })).toMatchObject({
				kind: 'local',
				artist: { id: 2 }
			});
		});

		it('falls back to the alt when no main account matches', () => {
			expect(decide({ post: e621Post, people: [person], rows: [row(1, alt)] })).toMatchObject({
				kind: 'local',
				artist: { id: 1 }
			});
			expect(decide({ post: e621Post, people: [person], personHits: [reg('g1', 'Afterdark', alt)] })).toMatchObject({
				kind: 'registry',
				artist: { globalId: 'g1' }
			});
		});
	});

	it('mentions a registry artist with the same name when nobody else is known', () => {
		expect(decide({ candidates: [reg('g1', 'Inkfox')] })).toEqual({ kind: 'none', similar: 'Inkfox' });
		expect(decide({})).toEqual({ kind: 'none', similar: null });
	});
});

// The whole way from ReFurrer's accounts to the text on screen, which must not say
// or hint whose alt an account is.
describe('what the panel says about an alt', () => {
	const maincat = human(
		[acct({ handle: 'maincat' }), acct({ handle: 'afterdark', relation: 'alt', link: 'declared' })],
		'p1',
		'Maincat'
	);
	const thistle = human([acct({ handle: 'thistle' })], 'p2', 'Thistle');
	const inRegistry = (name: string) => reg(`g-${name}`, name, { furAffinityUrl: FA(name.toLowerCase()) });
	const by = (person: RefurrerPersonRecord, poster: string): RefurrerCredit => ({
		person,
		postedBy: { site: 'furaffinity', stableId: poster }
	});
	const credited = (person: RefurrerPersonRecord): RefurrerCredit => ({ person, postedBy: null });

	/** Everything the panel shows: the outcome, the rows to pick from, the links. */
	function shown(post: IdentityRequest, credits: RefurrerCredit[], over: Partial<IdentityInputs> = {}) {
		const finding = decide({ post, people: usablePeople(credits, post), ...over });
		const credit = refurrerCreditsArtist(post.site);
		const view = identityView({
			enabled: true,
			matches: [{ ...post, distance: 0, band: 'exact', postedAt: null, rating: null, postUrl: 'https://example.com/1' }],
			localArtists: [],
			nameMatches: [],
			sourceClash: null,
			identity: { finding, registry: 'checked', refurrer: 'answered', retryAfter: null, credits: credit }
		});
		const rows =
			finding.kind === 'choose'
				? finding.choices.map((x) => [x.kind === 'person' ? x.person.name : x.artist.name, choiceMeta(x, credit)].join(' '))
				: [];
		return { text: view?.text ?? '', rows, people: view?.people.map((p) => p.name) ?? [] };
	}
	const tagged = (...handles: string[]): IdentityRequest => ({ ...e621Post, handles });
	const posted = (handle: string): IdentityRequest => ({ ...faPost, handles: [handle] });
	const matches = (name: string) => `ReFurrer's answer matches ${name}, who is in the shared registry.`;

	it('says the same of a registry artist whichever account tied them to the post', () => {
		const main = [inRegistry('Maincat')];
		const alt = [inRegistry('Afterdark')];
		for (const [post, credit, personHits, name] of [
			// The alt posted, and the registry has the main.
			[posted('afterdark'), by(maincat, 'afterdark'), main, 'Maincat'],
			// The main posted, and the registry has only the alt.
			[posted('maincat'), by(maincat, 'maincat'), alt, 'Afterdark'],
			[tagged('maincat'), credited(maincat), alt, 'Afterdark'],
			// An e621 tag that names the alt.
			[tagged('afterdark_(artist)'), credited(maincat), main, 'Maincat'],
			// No alt anywhere: the same words, or the wording would be the clue.
			[posted('maincat'), by(maincat, 'maincat'), main, 'Maincat'],
			[tagged('maincat'), credited(maincat), main, 'Maincat']
		] as const) {
			expect(shown(post, [credit], { personHits: [...personHits] })).toEqual({ text: matches(name), rows: [], people: [] });
		}
	});

	it('offers nobody when an e621 tag names an alt and the artist is unknown', () => {
		const { text, people } = shown(tagged('afterdark'), [credited(maincat)]);
		expect(text).not.toMatch(/maincat/i);
		expect(people).toEqual([]);
		expect(shown(tagged('Maincat'), [credited(maincat)]).people).toEqual(['Maincat']);
		// Both tagged: the post names the person itself.
		expect(shown(tagged('afterdark', 'maincat'), [credited(maincat)]).people).toEqual(['Maincat']);
		// Neither: ReFurrer names the artist, and no alt is on the post.
		expect(shown(tagged('conditional_dnp'), [credited(maincat)]).people).toEqual(['Maincat']);
	});

	it('reads the name in a Bluesky alt the way it reads the tag', () => {
		const accounts = [acct({ handle: 'maincat' }), acct({ site: 'bluesky', handle: 'after-dark.example', relation: 'alt' })];
		expect(shown(tagged('after_dark'), [credited(human(accounts, 'p1', 'Maincat'))]).people).toEqual([]);
	});

	it('says nothing about who they are among several people', () => {
		const rows = [row(2, { name: 'Night', furAffinityUrl: FA('afterdark') })];
		for (const [post, credits, over] of [
			[tagged('afterdark', 'thistle'), [credited(maincat), credited(thistle)], { personHits: [inRegistry('Afterdark')] }],
			[posted('afterdark'), [by(maincat, 'afterdark'), by(thistle, 'thistle')], { personHits: [inRegistry('Afterdark')] }],
			[tagged('afterdark', 'thistle'), [credited(maincat), credited(thistle)], { rows }],
			[tagged('afterdark', 'thistle'), [credited(maincat), credited(thistle)], {}]
		] as const) {
			const { text, rows: listed, people } = shown(post, [...credits], over as Partial<IdentityInputs>);
			expect(text).toBe('More than one artist could match this post. Check the post before you pick one.');
			expect(listed.join()).not.toMatch(/maincat/i);
			expect(people).toEqual(['Thistle']);
		}
	});
});

describe('personLinks', () => {
	it('searches by open accounts the first search did not cover, two at most', () => {
		const person = human([
			acct(),
			acct({ site: 'bluesky', handle: 'afterdark.example', relation: 'alt' }),
			acct({ site: 'bluesky', handle: 'inkfox.example', stableId: DID }),
			acct({ site: 'twitter', handle: 'inkfoxart' }),
			acct({ site: 'instagram', handle: 'inkfoxgram' })
		]);
		expect(personLinks(person, faPost)).toEqual([BSKY('inkfox.example'), 'https://twitter.com/inkfoxart']);
	});
});
