import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
	metaDescription,
	defaultPrivacyPolicy,
	defaultTerms,
	legalUpdatedDate,
	splitParagraphs,
	LEGAL_DEFAULTS_UPDATED
} from './legal';

const withEmail = { siteName: 'Testsona', contactEmail: 'hi@test.example' };
const noEmail = { siteName: 'Testsona', contactEmail: '' };

describe('defaultPrivacyPolicy', () => {
	it('returns non-empty sections with headings and body paragraphs', () => {
		const sections = defaultPrivacyPolicy(withEmail);
		expect(sections.length).toBeGreaterThan(0);
		for (const s of sections) {
			expect(s.heading.length).toBeGreaterThan(0);
			expect(s.body.length).toBeGreaterThan(0);
			expect(s.body.every((p) => p.length > 0)).toBe(true);
		}
	});

	it('interpolates the site name and contact email', () => {
		const text = defaultPrivacyPolicy(withEmail)
			.flatMap((s) => s.body)
			.join('\n');
		expect(text).toContain('Testsona');
		expect(text).toContain('hi@test.example');
	});

	it('falls back to a generic contact phrase when no email is set', () => {
		const text = defaultPrivacyPolicy(noEmail)
			.flatMap((s) => s.body)
			.join('\n');
		expect(text).not.toContain('@');
		expect(text).toContain('contact options');
	});

	it('mentions CCPA/CPRA privacy rights', () => {
		const text = defaultPrivacyPolicy(withEmail)
			.flatMap((s) => [s.heading, ...s.body])
			.join('\n');
		expect(text).toMatch(/CPRA|California Consumer Privacy Act/);
	});

	// Guards against the policy drifting out of sync with the optional built-in
	// visitor analytics (issue #6/#149): if the feature ships but the disclosure
	// is dropped, this fails.
	it('conditionally discloses the built-in visitor analytics in "Information we collect"', () => {
		// Scope to the section, and match wording unique to the visitor-analytics
		// paragraph — not the pre-existing "third-party analytics cookies" line in
		// the same section, which also contains the word "analytics".
		const collect = defaultPrivacyPolicy(withEmail).find(
			(s) => s.heading === 'Information we collect'
		);
		expect(collect).toBeDefined();
		const text = (collect?.body ?? []).join('\n');
		// Framed as conditional, not something every site does.
		expect(text).toMatch(/If this site has visitor analytics enabled|Some sites/);
		// The four visitor counters are pruned after ~35 days (pruneVisitorRollups
		// in metrics.ts)...
		expect(text).toMatch(/35 days/);
		// ...while the download count is honestly a running total, not deleted.
		expect(text).toContain('running total');
	});

	// CalOPPA requires the policy to say how the site answers Do Not Track. Saying
	// nothing is a violation, and saying "we ignore it" is only defensible with the
	// reason attached — so both halves are pinned, not just the heading.
	it('discloses how DNT and GPC signals are handled, and why', () => {
		const section = defaultPrivacyPolicy(withEmail).find((s) => /Do Not Track/.test(s.heading));
		expect(section).toBeDefined();
		const text = (section?.body ?? []).join('\n');
		// Named signals, and the non-response stated plainly.
		expect(text).toContain('Global Privacy Control');
		expect(text).toMatch(/does not act on them/);
		// The rationale that makes the non-response lawful: nothing to opt out of.
		expect(text).toMatch(/do not sell or share personal information/);
		expect(text).toMatch(/cross-context behavioral advertising/);
	});

	// Guards against the service-providers list drifting from the email feature:
	// password resets go through Resend, which must be named as a processor.
	it('names Resend as the email delivery provider', () => {
		const text = defaultPrivacyPolicy(withEmail)
			.flatMap((s) => s.body)
			.join('\n');
		expect(text).toContain('Resend');
	});

	// SONA-167: the /ai disclosure page names Anthropic and CodeRabbit as
	// dev-time processors; /privacy must say the same or the two pages publicly
	// contradict each other on the trust question.
	it('names the AI development tools as dev-time processors', () => {
		const text = defaultPrivacyPolicy(withEmail)
			.flatMap((s) => s.body)
			.join('\n');
		expect(text).toContain('Claude');
		expect(text).toContain('CodeRabbit');
		// The runtime boundary, honestly scoped: nothing browsing-time goes to the
		// tools, but shared diagnostic logs can carry request data — both halves
		// must stay, or the paragraph overclaims again.
		expect(text).toMatch(/nothing you do here is sent to those tools as you browse/);
		expect(text).toMatch(/can contain request data such as IP addresses/);
	});

	// An owner who declined the /ai affirmation has said they do not stand
	// behind its claims, so the policy must not keep naming AI processors on
	// their behalf — the opt-out would otherwise hide the page while the legal
	// document carried the same assertions.
	it('omits the AI-tools processor paragraph when the owner declined the disclosure', () => {
		const declined = defaultPrivacyPolicy({ ...withEmail, aiToolsDisclosed: false })
			.flatMap((s) => s.body)
			.join('\n');
		expect(declined).not.toContain('CodeRabbit');
		expect(declined).not.toMatch(/Anthropic/);
		// ...but the CATEGORY disclosure stays: a declining owner may still use
		// such tools, and the visitor-facing fact (diagnostic logs carry IPs)
		// must not disappear with the vendor names.
		expect(declined).toMatch(/development or code-review tools/);
		expect(declined).toMatch(/IP addresses, page URLs, and browser user-agent strings/);
		// The rest of the policy is unchanged.
		expect(declined).toContain('Resend');
	});

	// The feed (SONA-172) publishes titles, thumbnails and credits, and feed
	// readers keep copies this site cannot reach. That is a data practice a
	// visitor and a featured artist both need told, and it is only true of a fork
	// that actually serves the feed.
	it('discloses the feed, and what removal can and cannot reach, when it is published', () => {
		const text = defaultPrivacyPolicy(withEmail)
			.flatMap((s) => s.body)
			.join('\n');
		expect(text).toMatch(/feed of newly added work at \/feed\.xml/);
		expect(text).toMatch(/may keep their own copies, which this site cannot delete/);
		// The removal promise is scoped in the same breath, so it cannot be read as
		// a promise to delete copies that are no longer ours to delete.
		expect(text).toMatch(/Removal covers the copies this site itself hosts\./);
	});

	it('omits the feed paragraph — and the removal caveat with it — when the feed is off', () => {
		const off = defaultPrivacyPolicy({ ...withEmail, feedPublished: false })
			.flatMap((s) => s.body)
			.join('\n');
		expect(off).not.toMatch(/feed\.xml/);
		expect(off).not.toMatch(/Removal covers the copies/);
		// The removal paragraph itself stays — only its feed-specific caveat goes.
		expect(off).toMatch(/want your attribution corrected or your work removed/);
	});

	it('publishes the feed paragraph by default, matching the setting’s polarity', () => {
		// rssFeedEnabled is default-ON, so an options object that says nothing
		// about the feed must produce the same policy a fork with it on gets.
		const implicit = defaultPrivacyPolicy(withEmail).flatMap((s) => s.body).join('\n');
		const explicit = defaultPrivacyPolicy({ ...withEmail, feedPublished: true })
			.flatMap((s) => s.body)
			.join('\n');
		expect(implicit).toBe(explicit);
	});

	// Cloudflare injects its Web Analytics beacon into proxied responses on
	// every fork (see the CSP allowance for static.cloudflareinsights.com);
	// "no third-party analytics cookies" alone reads as weasel wording to
	// anyone with a network tab open, so the script itself must be disclosed.
	it('discloses the Cloudflare Web Analytics script and the feature integrations', () => {
		const text = defaultPrivacyPolicy(withEmail)
			.flatMap((s) => s.body)
			.join('\n');
		expect(text).toMatch(/Web Analytics script/);
		// SONA-181 self-hosted the typefaces, so Google is no longer a recipient of
		// visitor IPs and naming it would be a disclosure the site does not earn.
		expect(text).not.toMatch(/Google Fonts/);
		expect(text).toContain('Turnstile');
		expect(text).toContain('Telegram');
		expect(text).toContain('cons.fyi');
		// The integrations list reads exhaustive, so it must actually be: every
		// remote service a feature calls out to is named (SONA-167 round 1).
		// Picture lookup is an X-only ask; Bluesky posts go to entail.dev whole.
		expect(text).toMatch(/X \(formerly Twitter\) and Bluesky \(fetching the profile pictures shown on this site; X is also asked which picture a post carries\)/);
		// SONA-220: the tag-suggestion lookup sends a post or picture URL to entail.dev.
		expect(text).toMatch(/entail.dev \(an image classifier that suggests tags for artwork from its source post or the picture in it\)/);
		expect(text).toContain('FurTrack');
		expect(text).toContain('FuzzySearch');
		expect(text).toContain('Skyseek');
		// The lookup sends a copy of the image, and an unpublished one too; naming
		// the provider alone would not disclose either (SONA-156).
		// Skyseek gets the same copy in the same click, so it is named with it, along
		// with the hostname it receives and the handle lookup Bluesky gets (SONA-243).
		// A save with a Bluesky source link may ask Bluesky which account it names (SONA-245).
		expect(text).toMatch(/FuzzySearch and Skyseek \(finding where a piece was posted; when the site owner asks for a lookup, a copy of that image is sent to both, including images not published on this site, and Skyseek also receives this site's hostname with each lookup; during a lookup, the site asks Bluesky for the site owner's own matching posts and the replies to them, and for the current handles of the accounts that posted a match or that the site owner mentions in those posts and in their own replies; when the site owner saves a piece whose source link is a Bluesky post, the site may also ask Bluesky which account the link names, to check for other pieces saved with the same post\)/);
		expect(text).toMatch(/shared artist registry/);
		// SONA-244: what a lookup sends ReFurrer, and what it now sends the registry.
		expect(text).toMatch(/ReFurrer \([^)]*the ID of a matching post, never the image; [^)]*the site keeps that artist's ReFurrer ID with their entry and doesn't display it\)/);
		expect(text).toMatch(/shared artist registry \([^)]*profile links of accounts that may be the artist's when the site owner asks for a lookup/);
	});
});

