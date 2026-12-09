import { tick } from 'svelte';
import type { ActionResult } from '@sveltejs/kit';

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
 * An answer is about what the 409 saw. The owner can edit the form while the
 * request is out, or behind a later question, so `stillHolds[key]` says
 * whether the form as it is now still matches that payload. An answer that no
 * longer holds isn't sent, and the server checks again. Keys without one
 * always hold.
 */
export function createSaveConfirm<K extends string>(
	asks: Record<K, string>,
	options: { stillHolds?: Partial<Record<K, (form: HTMLFormElement, data: unknown) => boolean>> } = {}
) {
	let pending = $state<{ form: HTMLFormElement; submitter: HTMLElement | null; key: K; data: unknown } | null>(
		null
	);
	/** Each answer so far, by its field, with the payload it answered. */
	let answered = new Map<string, { key: K; data: unknown }>();
	const keys = Object.keys(asks) as K[];
	return {
		/** The open question's payload when it is `key`, else null. */
		data(key: K): unknown {
			return pending?.key === key ? pending.data : null;
		},
		take(result: ActionResult, form: HTMLFormElement, submitter: HTMLElement | null): boolean {
			const data = result.type === 'failure' ? (result.data as Record<string, unknown> | undefined) : undefined;
			const key = data ? keys.find((k) => data[k] != null) : undefined;
			if (!key) {
				answered = new Map();
				return false;
			}
			pending = { form, submitter, key, data: data![key] };
			return true;
		},
		confirm() {
			const p = pending;
			pending = null;
			if (!p) return;
			answered.set(asks[p.key], { key: p.key, data: p.data });
			for (const [name, answer] of answered) {
				const holds = options.stillHolds?.[answer.key];
				if (holds && !holds(p.form, answer.data)) answered.delete(name);
			}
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
