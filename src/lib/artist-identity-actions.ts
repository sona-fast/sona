// What the owner can do with an identified artist (SONA-244): import the registry
// artist it names, or share a new one with the registry. Kept apart from the
// lookup itself, which runs in unit tests where $app/forms doesn't resolve.

import { deserialize } from '$app/forms';
import { resultToPrefill } from './registry-search';
import type { RegistryCandidate } from './artist-identity';

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** Save a registry artist to this site, with the body New Artist sends for one
 * picked there. Null when the site didn't save it. */
export async function importRegistryArtist(
	artist: RegistryCandidate,
	fetchFn: typeof fetch = fetch
): Promise<{ id: number; name: string } | null> {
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
		const saved = (await res.json()) as { id?: unknown; name?: unknown };
		return typeof saved.id === 'number' && isText(saved.name) ? { id: saved.id, name: saved.name } : null;
	} catch {
		return null;
	}
}

export type ShareResult = { ok: true } | { ok: false; reason: string | null };

/** Send an artist to the registry's moderators, through the same action as the
 * Share button in Artists. `reason` is what the action said, where it said why. */
export async function shareArtist(id: number, fetchFn: typeof fetch = fetch): Promise<ShareResult> {
	const body = new FormData();
	body.append('id', String(id));
	try {
		const res = await fetchFn('/admin/artists?/submitToRegistry', {
			method: 'POST',
			headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
			body
		});
		const result = deserialize(await res.text());
		if (result.type === 'success') return { ok: true };
		const reason = result.type === 'failure' ? result.data?.error : null;
		return { ok: false, reason: isText(reason) ? reason : null };
	} catch {
		return { ok: false, reason: null };
	}
}
