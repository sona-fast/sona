import { defineConfig, devices } from '@playwright/test';
import { shardProjects } from './scripts/e2e-shards';
import {
	E2E_PLATFORM_PERSIST,
	E2E_PLATFORM_PERSIST_RECOVERY,
	E2E_PERSIST_TO_RECOVERY,
	E2E_WRANGLER_CONFIG,
	E2E_RESEND_CAPTURE,
	E2E_RESEND_MOCK,
	E2E_PLATFORM_PERSIST_UT,
	E2E_PERSIST_TO_UT,
	E2E_WRANGLER_CONFIG_UT,
	E2E_UPLOADTHING_MOCK,
	E2E_PLATFORM_PERSIST_UPLOAD,
	E2E_PERSIST_TO_UPLOAD,
	E2E_PLATFORM_PERSIST_TAGS,
	E2E_PERSIST_TO_TAGS,
	E2E_PLATFORM_PERSIST_SUGGEST,
	E2E_PERSIST_TO_SUGGEST,
	E2E_PLATFORM_PERSIST_THEME,
	E2E_PERSIST_TO_THEME,
	E2E_PLATFORM_PERSIST_STICKERS,
	E2E_PERSIST_TO_STICKERS,
	E2E_STICKERS_OVERLAY,
	E2E_PLATFORM_PERSIST_STICKER_MODAL,
	E2E_PERSIST_TO_STICKER_MODAL,
	E2E_STICKER_MODAL_OVERLAY,
	E2E_PLATFORM_PERSIST_COLLECTION_PAGING,
	E2E_PERSIST_TO_COLLECTION_PAGING,
	E2E_COLLECTION_PAGING_OVERLAY,
	E2E_WRANGLER_CONFIG_REGISTRY,
	E2E_PLATFORM_PERSIST_REGISTRY,
	E2E_PERSIST_TO_REGISTRY,
	E2E_REGISTRY_MOCK,
	E2E_SOCIAL_OFFLINE,
	E2E_REGISTRY_SCENARIO,
	E2E_REGISTRY_URL,
	E2E_REGISTRY_OVERLAY,
	E2E_PASSPORT_OVERLAY,
	E2E_WRANGLER_CONFIG_PASSPORT,
	E2E_PERSIST_TO_PASSPORT,
	E2E_PLATFORM_PERSIST_PASSPORT,
	E2E_PASSPORT_EMPTY_OVERLAY,
	E2E_PERSIST_TO_PASSPORT_EMPTY,
	E2E_PLATFORM_PERSIST_PASSPORT_EMPTY,
	E2E_CONVENTIONS_EVENT_OVERLAY,
	E2E_PERSIST_TO_CONVENTIONS_EVENT,
	E2E_PLATFORM_PERSIST_CONVENTIONS_EVENT,
	E2E_PERSIST_TO_COMMISSIONS,
	E2E_PLATFORM_PERSIST_COMMISSIONS,
	E2E_COMMISSIONS_OVERLAY,
	E2E_WRANGLER_CONFIG_COMMISSIONS_GATED,
	E2E_COMMISSIONS_GATED_OVERLAY,
	E2E_PERSIST_TO_COMMISSIONS_GATED,
	E2E_PLATFORM_PERSIST_COMMISSIONS_GATED
} from './tests/e2e/paths';

