<script lang="ts">
	import { enhance } from '$app/forms';
	import UnhideArtistDialog from '$lib/components/UnhideArtistDialog.svelte';
	import SourceClashDialog from '$lib/components/SourceClashDialog.svelte';
	import { createSaveConfirm } from '$lib/unhide-confirm.svelte';
	import {
		variantBlockReason,
		variantFill,
		type SourceClashRefusal,
		type SourceDuplicate
	} from '$lib/source-clash';
	import { tick, untrack } from 'svelte';
	import { Loader2, Search } from 'lucide-svelte';
	import TagSuggestions from '$lib/components/TagSuggestions.svelte';
	import TagRatingNote from '$lib/components/TagRatingNote.svelte';
	import type { EntailRating } from '$lib/tag-suggestions';
	import * as m from '$lib/paraglide/messages';
	import ArtistLookupPanel from '$lib/components/ArtistLookupPanel.svelte';
	import LiveAnnouncer from '$lib/components/LiveAnnouncer.svelte';
	import { Announcer } from '$lib/live-announcer.svelte';
	import {
		LOOKUP_RESULT_THREW,
		lookupSentFile,
		newArtistSeed,
		prefillForResult,
		resultKeepsLastPrefill,
		ratingTag,
		seedStatusKind,
		runLookup,
		sentAfterApplyThrew,
		strictestRating,
		withConfirmedPossible,
		type LookupCleared,
		type LookupFields,
		type LookupSite,
		type LookupState,
		type NewArtistSeed,
		type SourceClash,
		withCreatedArtist,
		answeredByAccount,
		askIdentity,
		identityRequest
	} from '$lib/artist-lookup';
	import { importRegistryArtist } from '$lib/artist-identity-actions';
	import { refurrerGuessLine, savedOverLine, stillThatPerson } from '$lib/artist-identity-view';
	import { toast } from '$lib/toast.svelte';
	import type { RefurrerPerson, RegistryCandidate } from '$lib/artist-identity';

	let { data, form } = $props();

	let artistMode = $state<'existing' | 'new'>('existing');
	let saving = $state(false);
	// A save asks first when another piece already uses its source link
	// (SONA-245), and when it would publish a Keep private artist (SONA-236).
	// One record for both, so answering the second keeps the first answer.
	const asks = createSaveConfirm(
		{ sourceClash: 'confirmSourceClash', confirmUnhide: 'confirmUnhide' },
		// Each answer is about these fields as sent; one edited since is asked
		// again. Which pieces are duplicates depends on the parent this save
		// leaves the image under. The artist is the select, or the new-artist name.
		{ bindTo: { sourceClash: ['sourcePostUrl', 'parentImageId'], confirmUnhide: ['artistId', 'artistName'] } }
	);
	const unhideNames = $derived.by(() => {
		const names = asks.data('confirmUnhide');
		return Array.isArray(names) ? names.map(String) : null;
	});
	const sourceClash = $derived(asks.data('sourceClash') as SourceClashRefusal | null);
	// Why this piece can't be moved under another one, or null when it can. The
	// save refuses both cases; the dialog says so instead of offering the button.
	const variantBlockedLine = $derived.by(() => {
		const reason = variantBlockReason({
			hasVariants: data.hasVariants,
			isVariant: data.image.parentImageId != null,
			linkedToEntry: data.fromCommission,
			isReference: !!data.ownerCharacter?.isReference
		});
		if (reason === 'has_variants') return m.admin_lookup_clash_has_variants();
		if (reason === 'linked') return m.admin_image_linked_cannot_be_variant();
		if (reason === 'reference')
			return m.admin_source_clash_reference_blocked({ name: data.ownerCharacter?.name ?? '' });
		return null;
	});
	// Bound, not value={data...}: Svelte rewrites a plain value or checked from
	// data whenever the form's other attributes update, so `saving` flipping would
	// put back the saved title, Featured, and order. The make-public dialog then
	// lost those edits on Cancel and resubmitted the old values on Make public.
	let title = $state(untrack(() => data.image.title));
	let featured = $state(untrack(() => data.image.featured));
	let featuredOrder = $state(untrack(() => data.image.featuredOrder));
	let selectedParentId = $state(String(data.image.parentImageId ?? ''));
	// The reference button swaps between set/clear on toggle; move focus back to it
	// so keyboard/screen-reader users hear the new state instead of losing focus.
	let referenceButton = $state<HTMLButtonElement | null>(null);
	// Clearing a variant's designation leaves no button to return to (the variant
	// hint replaces it), so focus lands on the hint and the live region carries an
	// explicit message — an emptied region announces nothing.
	let referenceHint = $state<HTMLElement | null>(null);
	let referenceCleared = $state(false);

	// Bound so the suggestion control can read the source URL as it is edited and
	// write accepted tags back into the field. Both still submit by name.
	// entail.dev's rating for the last suggestion never moves the checkbox;
	// `nsfw` starts at the stored value and only the operator changes it.
	//
	// $state seeded from `data`, not writable $derived: the sidebar's reference
	// form calls update(), which invalidates every load and would hand these
	// back their stored values — throwing away accepted tags and a ticked NSFW
	// box, and then saving the reverted ones. The source post URL is seeded the
	// same way, declared with the lookup fields below.
	let tagsValue = $state(untrack(() => data.imageTags.join(', ')));
	let suggestedRating = $state<EntailRating | null>(null);
	// Set by the suggestion control while its hint is refusing this URL, so a
	// screen reader user who tabs to the field finds the refusal on it.
	let sourceDescribedBy = $state<string | undefined>(undefined);
	let nsfw = $state(untrack(() => data.image.nsfw));
	let nsfwInput = $state<HTMLInputElement | null>(null);

	// ---- Artist lookup (SONA-156) -------------------------------------------
	// The bytes are on the storage host, and the CSP blocks the browser from
	// reading them (docs/reading-image-bytes.md), so the request names the image
	// by id and the server fetches it. Nothing is filled that already has a
	// value, and the artist only changes on an explicit click.
	let lookup = $state<LookupState>({ kind: 'idle' });
	let lookupFilled = $state<LookupFields>({});
	// The other half of that record: which of the two fields a result EMPTIED,
	// because the last lookup filled it and this one has no post or no date to
	// put back (SONA-220). Without it the status line says a field was left as it
	// was while the operator watched it go blank (4.1.3).
	let lookupCleared = $state<LookupCleared>({});
	// Read once, like every other form seed on this page: these are the values
	// the form OPENS with, and a later `data` change must not throw away what the
	// operator has typed. untrack is the documented spelling for that.
	let sourcePostUrl = $state(untrack(() => data.image.sourcePostUrl || ''));
	let commissionedAt = $state(untrack(() => data.image.commissionedAt || ''));
	// Number, not a string: the option values are numbers and the select binding
	// compares with Object.is.
	let selectedArtistId = $state<string | number>(untrack(() => data.image.artistId ?? ''));
	// Each change to the artist, so an import that saved meanwhile can tell the page
	// moved on, even when it came back to the same one.
	let artistChanges = 0;
	$effect.pre(() => {
		void selectedArtistId;
		void artistMode;
		artistChanges++;
	});
	// An artist the lookup names can be one created in another tab since this
	// page loaded, with no option in the select. They are appended here so "Use
	// {name}" has something to select — `data.artists` is left untouched, the
	// same shape the upload page's list has.
	let artistList = $state<{ id: number; name: string }[]>(
		untrack(() => data.artists.map((a) => ({ id: a.id, name: a.name })))
	);
	let sourceTagged = $state(false);
	let dateTagged = $state(false);
	// Latched, not read off the input: once the operator has typed into a field
	// this result emptied, the cleared claim is off it for good. Derived live
	// from the text, deleting what they typed puts "Sona cleared the source post
	// URL" back over a field THEY just emptied, and the panel re-attributes
	// their own deletion to Sona (SONA-220). Each latch lives exactly as long as
	// the cleared record it speaks for: it rises on input to either field, and
	// resetLookupPrefill lowers both at the start of every lookup on this page,
	// so no latch outlives the result it was raised against. The upload page's
	// parent tile has no such per-lookup reset — see the recompute in its
	// applyShared for what that costs.
	let sourceTypedIn = $state(false);
	let dateTypedIn = $state(false);
	/** The artist the panel applied to the SELECT. Handed to the panel only
	 * while the select is what saves: in new-artist mode the save posts
	 * artistId=new and creates somebody else, so "Using {name}" there named an
	 * artist this form was about to replace. Both ways into that mode — the
	 * panel's "Add as a new artist instead" and the toggle above the form — are
	 * the same flip, so the prop reads the mode instead of each path clearing. */
	let appliedArtist = $state<{ id: number; name: string } | null>(null);
	let artistName = $state('');
	let newTwitter = $state('');
	let newFuraffinity = $state('');
	let newBluesky = $state('');
	// What the last seed wrote into the inline new-artist form, for the panel's
	// status line, plus the tag on each field it filled. Handed to the panel only
	// while that form is what saves, the same way appliedArtist is: the sentence
	// names fields the artist select replaced. The record itself outlives the
	// flip so the fields, their tags, and the sentence come back together.
	let lookupSeeded = $state<NewArtistSeed>({});
	let nameTagged = $state(false);
	let twitterTagged = $state(false);
	let furaffinityTagged = $state(false);
	let blueskyTagged = $state(false);
	// Both records above are written once per lookup and never edited: they say
	// what the lookup did. Whether a filled field is still attributable to it is
	// the tag's job, and these read the two together so the status lines name
	// only the fields the operator has not typed over (SONA-156). The seed writes
	// its link to whichever of the two social fields matches the site, so either
	// tag standing means the seeded link is still the lookup's.
	// A field the operator has typed into is theirs whether or not a lookup
	// filled it first: an emptied field they have since filled is not one the
	// panel may still say Sona cleared (SONA-220). The filled half is unchanged
	// — a status line that names a field needs it filled as well as untouched,
	// so the extra arm only ever speaks for the cleared half.
	const lookupEdited = $derived({
		sourcePostUrl: !sourceTagged && (lookupFilled.sourcePostUrl !== undefined || sourceTypedIn),
		commissionedAt: !dateTagged && (lookupFilled.commissionedAt !== undefined || dateTypedIn)
	});
	const lookupSeedEdited = $derived({
		artistName: lookupSeeded.artistName !== undefined && !nameTagged,
		profileUrl:
			lookupSeeded.profileUrl !== undefined && !twitterTagged && !furaffinityTagged && !blueskyTagged
	});
	// Whom ReFurrer named, once their name and links went into the inline form
	// (SONA-244). Their ID is saved with the new artist while the form still
	// describes them.
	let formPerson = $state<RefurrerPerson | null>(null);
	const refurrerPersonId = $derived(
		formPerson &&
			stillThatPerson(formPerson, {
				name: artistName,
				twitter: newTwitter,
				bluesky: newBluesky,
				furaffinity: newFuraffinity
			})
			? formPerson.id
			: null
	);
	// What the form still holds from them, for the panel's status line.
	const personLine = $derived.by(() => {
		if (!formPerson) return '';
		const { name, prefill } = formPerson;
		const held = (tagged: boolean, value: string, filled?: string) =>
			tagged && value === filled ? filled : undefined;
		return refurrerGuessLine({
			name: nameTagged && artistName === name,
			twitter: held(twitterTagged, newTwitter, prefill.twitter),
			bluesky: held(blueskyTagged, newBluesky, prefill.bluesky),
			furaffinity: held(furaffinityTagged, newFuraffinity, prefill.furaffinity)
		});
	});
	let lookupAbort: AbortController | null = null;
	// The request that asks who drew the post, and whether the panel is holding
	// back its artist part until the first answer to it (SONA-244).
	let identityAbort: AbortController | null = null;
	let identityWaiting = $state(false);
	// The artist select sits above the panel and the panel's own status region
	// does not change when an artist is applied, so this is the only thing that
	// reports it (4.1.3).
	const announcer = new Announcer();
	// Closing or cancelling the panel destroys the button the operator is
	// standing on, so focus is moved back here first (2.4.3).
	let lookupPill = $state<HTMLButtonElement | null>(null);
	let parentSelect = $state<HTMLSelectElement | null>(null);
	// Parent options the page did not load with, added by "Add as a variant" for a
	// clash piece that postdates this page. Same shape as data.parentCandidates.
	let extraParents = $state<{ id: number; title: string }[]>([]);
	const parentOptions = $derived([...data.parentCandidates, ...extraParents]);
	// The flip replaces the artist select with this field. When the seed left it
	// empty there is nothing to read and the announcement says to type the name,
	// so focus lands where that typing goes (2.4.3).
	let artistNameInput = $state<HTMLInputElement | null>(null);

	// SvelteKit reuses this component across a route-param change, so the seeds
	// above describe the PREVIOUS image after an in-app move between two edit
	// pages. Re-read them, and drop every lookup flag that rode along with them.
	let seededImageId = untrack(() => data.image.id);
	// Counts those moves, so a save's answer can tell its own form is gone even
	// when the owner has come back to the same image.
	let formGeneration = 0;
	$effect(() => {
		const id = data.image.id;
		if (id === seededImageId) return;
		seededImageId = id;
		untrack(() => resetForImage());
	});

	function resetForImage() {
		formGeneration++;
		// An open question, and every answer, was about the previous image.
		asks.cancel({ focus: false });
		lookupAbort?.abort();
		lookupAbort = null;
		stopIdentity();
		lookup = { kind: 'idle' };
		lookupFilled = {};
		lookupSeeded = {};
		formPerson = null;
		sourcePostUrl = data.image.sourcePostUrl || '';
		commissionedAt = data.image.commissionedAt || '';
		selectedArtistId = data.image.artistId ?? '';
		artistList = data.artists.map((a) => ({ id: a.id, name: a.name }));
		selectedParentId = String(data.image.parentImageId ?? '');
		isPrivate = !data.image.published;
		title = data.image.title;
		featured = data.image.featured;
		featuredOrder = data.image.featuredOrder;
		// Both describe the PREVIOUS image: a send, and a reference sheet cleared.
		sentPrivate = false;
		referenceCleared = false;
		extraParents = [];
		artistMode = 'existing';
		artistName = '';
		newTwitter = '';
		newFuraffinity = '';
		newBluesky = '';
		sourceTagged = false;
		dateTagged = false;
		nameTagged = false;
		twitterTagged = false;
		furaffinityTagged = false;
		blueskyTagged = false;
		lookupCleared = {};
		sourceTypedIn = false;
		dateTypedIn = false;
		appliedArtist = null;
		// The tag-suggestion state rides along: the accepted tags, the rating
		// entail.dev returned for the PREVIOUS image, and its NSFW box (SONA-220).
		tagsValue = data.imageTags.join(', ');
		suggestedRating = null;
		nsfw = data.image.nsfw;
		// And the in-flight flag: a navigation away mid-save would otherwise leave
		// B's Save button disabled until A's request lands.
		saving = false;
	}

	// The image is not published, so "look this up" means "send a private file to
	// a third party" — say so before the click and again after it. Bound to the
	// checkbox rather than derived from the saved row: an operator who ticks
	// Private and then runs the lookup is about to send an unpublished file, and
	// a disclosure keyed on the row would say nothing until the save.
	let isPrivate = $state(untrack(() => !data.image.published));
	// Either half makes the file one no visitor can see: the stored row is what
	// hides it today, the checkbox is the operator's intent to hide it at the
	// next save. Unticking Private on a row that is still unpublished does not
	// turn the lookup into a public-file lookup.
	const sendingPrivate = $derived(!data.image.published || isPrivate);
	// What the file that ACTUALLY went out was, read when the request fired. The
	// hint above the button is about the next click, so it stays live; the notice
	// under a finished lookup describes a send that already happened, and reading
	// the checkbox live let a tick made after the click rewrite that history.
	let sentPrivate = $state(false);
	const ratingTagText = $derived(
		lookup.kind === 'results' ? ratingTag(strictestRating(lookup.data.matches)) : null
	);
	// Two rating pills can sit beside the one NSFW box, so it points at whichever
	// of them is on screen (SONA-156 + SONA-220).
	const nsfwDescribedBy = $derived(
		[ratingTagText ? 'lookup-rating-tag' : undefined, suggestedRating ? 'tags-rating' : undefined]
			.filter(Boolean)
			.join(' ') || undefined
	);
	// The source field can carry two descriptions at once: the tag-suggestions
	// hint that points at it, and the "From lookup" tag (SONA-220 + SONA-156).
	const sourceFieldDescribedBy = $derived(
		[sourceDescribedBy, sourceTagged ? 'source-lookup-tag' : undefined].filter(Boolean).join(' ') ||
			undefined
	);

	/** What the last lookup put on the page OUTSIDE the two prefilled fields,
	 * undone the moment a new search starts: none of it is recoverable from the
	 * result on its way, and what it says is about a search that is over.
	 *
	 * The source post URL and the commissioned date are the exception. Blanking
	 * them for the length of the round trip tears down everything downstream of
	 * the URL — the suggestion control drops its standing chips and its rating
	 * the moment that field changes (SONA-220) — and a lookup that comes back
	 * with the same post, or fails outright, then has nothing to put back. They
	 * are replaced, or emptied, in applyPrefill when the result lands, which is
	 * also when the status line can say so. The upload page's resetSharedResult,
	 * plus the inline new-artist fields this page owns. */
	function resetLookupPrefill() {
		clearFilledArtist();
		// The mode is left alone. Flipping back to the artist select unmounts the
		// inline form, and four of its inputs (Telegram, DeviantArt, Patreon,
		// Instagram) are uncontrolled — anything typed there goes with
		// the form. An empty required form is a smaller cost than lost typing,
		// and the clearing announcement in startLookup says what happened.
		lookupFilled = {};
		lookupCleared = {};
		sourceTypedIn = false;
		dateTypedIn = false;
		appliedArtist = null;
		// A clash carried into the parent select belongs to the lookup that found
		// it, so a second lookup must not leave the first one's piece on offer. The
		// one the operator actually chose stays: dropping it would silently blank
		// the select and save no parent, which is what carrying it in prevented.
		extraParents = extraParents.filter((c) => String(c.id) === selectedParentId);
	}

	/** Empty what a lookup filled in the inline new-artist form and nobody has
	 * edited since. */
	function clearFilledArtist() {
		if (nameTagged) artistName = '';
		if (twitterTagged) newTwitter = '';
		if (furaffinityTagged) newFuraffinity = '';
		if (blueskyTagged) newBluesky = '';
		nameTagged = false;
		twitterTagged = false;
		furaffinityTagged = false;
		blueskyTagged = false;
		lookupSeeded = {};
		formPerson = null;
	}

	function startLookup() {
		if (lookup.kind === 'searching') return;
		// The reset empties inline new-artist fields the last lookup filled while
		// the form stays on screen, so a sighted operator watches them empty and a
		// screen-reader one gets nothing. Say it with the searching announcement.
		const clearedInline =
			artistMode === 'new' && (nameTagged || twitterTagged || furaffinityTagged || blueskyTagged);
		resetLookupPrefill();
		lookupAbort?.abort();
		stopIdentity();
		const controller = new AbortController();
		lookupAbort = controller;
		lookup = { kind: 'searching' };
		sentPrivate = sendingPrivate;
		if (clearedInline) announcer.say(m.admin_lookup_announce_searching_cleared());
		// What runLookup settled on, so the catch below can keep this lookup's own
		// answer to "did the file leave the browser" instead of assuming it did.
		let settled: LookupState | null = null;
		// Whether the result reached the panel. The callback writes the state
		// before it prefills from it, so a throw out of the prefill must not be
		// read as "nothing arrived" and rewrite the matches away. Nothing in
		// applyPrefill throws today — the upload page's announcement is what made
		// this reachable there — but the two pages catch into the same failed
		// state and should decide it the same way.
		let applied = false;
		void runLookup({ imageId: data.image.id }, { signal: controller.signal })
			.then((next) => {
				settled = next;
				if (lookupAbort !== controller) return;
				lookup = next;
				applied = true;
				// Part of the same click.
				if (next.kind === 'results' && identityRequest(next.data)) {
					identityWaiting = true;
					void askWhoDrewIt();
				}
				applyPrefill(next);
				// Cleared last, so a throw in applyPrefill still reads as this
				// lookup's in the catch below rather than as a cancelled one.
				lookupAbort = null;
			})
			// runLookup itself resolves on every path, so only a throw in the
			// callback above lands here. Without this the panel would sit on
			// "searching" for the rest of the page's life, with nothing to retry
			// from. What that synthesised failure discloses about the file having
			// left the browser is sentAfterApplyThrew's call, off the state the
			// request settled on — hardcoding it put a private-image notice on a
			// client-refused too_large the bytes never left for.
			.catch(() => {
				if (lookupAbort !== controller) return;
				lookupAbort = null;
				if (!applied) {
					const sent = sentAfterApplyThrew(settled);
					lookup = { kind: 'failed', reason: 'unavailable', sent };
				}
				console.error(LOOKUP_RESULT_THREW);
			});
	}

	function cancelLookup() {
		lookupAbort?.abort();
		lookupAbort = null;
		closeLookup();
	}

	/** Fields only. A handle with no local artist behind it is not a reason to
	 * change this image's artist: the panel offers "Add {handle} as a new
	 * artist", and only that click flips the form and seeds it — the same rule
	 * the upload page's "Use {name}" follows. Flipping here would seed a
	 * duplicate artist behind the operator's back and re-credit a piece that
	 * already has one. */
	function applyPrefill(next: LookupState, emptied: LookupCleared = {}) {
		// A failure, or a search cancelled back to idle, leaves both fields exactly
		// as they are: there is no new post to describe them, and what the last
		// lookup wrote is still the best thing the page knows.
		//
		// A no-match is not one of those. It is a settled result with nothing to
		// prefill, so it runs the whole of this: it fills neither field, which
		// empties whatever the last lookup filled and records it for the sentence
		// the panel's no-match arm renders. Returning early here instead left the
		// last lookup's URL and date on the form, still tagged From lookup, under
		// a panel saying Sona found nothing.
		// A partial answer with FuzzySearch missing and no confident row is read
		// the same way: its Bluesky leads are shown, and the fields stay.
		if ((next.kind !== 'results' && next.kind !== 'no_match') || resultKeepsLastPrefill(next)) return;
		// A new result describes a new seed, even when that seed is empty.
		lookupSeeded = {};
		// A field the LAST prefill wrote and the operator has not typed over since
		// is still the lookup's to replace, so this result reads it as empty and
		// fills it. Only the tag can tell the two apart, which is why the value is
		// kept until here rather than blanked when the search started.
		const ownSource = sourceTagged ? '' : sourcePostUrl;
		const ownDate = dateTagged ? '' : commissionedAt;
		const fields: LookupFields =
			next.kind === 'results'
				? prefillForResult(next.data, { sourcePostUrl: ownSource, commissionedAt: ownDate })
				: {};
		lookupFilled = fields;
		// Seeded with what the caller says was already emptied, and unset again for
		// a field this result writes back — the upload page's applyShared rule.
		const cleared: LookupCleared = { ...emptied };
		if (fields.sourcePostUrl !== undefined) {
			// Assigned plainly. A second lookup that lands on the SAME post writes
			// the same string, and $state only notifies on a value that differs, so
			// the suggestion control keeps the chips and the rating it is holding
			// rather than answering a change that did not happen.
			sourcePostUrl = fields.sourcePostUrl;
			sourceTagged = true;
			cleared.sourcePostUrl = false;
		} else if (sourceTagged) {
			// This result has no post to offer — no match, or a clash whose URL
			// belongs to another piece — so the last one's URL goes now, and the
			// status line says it was emptied rather than left alone.
			sourcePostUrl = '';
			sourceTagged = false;
			cleared.sourcePostUrl = true;
		}
		if (fields.commissionedAt !== undefined) {
			commissionedAt = fields.commissionedAt;
			dateTagged = true;
			cleared.commissionedAt = false;
		} else if (dateTagged) {
			commissionedAt = '';
			dateTagged = false;
			cleared.commissionedAt = true;
		}
		lookupCleared = cleared;
	}

	/** The inline new-artist form obeys the same rule as the two fields above:
	 * a lookup is a suggestion, so it fills only what is empty, tags what it
	 * filled, and the tag clears the moment the operator edits that field. */
	function seedNewArtist(handle: string, site: LookupSite, linkable: boolean): NewArtistSeed {
		// A poster is somebody else than a person the form was filled from.
		if (formPerson) clearFilledArtist();
		const url = site === 'Twitter' ? newTwitter : site === 'Bluesky' ? newBluesky : newFuraffinity;
		const seed = newArtistSeed(handle, site, linkable, {
			artistName: artistName.trim() === '',
			profileUrl: url.trim() === ''
		});
		// Merged field by field, never replaced. A second click on the same result
		// seeds nothing, because the first click already filled the fields it was
		// allowed to touch, and overwriting the record with that empty seed would
		// retract the sentence describing what the FIRST click wrote — and the
		// guess disclosure with it — while the values and their "From lookup" tags
		// stay on screen. A partial re-seed (the operator cleared the name, then
		// clicked again) is the same retraction one field narrower: it writes the
		// name only, and a replaced record would drop the profile URL while that
		// field keeps its value and its tag.
		lookupSeeded = { ...lookupSeeded, ...seed };
		if (seed.artistName !== undefined) {
			artistName = seed.artistName;
			nameTagged = true;
		}
		if (seed.profileUrl !== undefined) {
			if (site === 'Twitter') {
				newTwitter = seed.profileUrl;
				twitterTagged = true;
			} else if (site === 'Bluesky') {
				newBluesky = seed.profileUrl;
				blueskyTagged = true;
			} else {
				newFuraffinity = seed.profileUrl;
				furaffinityTagged = true;
			}
		}
		// What THIS click wrote. The caller announces on it rather than on the
		// merged record, which survives a click that wrote nothing and would
		// therefore report the first click's work as this one's.
		return seed;
	}

	/** The inline form with what ReFurrer has on the person it named (SONA-244).
	 * The same rule: only what is empty, once what a lookup filled and nobody has
	 * edited since is gone. That was about whoever was picked before, and a link of
	 * theirs that this person has none of must not stay beside this one's. */
	function addPerson(person: RefurrerPerson) {
		artistMode = 'new';
		const { twitter, bluesky, furaffinity } = person.prefill;
		clearFilledArtist();
		const free = (value: string) => value.trim() === '';
		let wrote = false;
		if (free(artistName)) {
			artistName = person.name;
			nameTagged = wrote = true;
		}
		if (twitter && free(newTwitter)) {
			newTwitter = twitter;
			twitterTagged = wrote = true;
		}
		if (bluesky && free(newBluesky)) {
			newBluesky = bluesky;
			blueskyTagged = wrote = true;
		}
		if (furaffinity && free(newFuraffinity)) {
			newFuraffinity = furaffinity;
			furaffinityTagged = wrote = true;
		}
		formPerson = person;
		// The panel's status line reports what was filled.
		if (!wrote) announcer.say(m.admin_lookup_announce_seed_kept());
	}

	/** Put a saved artist in the select's options. One who was already there takes the
	 * name they were saved with: an import can rename them. */
	function listArtist({ id, name }: { id: number; name: string }) {
		artistList = [...artistList.filter((a) => a.id !== id), { id, name }].sort((a, b) => a.name.localeCompare(b.name));
	}

	/** Save the registry artist to this site and use them for the piece, unless the
	 * page has moved on to another result, artist, or image while it saved. */
	async function importArtist(candidate: RegistryCandidate): Promise<boolean> {
		const result = lookup;
		if (result.kind !== 'results') return false;
		const changes = artistChanges;
		const artist = await importRegistryArtist(candidate);
		if (!artist) return false;
		listArtist(artist);
		const changed = savedOverLine(artist);
		if (changed) toast.success(changed);
		// By its matches: an answer to Try again replaces the result, not the lookup.
		const now = lookup.kind === 'results' ? lookup.data : null;
		const current = now?.matches === result.data.matches;
		if (now && current) lookup = { ...result, data: withCreatedArtist(now, artist, '', !answeredByAccount(result.data)) };
		if (current && artistChanges === changes) {
			useLookupArtist({ id: artist.id, name: artist.name });
		}
		return true;
	}

	/** Ask who drew the post the result found: after a lookup, and again from the
	 * panel's Try again. Whatever replaces the result stops it, so an answer that
	 * arrives belongs to the one on screen. The form isn't touched. */
	async function askWhoDrewIt() {
		if (lookup.kind !== 'results') return;
		identityAbort?.abort();
		const controller = new AbortController();
		identityAbort = controller;
		const identity = await askIdentity(lookup.data, { signal: controller.signal });
		if (identityAbort !== controller) return;
		identityAbort = null;
		identityWaiting = false;
		if (identity && lookup.kind === 'results') lookup = { ...lookup, data: { ...lookup.data, identity } };
	}

	function stopIdentity() {
		identityAbort?.abort();
		identityAbort = null;
		identityWaiting = false;
	}

	/** "Use {name}" or "Add {handle} as a new artist" on a possible match is the
	 * operator's word that the post shows this piece: the result counts as
	 * confident from here, and the empty fields fill from it the way they do when
	 * a confident one arrives. Returns whether there was an offer to accept. */
	function confirmPossible(): boolean {
		if (lookup.kind !== 'results') return false;
		const confirmed = withConfirmedPossible(lookup.data);
		if (confirmed === lookup.data) return false;
		lookup = { ...lookup, data: confirmed };
		// What this result emptied when it landed stays emptied for a field the
		// accepted post does not fill back, or a date it cleared reads as "left as
		// it was" (SONA-220).
		applyPrefill(lookup, lookupCleared);
		return true;
	}

	function useLookupArtist(artist: { id: number; name: string }) {
		confirmPossible();
		artistMode = 'existing';
		// The options were built when the page loaded. An artist created in another
		// tab since then comes back as a candidate with no option of their own, so
		// the button would flip to "Using {name}" over an empty select and the save
		// would be refused by `required`.
		// Unlike a clash parent carried into the variant select, this option stays
		// through the next lookup: an artist is a global record, so once it is known
		// it belongs in the list, while a clash is one result's finding about this
		// image.
		if (!artistList.some((a) => a.id === artist.id)) {
			artistList = [...artistList, artist].sort((a, b) => a.name.localeCompare(b.name));
		}
		selectedArtistId = artist.id;
		appliedArtist = artist;
		// The seed record and the field tags are left standing. The sentence they
		// feed is about fields this click replaced with the select, so the PROP is
		// gated on the mode instead — clearing the record here would empty the
		// inline form's story while its values stayed typed in, and flipping back
		// to new-artist mode would show Sona's name and link with no "From lookup"
		// tag and nothing said about where they came from (3.3.2).
		announcer.say(m.admin_lookup_announce_using({ name: artist.name }));
	}

	async function addAsVariant(clash: Pick<SourceClash, 'imageId' | 'title'>) {
		// The options were built when the page loaded. A clash piece uploaded in
		// another tab since then has none, so the select would fall back to blank
		// with the panel already closed: the operator asked for a variant and would
		// silently save none. Carry the clash in as its own option first.
		if (!parentOptions.some((c) => c.id === clash.imageId)) {
			extraParents = [...extraParents, { id: clash.imageId, title: clash.title }];
		}
		selectedParentId = String(clash.imageId);
		// Idle, and without the cleared record, for the same reason closeLookup
		// drops it: the idle arm draws whatever stands there.
		stopIdentity();
		lookup = { kind: 'idle' };
		lookupCleared = {};
		// The click unmounted its own button; land on the select it just set.
		await tick();
		parentSelect?.focus();
	}

	/** "Make this a variant" in the duplicate-link dialog (SONA-245): the parent
	 * select, plus the parent's artist, date, and source link copied into the
	 * fields that are empty. A field with a value keeps it. Nothing is saved
	 * until the owner saves. */
	function makeVariantOf(piece: SourceDuplicate) {
		asks.cancel({ focus: false });
		// In new-artist mode the typed name is the artist, whatever the select holds.
		const noArtist = artistMode === 'existing' ? selectedArtistId === '' : !artistName.trim();
		const fill = variantFill({ artistId: noArtist ? '' : 'typed', commissionedAt, sourcePostUrl }, piece);
		if (fill.artistId !== undefined) {
			artistMode = 'existing';
			if (!artistList.some((a) => a.id === fill.artistId)) {
				artistList = [...artistList, { id: fill.artistId, name: piece.artistName ?? '' }].sort((a, b) =>
					a.name.localeCompare(b.name)
				);
			}
			selectedArtistId = fill.artistId;
			appliedArtist = null;
		}
		if (fill.commissionedAt !== undefined) commissionedAt = fill.commissionedAt;
		if (fill.sourcePostUrl !== undefined) sourcePostUrl = fill.sourcePostUrl;
		void addAsVariant(piece);
	}

	/** Close and Cancel destroy the button the operator is on, so focus goes
	 * back to the control the lookup started from. */
	function closeLookup() {
		stopIdentity();
		lookup = { kind: 'idle' };
		// And the record of what that lookup emptied: the panel's idle arm draws
		// it, so a record left standing kept the panel open as a bordered card
		// holding the sentence after the operator asked for it to go (SONA-220).
		lookupCleared = {};
		lookupPill?.focus();
	}
