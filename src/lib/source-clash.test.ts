import { describe, it, expect } from 'vitest';
import { variantBlockReason, variantFill } from './source-clash';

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