describe('defaultTerms', () => {
	it('returns non-empty sections and interpolates the site name', () => {
		const sections = defaultTerms(withEmail);
		expect(sections.length).toBeGreaterThan(0);
		const text = sections.flatMap((s) => s.body).join('\n');
		expect(text).toContain('Testsona');
	});
});

describe('privacy page wiring', () => {
	// The aiToolsDisclosed gating is exercised above at the pure-function level,
	// but /privacy is its ONLY caller — deleting the prop leaves the value
	// undefined, the === false branch never fires, and a declining owner's
	// policy names the vendors anyway. Pin the call form, not the identifier.
	it('passes the disclosure flag from settings into the default policy', () => {
		const src = readFileSync(
			new URL('../routes/(public)/privacy/+page.svelte', import.meta.url),
			'utf8'
		);
		expect(src).toMatch(/aiToolsDisclosed:\s*settings\.aiPageEnabled/);
	});

	// Same failure mode for the feed flag: drop the prop and feedPublished is
	// undefined, the === false branch never fires, and a fork that turned the
	// feed off keeps a privacy policy describing one.
	it('passes the feed flag from settings into the default policy', () => {
		const src = readFileSync(
			new URL('../routes/(public)/privacy/+page.svelte', import.meta.url),
			'utf8'
		);
		expect(src).toMatch(/feedPublished:\s*settings\.rssFeedEnabled/);
	});
});

