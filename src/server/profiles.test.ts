import assert from "node:assert/strict";
import test from "node:test";
import { gamePresenceInput, PROFILE_SECTIONS } from "./profiles.ts";

test("PROFILE_SECTIONS includes playing", () => {
	assert.ok((PROFILE_SECTIONS as readonly string[]).includes("playing"));
});

test("gamePresenceInput accepts valid games and normalizes whitespace", () => {
	const parsed = gamePresenceInput.parse({
		id: "  run3  ",
		title: "  Run 3  ",
		type: "flash",
		author: "   ",
		thumbnail: "https://example.com/cover.png",
	});
	assert.deepEqual(parsed, {
		id: "run3",
		title: "Run 3",
		type: "flash",
		author: undefined,
		thumbnail: "https://example.com/cover.png",
	});
});

test("gamePresenceInput rejects empty fields, non-https thumbnails, and bad types", () => {
	assert.equal(gamePresenceInput.safeParse({ id: "", title: "Run 3" }).success, false);
	assert.equal(gamePresenceInput.safeParse({ id: "run3", title: "   " }).success, false);
	assert.equal(gamePresenceInput.safeParse({ id: "run3", title: "Run 3", thumbnail: "javascript:alert(1)" }).success, false);
	assert.equal(gamePresenceInput.safeParse({ id: "run3", title: "Run 3", thumbnail: "data:image/png;base64,abc" }).success, false);
	assert.equal(gamePresenceInput.safeParse({ id: "run3", title: "Run 3", type: "dos" }).success, false);
});
