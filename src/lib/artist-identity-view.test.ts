import { describe, expect, it } from 'vitest';
import type { IdentityAnswer, IdentityFinding, RefurrerPerson, RegistryCandidate } from './artist-identity';
import { choiceMeta, filledSites, identityView, refurrerGuessLine, savedOverLine, stillThatPerson } from './artist-identity-view';
import type { LookupMatch, LookupResponse } from './artist-lookup';

const PERSON: RefurrerPerson = {
	id: 'p1nkf0x',
	url: 'https://refurrer.com/people/p1nkf0x',
	name: 'Inkfox',
	account: { site: 'FurAffinity', handle: 'inkfox' },
	prefill: { furaffinity: 'https://www.furaffinity.net/user/inkfox/', bluesky: 'inkfox.example' }
};
const ARTIST: RegistryCandidate = {
	globalId: 'g-1',
	name: 'Inkfoxart',
	version: 1,
	avatarUrl: null,
	socials: {},
	account: { site: 'FurAffinity', handle: 'inkfox_art' }
};
const LOCAL = { id: 4, name: 'Inkfox' };
const NONE: IdentityFinding = { kind: 'none', similar: null };

function result(
	finding: IdentityFinding,
	over: Partial<IdentityAnswer> = {},
	match: Partial<LookupMatch> = {}
): LookupResponse {
	return {
		enabled: true,
		matches: [
			{
				site: 'e621',
				siteId: '4100244',
				handles: ['inkfoxart'],
				distance: 0,
				band: 'exact',
				postedAt: null,
				rating: null,
				postUrl: 'https://e621.net/posts/4100244',
				...match
			}
		],
		localArtists: [],
		nameMatches: [],
		sourceClash: null,
		identity: { finding, registry: 'checked', refurrer: 'answered', retryAfter: null, credits: true, ...over }
	};
}

const FA = { site: 'FurAffinity' } as const;
const BLUESKY: Partial<LookupMatch> = { site: 'Bluesky', handles: ['poster.example'] };
const poster = { credits: false };

describe('identityView: the approved cards', () => {
	it('ac: a registry artist found by the account', () => {
		const view = identityView(
			result({ kind: 'registry', artist: { ...ARTIST, name: 'Inkfox' }, via: 'post' }, { refurrer: 'not_asked', ...poster }, FA)
		);
		expect(view?.text).toBe('Inkfox is in the shared registry with this FurAffinity account.');
		expect(view).toMatchObject({ notices: [], retry: false, settings: false });
	});

	it('u: a new artist', () => {
		const view = identityView(result({ kind: 'new', person: PERSON }));
		expect(view?.text).toBe(
			"The shared registry couldn't confirm who inkfoxart is, so Sona asked ReFurrer. ReFurrer credits this post to Inkfox, who isn't in your artist list yet."
		);
		expect(view?.people).toEqual([PERSON]);
	});

	it('t: an artist already in the list', () => {
		for (const over of [{}, poster, { registry: 'failed' }] as const) {
			const view = identityView(result({ kind: 'local', artist: LOCAL }, over));
			expect(view?.text).toBe("ReFurrer's answer matches Inkfox, who is in your artist list.");
			expect(view?.people).toEqual([]);
		}
	});

	it('ad: a registry artist with no link in common', () => {
		const view = identityView(
			result({
				kind: 'choose',
				why: 'mismatch',
				choices: [
					{ kind: 'registry', artist: ARTIST },
					{ kind: 'person', person: PERSON }
				]
			})
		);
		expect(view?.text).toBe(
			'Inkfoxart in the shared registry could match this post, but none of their links is a confirmed main account of the artist ReFurrer credits. Check the post before you pick one.'
		);
	});

	it('v: neither service knows', () => {
		expect(identityView(result(NONE))?.text).toBe(
			'Neither the shared registry nor ReFurrer has an artist Sona can suggest for this post.'
		);
	});

	it("w: ReFurrer didn't answer", () => {
		const view = identityView(result(NONE, { refurrer: 'unavailable' }, { handles: ['thistle'] }));
		expect(view?.text).toBe('The shared registry has no match for thistle.');
		expect(view?.notices).toEqual([
			{ lead: "ReFurrer didn't answer, so Sona couldn't find out who drew this.", rest: '' }
		]);
		expect(view?.retry).toBe(true);
	});
});

