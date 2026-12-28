import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { findSponsorCardImage, parseSponsorCards, toClientSponsorCards } from "./ad-cards";
import { AD_SETUP, clientRealIp, injectAdTag, renderAdFrameHtml, resolveAdFrameOrigin, stripAdFrameSubdomain } from "./ad-tag";
import { injectClientConfig } from "./relay-gate";

const shell = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const count = (html: string, needle: string) => html.split(needle).length - 1;

test("index.html carries the same setup script as the pages the server writes (direct-first)", () => {
	assert.ok(shell.includes(AD_SETUP));
	assert.equal(count(shell, "js.rev.iq/"), 1);
});

test("injectAdTag keys decoy pages by request hostname, with AD_SETUP once before it", () => {
	const decoy = injectAdTag("<html><head><title>x</title></head><body></body></html>", "WWW.Example.org:443");
	assert.equal(count(decoy, "data-ad-setup"), 1);
	assert.equal(count(decoy, "js.rev.iq/"), 1);
	assert.ok(decoy.includes(`${AD_SETUP}<script src="//js.rev.iq/example.org" defer></script>`));
	// Rewriting a page that already has them doesn't double them.
	const again = injectAdTag(decoy, "example.org");
	assert.equal(count(again, "data-ad-setup"), 1);
	assert.equal(count(again, "js.rev.iq/"), 1);
	// Hostless request is left alone.
	assert.equal(injectAdTag(shell, "localhost:5173"), shell);
});

test("clientRealIp unwraps Cloudflare, skips private/loopback/origin IPs, and returns the true client IP", () => {
	assert.equal(clientRealIp({ "x-real-ip": "203.0.113.42", "x-forwarded-for": "198.51.100.7" }), "203.0.113.42");
	assert.equal(clientRealIp({ "x-forwarded-for": "198.51.100.7, 10.0.0.1" }), "198.51.100.7");
	assert.equal(clientRealIp({ "x-real-ip": "::ffff:203.0.113.9" }), "203.0.113.9");
	assert.equal(clientRealIp({ "x-real-ip": "2001:db8::1" }), "2001:db8::1");
	assert.equal(clientRealIp({ "x-real-ip": "127.0.0.1" }, "::1"), "");
	assert.equal(clientRealIp({ "x-real-ip": "192.168.1.5" }, "10.0.0.2"), "");
	// Behind Cloudflare: x-real-ip is a CF edge IP, cf-connecting-ip has the end client.
	assert.equal(clientRealIp({ "x-real-ip": "104.16.10.5", "cf-connecting-ip": "203.0.113.77" }), "203.0.113.77");
	// Behind Cloudflare without cf-connecting-ip: walk X-Forwarded-For right-to-left past CF edge.
	assert.equal(clientRealIp({ "x-real-ip": "172.64.1.2", "x-forwarded-for": "1.1.1.1, 203.0.113.88, 172.64.1.2" }), "203.0.113.88");
	// Cloudflare IP alone is never reported as a client IP.
	assert.equal(clientRealIp({ "x-real-ip": "104.16.10.5" }), "");
});

test("renderAdFrameHtml supports corner and slot modes (RevIQ-only)", () => {
	const corner = renderAdFrameHtml("www.example.org:443", { rewardedUnit: "/123/REWARD", frameTag: "corner" });
	assert.ok(corner.includes('src="https://js.rev.iq/example.org"'));
	assert.ok(corner.includes("window.__reviqRewardedGate=true"));
	assert.ok(corner.includes('"/123/REWARD"'));
	assert.ok(corner.includes('data-ad="video"'));
	assert.ok(corner.includes('data-ad-size="400x225"'));

	const video = renderAdFrameHtml("fracit.al", {
		slot: "video",
		maxWidth: 400,
		frameTag: "video",
	});
	assert.ok(video.includes('data-ad="video"'));
	assert.ok(video.includes('data-ad-size="400x225"'));
	assert.ok(video.includes('SLOT==="video"?30000:22000'));

	const fallback = renderAdFrameHtml("localhost:8080");
	assert.ok(fallback.includes('src="https://js.rev.iq/fracit.al"'));

	const slotted = renderAdFrameHtml("example.org", {
		slot: "left-rail-1",
		maxWidth: 300,
		frameTag: "s-1",
	});
	assert.ok(slotted.includes('data-ad="left-rail-1"'));
	assert.ok(!slotted.includes("highrevenueformat.com"));

	const rewarded = renderAdFrameHtml("example.org", {
		rewardedUnit: "/123/REWARD",
		slot: "rewarded",
		frameTag: "rewarded",
	});
	assert.ok(rewarded.includes("REWARDED_ONLY=true"));
	assert.ok(!rewarded.includes("data-ad="));
	assert.ok(rewarded.includes('data-av-rewarded="true"'));
	assert.ok(rewarded.includes('"/123/REWARD"'));
	assert.ok(rewarded.includes('emit("rewarded-ready")'));
	assert.ok(rewarded.includes('cmd==="show-rewarded"'));
	assert.ok(rewarded.includes('emit("rewarded-cleared")'));
	// Cross-origin OOPIF frames post lifecycle events with "*" so the parent origin receives them.
	assert.ok(slotted.includes('target.postMessage(payload,"*")'));
	// Display slots retry once on unfilled GAM responses and emit "empty" if still unfilled.
	assert.ok(slotted.includes('reason:"unfilled"'));
	assert.ok(slotted.includes("hasOnlyBrokenBanner"));
});