// The shared read-only DB/server (gallery, palette), an isolated one for the
// session-mutating password-recovery spec, an isolated one for the ut-stat
// spec (needs UPLOADTHING_TOKEN + the UT interceptor, which would perturb the
// shared specs), an isolated one for the upload spec, and isolated ones for the
// serial tag-suggestions and suggest-tags specs, and one for the registry-sync
// spec (registry features on, registry interceptor preloaded), two for the
// passport homepage spec (populated and fresh-site), one for the admin
// conventions FurTrack event spec, two for the commission ledger specs
// (writable, and gate closed), one for the sticker-modal spec (a six-sticker
// pack), and one for the collection-paging spec (a seeded collection) — see
// below.
//
// The sixteen ports are derived from one base so a concurrent run can take a
// private block: set SONA_E2E_BASE_PORT and this run binds base..base+15 instead
// of 4179-4194. Without it, every checkout and every agent binds the same sixteen
// ports, and a second run either dies on --strictPort or (worse) gets its
// servers killed by whoever assumes the listener is their own stray (SONA-164).
// `||`, not `??`, for the same reason as persistRoot in tests/e2e/paths.ts: a
// present-but-empty value means "unset". ('0' stays truthy as a string, so an
// explicitly invalid port still trips the check below rather than silently
// falling back.)
const BASE_PORT = Number(process.env.SONA_E2E_BASE_PORT || 4179);
if (!Number.isInteger(BASE_PORT) || BASE_PORT < 1024 || BASE_PORT > 65_520) {
	throw new Error(
		`SONA_E2E_BASE_PORT must be an integer in 1024-65520 (needs 16 consecutive ports), got: ${process.env.SONA_E2E_BASE_PORT}`
	);
}
const PORT = BASE_PORT;
const RECOVERY_PORT = BASE_PORT + 1;
const UT_PORT = BASE_PORT + 2;
const UPLOAD_PORT = BASE_PORT + 3;
const TAGS_PORT = BASE_PORT + 4;
const SUGGEST_TAGS_PORT = BASE_PORT + 5;
const THEME_PORT = BASE_PORT + 6;
const STICKERS_PORT = BASE_PORT + 7;
const REGISTRY_PORT = BASE_PORT + 8;
const PASSPORT_PORT = BASE_PORT + 9;
const PASSPORT_EMPTY_PORT = BASE_PORT + 10;
const CONVENTIONS_EVENT_PORT = BASE_PORT + 11;
const COMMISSIONS_PORT = BASE_PORT + 12;
const COMMISSIONS_GATED_PORT = BASE_PORT + 13;
const STICKER_MODAL_PORT = BASE_PORT + 14;
const COLLECTION_PAGING_PORT = BASE_PORT + 15;

// Point `vite dev` at the E2E-only wrangler config + throwaway persist dir (see
// svelte.config.js, which honours these envs) so tests run against the DB the
// webServer seed step builds, in isolation from the developer's real dev
// database. The SONA_E2E_ prefix keeps these from colliding with real wrangler env.
const sharedServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST
};

// The recovery spec sets adminPasswordHash and deletes every session, which would
// break the other specs' legacy-password login if it shared their DB under
// fullyParallel — so it gets its own seeded DB (SONA_E2E_SEED_PERSIST_TO) + server.
// NODE_OPTIONS preloads the Resend interceptor (tests/e2e/resend-mock.mjs) into
// this server so the spec can capture the reset link from the server-side send
// (Playwright can't route server-side fetch); the capture path is threaded through
// for the preload to write and the spec to read.
const recoveryServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_RECOVERY,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_RECOVERY,
	SONA_E2E_RESEND_CAPTURE: E2E_RESEND_CAPTURE,
	NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${E2E_RESEND_MOCK}`.trim()
};

// The ut-stat spec sets UPLOADTHING_TOKEN so the load fetches live UT usage, and
// mutates the active storage provider (uploadthing -> r2) to prove the file-count
// stat is hidden by the PROVIDER guard, not a null-usage check. Both would leak
// into the shared specs (extra network + flipped storageStatus, and a raced
// provider setting) — so it gets its own seeded DB + server, and its own wrangler
// config that adds the token. NODE_OPTIONS preloads the UT interceptor
// (tests/e2e/uploadthing-mock.mjs) so getUsageInfo() never hits the network.
const utServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG_UT,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_UT,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_UT,
	NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${E2E_UPLOADTHING_MOCK}`.trim()
};