describe('identityView: what it may say', () => {
	it('is null where nothing changes from today', () => {
		expect(identityView({ ...result(NONE), identity: undefined })).toBeNull();
		// Neither service connected.
		expect(identityView(result(NONE, { registry: 'off', refurrer: 'off' }))).toBeNull();
		// The operator has created or imported the artist since.
		const added = { ...result({ kind: 'new', person: PERSON }), localArtists: [{ matchIndex: 0, artists: [LOCAL] }] };
		expect(identityView(added)).toBeNull();
	});

	it('never says "credits" for a site where ReFurrer names the poster', () => {
		const choices = [
			{ kind: 'registry', artist: ARTIST } as const,
			{ kind: 'person', person: PERSON } as const
		];
		const findings: IdentityFinding[] = [
			{ kind: 'registry', artist: ARTIST, via: 'refurrer' },
			{ kind: 'local', artist: LOCAL },
			{ kind: 'new', person: PERSON },
			{ kind: 'choose', choices, why: 'mismatch' },
			{ kind: 'choose', choices, why: 'incomparable' },
			{ kind: 'choose', choices: [...choices.slice(0, 1), ...choices], why: 'incomparable' },
			{ kind: 'choose', choices: [{ kind: 'local', artist: LOCAL }, choices[1]], why: 'several' },
			{ kind: 'choose', choices: [{ kind: 'local', artist: LOCAL }, choices[1]], why: 'same_name' },
			NONE
		];
		for (const finding of findings) {
			for (const refurrer of ['answered', 'unavailable'] as const) {
				const view = identityView(result(finding, { ...poster, refurrer }, FA));
				const said = [view?.text, ...(view?.notices.map((n) => n.lead) ?? [])].join(' ');
				expect(said).not.toMatch(/credits|names an artist|who drew/);
				expect(said.length).toBeGreaterThan(1);
			}
			expect(choiceMeta(choices[1], false)).not.toContain('credits');
		}
	});

	it("doesn't say the registry has no match when it didn't answer or isn't connected", () => {
		for (const registry of ['off', 'failed'] as const) {
			for (const finding of [NONE, { kind: 'new', person: PERSON } as const]) {
				const view = identityView(result(finding, { registry }));
				expect(view?.text).not.toContain('no match');
				expect(view?.text).not.toContain("couldn't confirm who");
				expect(view?.text).not.toContain('Neither');
				expect(view?.text).toContain('ReFurrer');
			}
		}
		const failed = identityView(result(NONE, { registry: 'failed', refurrer: 'off' }));
		expect(failed).toMatchObject({ text: '', retry: true });
		expect(failed?.notices[0].lead).toContain("Sona couldn't finish searching the shared registry");
	});

	it('says the registry answered in part when it failed but still named someone', () => {
		for (const finding of [
			{ kind: 'none', similar: 'Inkfoxart' },
			{ kind: 'choose', why: 'incomparable', choices: [{ kind: 'registry', artist: ARTIST }] }
		] satisfies IdentityFinding[]) {
			const view = identityView(result(finding, { registry: 'failed' }));
			expect(view?.notices.map((n) => n.lead)).toEqual([
				"The shared registry didn't answer every search, so it may have a closer match."
			]);
			expect(view?.text).toContain('Inkfoxart');
			expect(view?.retry).toBe(true);
		}
		// A person ReFurrer named can still turn out to be in the registry.
		expect(identityView(result({ kind: 'new', person: PERSON }, { registry: 'failed' }))?.retry).toBe(true);
	});

	it("doesn't say ReFurrer was checked for the operator's own post", () => {
		const own = { ...BLUESKY, creditedDids: ['did:plc:a'] };
		const view = identityView(result(NONE, { refurrer: 'not_asked', credits: false }, own));
		expect(view?.text).toBe('The shared registry has no match for poster.example.');
		expect(view?.notices).toEqual([]);
	});

	it('never mentions ReFurrer to a site without a key', () => {
		const view = identityView(result(NONE, { refurrer: 'off' }));
		expect(view?.text).toBe('The shared registry has no match for inkfoxart.');
		expect(view?.notices).toEqual([]);
	});

	it('gives the wait, and the route to Settings for a key it must change', () => {
		const rest = (retryAfter: number | null) =>
			identityView(result(NONE, { refurrer: 'rate_limited', retryAfter }))?.notices[0].rest;
		expect(rest(1)).toBe('Try again in 1 second.');
		expect(rest(45)).toBe('Try again in 45 seconds.');
		expect(rest(61)).toBe('Try again in 2 minutes.');
		expect(rest(null)).toBe('Try again in a minute.');
		expect(identityView(result(NONE, { refurrer: 'key_refused' }))?.settings).toBe(true);
		expect(identityView(result(NONE, { refurrer: 'no_permission' }))?.settings).toBe(false);
		expect(identityView(result(NONE, { refurrer: 'rate_limited' }))?.settings).toBe(false);
	});

	it('names a similar registry artist without tying them to the post', () => {
		expect(identityView(result({ kind: 'none', similar: 'Inkfoxart' }, { refurrer: 'unavailable' }))?.text).toBe(
			"Inkfoxart in the shared registry could match this post, but Sona couldn't confirm it."
		);
	});

	it('lists a saved artist beside a new person, without saying how either was found', () => {
		for (const credits of [true, false]) {
			const row = { kind: 'local', artist: { ...LOCAL, name: 'Thistle' } } as const;
			const choices = [row, { kind: 'person', person: PERSON } as const];
			const several = identityView(result({ kind: 'choose', why: 'several', choices }, { credits }));
			expect(several?.text).toBe('More than one artist could match this post. Check the post before you pick one.');
			expect(several?.people).toEqual([PERSON]);
			expect(choiceMeta(row, credits)).toBe('In your artist list');
		}
	});

	it('names the saved artist who has the same name as the new person', () => {
		const choices = [
			{ kind: 'local', artist: { id: 7, name: 'inkfox' } } as const,
			{ kind: 'person', person: PERSON } as const
		];
		const view = identityView(result({ kind: 'choose', why: 'same_name', choices }));
		expect(view?.text).toBe('You already have an artist named inkfox. Check the post before you pick one.');
		expect(view?.people).toEqual([PERSON]);
	});

	it('still credits the registry for a saved artist it tied to the post', () => {
		const view = identityView(
			result({ kind: 'local', artist: LOCAL }, { refurrer: 'not_asked', ...poster }, FA)
		);
		expect(view?.text).toBe(
			'The shared registry says this FurAffinity account belongs to Inkfox, who is in your artist list.'
		);
	});

	it('names no account when the server left it out', () => {
		const person = { ...PERSON, account: null };
		expect(identityView(result({ kind: 'new', person }))?.text).not.toContain('FurAffinity');
		expect(choiceMeta({ kind: 'person', person }, true)).toBe('ReFurrer credits this post');
		expect(choiceMeta({ kind: 'person', person: PERSON }, true)).toBe('ReFurrer credits this post · inkfox on FurAffinity');
	});
});

