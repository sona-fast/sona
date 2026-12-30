// The message compile reads its plugins from cdn.jsdelivr.net. When that site
// can't be reached and there is no plugin cache, it writes a catalog with no
// messages and still exits 0, and so do `npm ci` and `npm run build` (SONA-254).
// This counts the messages the compile actually wrote, so the build and the
// tests stop instead of shipping a site with no text.
//
// It reads messages/_index.js because both compiles write it:
// `npm run paraglide` (locale-modules: one `export const` per message) and
// `vite build` (message-modules: one `export * from` per message, and no en.js).
import { existsSync, readFileSync } from 'node:fs';

/** How many messages a compiled `_index.js` exports. */
export function countMessageExports(source) {
	return source.split('\n').filter((line) => /^export (const|\* from) /.test(line)).length;
}

/**
 * Checks the compiled catalog at `indexPath`. Returns an error message, or
 * null when the catalog has messages.
 */
export function checkMessages(indexPath) {
	if (!existsSync(indexPath)) {
		return `check-messages: ${indexPath} not found. The message compile didn't run.`;
	}
	if (countMessageExports(readFileSync(indexPath, 'utf-8')) === 0) {
		return (
			`check-messages: ${indexPath} has no messages. The compile probably couldn't load its ` +
			'plugins from cdn.jsdelivr.net (see project.inlang/settings.json). Check the network, then compile again.'
		);
	}
	return null;
}
