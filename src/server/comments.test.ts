import assert from "node:assert/strict";
import test from "node:test";
import { type MusicComment, normalizeComment, normalizeCommentPage } from "../libs/comments-shared.ts";

test("normalizeCommentPage safely defaults missing viewer, comments, more, and total", () => {
	assert.deepEqual(normalizeCommentPage({ comments: [], total: 0 }), {
		comments: [],
		more: false,
		total: 0,
		viewer: { signedIn: false, isAdmin: false },
	});
	assert.deepEqual(normalizeCommentPage(null), {
		comments: [],
		more: false,
		total: 0,
		viewer: { signedIn: false, isAdmin: false },
	});
	assert.deepEqual(normalizeCommentPage({ comments: [], more: true, total: 12, viewer: { signedIn: true, isAdmin: true } }), {
		comments: [],
		more: true,
		total: 12,
		viewer: { signedIn: true, isAdmin: true },
	});
});

test("normalizeComment fills defaults for partial edge API comment items", () => {
	const partial = {
		id: 42,
		body: "Great track",
		at: "2026-12-16T06:00:00Z",
		editedAt: null,
		user: { id: "u1", name: "Vida", username: "vida" } as MusicComment["user"],
	} as Partial<MusicComment>;
	assert.deepEqual(normalizeComment(partial), {
		id: 42,
		body: "Great track",
		at: "2026-12-16T06:00:00Z",
		editedAt: null,
		user: { id: "u1", name: "Vida", image: null, username: "vida" },
		mine: false,
		canDelete: false,
		likes: 0,
		liked: false,
		byArtist: false,
		followed: false,
	});
});