describe('metaDescription', () => {
	it('returns short text unchanged', () => {
		expect(metaDescription('Short enough.')).toBe('Short enough.');
	});

	it('cuts at a word boundary and marks the truncation', () => {
		const long = 'word '.repeat(60).trim();
		const out = metaDescription(long);
		expect(out.length).toBeLessThanOrEqual(201);
		expect(out.endsWith('\u2026')).toBe(true);
		expect(out).not.toMatch(/wor\u2026$/);
	});

	it('adds no ellipsis when nothing was removed', () => {
		expect(metaDescription('a'.repeat(200))).not.toContain('\u2026');
	});

	it('never leaves half an emoji when text without spaces is cut inside one', () => {
		// Japanese prose has no spaces, so there is no word boundary to fall back
		// to and the cut can land between an emoji's two UTF-16 code units.
		expect(metaDescription(`${'あ'.repeat(199)}🦊です`)).toBe(`${'あ'.repeat(199)}\u2026`);
		// An emoji that fits whole stays.
		expect(metaDescription(`${'あ'.repeat(198)}🦊です`)).toBe(`${'あ'.repeat(198)}🦊\u2026`);
	});

	it('keeps the text after an early space when the rest has no spaces', () => {
		expect(metaDescription(`Sona ${'あ'.repeat(300)}`)).toBe(`Sona ${'あ'.repeat(195)}\u2026`);
		// The emoji guard still applies when the cut ignores that space.
		expect(metaDescription(`Sona ${'あ'.repeat(194)}🦊です`)).toBe(`Sona ${'あ'.repeat(194)}\u2026`);
	});

	it('still ends on a whole word when the last one is long', () => {
		const start = `${'word '.repeat(33)}word`; // 169 characters
		expect(metaDescription(`${start} ${'x'.repeat(60)}`)).toBe(`${start}\u2026`);
	});
});

describe('splitParagraphs', () => {
	// Shared by the /privacy, /terms and /ai override paths, so a fix here (or a
	// regression) reaches all three at once.
	it('splits on blank lines and normalizes CRLF from textarea submissions', () => {
		expect(splitParagraphs('One.\r\n\r\nTwo.')).toEqual(['One.', 'Two.']);
	});

	it('keeps single newlines inside a paragraph (CSS renders them)', () => {
		expect(splitParagraphs('One.\nStill one.')).toEqual(['One.\nStill one.']);
	});

	it('trims surrounding blank space', () => {
		expect(splitParagraphs('\n\n  Only.  \n\n')).toEqual(['Only.']);
	});
});

