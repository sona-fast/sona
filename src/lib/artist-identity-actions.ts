// What the owner can do with an identified artist (SONA-244): import the registry
// artist it names, or share a new one with the registry. Kept apart from the
// lookup itself, which runs in unit tests where $app/forms doesn't resolve.

import { deserialize } from '$app/forms';
import { resultToPrefill } from './registry-search';
import type { RegistryCandidate } from './artist-identity';

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** Save a registry artist to this site, with the body New Artist sends for one
 * picked there. Null when the site didn't save it. `status` is 'linked' or 'reused'
 * when the site already had them: their name and links are the registry's now. */
export async function importRegistryArtist(
	artist: RegistryCandidate,
	fetchFn: typeof fetch = fetch
): Promise<{ id: number; name: string; status: string | null } | null> {
	const { pulled, ...fields } = resultToPrefill(artist);
	try {
		const res = await fetchFn('/api/artists', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				...fields,
				globalId: pulled.globalId,
				registryVersion: pulled.version,
				avatarUrl: pulled.avatarUrl
			})
		});
		if (!res.ok) return null;
		const saved = (await res.json()) as { id?: unknown; name?: unknown; status?: unknown };
		if (typeof saved.id !== 'number' || !isText(saved.name)) return null;
		return { id: saved.id, name: saved.name, status: isText(saved.status) ? saved.status : null };
	} catch {
		return null;
	}
}

export type ShareResult = { ok: true } | { ok: false; reason: string | null; confirmPrivate: boolean };

/** The same limit New Artist puts on a refusal: the text can be the registry's. */
const REASON_MAX = 300;

/** Send an artist to the registry's moderators, through the same action as the
 * Share button in Artists. `reason` is what the action said, where it said why. The
 * action asks before it shares an artist marked Keep private: `confirmPrivate`
 * comes back true, and passing it in is the owner's yes. */
export async function shareArtist(
	id: number,
	confirmPrivate = false,
	fetchFn: typeof fetch = fetch
): Promise<ShareResult> {
	const body = new FormData();
	body.append('id', String(id));
	if (confirmPrivate) body.append('confirmPrivate', '1');
	try {
		const res = await fetchFn('/admin/artists?/submitToRegistry', {
			method: 'POST',
			headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
			body
		});
		const result = deserialize(await res.text());
		if (result.type === 'success') return { ok: true };
		const data = result.type === 'failure' ? result.data : null;
		return {
			ok: false,
			reason: isText(data?.error) ? data.error.slice(0, REASON_MAX) : null,
			confirmPrivate: data?.confirmPrivate === true
		};
	} catch {
		return { ok: false, reason: null, confirmPrivate: false };
	}
}
