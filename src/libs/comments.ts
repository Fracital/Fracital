import { meFetch } from "./auth";
import { type CommentListOptions, type CommentPage, type CommentTarget, type MusicComment, normalizeComment, normalizeCommentPage, type ReportedComment } from "./comments-shared";

export * from "./comments-shared";

const query = (target: CommentTarget, options: CommentListOptions, offset: number) =>
	new URLSearchParams({ kind: target.kind, name: target.name, artist: target.artist, sort: options.sort, ...(options.filter ? { filter: options.filter } : {}), ...(options.by ? { by: options.by } : {}), ...(offset ? { offset: String(offset) } : {}) });

/** Song and album comments: anyone reads them; posting, editing, deleting and reporting need an account. */
export const comments = {
	list: (target: CommentTarget, options: CommentListOptions, offset = 0) => meFetch<Partial<CommentPage>>(`/api/comments?${query(target, options, offset)}`).then(normalizeCommentPage),
	like: (id: number, liked: boolean) => meFetch<{ ok: true }>(`/api/me/comments/${id}/like`, { method: liked ? "POST" : "DELETE" }),
	follow: (userId: string, following: boolean) => meFetch<{ ok: true }>(`/api/me/follows/${encodeURIComponent(userId)}`, { method: following ? "POST" : "DELETE" }),
	post: (target: CommentTarget, body: string) => meFetch<{ comment: Partial<MusicComment> }>("/api/me/comments", { method: "POST", body: JSON.stringify({ ...target, body }) }).then(res => ({ comment: normalizeComment(res?.comment) })),
	edit: (id: number, body: string) => meFetch<{ comment: Partial<MusicComment> }>(`/api/me/comments/${id}`, { method: "PATCH", body: JSON.stringify({ body }) }).then(res => ({ comment: normalizeComment(res?.comment) })),
	remove: (id: number) => meFetch<{ ok: true }>(`/api/me/comments/${id}`, { method: "DELETE" }),
	report: (id: number, reason?: string) => meFetch<{ ok: true; reported: boolean }>(`/api/me/comments/${id}/report`, { method: "POST", body: JSON.stringify({ reason }) }),
	/** Admins: reported comments, most reported first. */
	reports: () => meFetch<{ reports: ReportedComment[] }>("/api/admin/comment-reports"),
	dismiss: (id: number) => meFetch<{ ok: true }>(`/api/admin/comment-reports/${id}`, { method: "DELETE" }),
};

/** "just now", "5m", "3h", "2d", then the date. */
export const commentAge = (iso: string) => {
	const ts = new Date(iso).getTime();
	if (!Number.isFinite(ts)) return "just now";
	const s = (Date.now() - ts) / 1000;
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	if (s < 86400) return `${Math.floor(s / 3600)}h`;
	if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
	return new Date(ts).toLocaleDateString();
};
