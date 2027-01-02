#!/usr/bin/env tsx
/**
 * Sona build-themes — renders the theme data in src/lib/themes/*.theme.ts into
 * src/lib/themes/generated.css, which src/app.css imports.
 *
 *   npm run themes         # regenerate the CSS
 *   npm run themes:check   # exit 1 if the committed CSS is stale (CI)
 *
 * The palette lives in the theme files; this only lays it out. Emission order
 * is ALL_THEMES order, and within a block the TOKEN_ORDER from types.ts — both
 * are load-bearing, because theme blocks tie on specificity and the later one
 * wins.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { argv, env, exit } from 'node:process';
import { fileURLToPath } from 'node:url';
import { ALL_THEMES } from '../src/lib/themes/all.ts';
import { assertNoAliasCycles, resolveToken } from '../src/lib/themes/cascade.ts';
import { DEFAULT_THEME_ID } from '../src/lib/themes/index.ts';
import { TOKEN_CSS_NAMES, cssName, cssValue, isColourLiteral, type FontFace, type ThemeDefinition, type TokenKey } from '../src/lib/themes/types.ts';

export const OUTPUT_PATH = fileURLToPath(new URL('../src/lib/themes/generated.css', import.meta.url));

/** Where a face's `src` path resolves on disk: '/fonts/x.woff2' → static/fonts/x.woff2. */
const STATIC_DIR = fileURLToPath(new URL('../static/', import.meta.url));

const HEADER = `/* GENERATED FILE — do not edit.
   Rendered from src/lib/themes/*.theme.ts by scripts/build-themes.ts.
   Edit the theme file and run \`npm run themes\`, then commit this file.

   Only one block shape wins on specificity: an alternate theme's light block,
   which carries two attribute selectors. The other three (:root,
   [data-theme='light'], [data-theme-id='x']) all tie, so among them the later
   block in this file wins — which is why an alternate theme's light block has to
   re-declare --link rather than inherit it from [data-theme='light']. A token no
   matching block declares falls through to :root — see types.ts. */
`;

const FONT_HEADER = `/* Self-hosted @font-face blocks (SONA-181). Top-level on purpose: @font-face
   cannot live inside a selector, so every theme's faces are declared here and
   the browser fetches a file only when an element actually renders in that
   family — which only happens under the theme whose block names it in
   --font-primary/--font-secondary. Files come from static/fonts/, fetched by
   \`node scripts/fetch-fonts.mjs\`. */
`;

/** One selector + its declarations, as a formatted CSS rule. '' is a blank line. */
function rule(selector: string, declarations: string[]): string {
	return `${selector} {\n${declarations.map((d) => (d === '' ? '' : `\t${d}`)).join('\n')}\n}\n`;
}

/** The `--token: value;` lines for one mode's palette, in declaration order. */
function tokenDeclarations(tokens: ThemeDefinition['dark']): string[] {
	const out: string[] = [];
	for (const key of Object.keys(TOKEN_CSS_NAMES) as TokenKey[]) {
		const value = tokens[key];
		// A token the block does not declare is left to the cascade on purpose.
		if (value === undefined) continue;
		out.push(`${cssName(key)}: ${cssValue(key, value)};`);
	}
	return out;
}

/**
 * The select caret as a data URI, with the stroke colour baked in. It is the
 * same stroked chevron the icon set draws elsewhere (`m6 9 6 6 6-6`, 2px round
 * caps), so the dropdown glyph matches the icons beside it instead of being the
 * one filled shape. A data URI cannot read a custom property, so the colour has
 * to be resolved here, per block, which is what --select-caret carries.
 */
