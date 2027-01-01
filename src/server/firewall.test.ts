import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { solvePow } from "@sysce/estrogen/firewall";
import { createSiteFirewall, FIREWALL_DEV_CONFIRM_PATH, FIREWALL_VERIFY_PATH, firewallDevConfirmHandler, firewallMiddleware, firewallVerifyHandler, shouldGateRequest } from "./firewall";

test("shouldGateRequest gates HTML page routes and skips verify, API, ad, and static routes", () => {
	assert.equal(shouldGateRequest("GET", "/"), true);
	assert.equal(shouldGateRequest("GET", "/index.html"), true);
	assert.equal(shouldGateRequest("GET", "/robots.txt"), false);
	assert.equal(shouldGateRequest("GET", "/sitemap.xml"), false);
	assert.equal(shouldGateRequest("GET", "/blog/hello"), false);
	assert.equal(shouldGateRequest("GET", "/blog"), false);
	assert.equal(shouldGateRequest("GET", "/tos"), false);
	assert.equal(shouldGateRequest("GET", "/privacy"), false);
	assert.equal(shouldGateRequest("GET", "/terms"), false);
	assert.equal(shouldGateRequest("POST", "/"), false);
	assert.equal(shouldGateRequest("GET", FIREWALL_VERIFY_PATH), false);
	assert.equal(shouldGateRequest("GET", "/api/v/cfg"), false);
	assert.equal(shouldGateRequest("GET", "/_/v"), false);
	assert.equal(shouldGateRequest("GET", "/assets/abc12345.js"), false);
	assert.equal(shouldGateRequest("GET", "/vendor/rt/sw.deadbeef.js"), false);
	assert.equal(shouldGateRequest("GET", "/sw.js"), false);
	assert.equal(shouldGateRequest("GET", "/favicon.ico"), false);
});

test("firewall middleware blocks curl/headerless clients, challenges browsers, rejects blocked UA PoW, and clears valid PoW", async () => {
	const fw = createSiteFirewall({ secret: "test-firewall-secret-at-least-32-bytes-long", secureCookie: false });
	const app = new Hono();
	app.post(FIREWALL_VERIFY_PATH, firewallVerifyHandler(fw));
	app.use("*", firewallMiddleware(fw));
	app.get("/", c => c.html("<h1>Real Site</h1>"));

	const ua = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";
	const browserHeaders = {
		host: "fracit.al",
		"user-agent": ua,
		accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
		"accept-language": "en-US,en;q=0.9",
		"sec-fetch-mode": "navigate",
		"sec-fetch-dest": "document",
	};

	// 1. CLI client (curl) on non-loopback host gets hard-blocked 403 Access denied page
	const curlBlocked = await app.request("http://fracit.al/", {
		headers: { host: "fracit.al", "user-agent": "curl/8.5.0", accept: "*/*" },
	});
	assert.equal(curlBlocked.status, 403);
	assert.equal(curlBlocked.headers.get("cache-control"), "no-store");
	assert.match(curlBlocked.headers.get("x-ray-id") || "", /^[0-9a-f]{16}$/);
	const curlHtml = await curlBlocked.text();
	assert.ok(curlHtml.includes("Access denied"));
	assert.ok(!curlHtml.includes("Just a moment..."));

	// 2. Loopback terp deploy-gate curl healthcheck is still allowed
	const healthRes = await app.request("http://127.0.0.1:8080/", {
		headers: { host: "127.0.0.1:8080", "user-agent": "curl/8.5.0", accept: "*/*" },
	});
	assert.equal(healthRes.status, 200);
	assert.ok((await healthRes.text()).includes("Real Site"));

	// 3. Unauthenticated browser request gets 403 obfuscated interstitial with Ray ID
	const challenged = await app.request("http://fracit.al/", { headers: browserHeaders });
	assert.equal(challenged.status, 403);
	assert.equal(challenged.headers.get("cache-control"), "no-store");
	const rayId = challenged.headers.get("x-ray-id") || "";
	assert.match(rayId, /^[0-9a-f]{16}$/);
	const html = await challenged.text();
	assert.ok(html.includes("Just a moment..."));

	// 4. Blocked UA (curl) cannot get clearance even with a valid PoW
	const chCurl = await fw.issueChallenge();
	const curlPow = await solvePow(chCurl.rayId, chCurl.nonce, chCurl.difficulty);
	const curlVerifyRes = await app.request(`http://fracit.al${FIREWALL_VERIFY_PATH}`, {
		method: "POST",
		headers: { "content-type": "application/json", "user-agent": "curl/8.5.0" },
		body: JSON.stringify({
			...chCurl,
			counter: curlPow.counter,
			verdict: "human",
			score: 0,
			trusted: true,
		}),
	});
	assert.equal(curlVerifyRes.status, 403);
	assert.equal(curlVerifyRes.headers.get("set-cookie"), null);
	assert.equal(((await curlVerifyRes.json()) as { ok: boolean }).ok, false);

	// 5. Bot submission (high score / webdriver verdict) fails with 403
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

	// 6. Valid human PoW submission succeeds with Set-Cookie and grants clearance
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
		headers: { ...browserHeaders, cookie: cookiePair },
	});
	assert.equal(cleared.status, 200);
	assert.ok((await cleared.text()).includes("Real Site"));

	// 7. Search/social crawler gets semantic SEO page on direct SEO host, never on decoy
	const gbotRes = await app.request("http://fracit.al/", {
		headers: { host: "fracit.al", "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" },
	});
	assert.equal(gbotRes.status, 200);
	const gbotHtml = await gbotRes.text();
	assert.ok(gbotHtml.includes('rel="canonical" href="https://fracit.al/"'));
	assert.ok(gbotHtml.includes("application/ld+json"));
	assert.ok(!gbotHtml.includes("/pipe/"));

	const gbotDecoy = await app.request("http://catamounthealth.org/", {
		headers: { host: "catamounthealth.org", "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" },
	});
	assert.equal(gbotDecoy.status, 403);
	assert.ok(!(await gbotDecoy.text()).includes("Fracital"));
});

