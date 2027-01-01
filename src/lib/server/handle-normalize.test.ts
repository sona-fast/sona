import { describe, it, expect } from 'vitest';
import {
	handlesOverlap,
	normalizeHandle,
	normalizeSocialUrl,
	findLocalArtistsByHandle,
	becomesSomebodyElse
} from './handle-normalize';
import { parseArtistLink } from './artist-from-link';

describe('normalizeSocialUrl', () => {
	it('builds the canonical profile URL from a bare handle per platform', () => {
		expect(normalizeSocialUrl('twitter', 'sona.e2e.example')).toBe('https://twitter.com/sona.e2e.example');
		expect(normalizeSocialUrl('bluesky', 'sona.e2e.example')).toBe('https://bsky.app/profile/sona.e2e.example');
		expect(normalizeSocialUrl('telegram', 'sona.e2e.example')).toBe('https://t.me/sona.e2e.example');
		expect(normalizeSocialUrl('furaffinity', 'sona.e2e.example')).toBe('https://www.furaffinity.net/user/sona.e2e.example');
		expect(normalizeSocialUrl('furtrack', 'sona.e2e.example')).toBe('https://www.furtrack.com/user/sona.e2e.example');
		expect(normalizeSocialUrl('deviantart', 'sona.e2e.example')).toBe('https://www.deviantart.com/sona.e2e.example');
		expect(normalizeSocialUrl('patreon', 'sona.e2e.example')).toBe('https://www.patreon.com/sona.e2e.example');
		expect(normalizeSocialUrl('instagram', 'sona.e2e.example')).toBe('https://www.instagram.com/sona.e2e.example');
	});

	it('strips a leading @ from a bare handle', () => {
		expect(normalizeSocialUrl('twitter', '@sona.e2e.example')).toBe('https://twitter.com/sona.e2e.example');
		expect(normalizeSocialUrl('instagram', '@@sona.e2e.example')).toBe('https://www.instagram.com/sona.e2e.example');
	});

	it('trims surrounding whitespace before deciding', () => {
		expect(normalizeSocialUrl('twitter', '  sona.e2e.example  ')).toBe('https://twitter.com/sona.e2e.example');
	});

	it('passes a full profile URL through unchanged', () => {
		expect(normalizeSocialUrl('twitter', 'https://twitter.com/sona.e2e.example')).toBe(
			'https://twitter.com/sona.e2e.example'
		);
		expect(normalizeSocialUrl('bluesky', 'https://bsky.app/profile/sona.e2e.example.bsky.social')).toBe(
			'https://bsky.app/profile/sona.e2e.example.bsky.social'
		);
	});

	it('treats a scheme-less domain / path input as a URL, not a handle', () => {
		expect(normalizeSocialUrl('twitter', 'twitter.com/sona.e2e.example')).toBe('https://twitter.com/sona.e2e.example');
		expect(normalizeSocialUrl('twitter', 'x.com/sona.e2e.example')).toBe('https://x.com/sona.e2e.example');
		expect(normalizeSocialUrl('telegram', 't.me/sona.e2e.example')).toBe('https://t.me/sona.e2e.example');
	});

	it('keeps a legacy patreon.com/user?u= link as a URL', () => {
		expect(normalizeSocialUrl('patreon', 'https://www.patreon.com/user?u=123')).toBe(
			'https://www.patreon.com/user?u=123'
		);
		expect(normalizeSocialUrl('patreon', 'patreon.com/user?u=123')).toBe('https://patreon.com/user?u=123');
	});

	it('stores every Patreon creator URL spelling as patreon.com/<name>, casing kept', () => {
		expect(normalizeSocialUrl('patreon', 'https://www.patreon.com/cw/Bob_Art/')).toBe(
			'https://www.patreon.com/Bob_Art'
		);
		expect(normalizeSocialUrl('patreon', 'patreon.com/c/bob')).toBe('https://www.patreon.com/bob');
		expect(normalizeSocialUrl('patreon', 'https://patreon.com/bob?ref=x')).toBe('https://www.patreon.com/bob');
		expect(normalizeSocialUrl('patreon', 'www.patreon.com/cw/bob/posts')).toBe('https://www.patreon.com/bob');
		expect(normalizeSocialUrl('patreon', 'http://patreon.com/bob')).toBe('https://www.patreon.com/bob');
		expect(normalizeSocialUrl('patreon', 'bob')).toBe('https://www.patreon.com/bob');
	});

	it('leaves a Patreon link with no creator in it as sanitizeUrl returns it', () => {
		expect(normalizeSocialUrl('patreon', 'https://www.patreon.com/cw')).toBe('https://www.patreon.com/cw');
		expect(normalizeSocialUrl('patreon', 'https://www.patreon.com/posts/some-post-42')).toBe(
			'https://www.patreon.com/posts/some-post-42'
		);
	});

	it('flattens a Patreon join or checkout link to the creator it names', () => {
		expect(normalizeSocialUrl('patreon', 'https://www.patreon.com/join/BobArt')).toBe(
			'https://www.patreon.com/BobArt'
		);
		expect(normalizeSocialUrl('patreon', 'https://www.patreon.com/checkout/Bob?rid=1')).toBe(
			'https://www.patreon.com/Bob'
		);
	});

	it('keeps a Patreon section link that carries an id rather than a creator', () => {
		for (const url of [
			'https://www.patreon.com/bePatron?u=123',
			'https://www.patreon.com/m/12345',
			'https://www.patreon.com/collection/9',
			'https://www.patreon.com/profile/creators?id=5',
			'https://www.patreon.com/join'
		]) {
			expect(normalizeSocialUrl('patreon', url)).toBe(url);
		}
	});

	it('keeps the other Patreon spellings flattening, casing kept', () => {
		expect(normalizeSocialUrl('patreon', 'https://www.patreon.com/cw/bob.art_X')).toBe(
			'https://www.patreon.com/bob.art_X'
		);
		expect(normalizeSocialUrl('patreon', 'HTTPS://PATREON.COM/Bob')).toBe('https://www.patreon.com/Bob');
		expect(normalizeSocialUrl('patreon', 'https://www.patreon.com/CW/Bob')).toBe(
			'https://www.patreon.com/Bob'
		);
	});

	it('flattens a protocol-relative Patreon link', () => {
		expect(normalizeSocialUrl('patreon', '//patreon.com/bob')).toBe('https://www.patreon.com/bob');
		expect(normalizeSocialUrl('patreon', '//www.patreon.com/cw/Bob')).toBe('https://www.patreon.com/Bob');
	});

	it('does not build a creator URL from an empty, dot-only, or out-of-charset name', () => {
		expect(normalizeSocialUrl('patreon', 'https://patreon.com/')).toBe('https://patreon.com/');
		expect(normalizeSocialUrl('patreon', 'patreon.com/bob%20x')).toBe('https://patreon.com/bob%20x');
		expect(normalizeSocialUrl('patreon', 'patreon.com/..')).toBe('https://patreon.com/..');
	});

	it('does not store a flattened Patreon URL longer than the URL length cap', () => {
		const out = normalizeSocialUrl('patreon', 'https://www.patreon.com/' + 'a'.repeat(3000));
		expect(out).toBe('');
	});

	it('does not rewrite a non-patreon.com URL pasted into the Patreon field', () => {
		// extractHandle alone would read "evil.example" off this as a handle.
		expect(normalizeSocialUrl('patreon', 'https://evil.example/bob')).toBe('https://evil.example/bob');
		expect(normalizeSocialUrl('patreon', 'https://notpatreon.com/bob')).toBe('https://notpatreon.com/bob');
	});

	it('does not flatten other platforms', () => {
		expect(normalizeSocialUrl('twitter', 'https://twitter.com/Bob_Art/status/1?ref=x')).toBe(
			'https://twitter.com/Bob_Art/status/1?ref=x'
		);
	});

	it('treats a bare Bluesky handle (name.bsky.social) as a handle, not a URL', () => {
		expect(normalizeSocialUrl('bluesky', 'name.bsky.social')).toBe(
			'https://bsky.app/profile/name.bsky.social'
		);
		expect(normalizeSocialUrl('bluesky', '@custom.domain.dev')).toBe(
			'https://bsky.app/profile/custom.domain.dev'
		);
	});

	it('returns empty for empty/blank input', () => {
		expect(normalizeSocialUrl('twitter', '')).toBe('');
		expect(normalizeSocialUrl('twitter', '   ')).toBe('');
		expect(normalizeSocialUrl('twitter', null)).toBe('');
		expect(normalizeSocialUrl('twitter', undefined)).toBe('');
	});

	it('does not turn a junk handle into a bogus URL', () => {
		expect(normalizeSocialUrl('twitter', 'has spaces')).toBe('');
		expect(normalizeSocialUrl('twitter', 'no@t a handle!')).toBe('');
	});

	it('rejects dangerous schemes rather than building a link', () => {
		expect(normalizeSocialUrl('twitter', 'javascript:alert(1)')).toBe('');
		expect(normalizeSocialUrl('twitter', 'data:text/html,x')).toBe('');
		expect(normalizeSocialUrl('twitter', 'JavaScript:alert(1)')).toBe('');
	});

	it('rejects a scheme hidden behind a leading control character', () => {
		// The denylist above is a local copy of sanitizeUrl's, so it has to run on the
		// same stripped string: a C0 character is not whitespace and survives trim(),
		// which is how '<NUL>javascript:' walks past a check that only sees 'j'.
		expect(normalizeSocialUrl('twitter', '\u0000javascript:alert(1)')).toBe('');
		expect(normalizeSocialUrl('twitter', '\u0000  javascript:alert(1)')).toBe('');
		expect(normalizeSocialUrl('twitter', 'java\u0000script:alert(1)')).toBe('');
		// Strips before deciding, exactly as sanitizeUrl does — this is the visible
		// half of the change, since the three rejections above were already reached
		// (by a longer route) through the bare-handle character check.
		expect(normalizeSocialUrl('twitter', 'sona\u0000.e2e.example')).toBe('https://twitter.com/sona.e2e.example');
	});
});

