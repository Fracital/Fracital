/** Pure comment types and response normalizer shared safely across client and tests. */

/** What a comment is on: a song (its title) or an album (its name), by the main artist. */
export interface CommentTarget {
	kind: "song" | "album";
	name: string;
	artist: string;
}

export interface MusicComment {
	id: number;
	body: string;
	at: string;
	editedAt: string | null;
	user: { id: string; name: string; image: string | null; username: string | null };
	/** The viewer wrote it (so they can edit it). */
	mine: boolean;
	/** The viewer can delete it (theirs, or they're an admin). */
	canDelete: boolean;
	likes: number;
	/** The viewer liked it. */
	liked: boolean;
	/** Written by a member of the song's (or album's) verified artist page. */
	byArtist: boolean;
	/** The viewer follows its author. */
	followed: boolean;
}

export type CommentSort = "newest" | "oldest" | "top" | "relevant" | "friends";
export type CommentFilter = "mine" | "artist" | "timestamps";

/** How to list comments: the order, an optional filter, and optionally only one person's. */
export interface CommentListOptions {
	sort: CommentSort;
	filter?: CommentFilter;
	/** A user id: only their comments. */
	by?: string;
}

export interface CommentPage {
	comments: MusicComment[];
	more: boolean;
	total: number;
	viewer: { signedIn: boolean; isAdmin: boolean };
}

export interface ReportedComment extends MusicComment {
	kind: "song" | "album";
	target: string;
	reports: number;
	reasons: string[];
	lastReport: string;
}

/** Normalizes any partial/stubbed `/api/comments` response so missing `viewer` or `comments` never crashes the UI. */
export function normalizeCommentPage(raw: Partial<CommentPage> | null | undefined): CommentPage {
	const list = Array.isArray(raw?.comments) ? raw.comments : [];
	const total = Number(raw?.total);
	return {
		comments: list,
		more: Boolean(raw?.more),
		total: Number.isFinite(total) ? total : list.length,
		viewer: {
			signedIn: Boolean(raw?.viewer?.signedIn),
			isAdmin: Boolean(raw?.viewer?.isAdmin),
		},
	};
}
