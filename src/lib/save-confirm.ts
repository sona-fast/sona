// Which of a save's earlier answers still apply (SONA-245). An answer such as
// "Save anyway" or "Make public" is about the form as it was sent: the source
// link, or the artist. createSaveConfirm records the sent values of the fields
// each answer is about, and an answer whose fields have changed since is not
// sent again, so the server asks about the form as it is now.

/** The values a form sent for some of its fields, by field name. */
export type FieldSnapshot = Record<string, string[]>;

function values(data: FormData, name: string): string[] {
	return data.getAll(name).map((v) => (typeof v === 'string' ? v : v.name));
}

/** The values `data` holds for each of `names`, missing ones as []. */
export function snapshotFields(data: FormData, names: string[]): FieldSnapshot {
	return Object.fromEntries(names.map((name) => [name, values(data, name)]));
}

/** Whether every field in `snapshot` still holds the same values in `current`.
 * A null snapshot is an answer bound to nothing, which always holds. */
export function answerHolds(snapshot: FieldSnapshot | null, current: FormData): boolean {
	if (!snapshot) return true;
	return Object.entries(snapshot).every(([name, sent]) => {
		const now = values(current, name);
		return now.length === sent.length && now.every((v, i) => v === sent[i]);
	});
}

/** The answers, by their form field, that still hold against `current`. */
export function heldAnswers(answers: Map<string, { snapshot: FieldSnapshot | null }>, current: FormData): string[] {
	return [...answers].filter(([, answer]) => answerHolds(answer.snapshot, current)).map(([field]) => field);
}
