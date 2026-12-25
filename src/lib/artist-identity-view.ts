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
import type {
	IdentityAnswer,
	IdentityChoice,
	IdentityFinding,
	LocalArtist,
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
	const choices = finding.choices.filter((x) => x.kind !== 'person' || x.local !== null);
	return choices.length ? { ...finding, choices } : { kind: 'none', similar: null };
}

/** Why ReFurrer was asked, the first sentence of what it answered. */
function askedLine(answer: IdentityAnswer, handle: string): string {
	if (answer.registry === 'off') return m.admin_lookup_identity_asked_off();
	if (answer.registry === 'failed') return m.admin_lookup_identity_asked_failed();
	return handle ? m.admin_lookup_identity_asked({ handle }) : m.admin_lookup_identity_asked_post();
}

function chooseLine(finding: Extract<IdentityFinding, { kind: 'choose' }>, credits: boolean): string {
	const check = m.admin_lookup_identity_check_post();
	if (finding.why === 'several') {
		// A saved artist nothing is said about: naming ReFurrer's people beside them
		// would tell the owner whose account it is.
		if (finding.choices.some((x) => x.kind === 'local')) return join(m.admin_lookup_identity_several_open(), check);
		return join(credits ? m.admin_lookup_identity_several_credits() : m.admin_lookup_identity_several_account(), check);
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
			else if (credits) text = m.admin_lookup_identity_registry_credits({ name });
			else text = m.admin_lookup_identity_registry_account({ name });
			if (!mayAdd) text = join(text, m.admin_lookup_identity_poster_check());
			break;
		}
		case 'local': {
			const { name } = finding.artist;
			const { person } = finding;
			// With no person, either the registry tied the artist to the post or
			// ReFurrer did through an account the panel mustn't mention.
			if (!person) {
				text =
					answer.refurrer === 'answered'
						? m.admin_lookup_identity_local_match({ name })
						: m.admin_lookup_identity_local_registry({ name, site });
			} else {
				const line = !credits
					? m.admin_lookup_identity_local_account({ name })
					: person.account
						? m.admin_lookup_identity_local_credits({
								handle: person.account.handle,
								site: person.account.site,
								name
							})
						: m.admin_lookup_identity_local_credits_name({ name });
				text = join(askedLine(answer, handle), line);
			}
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
		settings: answer.refurrer === 'key_refused' || answer.refurrer === 'no_permission',
		people
	};
}

function accountLine(account: ShownAccount | null): string {
	return account ? m.admin_lookup_match_line({ handles: account.handle, site: account.site }) : '';
}

/** The artist a row stands for when they are already in the list. */
export function choiceLocal(choice: IdentityChoice | null): LocalArtist | null {
	if (choice?.kind === 'local') return choice.artist;
	return choice?.kind === 'person' ? choice.local : null;
}

/** The small print under one row of "Which one?". */
export function choiceMeta(choice: IdentityChoice, credits: boolean): string {
	if (choice.kind === 'local') return m.admin_lookup_identity_row_saved();
	const parts =
		choice.kind === 'registry'
			? [m.admin_lookup_identity_row_registry(), accountLine(choice.artist.account)]
			: [
					credits ? m.admin_lookup_identity_row_credits() : m.admin_lookup_identity_row_account(),
					accountLine(choice.person.account),
					choice.local ? m.admin_lookup_identity_row_local({ name: choice.local.name }) : ''
				];
	return parts.filter(Boolean).join(' · ');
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

/** Whether the form still describes the person ReFurrer named: the name or one of
 * their links is as Sona filled it. Once none is, the artist is the owner's own
 * and the person's ID mustn't be saved with them. */
export function stillThatPerson(
	person: Pick<RefurrerPerson, 'name' | 'prefill'>,
	form: { name: string } & RefurrerPerson['prefill']
): boolean {
	if (form.name.trim() === person.name.trim()) return true;
	return LINK_SITES.some(([key]) => !!person.prefill[key] && form[key]?.trim() === person.prefill[key]);
}
