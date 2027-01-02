<script lang="ts">
	import { APP_NAME, GALLERY_VIEW_STORAGE_KEY } from '$lib/config';
	import { goto } from '$app/navigation';
	import { tick } from 'svelte';
	import { page } from '$app/stores';
	import { page as pageState } from '$app/state';
	import { Search, ChevronDown, LayoutGrid, List, ImageOff, ArrowRight, X } from 'lucide-svelte';
	import ArtworkCard from '$lib/components/ArtworkCard.svelte';
	import FursuitPhotoCard from '$lib/components/FursuitPhotoCard.svelte';
	import GalleryTabs from '$lib/components/GalleryTabs.svelte';
	import Meta from '$lib/components/Meta.svelte';
	import { formatDate, cdnImage, rawFallback } from '$lib';
	import { clearFiltersHref, galleryContextQuery, galleryPageHref, showAllContentHref } from '$lib/gallery';
	import { focusFirstVisible } from '$lib/focus-first-visible';
	import * as m from '$lib/paraglide/messages';
	import { galleryStatus } from '$lib/result-status';

	let { data } = $props();

	// Card links carry the grid's filters and explicit sort, so the detail
	// page's previous/next follow this grid's order (SONA-179).
	const detailQuery = $derived(galleryContextQuery(data.filters, pageState.url.searchParams.get('sort')));

	const isFursuit = $derived(data.view === 'fursuit');

	// Client-side pagination over the loaded fursuit photos.
	const FURSUIT_PER_PAGE = 12;
	let fursuitPage = $state(1);
	const fursuitTotalPages = $derived(Math.ceil(data.fursuitPhotos.length / FURSUIT_PER_PAGE));
	const pagedFursuit = $derived(
		data.fursuitPhotos.slice((fursuitPage - 1) * FURSUIT_PER_PAGE, fursuitPage * FURSUIT_PER_PAGE)
	);
	// Reset to page 1 whenever the loaded set changes (filters / navigation).
	$effect(() => {
		data.fursuitPhotos;
		fursuitPage = 1;
	});

	// What the status region reads out; see $lib/result-status.
	const resultStatus = $derived(
		isFursuit
			? galleryStatus({
					view: 'fursuit',
					count: data.fursuitPhotos.length,
					...data.fursuitFilters,
					degraded: data.degraded
				})
			: galleryStatus({ view: 'artwork', count: data.total, ...data.filters, degraded: data.degraded })
	);

	// Pagination links keep the active search, filters, and sort.
	const pageHref = (p: number) => galleryPageHref(pageState.url.pathname, pageState.url.searchParams, p);

	// The empty grid's way back when the Content filter emptied it.
	const showAllHref = $derived(showAllContentHref(pageState.url.pathname, pageState.url.searchParams, data.degraded, data.total, data.totalWithoutRating));

	// A set filter reads as set (SONA-257): its control goes semibold with an
	// accent caret, and "Clear filters" shows on the count line while any
	// filter or the search is set. Sort always has a value, so it never counts.
	const filterSet = $derived({
		tag: data.filters.tag !== '',
		artist: data.filters.artist !== '',
		character: data.filters.character !== '',
		rating: data.filters.rating !== ''
	});
	const anyFilterSet = $derived(
		data.filters.search !== '' || Object.values(filterSet).some(Boolean)
	);
	// The Fursuit Photos view marks and clears its own two filters the same way.
	const fursuitSet = $derived({
		photographer: data.fursuitFilters.photographer !== '',
		event: data.fursuitFilters.event !== ''
	});
	const showClear = $derived(isFursuit ? fursuitSet.photographer || fursuitSet.event : anyFilterSet);
	const clearHref = $derived(
		clearFiltersHref(pageState.url.pathname, pageState.url.searchParams, isFursuit ? 'fursuit' : 'artwork')
	);

	// Clear filters unmounts itself, and SvelteKit then sends focus to the
	// body (WCAG 2.4.3). With JS, clear in place and move focus to the first
	// control, which stays mounted. A phone hides the Fursuit selects, so focus
	// then goes to the count line instead. The href still works without JS, and
	// a modified click still opens a new tab.
	let searchInput = $state<HTMLInputElement>();
	let photographerSelect = $state<HTMLSelectElement>();
	let countLine = $state<HTMLParagraphElement>();
	async function clearFilters(e: MouseEvent) {
		if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		const target = isFursuit ? photographerSelect : searchInput;
		await goto(clearHref, { replaceState: true, noScroll: true, keepFocus: true });
		await tick();
		focusFirstVisible(target, countLine);
	}

	const siteName = data.settings?.siteName ?? APP_NAME;
	const metaTitle = m.gallery_meta_title({ siteName });
	const metaDescription = m.gallery_meta_description({ count: data.total, siteName });

	let view = $state<'grid' | 'list'>(
		(typeof window !== 'undefined' && localStorage.getItem(GALLERY_VIEW_STORAGE_KEY) as 'grid' | 'list') || 'grid'
	);

	$effect(() => {
		localStorage.setItem(GALLERY_VIEW_STORAGE_KEY, view);
	});

	function updateFilter(key: string, value: string) {
		const params = new URLSearchParams($page.url.searchParams);
		if (value) {
			params.set(key, value);
		} else {
			params.delete(key);
		}
		params.delete('page');
		// A filter change re-runs the load in place; it is not a new page. Without
		// noScroll and keepFocus, SvelteKit treats it like one: it scrolls to the
		// top and moves focus to the body, which reads as a full reload.
		goto(`?${params.toString()}`, { replaceState: true, noScroll: true, keepFocus: true });
	}

	// Artist filter as a type-to-filter combobox. A native <select> only does
	// first-letter typeahead and never narrows its options, so with 80+ artists
	// typing felt broken ("non-matching artists still show up"). This filters the
	// list by case-insensitive substring on the artist name.
	let artistQuery = $state(data.filters.artist);
	let artistOpen = $state(false);
	let artistBox = $state<HTMLDivElement>();
	// Keyboard-active option: 0 is "All Artists", i is artistMatches[i - 1],
	// -1 is none. Arrow keys move it, Enter picks it.
	let artistActive = $state(-1);

	// Every way the menu closes (pick, Escape, outside click) drops the active option.
	$effect(() => {
		if (!artistOpen) artistActive = -1;
	});

	// Keep the keyboard-active option scrolled into the 260px listbox. Only the
	// arrow keys call this, so a pointer-driven change never scrolls the row
	// out from under the pointer.
	async function scrollArtistActiveIntoView() {
		await tick();
		document.getElementById(`artist-combobox-opt-${artistActive}`)?.scrollIntoView({ block: 'nearest' });
	}

	// Last pointer position over the list. Keyboard scrolling slides a new row
	// under a pointer that hasn't moved, and the browser still fires mouse
	// events for it; only a real change in coordinates moves the active option.
	let artistPointerX = -1;
	let artistPointerY = -1;
	function artistPointerMove(e: PointerEvent, index: number) {
		if (e.clientX === artistPointerX && e.clientY === artistPointerY) return;
		artistPointerX = e.clientX;
		artistPointerY = e.clientY;
		artistActive = index;
	}

	// Keep the input text in sync with the active filter after navigation, but
	// never clobber what the user is typing while the menu is open.
	$effect(() => {
		const active = data.filters.artist;
		if (!artistOpen) artistQuery = active;
	});

	// Match on the current name OR any former name, so an old handle still finds
	// the artist in the combobox.
	const artistMatches = $derived(
		data.artists.filter((a) => {
			const q = artistQuery.toLowerCase();
			return (
				a.name.toLowerCase().includes(q) ||
				(a.formerly ?? []).some((f) => f.toLowerCase().includes(q))
			);
		})
	);

	function selectArtist(name: string) {
		artistOpen = false;
		artistQuery = name;
		updateFilter('artist', name);
	}

	// Close the menu when clicking outside of it.
	$effect(() => {
		if (!artistOpen) return;
		function onPointerDown(e: PointerEvent) {
			if (artistBox && !artistBox.contains(e.target as Node)) artistOpen = false;
		}
		document.addEventListener('pointerdown', onPointerDown);
		return () => document.removeEventListener('pointerdown', onPointerDown);
	});
