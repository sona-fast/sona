// The save-time duplicate source link check (SONA-245), as the admin pages see
// it. The server half is src/lib/server/source-clash.ts.

/** Another piece whose source link is the one being saved: the piece itself
 * (the root of its variant set), whichever row of the set carries the link. */
export interface SourceDuplicate {
	imageId: number;
	title: string;
	/** The stored thumbnail, else the full image, else null. */
	thumbnailUrl: string | null;
	artistId: number | null;
	artistName: string | null;
	width: number | null;
	height: number | null;
	/** How many variants the piece has. Null when the count couldn't be read. */
	variantCount: number | null;
	/** The day the piece was added, YYYY-MM-DD, or null. */
	addedOn: string | null;
	/** What the edit page's "Make this a variant" copies into empty fields. */
	commissionedAt: string | null;
	sourcePostUrl: string | null;
}

/** The 409's payload: the link as submitted, and every other piece using it,
 * in id order. */
export interface SourceClashRefusal {
	url: string;
	pieces: SourceDuplicate[];
}

/** The form field that says the owner chose "Save anyway". */
export const CONFIRM_SOURCE_CLASH = 'confirmSourceClash';

/**
 * Whether a "Save anyway" still answers the 409 it was given: the source field
 * as it is now becomes the same link the server checked (`refusal.url`). The
 * owner can edit the field while the save is out or behind a second question,
 * and an answer for the old link must not skip the check for the new one.
 *
 * Mirrors what sanitizeUrl does to the field before the check: C0 controls
 * and DEL stripped, trimmed, and https:// added to a link typed without a
 * scheme. It has to, or an unchanged link typed without https:// would never
 * match and every Save anyway would ask again. Anything else counts as
 * changed, which costs one more ask.
 */
export function sourceClashStillHolds(currentValue: string, refusal: unknown): boolean {
	const url = refusal && typeof refusal === 'object' ? (refusal as { url?: unknown }).url : undefined;
	if (typeof url !== 'string' || !url) return false;
	const cleaned = currentValue.replace(/[\u0000-\u001F\u007F]/g, '').trim();
	if (!cleaned) return false;
	const lower = cleaned.toLowerCase();
	const rootRelative = cleaned.startsWith('/') && !cleaned.startsWith('//') && !cleaned.startsWith('/\\');
	const hasScheme = lower.startsWith('http://') || lower.startsWith('https://');
	return (rootRelative || hasScheme ? cleaned : `https://${cleaned}`) === url;
}

/** Why the edit page's "Make this a variant" can't apply to the piece being
 * edited, or null when it can. Each reason is one the save refuses: a piece
 * with variants of its own, and, for a piece that isn't a variant yet, one
 * linked to a commission entry or set as the owner's reference sheet. */
export function variantBlockReason(piece: {
	hasVariants: boolean;
	isVariant: boolean;
	linkedToEntry: boolean;
	isReference: boolean;
}): 'has_variants' | 'linked' | 'reference' | null {
	if (piece.hasVariants) return 'has_variants';
	if (piece.isVariant) return null;
	if (piece.linkedToEntry) return 'linked';
	if (piece.isReference) return 'reference';
	return null;
}

/** The fields "Make this a variant" fills on the edit page: each one only when
 * it's empty, so nothing the owner typed or saved is overwritten. */
export function variantFill(
	current: { artistId: string | number; commissionedAt: string; sourcePostUrl: string },
	parent: Pick<SourceDuplicate, 'artistId' | 'commissionedAt' | 'sourcePostUrl'>
): { artistId?: number; commissionedAt?: string; sourcePostUrl?: string } {
	const fill: { artistId?: number; commissionedAt?: string; sourcePostUrl?: string } = {};
	if (current.artistId === '' && parent.artistId !== null) fill.artistId = parent.artistId;
	if (!current.commissionedAt.trim() && parent.commissionedAt) fill.commissionedAt = parent.commissionedAt;
	if (!current.sourcePostUrl.trim() && parent.sourcePostUrl) fill.sourcePostUrl = parent.sourcePostUrl;
	return fill;
}
