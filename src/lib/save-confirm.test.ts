import { describe, it, expect } from 'vitest';
import { answerHolds, heldAnswers, snapshotFields } from './save-confirm';

// Which earlier answers a resubmit may still carry (SONA-245). An answer is
// about the fields it was bound to as the request sent them; once the owner
// changes one, the server has to ask about the new value.
function form(fields: Array<[string, string]>): FormData {
	const fd = new FormData();
	for (const [k, v] of fields) fd.append(k, v);
	return fd;
}

describe('snapshotFields', () => {
	it('records what was sent for each named field, and [] for a missing one', () => {
		const sent = form([
			['sourcePostUrl', 'https://a.example/1'],
			['artistId', '3'],
			['title', 'ignored']
		]);
		expect(snapshotFields(sent, ['sourcePostUrl', 'artistId', 'artistName'])).toEqual({
			sourcePostUrl: ['https://a.example/1'],
			artistId: ['3'],
			artistName: []
		});
	});
});

describe('answerHolds', () => {
	const sent = form([
		['artistId', '3'],
		['sourcePostUrl', 'https://a.example/1']
	]);

	it('holds while the bound fields are as sent, whatever else changed', () => {
		const snapshot = snapshotFields(sent, ['artistId']);
		expect(answerHolds(snapshot, form([['artistId', '3'], ['title', 'renamed']]))).toBe(true);
	});

	it('stops holding when a bound field changes', () => {
		const snapshot = snapshotFields(sent, ['artistId']);
		expect(answerHolds(snapshot, form([['artistId', '4']]))).toBe(false);
		expect(answerHolds(snapshotFields(sent, ['sourcePostUrl']), form([['sourcePostUrl', 'https://b.example/2']]))).toBe(false);
	});

	it('compares raw values, so even a space counts as a change', () => {
		const snapshot = snapshotFields(sent, ['sourcePostUrl']);
		expect(answerHolds(snapshot, form([['sourcePostUrl', ' https://a.example/1']]))).toBe(false);
	});

	it('stops holding when a bound field appears or disappears', () => {
		// The edit page's new-artist mode replaces the select with artistId=new
		// and a name field.
		const snapshot = snapshotFields(sent, ['artistId', 'artistName']);
		expect(answerHolds(snapshot, form([['artistId', 'new'], ['artistName', 'Quill']]))).toBe(false);
		expect(answerHolds(snapshot, form([]))).toBe(false);
	});

	// The duplicate question binds the link and the parent together: either one
	// changes which pieces are duplicates.
	it('stops holding when any one of several bound fields changes', () => {
		const both = form([
			['sourcePostUrl', 'https://a.example/1'],
			['parentImageId', '9']
		]);
		const snapshot = snapshotFields(both, ['sourcePostUrl', 'parentImageId']);
		expect(answerHolds(snapshot, both)).toBe(true);
		expect(answerHolds(snapshot, form([['sourcePostUrl', 'https://a.example/1'], ['parentImageId', '12']]))).toBe(false);
		// Upload's existingParentId is sent only in "add as variants" mode.
		const newMode = snapshotFields(form([['sourcePostUrl', 'https://a.example/1']]), ['sourcePostUrl', 'existingParentId']);
		expect(answerHolds(newMode, form([['sourcePostUrl', 'https://a.example/1'], ['existingParentId', '12']]))).toBe(false);
	});

	it('always holds without a snapshot', () => {
		expect(answerHolds(null, form([]))).toBe(true);
	});
});

describe('heldAnswers', () => {
	it('keeps the answers whose fields are unchanged and drops the rest', () => {
		const sent = form([
			['artistId', '3'],
			['sourcePostUrl', 'https://a.example/1']
		]);
		const answers = new Map([
			['confirmSourceClash', { snapshot: snapshotFields(sent, ['sourcePostUrl']) }],
			['confirmUnhide', { snapshot: snapshotFields(sent, ['artistId']) }],
			['confirmOther', { snapshot: null }]
		]);
		// The artist moved from 3 to 4 behind the dialog; the link didn't.
		const now = form([
			['artistId', '4'],
			['sourcePostUrl', 'https://a.example/1']
		]);
		expect(heldAnswers(answers, now)).toEqual(['confirmSourceClash', 'confirmOther']);
	});
});
