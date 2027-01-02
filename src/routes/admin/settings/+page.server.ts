import { dev } from '$app/environment';
import { fail } from '@sveltejs/kit';
import { UTApi } from 'uploadthing/server';
import { getDb } from '$lib/server/db';
import {
	getSettings,
	saveSettings,
	getRawSetting,
	getRawSettings,
	setRawSetting,
	upsertSetting,
	clearSettingsCache,
	clearSupporterKeyStatusCache,
	parseSonaColors
} from '$lib/server/settings';
import { mintFeedKey } from '$lib/server/feed-key';
import { deleteOrphansAll, collectReferencedUrls } from '$lib/server/storage';
import { collectUsageBreakdown, type StorageBreakdown } from '$lib/server/storage/usage-breakdown';
import { clearVrTabCache } from '$lib/server/vr-gate';
import { clearStickerTabCache } from '$lib/server/stickers';
import { clearCollectionsNavCache } from '$lib/server/collections';
import { clearFursuitPhotosCache } from '$lib/server/fursuit-import';
import {
	images,
	artists,
	collections,
	tags,
	imageTags,
	characters,
	imageCharacters,
	conventions,
	fursuitPhotos,
	stickerPacks,
	stickers,
	stickerEmojis,
	vrAvatars,
	avatarCredits,
	avatarMedia,
	avatarPlatforms,
	commissions,
	commissionCharacters,
	sessions,
	siteSettings
} from '$lib/server/db/schema';
import { sql, inArray, eq, and } from 'drizzle-orm';
import { SESSION_COOKIE } from '$lib/config';
import { sanitizeText, sanitizeUrl, isValidEmail, normalizeHttpsUrl } from '$lib/server/validate';
import { normalizeSocialUrl } from '$lib/server/handle-normalize';
import { socialAtHandle } from '$lib/social-label';
import { MAX_SONA_COLORS, dedupePalette } from '$lib/palette-merge';
import { resolveAvatarUrl, isOurAvatarUrl, shouldWriteAvatar } from '$lib/server/avatar';
import { verifyAdminPassword, hashPassword, hashToken } from '$lib/server/admin-auth';
import { PASSWORD_RESET_SETTING } from '$lib/server/password-reset';
import {
	isRegistryEnabled,
	resolveRegistryEnv,
	registryRegisterFork,
	RegistryRefusalError,
	RegistrySyncError,
	REGISTRY_API_KEY_SETTING,
	REGISTRY_URL_SETTING
} from '$lib/server/registry';
import {
	FUZZYSEARCH_API_KEY_SETTING,
	FUZZYSEARCH_KEY_REFUSED_SETTING,
	fuzzysearchKeyDisplayRecord,
	parseFuzzysearchRefusedMarker
} from '$lib/server/fuzzysearch';
import {
	REFURRER_API_KEY_SETTING,
	REFURRER_KEY_REFUSED_SETTING,
	isRefurrerKeyShape,
	refurrerKeyDisplayRecord
} from '$lib/server/refurrer';
import {
	BLUESKY_OTHER_ACCOUNTS_MAX,
	BLUESKY_OTHER_ACCOUNTS_SETTING,
	parseOtherBlueskyAccounts
} from '$lib/server/skyseek';
import { syncArtists } from '$lib/server/artist-sync';
import {
	resolveRefImage,
	refImageSource,
	refImageCredit,
	storedImageSource
} from '$lib/server/ref-image';
import { isSameOriginUrl } from '$lib/server/image-proxy';
import { cleanMessage, isObservabilityEnabled } from '$lib/server/metrics';
import {
	verifySupporterKey,
	supporterKeyDisplayRecord,
	resolveSupporterKeyStatus
} from '$lib/server/supporter-key';
import { supporterKeyValidUntil } from '$lib/server/supporter-key-expiry';
import { earlyAccessActive } from '$lib/early-access';
import { formatDate } from '$lib/index';
import { isValidThemeId, DEFAULT_THEME_ID } from '$lib/themes';
import { LANDING_LAYOUTS, DEFAULT_LANDING_LAYOUT } from '$lib/landing';
import { isValidGallerySort, DEFAULT_GALLERY_SORT, type GallerySort } from '$lib/gallery';
import { baseLocale, isLocale } from '$lib/paraglide/runtime';
import type { Actions, PageServerLoad } from './$types';

const SESSION_DURATION = 60 * 60 * 24 * 7; // 7 days in seconds

