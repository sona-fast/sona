<script lang="ts">
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { ExternalLink, X, Loader2 } from 'lucide-svelte';
	import { toast } from '$lib/toast.svelte';
	import { focusTrap } from '$lib/focus-trap';
	import * as m from '$lib/paraglide/messages';
	import { shouldSearch, resultToPrefill, resultHandle, type RegResult } from '$lib/registry-search';
	import { classifyQuery } from '$lib/handle-classify';
	import type { Platform } from '$lib/social-platforms';
	import { refurrerGuessLine, stillThatPerson } from '$lib/artist-identity-view';
	import type { RefurrerPerson } from '$lib/artist-identity';
	import ArtistAvatar from '$lib/components/ArtistAvatar.svelte';
	import TwitterIcon from '$lib/components/icons/TwitterIcon.svelte';
	import BlueskyIcon from '$lib/components/icons/BlueskyIcon.svelte';
	import TelegramIcon from '$lib/components/icons/TelegramIcon.svelte';
	import FurAffinityIcon from '$lib/components/icons/FurAffinityIcon.svelte';
	import DeviantArtIcon from '$lib/components/icons/DeviantArtIcon.svelte';
	import PatreonIcon from '$lib/components/icons/PatreonIcon.svelte';
	import InstagramIcon from '$lib/components/icons/InstagramIcon.svelte';

	/** Logged when a caller's oncreated handler rejects. A constant, carrying
	 * nothing from the artist: the log line is for the operator's console, not a
	 * place to put a name the page already shows. */
	const CREATED_HANDLER_THREW = 'new artist dialog: the oncreated handler threw';

	/** Logged when a caller's onimportedall handler rejects. Same shape and same
	 * reasoning as the constant above: the artists page refreshes its list with
	 * an async handler, so a rejected invalidateAll has to land somewhere. */
	const IMPORTED_ALL_HANDLER_THREW = 'new artist dialog: the onimportedall handler threw';

	interface Props {
		/** May be async: the upload page awaits a tick to move focus after the
		 * dialog closes. The dialog resolves whatever comes back and logs a
		 * rejection rather than letting it escape as an unhandled one.
		 * `hasTelegram` is the server's answer for the stored artist, so the
		 * commission form knows whether to offer "Add this Telegram". `status` is
		 * 'created' for a new artist, and `refurrerPersonId` is the ID saved with
		 * them, if any. */
		oncreated: (artist: {
			id: number;
			name: string;
			hasTelegram?: boolean;
			status?: string;
			refurrerPersonId?: string | null;
		}) => void | Promise<void>;
		oncancel: () => void;
		/** Dialog heading — e.g. "New Manager" when the created artist will manage a pack. */
		title?: string;
		/** Called after a successful "Import all" (bulk catalog import) so the
		 * caller can refresh its artist list. Optional — a toast is shown anyway.
		 * May be async: the artists page awaits invalidateAll here. The dialog
		 * resolves whatever comes back and logs a rejection rather than letting it
		 * escape as an unhandled one. */
		onimportedall?: () => void | Promise<void>;
		/** Whether the shared registry is connected — passed from page load so the
		 *  registry search UI is decided BEFORE the modal renders (no flash-then-hide). */
		registryEnabled?: boolean;
		/** Seed the name field (SONA-156: the handle an image match named). */
		initialName?: string;
		/** Seed social fields with profile URLs or bare handles, keyed by the
		 * column name. The server builds the profile URL from a bare handle. */
		initialSocials?: Partial<Record<Platform, string>>;
		/** Where the seed came from: an image match ('lookup'), the link pasted
		 * into a commission entry ('link'), or the person ReFurrer named
		 * ('refurrer', with `refurrerPerson`). Each adds the disclosure that Sona
		 * guessed these values, and runs the registry search once on open. */
		prefillSource?: 'lookup' | 'link' | 'refurrer';
		/** Whose name and links those are (SONA-244). Their ID is saved with the
		 * artist while the form still describes them. */
		refurrerPerson?: RefurrerPerson | null;
		/** The site the lookup filled from, named in that disclosure. Empty when
		 * only the name was filled (Weasyl and e621 have no artist column). */
		prefillSite?: string;
		/** Offer the "keep private (commission ledger only)" checkbox (SONA-236).
		 * The artists page sets it; pickers that create an artist for a piece
		 * don't need it. */
		allowLedgerPrivate?: boolean;
		/** Start with Keep private ticked: a commission entry's artist (SONA-236). */
		startPrivate?: boolean;
	}
	let {
		oncreated,
		oncancel,
		title = m.admin_new_artist_title(),
		onimportedall,
		registryEnabled = false,
		initialName = '',
		initialSocials,
		prefillSource,
		prefillSite = '',
		refurrerPerson = null,
		allowLedgerPrivate = false,
		startPrivate = false
	}: Props = $props();

	// Mirrors the Edit Artist modal on /admin/artists, but creates via the
	// /api/artists endpoint (AJAX) so the caller gets the new id back immediately
	// and can use it in dropdowns without a page reload.
	// Seeds, read once: these props describe how the dialog OPENS, and a later
	// prop change must not overwrite what the operator has since typed. untrack
	// is the documented spelling for that (the ConCard pattern).
	let name = $state(untrack(() => initialName));
	let twitter = $state(untrack(() => initialSocials?.twitter ?? ''));
	let bluesky = $state(untrack(() => initialSocials?.bluesky ?? ''));
	let telegram = $state(untrack(() => initialSocials?.telegram ?? ''));
	let furaffinity = $state(untrack(() => initialSocials?.furaffinity ?? ''));
	let deviantart = $state(untrack(() => initialSocials?.deviantart ?? ''));
	let patreon = $state(untrack(() => initialSocials?.patreon ?? ''));
	let instagram = $state(untrack(() => initialSocials?.instagram ?? ''));
	const guessed = untrack(() => prefillSource !== undefined);
	/** The prefill mark describes each field Sona filled. */
	const markFor = (col: Platform) => (guessed && prefillSite && initialSocials?.[col] ? 'lookup-prefill-mark' : undefined);
	/** A filled profile URL is long and gets the whole row. A handle fits in half. */
	const wide = (col: Platform) =>
		!!initialSocials?.[col] && (prefillSource !== 'refurrer' || /^https?:/.test(initialSocials[col] ?? ''));
	let ledgerPrivate = $state(untrack(() => allowLedgerPrivate && startPrivate));
	// Keep private promises the artist stays out of the shared registry, so the
	// name isn't sent there as a search either while it's ticked (SONA-236).
	// Unticking searches for the name as typed.
	let registrySearch = $derived(registryEnabled && !(allowLedgerPrivate && ledgerPrivate));
	let nameInput = $state<HTMLInputElement>();
	let saving = $state(false);
	let errorMsg = $state('');

	// Optional pull from the shared registry: the NAME field IS the search — typing
	// debounce-searches the registry and offers matches as a combobox dropdown;
	// picking one prefills + links, otherwise the typed text is just the new name.
	let registryResults = $state<RegResult[]>([]);
	let registrySearching = $state(false);
	let pulled = $state<{ globalId: string; version: number; avatarUrl: string | null } | null>(null);
	// A registry pick is an artist of the registry's own. Otherwise the ID stays
	// while the name is theirs or a link goes to their account, and a link to
	// another account on a site they have one on drops it, whoever typed it.
	const refurrerPersonId = $derived(
		refurrerPerson && !pulled && stillThatPerson(refurrerPerson, { name, twitter, bluesky, furaffinity })
			? refurrerPerson.id
			: null
	);
	let searchTimer: ReturnType<typeof setTimeout> | undefined;
	// Combobox UI state: whether the dropdown is showing, the keyboard-active
	// option index (-1 = none), and whether a search has completed for the current
	// query (drives the "no matches" live announcement without flashing mid-type).
	let resultsOpen = $state(false);
	let activeIndex = $state(-1);
	let hasSearched = $state(false);
	// The registry fetch failed (offline / non-OK). Distinct from "no such
	// handle": we must NOT block create on an outage — manual entry still works.
	let searchError = $state(false);
	// Monotonic request id: a captured seq stale by the time a response lands is
	// discarded, so a slow name-search can't overwrite a newer handle-search
	// (which could otherwise link the WRONG artist).
	let searchSeq = 0;
	// Live-region text set explicitly on pick/unpick (a programmatic name= change
	// skips oninput, so the search announcement can't cover the linked state).
	let pickAnnouncement = $state('');
	// The socials a pick prefilled, plus the values that were in those fields
	// BEFORE the pick, so dropping the link RESTORES what the operator had typed
	// (for fields they haven't edited since) rather than blanking them.
	let prefilled = $state<ReturnType<typeof resultToPrefill> | null>(null);
	let preFill = $state<Record<string, string> | null>(null);
	const listboxId = 'new-artist-registry-listbox';

	// The name field doubles as a social-handle search: a typed @handle or social
	// URL searches the registry by HANDLE rather than by name. A handle/URL that
	// matches nothing must NOT silently become the artist's name — so while the
	// input still looks like a handle and nothing is linked, plain-create is
	// blocked and the field nudges the operator to pick a match or type a name.
	let query = $derived(registrySearch ? classifyQuery(name) : { kind: 'name' as const, handleParam: '', handle: '' });
	let isHandleQuery = $derived(query.kind === 'handle');
	// Don't block when the registry is unreachable — fall back to manual entry.
	let blockHandleCreate = $derived(isHandleQuery && !pulled && !searchError);
	// The term we actually search on: the NORMALIZED handle when a platform was
	// detected (so "twitter.com/" with an empty handle doesn't fire a request), the
	// bare handle/URL otherwise, or the plain name.
	let searchTermValue = $derived(query.kind === 'handle' ? (query.platform ? query.handle : query.handleParam) : name);
	// A handle query whose searchable term is still under the 2-char minimum: show
	// a "type more" hint (not a false "searching…") and keep create blocked.
	let handleTermTooShort = $derived(isHandleQuery && !shouldSearch(searchTermValue));
	// Truncated handle for the hint so a long pasted URL can't blow out the line.
	let handleHintValue = $derived(query.handle.length > 40 ? query.handle.slice(0, 39) + '…' : query.handle);

	// Polite announcement for screen-reader users: the linked confirmation after a
	// pick, else result counts / no-match once a search settles (silent mid-type).
	let resultsAnnouncement = $derived.by(() => {
		if (pickAnnouncement) return pickAnnouncement;
		if (!registrySearch || !shouldSearch(searchTermValue) || registrySearching) return '';
		if (searchError) return m.admin_new_artist_registry_unreachable();
		if (registryResults.length) return m.admin_new_artist_registry_results_count({ count: registryResults.length });
		if (hasSearched) return isHandleQuery ? m.admin_new_artist_registry_handle_no_match() : m.admin_new_artist_registry_no_matches();
		return '';
	});

	// MUST-FIX: keep the keyboard-active option scrolled into the 240px listbox.
	$effect(() => {
		if (activeIndex < 0) return;
		document.getElementById(`new-artist-opt-${activeIndex}`)?.scrollIntoView({ block: 'nearest' });
	});

	// Catalog import plan for the panel footer + "Import all" confirmation: how
	// many artists the registry holds, how many an import would create, and how
	// many it skips (already linked / handle-matched). null = not loaded (footer
	// hidden) — the dialog works fine without it.
	let importPlan = $state<{ total: number; toCreate: number; skipped: number } | null>(null);
	let showImportAll = $state(false);
	// "Keep imported artists updated from the registry" — wired to the site-wide
	// registryOverridesLocal setting (the existing sync-update mechanism).
	// Default checked per the approved design.
	let keepUpdated = $state(true);
	let importingAll = $state(false);
	let importNButton = $state<HTMLButtonElement>();

	// registryEnabled arrives as a prop (resolved in the admin layout load), so the
	// search box's presence is decided before render. When on, fetch the catalog
	// import plan for the footer + "Import all" flow.
	// Cancelling or creating unmounts the dialog; focusTrap then hands focus back
	// to the control that opened it, so it doesn't fall to <body> (2.4.3).
	onDestroy(() => {
		// A lookup seed arms the debounce on mount, so closing the dialog inside
		// those 250 ms would otherwise fire a registry search for a dialog that is
		// gone and land its result in the state of a destroyed component.
		clearTimeout(searchTimer);
	});

	// Escape, from anywhere while the dialog is open: closes Import all's
	// confirmation if it's up, else the dialog.
	function onEscape() {
		if (showImportAll) {
			if (!importingAll) showImportAll = false;
		} else oncancel();
	}

	function onPrivateChange(e: Event & { currentTarget: HTMLInputElement }) {
		ledgerPrivate = e.currentTarget.checked;
		if (registrySearch) onNameInput();
		else {
			resetSearch();
			pickAnnouncement = '';
		}
	}

	onMount(async () => {
		// autofocus does nothing on an input mounted after page load, so focus
		// stayed on the opener, outside the modal, and Escape never reached it.
		nameInput?.focus();
		// A lookup-seeded name has never been through oninput, so nothing has
		// searched the registry for it. Go through onNameInput rather than
		// searchRegistry directly, so the handle-vs-name classification and the
		// debounce apply exactly as they would to a typed name (SONA-156).
		if (guessed) onNameInput();
		if (!registryEnabled) return;
		try {
			const res = await fetch('/api/registry/import');
			const data = res.ok ? await res.json() : null;
			if (data?.enabled) {
				importPlan = { total: data.total, toCreate: data.toCreate, skipped: data.skipped };
			}
		} catch {
			/* footer just stays hidden */
		}
	});

	async function runImportAll() {
		if (importingAll || !importPlan) return;
		importingAll = true;
		let imported = false;
		try {
			const res = await fetch('/api/registry/import', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ keepUpdated })
			});
			// Read the body even on a non-ok response: a 502 carries the registry's own
			// refusal reason ("this site's key was refused"), which is the actionable part
			// — dropping it would leave the operator with a bare "Import failed".
			const data = (await res.json().catch(() => null)) as {
				enabled?: boolean;
				created?: number;
				error?: string;
			} | null;
			if (!res.ok || !data?.enabled) {
				// Registry text is untrusted input — same 300-char cap the server applies.
				toast.error(
					data?.error
						? m.admin_import_refused({ reason: data.error.slice(0, 300) })
						: m.admin_import_failed()
				);
				return;
			}
			toast.success(m.admin_registry_imported_toast({ count: data.created ?? 0 }));
			imported = true;
			showImportAll = false;
			// Let the confirmation unmount first, so its trap hands focus back to
			// Import all before a caller that closes the dialog moves it on to
			// the dialog's opener.
			await tick();
			// Not awaited into the catch below, for the same reason oncreated is not:
			// the import already succeeded, and a throw out of the caller's refresh
			// is not a network failure to report as one. Resolved and logged instead,
			// so an async handler's rejection cannot escape as an unhandled one.
			void Promise.resolve(onimportedall?.()).catch(() => {
				console.error(IMPORTED_ALL_HANDLER_THREW);
			});
		} catch {
			toast.error(m.admin_new_artist_network_error());
		} finally {
			importingAll = false;
			if (!imported) {
				// Every control in the confirmation was disabled while importing, so
				// focus fell out of it; put it back on Import N for a retry.
				await tick();
				importNButton?.focus();
			}
		}
	}

	/** Reset the transient search state and invalidate any in-flight request. Also
	 *  stops the spinner: resetSearch bumps searchSeq, so the in-flight request's
	 *  seq-gated finally won't fire — without this the spinner would spin forever
	 *  when the field is emptied mid-flight. */
	function resetSearch() {
		clearTimeout(searchTimer);
		searchSeq++;
		registrySearching = false;
		registryResults = [];
		resultsOpen = false;
		activeIndex = -1;
		hasSearched = false;
		searchError = false;
	}
	/** Drop the registry link: for each social the pick prefilled and the operator
	 *  hasn't edited since, RESTORE the value that was there before the pick (rather
	 *  than blanking it), so a dropped match doesn't silently rewrite the field. */
	function restoreUneditedPrefill() {
		const p = prefilled;
		const before = preFill;
		if (p && before) {
			if (twitter === p.twitter) twitter = before.twitter;
			if (bluesky === p.bluesky) bluesky = before.bluesky;
			if (telegram === p.telegram) telegram = before.telegram;
			if (furaffinity === p.furaffinity) furaffinity = before.furaffinity;
			if (deviantart === p.deviantart) deviantart = before.deviantart;
			if (patreon === p.patreon) patreon = before.patreon;
			if (instagram === p.instagram) instagram = before.instagram;
		}
		prefilled = null;
		preFill = null;
	}

	// Typing in the name field (registry on) re-searches. Editing after a pick
	// unlinks — the identity no longer matches what's typed, so we drop back to
	// plain-create (dropping the unedited pulled socials) until they pick again.
	function onNameInput() {
		if (!registrySearch) return;
		if (pulled) {
			pulled = null;
			restoreUneditedPrefill();
		}
		pickAnnouncement = '';
		resetSearch();
		// Gate on the term we'll actually search (normalized handle for a handle).
		const c = classifyQuery(name);
		const term = c.kind === 'handle' ? (c.platform ? c.handle : c.handleParam) : name;
		if (!shouldSearch(term)) return;
		searchTimer = setTimeout(searchRegistry, 250);
	}
	async function searchRegistry() {
		// A typed @handle / social URL searches by handle; plain text by name.
		const c = classifyQuery(name);
		const term = c.kind === 'handle' ? (c.platform ? c.handle : c.handleParam) : name;
		if (!shouldSearch(term)) return;
		const qs = c.kind === 'handle' ? 'handle=' + encodeURIComponent(c.handleParam) : 'q=' + encodeURIComponent(name.trim());
		const seq = searchSeq;
		registrySearching = true;
		try {
			const res = await fetch('/api/registry/search?' + qs);
			if (seq !== searchSeq) return; // a newer query superseded this one
			if (res.ok) {
				const data = await res.json();
				if (seq !== searchSeq) return; // re-check: a keystroke may have landed during the body read
				registryResults = data.artists ?? [];
				resultsOpen = registryResults.length > 0;
			} else {
				searchError = true;
			}
		} catch {
			if (seq !== searchSeq) return;
			searchError = true; // offline — manual entry still works, don't block
		} finally {
			if (seq === searchSeq) {
				registrySearching = false;
				hasSearched = true;
			}
		}
	}
	function applyResult(r: RegResult) {
		const p = resultToPrefill(r);
		// Snapshot the socials as they were before the pick, so unlink can restore
		// anything the pull overwrote that the operator then leaves untouched.
		preFill = { twitter, bluesky, telegram, furaffinity, deviantart, patreon, instagram };
		name = p.name;
		twitter = p.twitter;
		bluesky = p.bluesky;
		telegram = p.telegram;
		furaffinity = p.furaffinity;
		deviantart = p.deviantart;
		patreon = p.patreon;
		instagram = p.instagram;
		pulled = p.pulled;
		prefilled = p;
		resetSearch();
		pickAnnouncement = m.admin_new_artist_registry_linked_announce({ name: p.name });
	}
	/** Drop the registry link and return to plain-create, keeping the typed name. */
	function unpick() {
		pulled = null;
		restoreUneditedPrefill();
		resetSearch();
		pickAnnouncement = '';
	}
	// Full keyboard support for the combobox; falls through to create() on Enter
	// when there's nothing to pick (and behaves as a plain field when registry off).
	function onNameKeydown(e: KeyboardEvent) {
		if (!registrySearch) {
			if (e.key === 'Enter') create();
			return;
		}
		if (e.key === 'ArrowDown') {
			if (!registryResults.length) return;
			e.preventDefault();
			resultsOpen = true;
			activeIndex = activeIndex < 0 ? 0 : Math.min(activeIndex + 1, registryResults.length - 1);
		} else if (e.key === 'ArrowUp') {
			if (!resultsOpen) return;
			e.preventDefault();
			activeIndex = Math.max(activeIndex - 1, 0);
		} else if (e.key === 'Enter') {
			if (resultsOpen && activeIndex >= 0) {
				e.preventDefault();
				applyResult(registryResults[activeIndex]);
			} else {
				create();
			}
		} else if (e.key === 'Escape') {
			// Close the dropdown first; only let a second Escape reach the modal.
			if (resultsOpen) {
				e.stopPropagation();
				resultsOpen = false;
				activeIndex = -1;
			}
		}
	}

	async function create() {
		// Guard: a bare handle/URL that matched nothing must not become the name.
		if (!name.trim() || saving || blockHandleCreate) return;
		saving = true;
		errorMsg = '';
		const personId = refurrerPersonId;
		try {
			const res = await fetch('/api/artists', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					name,
					twitter,
					bluesky,
					telegram,
					furaffinity,
					deviantart,
					patreon,
					instagram,
					globalId: pulled?.globalId,
					registryVersion: pulled?.version,
					avatarUrl: pulled?.avatarUrl,
					refurrerPersonId: personId ?? undefined,
					// A registry pick is already shared, so the flag doesn't apply to it.
					ledgerPrivate: allowLedgerPrivate && !pulled && ledgerPrivate
				})
			});
			if (!res.ok) {
				errorMsg = (await res.text()) || m.admin_new_artist_create_failed();
				toast.error(errorMsg);
				return;
			}
			const result = (await res.json()) as { id: number; name: string; status?: string; hasTelegram?: boolean };
			if (result.status === 'linked')
				toast.success(m.admin_new_artist_linked({ name: result.name }));
			else if (result.status === 'reused')
				toast.success(m.admin_new_artist_reused({ name: result.name }));
			// Not awaited into the catch below: the artist exists by now, and a
			// throw out of the caller's own handling is not a network failure to
			// report as one. Resolved and logged instead, so an async handler's
			// rejection cannot escape as an unhandled one.
			void Promise.resolve(oncreated({ ...result, refurrerPersonId: personId })).catch(() => {
				console.error(CREATED_HANDLER_THREW);
			});
		} catch {
			errorMsg = m.admin_new_artist_network_error();
			toast.error(errorMsg);
		} finally {
			saving = false;
		}
	}
