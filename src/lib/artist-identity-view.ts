// What the lookup panel, New Artist, and the edit page's inline form say and offer
// about an identified artist (SONA-244). Pure, so each state is unit-tested.
//
// ReFurrer names the artist of the work only for e621. For every other site it
// names whoever posted, so "credits" is kept for the first and the rest say whose
// account it is. A service is only said to have been checked when its status
// says it was.

import * as m from '$lib/paraglide/messages';
import { getLocale } from '$lib/paraglide/runtime';
import {
	canAddPosterAsArtist,
	candidateArtists,
	joinLines,
	matchHandle,
	pickPrefillMatch,
	siteLabel,
	type LookupResponse
} from './artist-lookup';
import { onlyChoice } from './artist-identity-client';
import { furAffinityAccount } from './handle-classify';
import { socialHandle } from './social-label';
import { normalizeSocialUrl } from './social-url';
import type {
	IdentityAnswer,
	IdentityChoice,
	IdentityFinding,
	RefurrerPerson,
	ShownAccount
} from './artist-identity';

export interface IdentityNotice {
	lead: string;
	rest: string;
}

/** Sharing a new artist with the registry, offered once they are saved. */
export interface ShareStep {
	artist: { id: number; name: string };
	/** `confirm`: the artist was marked Keep private since, so the owner is asked. */
	status: 'offer' | 'sending' | 'sent' | 'failed' | 'confirm';
	/** Why it failed, where the site or the registry said. */
	reason: string | null;
}

export interface IdentityView {
	finding: IdentityFinding;
	/** The outcome line. Empty where the panel's usual line still holds. */
	text: string;
	notices: IdentityNotice[];
	/** Whether asking again can come back different. */
	retry: boolean;
	/** Whether the remedy is in Settings. */
	settings: boolean;
	/** People to link to on ReFurrer, so the owner can check them. */
	people: RefurrerPerson[];
}

function join(...parts: string[]): string {
	return parts.reduce(joinLines, '');
}

/** The finding, without anybody the panel mustn't offer. A Bluesky poster is as
 * often the commissioner as the artist, so one who isn't in the list is dropped
 * here too, whatever the endpoint sent. */
function offered(answer: IdentityAnswer, mayAdd: boolean): IdentityFinding {
	const { finding } = answer;
	if (mayAdd) return finding;
	if (finding.kind === 'new') return { kind: 'none', similar: null };
	if (finding.kind !== 'choose') return finding;
	const choices = finding.choices.filter((x) => x.kind !== 'person');
	// Anybody else in a list for one person is there by name alone, beside them.
	if (finding.why !== 'several' || !choices.length) {
		return { kind: 'none', similar: choices.find((x) => x.kind === 'registry')?.artist.name ?? null };
	}
	return choices.length === 1 ? onlyChoice(choices[0]) : { ...finding, choices };
}

/** Why ReFurrer was asked, the first sentence of what it answered. */
function askedLine(answer: IdentityAnswer, handle: string): string {
	if (answer.registry === 'off') return m.admin_lookup_identity_asked_off();
	if (answer.registry === 'failed') return m.admin_lookup_identity_asked_failed();
	return handle ? m.admin_lookup_identity_asked({ handle }) : m.admin_lookup_identity_asked_post();
}

function chooseLine(finding: Extract<IdentityFinding, { kind: 'choose' }>, credits: boolean): string {
	const check = m.admin_lookup_identity_check_post();
	// Nothing about how anybody was found: a row can be there because of an alt.
	if (finding.why === 'several') return join(m.admin_lookup_identity_several_open(), check);
	if (finding.why === 'same_name') {
		const saved = finding.choices.find((x) => x.kind === 'local');
		return saved ? join(m.admin_lookup_identity_same_name({ name: saved.artist.name }), check) : check;
	}
	const registry = finding.choices.filter((x) => x.kind === 'registry');
	const [first] = registry;
	if (!first) return check;
	const name = first.artist.name;
	const one = registry.length === 1;
	if (finding.why === 'mismatch') {
		const line = one
			? credits
				? m.admin_lookup_identity_mismatch_credits({ name })
				: m.admin_lookup_identity_mismatch_account({ name })
			: credits
				? m.admin_lookup_identity_mismatch_many_credits()
				: m.admin_lookup_identity_mismatch_many_account();
		return join(line, check);
	}
	const similar = one ? m.admin_lookup_identity_similar({ name }) : m.admin_lookup_identity_similar_many();
	const reason = one
		? credits
			? m.admin_lookup_identity_incomparable_credits()
			: m.admin_lookup_identity_incomparable_account()
		: credits
			? m.admin_lookup_identity_incomparable_many_credits()
			: m.admin_lookup_identity_incomparable_many_account();
	return join(similar, reason, check);
}

