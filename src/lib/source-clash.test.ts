import { describe, it, expect } from 'vitest';
import { sanitizeUrl } from './server/validate';
import { sourceClashStillHolds, variantBlockReason, variantFill } from './source-clash';

// What the edit page's duplicate-link dialog offers (SONA-245). Each blocked
// case is one the save action refuses, so offering the button there would
// only lead to an error after the owner saves.
describe('variantBlockReason', () => {
	const piece = { hasVariants: false, isVariant: false, linkedToEntry: false, isReference: false };

	it('allows a plain piece', () => {
		expect(variantBlockReason(piece)).toBeNull();
	});

	it('blocks a piece with variants of its own', () => {
		expect(variantBlockReason({ ...piece, hasVariants: true })).toBe('has_variants');
	});

	it("blocks the owner's reference sheet, which the save refuses to make a variant", () => {
		expect(variantBlockReason({ ...piece, isReference: true })).toBe('reference');
	});

	it('blocks a piece linked to a commission entry', () => {
		expect(variantBlockReason({ ...piece, linkedToEntry: true })).toBe('linked');
	});

	// The save only refuses a piece BECOMING a variant: one that already is
	// can move to another parent, whatever else is true of it.
	it('allows a piece that is already a variant to move', () => {
		expect(variantBlockReason({ ...piece, isVariant: true, isReference: true, linkedToEntry: true })).toBeNull();
	});
});

describe('variantFill', () => {
	const parent = { artistId: 7, commissionedAt: '2025-08-14', sourcePostUrl: 'https://example.com/p/1' };

	it('fills only the empty fields', () => {
		expect(variantFill({ artistId: '', commissionedAt: '', sourcePostUrl: '' }, parent)).toEqual(parent);
		expect(variantFill({ artistId: 3, commissionedAt: '2024-01-01', sourcePostUrl: 'https://mine' }, parent)).toEqual({});
		expect(variantFill({ artistId: 3, commissionedAt: '  ', sourcePostUrl: 'https://mine' }, parent)).toEqual({
			commissionedAt: '2025-08-14'
		});
	});

	it('leaves a field empty when the parent has nothing for it', () => {
		expect(variantFill({ artistId: '', commissionedAt: '', sourcePostUrl: '' }, { artistId: null, commissionedAt: null, sourcePostUrl: null })).toEqual({});
	});
});

// A "Save anyway" answers the 409 for one link. If the owner edited the field
// while the save was out, the answer must not carry over to the new link.
describe('sourceClashStillHolds', () => {
	const A = 'https://www.furaffinity.net/view/1/';
	const refusal = (url: unknown) => ({ url, pieces: [] });

	it('holds for the link the server checked', () => {
		expect(sourceClashStillHolds(A, refusal(A))).toBe(true);
	});

	it('does not hold once the field names another link', () => {
		expect(sourceClashStillHolds('https://www.furaffinity.net/view/2/', refusal(A))).toBe(false);
		expect(sourceClashStillHolds('', refusal(A))).toBe(false);
	});

	it('ignores the whitespace and control characters the save strips', () => {
		expect(sourceClashStillHolds(`  ${A}\n`, refusal(A))).toBe(true);
		expect(sourceClashStillHolds(`\u0000\t${A}\u007f`, refusal(A))).toBe(true);
	});

	it('does not hold for a payload without a link', () => {
		for (const bad of [null, undefined, 'x', 42, {}, refusal(''), refusal(7)]) {
			expect(sourceClashStillHolds(A, bad)).toBe(false);
		}
	});

	// The server checks sanitizeUrl's output, so an unchanged field must match it
	// whatever the owner typed. If it didn't, Save anyway would never be taken
	// and the dialog would come back on every click.
	it("matches sanitizeUrl's output for an unchanged field", () => {
		for (const typed of [
			A,
			'furaffinity.net/view/1',
			'  www.furaffinity.net/view/1/ ',
			'http://furaffinity.net/view/1',
			'HTTPS://FurAffinity.net/view/1',
			'\u0001furaffinity.net/view/1\t',
			'/img/some-key.png'
		]) {
			expect(sourceClashStillHolds(typed, refusal(sanitizeUrl(typed))), typed).toBe(true);
		}
	});
});