// The regression this guards: Patreon's newer creator URLs are 'patreon.com/c/<user>'
// and 'patreon.com/cw/<user>'. If the bare 'patreon.com/' prefix is checked first, the
// handle collapses to 'c' or 'cw', so both must be tried before 'patreon.com/'.

describe('normalizeHandle (patreon)', () => {
	it('extracts the handle from a bare patreon.com URL', () => {
		expect(normalizeHandle('patreon', 'https://patreon.com/sparky')).toBe('sparky');
		expect(normalizeHandle('patreon', 'www.patreon.com/sparky')).toBe('sparky');
	});

	it('extracts the handle from a patreon.com/c/ creator URL', () => {
		expect(normalizeHandle('patreon', 'https://patreon.com/c/sparky')).toBe('sparky');
		expect(normalizeHandle('patreon', 'patreon.com/c/sparky/')).toBe('sparky');
	});

	it('extracts the handle from a patreon.com/cw/ creator URL', () => {
		expect(normalizeHandle('patreon', 'https://www.patreon.com/cw/alice-art')).toBe('alice-art');
		expect(normalizeHandle('patreon', 'patreon.com/cw/Alice-Art/')).toBe('alice-art');
		expect(normalizeHandle('patreon', 'https://www.patreon.com/cw/bob-art/posts')).toBe('bob-art');
	});

	it('yields no handle for a link whose path names a Patreon section, not a creator', () => {
		expect(normalizeHandle('patreon', 'https://www.patreon.com/user?u=123')).toBe('');
		expect(normalizeHandle('patreon', 'https://www.patreon.com/posts/some-post-42')).toBe('');
		expect(normalizeHandle('patreon', 'https://patreon.com/cw')).toBe('');
		expect(normalizeHandle('patreon', 'https://patreon.com/c')).toBe('');
		expect(normalizeHandle('patreon', 'patreon.com/C/')).toBe('');
	});

	it('extracts the creator from a patreon.com/join/ link', () => {
		expect(normalizeHandle('patreon', 'https://www.patreon.com/join/BobArt')).toBe('bobart');
	});

	it('keeps a bare creator whose name starts with "cw"', () => {
		expect(normalizeHandle('patreon', 'patreon.com/cwolf')).toBe('cwolf');
	});
});

