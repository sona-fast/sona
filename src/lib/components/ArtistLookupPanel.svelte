<script lang="ts">
	// The "Look up artist" result panel (SONA-156), shared by the upload page and
	// the image edit page. It renders a lookup's state and reports what the
	// operator chose; it owns no form fields of its own — every prefill and every
	// artist change happens in the page, so the two pages keep their own idea of
	// what "empty" means and what a click may overwrite.
	import { tick, untrack } from 'svelte';
	import { Check, ExternalLink, Globe, Info, Loader2 } from 'lucide-svelte';
	import * as m from '$lib/paraglide/messages';
	import BlueskyIcon from '$lib/components/icons/BlueskyIcon.svelte';
	import FurAffinityIcon from '$lib/components/icons/FurAffinityIcon.svelte';
	import TwitterIcon from '$lib/components/icons/TwitterIcon.svelte';
	import {
		addOtherPosterSeed,
		bandLabel,
		canAddPosterAsArtist,
		candidateArtists,
		creditedPicks,
		defaultCreditedPick,
		clashStatusLine,
		clearedLine,
		differingAccounts,
		differingAccountName,
		existingArtistText,
		failReasonHint,
		identityRequest,
		isCrossSiteAmbiguity,
		matchForArtist,
		matchHandle,
		matchHandles,
		matchKey,
		matchWhoKind,
		nameMatchArtists,
		namesNoSite,
		noMatchCanRetry,
		pickPrefillMatch,
		possibleExistingText,
		possibleOffer,
		possibleOfferUnchecked,
		postDateToInput,
		ratingLabel,
		resolveOutcome,
		retryCanSucceed,
		seedStatusKind,
		siteLabel,
		statusLineKind,
		statusSentence,
		unansweredCanRetry,
		unansweredNotice,
		unansweredService,
		upstreamReasonBody,
		type ArtistChoice,
		type LookupCleared,
		type LookupEdited,
		type LookupFields,
		type LookupMatch,
		type LookupResponse,
		type LookupSite,
		type LookupState,
		type NewArtistSeed,
		type SeedEdited,
		type SourceClash
	} from '$lib/artist-lookup';
	import { choiceKey } from '$lib/artist-identity-client';
	import { choiceMeta, identityView, type ShareStep } from '$lib/artist-identity-view';
	import type { RefurrerPerson, RegistryCandidate } from '$lib/artist-identity';

	interface Props {
		lookup: LookupState;
		/** Multi-tile only: the parent tile's file name, appended to the eyebrow. */
		fileName?: string;
		/** What the page's prefill actually wrote, for the status line. This record
		 * is immutable — it describes the lookup, not the form as it stands now. */
		filled?: LookupFields;
		/** Which of the two fields holds the operator's own text: one they typed
		 * over since, or one they filled that no lookup had. An edited field is
		 * no longer the lookup's, so the sentence stops claiming it, stops saying
		 * it was left alone, and stops saying Sona cleared it. */
		edited?: LookupEdited;
		/** What the page seeded into an inline new-artist form, for the status
		 * line — the seed is subject to the same never-overwrite rule, so the
		 * sentence has to say which of the two fields it actually filled. */
		seeded?: NewArtistSeed;
		/** Which of the two fields this result EMPTIED, because the last lookup
		 * filled them and this one has nothing to put in their place (SONA-220).
		 * A snapshot like `filled`: the sentence says what this result did. Read
		 * against `edited`, which is live — a field the operator has filled since
		 * is theirs, and no sentence may still say Sona cleared it. */
		cleared?: LookupCleared;
		/** `edited`, for the seeded fields — same rule, same reason. */
		seedEdited?: SeedEdited;
		/** The artist currently applied from this result, if any. */
		appliedArtist?: { id: number; name: string } | null;
		/** The page selected that artist itself when the result landed, with no
		 * click, so the panel says so. Upload page only. */
		artistSelected?: boolean;
		/** This result took out the artist an earlier lookup selected. */
		artistCleared?: boolean;
		/** The image is private and the file went out anyway — say so. */
		privateNotice?: boolean;
		/** The edit page fills only empty fields and never touches the artist, so
		 * its status line says what it left alone rather than what it changed. */
		editMode?: boolean;
		/** Why the image being edited can't become a variant of another piece, or
		 * null when it can: it has variants of its own, it's linked to a commission
		 * entry, or it's a character's reference sheet. The save refuses each of
		 * those, so the clash panel shows this line instead of "Add as a variant". */
		variantBlockedLine?: string | null;
		onclose: () => void;
		onretry: () => void;
		oncancel: () => void;
		onuseartist: (artist: { id: number; name: string }) => void;
		onaddnew: (seed: { handle: string; site: LookupSite; linkable: boolean }) => void;
		onaddvariant: (clash: SourceClash) => void;
		/** What an inline form holds from ReFurrer, said in place of the seeded
		 * sentence. Edit page only. */
		personLine?: string;
		/** Sharing the artist just created from this result. Upload page only. */
		share?: ShareStep | null;
		onshare?: () => Promise<void>;
		/** Save a registry artist to this site and use them. Resolves to false when
		 * that failed, and never rejects. */
		onimport: (artist: RegistryCandidate) => Promise<boolean>;
		/** Start a new artist from the person ReFurrer named. */
		onaddperson: (person: RefurrerPerson) => void;
		/** The request for who drew the post is still out. The matches are shown and
		 * the artist part waits, so no offer is shown and then taken back. */
		identityWaiting?: boolean;
		/** Ask who drew the post again, without sending the image. Never rejects. */
		onaskagain: () => Promise<void>;
	}

	let {
		lookup,
		fileName = '',
		filled = {},
		edited = {},
		cleared = {},
		seeded = {},
		seedEdited = {},
		appliedArtist = null,
		artistSelected = false,
		artistCleared = false,
		privateNotice = false,
		editMode = false,
		variantBlockedLine = null,
		onclose,
		onretry,
		oncancel,
		onuseartist,
		onaddnew,
		onaddvariant,
		personLine = '',
		share = null,
		onshare,
		onimport,
		onaddperson,
		identityWaiting = false,
		onaskagain
	}: Props = $props();

	const data = $derived(lookup.kind === 'results' ? lookup.data : null);
	const prefill = $derived(data ? pickPrefillMatch(data.matches) : null);
	const handle = $derived(matchHandle(prefill));
	const outcome = $derived(data ? resolveOutcome(data) : 'none');
	const candidates = $derived<ArtistChoice[]>(data ? candidateArtists(data) : []);
	// The handle in the "already in your list" line comes from the match whose
	// hit produced that candidate, not from the prefill match: the candidates are
	// unioned across every confident match, so pairing the prefill handle with a
	// candidate's name can read "alice is already in your list as Bob".
	const existing = $derived(candidates.length === 1 ? candidates[0] : null);
	const existingText = $derived(data && existing ? existingArtistText(data, existing) : '');
	const crossSite = $derived(data ? isCrossSiteAmbiguity(data) : false);
	const nameHits = $derived(data ? nameMatchArtists(data) : []);
	const clash = $derived(data?.sourceClash ?? null);
	// Who drew the post, where the artist list had no answer (SONA-244). Null
	// leaves everything below as it reads without one.
	const identity = $derived(data ? identityView(data) : null);
	const finding = $derived(identity?.finding ?? null);
	const choices = $derived(finding?.kind === 'choose' ? finding.choices : []);
	const credits = $derived(data?.identity?.credits === true);
	// A result that is asked who drew it changes in parts, so the live region below
	// reads out only what changed: the matches first, then the answer.
	const asked = $derived(!!data && identityRequest(data) !== null);
	// Only while the select still holds that artist: the step says they are set.
	const shareStep = $derived(share && appliedArtist?.id === share.artist.id ? share : null);
	// Under a clash the post the endpoint checked is the prefill row: the
	// confident one, or the possible one once its offer is accepted. It sits with
	// the piece it is already the source of; any other post goes under its own
	// heading, so the operator can tell which post the eyebrow is about.
	const clashPost = $derived(clash && prefill ? prefill : null);
	const mainRows = $derived(data ? (clashPost ? [clashPost] : data.matches) : []);
	const otherRows = $derived(data && clashPost ? data.matches.filter((x) => x !== clashPost) : []);
	// The one account the possible rows name, when no confident row offers
	// anybody. The button is all it does: the pages fill the form from that post
	// only once the operator clicks, and the result then reads as confident.
	const possible = $derived(data ? possibleOffer(data) : null);
	const possibleText = $derived(
		data && possible?.artist
			? possibleExistingText(data, { match: possible.match, artist: possible.artist })
			: ''
	);
	// The offer the endpoint could not check against the gallery, and so the
	// panel does not make. Said in the partial notice, with Try again.
	const unchecked = $derived(data ? possibleOfferUnchecked(data) : false);
	// A result one of the two services did not contribute to. The rows are real
	// and everything below works on them; the notice says which sites they do not
	// cover, so a short list is not read as the whole search.
	const unanswered = $derived(data ? unansweredService(data) : null);
	// The warning sentence as `lead`, then the reason the failed arm gives for the
	// same failure and the notice's own advice as `rest`.
	const unansweredText = $derived(data ? unansweredNotice(data) : null);
	const unansweredRetry = $derived(data ? unansweredCanRetry(data) : false);
	// The same notice over a no-match, where Bluesky going unsearched is its whole
	// Skyseek half, and whether Try again there can come back different.
	const noMatchNotice = $derived(lookup.kind === 'no_match' ? unansweredNotice(lookup) : null);
	const noMatchRetry = $derived(lookup.kind === 'no_match' ? noMatchCanRetry(lookup) : false);
	// Two confident matches on two sites naming different accounts. Under the
	// ambiguous outcome, only an account no pick stands for: the pick list already
	// asks which of the picks it is.
	const differing = $derived(data ? differingAccounts(data) : null);
	// When that callout disagrees with the one local artist on offer, the other
	// account, if it fills the form and may be added, is offered as a new artist
	// beside "Use {name}", so the operator decides between the two.
	const otherPoster = $derived(data ? addOtherPosterSeed(data) : null);
	const siteCount = $derived(data ? new Set(data.matches.map((x) => x.site)).size : 0);
	const statusKind = $derived(
		statusLineKind(filled, { clash: !!clash, edited, cleared })
	);
	// The one sentence for that kind, from the mapping the upload page's
	// announcement reads too — picked by hand on either side, the two named
	// different reasons for the same move (SONA-220).
	const statusText = $derived(
		statusSentence(statusKind, prefill?.site ?? null, { editMode })
	);
	// The kinds that report an emptied field and NOTHING else, off the same test
	// the mapping uses to answer them without a site: a second list here could
	// disagree with that one about which kinds get rendered in their own
	// paragraph, and the sentence would land in the arm that has no site to name.
	const emptiedOnly = $derived(namesNoSite(statusKind));
	// The offer rests on a possible match, which is only ever the operator's own
	// post (see `isConfident`). The band sits in the row's small print, under a
	// panel that has already filled a date and may have set the artist, so the
	// one check that matters is said outright.
	// The row behind the one artist on offer counts too: a strong match from
	// another site can fill the form while a possible match on the operator's
	// own post is what names the artist.
	// A row the operator confirmed by accepting the offer is not asked about
	// again: that click was the check.
	const possibleCheck = $derived.by(() => {
		if (possible) return true;
		const unchecked = (match: LookupMatch | null | undefined) =>
			match?.band === 'possible' && match.confirmed !== true;
		return unchecked(prefill) || (!!data && !!existing && unchecked(matchForArtist(data, existing.id)));
	});
	// What the page did to the artist select when this result landed.
	const artistLine = $derived(
		artistSelected && appliedArtist
			? m.admin_lookup_status_artist_set({ name: appliedArtist.name })
			: artistCleared
				? m.admin_lookup_status_artist_moved()
				: ''
	);
	// Both of those as the clash panel's one line.
	const clashStatus = $derived(
		clash
			? clashStatusLine(statusKind, prefill?.site ?? null, {
					selected: artistSelected && appliedArtist ? appliedArtist.name : null,
					cleared: artistCleared
				})
			: ''
	);
	// The same fields, said without a reason, for the searching arm: a move onto
	// a tile whose lookup is still out empties them right then, and every
	// status-line sentence blames a lookup that has not answered yet ("because
	// this lookup filled neither one"). Off the chooser the upload page's own
	// announcement of that move reads, so the two name the same fields.
	const movedEmptied = $derived(clearedLine(cleared, edited));
	// Every sentence that reports a field going blank, and not only the three
	// that report nothing else — the single answer to "does this line describe a
	// change the operator's fields just made".
	const reportsEmptied = $derived(
		emptiedOnly ||
			statusKind === 'url_and_date_emptied' ||
			statusKind === 'date_and_url_emptied' ||
			statusKind === 'clash_emptied' ||
			statusKind === 'clash_date_url_emptied'
	);
	// The advice under the failed arm's lead, from `failReasonHint`, which the
	// partial notice's reasons share a mapping with. Held as text so the emptied
	// sentence can go ABOVE it: a parent move onto a tile whose lookup failed
	// empties the fields, and what just happened to the form is read before what
	// to do about the failure.
	const failedHint = $derived(lookup.kind !== 'failed' ? '' : failReasonHint(lookup.reason));
	const seedKind = $derived(seedStatusKind(seeded, seedEdited));
	// The "Sets the artist to {name}." sentence and the button it
	// names render on the same condition, so the button can describe itself with
	// it — an operator who tabs straight to the action row otherwise hears only
	// "Use {name}", with nothing saying what pressing it does. The one candidate,
	// or the known artist a possible match offers.
	const hintArtist = $derived(
		outcome === 'existing'
			? (candidates[0] ?? null)
			: finding?.kind === 'local'
				? finding.artist
				: (possible?.artist ?? null)
	);
	const artistHintShown = $derived(editMode && !appliedArtist && !!hintArtist);
	// "{artist} · {w} x {h} · {n} variants", with any part dropped when the row
	// has no answer for it rather than spelled out as a blank. A piece with no
	// variants says nothing about them.
	const clashMeta = $derived.by(() => {
		if (!clash) return '';
		const parts: string[] = [];
		if (clash.artistName) parts.push(clash.artistName);
		if (clash.width && clash.height) {
			parts.push(m.admin_lookup_clash_dimensions({ width: clash.width, height: clash.height }));
		}
		// Null is a count the endpoint could not read: no number, not "0 variants".
		if (clash.variantCount) parts.push(m.admin_lookup_variants({ count: clash.variantCount }));
		return parts.join(' · ');
	});

	// The ambiguous state's radio list. Reset whenever the result changes so a
	// stale pick can't be applied to a different lookup.
	let picked = $state('');
	// The accounts the operator's post credits, when it credits several: the same
	// kind of list, with an account that is not in the artist list yet as a pick
	// of its own. It opens on the one artist already in the list, when there is
	// exactly one, and the click that applies it is still the operator's.
	const credited = $derived(data ? creditedPicks(data) : []);
	let pickedCredit = $state('');
	// The registry's artists and ReFurrer's, when the operator has to say which.
	// It opens on nobody: neither service is sure.
	let pickedKey = $state('');
	const pickedChoice = $derived(choices.find((x) => choiceKey(x) === pickedKey) ?? null);
	const pickedSaved = $derived(pickedChoice?.kind === 'local' ? pickedChoice.artist : null);
	$effect(() => {
		void data;
		picked = '';
		pickedKey = '';
		const picks = data ? creditedPicks(data) : [];
		// An artist the operator just created from this list is the pick: the
		// result changed under them, and the list must not fall back to nothing.
		// Untracked, so applying an artist does not reset either list.
		const applied = untrack(() => appliedArtist);
		const made = picks.find((p) => p.kind === 'artist' && p.id === applied?.id);
		pickedCredit = made?.key ?? defaultCreditedPick(picks);
	});

	const pickedArtist = $derived(candidates.find((c) => String(c.id) === picked) ?? null);
	const pickedCredited = $derived(credited.find((c) => c.key === pickedCredit) ?? null);

	function useSelected() {
		if (pickedArtist) onuseartist({ id: pickedArtist.id, name: pickedArtist.name });
	}

	// Try again swaps the button the operator is standing on for the searching
	// arm, so without this focus drops to <body> and the next Tab restarts at the
	// top of the page (2.4.3). Every Try again goes through here and lands on
	// Cancel, the one action the searching arm offers.
	let cancelButton = $state<HTMLButtonElement | null>(null);
	// Cancel goes too, once the retried lookup settles, and focus would drop to
	// <body> again. Close is the one control every settled arm draws, so focus
	// lands there. Only when focus has actually dropped: an operator who moved it
	// somewhere else while the search was out keeps it there. Not $state: only
	// the effect below reads it, and only when the lookup changes.
	let retryPending = false;
	let panelEl = $state<HTMLDivElement | null>(null);
	async function retry() {
		retryPending = true;
		onretry();
		await tick();
		cancelButton?.focus();
	}
	$effect(() => {
		const kind = lookup.kind;
		if (kind === 'searching' || !retryPending) return;
		retryPending = false;
		if (kind === 'idle') return;
		const active = document.activeElement;
		if (active && active !== document.body) return;
		panelEl?.querySelector<HTMLButtonElement>('[data-lookup-close]')?.focus();
	});

	// Each request by the matches of the result it is for, not a flag: the panel
	// can move on to another file's result and start one there, then come back.
	// The answer to Try again replaces the result, and the save it sent is still
	// running. Only a request's own entry goes when it ends.
	type Matches = LookupResponse['matches'];
	let asking = $state.raw(new Set<Matches>());
	let importing = $state.raw(new Set<Matches>());
	let importFailed = $state.raw(new Set<Matches>());
	const isAsking = $derived(!!data && asking.has(data.matches));
	const isImporting = $derived(!!data && importing.has(data.matches));
	const adding = (set: Set<Matches>, matches: Matches) => new Set(set).add(matches);
	const without = (set: Set<Matches>, matches: Matches) => new Set([...set].filter((m) => m !== matches));

	// The answer to who drew the post swaps buttons in where Close or Try again
	// stood, so a click already on its way there could save an artist. For this long
	// after it, a pointer click on a button it brought in does nothing.
	const ANSWER_REFLEX_MS = 500;
	let actionsEl = $state<HTMLDivElement | null>(null);
	// Not reactive: only the two functions below read them. `standing` holds the
	// buttons from before the answer with their words, since one can stay in place
	// and come to mean somebody else.
	let answeredAt = -Infinity;
	let standing = new Map<Element, string | null>();
	let before: Pick<LookupResponse, 'matches' | 'identity'> | null = null;
	$effect.pre(() => {
		// By its matches: an answer replaces the result it belongs to, not the lookup.
		// Another file's result, with its answer already in, is a different one.
		const now = data && { matches: data.matches, identity: data.identity };
		const sameResult = now?.matches === before?.matches;
		const answered = sameResult && now?.identity !== before?.identity;
		before = now;
		if (!sameResult) answeredAt = -Infinity;
		if (!answered) return;
		answeredAt = performance.now();
		const buttons = untrack(() => actionsEl)?.querySelectorAll('button, a') ?? [];
		standing = new Map([...buttons].map((el) => [el, el.textContent]));
	});
	function blockReflexClick(event: MouseEvent) {
		// A keyboard activation carries detail 0: it can't land on the wrong button.
		if (event.detail === 0 || performance.now() - answeredAt >= ANSWER_REFLEX_MS) return;
		const target = event.target instanceof Element ? event.target.closest('button, a') : null;
		if (!target || standing.get(target) === target.textContent) return;
		event.preventDefault();
		event.stopPropagation();
	}

	/** Put focus back once a request replaced the button that sent it. Focus the
	 * operator moved somewhere else stays there (2.4.3). */
	async function keepFocus() {
		await tick();
		const active = document.activeElement;
		if (active && active !== document.body) return;
		(
			document.getElementById('lookup-applied-artist') ??
			panelEl?.querySelector<HTMLButtonElement>('[data-lookup-close]')
		)?.focus();
	}

	async function askAgain() {
		const asked = data?.matches;
		if (!asked || asking.has(asked)) return;
		asking = adding(asking, asked);
		await onaskagain();
		asking = without(asking, asked);
		await keepFocus();
	}

	async function importArtist(artist: RegistryCandidate) {
		const from = data?.matches;
		if (!from || importing.has(from)) return;
		importing = adding(importing, from);
		importFailed = without(importFailed, from);
		const saved = await onimport(artist);
		importing = without(importing, from);
		if (!saved) importFailed = adding(importFailed, from);
		await keepFocus();
	}

	async function useChoice() {
		// Nothing else in the list goes through while a pick is saving.
		if (isImporting) return;
		if (pickedChoice?.kind === 'registry') await importArtist(pickedChoice.artist);
		else if (pickedSaved) {
			onuseartist({ id: pickedSaved.id, name: pickedSaved.name });
			await keepFocus();
		} else if (pickedChoice?.kind === 'person') onaddperson(pickedChoice.person);
	}

	async function shareArtist() {
		if (share?.status === 'sending') return;
		await onshare?.();
		await keepFocus();
	}

	/** The metadata line under a result row, with unknown segments dropped
	 * rather than spelled out as blanks. Each part is drawn unbroken, so a
	 * narrow row wraps between parts and never inside the date. */
	function metaFor(match: Pick<LookupMatch, 'band' | 'postedAt' | 'rating'>) {
		const parts: string[] = [];
		const band = bandLabel(match.band);
		if (band) parts.push(band);
		const date = postDateToInput(match.postedAt);
		if (date) parts.push(m.admin_lookup_posted({ date }));
		if (match.rating) parts.push(ratingLabel(match.rating));
		return parts;
	}