</script>

<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -- backdrop click-to-dismiss duplicates the Escape/Cancel paths -->
<div class="modal-backdrop" onclick={oncancel}>
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<!-- The guess lines describe the whole dialog, so they are read on entry:
	     the name field autofocuses already full, and nothing else says where
	     that value came from. -->
	<div
		class="modal"
		role="dialog"
		aria-modal="true"
		tabindex="-1"
		use:focusTrap={onEscape}
		aria-label={title}
		aria-describedby={guessed ? 'lookup-guess-lines' : undefined}
		onclick={(e) => e.stopPropagation()}
	>
		<div class="modal-header">
			<h2>{title}</h2>
			<button class="icon-btn" onclick={oncancel} aria-label={m.admin_close()}><X size={18} /></button>
		</div>

		{#if guessed}
			<!-- These values came from a reverse image search or a pasted link, not
			     from the artist. Say so before the operator publishes them under
			     their own name. -->
			<div class="guess-lines" id="lookup-guess-lines">
				<p class="guess-line">
					{#if refurrerPerson}
						{refurrerGuessLine({ name: true, ...refurrerPerson.prefill })}
					{:else if prefillSource === 'link'}
						{m.admin_lookup_guess_line_link_site({ site: prefillSite })}
					{:else}
						{prefillSite ? m.admin_lookup_guess_line_site({ site: prefillSite }) : m.admin_lookup_guess_line_name()}
					{/if}
				</p>
				{#if registrySearch}
					<p class="guess-line">{m.admin_lookup_guess_line_registry()}</p>
				{/if}
			</div>
		{/if}

		{#if errorMsg}<div class="err">{errorMsg}</div>{/if}

		<div class="modal-form">
			<div class="name-block">
				<label class="field-label" for="new-artist-name">{m.admin_field_artist_name()}</label>
				<div class="name-field">
					<!-- svelte-ignore a11y_autofocus -->
					<input
						id="new-artist-name"
						type="text"
						class="input"
						bind:value={name}
						bind:this={nameInput}
						required
						autofocus
						placeholder={m.admin_upload_artist_name_placeholder()}
						oninput={onNameInput}
						onkeydown={onNameKeydown}
						onblur={() => { if (registrySearch) { resultsOpen = false; activeIndex = -1; } }}
						role={registrySearch ? 'combobox' : undefined}
						aria-autocomplete={registrySearch ? 'list' : undefined}
						aria-expanded={registrySearch ? resultsOpen : undefined}
						aria-controls={registrySearch ? listboxId : undefined}
						aria-describedby={registrySearch ? 'new-artist-name-hint' : undefined}
						aria-activedescendant={registrySearch && resultsOpen && activeIndex >= 0 ? `new-artist-opt-${activeIndex}` : undefined}
					/>
					{#if registrySearching}<span class="name-spin"><Loader2 size={14} class="spin" /></span>{/if}
					{#if registrySearch && resultsOpen && registryResults.length}
						<!-- preventDefault keeps input focus when the user grabs the scrollbar (or the
							     gaps between rows) — else the blur would close the dropdown mid-drag. -->
							<!-- svelte-ignore a11y_no_static_element_interactions -->
							<ul class="reg-results" role="listbox" id={listboxId} aria-label={m.admin_new_artist_registry_results_label()} onmousedown={(e) => e.preventDefault()}>
							{#each registryResults as r, i}
								{@const handle = resultHandle(r)}
								<!-- Selection is keyboard-driven from the combobox input (Down/Up/Enter),
								     so options carry no key handlers of their own. onmousedown +
								     preventDefault picks (left button only) without stealing focus
								     from the input; hover just moves the active option. -->
								<!-- svelte-ignore a11y_click_events_have_key_events -->
								<li
									role="option"
									id={`new-artist-opt-${i}`}
									class:active={i === activeIndex}
									aria-selected={i === activeIndex}
									onmouseenter={() => (activeIndex = i)}
									onmousedown={(e) => { if (e.button !== 0) return; e.preventDefault(); applyResult(r); }}
								>
									<ArtistAvatar name={r.name} avatarUrl={r.avatarUrl} size={22} />
									<span class="reg-id">
										<span class="reg-name">{r.name}</span>
										{#if handle}<span class="reg-handle">{handle}</span>{/if}
									</span>
									<span class="reg-import-pill">{m.admin_registry_import_pill()}</span>
								</li>
							{/each}
						</ul>
					{/if}
				</div>
				{#if registrySearch}
					{#if searchError}
						<p class="reg-hint reg-hint-warn" id="new-artist-name-hint">{m.admin_new_artist_registry_unreachable()}</p>
					{:else if blockHandleCreate && handleTermTooShort}
						<p class="reg-hint" id="new-artist-name-hint">{m.admin_new_artist_registry_handle_too_short()}</p>
					{:else if blockHandleCreate && hasSearched && registryResults.length === 0}
						<p class="reg-hint reg-hint-warn" id="new-artist-name-hint">{m.admin_new_artist_registry_handle_no_match()}</p>
					{:else if blockHandleCreate}
						<p class="reg-hint" id="new-artist-name-hint">{m.admin_new_artist_registry_handle_hint({ handle: handleHintValue })}</p>
					{:else if !pulled}
						<!-- A name Sona filled was searched for as the dialog opened, so the
						     hint says how that went rather than how to start. -->
						<p class="reg-hint" id="new-artist-name-hint">
							{refurrerPerson && hasSearched && registryResults.length === 0
								? m.admin_new_artist_registry_no_matches()
								: m.admin_new_artist_registry_search_hint()}
						</p>
					{/if}
				{/if}
				{#if pulled}
					<div class="linked-row">
						<!-- Carries the input's aria-describedby target while linked (the
						     "Start typing…" hint is suppressed). -->
						<small class="linked" id="new-artist-name-hint">✓ {m.admin_new_artist_registry_linked()}</small>
						<button type="button" class="unlink" onclick={unpick}>{m.admin_new_artist_unlink()}</button>
					</div>
				{/if}
				{#if registryEnabled && importPlan}
					<div class="reg-footer">
						<span>{m.admin_registry_footer_count({ count: importPlan.total })}</span>
						<span aria-hidden="true">·</span>
						<button type="button" class="reg-import-all" onclick={() => (showImportAll = true)}>{m.admin_registry_import_all()}</button>
					</div>
				{/if}
				<div class="sr-only" aria-live="polite">{resultsAnnouncement}</div>
			</div>

			<div class="social-section">
				<h3>{m.admin_artists_col_social()}</h3>
				{#if guessed && prefillSite}
					<p class="prefill-mark" id="lookup-prefill-mark">
						<span class="lookup-tag">{refurrerPerson
								? m.admin_new_artist_refurrer_tag()
								: prefillSource === 'link'
									? m.admin_lookup_from_link()
									: m.admin_lookup_from_lookup()}</span>
						{prefillSite}
					</p>
				{/if}
				{#if refurrerPerson}
					<p class="prefill-mark">
						<a class="person-link" href={refurrerPerson.url} target="_blank" rel="noopener noreferrer"
							>{m.admin_lookup_identity_view_person({ name: refurrerPerson.name })}<ExternalLink
								size={12}
								aria-hidden="true"
							/><span class="sr-only">{' '}{m.link_opens_new_tab()}</span></a
						>
					</p>
				{/if}
				<div class="social-grid" class:has-prefill={guessed && prefillSite}>
					<label class="social-field" class:span-full={wide('twitter')}><TwitterIcon size={14} /><span class="sr-only">Twitter</span><input type="text" class="input" bind:value={twitter} placeholder="@handle" aria-describedby={markFor('twitter')} /></label>
					<label class="social-field" class:span-full={wide('bluesky')}><BlueskyIcon size={14} /><span class="sr-only">Bluesky</span><input type="text" class="input" bind:value={bluesky} placeholder="lunarpaws.bsky.social" aria-describedby={markFor('bluesky')} /></label>
					<label class="social-field" class:span-full={wide('telegram')}><TelegramIcon size={14} /><span class="sr-only">Telegram</span><input type="text" class="input" bind:value={telegram} placeholder="t.me/lunarpaws" aria-describedby={markFor('telegram')} /></label>
					<label class="social-field" class:span-full={wide('furaffinity')}><FurAffinityIcon size={14} /><span class="sr-only">FurAffinity</span><input type="text" class="input" bind:value={furaffinity} placeholder="furaffinity.net/user/lunarpaws" aria-describedby={markFor('furaffinity')} /></label>
					<label class="social-field" class:span-full={wide('deviantart')}><DeviantArtIcon size={14} /><span class="sr-only">DeviantArt</span><input type="text" class="input" bind:value={deviantart} placeholder="deviantart.com/..." aria-describedby={markFor('deviantart')} /></label>
					<label class="social-field" class:span-full={wide('patreon')}><PatreonIcon size={14} /><span class="sr-only">Patreon</span><input type="text" class="input" bind:value={patreon} placeholder="patreon.com/lunarpaws" aria-describedby={markFor('patreon')} /></label>
					<label class="social-field" class:span-full={wide('instagram')}><InstagramIcon size={14} /><span class="sr-only">Instagram</span><input type="text" class="input" bind:value={instagram} placeholder="instagram.com/..." aria-describedby={markFor('instagram')} /></label>
				</div>
			</div>

			{#if allowLedgerPrivate && !pulled}
				<div class="private-field">
					<label class="private-check">
						<input type="checkbox" checked={ledgerPrivate} onchange={onPrivateChange} aria-describedby="new-artist-private-hint" />
						<span>{m.admin_artists_ledger_private()}</span>
					</label>
					<p class="private-hint" id="new-artist-private-hint">{m.admin_artists_ledger_private_hint()}</p>
				</div>
			{/if}

			<div class="modal-actions">
				<button type="button" class="btn btn-secondary" onclick={oncancel}>{m.admin_cancel()}</button>
				<button type="button" class="btn btn-primary" onclick={create} disabled={!name.trim() || saving || blockHandleCreate} aria-describedby={registrySearch ? 'new-artist-name-hint' : undefined}>
					{#if saving}
						<Loader2 size={16} class="spin" /> {pulled ? m.admin_registry_importing() : m.admin_new_artist_creating()}
					{:else}
						{pulled ? m.admin_registry_import_artist() : m.admin_new_artist_create()}
					{/if}
				</button>
			</div>
		</div>
	</div>
</div>

{#if showImportAll && importPlan}
	<!-- This layer renders outside the dialog's panel, so it takes focus and
	     traps Tab with its own focusTrap, and hands focus back to Import all
	     when it closes. Escape is left to the dialog's trap, whose onEscape
	     closes this layer first: both traps listen on window, so closing here
	     too would let the dialog's trap see the layer already gone and close
	     the whole dialog on the same keypress. -->
	<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -- backdrop click-to-dismiss duplicates the Escape/Cancel paths -->
	<div class="modal-backdrop confirm-layer" onclick={() => { if (!importingAll) showImportAll = false; }}>
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="modal confirm-modal"
			role="dialog"
			aria-modal="true"
			tabindex="-1"
			use:focusTrap={() => {}}
			aria-label={m.admin_registry_import_all_title()}
			onclick={(e) => e.stopPropagation()}
		>
			<div class="modal-header">
				<h2>{m.admin_registry_import_all_title()}</h2>
				<button class="icon-btn" onclick={() => (showImportAll = false)} disabled={importingAll} aria-label={m.admin_close()}><X size={18} /></button>
			</div>
			<div class="confirm-body">
				<p>{m.admin_registry_import_all_message({ count: importPlan.toCreate, skipped: importPlan.skipped })}</p>
				<label class="keep-updated">
					<input type="checkbox" bind:checked={keepUpdated} disabled={importingAll} />
					<span>{m.admin_registry_keep_updated()}</span>
				</label>
				<p class="reassure">{m.admin_registry_editable_note()}</p>
			</div>
			<div class="modal-actions">
				<button type="button" class="btn btn-secondary" onclick={() => (showImportAll = false)} disabled={importingAll}>{m.admin_cancel()}</button>
				<button type="button" class="btn btn-primary" bind:this={importNButton} onclick={runImportAll} disabled={importingAll || importPlan.toCreate === 0}>
					{#if importingAll}
						<Loader2 size={16} class="spin" /> {m.admin_registry_importing()}
					{:else}
						{m.admin_registry_import_n({ count: importPlan.toCreate })}
					{/if}
				</button>
			</div>
		</div>
	</div>
{/if}

<style>
	.modal-backdrop {
		position: fixed; inset: 0; background: rgba(0,0,0,0.6); z-index: 100;
		display: flex; align-items: center; justify-content: center; padding: 24px;
	}
	.modal {
		width: 100%; max-width: 520px; background: var(--card); border: 1px solid var(--border);
		border-radius: var(--radius-m); padding: 22px; max-height: 90vh; overflow-y: auto;
	}
	.modal-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px; }
	.modal-header h2 { font-size: 18px; margin: 0; font-family: var(--font-primary); }
	.icon-btn { background: none; border: none; color: var(--muted-foreground); cursor: pointer; display: inline-flex; }
	.err { background: rgba(248,113,113,0.12); color: #f87171; padding: 8px 12px; border-radius: var(--radius-s); font-size: 13px; margin-bottom: 14px; }
	.modal-form { display: flex; flex-direction: column; gap: 16px; }
	label { display: flex; flex-direction: column; gap: 6px; }
	label > span { font-size: 12px; color: var(--muted-foreground); }
	.social-section h3 { font-size: 13px; font-weight: 600; margin: 0 0 10px; color: var(--muted-foreground); }
	.social-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
	.social-field { flex-direction: row; align-items: center; gap: 8px; color: var(--muted-foreground); }
	.social-field .input { flex: 1; }
	/* A lookup-filled profile URL is long — it gets the whole row rather than
	   half of one (SONA-156). */
	/* Full width, and last: taken in place it pushes its neighbour onto a row of
	   its own and leaves an empty cell beside it. */
	.social-grid.has-prefill .social-field.span-full { grid-column: 1 / -1; order: 1; }
	.guess-lines { display: flex; flex-direction: column; gap: 4px; margin-bottom: 4px; }
	.guess-line { font-size: 13px; color: var(--muted-foreground); line-height: 1.5; margin: 0; overflow-wrap: anywhere; }
	.prefill-mark { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted-foreground); margin: 0 0 6px; }
	.lookup-tag { font-family: var(--font-primary); font-size: 11px; border: 1px solid var(--border); border-radius: var(--radius-pill); padding: 1px 8px; white-space: nowrap; }
	.person-link { font-size: 13px; color: var(--link); overflow-wrap: anywhere; }
	.person-link :global(svg) { display: inline; margin-left: 4px; vertical-align: -1px; }
	.modal-actions { display: flex; justify-content: flex-end; gap: 10px; }
	.name-block { display: flex; flex-direction: column; gap: 6px; }
	.field-label { font-size: 12px; color: var(--muted-foreground); }
	.name-field { position: relative; display: flex; align-items: center; }
	.name-field .input { flex: 1; }
	.name-spin { position: absolute; right: 10px; color: var(--muted-foreground); pointer-events: none; }
	.reg-hint { margin: 0; font-size: 11px; color: var(--muted-foreground); }
	.reg-hint-warn { color: var(--destructive); }
	.reg-results {
		list-style: none; margin: 4px 0 0; padding: 4px; position: absolute; top: 100%; left: 0; right: 0;
		z-index: 10; display: flex; flex-direction: column; gap: 2px; max-height: 240px; overflow-y: auto;
		background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-s); box-shadow: 0 8px 24px rgba(0,0,0,0.28);
	}
	.reg-results li { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; border: 1px solid transparent; border-radius: var(--radius-xs); padding: 6px 10px; cursor: pointer; color: var(--foreground); font-size: 14px; }
	/* Hover and keyboard both drive activeIndex, so only .active is styled. The
	   border was raw --primary, only ~2.5:1 on a light card, and light mode
	   carried a second --ring outline to reach the 3:1 of 1.4.11. --primary-text
	   clears 3:1 in every theme and mode, so the doubled outline is gone
	   (SONA-126). */
	.reg-results li.active { border-color: var(--primary-text); background: var(--secondary); }
	.linked-row { display: flex; align-items: center; gap: 8px; }
	.linked { color: var(--primary-text); font-size: 12px; }
	.unlink { background: none; border: none; padding: 0; cursor: pointer; color: var(--muted-foreground); font-size: 12px; font-family: inherit; text-decoration: underline; }
	.unlink:hover { color: var(--foreground); }
	.reg-id { display: flex; flex-direction: column; min-width: 0; }
	.reg-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.reg-handle { font-size: 11px; color: var(--muted-foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.reg-import-pill {
		margin-left: auto; flex-shrink: 0; padding: 1px 8px; font-size: 11px;
		color: var(--primary-text); border: 1px solid var(--primary-text); border-radius: var(--radius-pill);
	}
	.reg-footer { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted-foreground); }
	.reg-import-all {
		background: none; border: none; padding: 0; cursor: pointer;
		color: var(--primary-text); font-size: 12px; font-family: inherit;
	}
	.reg-import-all:hover { text-decoration: underline; }
	.confirm-layer { z-index: 110; }
	.confirm-modal { max-width: 440px; }
	.confirm-body { display: flex; flex-direction: column; gap: 12px; font-size: 13px; margin-bottom: 16px; }
	.confirm-body p { margin: 0; line-height: 1.5; }
	.keep-updated { flex-direction: row; align-items: center; gap: 8px; cursor: pointer; }
	.keep-updated span { font-size: 13px; color: var(--foreground); }
	.keep-updated input { margin: 0; flex-shrink: 0; }
	.reassure { color: var(--muted-foreground); font-size: 12px; }
	.private-field { display: flex; flex-direction: column; gap: 4px; }
	.private-check { flex-direction: row; align-items: center; gap: 8px; cursor: pointer; }
	.private-check span { font-size: 13px; color: var(--foreground); }
	.private-check input { margin: 0; flex-shrink: 0; }
	.private-hint { margin: 0; color: var(--muted-foreground); font-size: 12px; }
	:global(.spin) { animation: spin 1s linear infinite; }
	@keyframes spin { to { transform: rotate(360deg); } }
</style>