describe('handlesOverlap (patreon /cw/)', () => {
	it('does not match two different /cw/ creators', () => {
		expect(
			handlesOverlap(
				{ patreonUrl: 'https://www.patreon.com/cw/alice-art' },
				{ patreonUrl: 'https://www.patreon.com/cw/bob-art' }
			)
		).toBe(false);
	});

	it('does not match two different legacy user?u= links', () => {
		// Both used to normalize to the handle 'user' and read as one creator.
		expect(
			handlesOverlap(
				{ patreonUrl: 'https://www.patreon.com/user?u=1' },
				{ patreonUrl: 'https://www.patreon.com/user?u=2' }
			)
		).toBe(false);
	});

	it('does not match two different bePatron?u= links', () => {
		expect(
			handlesOverlap(
				{ patreonUrl: 'https://www.patreon.com/bePatron?u=1' },
				{ patreonUrl: 'https://www.patreon.com/bePatron?u=2' }
			)
		).toBe(false);
	});

	it('does not match two different /posts/ links', () => {
		expect(
			handlesOverlap(
				{ patreonUrl: 'https://www.patreon.com/posts/first-post-1' },
				{ patreonUrl: 'https://www.patreon.com/posts/second-post-2' }
			)
		).toBe(false);
	});

	it('matches the same /cw/ creator across spellings', () => {
		expect(
			handlesOverlap(
				{ patreonUrl: 'https://www.patreon.com/cw/bob-art' },
				{ patreonUrl: 'patreon.com/cw/Bob-Art/' }
			)
		).toBe(true);
	});
});