function selectCaret(stroke: string): string {
	const svg =
		`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='${stroke}'` +
		` stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='m6 9 6 6 6-6'/></svg>`;
	// The '#' of the colour would end the URL at the fragment, and the angle
	// brackets and spaces are not URL-safe either.
	const encoded = svg.replace(
		/[<>#%"{}|\\^`\s]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
	);
	return `url("data:image/svg+xml,${encoded}")`;
}

/**
 * One CSS rule for a theme in one mode: its selector, its token declarations,
 * the carets baked from its resolved --input and --primary-text, and (dark
 * block only) its fonts.
 */
function block(
	themes: ThemeDefinition[],
	theme: ThemeDefinition,
	mode: 'dark' | 'light',
	selector: string
): string {
	const declarations = tokenDeclarations(theme[mode]);
	// Derived from --input as this block resolves it, not from whatever --input
	// the block itself declares: a theme whose light block leaves --input to the
	// cascade still needs a caret in that block's own colour.
	// Real data always resolves it, because the default theme's token set is
	// complete by type. A hand-built partial set (the generator's own fixtures)
	// gets no caret rather than failing the render. Hex and rgba() both work as
	// an SVG stroke; selectCaret encodes the '#' and the spaces.
	const input = resolveToken(themes, theme.id, mode, 'input');
	if (input !== undefined && isColourLiteral(input)) {
		declarations.push(`--select-caret: ${selectCaret(input)};`);
	}
	// A set gallery filter (SONA-257) draws its caret in the accent, from
	// --primary-text: the accent as this block makes it readable on the page,
	// so it clears the same 3:1 the plain caret does.
	const accent = resolveToken(themes, theme.id, mode, 'primaryText');
	if (accent !== undefined && isColourLiteral(accent)) {
		declarations.push(`--select-caret-active: ${selectCaret(accent)};`);
	}
	// Fonts ride the dark block: its selector matches in BOTH modes (the light
	// selector is the same one plus [data-theme='light']), so one declaration
	// serves the whole theme.
	if (mode === 'dark' && theme.fonts) {
		declarations.push('', `--font-primary: ${theme.fonts.primary};`, `--font-secondary: ${theme.fonts.secondary};`);
	}
	declarations.push('', `color-scheme: ${mode};`);
	return rule(selector, declarations);
}

/**
 * Selectors for a theme's two blocks. The default theme owns :root. Exported so
 * src/lib/theme-contrast.test.ts names blocks with the generator's own strings
 * rather than a copy that can drift from it.
 */
export function themeSelectors(theme: ThemeDefinition): { dark: string; light: string } {
	return theme.id === DEFAULT_THEME_ID
		? { dark: ':root', light: "[data-theme='light']" }
		: {
				dark: `[data-theme-id='${theme.id}']`,
				light: `[data-theme-id='${theme.id}'][data-theme='light']`
			};
}

const THEME_ID = /^[a-z][a-z0-9-]*$/;
// Letters, digits, spaces, commas, quotes, hyphens — enough for a CSS
// font-family list and nothing that could close the declaration. The letter and
// digit classes are Unicode, so a family named in Japanese, Greek or Cyrillic
// passes; only the punctuation is restricted.
const FONT_FAMILY = /^[\p{L}\p{N} ,'"-]+$/u;

// These three strings reach the CSS unescaped: the id lands inside an attribute
// selector, the label inside a comment, the font lists inside a declaration. A
// stray quote, brace, or comment terminator would emit CSS that means something
// other than the theme data says, so reject it the way cssValue rejects a value.
function validateTheme(theme: ThemeDefinition): void {
	if (!THEME_ID.test(theme.id)) {
		throw new Error(`theme id '${theme.id}' is not a slug (lowercase letter, then letters, digits, hyphens)`);
	}
	if (theme.label.includes('*' + '/')) {
		throw new Error(`theme '${theme.id}': label must not contain a comment terminator`);
	}
	// Only the two family lists — `faces` is an array and is validated separately
	// by validateFace. A slot the caller left unset is skipped.
	for (const slot of ['primary', 'secondary'] as const) {
		const family = theme.fonts?.[slot];
		if (family === undefined) continue;
		if (!FONT_FAMILY.test(family)) {
			throw new Error(`theme '${theme.id}': ${slot} font-family '${family}' has characters outside letters, digits, spaces, commas, quotes, and hyphens`);
		}
		// The character set allows both quote characters, so an unterminated string
		// leaves the rest of the stylesheet inside a literal. One scan, tracking
		// which quote opened the current string and ignoring the other while it is
		// open — counting each quote separately would reject the legitimate
		// `"Sparky's Font", sans-serif`. The same scan splits the list on the
		// commas that are outside a quoted name, so `"Foo, Bar", serif` stays one
		// name plus a fallback.
		let open: "'" | '"' | undefined;
		const entries: string[] = [];
		let entry = '';
		for (const char of family) {
			if (open === undefined) {
				if (char === "'" || char === '"') open = char;
				else if (char === ',') {
					entries.push(entry);
					entry = '';
					continue;
				}
			} else if (char === open) {
				open = undefined;
			}
			entry += char;
		}
		entries.push(entry);
		if (open !== undefined) {
			throw new Error(`theme '${theme.id}': ${slot} font-family '${family}' has an unbalanced ${open} quote`);
		}
		// An empty entry — a blank value, a lone comma, `Arial,,sans-serif` — emits
		// a declaration the browser drops, so reject it here instead.
		if (entries.some((name) => name.trim() === '')) {
			throw new Error(`theme '${theme.id}': ${slot} font-family '${family}' has an empty family name`);
		}
	}
}

// A face's family name and src reach the CSS unescaped, same as the font-family
// lists above. The family goes inside a quoted string and the src inside url(),
// so anything that could close either one is rejected rather than emitted.
const FACE_SRC = /^\/fonts\/[A-Za-z0-9._-]+\.woff2$/;
const FACE_WEIGHT = /^\d{3,4}( \d{3,4})?$/;
const MAX_CODEPOINT = 0x10ffff;

/**
 * One theme's `@font-face` blocks. They are emitted at the TOP of the file and
 * outside every selector, because @font-face is a top-level at-rule: nesting it
 * under [data-theme-id='terracotta'] would make the browser drop it. That is not
 * a leak — a browser downloads a font file only when an element actually renders
 * in that family, and only the theme's own block names these families in
 * --font-primary/--font-secondary. So the rules are always parsed and the bytes
 * are only fetched under the theme that uses them.
 */
function fontFaceRules(theme: ThemeDefinition): string[] {
	return (theme.fonts?.faces ?? []).map((face) => {
		validateFace(theme.id, face);
		const declarations = [
			`font-family: '${face.family}';`,
			`font-style: ${face.style ?? 'normal'};`,
			`font-weight: ${face.weight};`,
			'font-display: swap;',
			`src: url('${face.src}') format('woff2');`
		];
		if (face.unicodeRange) declarations.push(`unicode-range: ${face.unicodeRange};`);
		return rule('@font-face', declarations);
	});
}

// A src that does not resolve to a real, non-empty file renders as a perfectly
// valid @font-face the browser silently falls back from, so the page just wears
// the wrong typeface. Checked at generation time, where it is a build failure.
function validateFace(id: string, face: FontFace): void {
	if (!FONT_FAMILY.test(face.family)) {
		throw new Error(`theme '${id}': font face family '${face.family}' has characters outside letters, digits, spaces, commas, quotes, and hyphens`);
	}
	if (face.family.includes("'")) {
		throw new Error(`theme '${id}': font face family '${face.family}' must not contain a quote`);
	}
	if (!FACE_WEIGHT.test(String(face.weight))) {
		throw new Error(`theme '${id}': font face weight '${face.weight}' is not a 3- or 4-digit weight or a 'min max' range`);
	}
	validateWeightValues(id, String(face.weight));
	if (face.style !== undefined && !/^(normal|italic|oblique)$/.test(face.style)) {
		throw new Error(`theme '${id}': font face style '${face.style}' is not normal, italic or oblique`);
	}
	if (!FACE_SRC.test(face.src)) {
		throw new Error(`theme '${id}': font face src '${face.src}' must be a /fonts/*.woff2 path`);
	}
	if (face.unicodeRange !== undefined && !/^U\+[0-9A-Fa-f?]+(-[0-9A-Fa-f]+)?(,\s*U\+[0-9A-Fa-f?]+(-[0-9A-Fa-f]+)?)*$/.test(face.unicodeRange)) {
		throw new Error(`theme '${id}': font face unicode-range '${face.unicodeRange}' is not a comma-separated list of U+ ranges`);
	}
	if (face.unicodeRange !== undefined) validateUnicodeRange(id, face.unicodeRange);
	const onDisk = STATIC_DIR + face.src.slice(1);
	// lstat, so a symlink is seen as what it is rather than as its target: the
	// face has to be a real file inside static/fonts/, not a pointer out of it.
	if (!existsSync(onDisk) || lstatSync(onDisk).isSymbolicLink() || !statSync(onDisk).isFile() || statSync(onDisk).size === 0) {
		throw new Error(`theme '${id}': font face src '${face.src}' has no file at ${onDisk} — run \`node scripts/fetch-fonts.mjs\``);
	}
}

// The shapes above are digit counts, which accept numbers CSS has no meaning
// for: '000' is three digits and names no weight, and U+110000 is valid hex past
// the last codepoint. A face carrying either parses and then matches nothing, so
// the numbers are checked too.
function validateWeightValues(id: string, weight: string): void {
	const parts = weight.split(' ').map(Number);
	for (const n of parts) {
		if (n < 1 || n > 1000) {
			throw new Error(`theme '${id}': font face weight '${weight}' is outside the 1-1000 CSS range`);
		}
	}
	if (parts.length === 2 && parts[0] > parts[1]) {
		throw new Error(`theme '${id}': font face weight range '${weight}' runs from high to low`);
	}
}

// One value of a unicode-range: up to six hex digits, or a range of two, or a
// single value whose trailing digits are wildcards. A wildcard anywhere else, or
// on either side of a range, is invalid CSS: the browser drops the descriptor and
// loads the face for every codepoint.
const RANGE_PART = /^U\+(?:[0-9A-Fa-f]{1,6}-[0-9A-Fa-f]{1,6}|(?=[0-9A-Fa-f?]{1,6}$)[0-9A-Fa-f]*\?*)$/;

function validateUnicodeRange(id: string, range: string): void {
	for (const part of range.split(',')) {
		if (!RANGE_PART.test(part.trim())) {
			throw new Error(`theme '${id}': font face unicode-range '${range}' has a value CSS does not accept: '${part.trim()}'`);
		}
		// 'U+4E?' covers U+4E0 through U+4EF: the wildcards read as 0 at the low end
		// and F at the high end.
		const [low, high] = part.trim().slice(2).split('-');
		const from = parseInt(low.replace(/\?/g, '0'), 16);
		const to = high === undefined ? parseInt(low.replace(/\?/g, 'F'), 16) : parseInt(high, 16);
		if (to > MAX_CODEPOINT) {
			throw new Error(`theme '${id}': font face unicode-range '${range}' names a codepoint above U+10FFFF`);
		}
		if (from > to) {
			throw new Error(`theme '${id}': font face unicode-range '${range}' has an interval that runs from high to low`);
		}
	}
}

/**
 * The whole generated stylesheet: every theme's dark and light blocks in the
 * order given (the default first), followed by the @font-face section.
 */
export function renderThemesCss(themes: ThemeDefinition[]): string {
	for (const theme of themes) validateTheme(theme);
	// Emission order is source order and the default theme is the fallback floor,
	// so it has to be emitted first (see the HEADER above).
	if (themes[0]?.id !== DEFAULT_THEME_ID) {
		throw new Error(`the first theme must be the default one ('${DEFAULT_THEME_ID}'), got '${themes[0]?.id}'`);
	}
	// Two themes sharing an id emit two blocks on the same selector: the later one
	// silently wins in the browser, and the picker gets two entries that cannot be
	// told apart.
	const seen = new Set<string>();
	for (const theme of themes) {
		if (seen.has(theme.id)) throw new Error(`duplicate theme id '${theme.id}'`);
		seen.add(theme.id);
	}
	// Aliases are emitted as var() and resolved by the browser, so a loop between
	// two of them renders as valid CSS and drops both tokens at use time. Checked
	// here, over the same cascade chains the contrast test reads (cascade.ts),
	// after the default-first check that those chains depend on.
	assertNoAliasCycles(themes);
	const faces = themes.flatMap(fontFaceRules);
	const blocks = themes.flatMap((theme) => {
		const sel = themeSelectors(theme);
		return [
			`/* ${theme.label} */\n${block(themes, theme, 'dark', sel.dark)}`,
			block(themes, theme, 'light', sel.light)
		];
	});
	const fontSection = faces.length === 0 ? '' : `${FONT_HEADER}\n${faces.join('\n')}\n`;
	return `${HEADER}\n${fontSection}${blocks.join('\n')}`;
}

/** Exit code: 0 when the committed file matches, 1 when it is stale or missing. */
export function checkThemesCss(path: string, expected: string): number {
	let actual: string;
	try {
		actual = readFileSync(path, 'utf8');
	} catch {
		console.error(`✖ ${path} is missing. Run \`npm run themes\`.`);
		return 1;
	}
	if (actual === expected) return 0;
	console.error(`✖ ${path} is out of date with the theme data. Run \`npm run themes\` and commit the result.`);
	return 1;
}

function main(): number {
	const css = renderThemesCss(ALL_THEMES);
	// Unset in normal use. build-themes.test.ts points it at a temp file so it can
	// run this script as a subprocess — the only way to exercise the guard below —
	// without touching the committed CSS.
	const output = env.SONA_THEMES_OUTPUT || OUTPUT_PATH;
	if (argv.includes('--check')) return checkThemesCss(output, css);
	writeFileSync(output, css);
	console.log(`✔ wrote ${output} (${ALL_THEMES.length} themes)`);
	return 0;
}

// Only run when invoked directly, so the unit tests can import the helpers.
// Compared as realpaths: a symlinked checkout (or --preserve-symlinks-main)
// makes the two spellings differ, and the string compare would then skip main()
// silently — `npm run themes` would write nothing and `themes:check` would keep
// passing on stale CSS.
if (argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(argv[1])) {
	exit(main());
}