// The upload spec exercises the streaming admin upload against the (mocked)
// UploadThing ingest endpoint: same wrangler config + preload as ut-stat (the
// preload also answers the ingest PUT), but its own DB + server — it inserts
// image rows and depends on the seeded default provider ('uploadthing'), which
// ut-stat flips on its own server. See tests/e2e/paths.ts.
const uploadServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG_UT,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_UPLOAD,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_UPLOAD,
	NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${E2E_UPLOADTHING_MOCK}`.trim()
};

// The tag-suggestions spec runs one worker at a time and needs its own server
// for it: on the shared one its serial logins queue behind the parallel chromium
// project's load and time out. Same wrangler config as the shared server — it
// writes no rows and needs no token — but its own seeded DB. See tests/e2e/paths.ts.
const tagsServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_TAGS,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_TAGS
};

// The suggest-tags spec's Save writes tag rows, which the upload spec's counts
// on the upload server could not tolerate: combined runs flaked where each
// spec alone passed. Its own seeded DB + server, serial, on the shared wrangler
// config — the lookup endpoint is intercepted. See tests/e2e/paths.ts.
const suggestServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_SUGGEST,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_SUGGEST
};

// The theme-picker spec saves a non-default theme, which repaints and re-fonts
// every page on its server until it saves the default back. Its own DB + server
// so that window never overlaps another spec's page; one worker so its own two
// saves stay ordered. See tests/e2e/paths.ts (SONA-227).
const THEME_SPEC = '**/theme-picker.spec.ts';

const themeServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_THEME,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_THEME
};

// The stickers-content spec is the ungated half of nav-gating: it needs a
// published sticker pack, and the shared fixture deliberately has none so
// nav-gating can assert the gated header, bottom nav and tab bar. Its own DB +
// server, seeded with fixtures/stickers.sql layered on the shared fixture. It
// only reads, so it can take the default worker count. See tests/e2e/paths.ts.
const STICKERS_SPEC = '**/stickers-content.spec.ts';

const stickersServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_STICKERS,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_STICKERS,
	SONA_E2E_SEED_OVERLAY: E2E_STICKERS_OVERLAY
};

// The sticker-modal spec pages through a pack of six stickers. The
// stickers-content pack has two, and growing it would change the counts that
// spec asserts, so this one gets its own DB + server, seeded with
// fixtures/sticker-modal.sql on the shared fixture. Read-only, default workers.
const STICKER_MODAL_SPEC = '**/sticker-modal.spec.ts';

const stickerModalServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_STICKER_MODAL,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_STICKER_MODAL,
	SONA_E2E_SEED_OVERLAY: E2E_STICKER_MODAL_OVERLAY
};

// The collection-paging spec pages through a collection (SONA-179). The shared
// fixture has no collections, and nav-gating.spec.ts asserts the Collections
// link stays hidden there, so this spec gets its own DB + server, seeded with
// fixtures/collection-paging.sql on the shared fixture. Read-only, default
// workers.
const COLLECTION_PAGING_SPEC = '**/collection-paging.spec.ts';

const collectionPagingServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_COLLECTION_PAGING,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_COLLECTION_PAGING,
	SONA_E2E_SEED_OVERLAY: E2E_COLLECTION_PAGING_OVERLAY
};

// The registry-sync spec turns the shared registry ON for its server (key + URL
// in wrangler.e2e-registry.toml) and steers the preloaded registry interceptor
// per test through a scenario file. Its own seeded DB + server, serial: the
// tests share one scenario file and one "Sync now" button. Its overlay
// (fixtures/registry.sql) adds a linked artist that is already private, which
// no API can create.
const registryServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG_REGISTRY,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_REGISTRY,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_REGISTRY,
	SONA_E2E_SEED_OVERLAY: E2E_REGISTRY_OVERLAY,
	SONA_E2E_REGISTRY_SCENARIO: E2E_REGISTRY_SCENARIO,
	SONA_E2E_REGISTRY_URL: E2E_REGISTRY_URL,
	NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${E2E_REGISTRY_MOCK}`.trim()
};

