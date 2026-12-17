import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCommentPage } from "../libs/comments-shared.ts";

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
