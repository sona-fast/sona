<script lang="ts">
	import { AlertTriangle, ExternalLink } from 'lucide-svelte';
	import { focusTrap } from '$lib/focus-trap';
	import * as m from '$lib/paraglide/messages';
	import type { SourceClashRefusal, SourceDuplicate } from '$lib/source-clash';

	// Asks before a save whose source link another piece already uses
	// (SONA-245). The server's 409 lists every such piece; each title opens that
	// piece's edit page in a new tab, so the owner can check it without losing
	// this form. "Keep editing" is the safe choice and takes focus; "Save anyway"
	// resubmits with confirmSourceClash=1.
	interface Props {
		refusal: SourceClashRefusal;
		/** The row button: 'add' on the upload page, 'make' on the edit page, or
		 * null where the piece can't become a variant (the form can't take a new
		 * parent, or the piece has variants of its own). */
		variant: 'add' | 'make' | null;
		/** Why there is no row button, shown under the list. */
		blockedLine?: string | null;
		onvariant: (piece: SourceDuplicate) => void;
		onconfirm: () => void;
		oncancel: () => void;
	}

	let { refusal, variant, blockedLine = null, onvariant, onconfirm, oncancel }: Props = $props();

	let keepEditing = $state<HTMLButtonElement>();
	$effect(() => {
		keepEditing?.focus();
	});

	const several = $derived(refusal.pieces.length > 1);
	const title = $derived(
		several
			? m.admin_source_clash_title_other({ count: refusal.pieces.length })
			: m.admin_source_clash_title_one()
	);
	const body = $derived.by(() => {
		if (variant === 'add') return several ? m.admin_source_clash_body_add_other() : m.admin_source_clash_body_add_one();
		if (variant === 'make') return several ? m.admin_source_clash_body_make_other() : m.admin_source_clash_body_make_one();
		return several ? m.admin_source_clash_body_fix_other() : m.admin_source_clash_body_fix_one();
	});

	/** The row's meta line, as separate parts so a narrow row breaks between
	 * them and never inside one. */
	function meta(piece: SourceDuplicate): string[] {
		const parts: string[] = [];
		if (piece.artistName) parts.push(piece.artistName);
		if (piece.width && piece.height) parts.push(m.admin_lookup_clash_dimensions({ width: piece.width, height: piece.height }));
		if (piece.variantCount) parts.push(m.admin_lookup_variants({ count: piece.variantCount }));
		if (piece.addedOn) parts.push(m.admin_source_clash_added({ date: piece.addedOn }));
		return parts;
	}
</script>