// The reserved-segment check covers Patreon only. Other platforms' site
// segments are left as main had them (read as a plain handle) to stay in step
// with the registry, whose normalize reserves only Patreon segments.
describe('normalizeHandle (site segments on other platforms)', () => {
	it('reads a bare Telegram site path as a plain handle', () => {
		expect(normalizeHandle('telegram', 'https://t.me/s')).toBe('s');
	});

	it('reads the channel out of a Telegram t.me/s/ preview link', () => {
		expect(normalizeHandle('telegram', 't.me/s/chan')).toBe('chan');
	});

	it('reads a Twitter site path as a plain handle', () => {
		expect(normalizeHandle('twitter', 'twitter.com/home')).toBe('home');
	});
});

describe('findLocalArtistsByHandle (SONA-236 paste a link)', () => {
	// A pasted Bluesky link reaches here as its bare handle. "www." is a label
	// of that handle, so it has to survive on the pasted side as it does on the
	// stored one, or the artist is missed and added a second time.
	it('finds a Bluesky artist whose handle starts with www., and only that one', () => {
		const stored = [
			{ id: 1, name: 'Bare', blueskyUrl: 'https://bsky.app/profile/artist.example' },
			{ id: 2, name: 'With www', blueskyUrl: 'https://bsky.app/profile/www.artist.example' }
		];
		const find = (handle: string) => findLocalArtistsByHandle(stored, 'bluesky', [handle]).map((r) => r.id);
		expect(find('www.artist.example')).toEqual([2]);
		expect(find('https://bsky.app/profile/www.artist.example')).toEqual([2]);
		expect(find('artist.example')).toEqual([1]);
		expect(find('did:plc:aaaaaaaaaaaaaaaaaaaaaaaa')).toEqual([]);
	});

	// A row saved before links were normalised can hold the bare handle.
	it('keeps www. on a Bluesky handle stored bare', () => {
		const stored = [
			{ id: 1, name: 'Bare', blueskyUrl: 'artist.example' },
			{ id: 2, name: 'With www', blueskyUrl: 'www.artist.example' },
			{ id: 3, name: 'At sign', blueskyUrl: '@Other.Example' }
		];
		const find = (handle: string) => findLocalArtistsByHandle(stored, 'bluesky', [handle]).map((r) => r.id);
		expect(find('artist.example')).toEqual([1]);
		expect(find('www.artist.example')).toEqual([2]);
		expect(find('other.example')).toEqual([3]);
	});

	const rows = [
		{ id: 1, name: 'Artist B', twitterUrl: 'https://twitter.com/Artist_B', instagramUrl: null },
		{ id: 2, name: 'Insta twin', twitterUrl: null, instagramUrl: 'https://www.instagram.com/artist_b' },
		{ id: 3, name: 'Someone else', twitterUrl: 'https://twitter.com/someone', instagramUrl: null }
	];

	it('finds an artist stored as twitter.com from an x.com handle, in any letter case', () => {
		expect(findLocalArtistsByHandle(rows, 'twitter', ['artist_b']).map((r) => r.id)).toEqual([1]);
		expect(findLocalArtistsByHandle(rows, 'twitter', ['ARTIST_B']).map((r) => r.id)).toEqual([1]);
	});

	it('leaves out the same handle on another platform', () => {
		expect(findLocalArtistsByHandle(rows, 'twitter', ['artist_b']).map((r) => r.id)).not.toContain(2);
		expect(findLocalArtistsByHandle(rows, 'instagram', ['artist_b']).map((r) => r.id)).toEqual([2]);
	});

	it('finds nothing for no handles or an empty one', () => {
		expect(findLocalArtistsByHandle(rows, 'twitter', [])).toEqual([]);
		expect(findLocalArtistsByHandle(rows, 'twitter', [''])).toEqual([]);
	});
});