</script>

<LiveAnnouncer {announcer} />

<div class="page-header">
	<h1>{m.admin_image_edit_title()}</h1>
</div>

{#if form?.error}
	<p class="error" role="alert">{form.error}</p>
{/if}

<div class="edit-layout">
	<div class="edit-sidebar">
		<div class="image-preview">
			<img src={data.image.imageUrl} alt={data.image.title} />
		</div>

		{#if data.ownerCharacter}
			<form method="POST" action="?/reference" use:enhance={() => {
				return async ({ update, result }) => {
					// The action already reports which way it went — deriving it here
					// keeps the flag honest when the submit was a set, not a clear.
					if (result.type === 'success') referenceCleared = result.data?.referenceCleared === true;
					await update();
					await tick();
					if (result.type === 'success') (referenceButton ?? referenceHint)?.focus();
				};
			}} class="reference-control">
				<!-- Persistent live region: text toggles in place (rather than the node
				     being inserted/removed) so NVDA/JAWS announce the state change reliably. -->
				<p class="reference-current" role="status">
					{#if data.ownerCharacter.isReference}✓ {m.admin_image_reference_current({ name: data.ownerCharacter.name })}{:else if referenceCleared}{m.admin_image_reference_cleared()}{/if}
				</p>
				{#if data.ownerCharacter.isReference}
					<input type="hidden" name="clear" value="on" />
					<button bind:this={referenceButton} type="submit" class="btn btn-secondary reference-btn">{m.admin_image_reference_clear()}</button>
					{#if data.image.parentImageId != null}
						<!-- A designation made before the variant rule existed: the row still
						     says it is the reference sheet, but /art has stopped showing it.
						     Say so here, or the admin claims a sheet the public page drops. -->
						<small class="hint">{m.admin_image_reference_variant()}</small>
					{/if}
				{:else if data.image.parentImageId != null}
					<!-- /art excludes variants from both ref-sheet paths (SONA-18), so
					     offering the control here would promise something the public
					     page ignores. The clear branch above stays reachable for a
					     variant designated before that rule existed. tabindex="-1": the
					     focus target when clearing removes the button, never a tab stop. -->
					<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
					<small bind:this={referenceHint} tabindex="-1" class="hint">{m.admin_image_reference_variant()}</small>
				{:else}
					<button bind:this={referenceButton} type="submit" class="btn btn-secondary reference-btn">{m.admin_image_reference_set({ name: data.ownerCharacter.name })}</button>
					{#if data.ownerCharacter.replacesOther}
						<small class="hint">{m.admin_image_reference_replaces()}</small>
					{/if}
				{/if}
			</form>
		{/if}
	</div>

	<!-- Keyed on the image so a same-route navigation to a different image builds
	     the whole form again from that image's data. Fields seeded by a plain
	     attribute (the artist and collection selects, the character chips, the
	     checkboxes, the variant label, the dates) only re-render when the
	     expression's value changes, so without this an operator's edit to one of
	     them carries over to the next image whenever the two share a value. -->
	{#key data.image.id}
		<form method="POST" action="?/save" use:enhance={({ formData, formElement, submitter }) => {
			saving = true;
			// A result that lands after a move to another image, or away and back,
			// has nothing to say about the form now showing, `saving` included: the
			// move already cleared it, and it may be true for this form's own save.
			const submittedFrom = formGeneration;
			return async ({ result, update }) => {
				if (submittedFrom !== formGeneration) return;
				if (!asks.take(result, formElement, submitter, formData)) await update();
				saving = false;
			};
		}} class="edit-form">
			<label>
				<span>{m.admin_field_title()}</span>
				<input type="text" class="input" name="title" bind:value={title} required />
			</label>

			<fieldset class="artist-section">
				<legend>{m.admin_field_artist()}</legend>
				<div class="artist-toggle-row">
				<div class="artist-toggle">
					<button
						type="button"
						class="toggle-btn"
						class:active={artistMode === 'existing'}
						onclick={() => (artistMode = 'existing')}
					>
						{m.admin_upload_select_existing()}
					</button>
					<button
						type="button"
						class="toggle-btn"
						class:active={artistMode === 'new'}
						onclick={() => (artistMode = 'new')}
					>
						{m.admin_upload_add_new_artist()}
					</button>
				</div>
				{#if data.lookupEnabled}
					<!-- Pushed to the end of the row: flush against the two-segment
					     toggle it reads as a third segment of that control. -->
					<button
						type="button"
						class="lookup-pill"
						bind:this={lookupPill}
						aria-describedby="lookup-hint"
						aria-disabled={lookup.kind === 'searching'}
						onclick={startLookup}
					>
						<Search size={14} aria-hidden="true" /> {m.admin_lookup_button()}
					</button>
				{/if}
				</div>
				{#if data.lookupEnabled}
					<small class="hint" class:hint-warn={sendingPrivate} id="lookup-hint">
						{sendingPrivate ? m.admin_lookup_hint_private() : m.admin_lookup_hint()}
					</small>
				{:else if data.fromCommission}
					<!-- Said even without a key: adding one wouldn't turn the lookup on
					     for this piece, so the Settings hint would point nowhere. -->
					<small class="hint" id="lookup-hint">{m.admin_lookup_off_commission()}</small>
				{:else}
					<small class="hint" id="lookup-hint">
						{m.admin_lookup_no_key_pre()}<a class="link" href="/admin/settings?tab=connections"
							>{m.admin_lookup_no_key_link()}</a
						>{m.admin_lookup_no_key_post()}
					</small>
				{/if}

				{#if data.lookupEnabled}
					<!-- No key means no lookup can ever start, so the panel's empty
					     landmark and the gap it holds open earn nothing (SONA-156). -->
					<ArtistLookupPanel
						{lookup}
						filled={lookupFilled}
						edited={lookupEdited}
						cleared={lookupCleared}
						seeded={artistMode === 'new' ? lookupSeeded : {}}
						seedEdited={lookupSeedEdited}
						appliedArtist={artistMode === 'existing' ? appliedArtist : null}
						editMode
						variantBlockedLine={variantBlockedLine}
						privateNotice={sentPrivate && lookupSentFile(lookup)}
						onclose={closeLookup}
						onretry={startLookup}
						oncancel={cancelLookup}
						onuseartist={useLookupArtist}
						onaddnew={async (seed) => {
							// Only this click flips the form. The operator may have opened the
							// inline form by hand before the lookup, though, and then nothing
							// switched — say it only when this click is what did.
							const wasExisting = artistMode === 'existing';
							artistMode = 'new';
							// Before the seed: the prefill this runs starts a new seed record,
							// and would drop what the seed below writes.
							const accepted = confirmPossible();
							const wrote = seedNewArtist(seed.handle, seed.site, seed.linkable);
							// A seed that wrote something is announced by the panel's own status
							// line. An empty handle (the no_match action) writes nothing, so the
							// select is replaced by a name field with nothing said about it.
							// Judged by what THIS click wrote: the record keeps the previous
							// seed, so reading it would call a click that wrote nothing a
							// success and leave a second click unanswered.
							const seededNothing = seedStatusKind(wrote) === 'none';
							if (wasExisting && seededNothing) announcer.say(m.admin_lookup_announce_new_form());
							// The form was already open, the seed had both a handle and a link
							// to offer, and the fields hold the operator's own values: this
							// click wrote nothing because what it carried was already spoken
							// for. An empty name field is the one case this sentence would be
							// false in, and there the focus move below is the answer.
							else if (seededNothing && seed.handle && seed.linkable && artistName.trim() !== '')
								announcer.say(m.admin_lookup_announce_seed_kept());
							// The no_match action carries no handle, and an unlinked site
							// (SONA-219) carries no profile URL, so in both cases fewer fields
							// were offered than "already have values, so Sona left them alone"
							// claims — the FurAffinity field it names is empty and was never a
							// candidate. The click still has to be answered, so say the state
							// it found the form in.
							else if (seededNothing && artistName.trim() !== '')
								announcer.say(m.admin_lookup_announce_form_already_open());
							// Nothing landed in the name field, and both sentences above tell the
							// operator to type it — so that is where focus goes. Accepting an
							// offer goes there too: the result now reads as confident, so the
							// action row re-renders in another branch and the button the
							// operator clicked is destroyed, and focus would otherwise drop
							// to <body> (2.4.3).
							if (artistName.trim() === '' || accepted) {
								await tick();
								artistNameInput?.focus();
							}
						}}
						onaddvariant={addAsVariant}
						personLine={artistMode === 'new' ? personLine : ''}
						onimport={importArtist}
						onaddperson={addPerson}
						{identityWaiting}
						onaskagain={askWhoDrewIt}
					/>
				{/if}

				{#if artistMode === 'existing'}
					<label>
						<span>{m.admin_field_artist()}</span>
						<select class="input" name="artistId" bind:value={selectedArtistId} onchange={() => (appliedArtist = null)} required>
							<option value="">{m.admin_upload_select_artist()}</option>
							{#each artistList as artist}
								<option value={artist.id}>{artist.name}</option>
							{/each}
						</select>
					</label>
				{:else}
					<input type="hidden" name="artistId" value="new" />
					{#if refurrerPersonId}
						<input type="hidden" name="refurrerPersonId" value={refurrerPersonId} />
					{/if}
					<!-- Same shape as the commissioned-date and source-URL fields: the
					     label wraps its own text, the "From lookup" tag is a sibling
					     reached through aria-describedby (SONA-220), and typing in the
					     field drops the tag. Typing in any of these is a change to the
					     artist, so an import that lands after it only joins the list. -->
					<div class="field" oninput={() => artistChanges++}>
						<div class="label-row">
							<label class="field-label" for="artistName">{m.admin_field_artist_name()}</label>
							{#if nameTagged}
								<span class="lookup-tag" id="artist-name-lookup-tag">{m.admin_lookup_from_lookup()}</span>
							{/if}
						</div>
						<input
							id="artistName"
							type="text"
							class="input"
							placeholder={m.admin_upload_artist_name_placeholder()}
							name="artistName"
							bind:this={artistNameInput}
							bind:value={artistName}
							oninput={() => (nameTagged = false)}
							aria-describedby={nameTagged ? 'artist-name-lookup-tag' : undefined}
							required
						/>
					</div>
					<div class="social-grid" oninput={() => artistChanges++}>
						<div class="field">
							<div class="label-row">
								<label class="field-label" for="new-artist-twitter">Twitter/X</label>
								{#if twitterTagged}
									<span class="lookup-tag" id="twitter-lookup-tag">{m.admin_lookup_from_lookup()}</span>
								{/if}
							</div>
							<input
								id="new-artist-twitter"
								type="text"
								class="input"
								placeholder={m.admin_social_handle_placeholder()}
								name="twitter"
								bind:value={newTwitter}
								oninput={() => (twitterTagged = false)}
								aria-describedby={twitterTagged ? 'twitter-lookup-tag' : undefined}
							/>
						</div>
						<div class="field">
							<div class="label-row">
								<label class="field-label" for="new-artist-bluesky">Bluesky</label>
								{#if blueskyTagged}
									<span class="lookup-tag" id="bluesky-lookup-tag">{m.admin_lookup_from_lookup()}</span>
								{/if}
							</div>
							<input
								id="new-artist-bluesky"
								type="text"
								class="input"
								placeholder="bsky.app/profile/..."
								name="bluesky"
								bind:value={newBluesky}
								oninput={() => (blueskyTagged = false)}
								aria-describedby={blueskyTagged ? 'bluesky-lookup-tag' : undefined}
							/>
						</div>
						<label>
							<span>Telegram</span>
							<input type="text" class="input" placeholder="t.me/..." name="telegram" />
						</label>
						<div class="field">
							<div class="label-row">
								<label class="field-label" for="new-artist-furaffinity">FurAffinity</label>
								{#if furaffinityTagged}
									<span class="lookup-tag" id="furaffinity-lookup-tag">{m.admin_lookup_from_lookup()}</span>
								{/if}
							</div>
							<input
								id="new-artist-furaffinity"
								type="text"
								class="input"
								placeholder="furaffinity.net/user/..."
								name="furaffinity"
								bind:value={newFuraffinity}
								oninput={() => (furaffinityTagged = false)}
								aria-describedby={furaffinityTagged ? 'furaffinity-lookup-tag' : undefined}
							/>
						</div>
						<label>
							<span>DeviantArt</span>
							<input type="text" class="input" placeholder="deviantart.com/..." name="deviantart" />
						</label>
						<label>
							<span>Patreon</span>
							<input type="text" class="input" placeholder="patreon.com/..." name="patreon" />
						</label>
						<label>
							<span>Instagram</span>
							<input type="text" class="input" placeholder="instagram.com/..." name="instagram" />
						</label>
					</div>
				{/if}
			</fieldset>

			<!-- A variant shows under its parent's collection on the public site, so
			     the note follows the parent picker as it changes, not the saved row.
			     It sits outside the label so it stays out of the select's name. -->
			<div class="field">
				<label>
					<span>{m.admin_field_collection()}</span>
					<select
						class="input"
						name="collectionId"
						aria-describedby={selectedParentId ? 'collection-variant-hint' : undefined}
					>
						<option value="">{m.admin_upload_no_collection()}</option>
						{#each data.collections as collection}
							<option value={collection.id} selected={collection.id === data.image.collectionId}>{collection.name}</option>
						{/each}
					</select>
				</label>
				{#if selectedParentId}
					<small class="hint" id="collection-variant-hint">{m.admin_collection_variant_hint()}</small>
				{/if}
			</div>

			<!-- Tags takes a full-width row of its own so the "Suggest tags" pill sits
			     beside the input. The control draws the existing-tags hint under the
			     field, as this form did before it. -->
			<!-- The tray's card ends 20px above the variant controls, close enough to
			     read as part of the tray; the wrapper adds room under it while it is
			     open, and only then, so the resting form keeps its rhythm. -->
			<div class="tags-field">
				<TagSuggestions
					bind:value={tagsValue}
					bind:rating={suggestedRating}
					bind:sourceDescribedBy
					sourceUrl={sourcePostUrl}
					existingTags={data.tags.map((t) => t.name)}
				/>
			</div>

			{#if data.hasVariants}
				<p class="hint">{m.admin_variant_parent_hint()}</p>
			{:else}
				<div class="row">
					<label class="flex-1">
						<span>{m.admin_field_variant_of()}</span>
						<select class="input" name="parentImageId" bind:this={parentSelect} bind:value={selectedParentId}>
							<option value="">{m.admin_variant_none()}</option>
							{#each parentOptions as candidate}
								<option value={String(candidate.id)}>{candidate.title}</option>
							{/each}
						</select>
					</label>
					{#if selectedParentId}
						<label class="flex-1">
							<span>{m.admin_field_variant_label()}</span>
							<input
								type="text"
								class="input"
								name="variantLabel"
								placeholder={m.admin_variant_label_placeholder()}
								value={data.image.variantLabel || ''}
							/>
						</label>
					{/if}
				</div>
			{/if}

			{#if data.characters.length > 0}
				<div class="field">
					<span class="field-label">{m.gallery_featured_characters()}</span>
					<div class="character-chips">
						{#each data.characters as char}
							<label class="chip">
								<input type="checkbox" name="char-{char.id}" checked={data.imageCharacterIds.includes(char.id)} onchange={(e) => {
									const el = document.querySelector('input[name="characters"]') as HTMLInputElement;
									const current = new Set(el.value.split(',').filter(Boolean));
									if (e.currentTarget.checked) current.add(String(char.id));
									else current.delete(String(char.id));
									el.value = Array.from(current).join(',');
								}} />
								<span>{char.name}</span>
								{#if char.ownerName}<span class="chip-owner">({char.ownerName})</span>{/if}
							</label>
						{/each}
					</div>
					<input type="hidden" name="characters" value={data.imageCharacterIds.join(',')} />
				</div>
			{/if}

			<!-- The label wraps only its own text; the "From lookup" pill sits after it
			     as a sibling and is referenced with aria-describedby, so the input's
			     accessible name stays the field name (SONA-220). -->
			<div class="field">
				<div class="label-row">
					<label class="field-label" for="commissionedAt">{m.admin_field_commissioned_date()}</label>
					{#if dateTagged}
						<span class="lookup-tag" id="commissioned-lookup-tag">{m.admin_lookup_from_lookup()}</span>
					{/if}
				</div>
				<input
					id="commissionedAt"
					type="date"
					class="input"
					name="commissionedAt"
					bind:value={commissionedAt}
					oninput={(event) => {
						// The panel's status line reads the filled record through this tag: a
						// field typed over stops being the lookup's, and the sentence then
						// neither claims it nor says it was left alone.
						dateTagged = false;
						// And the latch for the cleared record, which no later deletion
						// lowers. Read off the event rather than the bound value, which
						// this handler may run before.
						if (event.currentTarget.value.trim() !== '') dateTypedIn = true;
					}}
					aria-describedby={dateTagged ? 'commissioned-hint commissioned-lookup-tag' : 'commissioned-hint'}
				/>
				<!-- The hint was inside the wrapping label before this restructure, which
				     put it in the input's accessible name. Out here it is a plain sibling,
				     so it is referenced instead — otherwise a screen reader never gets it
				     (1.3.1). The lookup tag joins it when there is one. -->
				<small class="hint" id="commissioned-hint">{m.admin_hint_commissioned_date()}</small>
			</div>

			<!-- One checkbox, two ratings beside it: FuzzySearch's from the artist
			     lookup (SONA-156) and entail.dev's from the tag suggestion
			     (SONA-220). Neither ever ticks it; both sit outside the label so a
			     screen reader doesn't read a classifier's guess as part of the
			     checkbox's own name. -->
			<div class="tag-check-row">
				<label class="checkbox-label">
					<input
						type="checkbox"
						name="nsfw"
						bind:checked={nsfw}
						bind:this={nsfwInput}
						aria-describedby={nsfwDescribedBy}
					/>
					<span>{m.admin_field_mark_nsfw()}</span>
				</label>
				<!-- Never checked by a lookup: the rating is what the sites said, and the
				     call about this gallery stays the operator's. -->
				{#if ratingTagText}
					<span class="rating-tag" id="lookup-rating-tag">{ratingTagText}</span>
				{/if}
				<TagRatingNote rating={suggestedRating} id="tags-rating" bind:nsfw checkbox={nsfwInput} />
			</div>

			<label class="checkbox-label">
				<input type="checkbox" name="published" bind:checked={isPrivate} />
				<span>{m.admin_field_private()} <span class="checkbox-helper">{m.admin_field_private_hint()}</span></span>
			</label>

			<label class="checkbox-label">
				<input type="checkbox" name="featured" bind:checked={featured} />
				<span>{m.admin_field_featured()}</span>
			</label>

			<label>
				<span>{m.admin_field_featured_order()}</span>
				<input type="number" class="input" name="featuredOrder" bind:value={featuredOrder} />
				<small class="hint">{m.admin_field_featured_order_hint()}</small>
			</label>

			<div class="field">
				<div class="label-row">
					<label class="field-label" for="sourcePostUrl">{m.admin_field_source_url()}</label>
					{#if sourceTagged}
						<span class="lookup-tag" id="source-lookup-tag">{m.admin_lookup_from_lookup()}</span>
					{/if}
				</div>
				<input
					id="sourcePostUrl"
					type="url"
					class="input"
					name="sourcePostUrl"
					bind:value={sourcePostUrl}
					oninput={(event) => {
						sourceTagged = false;
						if (event.currentTarget.value.trim() !== '') sourceTypedIn = true;
					}}
					aria-describedby={sourceFieldDescribedBy}
				/>
			</div>

			<div class="form-actions">
				<a href="/admin/images" class="btn btn-secondary">{m.admin_cancel()}</a>
				<button type="submit" class="btn btn-primary" disabled={saving}>
					{#if saving}<Loader2 size={16} class="spin" /> {m.admin_saving()}{:else}{m.admin_save_changes()}{/if}
				</button>
			</div>
		</form>
	{/key}
</div>

{#if sourceClash}
	<SourceClashDialog
		refusal={sourceClash}
		variant={variantBlockedLine ? null : 'make'}
		blockedLine={variantBlockedLine}
		onvariant={makeVariantOf}
		onconfirm={asks.confirm}
		oncancel={() => asks.cancel()}
	/>
{/if}
{#if unhideNames}
	<UnhideArtistDialog names={unhideNames} onconfirm={asks.confirm} oncancel={() => asks.cancel()} />
{/if}

<style>
	:global(.spin) {
		animation: spin 1s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}

	.page-header {
		margin-bottom: 24px;
	}

	h1 {
		font-size: 24px;
	}

	.error {
		color: var(--destructive);
		font-size: 14px;
		margin-bottom: 16px;
	}

	.edit-layout {
		display: grid;
		grid-template-columns: 300px 1fr;
		gap: 32px;
		align-items: start;
	}

	.image-preview {
		border-radius: var(--radius-s);
		overflow: hidden;
		background: var(--secondary);
	}

	.image-preview img {
		width: 100%;
		display: block;
	}

	.edit-sidebar {
		display: flex;
		flex-direction: column;
	}

	.reference-control {
		display: flex;
		flex-direction: column;
		gap: 8px;
		margin-top: 12px;
	}

	.reference-current {
		font-size: 13px;
		font-weight: 500;
		color: var(--foreground);
	}

	/* Desktop: size to content in the narrow sidebar column, not a full-width pill.
	   Mobile keeps the full-width button (restored in the media query below). The
	   long "use as reference sheet" label can wrap in the 300px column — left-align
	   the wrapped lines instead of the button's default centering. */
	.reference-btn {
		align-self: flex-start;
		text-align: left;
	}

	.edit-form {
		display: flex;
		flex-direction: column;
		gap: 20px;
		max-width: 600px;
		/* The NSFW row's wrapping is about this column's width, not the window's
		   (SONA-220). Safe to contain: the width comes from the grid track and the
		   max-width above, never from the content. */
		container-type: inline-size;
		container-name: admin-form;
	}

	.tags-field:has(:global(.tag-tray)) {
		margin-bottom: 12px;
	}

	label {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	label > span {
		font-size: 14px;
		font-weight: 500;
	}

	.hint {
		font-size: 12px;
		color: var(--muted-foreground);
	}

	fieldset {
		border: 1px solid var(--border);
		border-radius: var(--radius-s);
		padding: 16px;
		display: flex;
		flex-direction: column;
		gap: 16px;
	}

	legend {
		font-size: 14px;
		font-weight: 500;
		padding: 0 8px;
	}

	/* Artist lookup (SONA-156) */
	.artist-toggle-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}

	.lookup-pill {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 6px 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius-pill);
		background: transparent;
		color: var(--foreground);
		font-size: 13px;
		font-family: inherit;
		cursor: pointer;
		/* Off the toggle's shoulder: adjacent and same-height, it reads as a
		   third segment of the Select existing / Add new control. */
		margin-left: auto;
	}

	/* aria-disabled, not `disabled`: a keyboard user mid-lookup keeps the focus
	   they had. The click guard in startLookup is what actually refuses. The
	   fill is --secondary, so the text is --foreground: the --muted-foreground
	   pairing measures 3.96:1 in terracotta light (SONA-124 found the same). */
	.lookup-pill[aria-disabled='true'] {
		background: var(--secondary);
		color: var(--foreground);
		cursor: default;
	}

	/* The pill is not a .btn, so app.css's focus ring doesn't reach it. */
	.lookup-pill:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}

	.hint-warn {
		color: var(--status-warn);
	}

	.label-row {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}

	.lookup-tag {
		font-family: var(--font-primary);
		font-size: 11px;
		color: var(--muted-foreground);
		border: 1px solid var(--border);
		border-radius: var(--radius-pill);
		padding: 1px 8px;
		white-space: nowrap;
	}

	/* The row itself, the pill in it, and how the two share the row's width are
	   global — both admin forms hold the same row. See `.tag-check-row` and
	   `.rating-tag` in app.css. */

	.artist-toggle {
		display: flex;
		gap: 4px;
		background: var(--secondary);
		border-radius: var(--radius-pill);
		padding: 4px;
		width: fit-content;
	}

	.toggle-btn {
		padding: 6px 16px;
		border-radius: var(--radius-pill);
		border: none;
		background: none;
		color: var(--muted-foreground);
		font-size: 13px;
		font-family: var(--font-primary);
		cursor: pointer;
		transition: background 0.15s, color 0.15s;
	}

	.toggle-btn.active {
		background: var(--background);
		color: var(--foreground);
	}

	.social-grid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 16px;
	}

	.row {
		display: flex;
		gap: 16px;
	}

	.flex-1 {
		flex: 1;
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.field-label {
		font-size: 14px;
		font-weight: 500;
	}

	.character-chips {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}

	.chip {
		display: flex;
		flex-direction: row !important;
		align-items: center;
		gap: 6px;
		padding: 6px 12px;
		border-radius: var(--radius-pill);
		background: var(--secondary);
		font-size: 13px;
		cursor: pointer;
		transition: background 0.15s;
	}

	.chip:has(input:checked) {
		background: var(--primary);
		color: var(--primary-foreground);
	}

	.chip input {
		display: none;
	}

	.chip-owner {
		color: var(--muted-foreground);
		font-size: 11px;
	}

	.chip:has(input:checked) .chip-owner {
		color: var(--primary-foreground);
		opacity: 0.7;
	}

	.checkbox-label {
		flex-direction: row;
		align-items: center;
		gap: 8px;
	}

	.checkbox-label input {
		width: 16px;
		height: 16px;
	}

	.checkbox-helper {
		color: var(--muted-foreground);
		font-size: 12px;
		margin-left: 4px;
	}

	.form-actions {
		display: flex;
		justify-content: flex-end;
		gap: 12px;
		padding-top: 8px;
	}

	@media (max-width: 768px) {
		.page-header {
			display: none;
		}

		.edit-layout {
			grid-template-columns: 1fr;
			gap: 20px;
		}

		.image-preview {
			max-height: 200px;
		}

		.image-preview img {
			object-fit: contain;
		}

		.social-grid {
			grid-template-columns: 1fr;
		}

		.row {
			flex-direction: column;
		}

		.form-actions {
			flex-direction: column-reverse;
		}

		.reference-btn {
			align-self: stretch;
		}
	}
</style>
