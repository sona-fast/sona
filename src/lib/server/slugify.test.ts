import { describe, expect, it } from 'vitest';
import { slugify } from './slugify';

describe('slugify', () => {
	it('keeps the ASCII words of a title and adds a suffix', () => {
		expect(slugify('Fox Sketch #2')).toMatch(/^fox-sketch-2-[a-z0-9]{1,4}$/);
	});

	it('uses the fallback word when the title has no ASCII letters or digits', () => {
		// Before SONA-254 this gave "-xxxx": only a hyphen and the suffix.
		expect(slugify('狐の絵', 'artwork')).toMatch(/^artwork-[a-z0-9]{1,4}$/);
		expect(slugify('🦊🦊', 'stickers')).toMatch(/^stickers-[a-z0-9]{1,4}$/);
	});

	it('keeps the ASCII part of a mixed title', () => {
		expect(slugify('狐 Fox', 'artwork')).toMatch(/^fox-[a-z0-9]{1,4}$/);
	});
});
