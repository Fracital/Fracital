import assert from "node:assert/strict";
import test from "node:test";
import { classifySlotSize, extractAdDestination, hasAdToken, isAdIframeSrc, matchesIabSize, pickRevSlotName } from "../libs/adSwapMatch";
import { AD_SHIM_HOOK_SOURCE, BULLSHIT_BLOCK_PATTERNS, buildStompAdRules, REPLACEABLE_SDK_PATTERNS } from "../libs/stompAdReplace";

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

test("buildStompAdRules 200-shims replaceable SDKs and blocks non-replaceable junk by default, blocks all when adblock is on", () => {
	const replaceRules = buildStompAdRules(false);
	assert.equal(replaceRules.length, REPLACEABLE_SDK_PATTERNS.length + BULLSHIT_BLOCK_PATTERNS.length);
	// Replaceable SDKs (GPT, AdSense, APS, Prebid) get empty 200 OK in replace mode
	for (let i = 0; i < REPLACEABLE_SDK_PATTERNS.length; i++) {
		assert.deepEqual(replaceRules[i].action, { status: 200 });
	}
	// Non-replaceable junk (Admiral, popunders, Taboola, trackers) is always blocked
	for (let i = REPLACEABLE_SDK_PATTERNS.length; i < replaceRules.length; i++) {
		assert.equal(replaceRules[i].action, "block");
	}
	// When Fracital Ad Blocker extension is enabled, replaceable SDKs switch to block too
	const fullBlockRules = buildStompAdRules(true);
	assert.ok(fullBlockRules.every(r => r.action === "block"));
	// Every rule URL must compile cleanly as a URLPattern
	for (const r of replaceRules) {
		assert.ok(r.match.url);
		new URLPattern(r.match.url);
	}
});

test("AD_SHIM_HOOK_SOURCE runs as a STomp hook body and installs googletag/adsbygoogle/pbjs/apstag shims", () => {
	const fn = new Function(AD_SHIM_HOOK_SOURCE);
	const fakeWin: Record<string, any> = {
		document: { getElementById: () => null, querySelectorAll: () => [] },
		dispatchEvent: () => true,
	};
	fn.call(fakeWin, { isTop: true, nested: false, kind: "document", window: fakeWin });
	assert.equal(fakeWin.__rsInit, 1);
	assert.equal(fakeWin.canRunAds, true);
	assert.equal(fakeWin.isAdBlockActive, false);
	assert.equal(fakeWin.googletag.pubadsReady, true);
	assert.equal(fakeWin.adsbygoogle.loaded, true);
	assert.equal(fakeWin.pbjs.libLoaded, true);
	assert.equal(typeof fakeWin.apstag.fetchBids, "function");
});

test("AD_SHIM_HOOK_SOURCE strips YouTube adPlacements/playerAds/adSlots from ytInitialPlayerResponse", () => {
	const fn = new Function(AD_SHIM_HOOK_SOURCE);
	const fakeWin: Record<string, any> = {
		document: { readyState: "loading", getElementById: () => null, querySelectorAll: () => [] },
		addEventListener: () => undefined,
		dispatchEvent: () => true,
		setInterval: () => 0,
		setTimeout: () => 0,
	};
	fn.call(fakeWin, { isTop: true, nested: false, kind: "document", origin: "https://www.youtube.com", window: fakeWin });
	fakeWin.ytInitialPlayerResponse = {
		videoDetails: { title: "Demo" },
		adPlacements: [{ adPlacementRenderer: {} }],
		playerAds: [{ playerLegacyDesktopWatchAdsRenderer: {} }],
		adSlots: [{ adSlotRenderer: {} }],
	};
	assert.deepEqual(fakeWin.ytInitialPlayerResponse.adPlacements, []);
	assert.deepEqual(fakeWin.ytInitialPlayerResponse.playerAds, []);
	assert.deepEqual(fakeWin.ytInitialPlayerResponse.adSlots, []);
	assert.equal(fakeWin.ytInitialPlayerResponse.videoDetails.title, "Demo");
});