</script>

<Meta
	title={metaTitle}
	description={metaDescription}
	url={`${pageState.url.origin}${pageState.url.pathname}`}
	image={data.images.find((i) => !i.nsfw)?.imageUrl ?? null}
	{siteName}
/>

<div class="container gallery-page">
	<div class="page-header">
		<h1>{m.gallery_title()}</h1>
	</div>

	<!-- Filter changes keep focus on the control, so this live region is how a
	     screen reader hears that the results changed. It names the filters and
	     the sort too, so a change that keeps the count still changes the text. -->
	<p class="sr-only" role="status">{resultStatus}</p>

	<GalleryTabs
		current={isFursuit ? 'fursuit' : 'artwork'}
		fursuitEnabled={data.fursuitEnabled}
		stickersEnabled={data.stickersEnabled}
		vrEnabled={data.vrEnabled}
		galleryParams={pageState.url.searchParams}
	/>

	<!-- Under the bar, not in the header: the header is the h1 alone on all
	     three pages, so a second line that wraps cannot move the bar. -->
	<div class="count-row">
		<p class="count" tabindex="-1" bind:this={countLine}>
			{isFursuit ? m.gallery_count_fursuit({ count: data.fursuitPhotos.length }) : m.gallery_count_artwork({ count: data.total })}
		</p>
		{#if showClear}
			<!-- The stickers page's "Clear filters" control, as a link: it keeps
			     the sort and the view and drops the filters, the same way with or
			     without JS. -->
			<a class="ghost-btn" href={clearHref} data-sveltekit-noscroll data-sveltekit-replacestate onclick={clearFilters}>
				<X size={16} aria-hidden="true" />
				{m.gallery_clear_filters()}
			</a>
		{/if}
	</div>

	{#if isFursuit}
		{#if data.fursuitPhotographers.length > 0 || data.fursuitEvents.length > 0}
			<div class="filters">
				<div class="select-wrapper">
					<select
						bind:this={photographerSelect}
						class="input filter-select"
						class:input-active={fursuitSet.photographer}
						aria-label={m.gallery_filter_photographer()}
						value={data.fursuitFilters.photographer}
						onchange={(e) => updateFilter('photographer', e.currentTarget.value)}
					>
						<option value="">{m.gallery_all_photographers()}</option>
						{#each data.fursuitPhotographers as p}
							<option value={p}>{p}</option>
						{/each}
					</select>
				</div>
				<div class="select-wrapper">
					<select
						class="input filter-select"
						class:input-active={fursuitSet.event}
						aria-label={m.gallery_filter_event()}
						value={data.fursuitFilters.event}
						onchange={(e) => updateFilter('event', e.currentTarget.value)}
					>
						<option value="">{m.gallery_all_events()}</option>
						{#each data.fursuitEvents as ev}
							<option value={ev}>{ev}</option>
						{/each}
					</select>
				</div>
			</div>
		{/if}

		{#if data.fursuitPhotos.length > 0}
			{#if data.fursuitCapped}
				<p class="fursuit-cap">{m.gallery_fursuit_capped()}</p>
			{/if}
			<div class="grid">
				{#each pagedFursuit as photo (photo.id)}
					<FursuitPhotoCard {photo} />
				{/each}
			</div>
			{#if fursuitTotalPages > 1}
				<nav class="pagination">
					<button class="btn btn-secondary" disabled={fursuitPage === 1} onclick={() => (fursuitPage -= 1)}>{m.gallery_previous()}</button>
					{#each Array.from({ length: fursuitTotalPages }, (_, i) => i + 1) as p}
						<button class="page-link" class:active={p === fursuitPage} onclick={() => (fursuitPage = p)}>{p}</button>
					{/each}
					<button class="btn btn-secondary" disabled={fursuitPage === fursuitTotalPages} onclick={() => (fursuitPage += 1)}>{m.gallery_next()}</button>
				</nav>
			{/if}
			<p class="fursuit-note">
				{m.gallery_fursuit_note()}
			</p>
		{:else}
			<div class="fursuit-empty">
				<ImageOff size={40} aria-hidden="true" />
				<p class="empty-title">{m.gallery_fursuit_empty_title()}</p>
				<p class="empty-sub">{m.gallery_fursuit_empty_sub()}</p>
			</div>
		{/if}
	{:else}
	{#if data.formerName}
		<div class="aka-pointer">
			<div class="txt">
				<span class="cmt">{m.gallery_aka_formerly()}</span> {m.gallery_aka_pointer({ old: data.formerName.searched, current: data.formerName.current })}
			</div>
			<div class="spacer"></div>
			<a class="go" href="/gallery?artist={encodeURIComponent(data.formerName.current)}">
				{m.gallery_aka_view({ current: data.formerName.current })}
				<ArrowRight size={13} />
			</a>
		</div>
	{/if}
	<!-- Two rows at desktop widths (SONA-257): the search box and the view
	     toggle, then the selects in an even grid. On a phone both wrappers
	     step aside (display: contents) and the single-row rules apply. -->
	<div class="filters artwork-filters">
		<div class="filters-top">
			<div class="search-wrapper">
				<Search size={16} class="search-icon" aria-hidden="true" />
				<input
					bind:this={searchInput}
					type="search"
					class="input search input-no-zoom-mobile"
					placeholder={m.gallery_search_placeholder()}
					aria-label={m.gallery_filter_search()}
					value={data.filters.search}
					onchange={(e) => updateFilter('q', e.currentTarget.value)}
				/>
			</div>
			<div class="view-toggle">
				<button class="view-btn" class:active={view === 'grid'} aria-pressed={view === 'grid'} onclick={() => (view = 'grid')} aria-label={m.gallery_grid_view()}><LayoutGrid size={18} /></button>
				<button class="view-btn" class:active={view === 'list'} aria-pressed={view === 'list'} onclick={() => (view = 'list')} aria-label={m.gallery_list_view()}><List size={18} /></button>
			</div>
		</div>
		<div class="filters-selects">
			<div class="select-wrapper">
				<select
					class="input filter-select"
					class:input-active={filterSet.tag}
					aria-label={m.gallery_filter_tag()}
					value={data.filters.tag}
					onchange={(e) => updateFilter('tag', e.currentTarget.value)}
				>
					<option value="">{m.gallery_all_tags()}</option>
					{#each data.tags as tag}
						<option value={tag.name}>{tag.name}</option>
					{/each}
				</select>
			</div>
			<div
				class="select-wrapper combobox"
				class:is-active={filterSet.artist}
				bind:this={artistBox}
				onfocusout={(e) => {
					// Tab away closes the list. A pointer press on an option can blur the
					// input with no relatedTarget (Safari doesn't focus buttons), so only
					// close when focus lands outside; outside clicks close via pointerdown.
					if (e.relatedTarget && !artistBox?.contains(e.relatedTarget as Node)) artistOpen = false;
				}}
			>
				<input
					type="text"
					class="input filter-select combobox-input"
					class:input-active={filterSet.artist}
					placeholder={m.gallery_all_artists()}
					aria-label={m.gallery_filter_artist()}
					bind:value={artistQuery}
					onfocus={() => (artistOpen = true)}
					onclick={() => (artistOpen = true)}
					oninput={() => {
						artistOpen = true;
						artistActive = -1;
					}}
					onkeydown={(e) => {
						// While an IME is composing (CJK input), Enter confirms the conversion
						// and the arrows move through candidates; none of it is meant for the
						// list. keyCode 229 is the legacy signal some engines still send.
						if (e.isComposing || e.keyCode === 229) return;
						if (e.key === 'ArrowDown') {
							e.preventDefault();
							artistOpen = true;
							artistActive = Math.min(artistActive + 1, artistMatches.length);
							scrollArtistActiveIntoView();
						} else if (e.key === 'ArrowUp') {
							if (!artistOpen) return;
							e.preventDefault();
							artistActive = Math.max(artistActive - 1, 0);
							scrollArtistActiveIntoView();
						} else if (e.key === 'Escape') {
							artistOpen = false;
							artistQuery = data.filters.artist;
						} else if (e.key === 'Enter') {
							e.preventDefault();
							// Pick the keyboard-active option; with none, fall back to the first
							// match. With the menu closed, Enter does nothing.
							if (!artistOpen) return;
							if (artistActive >= 0) {
								// The match list can shrink under a stale index; then do nothing.
								const pick = artistActive === 0 ? '' : artistMatches[artistActive - 1]?.name;
								if (pick !== undefined) selectArtist(pick);
							} else if (artistMatches.length) {
								selectArtist(artistMatches[0].name);
							}
						}
					}}
					role="combobox"
					aria-expanded={artistOpen}
					aria-controls="artist-combobox-list"
					aria-autocomplete="list"
					aria-activedescendant={artistOpen && artistActive >= 0 ? `artist-combobox-opt-${artistActive}` : undefined}
					autocomplete="off"
				/>
				<ChevronDown size={16} class="select-chevron" aria-hidden="true" />
				{#if artistOpen}
					<!-- tabindex=-1: once the list overflows, a scroll container with no
					     focusable children becomes a Tab stop in Chromium and Firefox; that
					     would strand focus inside the wrapper with the key handlers unreachable.
					     The pointerdown preventDefault keeps a press on the list (padding, empty
					     row, or an option) from taking focus off the input; clicks still fire. -->
					<ul
						class="combobox-list"
						id="artist-combobox-list"
						role="listbox"
						aria-label={m.gallery_filter_artist()}
						tabindex="-1"
						onpointerdown={(e) => e.preventDefault()}
					>
						<li role="presentation">
							<button
								type="button"
								id="artist-combobox-opt-0"
								tabindex="-1"
								class="combobox-option"
								class:selected={!data.filters.artist}
								class:active={artistActive === 0}
								role="option"
								aria-selected={artistActive === 0}
								aria-current={!data.filters.artist ? 'true' : undefined}
								onpointermove={(e) => artistPointerMove(e, 0)}
								onclick={() => selectArtist('')}
							>{m.gallery_all_artists()}</button>
						</li>
						{#each artistMatches as artist, i}
							<li role="presentation">
								<button
									type="button"
									id={`artist-combobox-opt-${i + 1}`}
									tabindex="-1"
									class="combobox-option"
									class:selected={artist.name === data.filters.artist}
									class:active={i + 1 === artistActive}
									role="option"
									aria-selected={i + 1 === artistActive}
									aria-current={artist.name === data.filters.artist ? 'true' : undefined}
									onpointermove={(e) => artistPointerMove(e, i + 1)}
									onclick={() => selectArtist(artist.name)}
								>{artist.name}{#if artist.formerly?.length}<span class="combobox-former">· {m.gallery_aka_formerly()} {artist.formerly.join(', ')}</span>{/if}</button>
							</li>
						{:else}
							<li role="option" aria-disabled="true" aria-selected="false" class="combobox-empty">{m.gallery_filter_no_artists()}</li>
						{/each}
					</ul>
				{/if}
			</div>
			<div class="select-wrapper">
				<select
					class="input filter-select"
					class:input-active={filterSet.character}
					aria-label={m.gallery_filter_character()}
					value={data.filters.character}
					onchange={(e) => updateFilter('character', e.currentTarget.value)}
				>
					<option value="">{m.gallery_all_characters()}</option>
					{#each data.characters as character}
						<option value={character.name}>{character.name}</option>
					{/each}
				</select>
			</div>
			<div class="select-wrapper content-filter">
				<select
					class="input filter-select input-no-zoom-mobile"
					class:input-active={filterSet.rating}
					aria-label={m.gallery_filter_rating()}
					value={data.filters.rating}
					onchange={(e) => updateFilter('rating', e.currentTarget.value)}
				>
					<option value="">{m.gallery_rating_all()}</option>
					<option value="sfw">{m.gallery_rating_sfw()}</option>
					<option value="nsfw">{m.gallery_rating_nsfw()}</option>
				</select>
			</div>
			<div class="select-wrapper">
				<select
					class="input filter-select"
					aria-label={m.gallery_filter_sort()}
					value={data.filters.sort}
					onchange={(e) => updateFilter('sort', e.currentTarget.value)}
				>
					<option value="newest">{m.gallery_sort_newest()}</option>
					<option value="oldest">{m.gallery_sort_oldest()}</option>
					<option value="commissioned-newest">{m.gallery_sort_commissioned_newest()}</option>
					<option value="commissioned-oldest">{m.gallery_sort_commissioned_oldest()}</option>
				</select>
			</div>
		</div>
	</div>

	<div class={view === 'grid' ? 'grid' : 'list'}>
		<!-- Keyed, so a card that survives a filter change keeps its element (and
		     its NSFW reveal) instead of the slot swapping in another image. -->
		{#each data.images as image (image.id)}
			{#if view === 'grid'}
				<ArtworkCard
					slug={image.slug}
					title={image.title}
					artistName={image.artistName || m.common_unknown()}
					imageUrl={image.thumbnailUrl || image.imageUrl}
					tag={image.tag}
					nsfw={image.nsfw}
					headingLevel="h2"
					href="/gallery/{image.slug}{detailQuery}"
					width={image.width}
					height={image.height}
					mobileColumns={2}
				/>
			{:else}
				<a href="/gallery/{image.slug}{detailQuery}" class="list-item">
					<div class="list-thumb" class:nsfw-thumb={image.nsfw}>
						<img src={cdnImage(image.thumbnailUrl || image.imageUrl, 200)} alt={image.title} loading="lazy" use:rawFallback={image.thumbnailUrl || image.imageUrl} />
					</div>
					<div class="list-info">
						<h2 class="list-title">
							{image.title}
							{#if image.nsfw}<span class="nsfw-badge">NSFW</span>{/if}
						</h2>
						<p class="list-artist">{m.card_by_artist({ artistName: image.artistName || m.common_unknown() })}</p>
					</div>
					{#if image.tag}
						<span class="tag">{image.tag}</span>
					{/if}
					<span class="list-date">{image.commissionedAt ? formatDate(image.commissionedAt) : '—'}</span>
				</a>
			{/if}
		{:else}
			<p class="empty">
				{m.gallery_empty_artwork()}
				<!-- A timed-out load is empty too, but dropping the filter wouldn't help there. -->
				{#if showAllHref}
					<a href={showAllHref}>{m.gallery_empty_show_all()}</a>
				{/if}
			</p>
		{/each}
	</div>

	{#if data.totalPages > 1}
		<nav class="pagination">
			{#if data.page > 1}
				<a href={pageHref(data.page - 1)} class="btn btn-secondary">{m.gallery_previous()}</a>
			{/if}
			{#each Array.from({ length: data.totalPages }, (_, i) => i + 1) as p}
				<a
					href={pageHref(p)}
					class="page-link"
					class:active={p === data.page}
				>{p}</a>
			{/each}
			{#if data.page < data.totalPages}
				<a href={pageHref(data.page + 1)} class="btn btn-secondary">{m.gallery_next()}</a>
			{/if}
		</nav>
	{/if}
	{/if}
</div>

<style>
	.gallery-page {
		padding: 32px 24px;
	}

	.page-header {
		margin-bottom: 16px;
	}

	.page-header h1 {
		font-size: 28px;
	}

	/* The count, and "Clear filters" at its end while a filter is set. The
	   min-height and the button's negative margin keep the row one line tall
	   either way, so the grid doesn't move when the button comes or goes. */
	.count-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 4px 12px;
		min-height: 21px;
		margin-bottom: 16px;
	}

	.count {
		margin: 0;
		font-size: 14px;
		color: var(--muted-foreground);
	}

	/* The stickers page's ghost button (icon + label, no fill), here as a link. */
	.ghost-btn {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		background: none;
		border: none;
		font-family: var(--font-primary);
		font-size: 14px;
		font-weight: 500;
		color: var(--muted-foreground);
		cursor: pointer;
		padding: 6px 4px;
		margin: -6px 0;
		text-decoration: none;
		transition: color 0.15s;
	}

	.ghost-btn:hover {
		color: var(--foreground);
	}

	.fursuit-empty {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 8px;
		padding: 64px 24px;
		text-align: center;
		color: var(--muted-foreground);
	}

	.empty-title {
		font-size: 16px;
		color: var(--foreground);
	}

	.empty-sub {
		font-size: 13px;
		color: var(--muted-foreground);
	}

	.fursuit-note {
		margin-top: 24px;
		text-align: center;
		font-size: 12px;
		color: var(--muted-foreground);
	}

	.fursuit-cap {
		margin-bottom: 16px;
		font-size: 13px;
		color: var(--muted-foreground);
	}

	/* pagination buttons reuse .page-link (normally an <a>); reset button chrome */
	button.page-link {
		border: none;
		background: none;
		font: inherit;
		cursor: pointer;
	}

	button.page-link.active {
		background: var(--background);
		border: 1px solid var(--border);
	}

	.filters {
		display: flex;
		gap: 12px;
		margin-bottom: 24px;
		flex-wrap: wrap;
		align-items: center;
	}

	.search-wrapper {
		position: relative;
		flex: 1;
		min-width: 200px;
	}

	.search-wrapper :global(.search-icon) {
		position: absolute;
		left: 16px;
		top: 50%;
		transform: translateY(-50%);
		color: var(--muted-foreground);
		pointer-events: none;
	}

	.search {
		padding-left: 40px;
	}

	.select-wrapper {
		position: relative;
	}

	.select-wrapper :global(.select-chevron) {
		position: absolute;
		right: 16px;
		top: 50%;
		transform: translateY(-50%);
		color: var(--muted-foreground);
		pointer-events: none;
	}

	/* A set artist filter: its overlaid chevron takes the accent the selects'
	   --select-caret-active caret draws with. */
	.select-wrapper.is-active :global(.select-chevron) {
		color: var(--primary-text);
	}

	/* The artwork filter bar in two rows at desktop widths (SONA-257): search
	   and the view toggle, then the selects in even columns, so a select that
	   wraps lines up with the one above it. auto-fit, so the columns fill the
	   row when there is room for more than five. */
	@media (min-width: 769px) {
		.artwork-filters {
			flex-direction: column;
			flex-wrap: nowrap;
			align-items: stretch;
		}

		.filters-top {
			display: flex;
			gap: 12px;
			align-items: center;
		}

		.filters-selects {
			display: grid;
			grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
			align-items: start;
			gap: 12px;
		}

		.filters-selects .filter-select {
			width: 100%;
			min-width: 0;
		}
	}

	.filter-select {
		width: auto;
		min-width: 140px;
		padding-right: 42px;
		appearance: none;
	}

	/* These selects have no overlaid chevron of their own, they rely on the caret
	   app.css paints as a background-image. Forced colors drops that image, and
	   this scoped rule outranks the appearance:auto app.css hands back, so the
	   field would read as a plain text input. Take the native caret here instead.
	   The artist combobox is an input, not a select, and keeps its own chevron. */
	@media (forced-colors: active) {
		select.filter-select {
			appearance: auto;
			-webkit-appearance: auto;
			padding-right: 16px;
		}
	}

	/* Artist type-to-filter combobox */
	.combobox-input {
		cursor: text;
	}

	.combobox-list {
		position: absolute;
		top: calc(100% + 4px);
		left: 0;
		right: 0;
		z-index: 20;
		max-height: 260px;
		overflow-y: auto;
		margin: 0;
		padding: 4px;
		list-style: none;
		background: var(--background);
		border: 1px solid var(--border);
		border-radius: var(--radius-s);
		box-shadow: 0 4px 12px rgba(0, 0, 0, 0.08);
		scroll-padding-block: 4px;
	}

	.combobox-option {
		display: block;
		width: 100%;
		text-align: left;
		padding: 7px 9px;
		border: 1px solid transparent;
		background: none;
		border-radius: var(--radius-xs);
		font: inherit;
		color: var(--foreground);
		cursor: pointer;
	}

	/* Pointer movement and the arrow keys both drive artistActive, so only
	   .active is styled; a :hover rule would light a second row when a parked
	   pointer and the keyboard disagree. --secondary alone is too faint against
	   the list, so the border carries the indicator: --primary-text clears 3:1
	   in every theme, as in NewArtistDialog's .reg-results. */
	.combobox-option.active {
		border-color: var(--primary-text);
		background: var(--secondary);
	}

	/* The fill belongs to the active row; the current filter is bold only
	   (and carries aria-current, since aria-selected follows the active row). */
	.combobox-option.selected {
		font-weight: 600;
	}

	.combobox-empty {
		padding: 8px 10px;
		font-size: 13px;
		color: var(--muted-foreground);
	}

	/* Former name annotation in the combobox — quiet mono, like the credit line. */
	.combobox-former {
		margin-left: 6px;
		font-weight: 400;
		font-family: var(--font-primary);
		font-size: 12px;
		color: var(--muted-foreground);
	}

	/* --muted-foreground misses 4.5:1 on the active row's --secondary fill. */
	.combobox-option.active .combobox-former {
		color: var(--foreground);
	}

	/* AKA pointer — one quiet line when an old ?artist= name was redirected. A thin
	   ember accent rule on the left, not a glowing box; matches the design mock. */
	.aka-pointer {
		display: flex;
		align-items: center;
		gap: 14px;
		padding: 12px 16px;
		border: 1px solid var(--border);
		border-left: 2px solid var(--primary);
		border-radius: var(--radius-s);
		background: var(--card);
		margin-bottom: 24px;
	}

	.aka-pointer .txt {
		font-size: 14px;
		color: var(--foreground);
		line-height: 1.5;
	}

	.aka-pointer .cmt {
		font-family: var(--font-primary);
		font-size: 12px;
		color: var(--muted-foreground);
	}

	.aka-pointer .spacer {
		flex: 1;
	}

	.aka-pointer .go {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		font-size: 13px;
		color: var(--muted-foreground);
		text-decoration: none;
		white-space: nowrap;
	}

	.aka-pointer .go:hover {
		color: var(--foreground);
	}

	.view-toggle {
		display: flex;
		gap: 4px;
		background: var(--secondary);
		border: 1px solid var(--input);
		border-radius: var(--radius-pill);
		padding: 4px;
	}

	.view-btn {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 32px;
		height: 32px;
		border-radius: var(--radius-pill);
		border: none;
		background: none;
		color: var(--muted-foreground);
		cursor: pointer;
		transition: background 0.15s, color 0.15s;
	}

	.view-btn.active {
		background: var(--background);
		color: var(--foreground);
	}

	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
		gap: 20px;
	}

	.list {
		display: flex;
		flex-direction: column;
		border: 1px solid var(--border);
		border-radius: var(--radius-s);
		overflow: hidden;
	}

	.list-item {
		display: flex;
		align-items: center;
		gap: 16px;
		padding: 12px 16px;
		border-bottom: 1px solid var(--border);
		text-decoration: none;
		color: inherit;
		transition: background 0.15s;
	}

	.list-item:last-child {
		border-bottom: none;
	}

	.list-item:hover {
		background: var(--card);
		text-decoration: none;
	}

	.list-thumb {
		width: 56px;
		height: 56px;
		border-radius: var(--radius-xs);
		overflow: hidden;
		background: var(--secondary);
		flex-shrink: 0;
	}

	.list-thumb img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.nsfw-thumb {
		position: relative;
	}

	.nsfw-thumb img {
		filter: blur(8px);
	}

	.nsfw-badge {
		font-size: 10px;
		font-weight: 600;
		font-family: var(--font-primary);
		color: var(--destructive);
		margin-left: 6px;
	}

	.list-info {
		flex: 1;
		min-width: 0;
	}

	.list-title {
		font-size: 14px;
		font-weight: 600;
	}

	.list-artist {
		font-size: 13px;
		color: var(--muted-foreground);
	}

	.list-date {
		font-size: 13px;
		color: var(--muted-foreground);
		white-space: nowrap;
	}

	.empty {
		color: var(--muted-foreground);
		font-size: 14px;
		grid-column: 1 / -1;
	}

	.empty a {
		color: var(--link);
		text-decoration: underline;
		text-underline-offset: 2px;
		margin-left: 4px;
	}

	.pagination {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 8px;
		margin-top: 40px;
	}

	.page-link {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 40px;
		height: 40px;
		border-radius: var(--radius-pill);
		font-size: 14px;
		color: var(--muted-foreground);
		text-decoration: none;
		transition: background 0.15s;
	}

	.page-link:hover {
		background: var(--secondary);
		text-decoration: none;
	}

	.page-link.active {
		background: var(--background);
		color: var(--foreground);
		border: 1px solid var(--border);
	}

	@media (max-width: 768px) {
		.gallery-page {
			padding: 20px 16px;
		}

		.page-header h1 {
			font-size: 24px;
		}

		.filters {
			gap: 8px;
		}

		/* On a phone the two row wrappers step aside, and search and the
		   Content select lay out as items of .filters, as before. */
		.filters-top,
		.filters-selects {
			display: contents;
		}

		.search-wrapper {
			min-width: 100%;
		}

		.select-wrapper {
			display: none;
		}

		/* The Content filter stays on a phone, on its own row under the search
		   box, so a shared ?rating= link shows the filter it applies. */
		.select-wrapper.content-filter {
			display: block;
			width: 100%;
		}

		.content-filter .filter-select {
			width: 100%;
		}

		.view-toggle {
			display: none;
		}

		.grid {
			grid-template-columns: repeat(2, 1fr);
			gap: 10px;
		}

		.list-item {
			gap: 10px;
			padding: 10px 12px;
		}

		.list-thumb {
			width: 44px;
			height: 44px;
		}

		.list-date {
			display: none;
		}

		.pagination {
			gap: 4px;
			margin-top: 24px;
		}

		.page-link {
			width: 34px;
			height: 34px;
			font-size: 13px;
		}
	}
</style>
