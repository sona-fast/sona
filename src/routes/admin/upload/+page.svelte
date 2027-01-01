<script lang="ts">
	import { enhance } from '$app/forms';
	import UnhideArtistDialog from '$lib/components/UnhideArtistDialog.svelte';
	import SourceClashDialog from '$lib/components/SourceClashDialog.svelte';
	import { createSaveConfirm } from '$lib/unhide-confirm.svelte';
	import type { SourceClashRefusal } from '$lib/source-clash';
	import { tick } from 'svelte';
	import { CircleAlert, ClipboardList, CloudUpload, Check, FileBox, Loader2, Plus, Search, X } from 'lucide-svelte';
	import NewArtistDialog from '$lib/components/NewArtistDialog.svelte';
	import TagSuggestions from '$lib/components/TagSuggestions.svelte';
	import TagRatingNote from '$lib/components/TagRatingNote.svelte';
	import ArtistLookupPanel from '$lib/components/ArtistLookupPanel.svelte';
	import LiveAnnouncer from '$lib/components/LiveAnnouncer.svelte';
	import { Announcer } from '$lib/live-announcer.svelte';
	import {
		LOOKUP_RESULT_THREW,
		clearedLine,
		joinLines,
		creditsSeveral,
		matchHandle,
		matchHandles,
		pickPrefillMatch,
		prefillForResult,
		autoSelectArtist,
		withConfirmedPossible,
		resultKeepsLastPrefill,
		profileUrlFor,
		seedColumn,
		ratingTag,
		runLookup,
		siteLabel,
		statusLineKind,
		statusSentence,
		strictestRating,
		tileResultText,
		differentArtistMatch,
		lookupSentFile,
		unansweredNotice,
		sentAfterApplyThrew,
		withCreatedArtist,
		answeredByAccount,
		differentArtistLine,
		type LookupCleared,
		type LookupFailReason,
		type LookupFields,
		type LookupMatch,
		type LookupSite,
		type LookupState,
		type SourceClash,
		type LookupResponse,
		askIdentity,
		identityRequest
	} from '$lib/artist-lookup';
	import { importRegistryArtist, shareArtist } from '$lib/artist-identity-actions';
	import { filledSites, savedOverLine, type ShareStep } from '$lib/artist-identity-view';
	import type { RefurrerPerson, RegistryCandidate } from '$lib/artist-identity';
	import { extractImageFiles, isTextEditable, shouldHandleImagePaste } from '$lib/clipboard';
	import { dropFiles, partitionByAccept, swallowStrayFileDrop } from '$lib/drop-files';
	import { GALLERY_ACCEPT, MAX_BUFFER_BYTES } from '$lib/config';
	import { toast } from '$lib/toast.svelte';
	import { localToday, STATUS_LABELS } from '$lib/commissions';
	import CommissionIntro from '$lib/components/CommissionIntro.svelte';
	import type { CommissionRefusal } from '$lib/server/commission-gallery';
	import type { EntailRating } from '$lib/tag-suggestions';
	import * as m from '$lib/paraglide/messages';

	let { data, form } = $props();

	// Add to gallery from a commission entry (SONA-236). The prefill seeds the
	// artist, characters, Private, the group target, and the date, once; the
	// owner can change any of them before saving. Its title only names the
	// entry in the note above the form.
	// svelte-ignore state_referenced_locally
	const prefill = data.prefill;
	const prefillCharacters = new Set(prefill?.characterIds ?? []);
	const linkedPiece = $derived(
		prefill?.existingParentId != null
			? (data.parentCandidates.find((c) => c.id === prefill.existingParentId) ?? null)
			: null
	);
	const cancelHref = prefill ? `/admin/commissions/${prefill.id}/edit` : '/admin/images';

	// Why a save from an entry was refused, narrowed once from the action data.
	const refusal = $derived(form && 'commission' in form ? (form as CommissionRefusal) : null);
	// From an entry while adding to the ledger waits for the GA date.
	const uploadClosed = $derived(!!data.commissionGate && !data.commissionGate.open);
	let refusalBox = $state<HTMLElement>();
	$effect(() => {
		if (refusal && refusalBox) refusalBox.focus();
	});

	// A newly created artist (via the New Artist dialog) is appended here so it
	// appears in the select without a reload. `data.artists` is left untouched.
	let artistList = $state<{ id: number; name: string }[]>(
		data.artists.map((a) => ({ id: a.id, name: a.name }))
	);
	let selectedArtistId = $state<string | number>(prefill?.artistId ?? '');
	// Each change to the artist, so an import that saved meanwhile can tell the page
	// moved on, even when it came back to the same one.
	let artistChanges = 0;
	$effect.pre(() => {
		void selectedArtistId;
		artistChanges++;
	});
	let showNewArtist = $state(false);
	let saving = $state(false);
	// A save asks first when another piece already uses its source link
	// (SONA-245), and when it would publish a Keep private artist (SONA-236).
	// One record for both, so answering the second keeps the first answer.
	const asks = createSaveConfirm(
		{ sourceClash: 'confirmSourceClash', confirmUnhide: 'confirmUnhide' },
		// Each answer is about these fields as sent; one edited since is asked
		// again. Which pieces are duplicates depends on the piece the tiles join:
		// existingParentId is sent only in that mode, so a switch between modes
		// changes it too. From an entry the artist is the same select.
		{ bindTo: { sourceClash: ['sourcePostUrl', 'existingParentId'], confirmUnhide: ['artistId'] } }
	);
	const unhideNames = $derived.by(() => {
		const names = asks.data('confirmUnhide');
		return Array.isArray(names) ? names.map(String) : null;
	});
	const sourceClash = $derived(asks.data('sourceClash') as SourceClashRefusal | null);
	// Two identical batches say the same thing, so the region is keyed on a
	// counter rather than on the text — see `$lib/live-announcer.svelte`.
	const announcer = new Announcer();
	let fileInput = $state<HTMLInputElement>();

	// The Tags field is bound so the suggestion control can write accepted tags
	// back into it; it still submits through its own name attribute, unchanged.
	// The Source Post URL the control reads is the lookup's own binding, declared
	// with the rest of the shared fields below.
	let tagsValue = $state('');
	// Set by the suggestion control while its hint is refusing this URL, so a
	// screen reader user who tabs to the field finds the refusal on it.
	let sourceDescribedBy = $state<string | undefined>(undefined);
	// entail.dev's rating for the last suggestion, shown beside the NSFW box. A
	// suggestion never checks that box; `nsfw` only moves when the operator does.
	let suggestedRating = $state<EntailRating | null>(null);
	let nsfw = $state(false);
	let nsfwInput = $state<HTMLInputElement | null>(null);

	type Tile = {
		key: number;
		fileName: string;
		previewUrl: string;
		url: string;
		width: number;
		height: number;
		fileSize: number;
		status: 'uploading' | 'done' | 'error';
		error: string;
		label: string;
		nsfw: boolean;
		// The bytes, kept for "Look up artist" (SONA-156): the lookup endpoint
		// never accepts a URL from the client, so the file itself is what gets
		// posted. Held for the tile's whole life and released with it: a lookup
		// can be asked for at any point before the form is saved, and repeated.
		// A dropped or picked file is a handle to something on disk, but a PASTED
		// one is a blob the page is holding in memory — so the cost of keeping it
		// is real, and dropping it early would cost the operator a lookup they
		// can still ask for. Release it only where the code can tell no further
		// lookup is possible.
		file: File | null;
		lookup: LookupState;
		// What the Private box read when this tile's request fired. The notice
		// describes a send that already happened, so reading the box live let a
		// tick made afterwards claim a file that went out published, and an untick
		// hide a true notice about a private one.
		sentPrivate: boolean;
		// Sharing the artist created from this lookup with the registry (SONA-244).
		// It goes with the result it belongs to.
		share: ShareStep | null;
		// The matches are in and the request for who drew the post is still out, so
		// the panel holds back its artist part (SONA-244).
		identityWaiting: boolean;
	};
	let tiles = $state<Tile[]>([]);
	let tileKey = 0;
	// Two drops can overlap: a second batch starts while the first is still
	// uploading. Only the last batch in flight writes the terminal announcement,
	// so neither closes the other out, and it carries any error either of them
	// hit. Not $state — nothing renders them.
	let inFlightBatches = 0;
	let batchHadErrors = false;
	let parentIndex = $state(0);
	// 'new' = the set becomes a new piece (one tile is the parent);
	// 'existing' = every file becomes a variant of an already-uploaded piece.
	let groupMode = $state<'new' | 'existing'>(prefill?.existingParentId != null ? 'existing' : 'new');
	let existingParentId = $state(prefill?.existingParentId != null ? String(prefill.existingParentId) : '');
	// Parent options the page did not load with, added by "Add as a variant" for a
	// clash piece that postdates this page. Same shape as data.parentCandidates.
	let extraParents = $state<{ id: number; title: string }[]>([]);
	const parentOptions = $derived([...data.parentCandidates, ...extraParents]);

	const isUploading = $derived(tiles.some((t) => t.status === 'uploading'));
	const allUploaded = $derived(tiles.length > 0 && tiles.every((t) => t.status === 'done'));
	const isGroup = $derived(tiles.length > 1 || groupMode === 'existing');

	function formatSize(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}

	function getImageDimensions(file: File): Promise<{ width: number; height: number }> {
		return new Promise((resolve) => {
			const img = new Image();
			img.onload = () => {
				resolve({ width: img.naturalWidth, height: img.naturalHeight });
				URL.revokeObjectURL(img.src);
			};
			img.onerror = () => {
				resolve({ width: 0, height: 0 });
				URL.revokeObjectURL(img.src);
			};
			img.src = URL.createObjectURL(file);
		});
	}

	async function uploadOne(tile: Tile, file: File) {
		try {
			const checkRes = await fetch('/api/check-duplicate', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ fileName: file.name, fileSize: file.size })
			});
			if (!checkRes.ok) throw new Error(m.admin_upload_failed_status({ status: checkRes.status }));
			// Same guard as the upload parse below: a non-JSON 2xx must not put a
			// parser's message on the tile.
			let exists: unknown;
			try {
				({ exists } = await checkRes.json());
			} catch {
				throw new Error(m.admin_upload_failed());
			}

			if (exists && !confirm(m.admin_upload_duplicate_confirm({ fileName: file.name }))) {
				// Declined: the tile goes the same way the Remove button sends it.
				// Filtering the array by hand skipped the parent bookkeeping —
				// parentIndex kept pointing past the end, the shared panel went quiet,
				// and the save action dereferenced a tile that was no longer there.
				removeTile(tile.key);
				return;
			}

			const fd = new FormData();
			fd.append('file', file);
			const uploadRes = await fetch('/api/upload', { method: 'POST', body: fd });
			// 422 is the one failure the operator can act on: the file's metadata
			// could not be stripped, and a re-export fixes it (SONA-170).
			if (!uploadRes.ok) {
				throw new Error(
					uploadRes.status === 422
						? m.admin_upload_error_unscrubbable()
						: m.admin_upload_failed_status({ status: uploadRes.status })
				);
			}
			// A 2xx the form cannot read a url out of is a failure too (same check
			// as the other two forms), not a tile pointing at nothing. That covers
			// a non-JSON body (a proxy interstitial) as well as a JSON one without
			// a usable url; either way the tile gets the localized message, not a
			// parser's.
			let body: { url?: unknown };
			try {
				body = await uploadRes.json();
			} catch {
				throw new Error(m.admin_upload_failed());
			}
			const { url } = body;
			if (typeof url !== 'string' || !url) throw new Error(m.admin_upload_failed());
			tile.url = url;
			tile.status = 'done';
		} catch (e) {
			tile.error = e instanceof Error ? e.message : m.admin_upload_failed();
			tile.status = 'error';
		}
	}

	// `rejected` holds files the accept string refused — from a drop, which the
	// attribute never constrains, or from a picker the operator switched to "All
	// files". They get a tile like an oversized file does (same slot accounting,
	// same way to dismiss) but never a dimension probe or a POST.
	async function handleFiles(files: FileList | File[], rejected: File[] = []) {
		const incoming = [
			...Array.from(files).map((file) => ({ file, badType: false })),
			...rejected.map((file) => ({ file, badType: true }))
		];
		const room = Math.max(0, data.maxVariantSet - tiles.length);
		const fileArray = incoming.slice(0, room);
		const skipped = incoming.length - fileArray.length;
		if (skipped > 0) {
			toast.info(m.admin_upload_over_limit({ count: skipped, max: data.maxVariantSet }));
		}
		if (fileArray.length === 0) return;

		// Pass 1 (synchronous): create a tile for EVERY file before any await, so
		// tiles.length reflects the whole batch at once — `room` above can't
		// over-admit a second drop that lands while this batch is still
		// uploading, and the announcement below counts tiles that really exist.
		const batch: { key: number; file: File }[] = [];
		// Every tile this call creates, in the batch or not: the terminal
		// announcement reports on all of them, so a file refused before the batch
		// opened can't be closed out as a clean finish.
		const created: number[] = [];
		for (const { file, badType } of fileArray) {
			// The two ways a file fails before it is ever sent: a type the server
			// refuses, and a size over the server's cap (which could only come back
			// as a 413, so fail it here instead of firing a doomed POST). One
			// expression drives the status, the message, and the batch below.
			const error = badType
				? m.admin_upload_error_bad_type()
				: file.size > MAX_BUFFER_BYTES
					? m.admin_upload_error_too_large({ max: formatSize(MAX_BUFFER_BYTES) })
					: '';
			const tile: Tile = {
				key: tileKey++,
				fileName: file.name,
				// A refused file gets no object URL. A wrong-type one handed to <img>
				// can only paint the broken-image glyph, and an oversized one would
				// make the browser decode a huge image for a tile that already
				// failed. Both show the resting surface and a file icon instead.
				previewUrl: error ? '' : URL.createObjectURL(file),
				url: '',
				width: 0,
				height: 0,
				fileSize: file.size,
				status: error ? 'error' : 'uploading',
				error,
				label: '',
				nsfw: false,
				// A refused file is never looked up either, so it holds no bytes.
				file: error ? null : file,
				lookup: { kind: 'idle' },
				share: null,
				identityWaiting: false,
				sentPrivate: false
			};
			tiles = [...tiles, tile];
			created.push(tile.key);
			// A failed tile never enters the batch: no dimension probe (pass 2 would
			// decode a >64 MB image for a tile that already failed) and no doomed
			// POST. Its tile keeps 0×0 dims — it can't be saved anyway.
			if (!error) batch.push({ key: tile.key, file });
		}

		// Every file that did not enter the batch is counted, wrong-type or
		// oversized alike, so the opening announcement covers every tile this call
		// created; the mixed case is its own message so each locale can punctuate
		// the two sentences its own way.
		const notUploaded = fileArray.length - batch.length;
		announcer.say(
			batch.length > 0 && notUploaded > 0
				? m.admin_upload_images_added_and_rejected({ added: batch.length, rejected: notUploaded })
				: batch.length > 0
					? m.admin_upload_images_added({ count: batch.length })
					: m.admin_upload_images_rejected({ count: notUploaded })
		);

		// Tiles the batch dropped — a declined duplicate, a removal mid-upload —
		// are simply gone, so only survivors can report an error.
		const createdAnError = () =>
			created.some((key) => tiles.find((t) => t.key === key)?.status === 'error');

		if (batch.length === 0) {
			// Nothing to upload, so no batch opens and no "finished" follows the
			// counts above — but a batch already in flight must not close out clean
			// when this call just put an error tile on the screen.
			if (inFlightBatches > 0 && createdAnError()) batchHadErrors = true;
			return;
		}
		// Pass 2: probe dimensions and upload. Uploads run one at a time WITHIN
		// this batch (matching VrAvatarForm's media flow) so a full batch can't
		// fire eight concurrent POSTs; a second drop mid-batch starts its own
		// loop, so the guarantee is per-invocation, not global. Each tile still
		// shows its own status. Mutate the tile via the `tiles` state proxy
		// (not the pass-1 local) so updates stay reactive.
		inFlightBatches++;
		try {
			for (const { key, file } of batch) {
				const dims = await getImageDimensions(file);
				const tile = tiles.find((t) => t.key === key);
				if (!tile) continue; // removed while the batch was still working
				tile.width = dims.width;
				tile.height = dims.height;
				await uploadOne(tile, file);
			}
		} finally {
			// The per-tile outcome is only visible as an icon or a line of text on
			// the tile, so close the batch out in the live region too (mirroring the
			// VR media flow). EVERY tile this call created counts, not just the
			// uploaded ones — a file refused before the batch opened went wrong too,
			// and calling that "finished" would be a lie.
			if (createdAnError()) batchHadErrors = true;
			inFlightBatches--;
			if (inFlightBatches === 0) {
				announcer.say(batchHadErrors ? m.admin_upload_batch_issues() : m.admin_upload_batch_done());
				batchHadErrors = false;
			}
		}
	}

	function removeTile(key: number) {
		const idx = tiles.findIndex((t) => t.key === key);
		if (idx === -1) return;
		// A wrong-type tile never got an object URL to revoke.
		if (tiles[idx].previewUrl) URL.revokeObjectURL(tiles[idx].previewUrl);
		// A lookup still in flight for this tile has nowhere to land, and its
		// result is discarded with the tile.
		lookupAborts.get(key)?.abort();
		lookupAborts.delete(key);
		stopIdentity(key);
		// Both focus-target records are keyed by tile as well, and a key is never
		// reused, so an entry for a removed tile is dead weight nothing can read
		// again. Dropped after the flush that unmounts the tile, not here:
		// Svelte writes null back into a bind:this slot when its element goes, so
		// a delete now is undone a moment later and the record still grows one
		// dead entry per removed tile.
		void tick().then(() => {
			delete tileLookupButtons[key];
			delete tileRemoveButtons[key];
		});
		// The parent is a tile, not a position: removing anything before it shifts
		// every later tile down one, and parentIndex rides along to the server as
		// the hidden field that picks the parent piece. Left stale, the saved
		// parent would be a different file while the shared artist, date, source
		// URL, and tags still describe the old one.
		const parentKey = tiles[parentIndex]?.key ?? null;
		tiles = tiles.filter((t) => t.key !== key);
		const movedTo = parentKey === null ? -1 : tiles.findIndex((t) => t.key === parentKey);
		if (movedTo !== -1) {
			parentIndex = movedTo;
		} else {
			if (parentIndex >= tiles.length) parentIndex = 0;
			// The parent itself is gone: the shared fields described it, so
			// re-derive them from whichever tile the radio landed on. Only in the
			// new-set mode, where a tile really is the parent and the panel under
			// the fields says what the move emptied. In 'existing' no tile is the
			// parent and the panel is not rendered, so the block below takes out
			// what the removed file's lookup left and says so itself.
			if (groupMode !== 'existing') pickParent(parentIndex);
		}
		// What a lookup put on the form describes the file that lookup read: the
		// source post URL and commissioned date it filled, and the artist it
		// selected. The new-set mode takes them out through pickParent above.
		// Outside a new set nothing is re-derived, and the two fields and the
		// select are still on the form and still submitted, so left alone the
		// removed file's post, date and artist save with the files that remain.
		// They go here, at the removal, and not on the way back to a new piece:
		// the operator can save without ever going back. Only what is still
		// tagged goes. A field the operator typed over, or an artist they picked,
		// is theirs and stays.
		if (groupMode === 'existing') {
			const artistWasTagged = artistTagged;
			const ownsPrefill = key === prefillOwnerKey;
			// The reset below lets go of "Using {name}" with the result. An artist
			// the operator picked stays in the select, so the label stays with it,
			// or a new set shows "Use {name}" over a select that already holds them.
			const held = appliedArtist;
			const emptied = ownsPrefill ? resetSharedPrefill() : {};
			if (held && !artistTagged && Number(selectedArtistId) === held.id) appliedArtist = held;
			if (artistTagged && key === artistOwnerKey) dropLookupArtist();
			// Kept for the panel, which draws it beside the artist sentence if the
			// operator goes back to a new piece. resetSharedPrefill has lowered the
			// latches that would drop it. Only when this file's lookup filled the
			// fields: any other removal emptied nothing, and the record of an
			// earlier removal that did is still the panel's to draw.
			if (ownsPrefill) {
				sharedCleared = emptied;
				saidCarriedClear = null;
			}
			// One sentence for the whole removal: the panel is not rendered in this
			// mode, so the live region is the only thing that says why the fields
			// went blank, and a second say() would overwrite the first (4.1.3).
			const said = clearedLine(emptied, {}, { artist: artistWasTagged && !artistTagged }) ?? '';
			if (said) announcer.say(said);
		}
	}

	/** Remove driven from the tile's own button, which the removal destroys.
	 * Focus lands on the Remove button of the tile that slid into its place, else
	 * the one before it, else the dropzone the empty grid leaves behind (2.4.3).
	 * The declined-duplicate path calls removeTile directly: focus is on the file
	 * input or the dropzone there, and neither goes away. */
	async function removeTileFromButton(key: number) {
		const idx = tiles.findIndex((t) => t.key === key);
		if (idx === -1) return;
		removeTile(key);
		await tick();
		const neighbour = tiles[idx] ?? tiles[idx - 1] ?? null;
		(neighbour ? tileRemoveButtons[neighbour.key] : dropzone)?.focus();
	}

	function handleFileSelect(e: Event) {
		const input = e.target as HTMLInputElement;
		if (input.files) {
			// `accept` is a filter the OS dialog can override ("All files"), so a
			// picked SVG can arrive here; partition it the same way a drop is.
			const { accepted, rejected } = partitionByAccept([...input.files], GALLERY_ACCEPT);
			handleFiles(accepted, rejected);
			input.value = '';
		}
	}

	function isEditable(el: EventTarget | null): boolean {
		return el instanceof HTMLElement && isTextEditable(el);
	}

	function handlePaste(e: ClipboardEvent) {
		// The New Artist dialog owns the clipboard while open (its name field
		// autofocuses); don't create tiles behind the modal.
		if (showNewArtist) return;
		// A save in flight is already sending these tiles; the drop zone and the
		// picker are disabled for the same reason, so paste can't be the one way in.
		if (saving) return;
		// From an entry while the gate is closed there's no form to fill, and the
		// save would refuse: a paste must not upload a file nobody can use.
		if (uploadClosed) return;
		const dt = e.clipboardData;
		if (!dt) return;
		const files = extractImageFiles(dt.items);
		if (
			!shouldHandleImagePaste({
				imageCount: files.length,
				focusInEditable: isEditable(e.target)
			})
		)
			return;
		e.preventDefault();
		// Clipboard images skip the accept filter the same way a drop does — a
		// pasted SVG is a file /api/upload refuses — so partition them too.
		const { accepted, rejected } = partitionByAccept(files, GALLERY_ACCEPT);
		handleFiles(accepted, rejected);
	}

	async function onArtistCreated({
		status,
		refurrerPersonId,
		...artist
	}: {
		id: number;
		name: string;
		status?: string;
		refurrerPersonId?: string | null;
	}) {
		// Which button opened the dialog, captured before the seed is cleared
		// below. The panel's "Add {handle} as a new artist" seeds it; the
		// standalone "+ Add New Artist" button above the panel does not, and an
		// artist created from that one has nothing to do with the match on screen
		// — credited to it, the panel would claim the handle "is already in your
		// artist list as <unrelated name>" and drop the real add-new action.
		const fromLookup = artistSeed !== null;
		// The tile the seed came from, also captured before the clear below.
		const seedKey = artistSeed?.tileKey ?? null;
		const seedResult = artistSeed?.result ?? null;
		const seedHandle = artistSeed?.handle ?? '';
		const seedPerson = artistSeed?.person ?? null;
		listArtist(artist);
		selectArtist(artist);
		artistTagged = false;
		artistCleared = false;
		showNewArtist = false;
		artistSeed = null;
		// The result now names a local artist, so the panel stops offering to add
		// one. Left alone it would still read "Add {handle} as a new artist", and a
		// second click would create the same artist again.
		// The seed's own tile, not whichever one is parent now: with no focus trap
		// on the dialog, the Parent radio can be moved while it is open, and
		// folding into the new parent would credit an unrelated result while
		// leaving the seed's tile still offering to add the artist.
		const tile = seedKey === null ? null : (tiles.find((t) => t.key === seedKey) ?? null);
		if (!fromLookup || !tile || tile.lookup.kind !== 'results' || tile.lookup !== seedResult) {
			// That tile can also be removed while the dialog is open, taking the
			// button the dialog would have restored focus to with it (2.4.3). The
			// tile surviving is not enough either: a lookup cancelled back to idle
			// or retried into searching unmounts the same add-new button, so the
			// opener is gone there too and focus falls to <body> with the next Tab
			// restarting at the top of the page. A lookup that restarted and settled
			// again holds a different result, which may name a different poster, so
			// the artist is not folded into it either. There is nothing to fold in
			// any of these cases; land on the tile's own lookup button while it exists, else on
			// the select holding the new artist.
			if (fromLookup) {
				await tick();
				const button = tile ? tileLookupButtons[tile.key] : null;
				(button ?? artistSelect)?.focus();
			}
			return;
		}
		// An artist added from a possible match accepts that match, like "Use
		// {name}" does. The select already holds the new artist as the operator's
		// own pick, which the fill never replaces.
		confirmPossible(tile);
		tile.lookup = { ...tile.lookup, data: withCreatedArtist(tile.lookup.data, artist, seedHandle, !!seedPerson) };
		// Offered for an artist ReFurrer named and this dialog created. One that was
		// already here has its own Share button in Artists.
		if (data.registryEnabled && status === 'created' && refurrerPersonId) {
			tile.share = { artist, status: 'offer', reason: null };
		}
		// That swap destroys the button the dialog captured as its opener, so its
		// onDestroy has nothing connected to restore focus to and the operator
		// lands on <body> with the next Tab restarting at the top of the page
		// (2.4.3). Land on the button that replaced it, or on the select holding
		// the new artist when the result went ambiguous instead.
		await tick();
		// The panel renders the parent tile's lookup, so that button is the seed
		// tile's only while the seed tile is still the parent. Move the Parent
		// radio while the dialog is open and the id belongs to another tile's
		// result, which would send focus to an unrelated part of the page; land on
		// the seed tile's own lookup button there instead.
		if (!isParent(tile.key)) {
			// Focus lands on the seed tile's own lookup button, which is nowhere near
			// the select the artist went into and carries no trace of the creation,
			// so the same sentence "Use X" gives on click has to be spoken here.
			// Moved first: a throw while formatting that sentence would otherwise
			// skip the focus call and leave the operator on <body> (2.4.3), and the
			// live region still mutates on the flush after this.
			(tileLookupButtons[tile.key] ?? artistSelect)?.focus();
			announcer.say(m.admin_lookup_announce_using({ name: artist.name }));
			return;
		}
		(
			document.getElementById('lookup-applied-artist') ??
			document.getElementById('lookup-share-artist') ??
			artistSelect
		)?.focus();
	}

	// ---- Artist lookup (SONA-156) -------------------------------------------
	// One lookup per tile. The parent tile's result drives the shared fields
	// below the grid; a variant's result only rates that variant, because the
	// shared fields describe the piece and a variant is the same piece.

	// The two shared fields a lookup may fill. Controlled (they were plain
	// uncontrolled inputs) so a result can write them and so an edit can drop the
	// "From lookup" tag.
	let sourcePostUrl = $state('');
	// From an entry, a new piece starts with no date and a variant with its
	// piece's own; never a ledger date (the prefill holds none).
	let commissionedAt = $state(prefill?.commissionedOn ?? '');
	let sourceTagged = $state(false);
	// The source field can carry two descriptions at once: the tag-suggestions
	// hint that points at it, and the "From lookup" tag (SONA-220 + SONA-156).
	const sourceFieldDescribedBy = $derived(
		[sourceDescribedBy, sourceTagged ? 'source-lookup-tag' : undefined].filter(Boolean).join(' ') ||
			undefined
	);
	let dateTagged = $state(false);
	// What the last shared prefill actually wrote, for the panel's status line.
	// Never edited afterwards: it is the record of what the lookup did, and a
	// field the operator types over stops being attributable through the flags
	// below instead (SONA-156). The tag is that record — it goes up with the
	// prefill and comes off on the first keystroke.
	let sharedFilled = $state<LookupFields>({});
	// The tile whose lookup last wrote one of the two shared fields. A result
	// that keeps the last prefill may only keep its own tile's: another tile's
	// URL and date describe another file.
	let prefillOwnerKey: number | null = null;
	// The other half of that record: which of the two fields this result EMPTIED,
	// because the last lookup filled it and this one has no post or no date to
	// put back (SONA-220). Without it the status line says a field was left as it
	// was while the operator watched it go blank (4.1.3).
	let sharedCleared = $state<LookupCleared>({});
	// The part of a removal's clear record that a return to a new set has
	// already announced. The record rides along on every later return, for the
	// panel to keep drawing, but the live region says it once: a second mode
	// switch with nothing changed would otherwise report the same clear again.
	// Not reactive: only returnToNewSet reads it.
	let saidCarriedClear: LookupCleared | null = null;
	// Whether the operator has text of their own in each field. Each one rises on
	// input to its own field, is recomputed against the fields in applyShared when
	// a result lands, and is lowered in resetSharedPrefill. A write that carries
	// the cleared record keeps it with that record: see keepingEditLatches and
	// sharedEdited.
	let sourceTypedIn = $state(false);
	let dateTypedIn = $state(false);
	// Not $state: nothing renders it. See takePendingCleared.
	let pendingCleared: { key: number; emptied: LookupCleared } | null = null;
	// A field the operator has typed into is theirs whether or not a lookup
	// filled it first: an emptied field they have since filled is not one the
	// panel may still say Sona cleared (SONA-220). The filled half is unchanged
	// — a status line that names a field needs it filled as well as untouched,
	// so the extra arm only ever speaks for the cleared half.
	// The typed-into half is LATCHED rather than read off the input. Derived live
	// from the text, deleting what the operator typed into a field this result
	// emptied puts "Sona cleared the source post URL" back over a field THEY just
	// emptied, and the panel re-attributes their own deletion to Sona (SONA-220).
	// Each latch lives exactly as long as the cleared record it speaks for: it
	// rises on input to its own field, and applyShared recomputes it against the
	// fields as each result lands, except where keepingEditLatches carries it
	// with the record. See the recompute there for why.
	const sharedEdited = $derived({
		sourcePostUrl: !sourceTagged && (sharedFilled.sourcePostUrl !== undefined || sourceTypedIn),
		commissionedAt: !dateTagged && (sharedFilled.commissionedAt !== undefined || dateTypedIn)
	});
	// The artist this result put in the select, so "Use X" can read back as
	// "Using X" and revert when the operator changes the select by hand.
	let appliedArtist = $state<{ id: number; name: string } | null>(null);
	// The select holds an artist a lookup put there with no click, and the
	// operator has not changed it since. The record of whose choice it is, the
	// way the tag on a field is: only a lookup-selected artist may be replaced or
	// cleared by the next result, and one the operator picked is never touched.
	let artistTagged = $state(false);
	// The last result took out the artist an earlier lookup selected, so the
	// panel can say why the select went back to empty.
	let artistCleared = $state(false);
	// The tile whose result selected the artist, read only while artistTagged
	// is up. A parent file removed outside a new set re-derives nothing, so
	// removeTile checks this to take that file's artist out, the way it checks
	// prefillOwnerKey for the two fields.
	let artistOwnerKey: number | null = null;
	// What the New Artist dialog opens prefilled with, when a lookup opened it.
	// `tileKey` is the tile whose result offered the handle, carried inside the
	// seed so the two are cleared together and can never drift apart.
	let artistSeed = $state<{
		handle: string;
		/** Whom ReFurrer named, when the dialog opens with what it has on them. */
		person: RefurrerPerson | null;
		site: LookupSite;
		linkable: boolean;
		tileKey: number | null;
		// The result that offered the handle. A lookup restarted on that tile
		// while the dialog is open replaces it, and the artist belongs to this
		// one, not to whatever the tile holds when the dialog closes.
		result: LookupState | null;
	} | null>(null);
	// Per-tile aborts. Not $state — nothing renders them.
	const lookupAborts = new Map<number, AbortController>();
	// The same for the request that asks who drew a tile's post.
	const identityAborts = new Map<number, AbortController>();
	// Closing or cancelling the panel destroys the button the operator is
	// standing on, so focus has to be moved deliberately first (2.4.3). The
	// origin is the parent tile's own button in a set, the fieldset pill alone.
	let lookupPill = $state<HTMLButtonElement | null>(null);
	let existingParentSelect = $state<HTMLSelectElement | null>(null);
	let artistSelect = $state<HTMLSelectElement | null>(null);
	// $state so `bind:this` into it is a reactive write (Svelte warns otherwise).
	const tileLookupButtons = $state<Record<number, HTMLButtonElement | null>>({});
	// Each tile's Remove button sits inside the tile it removes, so activating one
	// from the keyboard would drop focus to <body> (2.4.3). These are where focus
	// goes instead — the neighbour that took the removed tile's place.
	const tileRemoveButtons = $state<Record<number, HTMLButtonElement | null>>({});
	// The last tile's removal replaces the whole grid with the dropzone, which is
	// then the only control left to land on.
	let dropzone = $state<HTMLDivElement | null>(null);

	const parentTile = $derived(groupMode === 'new' ? (tiles[parentIndex] ?? null) : null);
	const sharedLookup = $derived<LookupState>(parentTile?.lookup ?? { kind: 'idle' });
	const sharedSentPrivate = $derived(parentTile?.sentPrivate ?? false);
	const sharedRating = $derived(
		sharedLookup.kind === 'results' ? strictestRating(sharedLookup.data.matches) : null
	);
	const sharedRatingTag = $derived(ratingTag(sharedRating, { parent: tiles.length > 1 }));
	// Two rating pills can sit beside the one NSFW box, so it points at whichever
	// of them is on screen (SONA-156 + SONA-220).
	const nsfwDescribedBy = $derived(
		[sharedRatingTag ? 'shared-rating-tag' : undefined, suggestedRating ? 'tags-rating' : undefined]
			.filter(Boolean)
			.join(' ') || undefined
	);
	// Private is the checkbox's inverse ("Private" checked = not published), so
	// the warn hint and the panel notice both key off it directly.
	let isPrivate = $state(!!prefill);

	function startLookup(key: number) {
		const tile = tiles.find((t) => t.key === key);
		if (!tile || !tile.file || tile.lookup.kind === 'searching') return;
		lookupAborts.get(key)?.abort();
		stopIdentity(key);
		const controller = new AbortController();
		lookupAborts.set(key, controller);
		tile.lookup = { kind: 'searching' };
		tile.share = null;
		tile.sentPrivate = isPrivate;
		// The fields the last prefill wrote are NOT emptied here. Blanking the
		// source post URL for the length of the round trip tears down everything
		// downstream of it — the suggestion control drops its standing chips and
		// its rating the moment that field changes (SONA-220) — and a lookup that
		// comes back with the same post, or fails outright, then has nothing to
		// put back. They are replaced where the result lands instead, and only
		// when the result names a different post. What the panel says about the
		// LAST result does go now: it is about a search that is over.
		if (isParent(key)) {
			// The move's own record goes too. Whatever it describes has already been
			// told — by the panel's idle arm when the move landed on an idle tile,
			// by the settled arm otherwise — and this search has changed nothing
			// yet, so the searching arm about to render must not say it again into
			// the panel's atomic status region (4.1.3). The one record
			// the searching arm does speak for is a move that landed on a search
			// still in flight, and no lookup can start on that tile: the guard above
			// returns on a searching tile rather than restarting it, which is also
			// why the record that move parks in `pendingCleared` survives this.
			sharedCleared = {};
			saidCarriedClear = null;
			resetSharedResult();
		}
		// What runLookup settled on, so the catch below can keep this lookup's own
		// answer to "did the file leave the browser" instead of assuming it did.
		let settled: LookupState | null = null;
		// Whether that answer reached the tile. The callback writes the state
		// before it announces it, so a throw out of the announcement must not be
		// read as "nothing arrived" and rewrite matches away.
		let applied = false;
		void runLookup({ file: tile.file }, { signal: controller.signal })
			.then(async (next) => {
				settled = next;
				// Cancelled, or the tile was removed while the request was out.
				if (lookupAborts.get(key) !== controller) return;
				const live = tiles.find((t) => t.key === key);
				if (!live) {
					lookupAborts.delete(key);
					return;
				}
				live.lookup = next;
				applied = true;
				// Part of the same click, on any tile: a variant can become the parent.
				if (next.kind === 'results' && identityRequest(next.data)) {
					live.identityWaiting = true;
					void askTileIdentity(key);
				}
				// The role as it is NOW, not as it was when the request fired. Ticking
				// another tile's Parent radio mid-lookup re-points the shared fields at
				// that tile, and a late result from the tile that used to be the parent
				// would otherwise write its post URL and date under a panel showing the
				// new one. Going the other way, a tile promoted to parent mid-lookup
				// applies its result instead of showing it over empty fields. The
				// group-mode round trip that made this a snapshot is handled where it
				// happens: the "new" radio re-derives from the parent tile.
				// The record belongs to the request it was waiting for, not to the
				// tile's parent status, so it is taken before the branch: a flip into
				// the existing-piece mode between the move and the result does not
				// make the request any less over. Taken only on the parent branch, it
				// outlived the flip — the flip back bails when this tile has no
				// results of its own, and the NEXT lookup on it, parent again,
				// consumed the record and re-reported a clearing announced several
				// steps earlier (SONA-220).
				const emptied = takePendingCleared(key);
				if (isParent(key)) applyShared(next, emptied);
				else {
					// Focus first, then the announcement — the same order the created
					// artist takes above. A failure that unmounts the button takes the
					// focus standing on it (2.4.3), and moving focus in the same frame
					// the polite region mutates can cost the queued sentence; a throw
					// out of the announcement would skip the focus call entirely. The
					// await is the tick the replacement control needs to exist; for a
					// failure that keeps its button, and for every other outcome, this
					// resolves without touching focus.
					await moveFocusOffTileButton(key, live);
					// A variant tile's outcome renders as plain text on the tile, outside
					// the panel's live region — say it out loud, naming the file, or a
					// screen-reader user has no way to know the lookup finished (4.1.3).
					announceTileLookup(live);
				}
				// Cleared last, so a throw anywhere above still reads as this
				// lookup's in the catch below rather than as a cancelled one. Only
				// if the entry is still this request's: the focus handoff above
				// awaits a tick, and a lookup started again in that window owns the
				// slot — deleting it there would leave the newer one uncancellable.
				if (lookupAborts.get(key) === controller) lookupAborts.delete(key);
			})
			// runLookup itself resolves on every path, so only a throw in the
			// callback above lands here. Without this the tile would sit on
			// "searching" for the rest of the page's life, with nothing to retry
			// from. A failure is synthesised only when nothing was applied: the
			// state goes on the tile before it is announced, so a throw while
			// announcing would otherwise discard matches that did arrive and tell
			// the operator FuzzySearch never answered. What that synthesised failure
			// discloses about the file having left the browser is
			// sentAfterApplyThrew's call, off the state the request settled on.
			.catch(() => {
				if (lookupAborts.get(key) !== controller) return;
				lookupAborts.delete(key);
				const live = tiles.find((t) => t.key === key);
				if (!live) return;
				// Taken before the branch here too, for the same reason: this request
				// is over however it ended, so the record it was holding dies with it
				// rather than waiting for the next lookup on the tile.
				const emptied = takePendingCleared(key);
				if (!applied) {
					const sent = sentAfterApplyThrew(settled);
					const failed: LookupState = { kind: 'failed', reason: 'unavailable', sent };
					live.lookup = failed;
					// That failure fills nothing, so the only true thing the panel can
					// say about the two shared fields is what a parent move onto this
					// still-searching tile emptied. Without this the record the LAST
					// result left stands, and the failed arm renders its sentence over
					// fields that never changed. Through applyShared rather than
					// assigned here: it is the one writer of sharedCleared, and it is
					// where a flag the operator's own typing has since invalidated gets
					// dropped — assigned straight, the panel said Sona cleared a URL
					// that was sitting in the input.
					if (isParent(key)) applyShared(failed, emptied);
				}
				console.error(LOOKUP_RESULT_THREW);
				// A variant tile's outcome is plain text outside any live region, so
				// without this the tile silently stops searching (4.1.3). Said from
				// the state the tile has now settled on — the result that stands, or
				// the failure synthesised above — so the announcement matches what
				// the tile shows instead of reporting a failure over matches. Through
				// the composer rather than announceTileLookup, which is one of the
				// things that could have thrown, and guarded: on a second throw the
				// constant is logged and nothing is said, rather than escaping into
				// another unhandled rejection.
				if (!isParent(key)) {
					try {
						announcer.say(tileLookupLine(live));
					} catch {
						console.error(LOOKUP_RESULT_THREW);
					}
				}
			});
	}

	/** What a tile's lookup has to say, as one sentence naming the file: the
	 * match, the no-match, or the failure the tile is showing, with the private
	 * disclosure when one is due. Composed rather than said, so the catch below
	 * can announce the state a tile actually settled on without going back
	 * through anything that already threw. */
	/** The panel's own eyebrow for a failure reason, so a variant tile names the
	 * failure the same way the panel does instead of calling every one of them a
	 * lookup failure. `invalid_image` and `unavailable` share the panel's plain
	 * "Lookup failed", the way its own branch does. */
	function tileFailureLabel(reason: LookupFailReason): string {
		switch (reason) {
			case 'rate_limited':
				return m.admin_lookup_paused_eyebrow();
			case 'key_refused':
				return m.admin_lookup_refused_eyebrow();
			case 'too_large':
				return m.admin_lookup_too_large_eyebrow();
			case 'no_key':
				return m.admin_lookup_no_key_eyebrow();
			case 'gone':
				return m.admin_lookup_gone_eyebrow();
			case 'signed_out':
				return m.admin_lookup_signed_out_eyebrow();
			default:
				return m.admin_lookup_failed_eyebrow();
		}
	}

	/** The panel's sentence for a failure reason — the part that carries the
	 * remedy (Settings, signing in again, a different file), which the eyebrow
	 * alone cannot. Shown on the tile and spoken, for the same reason. */
	function tileFailureBody(reason: LookupFailReason): string {
		switch (reason) {
			case 'rate_limited':
				return m.admin_lookup_paused_body();
			case 'key_refused':
				return m.admin_lookup_refused_body();
			case 'too_large':
				return m.admin_lookup_too_large_body();
			case 'invalid_image':
				return m.admin_lookup_invalid_body();
			case 'no_key':
				return m.admin_lookup_no_key_body();
			case 'gone':
				return m.admin_lookup_gone_body();
			case 'signed_out':
				return m.admin_lookup_signed_out_body();
			default:
				return m.admin_lookup_failed_body();
		}
	}

	/** The reasons the tile keeps Try again for. A deleted image and a file
	 * FuzzySearch would not read hit the same wall on a second click, so the tile
	 * stops offering one. Everything else is here because the operator can go and
	 * fix it: an expired session ends in a sign-in elsewhere, and a missing or
	 * refused key ends in Settings, which the tile now opens in a new tab — the
	 * key is read per request, so the click that comes back works. The panel gets
	 * to a usable state through its Close; a variant tile whose button went away
	 * has nothing left to click at all. A retry that was too early re-renders
	 * what is already there. */
	function tileCanRetry(reason: LookupFailReason): boolean {
		return reason !== 'too_large' && reason !== 'invalid_image' && reason !== 'gone';
	}

	/** Such a failure unmounts the button the operator is standing on — it is the
	 * one they clicked to start the lookup — so focus has to be moved deliberately
	 * or it falls to <body> and the next Tab restarts at the top of the page
	 * (2.4.3). It lands on the artist select, which is where "add the artist by
	 * hand" happens: the three reasons that get here have no remedy on the tile. */
	async function moveFocusOffTileButton(key: number, tile: Tile) {
		if (tile.lookup.kind !== 'failed' || tileCanRetry(tile.lookup.reason)) return;
		if (document.activeElement !== tileLookupButtons[key]) return;
		// The replacement only exists after the DOM catches up with the state the
		// caller just wrote.
		await tick();
		artistSelect?.focus();
	}

	function tileLookupLine(tile: Tile): string {
		const fileName = tile.fileName;
		let line: string;
		if (tile.lookup.kind === 'failed') {
			// The reason, not a bare "lookup failed": spoken is the only way a
			// screen-reader operator learns the key went away or the session
			// expired, and a generic failure invites a retry that cannot work.
			line = m.admin_lookup_announce_tile_failure({
				fileName,
				reason: tileFailureBody(tile.lookup.reason)
			});
		} else {
			const result = tileResult(tile);
			line = result
				? m.admin_lookup_announce_tile_match({ fileName, result: result.spoken })
				: m.admin_lookup_announce_tile_no_match({ fileName });
			// Spoken with the match, for the reason the private notice below is: the
			// tile's own paragraph sits outside any live region. A no-match carries
			// the Skyseek half of the same notice.
			const partial =
				result?.partial ?? (tile.lookup.kind === 'no_match' ? unansweredTileLine(tile.lookup) : null);
			if (partial) {
				line = m.admin_lookup_announce_tile_with_notice({
					outcome: line,
					disclosure: partial
				});
			}
		}
		// The tile's private notice is a plain paragraph outside any live region,
		// so this is the only way the disclosure reaches a screen-reader operator.
		// Both halves of the same test the rendered notice uses: the file went out
		// (lookupSentFile of the state the tile settled on) AND Private was ticked
		// when it went. Off sentPrivate alone, a client-refused too_large would be
		// spoken as a private send of a file that never left the browser.
		if (tile.sentPrivate && lookupSentFile(tile.lookup)) {
			// One key holding both parts, not a concatenation: the separator between
			// them is the locale's business (ja runs them together, en takes a space).
			line = m.admin_lookup_announce_tile_with_notice({
				outcome: line,
				disclosure: m.admin_lookup_private_notice()
			});
		}
		return line;
	}

	function announceTileLookup(tile: Tile) {
		announcer.say(tileLookupLine(tile));
	}

	function isParent(key: number): boolean {
		return groupMode === 'new' && tiles[parentIndex]?.key === key;
	}

	function cancelLookup(key: number) {
		lookupAborts.get(key)?.abort();
		lookupAborts.delete(key);
		// The result this tile's record was waiting for is never coming. Left
		// behind, the NEXT lookup on this tile consumes it and reports fields that
		// tile's cancelled search emptied, minutes after they went — a no-match
		// saying Sona cleared two fields that have been blank the whole time.
		if (pendingCleared?.key === key) pendingCleared = null;
		const tile = tiles.find((t) => t.key === key);
		if (tile) {
			tile.lookup = { kind: 'idle' };
			tile.share = null;
		}
		// `sharedCleared` is NOT dropped here. Cancelling ends the search, but the
		// two shared fields stay blank, and that record is the only account of why
		// they are (4.1.3): dropped, the panel collapsed and the sentence went with
		// it, leaving the operator with two empty fields and no reason anywhere on
		// screen. The panel goes to its idle arm instead, which draws the sentence
		// and a Close button — and Close is what drops the record and collapses the
		// card (SONA-220).
	}

	/** Undo what a previous shared prefill wrote, but only where the operator has
	 * not typed over it since — the tag is the record of that. Returns which of
	 * the two fields that emptied, so the caller can say so: this reset runs on a
	 * parent move, where no result is on its way to describe what happened. */
	function resetSharedPrefill(): LookupCleared {
		const emptied: LookupCleared = {};
		if (sourceTagged) {
			sourcePostUrl = '';
			emptied.sourcePostUrl = true;
		}
		if (dateTagged) {
			commissionedAt = '';
			emptied.commissionedAt = true;
		}
		sourceTagged = false;
		dateTagged = false;
		prefillOwnerKey = null;
		sharedFilled = {};
		sharedCleared = {};
		sourceTypedIn = false;
		dateTypedIn = false;
		resetSharedResult();
		// After the line above, which lowers the flag for a result on its way.
		// An artist a lookup selected describes the file that lookup read, the
		// way the two tagged fields do: with that file removed or no longer the
		// parent, it goes too, or the next piece could save under it unnoticed.
		// An empty select blocks the save until somebody chooses. applyShared
		// selects again when the tile the radio landed on has a result that
		// names one artist. One the operator picked is not tagged and stays.
		// No artistOwnerKey check: only applyShared stamps it and prefillOwnerKey,
		// both from the same parent, and only in a new set, where every parent
		// move runs this reset first. Outside a new set nothing stamps either, so
		// a tagged artist is always from the file the two fields describe.
		if (artistTagged) dropLookupArtist();
		return emptied;
	}

	/** What the last result put on the page OUTSIDE the two shared fields. A new
	 * search invalidates all of it the moment it starts, because none of it is
	 * recoverable from the result that is on its way. The fields are the
	 * exception and are handled by applyShared when that result lands. */
	function resetSharedResult() {
		// A second lookup's panel is about a new result, and an artist applied
		// from the last one is not applied to it: cleared here, the way the edit
		// page's resetLookupPrefill does. The group-mode round trip, which shows
		// the SAME result again, holds this across the reset itself.
		appliedArtist = null;
		// The sentence about an artist the last result took out is about that
		// result too.
		artistCleared = false;
		// A clash carried into the select belongs to the lookup that found it, so
		// a second lookup must not leave the first one's piece on offer. The one
		// the operator actually chose stays: dropping it would silently blank the
		// select and save no parent, which is what carrying it in prevented.
		extraParents = extraParents.filter((c) => String(c.id) === existingParentId);
	}

	/** Which of the two shared fields this call actually wrote. A result whose
	 * fields the operator has typed over writes neither, and a caller that speaks
	 * about the refill has to know that before it claims one happened.
	 *
	 * `emptied` is what a reset the caller ran first took out of those fields —
	 * a parent move, which untags both before this runs, so this call cannot see
	 * it and the panel would say the field was "left as it was" over an input the
	 * operator just watched go blank (4.1.3). Merged in here rather than
	 * recomputed by the caller, so `sharedCleared` has exactly one writer. */
	function applyShared(
		next: LookupState,
		emptied: LookupCleared = {}
	): { sourcePostUrl: boolean; commissionedAt: boolean } {
		const wrote = { sourcePostUrl: false, commissionedAt: false };
		// What is in the two fields that the LAST prefill did not write: the
		// operator's own text. A field the prefill wrote and the operator has not
		// typed over since is still the lookup's to replace, so a result reads it
		// as empty and fills it. Only the tag can tell the two apart, which is why
		// the value is kept until here rather than blanked when the search started.
		const ownSource = sourceTagged ? '' : sourcePostUrl;
		const ownDate = dateTagged ? '' : commissionedAt;
		// Each latch is recomputed here, against THIS result, so it describes the
		// operator's text relative to the record it speaks for. Raised once and
		// left alone, a latch outlives the cleared record it belongs to: a lookup
		// fills the URL, the operator types a character and deletes it, a second
		// lookup refills the field, and the latch is still up over text that is
		// the lookup's. A third result then blanks the field and the stale latch
		// drops its own cleared flag, so the panel says nothing about a field the
		// operator watched go blank, or claims it was left as it was (SONA-220).
		// Read off the fields as they stand when the result LANDS, so text the
		// operator typed and deleted during the round trip is not remembered: a
		// parent move onto a searching tile, a character typed into the emptied
		// URL and deleted again, and then a failure leaves the latch down and the
		// panel says Sona cleared the URL. That is the accepted trade — the move
		// did clear it, and the sentence matches the empty field on screen.
		sourceTypedIn = ownSource.trim() !== '';
		dateTypedIn = ownDate.trim() !== '';
		// What a reset the caller ran took out of the fields, kept raw. A field
		// the operator has typed into since is handled by the latch above feeding
		// `sharedEdited`, which the status line applies to the cleared flags for
		// the sentences that speak about the screen. Dropped here instead, the
		// raw fact that the move emptied the field would go with it, and a date
		// the move emptied and the operator retyped would read as "left the
		// commissioned date as it was" (SONA-220). So `emptied` is spread as it
		// came in at both sites below, never filtered.
		//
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
		// Nothing lands, so whatever the caller's reset took out is the whole of
		// what this move did to the fields.
		// A partial answer with FuzzySearch missing and no confident row is read
		// the same way: its Bluesky leads are shown, and the fields stay.
		// Only this tile's own prefill is kept: one another tile's lookup wrote
		// describes another file, and goes the way a completed answer sends it.
		const parentKey = tiles[parentIndex]?.key ?? null;
		const keeps =
			resultKeepsLastPrefill(next) && (prefillOwnerKey === null || prefillOwnerKey === parentKey);
		if ((next.kind !== 'results' && next.kind !== 'no_match') || keeps) {
			sharedCleared = { ...emptied };
			return wrote;
		}
		const fields: LookupFields =
			next.kind === 'results'
				? prefillForResult(next.data, { sourcePostUrl: ownSource, commissionedAt: ownDate })
				: {};
		sharedFilled = fields;
		// Seeded with what the caller's reset emptied and the operator has not put
		// back, and unset again for a field this result writes back: a move that
		// empties both and refills the URL has cleared the date and nothing else.
		const cleared: LookupCleared = { ...emptied };
		if (fields.sourcePostUrl !== undefined) {
			// Assigned plainly. A second lookup that lands on the SAME post writes
			// the same string, and $state only notifies on a value that differs, so
			// the suggestion control keeps the chips and the rating it is holding
			// rather than answering a change that did not happen.
			sourcePostUrl = fields.sourcePostUrl;
			sourceTagged = true;
			wrote.sourcePostUrl = true;
			cleared.sourcePostUrl = false;
		} else if (sourceTagged) {
			// This result has no post to offer — no match, or a clash whose URL
			// belongs to another piece — so the last one's URL goes now. Deferred to
			// here rather than done at the start: until the result was in, there was
			// no way to know it would not be refilled. Recorded, because the status
			// line has to say the field was emptied instead of left alone.
			sourcePostUrl = '';
			sourceTagged = false;
			cleared.sourcePostUrl = true;
		}
		if (fields.commissionedAt !== undefined) {
			commissionedAt = fields.commissionedAt;
			dateTagged = true;
			wrote.commissionedAt = true;
			cleared.commissionedAt = false;
		} else if (dateTagged) {
			commissionedAt = '';
			dateTagged = false;
			cleared.commissionedAt = true;
		}
		sharedCleared = cleared;
		if (wrote.sourcePostUrl || wrote.commissionedAt) prefillOwnerKey = parentKey;
		else if (!sourceTagged && !dateTagged) prefillOwnerKey = null;
		applyLookupArtist(next, parentKey);
		return wrote;
	}

	/** Select the artist a settled result names, when it names exactly one in the
	 * artist list (see `autoSelectArtist`), so the operator does not have to
	 * click "Use {name}" for an answer the lookup already has.
	 *
	 * Only into an empty select, or over an artist an earlier lookup selected
	 * and the operator left alone: `artistTagged` is that record. A result that
	 * names nobody takes a lookup-selected artist back out, the way it empties a
	 * field the last lookup filled, and never one the operator chose.
	 *
	 * Runs only for a result or a no-match that reached the fields. A failure
	 * and a cancelled search leave the select as it is. A parent move or a
	 * removed parent file is resetSharedPrefill's, which takes the artist out
	 * before this runs for the tile the radio landed on. Outside a new set,
	 * removeTile takes out the artist of the file it removes.
	 *
	 * Says nothing through the announcer. The panel's status region carries
	 * the sentence for both moves, and a second line here would overwrite the one
	 * a caller is about to say. */
	function applyLookupArtist(next: LookupState, parentKey: number | null) {
		const artist = next.kind === 'results' ? autoSelectArtist(next.data) : null;
		if (artist && (!selectedArtistId || artistTagged)) {
			selectArtist(artist);
			artistTagged = true;
			artistCleared = false;
			artistOwnerKey = parentKey;
		} else if (artistTagged) {
			dropLookupArtist();
		}
	}

	/** Put an artist in the select. The option is carried in first when it is
	 * missing: an artist created in another tab since the page loaded has none,
	 * and the select would hold a value with no option. Not twice: a result that
	 * already named this artist may have carried it in when it selected them.
	 * The option values are numbers, and the select binding compares with
	 * Object.is, so a stringified id would match no option and select nothing.
	 * Whose choice it is stays with the caller, which sets the two flags. */
	function selectArtist(artist: { id: number; name: string }) {
		if (!artistList.some((a) => a.id === artist.id)) {
			artistList = [...artistList, artist].sort((a, b) => a.name.localeCompare(b.name));
		}
		selectedArtistId = artist.id;
		appliedArtist = artist;
	}

	/** Take back an artist a lookup selected, and record that Sona did so for the
	 * cleared sentence. Callers check `artistTagged` first: one the operator
	 * picked is never taken back. */
	function dropLookupArtist() {
		selectedArtistId = '';
		appliedArtist = null;
		artistTagged = false;
		artistCleared = true;
	}

	/** Back to a new set. Only re-derive when the parent tile still HAS a result:
	 * closing the panel leaves the lookup idle while the fields it filled stay on
	 * screen, and an unconditional re-derivation cleared both tagged fields and
	 * then applied nothing, erasing them with no notice. The panel and its status
	 * region are mounted by this same mode swap, so a region inserted together
	 * with its first content is commonly missed — say the refill out loud, but
	 * only when a field was really written, and name the field when only one of
	 * them was. The operator who typed over both fields keeps what they typed,
	 * and hearing that Sona filled them would be a false report of a change that
	 * did not happen. */
	function returnToNewSet() {
		const parent = tiles[parentIndex]?.lookup;
		const data = parent?.kind === 'results' ? parent.data : null;
		if (!data) {
			// A whole no-match that landed outside a new set never reached the
			// select: no tile is the parent there, so nothing applied it. It is
			// still the latest answer about this file, and it names nobody, so an
			// artist an earlier lookup selected goes now. Said out loud, because
			// the panel mounts together with the sentence. A failed, cancelled or
			// partial search holds what is there, and the two fields stay as this
			// return has always left them.
			if (parent?.kind === 'no_match' && !resultKeepsLastPrefill(parent) && artistTagged) {
				dropLookupArtist();
				announcer.say(m.admin_lookup_status_artist_moved());
			}
			return;
		}
		// A result that left the last prefill alone has nothing to re-derive: the
		// reset below would empty fields this result never refills. Left as they
		// are, the way a failed lookup's are.
		// Only while the fields are this tile's own: with the tile that filled
		// them removed, they describe another file and go through the reset.
		// The removal path already took out an artist selected for a removed file.
		// The artist is this tile's own on the same terms. A lookup can select
		// one while writing neither field, over text the operator typed, and then
		// no prefill owner is recorded: without the second test the reset below
		// would take that artist out and this result could not put it back.
		const key = tiles[parentIndex]?.key;
		const ownsArtist = prefillOwnerKey === null && artistTagged && artistOwnerKey === key;
		if (parent && resultKeepsLastPrefill(parent) && (prefillOwnerKey === key || ownsArtist)) return;
		// The site the panel's own sentence names, read the way the panel reads it
		// so the two say the same post.
		const site = pickPrefillMatch(data.matches)?.site ?? null;
		// "Using {name}" is about the SELECT, not about the result that put the
		// artist there. The re-derivation behind this round trip clears it, and
		// the button relabelled itself back to "Use {name}" over a select that
		// still held that artist. Only this round trip restores it: the operator
		// changing the select, or a new result, is a real reason to drop it.
		const held = appliedArtist;
		// What the select held going in, so the line below can name an artist
		// this round trip selected or took out, and stay quiet when it put the
		// same one back.
		const heldArtistId = selectedArtistId;
		const heldTagged = artistTagged;
		// What a removal outside the new set already emptied rides into the
		// re-derivation. The reset in it finds those fields empty and untagged, so
		// without this a result that refills only the URL reads as having left the
		// date as it was. applyShared drops a flag for a field it refills. A field
		// the operator typed into since keeps that latch with the flag, before the
		// lines below read it for the announcement.
		const carried = { ...sharedCleared };
		const wrote = keepingEditLatches(() => onParentChanged(parentIndex, sharedCleared).wrote);
		const cleared = sharedCleared;
		// What this return reports as cleared: the record, less what an earlier
		// return already said from the same carried removal. The panel still
		// draws the whole record; only the live region skips the repeat.
		const repeat = (field: keyof LookupCleared) => !!saidCarriedClear?.[field] && !!carried[field];
		const announced: LookupCleared = {
			sourcePostUrl: cleared.sourcePostUrl && !repeat('sourcePostUrl'),
			commissionedAt: cleared.commissionedAt && !repeat('commissionedAt')
		};
		if (held && Number(selectedArtistId) === held.id) appliedArtist = held;
		const artistSet =
			artistTagged && !!appliedArtist && String(selectedArtistId) !== String(heldArtistId);
		const artistMoved = !artistSet && heldTagged && artistCleared;
		const artistLine =
			artistSet && appliedArtist
				? m.admin_lookup_status_artist_set({ name: appliedArtist.name })
				: artistMoved
					? m.admin_lookup_status_artist_moved()
					: '';
		// Exactly one line. The round trip can refill one field and leave the
		// other blank, and a say() per field would have the second overwrite the
		// first before a screen reader reached it — so the mixed case borrows the
		// panel's own sentence for it, which names both halves at once. Read off
		// the kind the panel is rendering rather than picked by hand: chosen
		// here, the announcement said the URL had no link to put there while the
		// panel said the post already belonged to another piece (SONA-220).
		const mixed = statusSentence(
			statusLineKind(sharedFilled, {
				clash: !!data.sourceClash,
				edited: sharedEdited,
				cleared: announced
			}),
			site
		);
		const refilledOne =
			(wrote.sourcePostUrl && announced.commissionedAt) ||
			(wrote.commissionedAt && announced.sourcePostUrl);
		let line: string;
		// Whether `line` already names the artist this round trip took out.
		let namesArtist = false;
		if (refilledOne && mixed) {
			line = mixed;
		} else if (wrote.sourcePostUrl && wrote.commissionedAt) {
			line = m.admin_lookup_announce_shared_refilled();
		} else if (wrote.sourcePostUrl) {
			line = m.admin_lookup_announce_shared_refilled_source();
		} else if (wrote.commissionedAt) {
			line = m.admin_lookup_announce_shared_refilled_date();
		} else {
			// The removal path's one sentence for the fields and the artist.
			// Read with the edit flags: a field the operator typed into since the
			// removal is theirs, not one Sona cleared, as the panel already says.
			line = clearedLine(announced, sharedEdited, { artist: artistMoved }) ?? '';
			namesArtist = artistMoved;
		}
		// The artist joins the same say(): a second one would overwrite the first.
		const said = joinLines(line, namesArtist ? '' : artistLine);
		if (said) announcer.say(said);
		if (carried.sourcePostUrl || carried.commissionedAt) saidCarriedClear = carried;
	}

	/** The parent moved: the shared fields describe whatever the parent is now.
	 * Says nothing itself. The live region holds one line at a time, so a
	 * function that announced here AND left its caller free to announce would
	 * have the second say() overwrite the first inside the same tick — the
	 * caller gets the record and picks the one sentence for it. A tile that is
	 * gone is read as idle: the fields empty with no result on its way, which is
	 * what applyShared does with a lookup that never ran. */
	function onParentChanged(
		index: number,
		carried: LookupCleared = {}
	): {
		wrote: { sourcePostUrl: boolean; commissionedAt: boolean };
		cleared: LookupCleared;
	} {
		parentIndex = index;
		const emptied = { ...carried, ...resetSharedPrefill() };
		const tile = tiles[parentIndex];
		// A move onto a tile still searching has a result on its way, and that
		// result calls applyShared again knowing nothing about this move. Held
		// until it lands, or the record it writes says nothing was emptied and the
		// fields the operator watched go blank are reported by no sentence at all
		// (4.1.3). Any other move drops it: the pending record belongs to the tile
		// the fields are pointing at now. It never reaches a LATER lookup on that
		// tile. A record exists only while that tile is searching, startLookup
		// bails on a searching tile, and the request it is waiting for ends in one
		// of three places that all account for it: both arms of startLookup take
		// it before they ask anything about the tile, and a cancel drops it.
		pendingCleared = tile?.lookup.kind === 'searching' ? { key: tile.key, emptied } : null;
		const wrote = applyShared(tile?.lookup ?? { kind: 'idle' }, emptied);
		return { wrote, cleared: sharedCleared };
	}

	/** What a parent move emptied while that tile's own lookup was still out.
	 * Taken once: from then on the result that landed owns the record. Whichever
	 * arm of that request lands takes it, whatever the tile's parent status is by
	 * then, so a result that is over can never leave it for the lookup after.
	 * Nor can a restart reach around that: a tile only holds a record while it is
	 * searching, and startLookup returns on a searching tile rather than aborting
	 * the request the record belongs to. */
	function takePendingCleared(key: number): LookupCleared {
		if (pendingCleared?.key !== key) return {};
		const { emptied } = pendingCleared;
		pendingCleared = null;
		return emptied;
	}

	/** The Parent radio moved, or the parent tile was removed and the radio
	 * landed on another one. Says nothing: the panel under it is already mounted
	 * and its status region carries the sentence in every arm — the settled ones,
	 * the searching one, and the idle one, which draws what the move emptied — so
	 * the region is what tells the operator, once, and an announcement here would
	 * be the same thing twice (4.1.3).
	 *
	 * Both callers run in the new-set mode only — the radio renders under
	 * `{#if groupMode === 'new'}`, and the removal path checks the mode before
	 * calling — so there is no other mode to answer for. */
	function pickParent(index: number) {
		onParentChanged(index);
	}

	/** Accept a possible match's offer on the parent tile: the click is the
	 * operator's word that the post shows this piece, so the result counts as
	 * confident from here and the two fields fill from it under the rules every
	 * result follows. Nothing was filled when it arrived, but it may have emptied
	 * what the last lookup filled: that record goes in as the seed, or a date this
	 * result cleared and the accepted post has none for reads as "left as it was"
	 * (SONA-220). */
	function confirmPossible(tile: Tile | null) {
		if (!tile || tile.lookup.kind !== 'results') return;
		const confirmed = withConfirmedPossible(tile.lookup.data);
		if (confirmed === tile.lookup.data) return;
		replaceResult(tile, confirmed);
		if (!isParent(tile.key)) return;
		// The same result, accepted, with the cleared record it already holds.
		keepingEditLatches(() => applyShared(tile.lookup, sharedCleared));
	}

	/** Run a write that carries the cleared record into applyShared, keeping the
	 * edit latch of each field it does not write. applyShared recomputes each
	 * latch from the field, so a date the operator typed and deleted since the
	 * record was made would read as one Sona cleared. A field the write refills
	 * is the lookup's again; any other keeps the latch it had (SONA-220). */
	function keepingEditLatches(write: () => { sourcePostUrl: boolean; commissionedAt: boolean }) {
		const typed = { sourcePostUrl: sourceTypedIn, commissionedAt: dateTypedIn };
		const wrote = write();
		if (!wrote.sourcePostUrl && typed.sourcePostUrl) sourceTypedIn = true;
		if (!wrote.commissionedAt && typed.commissionedAt) dateTypedIn = true;
		return wrote;
	}

	function useLookupArtist(artist: { id: number; name: string }) {
		// "Use {name}" on a possible match fills the form from that post too.
		// Before the select is set below: the fill selects the artist as a
		// lookup's pick, and this click makes it the operator's.
		confirmPossible(parentTile);
		// The options were built when the page loaded. An artist created in another
		// tab since then comes back as a candidate with no option of their own, so
		// the button would flip to "Using {name}" over an empty select and the save
		// would be refused by `required`. Carry them in, the way the dialog does.
		// Unlike a clash parent carried into the variant select, this option stays
		// through the next lookup: an artist is a global record, so once it is known
		// it belongs in the list, while a clash is one result's finding about this
		// image.
		selectArtist(artist);
		// The operator's own click: no later result may replace or clear it.
		artistTagged = false;
		artistCleared = false;
		// The select sits above the panel and the button relabels itself in place,
		// so nothing else tells a screen-reader user the artist was applied.
		announcer.say(m.admin_lookup_announce_using({ name: artist.name }));
	}

	function openLookupDialog(seed: { handle: string; site: LookupSite; linkable: boolean }) {
		// The no_match action carries no handle: that is a plain "Add New Artist",
		// with nothing for the dialog's guess disclosure to be about.
		// The tile is captured HERE rather than read back when the dialog closes:
		// the dialog has no focus trap, so the Parent radio behind it can still be
		// reached from the keyboard, and the result the created artist belongs to
		// is the one that offered the handle, not whichever tile is parent later.
		artistSeed = seed.handle
			? { ...seed, person: null, tileKey: parentTile?.key ?? null, result: parentTile?.lookup ?? null }
			: null;
		showNewArtist = true;
	}

	/** New Artist with what ReFurrer has on the person it named (SONA-244). */
	function openPersonDialog(person: RefurrerPerson) {
		artistSeed = {
			handle: person.name,
			site: 'FurAffinity',
			linkable: false,
			person,
			tileKey: parentTile?.key ?? null,
			result: parentTile?.lookup ?? null
		};
		showNewArtist = true;
	}

	/** Put a saved artist in the select's options. One who was already there takes the
	 * name they were saved with: an import can rename them. */
	function listArtist({ id, name }: { id: number; name: string }) {
		artistList = [...artistList.filter((a) => a.id !== id), { id, name }].sort((a, b) => a.name.localeCompare(b.name));
	}

	/** Save the registry artist to this site and use them for the piece. The
	 * operator can pick someone else, start another lookup, or move the parent
	 * while it saves: the artist is in the list either way, and only a page that
	 * still shows this result takes them as its artist. */
	async function importArtist(candidate: RegistryCandidate): Promise<boolean> {
		const tile = parentTile;
		const result = tile?.lookup;
		if (!tile || result?.kind !== 'results') return false;
		const key = tile.key;
		const changes = artistChanges;
		const artist = await importRegistryArtist(candidate);
		if (!artist) return false;
		listArtist(artist);
		const changed = savedOverLine(artist);
		if (changed) toast.success(changed);
		const live = tiles.find((t) => t.key === key);
		// By its matches: an answer to Try again replaces the result, not the lookup.
		const now = live?.lookup.kind === 'results' ? live.lookup.data : null;
		const current = now?.matches === result.data.matches;
		if (live && now && current) replaceResult(live, withCreatedArtist(now, artist, '', !answeredByAccount(result.data)));
		if (current && isParent(key) && artistChanges === changes) useLookupArtist({ id: artist.id, name: artist.name });
		return true;
	}

	/** A later version of the result a tile already shows. New Artist can be open
	 * from it, and the artist created there belongs to the result as it now is. */
	function replaceResult(tile: Tile, data: LookupResponse) {
		const before = tile.lookup;
		tile.lookup = { kind: 'results', data };
		if (artistSeed?.result === before) artistSeed.result = tile.lookup;
	}

	/** Ask who drew the post a tile's result found: after its lookup, and again from
	 * the panel's Try again. A new lookup, a closed panel, and a removed tile each
	 * stop it, so an answer that arrives belongs to the result still on the tile. It
	 * goes beside whatever the operator did there since. The form isn't touched. */
	async function askTileIdentity(key: number) {
		const result = tiles.find((t) => t.key === key)?.lookup;
		if (result?.kind !== 'results') return;
		identityAborts.get(key)?.abort();
		const controller = new AbortController();
		identityAborts.set(key, controller);
		const identity = await askIdentity(result.data, { signal: controller.signal });
		if (identityAborts.get(key) !== controller) return;
		identityAborts.delete(key);
		const tile = tiles.find((t) => t.key === key);
		if (!tile) return;
		tile.identityWaiting = false;
		if (identity && tile.lookup.kind === 'results') replaceResult(tile, { ...tile.lookup.data, identity });
	}

	function stopIdentity(key: number) {
		identityAborts.get(key)?.abort();
		identityAborts.delete(key);
		const tile = tiles.find((t) => t.key === key);
		if (tile) tile.identityWaiting = false;
	}

	/** Send the new artist to the registry's moderators. The panel says how it
	 * went, or a toast does when the panel has moved on. */
	async function shareNewArtist() {
		const tile = parentTile;
		const step = tile?.share;
		if (!tile || !step || step.status === 'sending' || step.status === 'sent') return;
		const { key } = tile;
		const { artist } = step;
		// The button reads "Share anyway" then, under what sharing changes.
		const confirmed = step.status === 'confirm';
		tile.share = { artist, status: 'sending', reason: null };
		const sending = tile.share;
		const result = await shareArtist(artist.id, confirmed);
		const live = tiles.find((t) => t.key === key);
		const shown = live?.share === sending;
		if (live && shown) {
			live.share = result.ok
				? { artist, status: 'sent', reason: null }
				: { artist, status: result.confirmPrivate ? 'confirm' : 'failed', reason: result.reason };
		}
		if (shown && isParent(key) && appliedArtist?.id === artist.id) return;
		if (result.ok) toast.success(m.admin_lookup_share_sent({ name: artist.name }));
		else toast.error(m.admin_lookup_share_failed({ name: artist.name }));
	}

	async function addAsVariant(clash: Pick<SourceClash, 'imageId' | 'title'>) {
		// Reset the tile's lookup FIRST: closeSharedLookup reaches the tile through
		// parentTile, which is null the moment the mode is no longer 'new', and a
		// clash panel left behind resurfaces on the way back to a new group.
		closeSharedLookup({ focus: false });
		groupMode = 'existing';
		// The options were built when the page loaded. A clash piece uploaded in
		// another tab since then has none, so the select would fall back to blank
		// with the panel already closed: the operator asked for a variant and would
		// silently save none. Carry the clash in as its own option first.
		if (!parentOptions.some((c) => c.id === clash.imageId)) {
			extraParents = [...extraParents, { id: clash.imageId, title: clash.title }];
		}
		existingParentId = String(clash.imageId);
		// This click unmounts both the panel and the fieldset pill, so the landing
		// spot is the select it just populated.
		await tick();
		existingParentSelect?.focus();
	}

	/** The control a shared lookup was started from — where focus goes back to
	 * when the panel it opened is closed or cancelled (2.4.3). */
	function focusLookupOrigin() {
		const tile = parentTile;
		const button = tile ? tileLookupButtons[tile.key] : null;
		// The pill renders for a single file only, so in a group it is null and
		// the select is the last resort — the same one moveFocusOffTileButton
		// falls back to.
		(button ?? lookupPill ?? artistSelect)?.focus();
	}

	/** Every caller passes the options bag explicitly or calls this with nothing:
	 * handed to a callback prop bare, a DOM MouseEvent lands here as `options`,
	 * and focus return survives only because an event has no `focus` property. */
	function closeSharedLookup(options: { focus?: boolean } = {}) {
		const tile = parentTile;
		if (tile) {
			stopIdentity(tile.key);
			tile.lookup = { kind: 'idle' };
			tile.share = null;
		}
		// And the record of what that lookup emptied: the idle arm draws it, so a
		// record left standing kept the panel open as a bordered card holding the
		// sentence after the operator asked for it to go (SONA-220).
		sharedCleared = {};
		saidCarriedClear = null;
		artistCleared = false;
		if (options.focus !== false) focusLookupOrigin();
	}

	/** The match behind a variant tile's "Different artist" line, or null when
	 * the tile raises none. A thin wrapper: the rule, including which matches
	 * count (any confident one, Bluesky included) and which poster the line
	 * names, is `differentArtistMatch`. This only supplies the shared selection. */
	function tileDifferentArtistMatch(tile: Tile): LookupMatch | null {
		if (tile.lookup.kind !== 'results') return null;
		// The shared SELECTION, not just a panel-applied one: appliedArtist is set
		// by the panel's Use button and by a created artist, so keying off it meant
		// an artist the operator picked from the select by hand never warned.
		// Number('') is 0, which is the unselected case.
		return differentArtistMatch(tile.lookup.data, Number(selectedArtistId));
	}

	/** The partial notice in one line, lead then reason, to keep a tile short:
	 * over a result, and over a no-match, where it is the Skyseek half. */
	function unansweredTileLine(data: Parameters<typeof unansweredNotice>[0]): string | null {
		const notice = unansweredNotice(data);
		if (!notice) return null;
		return joinLines(notice.lead, notice.rest);
	}

	/** Everything a variant tile shows from its own result. One guard and one
	 * match fallback (the closest confident match, else the first row) rather
	 * than the same pair re-derived per field. Null when there is nothing to
	 * show. */
	function tileResult(tile: Tile) {
		if (tile.lookup.kind !== 'results') return null;
		const matches = tile.lookup.data.matches;
		const match = pickPrefillMatch(matches) ?? matches[0];
		if (!match) return null;
		// No fallback to the file name: a match that names no handle is an unknown
		// poster, and tileResultText says so.
		// A row that names several credited accounts names them all: the first is
		// no likelier the artist than the rest.
		const handle = creditsSeveral(match) ? matchHandles(match) : matchHandle(match);
		// The different-artist line is about the match whose local artist triggered
		// it, which is not always the one the rest of the tile reads from.
		const differentMatch = tileDifferentArtistMatch(tile);
		const different = differentMatch !== null;
		// The visible line and the spoken one come from the same parts, so the
		// middle dot never reaches the live region and never dangles. The
		// different-artist line carries no band, so it reads the same either way.
		const differentLine = differentMatch ? differentArtistLine(tile.lookup.data, differentMatch) : '';
		const text = different
			? { line: differentLine, spoken: differentLine }
			: tileResultText(handle, match.site, match.band);
		return {
			different,
			line: text.line,
			spoken: text.spoken,
			postUrl: match.postUrl,
			site: match.site,
			ratingTag: ratingTag(strictestRating(matches)),
			// One of the two services did not answer. Still a result: the line above
			// stands, and this says which sites it does not cover, then why, as the
			// panel's notice does, in one line to keep the tile short.
			partial: unansweredTileLine(tile.lookup.data),
			// A refused key is fixed in Settings, not by asking again, so the tile
			// carries the route there that a failed lookup's tile does.
			settings: tile.lookup.data.fuzzysearchFailure === 'key_refused'
		};
	}
