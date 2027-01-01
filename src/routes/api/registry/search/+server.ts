import { json } from '@sveltejs/kit';
import { getDb } from '$lib/server/db';
import { isRegistryEnabled, registrySearch, resolveRegistryEnv, toRegResults } from '$lib/server/registry';
import type { RequestHandler } from './$types';

// GET /api/registry/search?q=<name>   (admin-only via hooks)
// GET /api/registry/search?handle=<url-or-handle>
//
// Thin proxy so the admin UI (NewArtistDialog) can search the shared registry to
// pull an existing artist instead of re-entering them — by name (`q`) or by a
// pasted social URL / @handle (`handle`, the registry normalizes it, same param
// artist-sync's backfill uses). Returns [] when the registry is disabled or
// unreachable — the dialog just falls back to manual entry.
export const GET: RequestHandler = async ({ url, platform }) => {
	const env = platform?.env;
	const renv = await resolveRegistryEnv(getDb(env!.DB), env);
	if (!isRegistryEnabled(renv)) return json({ enabled: false, artists: [] });

	const handle = (url.searchParams.get('handle') ?? '').trim();
	const q = (url.searchParams.get('q') ?? '').trim();
	// Handle search takes precedence when supplied; both gate on min length 2.
	// Cap the handle at 200 chars — a real handle/profile URL is far shorter, so
	// anything longer is junk we won't proxy to the registry.
	if (handle.length >= 2 && handle.length <= 200) {
		const results = await registrySearch(renv, { handle });
		return json({ enabled: true, artists: toRegResults(results).slice(0, 10) });
	}
	if (q.length < 2) return json({ enabled: true, artists: [] });

	const results = await registrySearch(renv, { q });
	return json({ enabled: true, artists: toRegResults(results).slice(0, 10) });
};
