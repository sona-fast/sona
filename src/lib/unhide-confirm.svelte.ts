import { tick } from 'svelte';
import type { ActionResult } from '@sveltejs/kit';
import { heldAnswers, snapshotFields, type FieldSnapshot } from '$lib/save-confirm';

/**
 * The questions a save asks before it writes. An action answers 409 with one
 * payload key (`confirmUnhide`, `sourceClash`) unless the form carries that
 * question's field set to 1. `asks` maps each payload key to its field. Call
 * take() from the form's enhance result callback; when it returns true, render
 * the dialog for whichever key `data()` returns, and confirm() resubmits the
 * same form, from the same button, with the field.
 *
 * One save can ask more than one question (a duplicate source link and a Keep
 * private artist, SONA-245). Every answer given so far rides on each resubmit,
 * so the second question's resubmit doesn't drop the first one's answer and ask
 * it again. The answers last until the save ends: any result that asks nothing
 * (it saved, or failed for another reason) and any cancel clear them, so a later
 * save, after the owner has changed the form, asks again.
 *
 * An answer is about the form as it was sent. The owner can edit it while the
 * request is out, or behind a later question, so `bindTo[key]` names the form
 * fields that question is about (the source link, the artist). take() records
 * what the request that drew the 409 sent for them, and an answer whose fields
 * hold something else by the time of a resubmit isn't sent: the server checks
 * the form as it is now. Unbound keys, and a take() without the sent FormData,
 * always hold.
 */
export function createSaveConfirm<K extends string>(
	asks: Record<K, string>,
	options: { bindTo?: Partial<Record<K, string[]>> } = {}
) {
	let pending = $state<{
		form: HTMLFormElement;
		submitter: HTMLElement | null;
		key: K;
		data: unknown;
		snapshot: FieldSnapshot | null;
	} | null>(null);
	/** Each answer so far, by its field, with what its bound fields were sent as. */
	let answered = new Map<string, { snapshot: FieldSnapshot | null }>();
	const keys = Object.keys(asks) as K[];
	return {
		/** The open question's payload when it is `key`, else null. */
		data(key: K): unknown {
			return pending?.key === key ? pending.data : null;
		},
		/** `submitted` is the FormData the enhance callback sent. */
		take(result: ActionResult, form: HTMLFormElement, submitter: HTMLElement | null, submitted?: FormData): boolean {
			const data = result.type === 'failure' ? (result.data as Record<string, unknown> | undefined) : undefined;
			const key = data ? keys.find((k) => data[k] != null) : undefined;
			if (!key) {
				answered = new Map();
				return false;
			}
			const bound = options.bindTo?.[key];
			const snapshot = submitted && bound ? snapshotFields(submitted, bound) : null;
			pending = { form, submitter, key, data: data![key], snapshot };
			return true;
		},
		confirm() {
			const p = pending;
			pending = null;
			if (!p) return;
			answered.set(asks[p.key], { snapshot: p.snapshot });
			const held = new Set(heldAnswers(answered, new FormData(p.form)));
			for (const name of answered.keys()) if (!held.has(name)) answered.delete(name);
			// The enhance handler reads the form's fields when the submit event
			// fires, so the fields only have to exist for requestSubmit.
			const fields = [...answered.keys()].map((name) => {
				const field = document.createElement('input');
				field.type = 'hidden';
				field.name = name;
				field.value = '1';
				return field;
			});
			p.form.append(...fields);
			const submitter = p.submitter instanceof HTMLButtonElement && p.submitter.form === p.form ? p.submitter : undefined;
			p.form.requestSubmit(submitter);
			for (const field of fields) field.remove();
		},
		/** `focus: false` when the caller moves focus itself. */
		cancel(options: { focus?: boolean } = {}) {
			const p = pending;
			pending = null;
			answered = new Map();
			if (options.focus === false) return;
			// A submit button the page disables while the request is out loses
			// focus, so the dialog's own focus return finds nothing to go back to.
			// Once it has closed, put focus back on the button that submitted.
			void tick().then(() => {
				const active = document.activeElement;
				if ((!active || active === document.body) && p?.submitter?.isConnected) p.submitter.focus();
			});
		}
	};
}

/**
 * The "make a private artist public?" step (SONA-236), on its own. An action
 * that would give a Keep private artist public work answers 409 with
 * `confirmUnhide` (the artists' names) unless the form carries confirmUnhide=1.
 * Render UnhideArtistDialog with `names` while it is set. See createSaveConfirm.
 */
export function createUnhideConfirm() {
	const asks = createSaveConfirm({ confirmUnhide: 'confirmUnhide' });
	return {
		get names() {
			const names = asks.data('confirmUnhide');
			return Array.isArray(names) ? names.map(String) : null;
		},
		take: asks.take,
		confirm: asks.confirm,
		cancel: () => asks.cancel()
	};
}
