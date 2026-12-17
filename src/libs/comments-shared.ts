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

/** Normalizes a partial comment item (e.g. from the edge C API) so all expected fields exist. */
export function normalizeComment(raw: Partial<MusicComment> | null | undefined): MusicComment {
	const user = raw?.user;
	const likes = Number(raw?.likes);
	return {
		id: Number(raw?.id) || 0,
		body: typeof raw?.body === "string" ? raw.body : "",
		at: typeof raw?.at === "string" && raw.at ? raw.at : new Date().toISOString(),
		editedAt: typeof raw?.editedAt === "string" && raw.editedAt ? raw.editedAt : null,
		user: {
			id: typeof user?.id === "string" ? user.id : "",
			name: typeof user?.name === "string" && user.name ? user.name : "Unknown",
			image: typeof user?.image === "string" && user.image ? user.image : null,
			username: typeof user?.username === "string" && user.username ? user.username : null,
		},
		mine: Boolean(raw?.mine),
		canDelete: Boolean(raw?.canDelete),
		likes: Number.isFinite(likes) ? likes : 0,
		liked: Boolean(raw?.liked),
		byArtist: Boolean(raw?.byArtist),
		followed: Boolean(raw?.followed),
	};
}

/** Normalizes any partial/stubbed `/api/comments` response so missing `viewer` or `comments` never crashes the UI. */
export function normalizeCommentPage(raw: Partial<CommentPage> | null | undefined): CommentPage {
	const list = Array.isArray(raw?.comments) ? raw.comments.map(c => normalizeComment(c)) : [];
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