// The passport spec needs landingLayout = 'passport', which would change the
// homepage every shared-server spec sees, and a second, content-free database
// for the fresh-site state. Both servers seed the shared fixture and layer an
// overlay on it (fixtures/passport.sql, fixtures/passport-empty.sql). The spec
// only reads, and picks its server by project: see tests/e2e/passport.spec.ts.
const PASSPORT_SPEC = '**/passport.spec.ts';

const passportServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG_PASSPORT,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_PASSPORT,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_PASSPORT,
	SONA_E2E_SEED_OVERLAY: E2E_PASSPORT_OVERLAY
};

const passportEmptyServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_PASSPORT_EMPTY,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_PASSPORT_EMPTY,
	SONA_E2E_SEED_OVERLAY: E2E_PASSPORT_EMPTY_OVERLAY
};

// The admin conventions FurTrack event spec saves links and adds a convention,
// so it takes neither the shared server (read-only by convention) nor another
// spec's. Its own seeded DB + server; one worker, because each test starts
// from the links the one before it saved (SONA-230).
const CONVENTIONS_EVENT_SPEC = '**/admin-conventions-event.spec.ts';

const conventionsEventServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_CONVENTIONS_EVENT,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_CONVENTIONS_EVENT,
	SONA_E2E_SEED_OVERLAY: E2E_CONVENTIONS_EVENT_OVERLAY
};

// The commission ledger CRUD and saves specs create, edit, and delete entries,
// so they get their own seeded DB + server; one worker, because their tests
// share that DB's ledger (SONA-236). The shared wrangler config opens the gate.
const COMMISSIONS_SPECS = ['**/commission-ledger-crud.spec.ts', '**/commission-ledger-saves.spec.ts'];

const commissionsServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_COMMISSIONS,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_COMMISSIONS,
	SONA_E2E_SEED_OVERLAY: E2E_COMMISSIONS_OVERLAY,
	NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${E2E_SOCIAL_OFFLINE}`.trim()
};

// The gated ledger spec needs the early-access gate closed, which takes a
// wrangler config without E2E_COMMISSION_GATE, and one seeded entry to read and
// delete. Its own DB + server (SONA-236).
const COMMISSIONS_GATED_SPEC = '**/commission-ledger-gated.spec.ts';

const commissionsGatedServerEnv = {
	SONA_E2E_WRANGLER_CONFIG: E2E_WRANGLER_CONFIG_COMMISSIONS_GATED,
	SONA_E2E_PERSIST_TO: E2E_PLATFORM_PERSIST_COMMISSIONS_GATED,
	SONA_E2E_SEED_PERSIST_TO: E2E_PERSIST_TO_COMMISSIONS_GATED,
	SONA_E2E_SEED_OVERLAY: E2E_COMMISSIONS_GATED_OVERLAY,
	NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${E2E_SOCIAL_OFFLINE}`.trim()
};

const RECOVERY_SPEC = '**/forgot-reset.spec.ts';
// storage-breakdown rides the ut-stat server: it also flips the storage
// provider, which would race the shared server's specs (SONA-192).
const UT_SPECS = ['**/ut-stat.spec.ts', '**/storage-breakdown.spec.ts'];
// artist-lookup rides the upload server too: it saves and removes the
// FuzzySearch key row, which decides whether "Look up artist" renders at all —
// on the shared server that would race every other spec (SONA-156).
// fuzzysearch-key writes and removes that same row from the settings page, so
// it belongs on the same single-worker server rather than racing artist-lookup
// over the key from the shared one. splash-header switches the homepage to the
// three-path splash, which no seeded server renders, and switches it back.
const UPLOAD_SPECS = [
	'**/upload.spec.ts',
	'**/artist-lookup.spec.ts',
	'**/fuzzysearch-key.spec.ts',
	'**/splash-header.spec.ts'
];
// suggest-tags writes tag rows through its Save, so it takes neither the shared
// server (read-only by convention) nor the upload one (SONA-220).
const SUGGEST_TAGS_SPEC = '**/suggest-tags.spec.ts';
// registry-sync needs the registry turned on, which no other server has; so does
// new-artist-handle, whose dialog only classifies handles with the registry on,
// and share-private-artist, whose Share button only renders with it on, and
// new-artist-import-all, whose Import all footer only renders with it on, and
// commission-add-handle-private, whose dialog only searches with it on.
// unhide-private-artist doesn't need the registry; it rides along because it
// writes the same kind of rows as share-private-artist's publish test, and so
// does source-clash-save (SONA-245).
const REGISTRY_SPECS = [
	'**/registry-sync.spec.ts',
	'**/new-artist-handle.spec.ts',
	'**/share-private-artist.spec.ts',
	'**/new-artist-import-all.spec.ts',
	'**/commission-add-handle-private.spec.ts',
	'**/unhide-private-artist.spec.ts',
	'**/source-clash-save.spec.ts'
];
// tag-suggestions reads the two admin forms with the lookup endpoint
// intercepted and writes no rows, but it cannot take the parallel project: its
// tests log in and then navigate, and a SvelteKit client navigation landing
// after the fill detaches the form under the assertion. Serial, one worker, on
// its own seeded server so nothing else loads it while it waits (SONA-220).
const TAG_SUGGESTION_SPEC = '**/tag-suggestions.spec.ts';