describe('findLocalArtistsByHandle: a stored legacy DeviantArt link (SONA-236)', () => {
	const rows = [
		{ id: 1, name: 'Legacy', deviantArtUrl: 'https://SomeUser.deviantart.com/' },
		{ id: 2, name: 'Current', deviantArtUrl: 'https://www.deviantart.com/other' },
		{ id: 3, name: 'Service host', deviantArtUrl: 'https://backend.deviantart.com/' }
	];

	it('matches the user in the legacy host, from either link shape', () => {
		// The handle a legacy link and a www link both parse to.
		expect(findLocalArtistsByHandle(rows, 'deviantart', ['someuser']).map((r) => r.id)).toEqual([1]);
		expect(findLocalArtistsByHandle(rows, 'deviantart', ['other']).map((r) => r.id)).toEqual([2]);
	});

	it("doesn't read DeviantArt's own hosts as a user", () => {
		expect(findLocalArtistsByHandle(rows, 'deviantart', ['backend'])).toEqual([]);
	});

	it('leaves the shared normalizer as registry matching knows it', () => {
		expect(normalizeHandle('deviantart', 'https://someuser.deviantart.com/')).toBe('someuser.deviantart.com');
	});
});

describe('findLocalArtistsByHandle: a stored link on the platform\'s own subdomain (SONA-236)', () => {
	const rows = [
		{ id: 1, name: 'Sfw link', furAffinityUrl: 'https://sfw.furaffinity.net/user/Taro/' },
		{ id: 2, name: 'Mobile link', twitterUrl: 'https://mobile.twitter.com/hana' },
		{ id: 3, name: 'Not FurAffinity', furAffinityUrl: 'https://fa.example.com/user/taro' }
	];
	const lookUp = (link: string) => {
		const parsed = parseArtistLink(link);
		if (!parsed.ok) throw new Error(`unparsed: ${link}`);
		return findLocalArtistsByHandle(rows, parsed.platform, [parsed.handle]).map((r) => r.id);
	};

	it('finds the artist from a pasted link in either host spelling', () => {
		expect(lookUp('https://www.furaffinity.net/user/taro/')).toEqual([1]);
		expect(lookUp('https://x.com/Hana/status/1')).toEqual([2]);
	});

	it("doesn't read a host the platform doesn't serve", () => {
		expect(lookUp('https://www.furaffinity.net/user/taro/')).not.toContain(3);
	});

	it('leaves the shared normalizer as registry matching knows it', () => {
		expect(normalizeHandle('furaffinity', 'https://sfw.furaffinity.net/user/taro')).toBe('sfw.furaffinity.net');
	});
});