test("resolveAdFrameOrigin and stripAdFrameSubdomain support explicit origins and per-host subdomains", () => {
	assert.equal(resolveAdFrameOrigin("", "fracit.al"), null);
	assert.equal(resolveAdFrameOrigin("https://v.fracit.al", "fracital.xyz"), "https://v.fracit.al");
	// Same-origin target is rejected so we never boot duplicate same-origin RevIQ frames.
	assert.equal(resolveAdFrameOrigin("https://fracit.al", "fracit.al"), null);
	// Subdomain prefix keeps cloak domains isolated per host without exposing another domain.
	assert.equal(resolveAdFrameOrigin("v.", "www.coopsa.org:443"), "https://v.coopsa.org");
	assert.equal(resolveAdFrameOrigin("v", "v.coopsa.org"), null);
	assert.equal(resolveAdFrameOrigin("v.", "localhost:5173"), null);
	assert.equal(stripAdFrameSubdomain("v.coopsa.org:443", "v."), "coopsa.org:443");
	assert.equal(stripAdFrameSubdomain("coopsa.org", "v."), "coopsa.org");
	assert.equal(stripAdFrameSubdomain("v.coopsa.org", "https://v.fracit.al"), "v.coopsa.org");
});

test("parseSponsorCards validates URLs, rewrites remote images first-party, and rejects unsafe schemes", () => {
	const raw = JSON.stringify([
		{
			id: "partner-1",
			title: "Fast Hosting",
			body: "Deploy apps in seconds.",
			cta: "Try Free",
			url: "https://example.com/offer",
			image: "https://cdn.example.com/thumb.webp",
			accent: "#7c5cff",
			placement: "inpage",
		},
		{
			id: "bad-js",
			title: "Bad",
			body: "XSS",
			cta: "Click",
			url: "javascript:alert(1)",
		},
		{
			id: "house-1",
			title: "Go Premium",
			body: "Support the project.",
			cta: "Upgrade",
			url: "about:subscriptions",
		},
	]);
	const parsed = parseSponsorCards(raw);
	assert.equal(parsed.length, 2);
	assert.equal(findSponsorCardImage(parsed, "partner-1"), "https://cdn.example.com/thumb.webp");
	assert.equal(findSponsorCardImage(parsed, "house-1"), null);
	const client = toClientSponsorCards(parsed);
	assert.equal(client[0].image, "/api/v/img/partner-1");
	assert.equal(client[0].placement, "inpage");
	assert.equal("sourceImage" in client[0], false);
	assert.equal(client[1].url, "about:subscriptions");
});

test("injectClientConfig never prepends before <!doctype html> when </head> is omitted", () => {
	const minified = "<!-- generated by https://estro.help --><!doctype html><html lang=en><head><meta charset=UTF-8><title>Workspace</title><script src=/vendor/core.js defer></script><div id=root></div>";
	const out = injectClientConfig(minified);
	assert.ok(out.startsWith("<!-- generated by https://estro.help --><!doctype html>"));
	assert.ok(out.indexOf("<meta charset=UTF-8>") < out.indexOf("__FRX_CFG__"));
	assert.ok(out.indexOf("__FRX_CFG__") < out.indexOf("<script src=/vendor/core.js"));
});
