#!/usr/bin/env node
// Fails when the compiled message catalog is empty. The check lives in
// check-messages-lib.mjs so it can be unit-tested; this file is the CLI.
//
// Runs after `npm run paraglide` and after `npm run build` (see package.json).
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkMessages } from './check-messages-lib.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const error = checkMessages(join(repo, 'src', 'lib', 'paraglide', 'messages', '_index.js'));
if (error) {
	console.error(error);
	process.exit(1);
}
