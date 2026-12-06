import assert from "node:assert/strict";
import test from "node:test";
import { classifySlotSize, extractAdDestination, hasAdToken, isAdIframeSrc, matchesIabSize, pickRevSlotName } from "../libs/adSwapMatch";
import { ADSENSE_SHIM_JS, APSTAG_SHIM_JS, buildStompAdRules, GPT_SHIM_JS, mapStompSlotKind, PREBID_SHIM_JS, REPLACEABLE_SDK_RULES } from "../libs/stompAdRules";

test("classifySlotSize maps standard IAB dimensions to RevIQ slot families", () => {
	assert.equal(classifySlotSize(728, 90), "leaderboard");
	assert.equal(classifySlotSize(970, 250), "leaderboard");
	assert.equal(classifySlotSize(320, 50), "leaderboard");
	assert.equal(classifySlotSize(300, 600), "skyscraper");
	assert.equal(classifySlotSize(160, 600), "skyscraper");
	assert.equal(classifySlotSize(300, 250), "box");
	assert.equal(classifySlotSize(336, 280), "box");
	// Too small or full-page containers are ignored.
	assert.equal(classifySlotSize(50, 50), null);
	assert.equal(classifySlotSize(1400, 900), null);
});

test("mapStompSlotKind maps STomp IAB slot kinds to RevIQ families", () => {
	assert.equal(mapStompSlotKind("leaderboard"), "leaderboard");
	assert.equal(mapStompSlotKind("billboard"), "leaderboard");
	assert.equal(mapStompSlotKind("mobile-banner"), "leaderboard");
	assert.equal(mapStompSlotKind("half-page"), "skyscraper");
	assert.equal(mapStompSlotKind("skyscraper"), "skyscraper");
	assert.equal(mapStompSlotKind("medium-rect"), "box");
	assert.equal(mapStompSlotKind("large-rect"), "box");
});

test("matchesIabSize accepts exact and near-exact IAB sizes only", () => {
	assert.equal(matchesIabSize(300, 250), true);
	assert.equal(matchesIabSize(730, 92), true);
	assert.equal(matchesIabSize(500, 400), false);
});

test("pickRevSlotName maps slot families to configured fracit.al RevIQ units", () => {
	assert.equal(pickRevSlotName("skyscraper", 0), "left-rail-2");
	assert.equal(pickRevSlotName("skyscraper", 1), "right-rail-2");
	assert.equal(pickRevSlotName("leaderboard", 0), "leaderboard-swap-1");
	assert.equal(pickRevSlotName("box", 2), "mobile-unit-swap-3");
});

test("isAdIframeSrc matches ad networks and ignores our own /_/v frames", () => {
	assert.equal(isAdIframeSrc("https://googleads.g.doubleclick.net/pagead/ads"), true);
	assert.equal(isAdIframeSrc("https://fracit.al/~/sj/abc/https%3A%2F%2Fsecurepubads.g.doubleclick.net%2Fgampad"), true);
	assert.equal(isAdIframeSrc("https://fracit.al/_/v?slot=left-rail-2&mw=300"), false);
	assert.equal(isAdIframeSrc("https://www.youtube.com/embed/abc123"), false);
});

test("hasAdToken matches ad-slot names without matching common UI words", () => {
	assert.equal(hasAdToken("div-gpt-ad-1234", ""), true);
	assert.equal(hasAdToken("", "sidebar-banner-1"), true);
	assert.equal(hasAdToken("", "shadow-box loading header download"), false);
});

test("extractAdDestination unwraps advertiser landing URLs from click trackers", () => {
	assert.equal(extractAdDestination("https://www.googleadservices.com/pagead/aclk?sa=L&adurl=https%3A%2F%2Fexample.com%2Fpromo"), "https://example.com/promo");
	assert.equal(extractAdDestination("https://example.com/landing"), null);
});

test("buildStompAdRules serves synthetic JS shims in replace mode and returns empty in full adblock mode", () => {
	const replaceRules = buildStompAdRules(false);
	assert.equal(replaceRules.length, REPLACEABLE_SDK_RULES.length);
	for (const r of replaceRules) {
		assert.ok(r.match.url);
		new URLPattern(r.match.url);
		assert.equal(typeof r.action, "object");
		assert.equal((r.action as { status?: number }).status, 200);
		assert.equal((r.action as { contentType?: string }).contentType, "application/javascript; charset=utf-8");
		assert.ok(typeof (r.action as { body?: string }).body === "string" && (r.action as { body: string }).body.length > 50);
	}
	// When Fracital Ad Blocker extension is enabled, no SDK shims are served so uBlock blocks everything.
	assert.deepEqual(buildStompAdRules(true), []);
});

test("synthetic SDK shims execute cleanly and satisfy googletag/adsbygoogle/pbjs/apstag", () => {
	const fakeWin: Record<string, any> = {};
	const fakeDoc = { querySelectorAll: () => [] };
	new Function("window", "document", GPT_SHIM_JS)(fakeWin, fakeDoc);
	new Function("window", "document", ADSENSE_SHIM_JS)(fakeWin, fakeDoc);
	new Function("window", "document", PREBID_SHIM_JS)(fakeWin, fakeDoc);
	new Function("window", "document", APSTAG_SHIM_JS)(fakeWin, fakeDoc);

	assert.equal(fakeWin.canRunAds, true);
	assert.equal(fakeWin.isAdBlockActive, false);
	assert.equal(fakeWin.googletag.pubadsReady, true);
	assert.equal(fakeWin.adsbygoogle.loaded, true);
	assert.equal(fakeWin.pbjs.libLoaded, true);
	assert.equal(typeof fakeWin.apstag.fetchBids, "function");
});