</script>

<svelte:window onpaste={handlePaste} ondragover={swallowStrayFileDrop} ondrop={swallowStrayFileDrop} />

<LiveAnnouncer {announcer} />

<div class="page-header">
	<h1>{m.admin_upload_title()}</h1>
</div>

{#if form?.error}
	<p class="error">{form.error}</p>
{/if}

<!-- With the gate closed the page already shows its notice in place of the
     form, so a gated refusal would only say it twice. -->
{#if refusal && !(refusal.commission === 'gated' && uploadClosed)}
	<!-- A save from an entry the server refused before writing anything. It
	     takes focus when it appears, after an enhanced save or a full reload. -->
	{#if refusal.commission === 'just_added'}
		<div class="notice" role="alert" tabindex="-1" bind:this={refusalBox}>
			<p>
				{m.admin_upload_commission_just_added()}{#if refusal.imageId}<a href="/admin/images/{refusal.imageId}/edit"
						>{m.admin_upload_commission_view_piece()}</a
					>{m.admin_upload_commission_or()}<a href="/admin/commissions"
						>{m.admin_upload_commission_back_lower()}</a
					>{m.admin_upload_commission_just_added_post()}{:else}<a href="/admin/commissions"
						>{m.admin_upload_commission_back()}</a
					>{m.admin_upload_commission_back_post()}{/if}
			</p>
		</div>
	{:else if refusal.commission === 'gated'}
		<p class="error" role="alert" tabindex="-1" bind:this={refusalBox}>
			<CircleAlert size={16} aria-hidden="true" /><span
				>{m.admin_upload_commission_gated({ date: refusal.gaDate ?? '' })}<a
					href="/admin/settings?tab=account#supporter-key">{m.admin_commissions_refused_link()}</a
				>{m.admin_commissions_refused_post()}</span
			>
		</p>
	{:else}
		<p class="error" role="alert" tabindex="-1" bind:this={refusalBox}>
			<CircleAlert size={16} aria-hidden="true" /><span
				>{#if refusal.commission === 'missing'}{m.admin_upload_commission_missing()}{:else if refusal.commission === 'closed' && refusal.status}{m.admin_upload_commission_closed(
						{ status: STATUS_LABELS[refusal.status]() }
					)}{:else if refusal.commission === 'mismatch'}{m.admin_upload_commission_mismatch()}{:else}{m.admin_upload_commission_group()}{/if}<a
					href="/admin/commissions">{m.admin_upload_commission_back()}</a
				>{m.admin_upload_commission_back_post()}</span
			>
		</p>
	{/if}
{/if}

{#if uploadClosed && data.commissionGate}
	<!-- From an entry while the gate is closed: the save would refuse, so say so
	     before any file goes up. -->
	<CommissionIntro gate={data.commissionGate} empty />
	<p><a class="back-to-entry" href={cancelHref}>{m.admin_upload_commission_back_to_entry()}</a></p>
{:else}
{#if prefill}
	<!-- The entry's title appears here and nowhere else on the page: the piece
	     gets its own public title below. -->
	<div class="from-note" role="note">
		<span class="ico"><ClipboardList size={16} aria-hidden="true" /></span>
		<p>
			{m.admin_upload_from_commission_pre()}<a href="/admin/commissions/{prefill.id}/edit"
				><strong>{prefill.title}</strong></a
			>{linkedPiece
				? m.admin_upload_from_commission_variant({ piece: linkedPiece.title })
				: m.admin_upload_from_commission_new()}
		</p>
	</div>
{/if}

<form method="POST" use:enhance={({ formData, formElement, submitter }) => {
	// The owner's own date, for an empty Delivered date on the entry (open
	// question Q17, built as drawn). It stays on the entry and never becomes the
	// piece's commissioned date.
	if (prefill) formData.set('commissionDeliveredOn', localToday());
	saving = true;
	return async ({ result, update }) => {
		if (!asks.take(result, formElement, submitter, formData)) await update();
		saving = false;
	};
}} class="upload-form">
	<input type="hidden" name="count" value={tiles.length} />
	{#if prefill}
		<input type="hidden" name="commissionId" value={prefill.id} />
		<!-- Said outright, so a form that loses the Private box saves privately. -->
		<input type="hidden" name="commissionVisibility" value={isPrivate ? 'private' : 'public'} />
	{/if}
	{#if groupMode === 'new'}
		<input type="hidden" name="parentIndex" value={parentIndex} />
	{:else}
		<input type="hidden" name="existingParentId" value={existingParentId} />
	{/if}
	{#each tiles as tile, i (tile.key)}
		<input type="hidden" name="imageUrl_{i}" value={tile.url} />
		<input type="hidden" name="width_{i}" value={tile.width} />
		<input type="hidden" name="height_{i}" value={tile.height} />
		<input type="hidden" name="fileSize_{i}" value={tile.fileSize} />
	{/each}

	{#if tiles.length === 0}
		<div
			class="dropzone"
			bind:this={dropzone}
			class:disabled={saving}
			{@attach dropFiles({ accept: GALLERY_ACCEPT, onFiles: handleFiles, disabled: () => saving })}
			onclick={() => { if (!saving) fileInput?.click(); }}
			role="button"
			tabindex="0"
			aria-disabled={saving}
			onkeydown={(e) => {
				if (saving) return;
				if (e.key === 'Enter' || e.key === ' ') {
					// Space on a role="button" scrolls the page unless it's cancelled.
					if (e.key === ' ') e.preventDefault();
					fileInput?.click();
				}
			}}
		>
			<CloudUpload size={40} />
			<p>{m.admin_upload_dropzone_multi({ max: data.maxVariantSet })}</p>
			<p class="dropzone-hint">{m.admin_upload_formats()}</p>
		</div>
	{:else}
		<div
			class="tile-grid"
			{@attach dropFiles({
				accept: GALLERY_ACCEPT,
				onFiles: handleFiles,
				disabled: () => saving,
				// This zone wraps the variant label inputs, so a text drag has to
				// reach them instead of being cancelled on the way.
				passThroughNonFileDrags: true
			})}
		>
			{#each tiles as tile, i (tile.key)}
				<div class="tile" class:tile-error={tile.status === 'error'} class:tile-parent={isGroup && groupMode === 'new' && parentIndex === i}>
					<div class="tile-preview">
						{#if tile.previewUrl}
							<img src={tile.previewUrl} alt={tile.fileName} />
						{:else}
							<!-- A refused file has no preview to show; the icon stands in
							     for it and carries the file name the img alt used to. -->
							<div class="tile-placeholder" role="img" aria-label={tile.fileName}>
								<FileBox size={36} />
							</div>
						{/if}
						<div class="tile-status">
							{#if tile.status === 'uploading'}
								<Loader2 size={16} class="spin" />
							{:else if tile.status === 'done'}
								<Check size={16} />
							{:else}
								<!-- .error-text only tunes its wrapping — the status band already
								     supplies the color; the class doubles as a test hook. -->
								<span class="error-text">{tile.error}</span>
							{/if}
						</div>
						<!-- The file name rides in the accessible name so a screen reader can
						     tell the grid's Remove buttons apart (2.4.6, 4.1.2). -->
						<button
							type="button"
							class="tile-remove"
							bind:this={tileRemoveButtons[tile.key]}
							aria-label={m.admin_variant_remove_file({ fileName: tile.fileName })}
							onclick={() => removeTileFromButton(tile.key)}
						>
							<X size={14} />
						</button>
					</div>
					<div class="tile-meta">{tile.width} x {tile.height} &bull; {formatSize(tile.fileSize)}</div>
					{#if data.lookupEnabled && isGroup && tile.status === 'done'}
						{#if tile.lookup.kind === 'failed' && !isParent(tile.key)}
							<!-- The reason on the tile's own lines, whether or not a retry
							     can fix it: composed into the button label instead, it wrapped
							     to a second line starting with the separator. Two lines here
							     also keep the tile saying what the announcement says. Variant
							     tiles only: the parent's failure is reported by the shared
							     panel, which carries the same reason and the same actions, and
							     the parent's button is where the panel's Close sends focus
							     back to (2.4.3), so it has to stay mounted and unchanged. -->
							<p class="tile-lookup-failed" id="tile-fail-label-{tile.key}">
								{tileFailureLabel(tile.lookup.reason)}
							</p>
							<p class="tile-lookup-reason" id="tile-fail-reason-{tile.key}">
								{tileFailureBody(tile.lookup.reason)}
							</p>
						{/if}
						{#if tile.lookup.kind === 'failed' && !isParent(tile.key) && (tile.lookup.reason === 'no_key' || tile.lookup.reason === 'key_refused')}
							<!-- The remedy sits beside the retry rather than replacing it: the
							     key is read per request, so once it is saved the click that
							     comes back works. Replacing the button left the tile with no
							     control at all once this link opened in a new tab. A new tab,
							     like the other lookup links: navigating this page away would
							     drop the batch — the tiles, their labels, the shared fields —
							     with no way back to it. -->
							<a
								class="tile-settings-link"
								href="/admin/settings?tab=connections"
								target="_blank"
								rel="noopener noreferrer"
								>{m.admin_lookup_open_settings()}<span class="sr-only"
									>{' '}{m.link_opens_new_tab()}</span
								></a
							>
						{/if}
						{#if !(tile.lookup.kind === 'failed' && !tileCanRetry(tile.lookup.reason) && !isParent(tile.key))}
							<!-- One lookup per tile: the parent's result fills the shared
							     fields, a variant's only rates that variant. The file name
							     rides in the accessible name so a screen reader can tell the
							     grid's buttons apart. A failure names itself on the lines
							     above and leaves this button a plain Try again; on the parent
							     it is the panel that reports the failure, so the button is
							     unchanged by one. The reason lines describe the button while
							     it is standing under them, so a screen-reader operator coming
							     back to the tile hears what went wrong, not just "Try again". The
							     lookup hint stays in the description behind the reason, so the
							     retry still discloses that it sends the file out. -->
							<button
								type="button"
								class="tile-lookup"
								bind:this={tileLookupButtons[tile.key]}
								aria-busy={tile.lookup.kind === 'searching'}
								aria-describedby={tile.lookup.kind === 'failed' && !isParent(tile.key)
									? `tile-fail-label-${tile.key} tile-fail-reason-${tile.key} lookup-hint`
									: 'lookup-hint'}
								onclick={() => startLookup(tile.key)}
							>
								<Search size={12} aria-hidden="true" />
								{#if tile.lookup.kind === 'searching'}{m.admin_lookup_tile_searching()}
								{:else if tile.lookup.kind === 'results' || tile.lookup.kind === 'no_match'}{m.admin_lookup_tile_done()}
								{:else if tile.lookup.kind === 'failed' && !isParent(tile.key)}{m.admin_lookup_try_again()}
								{:else}{m.admin_lookup_button()}{/if}
								<span class="sr-only">{m.admin_lookup_button_for({ fileName: tile.fileName })}</span>
							</button>
						{/if}
					{/if}
					{#if isGroup}
						{#if groupMode === 'new'}
							<label class="tile-parent-pick">
								<input
									type="radio"
									name="parentPick"
									checked={parentIndex === i}
									aria-label={m.admin_lookup_parent_radio({ fileName: tile.fileName })}
									onchange={() => pickParent(i)}
								/>
								<span>{m.admin_variant_parent_radio()}</span>
							</label>
						{/if}
						{#if groupMode === 'existing' || parentIndex !== i}
							{@const result = tileResult(tile)}
							{#if result}
								<p class="tile-result" class:tile-result-warn={result.different}>{result.line}</p>
							{#if result.partial}
								<p class="tile-lookup-reason tile-lookup-partial">{result.partial}</p>
							{/if}
							{#if result.settings}
								<a
									class="tile-settings-link"
									href="/admin/settings?tab=connections"
									target="_blank"
									rel="noopener noreferrer"
									>{m.admin_lookup_open_settings()}<span class="sr-only"
										>{' '}{m.link_opens_new_tab()}</span
									></a
								>
							{/if}
								<a class="tile-post-link" href={result.postUrl} target="_blank" rel="noopener noreferrer">
									{m.admin_lookup_view_post()}<span class="sr-only"
										>{m.admin_lookup_view_post_site({ site: siteLabel(result.site) })}</span
									>
								</a>
							{:else if tile.lookup.kind === 'no_match' && !tile.lookup.blueskySearched}
								<!-- Nothing matched on the sites that were checked, and Bluesky
								     was not one of them: the tile says so, as it does over a
								     result. -->
								<p class="tile-lookup-reason tile-lookup-partial">{unansweredTileLine(tile.lookup)}</p>
							{/if}
							<!-- The file went to FuzzySearch while the shared Private box was
							     checked: say so on the tile the way the panel says it for the
							     parent. Read from the tile's own snapshot, not the live box. -->
							{#if tile.sentPrivate && lookupSentFile(tile.lookup)}
								<p class="tile-private-notice">{m.admin_lookup_private_notice()}</p>
							{/if}
							<!-- The placeholder disappears the moment the operator types, so it
							     cannot be the field's name; the aria-label names the field and
							     the file it belongs to, the way the tile's other controls do. -->
							<input
								type="text"
								class="input tile-label"
								name="label_{i}"
								aria-label={m.admin_variant_label_for({ fileName: tile.fileName })}
								placeholder={m.admin_variant_label_placeholder()}
								bind:value={tile.label}
							/>
							{@const tileTag = result?.ratingTag ?? null}
							<!-- The pill is a SIBLING of the label, not inside it: inside, it
							     would join the checkbox's accessible name and a click on it
							     would toggle the box (SONA-220). -->
							<div class="tile-nsfw-row">
								<label class="tile-nsfw">
									<input
										type="checkbox"
										name="nsfw_{i}"
										bind:checked={tile.nsfw}
										aria-describedby={tileTag ? `tile-rating-${tile.key}` : undefined}
									/>
									<span
										>{m.admin_field_mark_nsfw()}<span class="sr-only"
											>{m.admin_lookup_nsfw_for_file({ fileName: tile.fileName })}</span
										></span
									>
								</label>
								{#if tileTag}
									<span class="rating-tag" id="tile-rating-{tile.key}">{tileTag}</span>
								{/if}
							</div>
						{/if}
					{/if}
				</div>
			{/each}
			{#if tiles.length < data.maxVariantSet}
				<!-- aria-disabled rather than `disabled`, matching the dropzone: a
				     native disabled button loses focus the moment the save starts,
				     dropping the keyboard user back on <body>. The click guard is what
				     actually refuses. -->
				<button type="button" class="tile tile-add" aria-disabled={saving} onclick={() => { if (!saving) fileInput?.click(); }}>
					<Plus size={20} />
					<span>{m.admin_variant_add_files()}</span>
				</button>
			{/if}
		</div>
	{/if}

	<input
		type="file"
		accept={GALLERY_ACCEPT}
		multiple
		bind:this={fileInput}
		onchange={handleFileSelect}
		disabled={saving}
		style="display: none"
	/>

	{#if prefill}
		<!-- From an entry the group target is fixed: a linked entry takes variants
		     of its piece, and an unlinked one takes a new piece. The server refuses
		     anything else. -->
		{#if linkedPiece}
			<fieldset class="group-section">
				<legend>{m.admin_variant_group_legend()}</legend>
				<div class="field">
					<span class="field-label">{m.admin_field_variant_of()}</span>
					<span class="field-value">{linkedPiece.title}</span>
				</div>
			</fieldset>
		{/if}
	{:else if tiles.length > 0}
		<fieldset class="group-section">
			<legend>{m.admin_variant_group_legend()}</legend>
			<label class="radio-label">
				<!-- Back to a new set: the shared fields belong to the parent tile
				     again, so re-derive them from whatever its lookup found. A lookup
				     that resolved while the mode was "existing" filled nothing, and
				     without this the operator returned to a results panel sitting over
				     empty fields. -->
				<input
					type="radio"
					name="groupMode"
					checked={groupMode === 'new'}
					onchange={() => {
						groupMode = 'new';
						returnToNewSet();
					}}
				/>
				<span>{tiles.length > 1 ? m.admin_variant_group_new() : m.admin_variant_group_single()}</span>
			</label>
			<label class="radio-label">
				<input
					type="radio"
					name="groupMode"
					checked={groupMode === 'existing'}
					onchange={() => (groupMode = 'existing')}
				/>
				<span>{m.admin_variant_group_existing()}</span>
			</label>
			{#if groupMode === 'existing'}
				<!-- Named like the edit page's own parent select: the legend names the
				     group, not this field, and "Add as a variant" now pushes an option
				     in and lands focus here, so a screen reader would otherwise read
				     the clash title with nothing saying what holds it (4.1.2, 3.3.2). -->
				<label>
					<span>{m.admin_field_variant_of()}</span>
					<select
						class="input"
						bind:this={existingParentSelect}
						bind:value={existingParentId}
						required
					>
						<option value="">{m.admin_variant_pick_parent()}</option>
						{#each parentOptions as candidate}
							<option value={String(candidate.id)}>{candidate.title}</option>
						{/each}
					</select>
				</label>
			{/if}
		</fieldset>
	{/if}

	<h2>{m.admin_upload_image_details()}</h2>

	{#if groupMode === 'new'}
		<label>
			<span>{m.admin_field_title()}</span>
			<input type="text" class="input" placeholder={m.admin_upload_title_placeholder()} name="title" required />
			{#if tiles.length > 1}
				<small class="hint">{m.admin_variant_title_hint()}</small>
			{/if}
		</label>
	{/if}

	<fieldset class="artist-section">
		<legend>{m.admin_field_artist()}</legend>
		<!-- The label wraps only its own text, and the "From lookup" pill is a
		     sibling referenced with aria-describedby, as on the two fields a
		     lookup fills: inside the label it would join the select's name. -->
		<div class="field">
			<div class="label-row">
				<label class="field-label" for="artistId">{m.admin_field_artist()}</label>
				{#if artistTagged}
					<span class="lookup-tag" id="artist-lookup-tag">{m.admin_lookup_from_lookup()}</span>
				{/if}
			</div>
			<select
				id="artistId"
				class="input"
				name="artistId"
				bind:this={artistSelect}
				bind:value={selectedArtistId}
				onchange={() => {
					appliedArtist = null;
					// The select is the operator's from here on.
					artistTagged = false;
					artistCleared = false;
				}}
				aria-describedby={artistTagged ? 'artist-lookup-tag' : undefined}
				required
			>
				<option value="">{m.admin_upload_select_artist()}</option>
				{#each artistList as artist}
					<option value={artist.id}>{artist.name}</option>
				{/each}
			</select>
		</div>
		<div class="artist-actions">
			{#if data.lookupEnabled && !isGroup && tiles.length === 1 && tiles[0].status === 'done'}
				<button
					type="button"
					class="lookup-pill"
					bind:this={lookupPill}
					aria-describedby="lookup-hint"
					aria-disabled={sharedLookup.kind === 'searching'}
					onclick={() => startLookup(tiles[0].key)}
				>
					<Search size={14} aria-hidden="true" /> {m.admin_lookup_button()}
				</button>
			{/if}
			<button type="button" class="add-artist-btn" onclick={() => { artistSeed = null; showNewArtist = true; }}>
				<Plus size={14} /> {m.admin_upload_add_new_artist()}
			</button>
		</div>
		{#if data.lookupEnabled}
			<small class="hint" class:hint-warn={isPrivate} id="lookup-hint">
				{#if isGroup && isPrivate}{m.admin_lookup_hint_multi_private()}
				{:else if isGroup}{m.admin_lookup_hint_multi()}
				{:else if isPrivate}{m.admin_lookup_hint_private()}
				{:else}{m.admin_lookup_hint()}{/if}
			</small>
		{:else if !prefill}
			<small class="hint" id="lookup-hint">
				<!-- The third Settings remedy, and a new tab for the same reason as the
				     other two: this page holds a batch that a same-tab navigation
				     would discard. -->
				{m.admin_lookup_no_key_pre()}<a
					class="link"
					href="/admin/settings?tab=connections"
					target="_blank"
					rel="noopener noreferrer"
					>{m.admin_lookup_no_key_link()}<span class="sr-only"
						>{' '}{m.link_opens_new_tab()}</span
					></a
				>{m.admin_lookup_no_key_post()}
			</small>
		{/if}
		{#if data.lookupEnabled && groupMode === 'new'}
			<ArtistLookupPanel
				lookup={sharedLookup}
				fileName={tiles.length > 1 ? (parentTile?.fileName ?? '') : ''}
				filled={sharedFilled}
				edited={sharedEdited}
				cleared={sharedCleared}
				{appliedArtist}
				artistSelected={artistTagged}
				{artistCleared}
				privateNotice={sharedSentPrivate && lookupSentFile(sharedLookup)}
				onclose={() => closeSharedLookup()}
				onretry={() => parentTile && startLookup(parentTile.key)}
				oncancel={() => {
					if (parentTile) cancelLookup(parentTile.key);
					// Cancel destroys itself; land back on the control that started it.
					focusLookupOrigin();
				}}
				onuseartist={useLookupArtist}
				onaddnew={openLookupDialog}
				onaddvariant={addAsVariant}
				share={parentTile?.share ?? null}
				onshare={shareNewArtist}
				onimport={importArtist}
				onaddperson={openPersonDialog}
				identityWaiting={parentTile?.identityWaiting ?? false}
				onaskagain={async () => {
					if (parentTile) await askTileIdentity(parentTile.key);
				}}
			/>
		{/if}
	</fieldset>

	<!-- Added as variants of an existing piece (picked here, or fixed by a
	     linked entry), every file shows under that piece's collection on the
	     public site. A new set gives its parent this collection too, so it needs
	     no note. Outside the label so it stays out of the select's name. -->
	<div class="field">
		<label>
			<span>{m.admin_field_collection()}</span>
			<select
				class="input"
				name="collectionId"
				aria-describedby={groupMode === 'existing' ? 'collection-variant-hint' : undefined}
			>
				<option value="">{m.admin_upload_no_collection()}</option>
				{#each data.collections as collection}
					<option value={collection.id}>{collection.name}</option>
				{/each}
			</select>
		</label>
		{#if groupMode === 'existing'}
			<small class="hint" id="collection-variant-hint">{m.admin_collection_variant_hint()}</small>
		{/if}
	</div>

	<!-- Tags takes a full-width row of its own so the "Suggest tags" pill sits
	     beside the input and the accepted tags are readable without truncation.
	     The control draws the existing-tags hint under the field, as this form
	     did before it. -->
	<TagSuggestions
		bind:value={tagsValue}
		bind:rating={suggestedRating}
		bind:sourceDescribedBy
		sourceUrl={sourcePostUrl}
		existingTags={data.tags.map((t) => t.name)}
		placeholder={m.admin_upload_tags_placeholder()}
		multiTile={tiles.length > 1}
	/>

	{#if data.characters.length > 0}
		<div class="field">
			<span class="field-label">{m.gallery_featured_characters()}</span>
			<div class="character-chips">
				{#each data.characters as char}
					<label class="chip">
						<input type="checkbox" name="char-{char.id}" checked={prefillCharacters.has(char.id)} onchange={(e) => {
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
			<input type="hidden" name="characters" value={[...prefillCharacters].join(',')} />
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
				// lowers. Read off the event rather than the bound value, which this
				// handler may run before.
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

	<!-- One checkbox, two ratings beside it: FuzzySearch's from the artist lookup
	     (SONA-156) and entail.dev's from the tag suggestion (SONA-220). Neither
	     ever ticks it; both sit outside the label so a screen reader doesn't read
	     a classifier's guess as part of the checkbox's own name. -->
	<div class="tag-check-row">
		<label class="checkbox-label">
			<input
				type="checkbox"
				name="nsfw"
				bind:checked={nsfw}
				bind:this={nsfwInput}
				aria-describedby={nsfwDescribedBy}
			/>
			<span
				>{m.admin_field_mark_nsfw()}{#if tiles.length > 1}<span class="sr-only"
						>{m.admin_lookup_nsfw_for_parent()}</span
					>{/if}</span
			>
		</label>
		<!-- Never checked by a lookup: the rating is what the sites said, and the
		     call about this gallery stays the operator's. -->
		{#if sharedRatingTag}
			<span class="rating-tag" id="shared-rating-tag">{sharedRatingTag}</span>
		{/if}
		<TagRatingNote rating={suggestedRating} id="tags-rating" bind:nsfw checkbox={nsfwInput} />
	</div>

	<label class="checkbox-label">
		<input type="checkbox" name="published" bind:checked={isPrivate} />
		<span>{m.admin_field_private()} <span class="checkbox-helper">{m.admin_field_private_hint()}</span></span>
	</label>

	<!-- Not for variants of an entry's piece: the reference sheet is a parent,
	     and these uploads only add variants to one. -->
	{#if data.ownerCharacter && !linkedPiece}
		<label class="checkbox-label">
			<input type="checkbox" name="useAsReference" />
			<span>{m.admin_image_reference_set({ name: data.ownerCharacter.name })}{#if data.ownerCharacter.hasReference} <span class="checkbox-helper">{m.admin_image_reference_replaces()}</span>{/if}</span>
		</label>
	{/if}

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
			placeholder={m.admin_upload_source_placeholder()}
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
		<a href={cancelHref} class="btn btn-secondary">{m.admin_cancel()}</a>
		<button type="submit" class="btn btn-primary" disabled={!allUploaded || isUploading || saving}>
			{#if saving}<Loader2 size={16} class="spin" /> {m.admin_saving()}{:else}{m.admin_upload_submit()}{/if}
		</button>
	</div>
</form>
{/if}

{#if showNewArtist}
	<NewArtistDialog
		registryEnabled={data.registryEnabled}
		initialName={artistSeed?.handle ?? ''}
		initialSocials={artistSeed?.person
			? artistSeed.person.prefill
			: artistSeed && artistSeed.linkable
				? {
						[seedColumn(artistSeed.site)]: profileUrlFor(artistSeed.site, artistSeed.handle) ?? ''
					}
				: undefined}
		prefillSource={artistSeed?.person ? 'refurrer' : artistSeed ? 'lookup' : undefined}
		prefillSite={artistSeed?.person
			? filledSites(artistSeed.person.prefill)
			: artistSeed && artistSeed.linkable
				? siteLabel(artistSeed.site)
				: ''}
		refurrerPerson={artistSeed?.person ?? null}
		oncreated={onArtistCreated}
		oncancel={() => { showNewArtist = false; artistSeed = null; }}
	/>
{/if}

{#if sourceClash}
	<!-- From an entry the piece's group is the entry's, so it can't be moved
	     under another piece here. -->
	<SourceClashDialog
		refusal={sourceClash}
		variant={prefill ? null : 'add'}
		onvariant={(piece) => {
			asks.cancel({ focus: false });
			void addAsVariant(piece);
		}}
		onconfirm={asks.confirm}
		oncancel={() => asks.cancel()}
	/>
{/if}
{#if unhideNames}
	<UnhideArtistDialog names={unhideNames} onconfirm={asks.confirm} oncancel={() => asks.cancel()} />
{/if}

<style>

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
	/* A refusal from an entry carries an icon and links back. */
	.error:has(:global(svg)) { display: flex; gap: 8px; align-items: flex-start; max-width: 800px; }
	.error :global(svg) { flex: none; margin-top: 2px; }
	.error a { color: inherit; text-decoration: underline; }

	/* "From your commission": where the prefill came from, and what it filled. */
	.from-note,
	.notice {
		display: flex; align-items: flex-start; gap: 10px; max-width: 800px;
		background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-s);
		padding: 12px 16px; margin-bottom: 20px;
	}
	.from-note p,
	.notice p { margin: 0; font-size: 13px; line-height: 1.55; min-width: 0; overflow-wrap: anywhere; }
	.from-note a,
	.notice a { color: var(--foreground); text-decoration: underline; }
	.from-note .ico { color: var(--primary-text); display: inline-flex; padding-top: 2px; }
	.from-note p { max-width: 68ch; text-wrap: pretty; }
	.field-value { font-size: 14px; overflow-wrap: anywhere; }
	.back-to-entry { font-size: 14px; color: var(--foreground); text-decoration: underline; }

	.upload-form {
		display: flex;
		flex-direction: column;
		gap: 20px;
		max-width: 800px;
		/* The NSFW row's wrapping is about this column's width, not the window's
		   (SONA-220). Safe to contain: the width comes from the page and the
		   max-width above, never from the content, and the new-artist dialog with
		   its fixed overlay is mounted outside this form. */
		container-type: inline-size;
		container-name: admin-form;
	}

	.upload-form h2 {
		font-size: 18px;
	}

	.dropzone {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 8px;
		padding: 48px;
		border: 2px dashed var(--border);
		border-radius: var(--radius-s);
		text-align: center;
		color: var(--muted-foreground);
		font-size: 14px;
		cursor: pointer;
		transition: border-color 0.15s, background-color 0.15s;
	}

	.dropzone:hover {
		border-color: var(--primary-text);
		background-color: color-mix(in srgb, var(--primary) 5%, transparent);
	}

	/* Highlight while a file is dragged over the zone (SONA-216) — :global
	   because the drop attachment sets the class imperatively, so Svelte can't
	   see it in the markup. Same treatment as the VR and sticker zones. */
	.dropzone:global(.drag-over) {
		border-color: var(--primary-text);
		background-color: color-mix(in srgb, var(--primary) 5%, transparent);
	}

	/* No pointer-events: none — the attachment has to receive dragover/drop to
	   preventDefault, or a drop while the save is in flight navigates away from
	   the form. The zone only shows this state when every tile was removed
	   after submitting; it still refuses the drop either way. */
	.dropzone.disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}

	/* Keeping pointer events also keeps :hover alive, so hold the resting look
	   while the zone is busy rather than inviting a click it won't take. */
	.dropzone.disabled:hover {
		border-color: var(--border);
		background-color: transparent;
	}

	.tile-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
		gap: 12px;
		/* A transparent resting border reserves the space the drag-over highlight
		   paints into, so dragging over the grid doesn't shift the tiles. */
		border: 2px dashed transparent;
		border-radius: var(--radius-s);
		transition: border-color 0.15s, background-color 0.15s;
	}

	.tile-grid:global(.drag-over) {
		border-color: var(--primary-text);
		background-color: color-mix(in srgb, var(--primary) 5%, transparent);
	}

	/* While the whole grid is the drop target, the add tile's own dashed border
	   sits 12px inside the grid's and reads as a second, competing zone. */
	.tile-grid:global(.drag-over) .tile-add {
		border-color: transparent;
	}

	.tile {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 10px;
		border: 1px solid var(--border);
		border-radius: var(--radius-s);
		background: var(--card);
	}

	.tile-parent {
		border-color: var(--primary-text);
	}

	.tile-error {
		border-color: var(--destructive);
	}

	/* The two error bands are tinted differently (a placeholder tile mixes in
	   --destructive, an image tile keeps the black band for contrast over
	   artwork), so give both the same destructive edge to read as one treatment. */
	.tile-error .tile-status {
		border-top: 2px solid var(--destructive);
	}

	.tile-preview {
		position: relative;
		aspect-ratio: 1;
		border-radius: var(--radius-xs);
		overflow: hidden;
		background: var(--secondary);
	}

	/* A placeholder tile has no picture for the band to sit over, and its error
	   line runs to four lines in ja — as an overlay the band covered the icon.
	   Stack the two in normal flow instead, so the band takes the height it needs
	   and the icon keeps what's left. Scoped by :has() so an <img> tile is
	   untouched: there the band still floats over the picture. */
	.tile-preview:has(.tile-placeholder) {
		display: flex;
		flex-direction: column;
	}

	/* The band is also tinted toward --destructive here so the failure reads
	   without parsing the text. Only here: the backdrop is the known tile
	   surface, where white on this mix measures 6.3:1 to 7.4:1 across the six
	   themes. Over an image preview the backdrop is the artwork, and on a white
	   one the same mix falls to 4.2:1 — under AA, and worse than the plain black
	   band's 5.7:1 — so image tiles keep the black band. */
	.tile-preview:has(.tile-placeholder) .tile-status {
		position: static;
		margin-top: auto;
		background: color-mix(in srgb, var(--destructive) 55%, rgba(0, 0, 0, 0.6));
	}

	.tile-preview img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	/* Stand-in for a refused file, which gets no object URL to preview. Takes the
	   height the band above leaves rather than the whole preview box. */
	.tile-placeholder {
		display: flex;
		flex: 1;
		min-height: 0;
		align-items: center;
		justify-content: center;
		width: 100%;
		color: var(--muted-foreground);
	}

	.tile-status {
		position: absolute;
		bottom: 0;
		left: 0;
		right: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 6px;
		padding: 4px;
		background: rgba(0, 0, 0, 0.6);
		color: white;
		font-size: 11px;
	}

	/* Error text wraps to several lines in a narrow tile; even it out rather than
	   leaving a one-word last line. */
	.error-text {
		text-wrap: pretty;
	}

	.tile-remove {
		position: absolute;
		top: 6px;
		right: 6px;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 24px;
		height: 24px;
		border: none;
		border-radius: var(--radius-pill);
		background: rgba(0, 0, 0, 0.6);
		color: white;
		cursor: pointer;
	}

	.tile-remove:hover {
		background: var(--destructive);
		color: var(--destructive-foreground);
	}

	/* Not a .btn, and app.css has no bare button:focus-visible rule, so removing
	   a tile would land focus on the next Remove wearing only the user-agent
	   ring — over an arbitrary image, on a chip that is 60% black (2.4.7). The
	   offset puts the outline on the image itself, where no single colour clears
	   3:1 against every photo, so the box-shadow draws a second, near-white edge
	   inside it: one of the two always separates from what is behind it (1.4.11). */
	.tile-remove:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
		box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.9);
	}

	.tile-meta {
		font-size: 11px;
		color: var(--muted-foreground);
		word-break: break-all;
	}

	.tile-parent-pick,
	.tile-nsfw {
		display: flex;
		flex-direction: row !important;
		align-items: center;
		gap: 6px;
		font-size: 12px;
		color: var(--muted-foreground);
		cursor: pointer;
	}

	.tile-parent-pick input,
	.tile-nsfw input {
		width: 14px;
		height: 14px;
	}

	.tile-parent .tile-parent-pick {
		color: var(--primary-text);
		font-weight: 500;
	}

	.tile-label {
		font-size: 12px;
		padding: 6px 8px;
	}

	.tile-add {
		align-items: center;
		justify-content: center;
		gap: 6px;
		min-height: 160px;
		border-style: dashed;
		border-color: var(--input);
		background: none;
		color: var(--muted-foreground);
		font-size: 13px;
		font-family: var(--font-primary);
		cursor: pointer;
		transition: border-color 0.15s, color 0.15s;
	}

	.tile-add:hover {
		border-color: var(--primary-text);
		color: var(--primary-text);
	}

	/* Mirrors .dropzone.disabled — the other way into the picker has to read as
	   unavailable while the save is in flight, not just refuse the click. */
	.tile-add[aria-disabled='true'] {
		opacity: 0.55;
		cursor: not-allowed;
	}

	/* aria-disabled leaves the button hoverable, so undo exactly what :hover
	   above sets and hold the resting look. */
	.tile-add[aria-disabled='true']:hover {
		border-color: var(--input);
		color: var(--muted-foreground);
	}

	.group-section {
		gap: 10px;
	}

	.radio-label {
		display: flex;
		flex-direction: row !important;
		align-items: center;
		gap: 8px;
		font-size: 14px;
		cursor: pointer;
	}

	.radio-label input {
		width: 15px;
		height: 15px;
	}

	.dropzone-hint {
		font-size: 12px;
		color: var(--muted-foreground);
		word-break: break-all;
	}

	:global(.spin) {
		animation: spin 1s linear infinite;
	}

	@keyframes spin {
		from { transform: rotate(0deg); }
		to { transform: rotate(360deg); }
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

	.add-artist-btn {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		align-self: flex-start;
		padding: 6px 12px;
		border: 1px solid var(--input);
		border-radius: var(--radius-pill);
		background: none;
		color: var(--foreground);
		font-size: 13px;
		font-family: var(--font-primary);
		cursor: pointer;
		transition: border-color 0.15s, color 0.15s;
	}

	.add-artist-btn:hover {
		border-color: var(--primary-text);
		color: var(--primary-text);
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	/* Artist lookup (SONA-156) */
	.artist-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		align-items: center;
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

	/* Neither pill is a .btn, so app.css's focus ring doesn't reach them. */
	.lookup-pill:focus-visible,
	.tile-lookup:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}

	.hint-warn {
		color: var(--status-warn);
	}

	.tile-lookup {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		padding: 0;
		border: 0;
		background: none;
		color: var(--link);
		font-size: 12px;
		font-family: inherit;
		text-align: left;
		cursor: pointer;
	}

	.tile-result,
	.tile-lookup-failed,
	.tile-lookup-reason {
		font-size: 12px;
		color: var(--muted-foreground);
		margin: 0;
		line-height: 1.4;
	}

	.tile-result-warn,
	.tile-lookup-failed {
		color: var(--status-warn);
	}

	/* What was not searched, under what was found: a small gap so it does not
	   read as the match line's metadata. */
	.tile-lookup-partial {
		margin-top: 4px;
	}

	.tile-post-link,
	.tile-settings-link {
		font-size: 12px;
		color: var(--link);
	}

	.tile-private-notice {
		font-size: 12px;
		color: var(--status-warn);
		margin: 0;
		line-height: 1.4;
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

	/* The rating never changes the checkbox — it reports what the sites said and
	   sits beside it. The row wraps a pill to its own line when it no longer
	   fits. The shared row is a `.tag-check-row` and takes the same shape from
	   app.css; the tile is not, and keeps its own. */
	.tile-nsfw-row {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
		/* A grid child's default min-width is its content, so a long pill would
		   push the tile — and the document — wider than the viewport. */
		min-width: 0;
	}

	/* The pill itself, and how the shared row shares its width with it, are
	   global — the tiles hold the same pill. See `.rating-tag` in app.css. */

	/* One exception to that. The tile is about 170px wide, and break-word does
	   not shrink an item's min-content width, so a rating naming four sites
	   pushed the tile — and the document — wider than a phone's viewport. Only
	   here: `anywhere` is what shatters a squeezed pill into one character per
	   line, and the shared row is wide enough never to need it. */
	.tile-nsfw-row .rating-tag {
		overflow-wrap: anywhere;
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

	.form-actions button:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	@media (max-width: 768px) {
		.page-header {
			display: none;
		}

		.dropzone {
			padding: 32px 16px;
		}

		.tile-grid {
			grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
		}

		.form-actions {
			flex-direction: column-reverse;
		}
	}
</style>