// The endpoint calls the registry checked for both, so nothing on screen may depend on it.
it('says the same of an artist who is known, whether or not a registry search failed', () => {
	const known: IdentityFinding[] = [
		{ kind: 'local', artist: LOCAL },
		{ kind: 'registry', artist: ARTIST, via: 'refurrer' },
		{ kind: 'registry', artist: ARTIST, via: 'post' }
	];
	for (const finding of known) {
		for (const refurrer of ['answered', 'not_asked', 'unavailable'] as const) {
			for (const match of [{}, FA, BLUESKY]) {
				const view = (registry: 'checked' | 'failed') => identityView(result(finding, { registry, refurrer }, match));
				expect(view('failed')).toEqual(view('checked'));
			}
		}
	}
});

describe('identityView: a Bluesky poster', () => {
	it('is never offered as a new artist', () => {
		expect(identityView(result({ kind: 'new', person: PERSON }, poster, BLUESKY))).toBeNull();
		const several = identityView(
			result(
				{
					kind: 'choose',
					why: 'several',
					choices: [
						{ kind: 'person', person: PERSON },
						{ kind: 'local', artist: LOCAL }
					]
				},
				poster,
				BLUESKY
			)
		);
		// With one artist left there is nothing to choose between.
		expect(several).toEqual(identityView(result({ kind: 'local', artist: LOCAL }, poster, BLUESKY)));
		expect(several?.people).toEqual([]);
		const pair = [{ kind: 'registry', artist: ARTIST } as const, { kind: 'person', person: PERSON } as const];
		expect(identityView(result({ kind: 'choose', why: 'several', choices: pair }, poster, BLUESKY))).toEqual(
			identityView(result({ kind: 'registry', artist: ARTIST, via: 'refurrer' }, poster, BLUESKY))
		);
		const three = [pair[0], pair[1], { kind: 'local', artist: LOCAL } as const];
		expect(identityView(result({ kind: 'choose', why: 'several', choices: three }, poster, BLUESKY))?.finding).toEqual({
			kind: 'choose',
			why: 'several',
			choices: [three[0], three[2]]
		});
		// A registry artist listed beside them by name alone is only similar.
		for (const why of ['mismatch', 'incomparable'] as const) {
			expect(identityView(result({ kind: 'choose', why, choices: pair }, poster, BLUESKY))).toEqual(
				identityView(result({ kind: 'none', similar: 'Inkfoxart' }, poster, BLUESKY))
			);
		}
		// Nor is a saved artist with their name, who is only there beside them.
		const choices = [{ kind: 'local', artist: LOCAL } as const, { kind: 'person', person: PERSON } as const];
		expect(identityView(result({ kind: 'choose', why: 'same_name', choices }, poster, BLUESKY))).toBeNull();
	});

	it('keeps a registry artist, with the check that the poster drew it', () => {
		const text = identityView(result({ kind: 'registry', artist: ARTIST, via: 'post' }, poster, BLUESKY))?.text;
		expect(text).toContain('Inkfoxart is in the shared registry with this Bluesky account.');
		expect(text).toContain("isn't always the artist");
	});

	it('keeps a saved artist with the same check, whoever tied them to the post', () => {
		for (const refurrer of ['answered', 'not_asked'] as const) {
			const view = identityView(result({ kind: 'local', artist: LOCAL }, { ...poster, refurrer }, BLUESKY));
			expect(view?.text).toContain('Inkfox, who is in your artist list.');
			expect(view?.text).toContain(
				"The person who posted this on Bluesky isn't always the artist, so check the post before you credit them."
			);
		}
	});
});