<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -- backdrop click-to-dismiss duplicates the Esc/Keep editing paths -->
<div class="backdrop" onclick={oncancel}>
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="dialog"
		role="dialog"
		aria-modal="true"
		aria-labelledby="source-clash-title"
		aria-describedby="source-clash-body"
		tabindex="-1"
		use:focusTrap={oncancel}
		onclick={(e) => e.stopPropagation()}
	>
		<div class="dialog-icon">
			<AlertTriangle size={24} aria-hidden="true" />
		</div>
		<h2 id="source-clash-title">{title}</h2>
		<p class="clash-url"><span class="sr-only">{m.admin_source_clash_link_sr()}{' '}</span>{refusal.url}</p>
		<p id="source-clash-body">{body}</p>
		<ul class="pieces">
			{#each refusal.pieces as piece (piece.imageId)}
				<li>
					{#if piece.thumbnailUrl}
						<img class="thumb" src={piece.thumbnailUrl} alt="" />
					{:else}
						<span class="thumb" aria-hidden="true"></span>
					{/if}
					<span class="piece-text">
						<a class="piece-link" href="/admin/images/{piece.imageId}/edit" target="_blank" rel="noopener noreferrer"
							>{piece.title}<ExternalLink size={12} aria-hidden="true" /><span class="sr-only"
								>{' '}{m.link_opens_new_tab()}</span
							></a
						>
						{#if meta(piece).length}
							<span class="piece-meta"
								>{#each meta(piece) as part, i}{#if i > 0}{' · '}{/if}<span class="part">{part}</span>{/each}</span
							>
						{/if}
					</span>
					{#if variant}
						<button type="button" class="btn btn-secondary row-btn" onclick={() => onvariant(piece)}
							>{variant === 'add' ? m.admin_lookup_clash_add_variant() : m.admin_source_clash_make_variant()}<span
								class="sr-only">{' '}{m.admin_source_clash_variant_of_sr({ title: piece.title })}</span
							></button
						>
					{/if}
				</li>
			{/each}
		</ul>
		{#if blockedLine}
			<p>{blockedLine}</p>
		{/if}
		<div class="dialog-actions">
			<button type="button" class="btn btn-secondary" onclick={onconfirm}>{m.admin_source_clash_save_anyway()}</button>
			<button type="button" class="btn btn-primary" bind:this={keepEditing} onclick={oncancel}
				>{m.admin_source_clash_keep_editing()}</button
			>
		</div>
	</div>
</div>

<style>
	.backdrop {
		position: fixed;
		inset: 0;
		background: rgba(0, 0, 0, 0.6);
		display: flex;
		align-items: center;
		justify-content: center;
		z-index: 200;
		padding: 16px;
	}

	.dialog {
		background: var(--card);
		border: 1px solid var(--border);
		border-radius: var(--radius-m);
		padding: 32px;
		width: 100%;
		max-width: 520px;
		max-height: calc(100vh - 32px);
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}

	.dialog-icon {
		color: var(--status-warn);
		display: flex;
	}

	h2 {
		font-size: 18px;
		line-height: 1.35;
		text-wrap: balance;
	}

	p {
		font-size: 14px;
		color: var(--muted-foreground);
		line-height: 1.5;
	}

	.clash-url {
		font-size: 12px;
		color: var(--foreground);
		background: var(--secondary);
		border-radius: var(--radius-xs);
		padding: 6px 8px;
		overflow-wrap: anywhere;
	}

	.pieces {
		list-style: none;
		margin: 0;
		border: 1px solid var(--border);
		border-radius: var(--radius-s);
		padding: 12px;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}

	.pieces li {
		display: flex;
		align-items: center;
		gap: 10px;
	}

	/* The lookup panel's clash thumbnail: a blank tile keeps the slot when the
	   piece has no picture, so every title starts on one edge. */
	.thumb {
		width: 40px;
		height: 40px;
		object-fit: cover;
		border-radius: var(--radius-xs);
		background: var(--secondary);
		flex: none;
	}

	.piece-text {
		display: flex;
		flex-direction: column;
		gap: 2px;
		flex: 1;
		min-width: 0;
	}

	.piece-link {
		font-size: 14px;
		font-weight: 500;
		color: var(--link);
		overflow-wrap: anywhere;
	}

	.piece-link :global(svg) {
		display: inline;
		margin-left: 4px;
		vertical-align: -1px;
	}

	.piece-meta {
		font-size: 12px;
		color: var(--muted-foreground);
	}

	.part {
		white-space: nowrap;
	}

	.row-btn {
		flex: none;
	}

	.dialog-actions {
		display: flex;
		gap: 12px;
		margin-top: 8px;
	}

	.dialog-actions .btn {
		flex: 1;
	}

	/* A bottom sheet on a phone, with the safe choice on top. */
	@media (max-width: 640px) {
		.backdrop {
			align-items: flex-end;
			padding: 0;
		}

		.dialog {
			border-radius: var(--radius-m) var(--radius-m) 0 0;
			padding: 24px 16px calc(16px + env(safe-area-inset-bottom));
			max-height: 90vh;
		}

		.pieces li {
			flex-wrap: wrap;
		}

		.row-btn {
			flex: 1 0 100%;
		}

		.dialog-actions {
			flex-direction: column-reverse;
		}
	}
</style>
