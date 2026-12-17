import assert from "node:assert/strict";
import test from "node:test";
import { buildGa4CollectUrl, GA_MEASUREMENT_ID, isGtagHealthy, resolveSessionState } from "../libs/analytics";

function createMemoryStorage(): Pick<Storage, "getItem" | "setItem"> {
	const map = new Map<string, string>();
	return {
		getItem: key => map.get(key) ?? null,
		setItem: (key, value) => {
			map.set(key, value);
		},
	};
}

test("resolveSessionState persists client ID and bumps session count after 30 minutes", () => {
	const store = createMemoryStorage();
	const t0 = 1_765_900_000_000;
	const first = resolveSessionState(store, t0);
	assert.equal(first.firstVisit, true);
	assert.equal(first.sessionStart, true);
	assert.equal(first.sct, 1);
	assert.match(first.cid, /^\d+\.\d+$/);

	// 5 minutes later: same session
	const second = resolveSessionState(store, t0 + 5 * 60_000);
	assert.equal(second.cid, first.cid);
	assert.equal(second.sid, first.sid);
	assert.equal(second.sct, 1);
	assert.equal(second.firstVisit, false);
	assert.equal(second.sessionStart, false);

	// 35 minutes later: new session, same client ID
	const third = resolveSessionState(store, t0 + 40 * 60_000);
	assert.equal(third.cid, first.cid);
	assert.notEqual(third.sid, first.sid);
	assert.equal(third.sct, 2);
	assert.equal(third.sessionStart, true);
});

test("buildGa4CollectUrl encodes GA4 v2 params, custom strings/numbers, and engagement", () => {
	const raw = buildGa4CollectUrl({
		cid: "12345.1765900000",
		sid: "1765900000",
		sct: 2,
		engaged: true,
		firstVisit: true,
		sessionStart: true,
		eventName: "page_view",
		url: "https://fracit.al/",
		title: "Workspace",
		referrer: "https://google.com/",
		language: "en-US",
		screenResolution: "1920x1080",
		engagementMs: 4200,
		eventParams: { mode: "proxy", latency: 18, badKey$ignored: "x" },
	});
	const parsed = new URL(raw);
	assert.equal(parsed.origin, "https://www.google-analytics.com");
	assert.equal(parsed.pathname, "/g/collect");
	assert.equal(parsed.searchParams.get("v"), "2");
	assert.equal(parsed.searchParams.get("tid"), GA_MEASUREMENT_ID);
	assert.equal(parsed.searchParams.get("cid"), "12345.1765900000");
	assert.equal(parsed.searchParams.get("sid"), "1765900000");
	assert.equal(parsed.searchParams.get("sct"), "2");
	assert.equal(parsed.searchParams.get("seg"), "1");
	assert.equal(parsed.searchParams.get("en"), "page_view");
	assert.equal(parsed.searchParams.get("_fv"), "1");
	assert.equal(parsed.searchParams.get("_ss"), "1");
	assert.equal(parsed.searchParams.get("_et"), "4200");
	assert.equal(parsed.searchParams.get("ep.mode"), "proxy");
	assert.equal(parsed.searchParams.get("epn.latency"), "18");
	assert.equal(parsed.searchParams.get("ep.badKey$ignored"), null);
});

test("isGtagHealthy rejects failed scripts, missing containers, and empty adblock shims", () => {
	assert.equal(isGtagHealthy({ __frGtagFailed: true, google_tag_manager: { [GA_MEASUREMENT_ID]: { gtm: 1 } } }), false);
	assert.equal(isGtagHealthy({}), false);
	assert.equal(isGtagHealthy({ google_tag_manager: { [GA_MEASUREMENT_ID]: {} } }), false);
	assert.equal(isGtagHealthy({ google_tag_manager: { [GA_MEASUREMENT_ID]: { gtm: 1 } } }), true);
});