function noneLine(similar: string | null, answer: IdentityAnswer, handle: string): string {
	if (similar) return m.admin_lookup_identity_similar_unchecked({ name: similar });
	const { registry, refurrer, credits } = answer;
	if (refurrer === 'answered') {
		if (registry === 'checked') {
			return credits ? m.admin_lookup_identity_none_both() : m.admin_lookup_identity_none_both_account();
		}
		return credits ? m.admin_lookup_identity_none_refurrer() : m.admin_lookup_identity_none_refurrer_account();
	}
	if (registry !== 'checked') return '';
	return handle ? m.admin_lookup_identity_registry_none({ handle }) : m.admin_lookup_identity_registry_none_post();
}

function waitLine(seconds: number | null): string {
	if (seconds === null) return m.admin_lookup_partial_paused_hint();
	return seconds <= 60
		? m.admin_lookup_identity_wait_seconds({ count: seconds })
		: m.admin_lookup_identity_wait_minutes({ count: Math.ceil(seconds / 60) });
}

function refurrerNotice(answer: IdentityAnswer): IdentityNotice | null {
	const { credits } = answer;
	switch (answer.refurrer) {
		case 'unavailable':
			return {
				lead: credits ? m.admin_lookup_identity_down_credits() : m.admin_lookup_identity_down_account(),
				rest: ''
			};
		case 'rate_limited':
			return { lead: m.admin_lookup_identity_limited(), rest: waitLine(answer.retryAfter) };
		case 'key_refused':
			return { lead: m.admin_lookup_identity_key_refused(), rest: m.admin_lookup_identity_key_refused_hint() };
		case 'no_permission':
			return { lead: m.admin_lookup_identity_no_permission(), rest: m.admin_lookup_identity_no_permission_hint() };
		default:
			return null;
	}
}

/** What the panel shows for an identity answer, or null when the result reads as
 * it did without one: no answer, a local artist found, a clash, or a site with
 * neither service connected. */
export function identityView(data: LookupResponse): IdentityView | null {
	const answer = data.identity;
	const match = pickPrefillMatch(data.matches);
	if (!answer || !match || data.sourceClash || candidateArtists(data).length) return null;
	const mayAdd = canAddPosterAsArtist(match);
	const finding = offered(answer, mayAdd);
	const handle = matchHandle(match);
	const site = siteLabel(match.site);
	const { credits } = answer;

	const notices: IdentityNotice[] = [];
	// One failed search is enough for `failed`, so the answer can still hold an
	// artist from the registry. A person ReFurrer named has it in askedLine.
	const failed = answer.registry === 'failed';
	if (failed && (finding.kind === 'none' || finding.kind === 'choose')) {
		const someFound =
			finding.kind === 'none' ? !!finding.similar : finding.choices.some((x) => x.kind === 'registry');
		notices.push({
			lead: someFound ? m.admin_lookup_identity_registry_partial() : m.admin_lookup_identity_registry_failed(),
			rest: ''
		});
	}
	const refurrer = refurrerNotice(answer);
	if (refurrer) notices.push(refurrer);

	let text = '';
	let people: RefurrerPerson[] = [];
	switch (finding.kind) {
		case 'registry': {
			const { name } = finding.artist;
			if (finding.via === 'post') text = m.admin_lookup_identity_registry_post({ name, site });
			else text = m.admin_lookup_identity_registry_match({ name });
			if (!mayAdd) text = join(text, m.admin_lookup_identity_poster_check());
			break;
		}
		case 'local': {
			const { name } = finding.artist;
			// ReFurrer is asked only when the registry didn't tie anybody to the post.
			text =
				answer.refurrer === 'answered'
					? m.admin_lookup_identity_local_match({ name })
					: m.admin_lookup_identity_local_registry({ name, site });
			if (!mayAdd) text = join(text, m.admin_lookup_identity_poster_check());
			break;
		}
		case 'new': {
			const { person } = finding;
			const line = credits
				? m.admin_lookup_identity_new_credits({ name: person.name })
				: m.admin_lookup_identity_new_account({ name: person.name });
			text = join(askedLine(answer, handle), line);
			people = [person];
			break;
		}
		case 'choose':
			text = chooseLine(finding, credits);
			people = finding.choices.flatMap((x) => (x.kind === 'person' ? [x.person] : []));
			break;
		case 'none':
			// The usual Bluesky line warns that the poster may not be the artist, which
			// matters more than what the registry didn't have.
			if (mayAdd || finding.similar) text = noneLine(finding.similar, answer, handle);
	}
	if (!text && notices.length === 0) return null;
	return {
		finding,
		text,
		notices,
		retry: notices.length > 0 || (failed && finding.kind === 'new'),
		settings: answer.refurrer === 'key_refused',
		people
	};
}

