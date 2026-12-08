import assert from "node:assert/strict";
import test from "node:test";
import { classifySlotSize, extractAdDestination, hasAdToken, isAdIframeSrc, isHeavySpaHost, isNativePlacementHost, mapStompSlotKind, matchesIabSize, matchNativePlacement, pickRevSlotName } from "../libs/adSwapMatch";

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

test("isHeavySpaHost identifies heavy video/SPA hosts like YouTube for 1-slot throttling", () => {
	assert.equal(isHeavySpaHost("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), true);
	assert.equal(isHeavySpaHost("https://m.youtube.com/"), true);
	assert.equal(isHeavySpaHost("https://www.twitch.tv/directory"), true);
	assert.equal(isHeavySpaHost("https://discord.com/channels/@me"), true);
	assert.equal(isHeavySpaHost("https://www.ign.com/articles/test"), false);
	assert.equal(isHeavySpaHost("https://en.wikipedia.org/wiki/Main_Page"), false);
});

test("matchNativePlacement maps YouTube watch, search, and home to natural placements", () => {
	assert.equal(isNativePlacementHost("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), true);
	assert.equal(isNativePlacementHost("https://www.ign.com/"), false);
	const watch = matchNativePlacement("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
	assert.equal(watch?.key, "yt-watch");
	assert.equal(watch?.width, 300);
	assert.equal(watch?.height, 250);
	const search = matchNativePlacement("https://www.youtube.com/results?search_query=music");
	assert.equal(search?.key, "yt-search");
	const home = matchNativePlacement("https://www.youtube.com/");
	assert.equal(home?.key, "yt-home");
	assert.equal(home?.width, 728);
	assert.equal(home?.height, 90);
	assert.equal(matchNativePlacement("https://www.youtube.com/@channel"), null);
});