// Seed a fresh throwaway D1 first, then boot the dev server against it. Seeding
// here (not in globalSetup) guarantees it finishes before the server reads the
// DB — playwright starts webServer before globalSetup. reuseExistingServer:false
// + --strictPort: never reuse a squatter on the port (stale data) — fail loudly.
/** One seeded dev server entry for Playwright's webServer list. */
const webServer = (port: number, env: Record<string, string>) => ({
	command: `npm run test:e2e:seed && npm run dev -- --port ${port} --strictPort`,
	url: `http://localhost:${port}`,
	env,
	reuseExistingServer: false,
	timeout: 120_000
});

const allProjects = [
	{
		name: 'chromium',
		testIgnore: [
			RECOVERY_SPEC,
			...UT_SPECS,
			...UPLOAD_SPECS,
			TAG_SUGGESTION_SPEC,
			SUGGEST_TAGS_SPEC,
			THEME_SPEC,
			STICKERS_SPEC,
			STICKER_MODAL_SPEC,
			COLLECTION_PAGING_SPEC,
			...REGISTRY_SPECS,
			PASSPORT_SPEC,
			CONVENTIONS_EVENT_SPEC,
			...COMMISSIONS_SPECS,
			COMMISSIONS_GATED_SPEC
		],
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${PORT}` }
	},
	{
		name: 'tag-suggestions',
		testMatch: TAG_SUGGESTION_SPEC,
		workers: 1,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${TAGS_PORT}` }
	},
	{
		name: 'suggest-tags',
		testMatch: SUGGEST_TAGS_SPEC,
		// Its saves count and empty the same list from test to test, so the
		// order the file lays out is the order they have to run in.
		workers: 1,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${SUGGEST_TAGS_PORT}` }
	},
	{
		name: 'stickers-content',
		testMatch: STICKERS_SPEC,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${STICKERS_PORT}` }
	},
	{
		name: 'sticker-modal',
		testMatch: STICKER_MODAL_SPEC,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${STICKER_MODAL_PORT}` }
	},
	{
		name: 'collection-paging',
		testMatch: COLLECTION_PAGING_SPEC,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${COLLECTION_PAGING_PORT}` }
	},
	{
		name: 'passport',
		testMatch: PASSPORT_SPEC,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${PASSPORT_PORT}` }
	},
	{
		name: 'passport-empty',
		testMatch: PASSPORT_SPEC,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${PASSPORT_EMPTY_PORT}` }
	},
	{
		name: 'conventions-event',
		testMatch: CONVENTIONS_EVENT_SPEC,
		workers: 1,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${CONVENTIONS_EVENT_PORT}` }
	},
	{
		name: 'commissions',
		testMatch: COMMISSIONS_SPECS,
		workers: 1,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${COMMISSIONS_PORT}` }
	},
	{
		name: 'commissions-gated',
		testMatch: COMMISSIONS_GATED_SPEC,
		workers: 1,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${COMMISSIONS_GATED_PORT}` }
	},
	{
		name: 'theme-picker',
		testMatch: THEME_SPEC,
		workers: 1,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${THEME_PORT}` }
	},
	{
		name: 'registry-sync',
		testMatch: REGISTRY_SPECS,
		// One scenario file steers the whole server, so the tests take turns.
		workers: 1,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${REGISTRY_PORT}` }
	},
	{
		name: 'recovery',
		testMatch: RECOVERY_SPEC,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${RECOVERY_PORT}` }
	},
	{
		name: 'ut-stat',
		testMatch: UT_SPECS,
		// Both specs mutate the shared seeded DB's storage provider — one
		// worker keeps the two files from racing each other's saves.
		workers: 1,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${UT_PORT}` }
	},
	{
		name: 'upload',
		testMatch: UPLOAD_SPECS,
		// The upload tests share one seeded dev server and an admin
		// session flow that flakes under parallel load — run them serially.
		workers: 1,
		use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${UPLOAD_PORT}` }
	}
];

