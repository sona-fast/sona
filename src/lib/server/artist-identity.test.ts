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

	it('asks for a FurAffinity account with and without its underscores', () => {
		const links = (handles: string[], post = faPost) => registryQueries({ ...post, handles }).links;
		expect(links(['After_Dark'])).toEqual([FA('After_Dark'), FA('afterdark')]);
		// Letter case is no other spelling, and each link is asked for once.
		expect(links(['InkFox'])).toEqual([FA('InkFox')]);
		expect(links(['After_Dark', 'afterdark'])).toEqual([FA('After_Dark'), FA('afterdark')]);
		// On Twitter that would be somebody else.
		expect(links(['After_Dark'], { ...faPost, site: 'Twitter' })).toEqual(['https://twitter.com/After_Dark']);
	});

	it('reads an e621 tag as a name, and has no profile link for the site', () => {
		expect(registryQueries({ ...e621Post, handles: ['thistle_wren_(artist)'] })).toEqual({
			links: [],
			names: ['thistle wren']
		});
	});

	it('falls back to the DID of the credited account, never the one that posted', () => {
		const { links } = registryQueries({ ...bskyPost, handles: [], creditedDids: [OTHER_DID] });
		// With its colons as they are: that's how a registry link holds a DID.
		expect(links).toEqual([BSKY(OTHER_DID)]);
		// Without a credited account, the one in the post's ID, colons kept too.
		expect(registryQueries({ ...bskyPost, handles: [] }).links).toEqual([BSKY(DID)]);
		// No DID is no link, not a link to nobody.
		expect(registryQueries({ ...bskyPost, handles: [], siteId: '' }).links).toEqual([]);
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

	it('matches a FurAffinity account under either spelling', () => {
		for (const [handle, stored] of [
			['After_Dark', 'afterdark'],
			['afterdark', 'After_Dark']
		]) {
			const hit = reg('g1', 'Night', { furAffinityUrl: FA(stored) });
			expect(sortRegistryHits({ ...faPost, handles: [handle] }, [hit], []).match?.globalId).toBe('g1');
		}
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

	describe('on e621, where only the tag says which account the post is about', () => {
		const hidden = acct({ site: 'twitter', handle: 'NightAltArt', stableId: '99', relation: 'alt' });
		const deadAlt = acct({ site: 'bluesky', handle: '', stableId: DID, relation: 'alt' });
		const known = (accounts: RefurrerAccount[], handles: string[], over: Partial<RefurrerPersonRecord> = {}) => {
			const person = { ...human([main, ...accounts], 'p1', 'Main Cat Studio'), ...over };
			const [usable] = usablePeople([{ person, postedBy: null }], { ...e621Post, handles });
			return usable.knownOnly === true;
		};

		it.each([
			['is an open account', ['maincat_(artist)'], [hidden], false],
			['is an open account, beside one that is an alt', ['nightaltart', 'maincat'], [hidden], true],
			['is an open account that reads as an alt without its underscore', ['main_cat'], [{ ...hidden, handle: 'main_cat' }], true],
			['is an alt', ['NightAltArt'], [hidden], true],
			['is an alt that also has the name', ['main_cat_studio'], [{ ...hidden, handle: 'MainCatStudio' }], true],
			['is only close to an alt', ['nightalt_(artist)'], [hidden], true],
			['is an alt whose handle no longer resolves', ['nightalt'], [deadAlt], true],
			['is the name', ['main_cat_studio_(artist)'], [hidden], false],
			['is missing', [], [hidden], true],
			['is missing, and a shared account could be behind it', [], [{ ...hidden, relation: 'shared' as const }], true],
			['matches nothing, and every account is open', ['nightalt'], [acct({ site: 'twitter', handle: 'mc' })], false],
			['is missing, and every account is open', [], [], false]
		])('when the tag %s', (_, handles, accounts, knownOnly) => {
			expect(known(accounts, handles)).toBe(knownOnly);
		});

		it('never offers the main account for a tag that could be the alt', () => {
			// On Twitter, inkfox and ink_fox are two accounts, and the tag ink_fox reads as either.
			const person = human([
				acct({ site: 'twitter', handle: 'inkfox', stableId: '1' }),
				acct({ site: 'twitter', handle: 'ink_fox', stableId: '2', relation: 'alt' })
			]);
			const post = { ...e621Post, handles: ['ink_fox'] };
			expect(decide({ post, people: usablePeople([{ person, postedBy: null }], post) })).toEqual({
				kind: 'none',
				similar: null
			});
		});

		it('counts an account Sona could not read as one that is not open', () => {
			expect(known([], ['nightalt'], { sole: false, unread: true })).toBe(true);
			expect(known([], ['maincat'], { sole: false, unread: true })).toBe(false);
		});
	});
});

describe('decideIdentity', () => {
	const inkfox = human([acct(), acct({ site: 'bluesky', handle: 'inkfox.example', stableId: DID })]);

	it('imports the registry artist behind the post, or names the one already saved', () => {
		const match = { ...reg('g1', 'Inkfox'), account: null };
		expect(decide({ match })).toEqual({ kind: 'registry', artist: match, via: 'post' });
		expect(decide({ match, rows: [row(4, { globalId: 'g1' })] })).toEqual({
			kind: 'local',
			artist: { id: 4, name: 'Local 4' }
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
		expect(decide({ people: [inkfox], rows: [row(1), row(2, over)] })).toEqual({
			kind: 'local',
			artist: { id: 2, name: 'Local 2' }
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

	it("shows the registry's own first link that holds a handle", () => {
		const people = [human([acct()])];
		const shown = (socials: Record<string, string>) => {
			const finding = decide({ people, personHits: [reg('g1', 'Inkfox', { furAffinityUrl: FA('inkfox'), ...socials })] });
			return finding.kind === 'registry' ? finding.artist.account : finding;
		};
		expect(shown({})).toEqual({ site: 'FurAffinity', handle: 'inkfox' });
		expect(shown({ twitterUrl: 'https://x.com/inkfoxart' })).toEqual({ site: 'Twitter', handle: 'inkfoxart' });
		expect(shown({ twitterUrl: 'https://x.com/' })).toEqual({ site: 'FurAffinity', handle: 'inkfox' });
	});

	it('fills in every open account the forms have a field for', () => {
		const finding = decide({
			people: [
				human([
					acct({ site: 'twitter', handle: 'inkfoxart', stableId: '99' }),
					acct({ site: 'bluesky', handle: 'inkfox.example', stableId: DID }),
					acct()
				])
			]
		});
		expect(finding.kind === 'new' && finding.person.prefill).toEqual({
			furaffinity: 'https://www.furaffinity.net/user/inkfox',
			bluesky: BSKY('inkfox.example'),
			twitter: 'https://twitter.com/inkfoxart'
		});
	});

	it('asks when no link agrees, with the registry first', () => {
		const candidates = [reg('g1', 'Inkfox', { furAffinityUrl: FA('someoneelse') })];
		expect(decide({ people: [inkfox], candidates })).toMatchObject({
			kind: 'choose',
			why: 'mismatch',
			choices: [
				{ kind: 'registry', artist: { globalId: 'g1', account: { site: 'FurAffinity', handle: 'someoneelse' } } },
				{ kind: 'person', person: { id: 'p1' } }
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
				{ kind: 'person', person: { id: 'p1' } },
				{ kind: 'local', artist: { id: 8 } }
			]
		});
	});

	describe('a registry artist found by name when a post credits several new people', () => {
		const thistle = human([acct({ handle: 'thistle' })], 'p2', 'Thistle');
		const listed = (candidates: RegResult[], people = [inkfox, thistle]) => {
			const finding = decide({ post: e621Post, people, candidates });
			if (finding.kind !== 'choose') return finding;
			return [finding.why, ...finding.choices.map((x) => (x.kind === 'registry' ? x.artist.globalId : x.kind === 'person' && x.person.id))];
		};
		const nameOnly = reg('g1', 'Inkfox', { instagramUrl: 'https://instagram.com/inkfox' });
		const differs = reg('g2', 'Inkfox', { furAffinityUrl: FA('someoneelse') });

		it('is listed first, unless a link rules them out for everybody', () => {
			expect(listed([nameOnly])).toEqual(['several', 'g1', 'p1', 'p2']);
			expect(listed([differs, nameOnly])).toEqual(['several', 'g1', 'p1', 'p2']);
			// With nobody better, as for one person.
			expect(listed([differs])).toEqual(['several', 'g2', 'p1', 'p2']);
		});

		it('stays when one of the people could be them', () => {
			const twitterOnly = human([acct({ site: 'twitter', handle: 'thistle' })], 'p2', 'Thistle');
			expect(listed([differs, nameOnly], [inkfox, twitterOnly])).toEqual(['several', 'g2', 'g1', 'p1', 'p2']);
		});

		it('is not listed when everybody is already known', () => {
			const rows = [row(1, { refurrerPersonId: 'p1' }), row(2, { refurrerPersonId: 'p2' })];
			expect(decide({ post: e621Post, people: [inkfox, thistle], candidates: [nameOnly], rows })).toMatchObject({
				why: 'several',
				choices: [{ artist: { id: 1 } }, { artist: { id: 2 } }]
			});
		});
	});

	describe('on Bluesky, where the poster may have commissioned the piece', () => {
		it('never offers an unknown poster as a new artist', () => {
			expect(decide({ post: bskyPost, people: [inkfox] })).toEqual({ kind: 'none', similar: null });
			// The same as for a poster nobody names, whatever the artist's links say.
			for (const links of [{}, { furAffinityUrl: FA('other') }] as Record<string, string>[]) {
				const candidates = [reg('g1', 'Inkfox', links)];
				expect(decide({ post: bskyPost, people: [inkfox], candidates })).toEqual(decide({ post: bskyPost, candidates }));
				expect(decide({ post: bskyPost, candidates })).toEqual({ kind: 'none', similar: 'Inkfox' });
			}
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
			expect(decide({ people, candidates: differs })).toEqual({ kind: 'none', similar: 'Inkfox' });
			const thistle = human([acct({ handle: 'thistle' })], 'p2', 'Thistle');
			const finding = decide({ people: [...people, thistle] });
			expect(finding).toMatchObject({ kind: 'new', person: { id: 'p2' } });
			expect(finding).toEqual(decide({ people: [thistle] }));
			// Two of them are still nobody.
			const both = [...people, { ...thistle, knownOnly: true }];
			expect(decide({ people: both, candidates: differs })).toEqual({ kind: 'none', similar: 'Inkfox' });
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
			expect(decide({ ...over, rows })).toEqual({ kind: 'local', artist: saved });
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
			expect(decide({ people, rows: main })).toEqual({ kind: 'local', artist: saved });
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

	// POST /api/artists links an import to a saved artist the registry doesn't know
	// yet, renames them, and replaces their links.
	describe('when the registry artist is saved here without being linked', () => {
		const other = { twitterUrl: 'https://x.com/inkfox_art' };
		const hit = reg('g1', 'Inkfox', { furAffinityUrl: FA('inkfox'), ...other });
		const ink = row(5, { name: 'Ink', twitterUrl: 'https://twitter.com/Inkfox_Art', ledgerPrivate: true });
		const local = { kind: 'local', artist: { id: 5, name: 'Ink' } };

		it('uses them, however the registry artist was found', () => {
			expect(decide({ match: { ...hit, account: null }, rows: [ink] })).toEqual(local);
			expect(decide({ people: [inkfox], personHits: [hit], rows: [ink] })).toEqual(local);
		});

		it('leaves alone somebody linked to another registry artist, and prefers the linked one', () => {
			const linked = row(6, { name: 'Fox', globalId: 'g1' });
			expect(decide({ match: { ...hit, account: null }, rows: [ink, linked] })).toEqual({
				kind: 'local',
				artist: { id: 6, name: 'Fox' }
			});
			const elsewhere = { ...ink, globalId: 'g9' };
			expect(decide({ match: { ...hit, account: null }, rows: [elsewhere] }).kind).toBe('registry');
		});

		it('lists them once in "Which one?"', () => {
			const candidates = [
				reg('g1', 'Inkfox', { furAffinityUrl: FA('someoneelse'), ...other }),
				reg('g2', 'Inkfox', { furAffinityUrl: FA('another'), ...other }),
				reg('g3', 'Inkfox', { furAffinityUrl: FA('third') })
			];
			const finding = decide({ people: [inkfox], candidates, rows: [ink] });
			expect(finding).toMatchObject({
				why: 'mismatch',
				choices: [{ kind: 'registry', artist: { globalId: 'g3' } }, local, { kind: 'person' }]
			});
			// With no registry artist left to name, nothing is said about one.
			expect(decide({ people: [inkfox], candidates: candidates.slice(0, 2), rows: [ink] })).toMatchObject({
				why: 'several',
				choices: [local, { kind: 'person' }]
			});
		});

		it('is the answer when every person a post credits is that one artist', () => {
			const thistle = human([acct({ handle: 'thistle' })], 'p2', 'Thistle');
			const personHits = [hit, reg('g2', 'Thistle', { furAffinityUrl: FA('thistle'), ...other })];
			expect(decide({ post: e621Post, people: [inkfox, thistle], personHits, rows: [ink] })).toEqual(local);
			const shared = reg('g1', 'Inkfox', { furAffinityUrl: FA('thistle'), blueskyUrl: BSKY('inkfox.example') });
			expect(decide({ post: e621Post, people: [inkfox, thistle], personHits: [shared] })).toMatchObject({
				kind: 'registry',
				artist: { globalId: 'g1' },
				via: 'refurrer'
			});
		});
	});

	describe('when a saved artist has the name of the person ReFurrer found', () => {
		const wren = human([acct({ handle: 'thistlewren' })], 'p1', 'Thistle Wren');
		const saved = row(7, { name: 'thistle-wren', telegramUrl: 'https://t.me/thistle' });
		const local = { kind: 'local', artist: { id: 7, name: 'thistle-wren' } };
		const fresh = { kind: 'person', person: { id: 'p1' } };

		it('asks which one, the saved artist first', () => {
			const finding = decide({ people: [wren], rows: [row(1), saved] });
			expect(finding).toMatchObject({ kind: 'choose', why: 'same_name', choices: [local, fresh] });
			expect(finding.kind === 'choose' && finding.choices).toHaveLength(2);
		});

		it('needs the whole name, and a name with a letter in it', () => {
			expect(decide({ people: [wren], rows: [row(7, { name: 'Thistle' })] }).kind).toBe('new');
			const symbols = human([acct({ handle: 'heart' })], 'p1', '♡♡');
			expect(decide({ people: [symbols], rows: [row(7, { name: '★' })] }).kind).toBe('new');
		});

		it('adds the saved artist to the other lists too, once', () => {
			const candidate = reg('g1', 'Thistle Wren', { furAffinityUrl: FA('someoneelse') });
			expect(decide({ people: [wren], candidates: [candidate], rows: [saved] })).toMatchObject({
				why: 'mismatch',
				choices: [{ kind: 'registry' }, local, fresh]
			});
			// The candidate is that same saved artist.
			expect(decide({ people: [wren], candidates: [candidate], rows: [{ ...saved, globalId: 'g1' }] })).toMatchObject({
				why: 'same_name',
				choices: [local, fresh]
			});
			const thistle = human([acct({ handle: 'thistle' })], 'p2', 'Thistle');
			const finding = decide({ post: e621Post, people: [thistle, wren], rows: [saved] });
			expect(finding).toMatchObject({
				why: 'several',
				choices: [{ kind: 'person', person: { id: 'p2' } }, local, fresh]
			});
		});

		it('says nothing about the name when the person is not offered', () => {
			expect(decide({ people: [{ ...wren, knownOnly: true }], rows: [saved] })).toEqual({ kind: 'none', similar: null });
			expect(decide({ post: bskyPost, people: [wren], rows: [saved] })).toEqual({ kind: 'none', similar: null });
			const thistle = human([acct({ handle: 'thistle' })], 'p2', 'Thistle');
			const finding = decide({ post: e621Post, people: [thistle, { ...wren, knownOnly: true }], rows: [saved] });
			expect(finding).toEqual(decide({ post: e621Post, people: [thistle], rows: [saved] }));
			expect(finding).toMatchObject({ kind: 'new', person: { id: 'p2' } });
		});
	});

	it('mentions a registry artist with the same name when nobody else is known', () => {
		expect(decide({ candidates: [reg('g1', 'Inkfox')] })).toEqual({ kind: 'none', similar: 'Inkfox' });
		expect(decide({})).toEqual({ kind: 'none', similar: null });
	});
});

/** The whole way from ReFurrer's accounts to the browser: the answer it is sent, and
 * everything the panel then shows. */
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
	return { finding, text: view?.text ?? '', rows, people: view?.people.map((p) => p.name) ?? [] };
}
const by = (person: RefurrerPersonRecord, poster: string): RefurrerCredit => ({
	person,
	postedBy: { site: 'furaffinity', stableId: poster }
});
const credited = (person: RefurrerPersonRecord): RefurrerCredit => ({ person, postedBy: null });
const tagged = (...handles: string[]): IdentityRequest => ({ ...e621Post, handles });
const posted = (handle: string): IdentityRequest => ({ ...faPost, handles: [handle] });

// Only what ReFurrer calls the account differs between two runs of a scenario, so a
// difference in what comes out would tell the owner which kind it is.
describe('the answer is the same whichever account made the tie', () => {
	const MAIN = { relation: 'main', link: 'confirmed' } as const;
	const ALT = { relation: 'alt', link: 'declared' } as const;
	const MATCHED = { relation: 'main', link: 'matched' } as const;
	const SHARED = { relation: 'shared', link: 'confirmed' } as const;
	type Kind = Pick<RefurrerAccount, 'relation' | 'link'>;

	const thistle = human([acct({ handle: 'thistle' })], 'p2', 'Thistle');
	/** Whose own account is `maincat`, and `nightowl` is whatever `kind` says. */
	const person = (kind: Kind) => human([acct({ handle: 'maincat' }), acct({ handle: 'nightowl', ...kind })], 'p1', 'Maincat');
	const saved = (handle: string) => ({ rows: [row(2, { name: 'Moss', furAffinityUrl: FA(handle) })] });
	const inRegistry = (handle: string) => ({ personHits: [reg('g1', 'Moss', { furAffinityUrl: FA(handle) })] });

	it.each<[string, Kind[], (kind: Kind) => ReturnType<typeof shown>, string]>([
		[
			'saved, and the account that posted made it',
			[MAIN, ALT],
			(kind) => shown(posted('nightowl'), [by(person(kind), 'nightowl')], saved('maincat')),
			"ReFurrer's answer matches Moss, who is in your artist list."
		],
		[
			'saved, and the e621 tag made it',
			[MAIN, ALT, MATCHED],
			(kind) => shown(tagged('nightowl'), [credited(person(kind))], saved('maincat')),
			"ReFurrer's answer matches Moss, who is in your artist list."
		],
		[
			'saved, and their link made it',
			[MAIN, ALT],
			(kind) => shown(posted('maincat'), [by(person(kind), 'maincat')], saved('nightowl')),
			"ReFurrer's answer matches Moss, who is in your artist list."
		],
		[
			'in the registry, and the account that posted made it',
			[MAIN, ALT],
			(kind) => shown(posted('nightowl'), [by(person(kind), 'nightowl')], inRegistry('maincat')),
			"ReFurrer's answer matches Moss, who is in the shared registry."
		],
		[
			'in the registry, and the e621 tag made it',
			[MAIN, ALT, MATCHED],
			(kind) => shown(tagged('nightowl'), [credited(person(kind))], inRegistry('maincat')),
			"ReFurrer's answer matches Moss, who is in the shared registry."
		],
		[
			'in the registry, and their link made it',
			[MAIN, ALT],
			(kind) => shown(posted('maincat'), [by(person(kind), 'maincat')], inRegistry('nightowl')),
			"ReFurrer's answer matches Moss, who is in the shared registry."
		],
		[
			'saved, among several people',
			[MAIN, ALT, MATCHED],
			(kind) => shown(tagged('nightowl', 'thistle'), [credited(person(kind)), credited(thistle)], saved('maincat')),
			'More than one artist could match this post. Check the post before you pick one.'
		],
		[
			'saved, among several people, and their link made it',
			[MAIN, ALT],
			(kind) => shown(tagged('maincat', 'thistle'), [credited(person(kind)), credited(thistle)], saved('nightowl')),
			'More than one artist could match this post. Check the post before you pick one.'
		],
		[
			'in the registry, among several people',
			[MAIN, ALT],
			(kind) => shown(tagged('maincat', 'thistle'), [credited(person(kind)), credited(thistle)], inRegistry('nightowl')),
			'More than one artist could match this post. Check the post before you pick one.'
		]
	])('%s', (_, kinds, run, text) => {
		const [first, ...rest] = kinds.map(run);
		expect(first.text).toBe(text);
		expect(first.finding.kind).not.toBe('none');
		for (const other of rest) expect(other).toEqual(first);
	});

	// A main or an alt would settle these. The rest is an account ReFurrer doesn't tie
	// to the person alone, and it has to read like an account it doesn't list at all.
	const bluesky = { site: 'bluesky', handle: 'maincat.example', stableId: DID };
	it.each<[string, RefurrerAccount[], Record<string, string>, Partial<RefurrerAccount>, Kind[], string]>([
		[
			'mismatch',
			[acct({ handle: 'maincat' })],
			{ furAffinityUrl: FA('nightowl') },
			{ handle: 'nightowl' },
			[MATCHED, SHARED],
			'Maincat in the shared registry could match this post, but none of their links is a confirmed main account of the artist ReFurrer credits. Check the post before you pick one.'
		],
		[
			'incomparable',
			[acct({ handle: 'maincat' })],
			{ blueskyUrl: BSKY('somebody.example') },
			bluesky,
			[ALT, MATCHED, SHARED],
			"Maincat in the shared registry could match this post. Sona couldn't compare this registry artist with the one ReFurrer credits. Check the post before you pick one."
		]
	])('no link in common: %s', (why, open, socials, extra, kinds, text) => {
		const candidates = [reg('g1', 'Maincat', { ...socials, twitterUrl: 'https://x.com/maincat_art' })];
		const run = (accounts: RefurrerAccount[]) =>
			shown(tagged('maincat'), [credited(human([...open, ...accounts], 'p1', 'Main Cat'))], { candidates });
		const without = run([]);
		expect(without.finding).toMatchObject({ kind: 'choose', why });
		expect(without.text).toBe(text);
		expect(without.rows[0]).toBe('Maincat Shared registry · maincat_art on Twitter');
		for (const kind of kinds) expect(run([acct({ ...extra, ...kind })])).toEqual(without);
	});
});

describe('what the panel says about an alt', () => {
	const maincat = human(
		[acct({ handle: 'maincat' }), acct({ handle: 'afterdark', relation: 'alt', link: 'declared' })],
		'p1',
		'Maincat'
	);
	const thistle = human([acct({ handle: 'thistle' })], 'p2', 'Thistle');
	const inRegistry = (name: string) => reg(`g-${name}`, name, { furAffinityUrl: FA(name.toLowerCase()) });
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
			expect(shown(post, [credit], { personHits: [...personHits] })).toMatchObject({ text: matches(name), rows: [], people: [] });
		}
	});

	it('offers nobody when an e621 tag names an alt and the artist is unknown', () => {
		const { text, people } = shown(tagged('afterdark'), [credited(maincat)]);
		expect(text).not.toMatch(/maincat/i);
		expect(people).toEqual([]);
		expect(shown(tagged('Maincat'), [credited(maincat)]).people).toEqual(['Maincat']);
		// Both tagged: the post may still be the alt's, so the main isn't offered for it.
		expect(shown(tagged('afterdark', 'maincat'), [credited(maincat)]).people).toEqual([]);
		// Neither, so the tag could be an alt under a spelling Sona doesn't have.
		for (const post of [tagged('conditional_dnp'), tagged()]) {
			expect(shown(post, [credited(maincat)])).toEqual({
				finding: { kind: 'none', similar: null },
				text: 'Neither the shared registry nor ReFurrer has an artist Sona can suggest for this post.',
				rows: [],
				people: []
			});
		}
	});

	it.each([
		['main first', [0, 1]],
		['alt first', [1, 0]]
	])('offers nobody when an alt posted the piece, %s', (_, order) => {
		const person = { ...maincat, accounts: order.map((i) => maincat.accounts[i]) };
		const answer = shown(posted('afterdark'), [by(person, 'afterdark')]);
		expect(answer.finding).toEqual({ kind: 'none', similar: null });
		expect(JSON.stringify(answer)).not.toMatch(/maincat/i);
		// The same person, when their main did.
		expect(shown(posted('maincat'), [by(person, 'maincat')]).people).toEqual(['Maincat']);
	});

	it('reads the name in a Bluesky alt the way it reads the tag', () => {
		const accounts = [acct({ handle: 'maincat' }), acct({ site: 'bluesky', handle: 'after-dark.example', relation: 'alt' })];
		// Named like the tag, so only the account can say it's an alt.
		expect(shown(tagged('after_dark'), [credited(human(accounts, 'p1', 'After Dark'))]).people).toEqual([]);
	});

	it('says nothing about who they are among several people', () => {
		const rows = [row(2, { name: 'Night', furAffinityUrl: FA('afterdark') })];
		for (const [post, credits, over] of [
			[tagged('afterdark', 'thistle'), [credited(maincat), credited(thistle)], { personHits: [inRegistry('Afterdark')] }],
			[posted('afterdark'), [by(maincat, 'afterdark'), by(thistle, 'thistle')], { personHits: [inRegistry('Afterdark')] }],
			[tagged('afterdark', 'thistle'), [credited(maincat), credited(thistle)], { rows }]
		] as const) {
			const { text, rows: listed, people } = shown(post, [...credits], over as Partial<IdentityInputs>);
			expect(text).toBe('More than one artist could match this post. Check the post before you pick one.');
			expect(listed.join()).not.toMatch(/maincat/i);
			expect(people).toEqual(['Thistle']);
		}
		// With nobody else to list, it's the answer for the other one alone.
		const post = tagged('afterdark', 'thistle');
		expect(shown(post, [credited(maincat), credited(thistle)])).toEqual(shown(post, [credited(thistle)]));
	});
});

describe('personLinks', () => {
	it('searches by open accounts the first search did not cover, three at most', () => {
		const person = human([
			acct(),
			acct({ site: 'bluesky', handle: 'afterdark.example', relation: 'alt' }),
			acct({ site: 'bluesky', handle: 'inkfox.example', stableId: DID }),
			acct({ site: 'twitter', handle: 'inkfoxart' }),
			acct({ site: 'instagram', handle: 'inkfoxgram' }),
			acct({ site: 'telegram', handle: 'inkfoxgram' })
		]);
		expect(personLinks(person, faPost, [])).toEqual([
			BSKY('inkfox.example'),
			'https://twitter.com/inkfoxart',
			'https://www.instagram.com/inkfoxgram'
		]);
	});

	describe('when FurAffinity shows a name its links spell another way', () => {
		const link = 'https://www.furaffinity.net/user/thistlewren';
		const shownAs = 'https://www.furaffinity.net/user/Thistle_Wren';
		const wren = acct({ handle: 'Thistle_Wren', stableId: 'thistlewren' });
		const bluesky = acct({ site: 'bluesky', handle: 'wren.example', stableId: DID });
		const twitter = acct({ site: 'twitter', handle: 'wrenarts' });

		it('searches by both, and counts accounts rather than links', () => {
			const instagram = acct({ site: 'instagram', handle: 'wrengram' });
			const three = [link, shownAs, BSKY('wren.example'), 'https://twitter.com/wrenarts'];
			expect(personLinks(human([wren, bluesky]), e621Post, [])).toEqual(three.slice(0, 3));
			expect(personLinks(human([wren, bluesky, twitter]), e621Post, [])).toEqual(three);
			expect(personLinks(human([wren, bluesky, twitter, instagram]), e621Post, [])).toEqual(three);
			// Last of the three, it still brings both.
			expect(personLinks(human([bluesky, twitter, wren, instagram]), e621Post, [])).toEqual([...three.slice(2), link, shownAs]);
		});

		it('leaves out whatever the first search sent', () => {
			expect(personLinks(human([wren]), { ...faPost, handles: ['Thistle_Wren'] }, [])).toEqual([]);
			expect(personLinks(human([wren]), { ...faPost, handles: ['thistlewren'] }, [])).toEqual([shownAs]);
		});

		it('takes no place from another site for the spelling the first search could not know', () => {
			const instagram = acct({ site: 'instagram', handle: 'wrengram' });
			expect(personLinks(human([wren, bluesky, twitter, instagram]), { ...faPost, handles: ['thistlewren'] }, [])).toEqual([
				shownAs,
				BSKY('wren.example'),
				'https://twitter.com/wrenarts',
				'https://www.instagram.com/wrengram'
			]);
		});

		it('searches for nobody the site has under the other spelling', () => {
			expect(personLinks(human([wren, bluesky]), e621Post, [row(1, { furAffinityUrl: shownAs })])).toEqual([]);
			expect(personLinks(human([{ ...wren, stableId: 'Thistle_Wren' }, bluesky]), e621Post, [row(1, { furAffinityUrl: link })])).toEqual([]);
		});

		it('does not count letter case as another spelling', () => {
			expect(personLinks(human([acct({ handle: 'InkFox', stableId: 'inkfox' })]), e621Post, [])).toEqual([
				'https://www.furaffinity.net/user/inkfox'
			]);
		});

		it('fills in the link and shows the name', () => {
			expect(decide({ people: [human([wren])] })).toMatchObject({
				kind: 'new',
				person: { account: { site: 'FurAffinity', handle: 'Thistle_Wren' }, prefill: { furaffinity: link } }
			});
			// Another site's ID isn't a name its links use.
			const numbered = human([acct({ site: 'twitter', handle: 'wrenarts', stableId: '99' })]);
			expect(decide({ people: [numbered] })).toMatchObject({ person: { prefill: { twitter: 'https://twitter.com/wrenarts' } } });
			// Nor is an ID no link can hold.
			expect(decide({ people: [human([acct({ handle: 'inkfox', stableId: 'not a name' })])] })).toMatchObject({
				person: { prefill: { furaffinity: 'https://www.furaffinity.net/user/inkfox' } }
			});
		});
	});

	// The registry stores and matches a Bluesky link written with the DID.
	it('searches by the DID for an open Bluesky account whose handle did not resolve', () => {
		const unresolved = acct({ site: 'bluesky', handle: '', stableId: DID });
		expect(personLinks(human([acct({ handle: 'wren' }), unresolved]), e621Post, [])).toEqual([
			FA('wren').replace(/\/$/, ''),
			BSKY(DID)
		]);
		// A resolved handle is still the one searched for.
		expect(personLinks(human([acct({ site: 'bluesky', handle: 'wren.example', stableId: DID })]), e621Post, [])).toEqual([
			BSKY('wren.example')
		]);
		// Not twice, when the first search sent the post's DID.
		expect(personLinks(human([unresolved]), { ...bskyPost, handles: [] }, [])).toEqual([]);
		// The dialog isn't filled with it: the owner sees no handle to check it by.
		const offered = decide({ people: [human([unresolved])] });
		expect(offered.kind === 'new' && offered.person.prefill).toEqual({});
	});

	it('searches for nobody the site already has', () => {
		const person = human([
			acct(),
			acct({ site: 'twitter', handle: 'inkfoxart' }),
			acct({ handle: 'afterdark', relation: 'alt' })
		]);
		const twitter = ['https://twitter.com/inkfoxart'];
		expect(personLinks(person, faPost, [row(1, { refurrerPersonId: 'p1' })])).toEqual([]);
		expect(personLinks(person, faPost, [row(1, { twitterUrl: 'https://x.com/InkfoxArt' })])).toEqual([]);
		// The registry can still have them under their main account.
		expect(personLinks(person, faPost, [row(1, { furAffinityUrl: FA('afterdark') })])).toEqual(twitter);
		expect(personLinks(person, faPost, [row(1, { refurrerPersonId: 'p2' })])).toEqual(twitter);
	});
});