test("upstream devGate serves non-CAPTCHA fallback screen and clears via verifyDevGate", async () => {
	const fw = createSiteFirewall({ secret: "test-firewall-secret-at-least-32-bytes-long", secureCookie: false, devGate: true });
	const app = new Hono();
	app.post(FIREWALL_DEV_CONFIRM_PATH, firewallDevConfirmHandler(fw));
	app.use("*", firewallMiddleware(fw));
	app.get("/", c => c.html("<h1>Real Site</h1>"));

	const ua = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

	const gated = await app.request("http://localhost:8080/", {
		headers: { host: "localhost:8080", "user-agent": ua },
	});
	assert.equal(gated.status, 403);
	const html = await gated.text();
	assert.ok(html.includes(FIREWALL_DEV_CONFIRM_PATH));

	const denied = await app.request(`http://localhost:8080${FIREWALL_DEV_CONFIRM_PATH}`, {
		method: "POST",
		headers: { host: "localhost:8080", "content-type": "application/json", "user-agent": ua },
		body: JSON.stringify({ confirmed: false }),
	});
	assert.equal(denied.status, 403);
	assert.equal(denied.headers.get("set-cookie"), null);

	const confirm = await app.request(`http://localhost:8080${FIREWALL_DEV_CONFIRM_PATH}`, {
		method: "POST",
		headers: { host: "localhost:8080", "content-type": "application/json", "user-agent": ua },
		body: JSON.stringify({ confirmed: true }),
	});
	assert.equal(confirm.status, 200);
	const setCookie = confirm.headers.get("set-cookie") || "";
	assert.ok(setCookie.includes("__estrogen_fw="));

	const cleared = await app.request("http://localhost:8080/", {
		headers: { host: "localhost:8080", "user-agent": ua, cookie: setCookie.split(";")[0] },
	});
	assert.equal(cleared.status, 200);
	assert.ok((await cleared.text()).includes("Real Site"));
});

test("NODE_ENV=production ignores ESTROGEN_FIREWALL_DEV_GATE=1 and rejects dev-confirm", async () => {
	const prevNodeEnv = process.env.NODE_ENV;
	const prevDevGate = process.env.ESTROGEN_FIREWALL_DEV_GATE;
	try {
		process.env.NODE_ENV = "production";
		process.env.ESTROGEN_FIREWALL_DEV_GATE = "1";
		const fw = createSiteFirewall({ secret: "test-firewall-secret-at-least-32-bytes-long", secureCookie: false });
		const app = new Hono();
		app.post(FIREWALL_DEV_CONFIRM_PATH, firewallDevConfirmHandler(fw));
		app.use("*", firewallMiddleware(fw));
		app.get("/", c => c.html("<h1>Real Site</h1>"));

		const res = await app.request(`http://fracit.al${FIREWALL_DEV_CONFIRM_PATH}`, {
			method: "POST",
			headers: { host: "fracit.al", "content-type": "application/json", "user-agent": "Mozilla/5.0" },
			body: JSON.stringify({ confirmed: true }),
		});
		assert.equal(res.status, 403);
		assert.equal(res.headers.get("set-cookie"), null);
	} finally {
		if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = prevNodeEnv;
		if (prevDevGate === undefined) delete process.env.ESTROGEN_FIREWALL_DEV_GATE;
		else process.env.ESTROGEN_FIREWALL_DEV_GATE = prevDevGate;
	}
});
