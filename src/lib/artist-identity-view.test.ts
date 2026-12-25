import { describe, expect, it } from 'vitest';
import type { IdentityAnswer, IdentityFinding, RefurrerPerson, RegistryCandidate } from './artist-identity';
import { choiceLocal, choiceMeta, filledSites, identityView, refurrerGuessLine, stillThatPerson } from './artist-identity-view';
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
		expect(identityView(result({ kind: 'local', artist: LOCAL, person: PERSON }))?.text).toBe(
			"The shared registry couldn't confirm who inkfoxart is, so Sona asked ReFurrer. ReFurrer credits this post to inkfox on FurAffinity, who is in your artist list as Inkfox."
		);
	});

	it('ad: a registry artist with no link in common', () => {
		const view = identityView(
			result({
				kind: 'choose',
				why: 'mismatch',
				choices: [
					{ kind: 'registry', artist: ARTIST },
					{ kind: 'person', person: PERSON, local: null }
				]
			})
		);
		expect(view?.text).toBe(
			'Inkfoxart in the shared registry could match this post, but none of their links belong to the artist ReFurrer credits. Check the post before you pick one.'
		);
	});

	it('v: neither service knows', () => {
		expect(identityView(result(NONE))?.text).toBe(
			'Neither the shared registry nor ReFurrer names an artist for this post.'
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
			{ kind: 'person', person: PERSON, local: null } as const
		];
		const findings: IdentityFinding[] = [
			{ kind: 'registry', artist: ARTIST, via: 'refurrer' },
			{ kind: 'local', artist: LOCAL, person: PERSON },
			{ kind: 'new', person: PERSON },
			{ kind: 'choose', choices, why: 'mismatch' },
			{ kind: 'choose', choices, why: 'incomparable' },
			{ kind: 'choose', choices: [...choices.slice(0, 1), ...choices], why: 'incomparable' },
			{ kind: 'choose', choices: choices.slice(1), why: 'several' },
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

	it('names only the saved artist when the server says nothing about the person', () => {
		for (const credits of [true, false]) {
			const saved = { ...LOCAL, name: 'Thistle' };
			const alone = identityView(result({ kind: 'local', artist: saved, person: null }, { credits }));
			expect(alone?.text).toBe("ReFurrer's answer matches Thistle, who is in your artist list.");
			expect(alone?.people).toEqual([]);

			const row = { kind: 'local', artist: saved } as const;
			const choices = [row, { kind: 'person', person: PERSON, local: null } as const];
			const several = identityView(result({ kind: 'choose', why: 'several', choices }, { credits }));
			expect(several?.text).toBe('More than one artist could match this post. Check the post before you pick one.');
			expect(several?.people).toEqual([PERSON]);
			expect(choiceMeta(row, credits)).toBe('In your artist list');
			expect(choiceLocal(row)).toEqual(saved);
		}
	});

	it('still credits the registry for a saved artist it tied to the post', () => {
		const view = identityView(
			result({ kind: 'local', artist: LOCAL, person: null }, { refurrer: 'not_asked', ...poster }, FA)
		);
		expect(view?.text).toBe(
			'The shared registry says this FurAffinity account belongs to Inkfox, who is in your artist list.'
		);
	});

	it('names no account when the server left it out', () => {
		const person = { ...PERSON, account: null };
		const text = identityView(result({ kind: 'local', artist: LOCAL, person }))?.text;
		expect(text).toContain('ReFurrer credits this post to Inkfox, who is in your artist list.');
		expect(text).not.toContain('FurAffinity');
		expect(choiceMeta({ kind: 'person', person, local: LOCAL }, true)).toBe(
			'ReFurrer credits this post · in your artist list as Inkfox'
		);
	});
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
						{ kind: 'person', person: PERSON, local: null },
						{ kind: 'person', person: { ...PERSON, id: 'th1stle', name: 'Thistle' }, local: LOCAL }
					]
				},
				poster,
				BLUESKY
			)
		);
		expect(several?.finding.kind === 'choose' && several.finding.choices).toHaveLength(1);
		expect(several?.people.map((p) => p.name)).toEqual(['Thistle']);
	});

	it('keeps a registry artist, with the check that the poster drew it', () => {
		const text = identityView(result({ kind: 'registry', artist: ARTIST, via: 'post' }, poster, BLUESKY))?.text;
		expect(text).toContain('Inkfoxart is in the shared registry with this Bluesky account.');
		expect(text).toContain("isn't always the artist");
	});

	it('keeps a saved artist with the same check, whoever tied them to the post', () => {
		for (const [person, refurrer] of [
			[PERSON, 'answered'],
			[null, 'answered'],
			[null, 'not_asked']
		] as const) {
			const view = identityView(result({ kind: 'local', artist: LOCAL, person }, { ...poster, refurrer }, BLUESKY));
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
});
