import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AD_SETUP, clientRealIp, injectAdTag, renderAdFrameHtml } from "./ad-tag";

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

test("renderAdFrameHtml supports corner, slot with fallback, and fallback-only modes", () => {
	const corner = renderAdFrameHtml("www.example.org:443", { rewardedUnit: "/123/REWARD", frameTag: "corner" });
	assert.ok(corner.includes('src="https://js.rev.iq/example.org"'));
	assert.ok(corner.includes("window.__reviqRewardedGate=true"));
	assert.ok(corner.includes('"/123/REWARD"'));
	assert.ok(corner.includes('data-ad="video"'));

	const fallback = renderAdFrameHtml("localhost:8080");
	assert.ok(fallback.includes('src="https://js.rev.iq/fracit.al"'));

	const slotted = renderAdFrameHtml("example.org", {
		slot: "left-rail-1",
		fallbackKey: "6c1a75f91a19fdf2a7d7e1a89f1c01f7",
		fallbackWidth: 300,
		fallbackHeight: 250,
		maxWidth: 300,
		frameTag: "s-1",
	});
	assert.ok(slotted.includes('data-ad="left-rail-1"'));
	assert.ok(slotted.includes("6c1a75f91a19fdf2a7d7e1a89f1c01f7"));

	const fbOnly = renderAdFrameHtml("example.org", { fallbackKey: "6c1a75f91a19fdf2a7d7e1a89f1c01f7", fallbackWidth: 300, fallbackHeight: 250 });
	assert.ok(!fbOnly.includes("js.rev.iq/"));
	assert.ok(fbOnly.includes("6c1a75f91a19fdf2a7d7e1a89f1c01f7"));
});