// Cap a slow upstream (UT usage API, R2 listing) so the settings page never
// hangs on it; the timer is cleared on both outcomes so a rejection can't
// leave it running.
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
	});
	return Promise.race([promise, deadline]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/** The operator's other Bluesky accounts as the setting stores them: one
 * handle or DID per line. */
function savedBlueskyOtherAccounts(stored: string | null | undefined): string[] {
	return (stored ?? '').split(/\s+/).filter((entry) => entry !== '');
}

/** How many times an add or a remove re-reads the list after another save
 * changed it underneath, before it gives up and asks for another try. */
const BLUESKY_ACCOUNTS_WRITE_ATTEMPTS = 3;

/** Stores the operator's other Bluesky accounts only if the row still holds
 * what was `read` (null: no row yet). False when another save got there first,
 * so two overlapping changes cannot undo each other. */
async function replaceBlueskyOtherAccounts(
	db: ReturnType<typeof getDb>,
	read: string | null,
	next: string
): Promise<boolean> {
	const key = BLUESKY_OTHER_ACCOUNTS_SETTING;
	const written =
		read === null
			? await db
					.insert(siteSettings)
					.values({ key, value: next })
					.onConflictDoNothing()
					.returning({ key: siteSettings.key })
			: await db
					.update(siteSettings)
					.set({ value: next })
					.where(and(eq(siteSettings.key, key), eq(siteSettings.value, read)))
					.returning({ key: siteSettings.key });
	return written.length > 0;
}

/** The bare host of an origin, for printing under the con card's QR. A stored
 *  siteUrl is validated as an https origin and url.origin always parses, so the
 *  fallback only covers a row edited by hand straight into D1. */
function hostOf(origin: string): string {
	try {
		return new URL(origin).host;
	} catch {
		return origin.replace(/^https?:\/\//, '');
	}
}

/**
 * What the con card should load the persona avatar FROM, given the stored URL.
 *
 * `storedImageSource` answers for a canvas sampler that loads through an
 * `<img>`; the card reads bytes through `fetch`, which `connect-src 'self'`
 * confines to our own origin. So its `crossorigin: true` answer (UploadThing)
 * is right for the picker and wrong here, and its `null` answer (a hotlink we
 * never re-hosted) has no in-page remedy at all. Both go through the proxy.
 */
function avatarSrcFor(
	avatarUrl: string | null | undefined,
	opts: { origin: string; r2PublicUrl: string; dev: boolean }
): string | null {
	if (!avatarUrl) return null;
	const resolved = storedImageSource(avatarUrl, opts);
	if (resolved && !resolved.crossorigin && isSameOriginUrl(resolved.src, opts.origin)) {
		return resolved.src;
	}
	return '/api/admin/avatar';
}

export const load: PageServerLoad = async ({ platform, url, locals }) => {
	const db = getDb(platform!.env.DB);
	// The editor must render current persisted values, not a cached snapshot.
	const settings = await getSettings(db, { fresh: true });

	// Ref-sheet color picker: resolve the sheet (same precedence as /art) and
	// pre-compute how the client can draw it on a canvas without tainting it.
	// null = no sheet yet; the palette editor shows a designate-one hint instead.
	const refImage = await resolveRefImage(db);
	const refImageSrc = refImage
		? refImageSource(refImage, { origin: url.origin, r2PublicUrl: settings.r2PublicUrl, dev })
		: null;

	// Con card (SONA-115): everything the printable card needs, resolved here so
	// the component never re-derives a handle or has to guess the fork's domain.
	//
	// The credit and the storage totals are independent reads, so they go out
	// together rather than one after the other.
	const [artist, stats] = await Promise.all([
		refImage ? refImageCredit(db, refImage.id) : null,
		db
			.select({
				count: sql<number>`COUNT(*)`,
				totalSize: sql<number>`COALESCE(SUM(file_size), 0)`
			})
			.from(images)
			.get()
	]);
	// The configured canonical origin wins over the request's: a card is printed
	// once and must not carry the alias or preview host it happened to be made on.
	const cardOrigin = (settings.siteUrl.trim() || url.origin).replace(/\/+$/, '');
	const conCard = {
		name: settings.ownerName || settings.siteName,
		species: settings.sonaSpecies,
		pronouns: settings.pronouns,
		colors: parseSonaColors(settings.sonaColors),
		// The front's face, which is the persona avatar rather than the ref sheet:
		// the card is worn, and what a stranger matches against is a head.
		//
		// The download paths read the avatar's BYTES, and `connect-src 'self'`
		// means a cross-origin fetch is blocked however permissive the remote
		// host's CORS is. So the card is never handed a URL it cannot read: when
		// the stored URL is not already same-origin, it gets the byte proxy
		// instead. This used to fall back to the raw URL, which threw away the
		// one thing storedImageSource had just told us and produced a card with
		// an initial where the operator's face belongs.
		avatarSrc: avatarSrcFor(settings.adminAvatarUrl, {
			origin: url.origin,
			r2PublicUrl: settings.r2PublicUrl,
			dev
		}),
		// Every social the operator has set, in card order, best first. The card
		// itself starts the first two checked and offers the rest, so the order
		// here is what an operator sees pre-selected.
		handles: (
			[
				['bluesky', settings.blueskyUrl],
				['telegram', settings.telegramUrl],
				['twitter', settings.twitterUrl],
				['furaffinity', settings.furAffinityUrl],
				['furtrack', settings.furtrackUrl],
				['instagram', settings.instagramUrl]
			] as const
		).flatMap(([social, value]) => {
			const handle = socialAtHandle(social, value);
			// A setting with no handle in it renders as the bare platform name
			// elsewhere; on a card that is a row telling a stranger nothing, so
			// it is dropped instead.
			return handle ? [{ platform: social, value: handle }] : [];
		}),
		// The credit prefers the handle: it is shorter, and it is what someone
		// reading the back of the card can act on.
		artCredit: artist ? (artist.handle ?? artist.name) : null,
		// /connect, never /connect/qr — see con-card.ts.
		connectUrl: `${cardOrigin}/connect`,
		displayDomain: hostOf(cardOrigin)
	};

	// Live UploadThing usage — authoritative, includes files not tracked in D1
	// (e.g. orphans from failed uploads, legacy imports).
	let utUsage: { usedBytes: number; limitBytes: number; filesUploaded: number } | null = null;
	const token = platform?.env.UPLOADTHING_TOKEN;
	if (token) {
		try {
			const utapi = new UTApi({ token });
			const info = await withDeadline(
				(utapi as unknown as {
					getUsageInfo(): Promise<{
						appTotalBytes: number;
						totalBytes: number;
						limitBytes: number;
						filesUploaded: number;
					}>;
				}).getUsageInfo(),
				5000
			);
			utUsage = {
				usedBytes: info.appTotalBytes,
				limitBytes: info.limitBytes,
				filesUploaded: info.filesUploaded
			};
		} catch {
			// UT API slow or down — fall through and show the SQL total only.
		}
	}

	// Whether each provider's deploy-time config is present (secrets/bindings live
	// in env, never in settings). utUsage succeeding also proves the UT token works.
	const storageStatus = {
		uploadthing: !!platform?.env.UPLOADTHING_TOKEN,
		uploadthingVerified: !!utUsage,
		r2: !!platform?.env.IMAGES
	};

	// Registry can be connected either by a deploy-time secret OR an in-app
	// (D1-stored) fork key — resolve both. registryHasSecret tells the UI to hide
	// the connect/disconnect controls (a secret can't be managed from here).
	const renv = await resolveRegistryEnv(db, platform?.env);
	// Raw setting (never part of the client-exposed SiteSettings) — surfaced only
	// to the admin Security form so the recovery address can be edited.
	const adminEmail = (await getRawSetting(db, 'adminEmail')) ?? '';

	// Supporter key (SONA-105) — a raw setting like adminEmail, so the owner's key
	// never rides along in the public SiteSettings client payload. Verified
	// server-side (signature + expiry) so the page renders the valid / expiring /
	// expired state without doing any crypto client-side. A stored key that no
	// longer verifies at all (issuer key rotated, corruption) resolves to null
	// and falls through to the empty state.
	const now = new Date();
	const supporterToken = (await getRawSetting(db, 'supporterKey')) ?? '';
	// Viewer's zone (SONA-119) so the card's date and the countdown beside it are
	// read off one instant in one zone — and identically on SSR and after hydration.
	const status = await resolveSupporterKeyStatus(supporterToken, now, locals.timeZone);
	// Only the MASKED record rides to the client — the full signed token stays on
	// the server (the card renders the mask, and neither the save form nor the
	// remove action sends the stored value back). The shared SupporterKeyStatus
	// deliberately never carries the token either.
	const supporterKey = status
		? { ...status, keyRecord: supporterKeyDisplayRecord(supporterToken) }
		: null;
	// Features still inside their early-access window, with GA dates pre-formatted
	// for display. Empty until the first pilot feature is registered.
	const earlyAccess = earlyAccessActive(now).map((e) => ({ flag: e.flag, gaDate: formatDate(e.gaDate) }));

	// FuzzySearch key (SONA-156) — a raw setting like the registry fork key, so
	// it never rides along in the client-exposed SiteSettings. Only the MASK
	// travels, and only for a key saved here: a key that came from the deploy
	// secret sends nothing derived from it at all. The mask is attached as its
	// own field rather than folded into a status object, so a later spread
	// cannot pick the raw key up by accident (the supporter-key precedent).
	const fuzzysearchKeyFromEnv = !!platform?.env?.FUZZYSEARCH_API_KEY?.trim();
	// All the lookup's rows in one query: load already spends its subrequest budget on the
	// D1 reads above, and these keys are always read together.
	const fuzzysearchRaw = await getRawSettings(db, [
		FUZZYSEARCH_API_KEY_SETTING,
		FUZZYSEARCH_KEY_REFUSED_SETTING,
		BLUESKY_OTHER_ACCOUNTS_SETTING,
		REFURRER_API_KEY_SETTING,
		REFURRER_KEY_REFUSED_SETTING
	]);
	const fuzzysearchStoredKey = fuzzysearchRaw[FUZZYSEARCH_API_KEY_SETTING]?.trim() ?? '';
	const fuzzysearchRefused = parseFuzzysearchRefusedMarker(
		fuzzysearchRaw[FUZZYSEARCH_KEY_REFUSED_SETTING]
	);
	const refurrerStoredKey = fuzzysearchRaw[REFURRER_API_KEY_SETTING]?.trim() ?? '';
	const refurrerRefusedAt = fuzzysearchRaw[REFURRER_KEY_REFUSED_SETTING]?.trim() ?? '';

	// Per-content-type usage (SONA-192) — R2 only: derived from listing the
	// bucket, so it also counts files D1 never tracked. Reduced to counts and
	// sums here; raw object keys never leave the server or reach a log line.
	// A list failure, a bucket too big for the page cap, or a listing slower
	// than 5s all degrade to breakdown=null and the tab falls back to the
	// aggregate bar (same deadline pattern as the UT usage fetch above).
	// breakdownTooLarge tells the page WHY there's no breakdown — the page-cap
	// case gets its own note instead of reading as a transient read failure.
	//
	// This block must stay LAST in load: each list() page is a subrequest, and
	// the Workers free plan caps an invocation at 50 subrequests shared with
	// every D1 query above. Listing last means a bucket big enough to exhaust
	// the budget only costs the breakdown (null → aggregate bar), never the
	// D1-backed fields the rest of the page needs.
	let breakdown: StorageBreakdown | null = null;
	let breakdownTooLarge = false;
	if (settings.storageProvider === 'r2' && platform?.env.IMAGES) {
		try {
			const collected = await withDeadline(collectUsageBreakdown(platform.env.IMAGES), 5000);
			if (collected === 'too-large') breakdownTooLarge = true;
			else breakdown = collected;
		} catch {
			// R2 list unavailable or too slow — the aggregate bar still renders.
			// If logging is ever added here, log a STATIC message only: R2 errors
			// can echo object keys, which must never reach a log line.
		}
	}

	return {
		settings,
		refImageSrc,
		conCard,
		adminEmail,
		supporterKey,
		earlyAccess,
		imageCount: stats?.count || 0,
		totalSize: stats?.totalSize || 0,
		breakdown,
		breakdownTooLarge,
		utUsage,
		storageStatus,
		registryEnabled: isRegistryEnabled(renv),
		registryHasSecret: !!platform?.env?.REGISTRY_API_KEY,
		fuzzysearchKeySet: fuzzysearchKeyFromEnv || !!fuzzysearchStoredKey,
		// The operator's other Bluesky accounts, one per line, for the lookup's
		// field. A raw setting: it reaches this admin page and nowhere public.
		blueskyOtherAccounts: fuzzysearchRaw[BLUESKY_OTHER_ACCOUNTS_SETTING] ?? '',
		fuzzysearchKeyFromEnv,
		// The deploy secret wins, and while it does the card shows the secret's own
		// line instead of a mask — so the stored key's last four have no reader and
		// no business in the payload. Gated here rather than in the markup: a field
		// the page never renders still ships in the SSR data blob.
		fuzzysearchKeyRecord:
			!fuzzysearchKeyFromEnv && fuzzysearchStoredKey
				? fuzzysearchKeyDisplayRecord(fuzzysearchStoredKey)
				: null,
		// Pre-formatted here, like the early-access GA dates, so the card renders
		// one date string identically on SSR and after hydration. Only for a key
		// saved HERE, and only when THAT key is the one that was refused: a
		// refusal recorded against the deploy secret has no remedy on this page
		// (no key to remove), and showing it after the secret is dropped would
		// blame a stored key that FuzzySearch never turned away.
		fuzzysearchKeyRefusedAt:
			!fuzzysearchKeyFromEnv && fuzzysearchStoredKey && fuzzysearchRefused?.source === 'stored'
				? formatDate(fuzzysearchRefused.at)
				: null,
		// ReFurrer key (SONA-244): the mask and the refusal date, never the key.
		refurrerKeyRecord: refurrerStoredKey ? refurrerKeyDisplayRecord(refurrerStoredKey) : null,
		refurrerKeyRefusedAt: refurrerStoredKey && refurrerRefusedAt ? formatDate(refurrerRefusedAt) : null,
		// Presence-only flags for the password-reset setup guide. The secret VALUES
		// are deploy-time env and must never reach the client — only whether they exist.
		resendKeySet: !!platform?.env?.RESEND_API_KEY,
		resendFromSet: !!platform?.env?.RESEND_FROM,
		// Presence-only flag for the Observability tab's Cloudflare edge entry (issue
		// #6). All three secrets are needed for the edge panel; the values never
		// reach the client — only whether the connection is complete.
		cfAnalyticsConnected: !!(
			platform?.env?.CLOUDFLARE_ANALYTICS_TOKEN &&
			platform?.env?.CLOUDFLARE_ACCOUNT_ID &&
			platform?.env?.CLOUDFLARE_ZONE_ID
		),
		// Opt-in gate (issue #6): hides the Observability settings tab + section when off.
		observabilityEnabled: isObservabilityEnabled(platform?.env)
	};
};

export const actions = {
	// One save per tab: each action persists ONLY its tab's fields (saveSettings
	// writes just the keys it's given), so saving one tab can never clobber
	// another tab's pending edits.
	saveSite: async ({ request, platform, url }) => {
		const db = getDb(platform!.env.DB);
		const data = await request.formData();

		// A field ABSENT from the POST means "this form doesn't manage that
		// setting" — skip it (saveSettings only writes provided keys). A field
		// PRESENT but blank is a deliberate clear. Without this split, saves from
		// forms that conditionally render fields (splash subtitle, the sona sheet,
		// theme pickers) silently blank whatever they don't render (#60).
		const text = (key: string, max: number) =>
			data.has(key) ? sanitizeText(data.get(key) as string, max) : undefined;
		const social = (platformKey: Parameters<typeof normalizeSocialUrl>[0], key: string) =>
			data.has(key) ? normalizeSocialUrl(platformKey, data.get(key) as string) : undefined;

		// The avatar re-resolves only when this form carries the bluesky field;
		// clearing a stored bluesky handle clears the derived avatar with it
		// (paired on purpose). A blank field with no stored handle leaves it alone.
		let blueskyUrl: string | undefined;
		let adminAvatarUrl: string | undefined;
		if (data.has('bluesky')) {
			blueskyUrl = normalizeSocialUrl('bluesky', data.get('bluesky') as string);
			if (blueskyUrl) {
				const current = await getSettings(db, { fresh: true });
				// Re-host to our own CDN (same as artist avatars) so the owner avatar can't
				// rot if the source changes. Uses the current storage config.
				const ours = (u: string) => isOurAvatarUrl(platform?.env, current, url.origin, u);
				const currentOwned = !!current.adminAvatarUrl && ours(current.adminAvatarUrl);
				const handleChanged = blueskyUrl !== current.blueskyUrl;
				// Skip the resolve entirely when the handle is UNCHANGED and the stored
				// avatar is already ours — re-hosting the same profile again can't
				// change anything, so don't re-fetch on every unrelated site-tab save.
				if (handleChanged || !currentOwned) {
					const resolved = await resolveAvatarUrl(
						{ blueskyUrl },
						{ env: platform?.env, settings: current, origin: url.origin, keyHint: 'owner' }
					);
					if (handleChanged) {
						// A handle CHANGE is authoritative: write the re-hosted copy, and
						// when resolution failed (null) or re-hosting fell back to a source
						// hotlink, clear instead — the OLD account's face must never
						// persist under a new handle.
						adminAvatarUrl = resolved && ours(resolved) ? resolved : '';
					} else if (
						shouldWriteAvatar(platform?.env, current, url.origin, current.adminAvatarUrl, resolved)
					) {
						// Unchanged handle: the site tab posts bluesky on EVERY save, so a
						// transient failure must not degrade a good stored copy
						// (rationale on shouldWriteAvatar). The refresh-avatars cron now
						// retries a stranded hotlink daily via healOwnerAvatar, so this is
						// no longer the only chance to recover, but it is still the fast
						// one.
						adminAvatarUrl = resolved!;
					} else if (!currentOwned) {
						// Nothing owned to keep and nothing resolvable — clear.
						adminAvatarUrl = '';
					}
				}
			} else {
				// Only a real clear (a stored handle going blank) takes the avatar
				// with it. The site tab posts the field on every save, so a fork
				// that never set a handle posts blank each time, and treating that
				// as a clear wiped an avatar no handle produced. Read the raw row:
				// getSettings answers a failed read with blank defaults, which would
				// turn a real clear into "no stored handle" and strand the avatar.
				let storedHandle: string | null;
				try {
					storedHandle = await getRawSetting(db, 'blueskyUrl');
				} catch {
					return fail(503, {
						error: 'Could not read the saved Bluesky handle, so nothing was saved. Try again.'
					});
				}
				if (storedHandle) adminAvatarUrl = '';
			}
		}

		// The NSFW feed toggle, and whether a key already exists for it. Read from
		// the RAW row rather than getSettings so a cached snapshot can never say
		// "no key" for a fork that has one and get it silently replaced — which
		// would break every reader already subscribed to the old address.
		const nsfwFeed = data.has('rssNsfwEnabledPresent')
			? data.get('rssNsfwEnabled') === 'on'
			: undefined;
		const existingFeedKey = nsfwFeed ? await getRawSetting(db, 'rssNsfwKey') : null;

		let themeId: string | undefined;
		if (data.has('themeId')) {
			const themeRaw = (data.get('themeId') as string) ?? '';
			themeId = isValidThemeId(themeRaw) ? themeRaw : DEFAULT_THEME_ID;
		}
		let landingLayout: string | undefined;
		if (data.has('landingLayout')) {
			const layoutRaw = (data.get('landingLayout') as string) ?? '';
			landingLayout = LANDING_LAYOUTS.some((l) => l.id === layoutRaw)
				? layoutRaw
				: DEFAULT_LANDING_LAYOUT;
		}
		let galleryDefaultSort: GallerySort | undefined;
		if (data.has('galleryDefaultSort')) {
			const sortRaw = (data.get('galleryDefaultSort') as string) ?? '';
			galleryDefaultSort = isValidGallerySort(sortRaw) ? sortRaw : DEFAULT_GALLERY_SORT;
		}

		// Canonical site URL for outgoing-email links. Empty is allowed (falls back to
		// the request origin); a non-empty value must be an absolute https URL, so a
		// typo can't silently mail links to a broken host. normalizeHttpsUrl (shared
		// with the setup-CLI seed) validates and strips any trailing slash.
		let siteUrl: string | undefined;
		if (data.has('siteUrl')) {
			const raw = (data.get('siteUrl') as string).trim();
			if (raw) {
				const normalized = normalizeHttpsUrl(raw);
				if (!normalized) {
					return fail(400, {
						error: 'Site URL must be an absolute https URL, like https://example.com.'
					});
				}
				siteUrl = normalized;
			} else {
				siteUrl = '';
			}
		}

		// Email language for automated emails (e.g. password resets). Coerce to a known
		// locale, falling back to the base locale — mirrors the themeId/gallery-sort guards.
		let emailLanguage: string | undefined;
		if (data.has('emailLanguage')) {
			const langRaw = (data.get('emailLanguage') as string) ?? '';
			emailLanguage = isLocale(langRaw) ? langRaw : baseLocale;
		}

		// Stamp the legal "last updated" date only when the policy text actually
		// changes — this tab also saves theme, about text, etc., and editing one of
		// those must not advance the date shown on /privacy and /terms. Date-only
		// (no time), the stable source the pages render (never `new Date()` at
		// render time).
		const privacyPolicy = text('privacyPolicy', 100000);
		const termsOfService = text('termsOfService', 100000);
		const aiPageText = text('aiPageText', 100000);
		let privacyUpdatedAt: string | undefined;
		let termsUpdatedAt: string | undefined;
		let aiPageUpdatedAt: string | undefined;
		if (privacyPolicy !== undefined || termsOfService !== undefined || aiPageText !== undefined) {
			const current = await getSettings(db, { fresh: true });
			const today = new Date().toISOString().slice(0, 10);
			// Stamp only when a NON-EMPTY override changed. Clearing an override back to the
			// built-in defaults writes no stamp — the defaults' date is shown instead.
			if (privacyPolicy && privacyPolicy !== current.privacyPolicy) privacyUpdatedAt = today;
			if (termsOfService && termsOfService !== current.termsOfService) termsUpdatedAt = today;
			if (aiPageText && aiPageText !== current.aiPageText) aiPageUpdatedAt = today;
		}

		await saveSettings(db, {
			siteName: text('siteName', 100),
			ownerName: text('ownerName', 100),
			pronouns: text('pronouns', 100),
			aboutText: text('aboutText', 2000),
			primaryCharacter: text('primaryCharacter', 100),
			twitterUrl: social('twitter', 'twitter'),
			blueskyUrl,
			telegramUrl: social('telegram', 'telegram'),
			furAffinityUrl: social('furaffinity', 'furaffinity'),
			instagramUrl: social('instagram', 'instagram'),
			furtrackUrl: social('furtrack', 'furtrack'),
			adminAvatarUrl,
			themeId,
			landingLayout,
			galleryDefaultSort,
			splashSubtitle: text('splashSubtitle', 100),
			siteUrl,
			emailLanguage,
			// Three-path profile fields — feed the /art, /connect and /share pages.
			contactEmail: text('contactEmail', 200),
			// Legal overrides — blank falls back to the code-accurate defaults from
			// $lib/legal on /privacy and /terms. Generous cap for full policy text.
			privacyPolicy,
			termsOfService,
			// /ai disclosure page (SONA-167): a checkbox posts nothing when
			// unchecked, so the paired hidden aiPageEnabledPresent field is what
			// distinguishes "this form manages the toggle, and it's off" from "this
			// form doesn't carry the toggle at all" (the #60 absent-means-unmanaged
			// rule the text() helper applies to every other field). Blank text falls
			// back to the default copy from $lib/ai-disclosure.
			aiPageEnabled: data.has('aiPageEnabledPresent')
				? data.get('aiPageEnabled') === 'on'
				: undefined,
			aiPageText,
			// RSS feed (SONA-172) — the same Present-marker pairing. The NSFW marker
			// is only rendered while the master toggle is on, so turning the feed
			// off leaves rssNsfwEnabled untouched rather than silently clearing an
			// opt-in the owner would have to make again.
			rssFeedEnabled: data.has('rssFeedEnabledPresent')
				? data.get('rssFeedEnabled') === 'on'
				: undefined,
			rssNsfwEnabled: nsfwFeed,
			// Minted on the save that first turns the NSFW feed on, so the address
			// exists by the time the page reloads and can show it. Never re-minted
			// on a later save (that would silently break a subscribed reader) and
			// never cleared on turn-off — an owner who toggles it back on keeps the
			// address they already handed to their reader. Regenerating is the
			// explicit, separate action below.
			rssNsfwKey: nsfwFeed && !existingFeedKey ? mintFeedKey() : undefined,
			// Undefined unless the matching override text changed above, so each is
			// only written when that page's policy actually changed.
			privacyUpdatedAt,
			termsUpdatedAt,
			aiPageUpdatedAt,
			sonaSpecies: text('sonaSpecies', 200),
			sonaBuild: text('sonaBuild', 200),
			sonaKeyFeatures: text('sonaKeyFeatures', 500),
			// Re-parse + re-serialize the swatch JSON so only well-formed { name, hex }
			// survive, names capped like every other text field, deduped by hex,
			// then clamped to the palette cap (the UI enforces the dedupe and the
			// palette cap too, but not the name cap).
			sonaColors: data.has('sonaColors')
				? JSON.stringify(
						dedupePalette(
							parseSonaColors((data.get('sonaColors') as string) || '[]')
								.filter((c) => /^#[0-9a-fA-F]{3,8}$/.test(c.hex))
								.map((c) => ({ ...c, name: sanitizeText(c.name, 60) }))
						).slice(0, MAX_SONA_COLORS)
					)
				: undefined,
			sonaDos: text('sonaDos', 1000),
			sonaDonts: text('sonaDonts', 1000)
		});

		return { success: true };
	},

	// Mint a replacement feed key. Deliberately its own action rather than a
	// checkbox on the site form: it is destructive in a way a save is not — the
	// previous address stops working the moment this lands, and every reader
	// subscribed to it silently stops receiving anything.
	regenerateFeedKey: async ({ platform }) => {
		const db = getDb(platform!.env.DB);
		// The minted key rides back in the result so the page can show the new
		// address without reloading its data: a reload would resync every Site-tab
		// field from the server and throw away edits the owner had not saved yet.
		const key = mintFeedKey();
		await saveSettings(db, { rssNsfwKey: key });
		return { success: true, feedKey: key };
	},

	saveConnections: async ({ request, platform }) => {
		const db = getDb(platform!.env.DB);
		const data = await request.formData();

		await saveSettings(db, {
			// Unchecked checkboxes don't post a field, so absence means false.
			autoResyncEnabled: data.get('autoResyncEnabled') === 'on',
			registryOverridesLocal: data.get('registryOverridesLocal') === 'on'
		});

		return { success: true };
	},

	saveStorage: async ({ request, platform }) => {
		const db = getDb(platform!.env.DB);
		const data = await request.formData();

		const provider = data.get('storageProvider') === 'r2' ? 'r2' : 'uploadthing';
		let r2PublicUrl = sanitizeUrl(data.get('r2PublicUrl') as string) || '';
		// The public base must be an ORIGIN only. Orphan cleanup derives storage
		// keys from URL pathnames, so a path-bearing base (https://example.com/cdn)
		// would yield keys like 'cdn/artwork/x.png' that never match stored keys —
		// every referenced object would be judged an orphan on the next sweep.
		// Reject loudly rather than silently stripping the path, so an admin
		// fronting the bucket through a sub-path proxy learns it isn't supported.
		// (R2 custom domains are origin-only anyway.)
		if (r2PublicUrl) {
			let origin = '';
			try {
				const u = new URL(r2PublicUrl);
				if (u.pathname === '/' && !u.search && !u.hash) origin = u.origin;
			} catch {
				// not an absolute URL (e.g. a root-relative path) — rejected below
			}
			if (!origin) {
				return fail(400, {
					error: 'R2 public URL must be an origin only, like https://cdn.example.com — no path, query, or fragment.'
				});
			}
			r2PublicUrl = origin;
		}

		await saveSettings(db, { storageProvider: provider, r2PublicUrl });

		return {
			success: true,
			message: `Active storage provider set to ${provider === 'r2' ? 'Cloudflare R2' : 'UploadThing'}. New uploads will use it; existing images are unaffected until migrated.`
		};
	},

	syncNow: async ({ platform }) => {
		const env = platform?.env;
		const db = getDb(env!.DB);
		const renv = await resolveRegistryEnv(db, env);
		if (!isRegistryEnabled(renv)) return fail(400, { error: 'Shared registry is not configured.' });
		const settings = await getSettings(db, { fresh: true });
		let summary;
		try {
			summary = await syncArtists(db, renv, settings);
		} catch (e) {
			// A registry refusal (401/403 on a bad/revoked fork key) throws — hand the
			// registry's own reason back as data so the page renders a LOCALIZED message
			// around it, instead of a bare 500 page or an untranslated internal string. The
			// reason quotes an upstream body we don't control, so it gets the same redaction
			// (and 300-char clamp) the cron 502 body and job_run.detail get.
			// An OPAQUE refusal (a challenge page answered instead of the registry) is not
			// a key problem, however fatal: it takes the unreachable-registry wording.
			if (e instanceof RegistryRefusalError && !e.opaque)
				return fail(502, { syncRefusedReason: cleanMessage(e.reason) });
			// Any other upstream failure (every backfill search blocked, say) gets its own
			// reason field: the refusal toast tells the operator to check this site's key,
			// which is the wrong place to look when the key is fine and the registry is
			// simply unreachable.
			if (e instanceof RegistrySyncError)
				return fail(502, { syncUpstreamReason: cleanMessage(e.reason) });
			// Any other exception (a D1 error, say) must not be echoed verbatim to the
			// operator: return no payload so the page shows its generic sync-failed toast.
			return fail(500, {});
		}
		// A run can finish while most of its registry calls failed. "0 refreshed, 0 newly
		// linked" reads as "nothing to do" in that case, so pass the counts along and let
		// the page say so. Rate-limited calls are reported too (they never fail the run,
		// but a run whose every search was 429'd did no backfill either), and separately
		// from real failures — the two point the operator at different things.
		const failed = summary.searchFailed + summary.deltaFailed;
		const rateLimited = summary.rateLimited;
		// The counts go back as numbers, not a sentence: the toast is built from
		// localized parts on the page, so a ja operator doesn't get English internals.
		return {
			success: true,
			syncCounts: { refreshed: summary.refreshed, linked: summary.linked },
			...(failed > 0 || rateLimited > 0 ? { syncDegraded: { failed, rateLimited } } : {})
		};
	},

	connectRegistry: async ({ request, platform, url }) => {
		const env = platform?.env;
		const db = getDb(env!.DB);
		// A deploy-time secret already connects the fork; nothing to do here.
		if (env?.REGISTRY_API_KEY) {
			return fail(400, {
				error: 'A REGISTRY_API_KEY secret is already configured at deploy time.'
			});
		}
		// Already holding a fork key: connecting again would mint a brand-new key on
		// the registry that we can't revoke (there's no self-revocation endpoint),
		// leaving an orphan. Refuse — disconnect first to rotate.
		if (await getRawSetting(db, REGISTRY_API_KEY_SETTING)) {
			return fail(400, {
				alreadyConnected: true,
				error: 'Already connected — disconnect first to rotate the key.'
			});
		}
		const data = await request.formData();
		const signupToken = sanitizeText(data.get('signupToken') as string, 200);
		const registryUrl = sanitizeUrl(data.get('registryUrl') as string) || '';
		// Label the fork key so the registry maintainer can tell keys apart (a NULL
		// label makes registry-side hygiene guesswork). Prefer an explicit form
		// value, else the configured site name, else this site's hostname.
		const siteName = (await getRawSetting(db, 'siteName'))?.trim();
		const label =
			sanitizeText(data.get('label') as string, 200) || siteName || url.hostname;
		if (!signupToken) return fail(400, { error: 'An invite token is required to connect.' });

		const result = await registryRegisterFork({
			url: registryUrl || undefined,
			signupToken,
			label
		});
		if ('error' in result) {
			// A refused invite token is shown on the token field, not as a toast.
			if (result.code) return fail(400, { inviteError: result.code });
			return fail(400, { error: `Could not connect: ${result.error}.` });
		}

		// Store the one-time fork key (and any custom URL) in D1 so the connection
		// survives without a deploy. The key never goes back to the client.
		await setRawSetting(db, REGISTRY_API_KEY_SETTING, result.key);
		await setRawSetting(db, REGISTRY_URL_SETTING, registryUrl);
		clearSettingsCache();
		return { success: true, registryMessage: 'Connected to the shared registry.' };
	},

	disconnectRegistry: async ({ platform }) => {
		const env = platform?.env;
		const db = getDb(env!.DB);
		await setRawSetting(db, REGISTRY_API_KEY_SETTING, '');
		await setRawSetting(db, REGISTRY_URL_SETTING, '');
		clearSettingsCache();
		return { success: true, registryMessage: 'Disconnected from the shared registry.' };
	},

	// FuzzySearch key (SONA-156). A raw setting, like the registry fork key, so
	// the key stays out of the public client payload — and the action returns
	// only a flag, never the value it just stored.
	saveFuzzysearchKey: async ({ request, platform }) => {
		const db = getDb(platform!.env.DB);
		const data = await request.formData();
		const raw = data.get('fuzzysearchApiKey');
		const key = typeof raw === 'string' ? raw.trim() : '';
		// Shape check only — whether the key WORKS is answered by the first
		// lookup, which records a refusal the section then surfaces. Printable
		// ASCII: an API key with a space or a smart quote in it is a bad paste,
		// and would ride into a request header.
		if (key.length < 8 || key.length > 200 || !/^[\x21-\x7e]+$/.test(key)) {
			return fail(400, { fuzzysearchKeyError: 'invalid' });
		}
		// A new key deserves a clean slate: the old key's refusal says nothing
		// about this one. One batch, so a failed write never leaves the new key
		// with the old refusal.
		await db.batch([
			upsertSetting(db, FUZZYSEARCH_API_KEY_SETTING, key),
			upsertSetting(db, FUZZYSEARCH_KEY_REFUSED_SETTING, '')
		]);
		return { fuzzysearchKeySaved: true };
	},

	removeFuzzysearchKey: async ({ platform }) => {
		const db = getDb(platform!.env.DB);
		await db.batch([
			upsertSetting(db, FUZZYSEARCH_API_KEY_SETTING, ''),
			upsertSetting(db, FUZZYSEARCH_KEY_REFUSED_SETTING, '')
		]);
		return { fuzzysearchKeyRemoved: true };
	},

	// ReFurrer key (SONA-244). A raw setting with no deploy-secret form. The first
	// lookup that needs it answers whether it works.
	saveRefurrerKey: async ({ request, platform }) => {
		const db = getDb(platform!.env.DB);
		const raw = (await request.formData()).get('refurrerApiKey');
		const key = typeof raw === 'string' ? raw.trim() : '';
		if (!isRefurrerKeyShape(key)) return fail(400, { refurrerKeyError: 'invalid' });
		// One batch, so a failed write never leaves the new key with the old refusal.
		await db.batch([
			upsertSetting(db, REFURRER_API_KEY_SETTING, key),
			upsertSetting(db, REFURRER_KEY_REFUSED_SETTING, '')
		]);
		// The mask, so the page can show the key without reloading every setting.
		return { refurrerKeySaved: true, refurrerKeyRecord: refurrerKeyDisplayRecord(key) };
	},

	removeRefurrerKey: async ({ platform }) => {
		const db = getDb(platform!.env.DB);
		await db.batch([
			upsertSetting(db, REFURRER_API_KEY_SETTING, ''),
			upsertSetting(db, REFURRER_KEY_REFUSED_SETTING, '')
		]);
		return { refurrerKeyRemoved: true };
	},

	// The operator's other Bluesky accounts, for the lookup's own-post check
	// (SONA-243). Stored as the handles and DIDs the entries name, one per line.
	// An empty field clears the list.
	// One account at a time (SONA-243): the page lists the saved accounts and
	// adds to them, so nobody has to format a list by hand. A pasted handle,
	// @handle, profile link or DID is stored as the handle or DID it names.
	addBlueskyOtherAccount: async ({ request, platform }) => {
		const db = getDb(platform!.env.DB);
		const raw = (await request.formData()).get('account');
		const typed = typeof raw === 'string' ? raw.trim() : '';
		// What was typed goes back with the refusal, so the field keeps it.
		// Bounded: it is echoed into the page.
		const refuse = (reason: 'empty' | 'invalid' | 'duplicate' | 'full' | 'retry') =>
			fail(reason === 'retry' ? 409 : 400, {
				blueskyAccountError: reason,
				blueskyAccountDraft: typed.slice(0, 300)
			});
		if (typed === '') return refuse('empty');
		const added = parseOtherBlueskyAccounts(typed);
		if (!added || added.length !== 1) return refuse('invalid');
		// Read, check, then write only if the row is still what was read: a save
		// from another tab in between is re-read and checked again, not undone.
		for (let attempt = 0; attempt < BLUESKY_ACCOUNTS_WRITE_ATTEMPTS; attempt++) {
			const read = await getRawSetting(db, BLUESKY_OTHER_ACCOUNTS_SETTING);
			const saved = savedBlueskyOtherAccounts(read);
			if (saved.includes(added[0])) return refuse('duplicate');
			if (saved.length >= BLUESKY_OTHER_ACCOUNTS_MAX) return refuse('full');
			const stored = [...saved, added[0]].join('\n');
			if (await replaceBlueskyOtherAccounts(db, read, stored)) {
				// The list as stored goes back, so the page can show it without
				// reloading its data and resetting whatever else is being edited.
				return { blueskyAccountAdded: added[0], blueskyOtherAccounts: stored };
			}
		}
		return refuse('retry');
	},

	removeBlueskyOtherAccount: async ({ request, platform }) => {
		const db = getDb(platform!.env.DB);
		const raw = (await request.formData()).get('account');
		const account = typeof raw === 'string' ? raw : '';
		for (let attempt = 0; attempt < BLUESKY_ACCOUNTS_WRITE_ATTEMPTS; attempt++) {
			const read = await getRawSetting(db, BLUESKY_OTHER_ACCOUNTS_SETTING);
			const saved = savedBlueskyOtherAccounts(read);
			const stored = saved.filter((entry) => entry !== account).join('\n');
			// An account that is already gone (removed in another tab) is not an
			// error: the list comes back as it stands.
			if (
				stored === saved.join('\n') ||
				(await replaceBlueskyOtherAccounts(db, read, stored))
			) {
				return { blueskyAccountRemoved: account.slice(0, 300), blueskyOtherAccounts: stored };
			}
		}
		return fail(409, { blueskyAccountRemoveError: 'retry' });
	},

	saveSecurityEmail: async ({ request, platform }) => {
		const db = getDb(platform!.env.DB);
		const data = await request.formData();
		// adminEmail is a raw site_settings row, never mapped into SiteSettings.
		// Writing an empty value clears the recovery address (disables email reset);
		// a non-empty value must at least look like an email, so a typo doesn't
		// silently break recovery at send time.
		const adminEmail = sanitizeText(data.get('adminEmail') as string, 200);
		if (adminEmail && !isValidEmail(adminEmail)) {
			return fail(400, { error: 'Enter a valid email address, like you@example.com.' });
		}
		// A reset link already mailed to the previous address must stop working
		// once the operator moves recovery elsewhere, so drop any pending token in
		// the same batch that writes the new address.
		await db.batch([
			upsertSetting(db, 'adminEmail', adminEmail),
			db.delete(siteSettings).where(eq(siteSettings.key, PASSWORD_RESET_SETTING))
		]);
		return { recoveryEmailSaved: true };
	},

	// Supporter key (SONA-105). Stored as a raw setting (not in SiteSettings), so
	// the owner's key stays out of the public client payload. Only a key that
	// verifies AND isn't expired is stored — an invalid or expired paste fails
	// with a field error and persists nothing. The component localizes the error
	// from the returned code (server action errors aren't locale-aware here).
	saveSupporterKey: async ({ request, platform, locals }) => {
		const db = getDb(platform!.env.DB);
		const data = await request.formData();
		// Strip ALL whitespace: the stored key is displayed wrapped, and a paste
		// round-trip through that display injects newlines/spaces.
		const raw = typeof data.get('supporterKey') === 'string' ? (data.get('supporterKey') as string) : '';
		const token = raw.replace(/\s+/g, '');
		// supporterKeyExpiredDate is present on every failure shape (undefined for
		// non-expired) so the union stays accessible to the page's error rendering.
		if (!token) return fail(400, { supporterKeyError: 'invalid', supporterKeyExpiredDate: undefined });

		const res = await verifySupporterKey(token, new Date());
		if (!res.valid) {
			if (res.reason === 'expired') {
				return fail(400, {
					supporterKeyError: 'expired',
					supporterKeyExpiredDate: supporterKeyValidUntil(res.expiresAt.getTime(), locals.timeZone)
				});
			}
			return fail(400, { supporterKeyError: 'invalid', supporterKeyExpiredDate: undefined });
		}
		await setRawSetting(db, 'supporterKey', token);
		// The admin layout's expiry notice reads a memoized status — invalidate it
		// so this isolate reflects the new key on the very next request.
		clearSupporterKeyStatusCache();
		return { supporterKeySaved: true };
	},

	removeSupporterKey: async ({ platform }) => {
		const db = getDb(platform!.env.DB);
		await setRawSetting(db, 'supporterKey', '');
		clearSupporterKeyStatusCache();
		return { supporterKeyRemoved: true };
	},

	changePassword: async ({ request, platform, cookies }) => {
		const db = getDb(platform!.env.DB);
		const data = await request.formData();
		// Form fields can arrive as File entries; coerce non-strings to '' so a File
		// can't slip past the length check (a File's .length is undefined).
		const asStr = (v: FormDataEntryValue | null) => (typeof v === 'string' ? v : '');
		const current = asStr(data.get('currentPassword'));
		const next = asStr(data.get('newPassword'));
		const confirm = asStr(data.get('confirmPassword'));

		if (next.length < 8) {
			return fail(400, { error: 'New password must be at least 8 characters.' });
		}
		if (next !== confirm) {
			return fail(400, { error: 'New passwords do not match.' });
		}
		if (!(await verifyAdminPassword(db, platform?.env, current))) {
			return fail(401, { error: 'Current password is incorrect.' });
		}
		// D1 has no interactive transactions; db.batch() is atomic (all-or-nothing).
		// Store the new password hash AND rotate sessions in one batch, so a partial
		// failure can't leave the new credential set with old sessions still valid.
		// Revoking ALL sessions defeats any stolen token (including the current one);
		// the fresh row below keeps the admin who just changed it signed in.
		// ('adminPasswordHash' is the same site_settings key admin-auth reads.)
		const passwordHash = await hashPassword(next);
		const token = crypto.randomUUID();
		const tokenHash = await hashToken(token);
		const expiresAt = new Date(Date.now() + SESSION_DURATION * 1000).toISOString();
		await db.batch([
			db
				.insert(siteSettings)
				.values({ key: 'adminPasswordHash', value: passwordHash })
				.onConflictDoUpdate({ target: siteSettings.key, set: { value: passwordHash } }),
			db.delete(sessions),
			db.insert(sessions).values({ token: tokenHash, expiresAt }),
			// A pending reset link would otherwise still set a password over the one
			// just chosen, and the reset then signs this session out.
			db.delete(siteSettings).where(eq(siteSettings.key, PASSWORD_RESET_SETTING))
		]);
		cookies.set(SESSION_COOKIE, token, {
			path: '/',
			httpOnly: true,
			secure: !dev,
			sameSite: 'lax',
			maxAge: SESSION_DURATION
		});
		return { passwordChanged: true };
	},

	export: async ({ platform }) => {
		const db = getDb(platform!.env.DB);

		// Every content table lives here so the operator's backup is complete.
		// Excluded on purpose: sessions (auth tokens), and the observability
		// tables (job_run / metric_rollup / error_sample), which are regenerable
		// telemetry, not site content.
		const [
			allImages,
			allArtists,
			allCollections,
			allTags,
			allCharacters,
			allImageTags,
			allImageCharacters,
			allConventions,
			allFursuitPhotos,
			allStickerPacks,
			allStickers,
			allStickerEmojis,
			allVrAvatars,
			allAvatarCredits,
			allAvatarMedia,
			allAvatarPlatforms,
			allCommissions,
			allCommissionCharacters,
			settings
		] = await Promise.all([
			db.select().from(images),
			db.select().from(artists),
			db.select().from(collections),
			db.select().from(tags),
			db.select().from(characters),
			db.select().from(imageTags),
			db.select().from(imageCharacters),
			db.select().from(conventions),
			db.select().from(fursuitPhotos),
			db.select().from(stickerPacks),
			db.select().from(stickers),
			db.select().from(stickerEmojis),
			db.select().from(vrAvatars),
			db.select().from(avatarCredits),
			db.select().from(avatarMedia),
			db.select().from(avatarPlatforms),
			db.select().from(commissions),
			db.select().from(commissionCharacters),
			getSettings(db)
		]);

		const backup = {
			// v2 added conventions, fursuit photos, and the stickers tables (packs,
			// stickers, emojis) — v1 silently omitted them. v3 added the commission
			// ledger (SONA-236), which is private but still the owner's data, and
			// each artist's ledgerPrivate flag.
			version: 3,
			exportedAt: new Date().toISOString(),
			settings,
			images: allImages,
			artists: allArtists,
			collections: allCollections,
			tags: allTags,
			characters: allCharacters,
			imageTags: allImageTags,
			imageCharacters: allImageCharacters,
			conventions: allConventions,
			fursuitPhotos: allFursuitPhotos,
			stickerPacks: allStickerPacks,
			stickers: allStickers,
			stickerEmojis: allStickerEmojis,
			vrAvatars: allVrAvatars,
			avatarCredits: allAvatarCredits,
			avatarMedia: allAvatarMedia,
			avatarPlatforms: allAvatarPlatforms,
			commissions: allCommissions,
			commissionCharacters: allCommissionCharacters
		};

		return { success: true, export: JSON.stringify(backup, null, 2) };
	},

	resetTags: async ({ platform }) => {
		const db = getDb(platform!.env.DB);
		await db.delete(imageTags);
		await db.delete(tags);
		return { success: true, message: 'All tags removed.' };
	},

	clearCache: async ({ platform }) => {
		// Dev shares the live UploadThing token; "orphans" in a dev DB may still be
		// referenced by prod, so only allow this from production.
		if (dev) {
			return fail(400, {
				error: 'Clear cache is disabled in dev — it would delete from the live UploadThing account that production uses.'
			});
		}

		const db = getDb(platform!.env.DB);

		try {
			const settings = await getSettings(db);
			// The reference set is EVERY URL-bearing column in the schema plus the
			// URL-ish settings — not just images.imageUrl. Anything missed there
			// (sticker files, thumbnails, avatars, covers) would be deleted as an
			// "orphan". See collectReferencedUrls + its completeness guard test.
			const referenced = await collectReferencedUrls(db, settings);
			// Remove orphans from every configured provider (R2 + UploadThing), but
			// only objects older than an hour: /api/upload stores bytes before any
			// D1 row exists, so an upload racing this button would look orphaned.
			// The button's purpose is stale junk, not just-uploaded bytes.
			const { deleted, errors } = await deleteOrphansAll(platform?.env, settings, referenced, {
				olderThan: new Date(Date.now() - 60 * 60 * 1000)
			});
			// A configured provider failing mid-cleanup used to be swallowed as
			// "not configured" — surface it so the admin isn't told success.
			if (errors.length) {
				return fail(500, { error: `Failed to clear cache: ${errors.join('; ')}` });
			}
			return {
				success: true,
				message: deleted === 0 ? 'No orphaned files found.' : `Deleted ${deleted} orphaned file${deleted === 1 ? '' : 's'}.`
			};
		} catch (e) {
			return fail(500, { error: `Failed to clear cache: ${e instanceof Error ? e.message : 'unknown error'}` });
		}
	},

	deleteAll: async ({ platform }) => {
		// Shares the live UploadThing token in dev — refuse there.
		if (dev) {
			return fail(400, {
				error: 'Delete all is disabled in dev — it would wipe the live UploadThing account that production uses.'
			});
		}

		const db = getDb(platform!.env.DB);
		const settings = await getSettings(db);
		const imageCount = (await db.select({ imageUrl: images.imageUrl }).from(images)).length;

		// Delete from D1 — every content table the backup exports, so "delete all"
		// means all. Order matters: vr_avatars and sticker_packs reference
		// characters/artists WITHOUT cascade, so they go before those deletes or
		// the FK checks refuse the wipe. Each cascades its own children
		// (credits/media/platforms; stickers → sticker_emojis). Commission entries
		// reference artists without cascade too, and cascade their character links.
		// One batch, so a failure part-way leaves everything in place instead of a
		// half-wiped site (D1 runs a batch as one transaction, in order).
		await db.batch([
			db.delete(commissions),
			db.delete(vrAvatars),
			db.delete(stickerPacks),
			db.delete(fursuitPhotos),
			db.delete(conventions),
			db.delete(imageTags),
			db.delete(imageCharacters),
			db.delete(images),
			db.delete(tags),
			db.delete(characters),
			db.delete(collections),
			db.delete(artists),
		]);

		// The wiped tables feed the per-isolate nav/tab probe caches — clear them
		// all so this isolate's nav drops the sections immediately (same convention
		// as clearSettingsCache after a settings write).
		clearVrTabCache();
		clearStickerTabCache();
		clearCollectionsNavCache();
		clearFursuitPhotosCache();

		// With no DB rows left, every stored object is an orphan — wipe both stores.
		// Deliberately fail-soft: don't fail the wipe if storage cleanup errors
		// (deleteOrphansAll reports provider errors instead of throwing).
		const filesDeleted = (await deleteOrphansAll(platform?.env, settings, [])).deleted;

		return {
			success: true,
			message: `Deleted ${imageCount} images, ${filesDeleted} stored files, and all metadata.`
		};
	}
} satisfies Actions;
