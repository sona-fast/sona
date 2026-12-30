import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkMessages } from './check-messages-lib.mjs';

// The two shapes the compiles write, cut down to two messages, and the shape a
// compile with no plugins leaves.
const LOCALE_MODULES = [
	'/* eslint-disable */',
	'import { getLocale, experimentalStaticLocale } from "../runtime.js"',
	'/** @typedef {{}} Nav_GalleryInputs */',
	'export const nav_gallery = /** @type {any} */ (() => "Gallery");',
	'export const nav_about = /** @type {any} */ (() => "About");'
].join('\n');
const MESSAGE_MODULES = [
	'/* eslint-disable */',
	"/** @typedef {import('../runtime.js').LocalizedString} LocalizedString */",
	"export * from './nav_gallery.js'",
	"export * from './nav_about.js'"
].join('\n');
const EMPTY = [
	'/* eslint-disable */',
	'import { getLocale, experimentalStaticLocale } from "../runtime.js"',
	"/** @typedef {import('../runtime.js').LocalizedString} LocalizedString */",
	'import * as __en from "./en.js"',
	'import * as __ja from "./ja.js"'
].join('\n');
// What `vite build` leaves when it can't load the plugins.
const EMPTY_MESSAGE_MODULES = [
	'/* eslint-disable */',
	"/** @typedef {import('../runtime.js').LocalizedString} LocalizedString */"
].join('\n');

let dir: string;
function write(source: string): string {
	dir = mkdtempSync(join(tmpdir(), 'check-messages-'));
	const path = join(dir, '_index.js');
	writeFileSync(path, source);
	return path;
}
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('checkMessages', () => {
	it('passes the catalog `npm run paraglide` writes', () => {
		expect(checkMessages(write(LOCALE_MODULES))).toBeNull();
	});

	it('passes the catalog `vite build` writes', () => {
		expect(checkMessages(write(MESSAGE_MODULES))).toBeNull();
	});

	it('fails a catalog with no messages from either compile', () => {
		expect(checkMessages(write(EMPTY))).toMatch(/has no messages/);
		expect(checkMessages(write(EMPTY_MESSAGE_MODULES))).toMatch(/has no messages/);
	});

	it('fails when nothing was compiled', () => {
		expect(checkMessages(join(tmpdir(), 'no-such-dir', '_index.js'))).toMatch(/not found/);
	});
});