</script>

<!-- The panel and its live region are ALWAYS in the DOM, collapsed to nothing
     while idle. A role="status" inserted together with its first content is
     commonly missed by screen readers, and that first content is "Sending the
     image to FuzzySearch and Skyseek." — the one message that says the lookup
     started.

     The region is atomic, except under a result that is asked who drew it, whose
     answer comes later than its matches. So every change to the status line
     re-speaks the whole panel. What the lookup filled is a fixed record and only
     the edited-since flags move, and a flag flips the first time a field holds text of the
     operator's and not again: the tag half is dropped by the first keystroke
     over a filled field, and the typed-into half is latched by the page on the
     first non-empty input rather than derived from the text, so deleting what
     they typed does not flip it back (SONA-220). An operator revising a field
     hears the panel once for it, not once per keystroke. -->
<div
	bind:this={panelEl}
	class="lookup-panel"
	class:idle={lookup.kind === 'idle' && !movedEmptied && !artistCleared}
	role="region"
	aria-label={m.admin_lookup_panel_label()}
>
	<div class="lookup-body" role="status" aria-atomic={asked ? 'false' : undefined}>
		{#if lookup.kind !== 'idle'}
			{#if lookup.kind === 'searching'}
				<div class="lookup-eyebrow">{m.admin_lookup_searching_eyebrow()}</div>
				<div class="skeletons" aria-hidden="true">
					<span class="skeleton"></span>
					<span class="skeleton"></span>
					<span class="skeleton"></span>
				</div>
				<!-- The spinner belongs to the progress the line describes, not to the
				     Cancel button, where it read as "cancelling in progress". -->
				<p class="lookup-status searching-line">
					<Loader2 size={14} class="spin" aria-hidden="true" />
					{m.admin_lookup_searching_body()}
				</p>
				<!-- A parent move onto a tile whose own lookup is still out empties
				     what the last lookup filled, and this arm used to say
				     nothing about it: the two fields went blank while the panel talked
				     only about the search, so a sighted operator saw nothing until the
				     result landed. The reasonless sentence, not the status line's:
				     nothing is settled about a lookup still running. Under the progress
				     line, the way the no-match and failed arms put it under their
				     lead. -->
				{#if movedEmptied}
					<p class="lookup-status lookup-emptied">{movedEmptied}</p>
				{/if}
				{#if artistCleared}
					<p class="lookup-status lookup-emptied">{m.admin_lookup_status_artist_moved()}</p>
				{/if}
			{:else if lookup.kind === 'no_match'}
				<div class="lookup-eyebrow">{m.admin_lookup_no_match_eyebrow()}</div>
				<!-- Bluesky is on the list of sites only when Skyseek answered: the
				     sentence must not say a site was checked when nobody looked. -->
				<p class="lookup-lead">
					{lookup.blueskySearched
						? m.admin_lookup_no_match_body_bluesky()
						: m.admin_lookup_no_match_body()}
				</p>
				<!-- Skyseek shares FuzzySearch's switch, so Bluesky going unsearched
				     means Skyseek did not answer. Said outright: leaving Bluesky off
				     the list above does not tell the operator it was skipped. A file
				     Skyseek refused says so too, since nothing else says why Try
				     again is missing. -->
				{#if noMatchNotice}
					<p class="lookup-status">{noMatchNotice.lead}</p>
					{#if noMatchNotice.rest}
						<p class="lookup-status">{noMatchNotice.rest}</p>
					{/if}
				{/if}
				<!-- A no-match is a result with nothing to prefill, so it empties what
				     the last lookup filled. Said here, above the hint: the operator
				     watches the two fields go blank and this arm carries no status
				     line of its own. -->
				{#if emptiedOnly}
					<p class="lookup-status lookup-emptied">{statusText}</p>
				{/if}
				{#if artistCleared}
					<p class="lookup-status lookup-emptied">{m.admin_lookup_status_artist_moved()}</p>
				{/if}
				<p class="lookup-status">{m.admin_lookup_no_match_hint()}</p>
			{:else if lookup.kind === 'failed'}
				{#if lookup.reason === 'rate_limited'}
					<div class="lookup-eyebrow warn">{m.admin_lookup_paused_eyebrow()}</div>
					<p class="lookup-lead">{upstreamReasonBody(lookup.reason)}</p>
				{:else if lookup.reason === 'key_refused'}
					<div class="lookup-eyebrow warn">{m.admin_lookup_refused_eyebrow()}</div>
					<p class="lookup-lead">{upstreamReasonBody(lookup.reason)}</p>
				{:else if lookup.reason === 'too_large'}
					<div class="lookup-eyebrow warn">{m.admin_lookup_too_large_eyebrow()}</div>
					<p class="lookup-lead">{upstreamReasonBody(lookup.reason)}</p>
				{:else if lookup.reason === 'invalid_image'}
					<div class="lookup-eyebrow warn">{m.admin_lookup_failed_eyebrow()}</div>
					<p class="lookup-lead">{upstreamReasonBody(lookup.reason)}</p>
				{:else if lookup.reason === 'no_key'}
					<!-- The key went away after the page loaded, so the button is still
					     here. Nothing was sent, and the remedy is Settings, not a retry. -->
					<div class="lookup-eyebrow warn">{m.admin_lookup_no_key_eyebrow()}</div>
					<p class="lookup-lead">{m.admin_lookup_no_key_body()}</p>
				{:else if lookup.reason === 'gone'}
					<!-- The image was deleted between the page load and the click. Nothing
					     was sent, FuzzySearch never saw it, and a retry would hit the same
					     missing row — so the body sends the operator to All Images, and
					     Close is the only action below. -->
					<div class="lookup-eyebrow warn">{m.admin_lookup_gone_eyebrow()}</div>
					<p class="lookup-lead">{m.admin_lookup_gone_body()}</p>
				{:else if lookup.reason === 'from_commission'}
					<!-- The piece was linked to an entry after this page loaded, so the
					     button is still here. Nothing was sent, and Close is the only
					     action below: the entry already names the artist. -->
					<div class="lookup-eyebrow">{m.admin_lookup_off_eyebrow()}</div>
					<p class="lookup-lead">{m.admin_lookup_off_commission()}</p>
				{:else if lookup.reason === 'signed_out'}
					<div class="lookup-eyebrow warn">{m.admin_lookup_signed_out_eyebrow()}</div>
					<p class="lookup-lead">{m.admin_lookup_signed_out_body()}</p>
				{:else}
					<div class="lookup-eyebrow">{m.admin_lookup_failed_eyebrow()}</div>
					<p class="lookup-lead">{m.admin_lookup_failed_body()}</p>
				{/if}
				<!-- A failure fills nothing, but a parent move onto a tile that failed
				     still empties what the last lookup filled. This arm carries
				     no status line of its own, so the sentence renders here — above the
				     advice, because the fields went blank under the operator and that is
				     the part nothing else on screen reports. -->
				{#if emptiedOnly}
					<p class="lookup-status lookup-emptied">{statusText}</p>
				{/if}
				{#if artistCleared}
					<p class="lookup-status lookup-emptied">{m.admin_lookup_status_artist_moved()}</p>
				{/if}
				{#if failedHint}
					<p class="lookup-status">{failedHint}</p>
				{/if}
			{:else if data}
				{#if clash}
					<div class="lookup-eyebrow warn">{m.admin_lookup_clash_eyebrow()}</div>
				{:else}
					<div class="lookup-eyebrow">
						{m.admin_lookup_found_on_sites({ count: siteCount })}{#if fileName}
							<span class="eyebrow-file">{m.admin_lookup_eyebrow_file({ fileName })}</span>
						{/if}
					</div>
				{/if}

				<!-- Above the rows it qualifies: "these are Bluesky posts only" is read
				     before the list it is about. -->
				<!-- Only the first sentence is the warning. The reason and the advice
				     under it read in the body style, and both stay inside the status
				     region with it. -->
				{#if unansweredText || unchecked}
					<div class="lookup-partial">
						{#if unansweredText}
							<p class="lookup-partial-lead">{unansweredText.lead}</p>
							{#if unansweredText.rest}
								<p class="lookup-partial-rest">{unansweredText.rest}</p>
							{/if}
						{/if}
						{#if unchecked}
							<p class="lookup-partial-lead">{m.admin_lookup_possible_unchecked()}</p>
						{/if}
					</div>
				{/if}

				<!-- What the identity check couldn't find out, in the same place. -->
				{#if identity?.notices.length}
					<div class="lookup-partial">
						{#each identity.notices as notice (notice.lead)}
							<p class="lookup-partial-lead">{notice.lead}</p>
							{#if notice.rest && !isAsking}<p class="lookup-partial-rest">{notice.rest}</p>{/if}
						{/each}
						{#if isAsking}
							<p class="lookup-partial-rest">{m.admin_lookup_identity_asking()}</p>
						{/if}
					</div>
				{/if}

				<ul class="match-list" class:with-piece={!!clash}>
					{#if clash}
						<!-- The piece itself, first in the list with the post that names it
						     as its source, so the operator recognizes it without opening it.
						     It shares the rows' leading column: the thumbnail and each site
						     mark sit in the same slot, so the title and the handles start on
						     one edge. The thumbnail is decorative: the title beside it names
						     the piece, and the title is the link that opens it. A new tab,
						     like the post links: this page holds unsaved work. -->
						<li class="match-row">
							{#if clash.thumbnailUrl}
								<img class="clash-thumb" src={clash.thumbnailUrl} alt="" />
							{:else}
								<span class="clash-thumb" aria-hidden="true"></span>
							{/if}
							<span class="match-id">
								<!-- Heard before the title, so the piece is not taken for
								     another post. -->
								<span class="sr-only">{m.admin_lookup_clash_piece_sr()}{' '}</span>
								<a
									class="clash-title"
									href="/admin/images/{clash.imageId}/edit"
									target="_blank"
									rel="noopener noreferrer"
									>{clash.title}<ExternalLink size={12} aria-hidden="true" /><span class="sr-only"
										>{' '}{m.link_opens_new_tab()}</span
									></a
								>
								{#if clashMeta}<span class="match-meta">{clashMeta}</span>{/if}
							</span>
						</li>
					{/if}
					{#each mainRows as match (matchKey(match))}
						{@render matchRow(match)}
					{/each}
				</ul>
				<!-- Posts beside the one already in the gallery: still evidence about
				     the artist, so they stay on screen, but under their own label so the
				     eyebrow plainly belongs to the piece and its post above. -->
				{#if otherRows.length}
					<p class="other-matches-head" id="lookup-other-matches">{m.admin_lookup_clash_other_matches()}</p>
					<ul class="match-list with-piece" aria-labelledby="lookup-other-matches">
						{#each otherRows as match (matchKey(match))}
							{@render matchRow(match)}
						{/each}
					</ul>
				{/if}

				{#snippet matchRow(match: LookupMatch)}
					{@const handles = matchHandles(match)}
					<li class="match-row">
						<!-- The brand mark, decorative: the line beside it names the site
						     in words. Weasyl and e621 have no mark here, so they get the
						     neutral globe rather than two letters of their name. -->
						<span class="match-site" aria-hidden="true">
							{#if match.site === 'FurAffinity'}
								<FurAffinityIcon size={14} />
							{:else if match.site === 'Twitter'}
								<TwitterIcon size={14} />
							{:else if match.site === 'Bluesky'}
								<BlueskyIcon size={14} />
							{:else}
								<Globe size={14} />
							{/if}
						</span>
						<span class="match-id">
							{#if matchWhoKind(match) === 'mentioned'}
								<span class="match-who">{m.admin_lookup_match_credited({ handles })}</span>
							{:else if matchWhoKind(match) === 'mentioned_unnamed'}
								<!-- Not "Unknown poster": the poster is the operator, and the row
								     stands for an account they mentioned whose handle did not resolve. -->
								<span class="match-who muted">{m.admin_lookup_match_credited_unknown()}</span>
							{:else if handles}
								<span class="match-who">{m.admin_lookup_match_line({ handles, site: siteLabel(match.site) })}</span>
							{:else}
								<span class="match-who muted">{m.admin_lookup_match_unknown({ site: siteLabel(match.site) })}</span>
							{/if}
							<span class="match-meta"
								>{#each metaFor(match) as part, i}{#if i}{' · '}{/if}<span class="meta-part"
										>{part}</span
									>{/each}</span
							>
						</span>
						<a class="match-link" href={match.postUrl} target="_blank" rel="noopener noreferrer">
							{m.admin_lookup_view_post()}<ExternalLink size={12} aria-hidden="true" /><span class="sr-only"
								>{m.admin_lookup_view_post_site({ site: siteLabel(match.site) })}</span
							>
						</a>
					</li>
				{/snippet}

				<!-- Directly under the rows it is about and above the offer, clash or
				     not: the outcome is unchanged and nothing is applied until the
				     operator clicks, so this only says the click deserves a look at
				     both posts first. -->
				{#if differing}
					<p class="callout differing">
						{m.admin_lookup_sources_differ({
							a: differingAccountName(data, differing.a),
							siteA: siteLabel(differing.a.site),
							b: differingAccountName(data, differing.b),
							siteB: siteLabel(differing.b.site)
						})}
					</p>
				{/if}

				{#if clash}
					<!-- One short instruction under the two rows: the eyebrow says the
					     post is already a source, and the rows name the post and the
					     piece. With no "Add as a variant" below there is nothing to
					     instruct, so the panel says why the offer is missing instead. -->
					{#if variantBlockedLine}
						<p class="lookup-status">{variantBlockedLine}</p>
					{:else}
						<p class="lookup-lead clash-body">{m.admin_lookup_clash_body()}</p>
					{/if}
				{/if}

				<!-- The clash panel asks the same question about the artist as any
				     other ambiguous result: a duplicate source URL says nothing about
				     WHICH of two same-named artists drew it, so the operator picks
				     rather than having the first candidate chosen for them. -->
				{#snippet ambiguousPick()}
					<p class="outcome">
						<Info size={14} aria-hidden="true" />
						{crossSite
							? m.admin_lookup_ambiguous_cross({ count: candidates.length })
							: m.admin_lookup_ambiguous({ handle, count: candidates.length })}
					</p>
					<fieldset class="pick-list">
						<legend class="sr-only">{m.admin_lookup_which_one()}</legend>
						{#each candidates as candidate (candidate.id)}
							<label class="pick-row">
								<input type="radio" name="lookup-artist-pick" value={String(candidate.id)} bind:group={picked} />
								<span>{candidate.name}</span>
								{#if candidate.pieces !== undefined}
									<span class="pick-meta">{m.admin_lookup_pieces({ count: candidate.pieces })}</span>
								{/if}
								{#if crossSite}
									<span class="pick-meta">{m.admin_lookup_via_site({ site: siteLabel(candidate.site) })}</span>
								{/if}
							</label>
						{/each}
					</fieldset>
				{/snippet}

				<!-- Several accounts mentioned in the operator's own post: one of them
				     made the piece, and only the operator knows which. -->
				{#snippet creditedPick()}
					<p class="outcome">
						<Info size={14} aria-hidden="true" />
						{m.admin_lookup_credited_pick({ count: prefill?.creditedDids?.length ?? credited.length })}
					</p>
					<fieldset class="pick-list">
						<legend class="sr-only">{m.admin_lookup_credited_which()}</legend>
						{#each credited as pick (pick.key)}
							<label class="pick-row">
								<input type="radio" name="lookup-credited-pick" value={pick.key} bind:group={pickedCredit} />
								{#if pick.kind === 'artist'}
									<span>{pick.name}</span>
									{#if pick.handle}
										<span class="pick-meta">{m.admin_lookup_credited_known({ handle: pick.handle })}</span>
									{/if}
									{#if pick.pieces !== undefined}
										<span class="pick-meta">{m.admin_lookup_pieces({ count: pick.pieces })}</span>
									{/if}
								{:else}
									<span>{pick.handle}</span>
									<span class="pick-meta">{m.admin_lookup_credited_unknown()}</span>
								{/if}
							</label>
						{/each}
					</fieldset>
				{/snippet}

				{#if clash}
					{#if outcome === 'ambiguous'}
						{@render ambiguousPick()}
					{:else if outcome === 'credited'}
						{@render creditedPick()}
					{/if}
				{:else}
					{#if shareStep}
						<p class="outcome">
							<Check size={14} aria-hidden="true" />
							{m.admin_lookup_share_saved({ name: shareStep.artist.name })}
						</p>
						{#if shareStep.status === 'sent'}
							<p class="lookup-status lookup-said">
								{m.admin_lookup_share_sent({ name: shareStep.artist.name })}
							</p>
						{:else}
							{#if shareStep.status === 'confirm'}
								<p class="lookup-status lookup-warn">{m.admin_artists_share_private_message()}</p>
							{:else if shareStep.status === 'failed'}
								<p class="lookup-status lookup-warn">
									{m.admin_lookup_share_failed({ name: shareStep.artist.name })}
								</p>
								{#if shareStep.reason}
									<p class="lookup-status">
										{m.admin_lookup_share_failed_reason({ reason: shareStep.reason })}
									</p>
								{/if}
							{/if}
							<p class="lookup-status lookup-said">
								{m.admin_lookup_share_body({ name: shareStep.artist.name })}
							</p>
							<!-- A new tab: this page holds an unsaved upload. -->
							<p class="lookup-status">
								{m.admin_lookup_share_later_before()}<a
									class="link"
									href="/admin/artists"
									target="_blank"
									rel="noopener noreferrer"
									>{m.admin_nav_artists()}<span class="sr-only"
										>{' '}{m.link_opens_new_tab()}</span
									></a
								>{m.admin_lookup_share_later_after()}
							</p>
						{/if}
					{:else if identityWaiting}
						<p class="lookup-status searching-line">
							<Loader2 size={14} class="spin" aria-hidden="true" />
							{m.admin_lookup_identity_waiting()}
						</p>
					{:else if identity?.text}
						<p class="outcome">
							{#if finding?.kind === 'registry' || finding?.kind === 'local'}
								<Check size={14} aria-hidden="true" />
							{:else}
								<Info size={14} aria-hidden="true" />
							{/if}
							{identity.text}
						</p>
						{#if choices.length}
							<fieldset class="pick-list">
								<legend class="sr-only">{m.admin_lookup_which_one()}</legend>
								{#each choices as choice (choiceKey(choice))}
									<label class="pick-row stacked">
										<input
											type="radio"
											name="lookup-identity-pick"
											value={choiceKey(choice)}
											bind:group={pickedKey}
										/>
										<span class="pick-who">
											<span>{choice.kind === 'person' ? choice.person.name : choice.artist.name}</span>
											<span class="pick-meta">{choiceMeta(choice, credits)}</span>
										</span>
									</label>
								{/each}
							</fieldset>
						{/if}
						{#each identity.people as person (person.id)}
							<p class="lookup-status">
								<a class="match-link" href={person.url} target="_blank" rel="noopener noreferrer"
									>{m.admin_lookup_identity_view_person({ name: person.name })}<ExternalLink
										size={12}
										aria-hidden="true"
									/><span class="sr-only">{' '}{m.link_opens_new_tab()}</span></a
								>
							</p>
						{/each}
						{#if data && importFailed.has(data.matches)}
							<p class="lookup-status lookup-warn">{m.admin_lookup_identity_import_failed()}</p>
						{/if}
					{:else if outcome === 'existing'}
						<p class="outcome">
							<Check size={14} aria-hidden="true" />
							{existingText}
						</p>
					{:else if outcome === 'ambiguous'}
						{@render ambiguousPick()}
					{:else if outcome === 'credited'}
						{@render creditedPick()}
					{:else if outcome === 'new'}
						<p class="outcome">
							<Info size={14} aria-hidden="true" />
							{m.admin_lookup_new({ handle })}
						</p>
						{#if nameHits.length}
							<p class="callout">{m.admin_lookup_name_match({ handle, name: nameHits[0].name })}</p>
						{/if}
					{:else if outcome === 'unlinked'}
						<p class="outcome">
							<Info size={14} aria-hidden="true" />
							<!-- A Bluesky poster gets its own sentence: the other one names two
							     sites it is not, and the reason differs: Sona can link the
							     handle, it just cannot tell whether the poster drew the piece. -->
							{prefill?.site === 'Bluesky'
								? m.admin_lookup_unlinked_bluesky({ handle })
								: m.admin_lookup_unlinked()}
						</p>
					{:else if possible?.artist}
						<!-- A possible match's offer reads like a confident one's. The
						     check under it is what tells the two apart. -->
						<p class="outcome">
							<Check size={14} aria-hidden="true" />
							{possibleText}
						</p>
					{:else if possible?.seed}
						<p class="outcome">
							<Info size={14} aria-hidden="true" />
							{possible.seed.linkable
								? m.admin_lookup_new({ handle: possible.seed.handle })
								: m.admin_lookup_unlinked()}
						</p>
						<!-- The confident 'new' outcome's name callout, said the same way. -->
						{#if possible.nameMatches.length}
							<p class="callout">
								{m.admin_lookup_name_match({
									handle: possible.seed.handle,
									name: possible.nameMatches[0].name
								})}
							</p>
						{/if}
					{/if}
				{/if}

				<!-- With posts on more than one site listed, the offer's check names
				     the site of the post it fills from, so the operator opens that one. -->
				{#if possibleCheck}
					<p class="lookup-status" id="lookup-possible-check">
						{possible && siteCount > 1
							? m.admin_lookup_possible_check_site({ site: siteLabel(possible.match.site) })
							: m.admin_lookup_possible_check()}
					</p>
				{/if}
				{#if clash}
					<!-- One line under a clash, where the other states draw the artist
					     and the fields as two: the panel already holds the piece, the
					     post and the instruction. -->
					{#if clashStatus}
						<p
							class="lookup-status"
							class:lookup-emptied={reportsEmptied || artistCleared}
							id="lookup-clash-status"
						>
							{clashStatus}
						</p>
					{/if}
				{:else}
					{#if artistLine}
						<p class="lookup-status" class:lookup-emptied={artistCleared} id="lookup-artist-line">
							{artistLine}
						</p>
					{/if}
					{#if emptiedOnly}
						<p class="lookup-status lookup-emptied">{statusText}</p>
					{:else if statusText}
						<p class="lookup-status" class:lookup-emptied={reportsEmptied}>{statusText}</p>
					{/if}
				{/if}

				<!-- Its own paragraph, on its own condition: nested in the status sentence
				     above it disappeared whenever that sentence did, and the sentence goes
				     away as soon as the operator edits the field the lookup filled — which
				     has nothing to do with whether the artist is still unapplied. -->
				{#if artistHintShown && hintArtist}
					<p class="lookup-status" id="lookup-artist-hint">
						{m.admin_lookup_status_artist_hint({ name: hintArtist.name })}
					</p>
				{/if}

				<!-- The seed obeys the same never-overwrite rule as the two fields
				     above, so the sentence names only what it actually wrote. -->
				{#if personLine}
					<p class="lookup-status">{personLine}</p>
				{:else if seedKind !== 'none' && prefill}
					<p class="lookup-status">
						{#if seedKind === 'both'}
							{m.admin_lookup_status_seed_both({ site: siteLabel(prefill.site) })}
						{:else if seedKind === 'name_only'}
							{m.admin_lookup_status_seed_name()}
						{:else}
							{m.admin_lookup_status_seed_link({ site: siteLabel(prefill.site) })}
						{/if}
					</p>
				{/if}
			{/if}

			{#if privateNotice}
				<p class="private-notice">{m.admin_lookup_private_notice()}</p>
			{/if}
		{:else if movedEmptied || artistCleared}
			<!-- A parent move onto a tile that was never looked up empties what the
			     last lookup filled, and the idle arm drew nothing at all: the two
			     fields went blank with only the announcement saying why, so a
			     sighted operator was told nothing (4.1.3). This arm draws the
			     searching arm's sentence and its class, both off the same chooser,
			     so the two states name the fields the same way.
			     Not aria-hidden: the paragraph lands inside the panel's own status
			     region, which speaks it the way it speaks the searching arm, so the
			     move needs no announcement of its own and the sentence stays in the
			     accessibility tree instead of being spoken and gone.
			     The actions row below renders for this arm too, with Close alone:
			     the card this sentence sits in needs a way out that is not typing
			     into a field or starting another lookup. -->
			{#if movedEmptied}
				<p class="lookup-status lookup-emptied">{movedEmptied}</p>
			{/if}
			{#if artistCleared}
				<p class="lookup-status lookup-emptied">{m.admin_lookup_status_artist_moved()}</p>
			{/if}
		{/if}
		</div>

		{#if lookup.kind !== 'idle' || movedEmptied || artistCleared}
		<div class="lookup-actions" class:results={!!data} bind:this={actionsEl} onclickcapture={blockReflexClick}>
			<!-- One Use button for both action rows. Under a clash it used to render
			     unapplied whatever the state, so clicking it moved the select and the
			     live region while the button itself never changed — a sighted
			     operator had nothing saying it applied. -->
			<!-- `describedby` names a line under the result the button also answers
			     to: a possible offer's check. -->
			{#snippet useArtistAction(
				artist: { id: number; name: string },
				primary: boolean,
				describedby?: string
			)}
				<!-- While this result's possible offer stands, the action stays the
				     offer with its check: an artist the select already holds, from
				     another file's accepted match, says nothing about this post, and
				     only the click fills the date and URL from it. -->
				{#if appliedArtist && appliedArtist.id === artist.id && !possible}
					<!-- Named so a page can land focus here: creating the artist from the
					     lookup's dialog destroys the "Add {handle} as a new artist"
					     button this one replaces, and that button is the dialog's
					     captured opener (2.4.3). -->
					<button
						type="button"
						class="btn btn-secondary applied"
						id="lookup-applied-artist"
						onclick={() => onuseartist(artist)}
					>
						<Check size={14} aria-hidden="true" />
						{m.admin_lookup_using_artist({ name: artist.name })}
					</button>
				{:else}
					<button
						type="button"
						class="btn {primary ? 'btn-primary' : 'btn-secondary'}"
						aria-describedby={[artistHintShown ? 'lookup-artist-hint' : '', describedby ?? '']
							.filter(Boolean)
							.join(' ') || undefined}
						onclick={async () => {
							onuseartist(artist);
							// Applying swaps this button for the "Using {name}" one above,
							// and the two branches compile to separate fragments: the
							// button the operator is standing on is destroyed, so without
							// this focus lands on <body> and the next Tab restarts at the
							// top of the page (2.4.3). Both pages get it from here. Close
							// when a row has no applied button to land on.
							await tick();
							(
								document.getElementById('lookup-applied-artist') ??
								panelEl?.querySelector<HTMLButtonElement>('[data-lookup-close]')
							)?.focus();
						}}
					>
						{m.admin_lookup_use_artist({ name: artist.name })}
					</button>
				{/if}
			{/snippet}
			<!-- The ambiguous row's Use button, in both places it renders. It keeps
			     its own label, because the radio list is what names the artist, but
			     it applies through the same two branches as the snippet above: it
			     used to leave the operator with an unchanged button and, once the
			     swap destroyed it, focus on <body> (2.4.3, 4.1.2). -->
			{#snippet useSelectedAction(primary: boolean)}
				{#if appliedArtist && pickedArtist && appliedArtist.id === pickedArtist.id}
					<button
						type="button"
						class="btn btn-secondary applied"
						id="lookup-applied-artist"
						onclick={useSelected}
					>
						<Check size={14} aria-hidden="true" />
						{m.admin_lookup_using_artist({ name: pickedArtist.name })}
					</button>
				{:else}
					<!-- Two or more candidates: the radio list above is the answer,
					     and this stays disabled until one of them is picked. -->
					<button
						type="button"
						class="btn {primary ? 'btn-primary' : 'btn-secondary'}"
						disabled={!picked}
						onclick={async () => {
							useSelected();
							await tick();
							document.getElementById('lookup-applied-artist')?.focus();
						}}
					>
						{m.admin_lookup_use_selected()}
					</button>
				{/if}
			{/snippet}
			<!-- The credited list's button. It names what the pick does, because the
			     picks are of two kinds: an artist to use, or an account to add. -->
			{#snippet useCreditedAction(primary: boolean)}
				{#if pickedCredited?.kind === 'artist'}
					{@render useArtistAction(pickedCredited, primary)}
				{:else if pickedCredited?.kind === 'new'}
					<button
						type="button"
						class="btn {primary ? 'btn-primary' : 'btn-secondary'}"
						onclick={() => onaddnew({ handle: pickedCredited.handle, site: 'Bluesky', linkable: true })}
					>
						{m.admin_lookup_add_new({ handle: pickedCredited.handle })}
					</button>
				{:else}
					<button type="button" class="btn {primary ? 'btn-primary' : 'btn-secondary'}" disabled>
						{m.admin_lookup_use_selected()}
					</button>
				{/if}
			{/snippet}
			<!-- The route to a refused or missing key, for the failed arm and the
			     partial answer alike. A new tab, like the match links above: both
			     pages that mount this panel hold unsaved work (an upload batch, an
			     edit in progress), and navigating them away to fix the key would
			     discard it. -->
			{#snippet openSettings()}
				<a
					class="btn btn-secondary"
					href="/admin/settings?tab=connections"
					target="_blank"
					rel="noopener noreferrer"
					>{m.admin_lookup_open_settings()}<span class="sr-only"
						>{' '}{m.link_opens_new_tab()}</span
					></a
				>
			{/snippet}
			{#if lookup.kind === 'idle'}
				<!-- The idle arm's only action. No lookup is running and none has
				     settled, so the row holds Close alone: nothing here can be
				     retried, applied or cancelled, and the card is on screen only to
				     say what a parent move emptied. Without it the sentence had no
				     dismissal at all — the operator's ways out were typing into a
				     field or starting another lookup — while every other arm that
				     draws this sentence offers Close or Cancel. Same onclose as those
				     arms, so the record goes and the panel collapses, and focus
				     returns wherever the page's Close returns it. -->
				<button type="button" class="btn btn-secondary" onclick={() => onclose()}>{m.admin_lookup_close()}</button>
			{:else if lookup.kind === 'searching'}
				<button type="button" class="btn btn-secondary" bind:this={cancelButton} onclick={oncancel}>
					{m.admin_lookup_cancel()}
				</button>
			{:else if lookup.kind === 'no_match'}
				{#if noMatchRetry}
					<button type="button" class="btn btn-secondary" onclick={retry}>{m.admin_lookup_try_again()}</button>
				{/if}
				<!-- The spec's third no_match action: nothing matched, so the way
				     forward is the artist by hand. An empty handle seeds nothing. -->
				<button
					type="button"
					class="btn btn-secondary"
					onclick={() => onaddnew({ handle: '', site: 'FurAffinity', linkable: false })}
				>
					{m.admin_upload_add_new_artist()}
				</button>
				<button type="button" class="btn btn-secondary" data-lookup-close onclick={() => onclose()}>{m.admin_lookup_close()}</button>
			{:else if lookup.kind === 'failed'}
				{#if lookup.reason === 'key_refused' || lookup.reason === 'no_key'}
					{@render openSettings()}
				{:else if retryCanSucceed(lookup.reason)}
					<button type="button" class="btn btn-secondary" onclick={retry}>{m.admin_lookup_try_again()}</button>
				{/if}
				<button type="button" class="btn btn-secondary" data-lookup-close onclick={() => onclose()}>{m.admin_lookup_close()}</button>
			{:else if data}
				{#if clash}
					{#if !variantBlockedLine}
						<button type="button" class="btn btn-primary" onclick={() => onaddvariant(clash)}>
							{m.admin_lookup_clash_add_variant()}
						</button>
					{/if}
					{#if outcome === 'ambiguous'}
						{@render useSelectedAction(false)}
					{:else if outcome === 'credited'}
						{@render useCreditedAction(false)}
					{:else if candidates[0] && !(artistSelected && appliedArtist?.id === candidates[0].id)}
						<!-- Secondary: "Add as a variant" above is this row's primary.
						     Left out when the page selected this artist itself: the tag on
						     the select and the "Sona set the artist" sentence already say
						     so, and the row is then the variant offer and Close. It stays
						     wherever the click is still the operator's: their own pick is
						     in the select, or the page never sets the artist (the edit
						     page). Nothing lands focus on it while it is out: only its own
						     click does, and the upload page's dialog falls back to the
						     select. -->
						{@render useArtistAction(candidates[0], false)}
					{:else if outcome === 'new' && nameHits[0] && appliedArtist?.id === nameHits[0].id}
						<!-- A possible name match the operator just used, whose post turned
						     out to be in the gallery: the click made this the clash panel,
						     which has no other place for the "Using {name}" button that
						     replaces the one clicked. Applied only: the clash body draws
						     no name-match callout to explain an offer here. -->
						{@render useArtistAction(nameHits[0], false)}
					{/if}
				{:else if shareStep}
					{#if shareStep.status !== 'sent'}
						<!-- aria-disabled, not disabled: focus stays on it while it sends. -->
						<button
							type="button"
							class="btn btn-secondary"
							id="lookup-share-artist"
							aria-disabled={shareStep.status === 'sending'}
							onclick={shareArtist}
						>
							{shareStep.status === 'sending'
								? m.admin_lookup_share_sending()
								: shareStep.status === 'confirm'
									? m.admin_artists_share_private_confirm()
									: m.admin_lookup_share_action()}
						</button>
					{/if}
				{:else if identityWaiting}
					<!-- No artist button until the answer is in. Close is below. -->
				{:else if finding?.kind === 'registry'}
					{@const artist = finding.artist}
					<button
						type="button"
						class="btn btn-primary"
						aria-disabled={isImporting}
						onclick={() => importArtist(artist)}
					>
						{isImporting
							? m.admin_registry_importing()
							: m.admin_lookup_identity_import({ name: artist.name })}
					</button>
				{:else if finding?.kind === 'local'}
					{@render useArtistAction(finding.artist, true)}
				{:else if finding?.kind === 'new'}
					{@const person = finding.person}
					<button type="button" class="btn btn-primary" onclick={() => onaddperson(person)}>
						{m.admin_lookup_add_new({ handle: person.name })}
					</button>
				{:else if finding?.kind === 'choose'}
					{#if pickedSaved && appliedArtist?.id === pickedSaved.id}
						<button
							type="button"
							class="btn btn-secondary applied"
							id="lookup-applied-artist"
							onclick={useChoice}
						>
							<Check size={14} aria-hidden="true" />
							{m.admin_lookup_using_artist({ name: pickedSaved.name })}
						</button>
					{:else}
						<button
							type="button"
							class="btn btn-primary"
							disabled={!pickedChoice}
							aria-disabled={isImporting || undefined}
							onclick={useChoice}
						>
							{isImporting ? m.admin_registry_importing() : m.admin_lookup_use_selected()}
						</button>
					{/if}
				{:else if outcome === 'existing' && candidates[0]}
					{@render useArtistAction(candidates[0], true)}
					{#if otherPoster}
						<!-- Names the handle: with two accounts in the callout, "instead"
						     would not say which one is added. -->
						<button type="button" class="btn btn-secondary" onclick={() => onaddnew(otherPoster)}>
							{m.admin_lookup_add_new({ handle: otherPoster.handle })}
						</button>
					{/if}
				{:else if outcome === 'ambiguous'}
					{@render useSelectedAction(true)}
				{:else if outcome === 'credited'}
					{@render useCreditedAction(true)}
				{:else if outcome === 'new' && prefill}
					{#if nameHits.length}
						<!-- The same snippet as the other two rows: rendered as its own
						     button this one never swapped to "Using {name}", so applying a
						     name-matched artist looked like nothing happened, and it kept
						     no landing spot for the focus the swap destroys. -->
						{@render useArtistAction(nameHits[0], true)}
						<button
							type="button"
							class="btn btn-secondary"
							onclick={() => onaddnew({ handle, site: prefill.site, linkable: true })}
						>
							{m.admin_lookup_add_instead()}
						</button>
					{:else}
						<button
							type="button"
							class="btn btn-primary"
							onclick={() => onaddnew({ handle, site: prefill.site, linkable: true })}
						>
							{m.admin_lookup_add_new({ handle })}
						</button>
					{/if}
				{:else if outcome === 'unlinked' && prefill && canAddPosterAsArtist(prefill)}
					<button
						type="button"
						class="btn btn-primary"
						onclick={() => onaddnew({ handle, site: prefill.site, linkable: false })}
					>
						{m.admin_lookup_add_new({ handle })}
					</button>
				{:else if possible?.artist}
					<!-- Every button that accepts a possible offer carries its check. -->
					{@render useArtistAction(possible.artist, true, 'lookup-possible-check')}
				{:else if possible?.seed}
					{@const seed = possible.seed}
					{#if possible.nameMatches.length}
						<!-- The 'new' outcome's name-match pair: Use the artist the name
						     matches, or add the account instead. Use accepts the offer
						     the way it does for a known artist. -->
						{@render useArtistAction(possible.nameMatches[0], true, 'lookup-possible-check')}
						<button
							type="button"
							class="btn btn-secondary"
							aria-describedby="lookup-possible-check"
							onclick={() => onaddnew(seed)}
						>
							{m.admin_lookup_add_instead()}
						</button>
					{:else}
						<button
							type="button"
							class="btn btn-primary"
							aria-describedby="lookup-possible-check"
							onclick={() => onaddnew(seed)}
						>
							{m.admin_lookup_add_new({ handle: seed.handle })}
						</button>
					{/if}
				{/if}
				<!-- A partial answer can be asked for again where a second send can
				     come back different, and a refused key is fixed in Settings
				     first: the same routes the failed arm offers, beside whatever the
				     rows that did come back allow. -->
				<!-- An offer the gallery check missed can come back on a second send
				     too, through the same one Try again. -->
				{#if identity?.settings || (unanswered?.service === 'fuzzysearch' && unanswered.reason === 'key_refused')}
					{@render openSettings()}
				{/if}
				<!-- One Try again. A whole new lookup asks who drew the post too. -->
				{#if unansweredRetry || unchecked}
					<button type="button" class="btn btn-secondary" onclick={retry}>{m.admin_lookup_try_again()}</button>
				{:else if identity?.retry}
					<button type="button" class="btn btn-secondary" aria-disabled={isAsking} onclick={askAgain}
						>{m.admin_lookup_try_again()}</button
					>
				{/if}
				<button type="button" class="btn btn-secondary" data-lookup-close onclick={() => onclose()}>{m.admin_lookup_close()}</button>
			{/if}
		</div>
		{/if}
</div>

<style>
	.lookup-panel {
		border: 1px solid var(--border);
		border-radius: var(--radius-s);
		background: var(--card);
		padding: 16px;
		display: flex;
		flex-direction: column;
		gap: 14px;
		/* Names and handles can be one long word, in any line or button here. */
		overflow-wrap: anywhere;
	}

	/* Idle: no card, no space, but the live region above still exists so the
	   first message written into it is announced. Not display:none — a hidden
	   region is not a region a screen reader watches. Dropped when the idle arm
	   has a cleared sentence to draw, so that line sits in the card every other
	   arm's status line sits in rather than against a padless edge. */
	.lookup-panel.idle {
		border: 0;
		padding: 0;
		gap: 0;
	}
	.lookup-eyebrow {
		font-family: var(--font-primary);
		font-size: 11px;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		font-weight: 600;
		color: var(--muted-foreground);
		margin-bottom: 12px;
	}
	/* The file name is a file name, not a label — it keeps its own casing. */
	.eyebrow-file {
		text-transform: none;
		letter-spacing: 0;
	}
	.lookup-eyebrow.warn {
		color: var(--status-warn);
	}
	.lookup-lead {
		font-size: 14px;
		color: var(--foreground);
		line-height: 1.55;
		margin: 0 0 10px;
		max-width: 62ch;
	}
	.lookup-status {
		font-size: 13px;
		color: var(--muted-foreground);
		line-height: 1.55;
		margin: 10px 0 0;
		max-width: 62ch;
	}
	/* A report of a change the operator's fields just made, not the advice the
	   muted status lines carry — at the hint's colour it reads as something to
	   consider rather than as something that happened. */
	.lookup-emptied {
		color: var(--foreground);
	}
	/* Something that happened, or that the operator needs to decide, next to the
	   muted lines of advice. */
	.lookup-said {
		color: var(--foreground);
	}
	.lookup-warn {
		color: var(--status-warn);
	}
	/* On the no-match and failed arms it lands under the lead that explains the
	   result: a change of subject and of size, 14px to 13px. On the searching
	   arm it lands under the progress line, which is 13px too, so only the
	   subject changes and nothing else marks the break. Either way the default
	   10px every status line sits at would read as one paragraph, so both get
	   18px. Only there: under a result it follows the outcome lines it belongs
	   with. */
	.lookup-lead + .lookup-emptied,
	.searching-line + .lookup-emptied {
		margin-top: 18px;
	}
	/* The idle arm draws its cleared sentences with nothing above them, and the
	   10px every status line keeps from the one before would sit as an empty
	   gap at the top of the card. Every other arm opens with an eyebrow. */
	.lookup-body > .lookup-status:first-child {
		margin-top: 0;
	}
	/* The one check a possible match asks of the operator outranks the muted
	   lines under it. */
	#lookup-possible-check {
		color: var(--foreground);
	}
	/* The searching line carries the spinner, so it lines up with its text. */
	.searching-line {
		display: flex;
		align-items: center;
		gap: 8px;
	}

	/* A busy indicator is still motion: stop it for anyone who asked the OS to. */
	@media (prefers-reduced-motion: reduce) {
		.searching-line :global(.spin) {
			animation: none;
		}
	}

	.private-notice {
		font-size: 13px;
		color: var(--status-warn);
		line-height: 1.55;
		margin: 10px 0 0;
		max-width: 62ch;
	}
	.skeletons {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.skeleton {
		height: 14px;
		border-radius: var(--radius-xs);
		background: var(--secondary);
	}
	.skeleton:nth-child(2) {
		width: 80%;
	}
	.skeleton:nth-child(3) {
		width: 60%;
	}
	/* The piece's thumbnail, in the rows' leading column. With no thumbnail the
	   slot stays, drawn as a blank tile, so the title keeps the rows' edge. */
	.clash-thumb {
		width: 40px;
		height: 40px;
		object-fit: cover;
		border-radius: var(--radius-xs);
		background: var(--secondary);
		flex: none;
		align-self: center;
	}
	.clash-title {
		font-size: 14px;
		color: var(--link);
		overflow-wrap: anywhere;
	}
	/* The mark follows the last word of the title, or of "View post", rather
	   than sitting on a line of its own. */
	.clash-title :global(svg),
	.match-link :global(svg) {
		display: inline;
		margin-left: 4px;
		vertical-align: -1px;
	}
	/* Under a clash the site mark takes the thumbnail's 40px slot, so the piece
	   and the posts read as one list with one text edge. */
	.match-list.with-piece .match-site {
		width: 40px;
	}
	/* The sentence follows the list here, where every other lead sits above
	   it, so its space goes on top. */
	/* The label over the other posts under a clash: muted, like the row meta,
	   with the list gap above it so the two groups read apart. */
	.other-matches-head {
		margin: 16px 0 6px;
		font-size: 12px;
		font-weight: 600;
		color: var(--muted-foreground);
	}
	.lookup-lead.clash-body {
		margin: 12px 0 0;
	}
	.match-list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.match-row {
		display: flex;
		align-items: baseline;
		gap: 10px;
	}
	.match-site {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		color: var(--muted-foreground);
		width: 2.2em;
		flex: none;
		/* Baseline-aligned row: nudge the mark onto the text's baseline. */
		align-self: center;
	}
	.match-id {
		display: flex;
		flex-direction: column;
		gap: 2px;
		flex: 1;
		min-width: 0;
	}
	/* A handle is third-party text with no space in it, and a Bluesky one is a
	   hostname of up to 253 characters: unwrapped it runs under "View post" and
	   widens the page. .match-id already has min-width: 0, so the line may
	   shrink; this lets a single long word break to fit it. */
	.match-who {
		font-size: 14px;
		color: var(--foreground);
		overflow-wrap: anywhere;
	}
	.match-who.muted {
		color: var(--muted-foreground);
	}
	.match-meta {
		font-size: 12px;
		color: var(--muted-foreground);
	}
	/* A narrow row breaks between parts, never inside "Posted 2022-06-21". */
	.meta-part {
		white-space: nowrap;
	}
	.match-link {
		font-size: 13px;
		color: var(--link);
		flex: none;
	}
	.outcome {
		display: flex;
		align-items: flex-start;
		gap: 6px;
		font-size: 14px;
		color: var(--foreground);
		margin: 0;
		line-height: 1.5;
		/* The sentence repeats the handle, so it wraps the way the row does. */
		overflow-wrap: anywhere;
	}
	/* The icon keeps its size and sits on the first line: offset by half the
	   gap between the line box and the icon, which centres it on a one-line
	   sentence exactly as align-items: center did. */
	.outcome :global(svg) {
		flex: none;
		margin-top: calc((1.5em - 14px) / 2);
	}
	/* The outcome is a sentence about the rows, not another row. */
	.match-list + .outcome {
		margin-top: 10px;
	}
	.callout {
		font-size: 13px;
		color: var(--muted-foreground);
		border-left: 2px solid var(--border);
		padding-left: 10px;
		margin: 10px 0 0;
	}
	/* A partial answer, over the rows it qualifies. The private notice's warning
	   line, with its space below instead of above because it leads the list.
	   Only the lead is in the warning colour; the reason and advice beneath it
	   are the muted status lines' style. */
	.lookup-partial {
		font-size: 13px;
		line-height: 1.55;
		margin: 0 0 12px;
		max-width: 62ch;
	}
	.lookup-partial-lead {
		color: var(--status-warn);
		margin: 0;
	}
	.lookup-partial-rest {
		color: var(--muted-foreground);
		margin: 4px 0 0;
	}
	/* Two handles in one sentence, and a Bluesky one is a hostname with no space
	   in it: the same wrap rule as .match-who. The space below keeps the offer
	   that follows from reading as part of it. */
	.callout.differing {
		overflow-wrap: anywhere;
		margin-bottom: 10px;
		max-width: 62ch;
	}
	.pick-list {
		border: 0;
		margin: 10px 0 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.pick-row {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 14px;
	}
	/* Where the row's small print is long, it goes under the name. */
	.pick-row.stacked {
		align-items: flex-start;
	}
	.pick-row.stacked input {
		margin-top: 3px;
	}
	.pick-who {
		display: flex;
		flex-direction: column;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.pick-meta {
		font-size: 12px;
		color: var(--muted-foreground);
	}
	.lookup-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		align-items: center;
	}

	/* A button names the artist, so it grows with the name. */
	.lookup-actions .btn {
		height: auto;
		min-height: 40px;
		max-width: 100%;
	}

	/* A results footer can hold four actions, and below 480px wrapping left
	   Close alone on a ragged third row. Stacked full width, each action reads
	   as one choice. The other states' footers hold two or three short buttons
	   and keep their row. */
	@media (max-width: 479px) {
		.lookup-actions.results {
			flex-direction: column;
			align-items: stretch;
		}
	}

	/* "Use selected artist" is disabled until a radio is picked, and a
	   full-strength primary button that does nothing reads as broken. Same
	   pattern as .form-actions button:disabled on the upload page. */
	.lookup-actions button:disabled,
	.lookup-actions button[aria-disabled='true'] {
		opacity: 0.5;
		cursor: not-allowed;
	}
	.lookup-actions .applied {
		display: inline-flex;
		align-items: center;
		gap: 6px;
	}
</style>