describe('what Sona filled from ReFurrer', () => {
	it('names only the fields it filled', () => {
		expect(refurrerGuessLine({ name: true, ...PERSON.prefill })).toBe(
			"Sona filled the name, FurAffinity link, and Bluesky link from ReFurrer. They're a guess until you check them, and you're the one publishing them."
		);
		expect(refurrerGuessLine({ name: true })).toBe(
			"Sona filled the name from ReFurrer. It's a guess until you check it, and you're the one publishing it."
		);
		expect(refurrerGuessLine({ name: false })).toBe('');
		expect(filledSites(PERSON.prefill)).toBe('FurAffinity and Bluesky');
		expect(filledSites({})).toBe('');
	});

	it('drops the person once none of it remains', () => {
		const filled = { name: 'Inkfox', ...PERSON.prefill };
		expect(stillThatPerson(PERSON, filled)).toBe(true);
		expect(stillThatPerson(PERSON, { ...filled, name: 'Ink' })).toBe(true);
		expect(stillThatPerson(PERSON, { name: 'Inkfox', furaffinity: '', bluesky: '' })).toBe(true);
		expect(stillThatPerson(PERSON, { name: 'Ink', furaffinity: '', bluesky: 'thistle.example' })).toBe(false);
		// No link to go by, and an empty Twitter field isn't one.
		expect(stillThatPerson({ name: 'Inkfox', prefill: {} }, { name: 'Ink', twitter: '' })).toBe(false);
	});

	describe('a link that goes to someone else', () => {
		const fa = (handle: string) => `https://www.furaffinity.net/user/${handle}/`;
		const THISTLE = { name: 'Thistle', prefill: { furaffinity: fa('thistle') } };

		it('drops the person even when the name still matches', () => {
			expect(stillThatPerson(THISTLE, { name: 'Thistle', furaffinity: fa('thistlewren') })).toBe(false);
			expect(stillThatPerson(THISTLE, { name: 'Thistle', furaffinity: 'thistlewren' })).toBe(false);
		});

		it('drops them when one of two filled links is replaced', () => {
			expect(stillThatPerson(PERSON, { name: 'Inkfox', furaffinity: PERSON.prefill.furaffinity, bluesky: 'wren.example' })).toBe(false);
			expect(stillThatPerson(PERSON, { name: 'Ink', furaffinity: fa('maincat'), bluesky: 'inkfox.example' })).toBe(false);
		});

		it('keeps them when a filled link is only emptied', () => {
			expect(stillThatPerson(PERSON, { name: 'Inkfox', furaffinity: '  ', bluesky: 'inkfox.example' })).toBe(true);
			expect(stillThatPerson(PERSON, { name: 'Ink', furaffinity: '', bluesky: 'inkfox.example' })).toBe(true);
		});

		it('drops them when the name has changed and every link is emptied', () => {
			// An emptied link ties the form to nobody, so nothing is left of them.
			expect(stillThatPerson(PERSON, { name: 'Ink', furaffinity: '', bluesky: '' })).toBe(false);
			expect(stillThatPerson(PERSON, { name: 'Ink', furaffinity: ' ', bluesky: '\t' })).toBe(false);
			expect(stillThatPerson(THISTLE, { name: 'Thorn', furaffinity: '  ' })).toBe(false);
			expect(stillThatPerson(THISTLE, { name: 'Thorn' })).toBe(false);
		});

		it('reads the same account written another way as the same', () => {
			const wren = { name: 'Rowan', prefill: { furaffinity: fa('thistle_wren'), bluesky: 'wren.example', twitter: 'https://twitter.com/Wren_Art' } };
			for (const furaffinity of [
				fa('thistlewren'),
				fa('Thistle_Wren'),
				'https://sfw.furaffinity.net/user/thistlewren',
				'furaffinity.net/user/thistle_wren/gallery',
				'thistlewren',
				'@Thistle_Wren'
			]) {
				expect(stillThatPerson(wren, { name: 'Rowan', furaffinity })).toBe(true);
				// Without the name, the link is what still ties the form to them.
				expect(stillThatPerson(wren, { name: 'Wren', furaffinity })).toBe(true);
			}
			for (const bluesky of ['https://bsky.app/profile/wren.example', '@Wren.example', 'WREN.EXAMPLE']) {
				expect(stillThatPerson(wren, { name: 'Wren', bluesky })).toBe(true);
			}
			for (const twitter of ['wren_art', '@Wren_Art', 'https://x.com/wren_art']) {
				expect(stillThatPerson(wren, { name: 'Wren', twitter })).toBe(true);
			}
		});

		it("reads a FurAffinity gallery, scraps, or favorites link as that account's", () => {
			for (const section of ['gallery', 'scraps', 'favorites']) {
				expect(stillThatPerson(THISTLE, { name: 'Thorn', furaffinity: `https://www.furaffinity.net/${section}/thistle/` })).toBe(true);
				expect(stillThatPerson(THISTLE, { name: 'Thorn', furaffinity: `sfw.furaffinity.net/${section}/Thistle` })).toBe(true);
				expect(stillThatPerson(THISTLE, { name: 'Thistle', furaffinity: `https://www.furaffinity.net/${section}/thistlewren/` })).toBe(false);
			}
			// Only on FurAffinity's own host.
			expect(stillThatPerson(THISTLE, { name: 'Thistle', furaffinity: 'https://example.com/gallery/thistle/' })).toBe(false);
		});

		it('reads an underscore on Twitter as another person', () => {
			const wren = { name: 'Wren', prefill: { twitter: 'https://twitter.com/wren_art' } };
			expect(stillThatPerson(wren, { name: 'Wren', twitter: 'https://twitter.com/wrenart' })).toBe(false);
		});

		it("reads a link that isn't anybody's account as another person", () => {
			expect(stillThatPerson(THISTLE, { name: 'Thistle', furaffinity: 'not a link' })).toBe(false);
			expect(stillThatPerson(THISTLE, { name: 'Thistle', furaffinity: 'https://example.com/user/thistle' })).toBe(false);
		});

		it('reads a link the save would throw away as no account of theirs', () => {
			const inkfox = { name: 'Inkfox', prefill: { twitter: 'https://twitter.com/inkfox' } };
			// POST /api/artists stores none of these, so the artist would keep the ID with
			// neither the name nor the account.
			for (const twitter of ['javascript://twitter.com/inkfox', 'JavaScript://x.com/inkfox', 'ftp://twitter.com/inkfox']) {
				expect(stillThatPerson(inkfox, { name: 'Other', twitter })).toBe(false);
			}
			const thistle = { name: 'Thistle', prefill: { furaffinity: 'https://www.furaffinity.net/user/thistle/' } };
			expect(stillThatPerson(thistle, { name: 'Thorn', furaffinity: 'javascript://www.furaffinity.net/user/thistle/' })).toBe(false);
			// The same link written as a page it stores still counts.
			expect(stillThatPerson(inkfox, { name: 'Other', twitter: 'http://twitter.com/inkfox' })).toBe(true);
		});

		it('counts a link whoever typed it', () => {
			// The owner typed Maincat's FurAffinity, then added Inkfox, whose FurAffinity is inkfox.
			expect(stillThatPerson(PERSON, { name: 'Inkfox', furaffinity: fa('maincat'), bluesky: 'inkfox.example' })).toBe(false);
			// The owner typed Inkfox's own FurAffinity and another name.
			expect(stillThatPerson(PERSON, { name: 'Ink', furaffinity: fa('inkfox') })).toBe(true);
			// A site ReFurrer has no link for counts neither way.
			expect(stillThatPerson(PERSON, { name: 'Inkfox', twitter: 'https://twitter.com/mine' })).toBe(true);
			expect(stillThatPerson(PERSON, { name: 'Ink', twitter: 'https://twitter.com/inkfox' })).toBe(false);
		});
	});
});

it('says when an import changed an artist who was already here', () => {
	expect(savedOverLine({ name: 'Inkfox', status: 'linked' })).toBe('Linked to your existing artist "Inkfox"');
	expect(savedOverLine({ name: 'Inkfox', status: 'reused' })).toBe('Using your existing registry-linked artist "Inkfox"');
	for (const status of ['created', null]) expect(savedOverLine({ name: 'Inkfox', status })).toBe('');
});