function accountLine(account: ShownAccount | null): string {
	return account ? m.admin_lookup_match_line({ handles: account.handle, site: account.site }) : '';
}

/** The small print under one row of "Which one?". */
export function choiceMeta(choice: IdentityChoice, credits: boolean): string {
	if (choice.kind === 'local') return m.admin_lookup_identity_row_saved();
	const parts =
		choice.kind === 'registry'
			? [m.admin_lookup_identity_row_registry(), accountLine(choice.artist.account)]
			: [
					credits ? m.admin_lookup_identity_row_credits() : m.admin_lookup_identity_row_account(),
					accountLine(choice.person.account)
				];
	return parts.filter(Boolean).join(' · ');
}

/** What to tell the owner when saving a registry artist changed one who was already
 * in the list, in New Artist's words. Empty for a new one. */
export function savedOverLine(artist: { name: string; status: string | null }): string {
	if (artist.status === 'linked') return m.admin_new_artist_linked({ name: artist.name });
	return artist.status === 'reused' ? m.admin_new_artist_reused({ name: artist.name }) : '';
}

const LINK_SITES = [
	['furaffinity', 'FurAffinity'],
	['bluesky', 'Bluesky'],
	['twitter', 'Twitter']
] as const;

function list(items: string[]): string {
	return new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(items);
}

/** The sites whose links Sona filled, as one phrase. Empty when it filled none. */
export function filledSites(prefill: RefurrerPerson['prefill']): string {
	return list(LINK_SITES.filter(([key]) => prefill[key]).map(([, site]) => site));
}

/** What Sona filled from ReFurrer and who is answerable for it. Names only what
 * was filled: many people have no link Sona may use. */
export function refurrerGuessLine(filled: { name: boolean } & RefurrerPerson['prefill']): string {
	const links = LINK_SITES.filter(([key]) => filled[key]).map(([, site]) => site);
	const fields = [
		...(filled.name ? [m.admin_new_artist_refurrer_field_name()] : []),
		...links.map((site) => m.admin_new_artist_refurrer_field_link({ site }))
	];
	if (fields.length === 0) return '';
	return fields.length === 1
		? m.admin_new_artist_refurrer_guess_one({ field: fields[0] })
		: m.admin_new_artist_refurrer_guess({ fields: list(fields) });
}

/** A FurAffinity gallery, scraps, or favorites link, rewritten as the profile link
 * of the account it belongs to. */
const FA_SECTION = /^((?:https?:)?(?:\/\/)?(?:[\w-]+\.)*furaffinity\.net)\/(?:gallery|scraps|favorites)\//i;

/** The account a link or handle goes to, however it's written: a full or bare
 * profile link, a subdomain, an @, letter case, and on FurAffinity underscores and
 * a gallery, scraps, or favorites link. It's read from the link as the save stores
 * it, so one the save drops, as javascript://twitter.com/inkfox, goes to nobody. A
 * value that names no account on the site is compared as typed. */
function linkAccount(site: keyof RefurrerPerson['prefill'], value: string): string {
	const trimmed = value.trim();
	const profile = site === 'furaffinity' ? trimmed.replace(FA_SECTION, '$1/user/') : trimmed;
	const handle = (socialHandle(site, normalizeSocialUrl(site, profile)) ?? trimmed).toLowerCase();
	return site === 'furaffinity' ? furAffinityAccount(handle) : handle;
}

/** Whether the form still describes the person ReFurrer named: the name or one of
 * their links is as ReFurrer has it. Once none is, the artist is the owner's own
 * and the person's ID mustn't be saved with them. A link that goes to another
 * account on a site where they have one is somebody else whatever the name says:
 * many artists share a name. That holds whoever typed it, the owner or Sona, and
 * so does a link to their own account tying the form to them. An empty field, or
 * a site they have no link for, says nothing about who it is.
 *
 * `person.prefill` holds ReFurrer's first open account on each site, not only the
 * links Sona filled. Alts are left out, so a link to one of their alts drops the ID:
 * that errs toward saving no ID rather than the wrong one. */
export function stillThatPerson(
	person: Pick<RefurrerPerson, 'name' | 'prefill'>,
	form: { name: string } & RefurrerPerson['prefill']
): boolean {
	const held = LINK_SITES.flatMap(([key]) => {
		const filled = person.prefill[key];
		const value = form[key]?.trim();
		return filled && value ? [linkAccount(key, value) === linkAccount(key, filled)] : [];
	});
	if (held.includes(false)) return false;
	return form.name.trim() === person.name.trim() || held.length > 0;
}