// Each project's own seeded dev server.
const servers: Record<string, ReturnType<typeof webServer>> = {
	chromium: webServer(PORT, sharedServerEnv),
	recovery: webServer(RECOVERY_PORT, recoveryServerEnv),
	'ut-stat': webServer(UT_PORT, utServerEnv),
	upload: webServer(UPLOAD_PORT, uploadServerEnv),
	'tag-suggestions': webServer(TAGS_PORT, tagsServerEnv),
	'suggest-tags': webServer(SUGGEST_TAGS_PORT, suggestServerEnv),
	'theme-picker': webServer(THEME_PORT, themeServerEnv),
	'stickers-content': webServer(STICKERS_PORT, stickersServerEnv),
	'sticker-modal': webServer(STICKER_MODAL_PORT, stickerModalServerEnv),
	'collection-paging': webServer(COLLECTION_PAGING_PORT, collectionPagingServerEnv),
	'registry-sync': webServer(REGISTRY_PORT, registryServerEnv),
	passport: webServer(PASSPORT_PORT, passportServerEnv),
	'passport-empty': webServer(PASSPORT_EMPTY_PORT, passportEmptyServerEnv),
	'conventions-event': webServer(CONVENTIONS_EVENT_PORT, conventionsEventServerEnv),
	commissions: webServer(COMMISSIONS_PORT, commissionsServerEnv),
	'commissions-gated': webServer(COMMISSIONS_GATED_PORT, commissionsGatedServerEnv)
};

// CI runs one group of projects per job (scripts/e2e-shards.ts); unset runs all.
const selected = shardProjects(
	process.env.SONA_E2E_SHARD,
	allProjects.map((p) => p.name)
);

export default defineConfig({
	testDir: 'tests/e2e',
	// Convention: playwright e2e specs are *.spec.ts; *.test.ts is vitest
	// (fixture-integrity.test.ts lives beside the fixture it guards). Without
	// this, playwright's default testMatch also collects .test.ts and explodes
	// importing vitest's describe/it outside vitest's runtime.
	testMatch: '**/*.spec.ts',
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 1 : 0,
	reporter: process.env.CI ? [['github'], ['list']] : 'list',
	use: {
		// View Transitions animate the variant swap; reduce motion so assertions
		// aren't racing a transition.
		reducedMotion: 'reduce',
		trace: 'on-first-retry',
		// WebGL for the vr-render spec: the GitHub Actions runner has no GPU, and
		// headless chromium refuses software WebGL without an explicit opt-in.
		// --use-angle=swiftshader routes ANGLE onto the bundled SwiftShader CPU
		// rasterizer; --enable-unsafe-swiftshader is the opt-in newer Chromium
		// builds additionally require (older builds ignore unknown flags, so the
		// pair is safe across versions). Harmless for the non-WebGL specs.
		launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] }
	},
	projects: allProjects.filter((p) => selected.includes(p.name)),
	webServer: selected.map((name) => servers[name])
});