describe('legalUpdatedDate', () => {
	// The "Last updated" line must come from a STABLE source, not `new Date()` at
	// render time — so a stock page (no override) always resolves to the fixed
	// per-release constant, never today's date.
	it('is the per-release defaults date when no override is set', () => {
		expect(legalUpdatedDate('', '2026-05-01')).toBe(LEGAL_DEFAULTS_UPDATED);
		expect(legalUpdatedDate('   ', '2026-05-01')).toBe(LEGAL_DEFAULTS_UPDATED);
	});

	it("is the owner's save stamp when an override is set", () => {
		expect(legalUpdatedDate('Our custom policy.', '2026-05-01')).toBe('2026-05-01');
	});

	it("returns '' (hides the line) for an override with no save stamp", () => {
		// e.g. a config-seeded override that never went through the admin editor: its
		// true edit date is unknown, so we hide the line rather than claim the
		// built-in defaults' date for custom text.
		expect(legalUpdatedDate('Seeded policy.', '')).toBe('');
	});

	it('exposes a valid YYYY-MM-DD defaults date', () => {
		expect(LEGAL_DEFAULTS_UPDATED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});
});

describe('LEGAL_DEFAULTS_UPDATED tracks the default text', () => {
	// LEGAL_DEFAULTS_UPDATED is the "Last updated" date every stock fork shows, so
	// it is only honest if it moves whenever the text does. Nothing enforced that
	// — the constant is hand-maintained and an edit that forgot it would ship a
	// stale date to every fork at once.
	//
	// So: pin a hash of the default text AND the date that goes with it. Editing
	// defaultPrivacyPolicy or defaultTerms fails this test, and the fix is to bump
	// the date constant AND both pins here in the same commit. The date pin is what
	// makes the hash pin mean anything: with only the hash, an edit that updated
	// the prose and the hash but reverted the date would pass, and every fork's
	// privacy page would show a "Last updated" line older than its own text.
	// Deliberately two assertions, not a diff — the point is to force the date
	// bump, not to review the prose.
	const RECORDED_TEXT_HASH = '9c1e3aece93b96aa8407e452970b20df088ab984448d2417743876599e8685bd';
	const RECORDED_UPDATED = '2026-12-24';

	function defaultsText(): string {
		// Fixed opts so the hash depends on the prose alone, not the caller. Both
		// variants, so an edit to the no-email contact fallback moves the hash too.
		return [withEmail, noEmail]
			.flatMap((opts) => [...defaultPrivacyPolicy(opts), ...defaultTerms(opts)])
			.flatMap((s) => [s.heading, ...s.body])
			.join('\n');
	}

	it('has not changed without a date bump', () => {
		const actual = createHash('sha256').update(defaultsText()).digest('hex');
		expect(
			actual,
			'The default legal text changed. Bump LEGAL_DEFAULTS_UPDATED in src/lib/legal.ts ' +
				'and update RECORDED_TEXT_HASH here in the same commit.'
		).toBe(RECORDED_TEXT_HASH);
		expect(
			LEGAL_DEFAULTS_UPDATED,
			'LEGAL_DEFAULTS_UPDATED moved without the text. Update RECORDED_UPDATED here ' +
				'in the same commit, or restore the date the pinned text shipped with.'
		).toBe(RECORDED_UPDATED);
	});
});

describe('UPDATING.md custom privacy lines', () => {
	// An owner with custom privacy text pastes this line in place of their own, so
	// it must say everything the built-in entry says, or the paste drops a
	// disclosure their site still makes.
	it('give the built-in FuzzySearch and Skyseek entry word for word', () => {
		const builtIn = defaultPrivacyPolicy(withEmail)
			.flatMap((s) => s.body)
			.join('\n')
			.match(/FuzzySearch and Skyseek \(.*?\), and the shared artist registry/)?.[0]
			.replace(/, and the shared artist registry$/, '');
		expect(builtIn).toBeTruthy();
		const updating = readFileSync(new URL('../../UPDATING.md', import.meta.url), 'utf-8');
		const pasted = [...updating.matchAll(/^- `(FuzzySearch and Skyseek \(.*\))`$/gm)].map((m) => m[1]);
		expect(pasted.length).toBeGreaterThan(0);
		for (const line of pasted) expect(line).toBe(builtIn);
	});

	it.each(['ReFurrer', 'the shared artist registry'])('give the built-in %s entry word for word', (name) => {
		const policy = defaultPrivacyPolicy(withEmail)
			.flatMap((s) => s.body)
			.join('\n');
		const updating = readFileSync(new URL('../../UPDATING.md', import.meta.url), 'utf-8');
		const pasted = [...updating.matchAll(/^- `(.*\))`$/gm)].map((m) => m[1]).filter((l) => l.startsWith(`${name} (`));
		expect(pasted.length).toBeGreaterThan(0);
		for (const line of pasted) expect(policy).toContain(line);
	});
});