// FurAffinity shows Thistle_Wren for the account at /user/thistlewren.
describe('findLocalArtistsByHandle: a FurAffinity name with and without its underscores (SONA-244)', () => {
	const rows = [
		{ id: 1, name: 'As the link', furAffinityUrl: 'https://www.furaffinity.net/user/thistlewren/' },
		{ id: 2, name: 'As the name', furAffinityUrl: 'https://www.furaffinity.net/user/Thistle_Wren' },
		{ id: 3, name: 'Sfw link', furAffinityUrl: 'https://sfw.furaffinity.net/user/Thistle_Wren/' },
		{ id: 4, name: 'Bare', furAffinityUrl: 'thistle_wren' },
		{ id: 5, name: 'Hyphen', furAffinityUrl: 'https://www.furaffinity.net/user/thistle-wren' },
		{ id: 6, name: 'Dot', furAffinityUrl: 'https://www.furaffinity.net/user/thistle.wren' },
		{ id: 7, name: 'Tilde', furAffinityUrl: 'https://www.furaffinity.net/user/~thistlewren' }
	];
	const find = (handle: string) => findLocalArtistsByHandle(rows, 'furaffinity', [handle]).map((r) => r.id);

	it('is one account, whichever is stored and whichever is looked for', () => {
		for (const handle of ['Thistle_Wren', 'thistlewren', 'THISTLEWREN', 'https://www.furaffinity.net/user/Thistle_Wren/']) {
			expect(find(handle), handle).toEqual([1, 2, 3, 4]);
		}
	});

	it('still tells apart names that differ in anything else', () => {
		expect(find('thistle-wren')).toEqual([5]);
		expect(find('thistle.wren')).toEqual([6]);
		expect(find('~Thistle_Wren')).toEqual([7]);
	});

	it('finds a name that is only underscores under that name alone', () => {
		const odd = [...rows, { id: 8, name: 'Underscores', furAffinityUrl: 'https://www.furaffinity.net/user/__' }];
		expect(findLocalArtistsByHandle(odd, 'furaffinity', ['__']).map((r) => r.id)).toEqual([8]);
	});

	it('is two people on Twitter', () => {
		const twitter = [
			{ id: 1, twitterUrl: 'https://twitter.com/sample_artist' },
			{ id: 2, twitterUrl: 'https://twitter.com/sampleartist' }
		];
		expect(findLocalArtistsByHandle(twitter, 'twitter', ['sample_artist']).map((r) => r.id)).toEqual([1]);
		expect(findLocalArtistsByHandle(twitter, 'twitter', ['sampleartist']).map((r) => r.id)).toEqual([2]);
	});

	it('leaves the shared normalizer as registry matching knows it', () => {
		expect(normalizeHandle('furaffinity', 'https://www.furaffinity.net/user/Thistle_Wren')).toBe('thistle_wren');
		expect(handlesOverlap({ furAffinityUrl: rows[0].furAffinityUrl }, { furAffinityUrl: rows[1].furAffinityUrl })).toBe(false);
	});
});

describe('becomesSomebodyElse: a legacy DeviantArt link (SONA-244)', () => {
	const stored = { name: 'Inkfox', deviantArtUrl: 'https://inkfox.deviantart.com' };

	it('keeps the person when the same user subdomain is written another way', () => {
		for (const next of ['https://inkfox.deviantart.com/', 'https://InkFox.deviantart.com', 'inkfox.deviantart.com']) {
			expect(becomesSomebodyElse(stored, { deviantArtUrl: next }), next).toBe(false);
		}
	});

	it('keeps the person when the link moves to the same user on deviantart.com', () => {
		expect(becomesSomebodyElse(stored, { deviantArtUrl: 'https://www.deviantart.com/inkfox' })).toBe(false);
	});

	it('drops the person when the subdomain names another user', () => {
		expect(becomesSomebodyElse(stored, { deviantArtUrl: 'https://thistle.deviantart.com/' })).toBe(true);
	});
});

describe('becomesSomebodyElse: a new link that is no profile (SONA-244)', () => {
	it('drops the person when a Bluesky profile is replaced by a page on their handle domain', () => {
		const stored = { name: 'Inkfox', blueskyUrl: 'https://bsky.app/profile/inkfox.example' };
		expect(becomesSomebodyElse(stored, { blueskyUrl: 'https://inkfox.example/another-person' })).toBe(true);
	});

	it('drops the person when a Twitter profile is replaced by a page on a host named like the handle', () => {
		const stored = { name: 'Thistle', twitterUrl: 'https://twitter.com/thistle' };
		expect(becomesSomebodyElse(stored, { twitterUrl: 'https://thistle/another-person' })).toBe(true);
	});

	it('keeps the person for the same Bluesky profile written another way', () => {
		const stored = { name: 'Inkfox', blueskyUrl: 'https://bsky.app/profile/inkfox.example' };
		for (const next of ['https://www.bsky.app/profile/InkFox.example/', 'inkfox.example', '@inkfox.example']) {
			expect(becomesSomebodyElse(stored, { blueskyUrl: next }), next).toBe(false);
		}
		expect(becomesSomebodyElse({ blueskyUrl: 'inkfox.example' }, { blueskyUrl: 'https://bsky.app/profile/inkfox.example' })).toBe(false);
	});

	it('keeps the person when a deviantart.com link moves to the same legacy user subdomain', () => {
		const stored = { name: 'Inkfox', deviantArtUrl: 'https://www.deviantart.com/inkfox' };
		expect(becomesSomebodyElse(stored, { deviantArtUrl: 'https://inkfox.deviantart.com/' })).toBe(false);
	});
});
