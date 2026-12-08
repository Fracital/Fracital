import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { solvePow } from "@sysce/estrogen/firewall";
import { createSiteFirewall, FIREWALL_VERIFY_PATH, firewallMiddleware, firewallVerifyHandler, shouldGateRequest } from "./firewall";

test("shouldGateRequest gates HTML page routes and skips verify, API, ad, and static routes", () => {
	assert.equal(shouldGateRequest("GET", "/"), true);
	assert.equal(shouldGateRequest("GET", "/index.html"), true);
	assert.equal(shouldGateRequest("GET", "/blog/hello"), true);
	assert.equal(shouldGateRequest("GET", "/tos"), true);
	assert.equal(shouldGateRequest("POST", "/"), false);
	assert.equal(shouldGateRequest("GET", FIREWALL_VERIFY_PATH), false);
	assert.equal(shouldGateRequest("GET", "/api/v/cfg"), false);
	assert.equal(shouldGateRequest("GET", "/_/v"), false);
	assert.equal(shouldGateRequest("GET", "/assets/abc12345.js"), false);
	assert.equal(shouldGateRequest("GET", "/vendor/rt/sw.deadbeef.js"), false);
	assert.equal(shouldGateRequest("GET", "/sw.js"), false);
	assert.equal(shouldGateRequest("GET", "/favicon.ico"), false);
});

test("firewall middleware returns 403 interstitial without clearance, rejects bot score, and clears valid PoW", async () => {
	const fw = createSiteFirewall({ secret: "test-firewall-secret-at-least-32-bytes-long", secureCookie: false });
	const app = new Hono();
	app.post(FIREWALL_VERIFY_PATH, firewallVerifyHandler(fw));
	app.use("*", firewallMiddleware(fw));
	app.get("/", c => c.html("<h1>Real Site</h1>"));

	const ua = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

	// 1. Unauthenticated request gets 403 dark interstitial with Ray ID
	const blocked = await app.request("http://fracit.al/", { headers: { host: "fracit.al", "user-agent": ua } });
	assert.equal(blocked.status, 403);
	assert.equal(blocked.headers.get("cache-control"), "no-store");
	const rayId = blocked.headers.get("x-ray-id") || "";
	assert.match(rayId, /^[0-9a-f]{16}$/);
	const html = await blocked.text();
	assert.ok(html.includes("Just a moment..."));
	assert.ok(html.includes("fracit.al"));

	// 2. Bot submission (high score / webdriver verdict) fails with 403
	const chBot = await fw.issueChallenge();
	const botPow = await solvePow(chBot.rayId, chBot.nonce, chBot.difficulty);
	const botRes = await app.request(`http://fracit.al${FIREWALL_VERIFY_PATH}`, {
		method: "POST",
		headers: { "content-type": "application/json", "user-agent": ua },
		body: JSON.stringify({
			...chBot,
			counter: botPow.counter,
			verdict: "bot",
			score: 90,
			trusted: false,
		}),
	});
	assert.equal(botRes.status, 403);
	const botJson = (await botRes.json()) as { ok: boolean };
	assert.equal(botJson.ok, false);

	// 3. Valid human PoW submission succeeds with Set-Cookie and grants clearance
	const chOk = await fw.issueChallenge();
	const okPow = await solvePow(chOk.rayId, chOk.nonce, chOk.difficulty);
	const okRes = await app.request(`http://fracit.al${FIREWALL_VERIFY_PATH}`, {
		method: "POST",
		headers: { "content-type": "application/json", "user-agent": ua },
		body: JSON.stringify({
			...chOk,
			counter: okPow.counter,
			verdict: "human",
			score: 0,
			trusted: true,
		}),
	});
	assert.equal(okRes.status, 200);
	const setCookie = okRes.headers.get("set-cookie") || "";
	assert.ok(setCookie.includes("__estrogen_fw="));
	const cookiePair = setCookie.split(";")[0];

	const cleared = await app.request("http://fracit.al/", {
		headers: { host: "fracit.al", "user-agent": ua, cookie: cookiePair },
	});
	assert.equal(cleared.status, 200);
	assert.ok((await cleared.text()).includes("Real Site"));
});
