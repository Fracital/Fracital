import assert from "node:assert/strict";
import test from "node:test";
import { isSafeAnnouncementActionUrl, matchesAnnouncementView, resolveAnnouncementView } from "../libs/announcements-shared.ts";
import { announcementInputSchema } from "./announcements.ts";

test("isSafeAnnouncementActionUrl allows about: and http(s) URLs and rejects unsafe schemes", () => {
	assert.equal(isSafeAnnouncementActionUrl(""), true);
	assert.equal(isSafeAnnouncementActionUrl("about:store"), true);
	assert.equal(isSafeAnnouncementActionUrl("about:blog?post=launch"), true);
	assert.equal(isSafeAnnouncementActionUrl("https://fracital.xyz/updates"), true);
	assert.equal(isSafeAnnouncementActionUrl("http://localhost:5173"), true);

	assert.equal(isSafeAnnouncementActionUrl("javascript:alert(1)"), false);
	assert.equal(isSafeAnnouncementActionUrl("data:text/html,<script>alert(1)</script>"), false);
	assert.equal(isSafeAnnouncementActionUrl("vbscript:msgbox(1)"), false);
	assert.equal(isSafeAnnouncementActionUrl("about:blank<script>"), false);
});

test("resolveAnnouncementView and matchesAnnouncementView route views accurately", () => {
	assert.equal(resolveAnnouncementView("about:newtab"), "newtab");
	assert.equal(resolveAnnouncementView("about:newtab?fyp"), "newtab");
	assert.equal(resolveAnnouncementView("about:games?g=123"), "games");
	assert.equal(resolveAnnouncementView("about:music?player"), "music");
	assert.equal(resolveAnnouncementView("about:player"), "music");
	assert.equal(resolveAnnouncementView("about:store"), "store");
	assert.equal(resolveAnnouncementView("https://example.com/"), "web");

	assert.equal(matchesAnnouncementView([], "https://example.com/"), true);
	assert.equal(matchesAnnouncementView(["newtab"], "about:newtab?fyp"), true);
	assert.equal(matchesAnnouncementView(["newtab"], "about:games"), false);
	assert.equal(matchesAnnouncementView(["newtab", "games"], "about:games"), true);
	assert.equal(matchesAnnouncementView(["web"], "https://example.com/"), true);
});

test("announcementInputSchema validates fields and normalizes optional values", () => {
	const ok = announcementInputSchema.safeParse({
		title: "  Server update live  ",
		message: "  Fresh themes just dropped!  ",
		kind: "toast",
		tone: "accent",
		accent: "#FB74FE",
		actionLabel: "Open Store",
		actionUrl: "about:store",
		dismissible: true,
		autoHideSeconds: 15,
		audience: "all",
		placement: "inline",
		targetViews: ["newtab", "newtab", "store"],
		status: "live",
		expiresAt: null,
	});
	assert.equal(ok.success, true);
	if (ok.success) {
		assert.equal(ok.data.title, "Server update live");
		assert.equal(ok.data.accent, "#fb74fe");
		assert.equal(ok.data.autoHideSeconds, 15);
		assert.equal(ok.data.placement, "inline");
		assert.deepEqual(ok.data.targetViews, ["newtab", "store"]);
	}

	assert.equal(announcementInputSchema.safeParse({ title: "   " }).success, false);
	assert.equal(announcementInputSchema.safeParse({ title: "Hi", accent: "red" }).success, false);
	assert.equal(announcementInputSchema.safeParse({ title: "Hi", actionUrl: "javascript:void(0)" }).success, false);
	assert.equal(announcementInputSchema.safeParse({ title: "Hi", autoHideSeconds: 999 }).success, false);
	assert.equal(announcementInputSchema.safeParse({ title: "Hi", placement: "mars" }).success, false);
	assert.equal(announcementInputSchema.safeParse({ title: "Hi", targetViews: ["unknown"] }).success, false);
});
