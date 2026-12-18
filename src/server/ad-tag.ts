import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { type AdFrameOptions, adHostname, renderAdFrameHtml } from "../libs/adFrameHtml";

export { type AdFrameOptions, adHostname, renderAdFrameHtml };

/**
 * The ad partner's tag is keyed by the site's own hostname, and its crawler
 * looks for it in the page source, so every HTML page a host serves (the app
 * shell and the decoy pages alike) carries
 * `<script src="//js.rev.iq/<hostname>" defer></script>` written server-side
 * for the hostname of that request.
 *
 * index.html ships a static tag as the fallback: it is what a request with no
 * usable hostname (an IP, localhost) gets, and what this rewrites otherwise.
 *
 * Right before the tag goes AD_SETUP, which has to run before the tag's
 * scripts do (so it is inline here, not in the app bundle; it is the same on
 * every page and names nothing of the site). The partner's rewarded ads stay,
 * but only ever open when someone chooses to watch one (the app offers it,
 * src/libs/rewarded-ad.ts). AD_SETUP:
 * - turns off the partner's rewarded gate, a full-page "Watch a short ad to
 *   continue" lock on every load whose only reward was the page already open;
 * - keeps each rewarded ad that becomes ready from opening by itself (the
 *   partner's library can show one on load, and again after one closes) and
 *   hands it to the app as `window.__heldRewarded`, with a `rewarded-held`
 *   event on window;
 * - drops the click listener the partner adds to every link and button it
 *   marks `data-google-rewarded` (unless the element opted in with
 *   `data-av-rewarded="true"`): it cancelled the click to show a rewarded ad
 *   first, so links and buttons did nothing.
 */

export const AD_SETUP = `<script data-ad-setup>(function () {
window.__reviqRewardedGate = true;
window.addEventListener("error", function (e) {
var t = e && e.target;
if (t && t.tagName === "SCRIPT" && t.src && t.src.indexOf("rev.iq/") !== -1) window.__frRevFailed = true;
if (t && t.tagName === "SCRIPT" && t.src && t.src.indexOf("doubleclick.net/tag/js/gpt.js") !== -1) window.__frGptFailed = true;
}, true);
var add = EventTarget.prototype.addEventListener;
EventTarget.prototype.addEventListener = function (type, fn, opts) {
if (type === "click" && this instanceof Element && this.hasAttribute("data-google-rewarded") && this.getAttribute("data-av-rewarded") !== "true") return;
return add.call(this, type, fn, opts);
};
var hold = function (e) {
if (!e || e.__held || typeof e.makeRewardedVisible !== "function") return;
e.__held = true;
var show = e.makeRewardedVisible;
e.makeRewardedVisible = function () { return true; };
window.__heldRewarded = { slot: e.slot, show: function () { return show.call(e); } };
window.dispatchEvent(new Event("rewarded-held"));
};
var g = (window.googletag = window.googletag || {});
g.cmd = g.cmd || [];
g.cmd.push(function () {
var p = window.googletag.pubads(), on = p.addEventListener, ds = window.googletag.destroySlots;
if (typeof ds === "function") {
window.googletag.destroySlots = function (slots) {
var h = window.__heldRewarded;
if (h && (!slots || slots.indexOf(h.slot) !== -1)) { window.__heldRewarded = null; window.dispatchEvent(new Event("rewarded-held")); }
return ds.apply(this, arguments);
};
}
p.addEventListener = function (type, fn) {
if (type === "rewardedSlotReady" && typeof fn === "function") return on.call(this, type, function (e) { hold(e); return fn.apply(this, arguments); });
return on.apply(this, arguments);
};
on.call(p, "rewardedSlotReady", hold);
});
})();</script>`;

/** The tag, with the setup script before it when the page already has one (so a rewrite never doubles it). */
const AD_TAG_PATTERN = /(?:<script data-ad-setup>[\s\S]*?<\/script>\s*)?<script\b[^>]*?\bsrc\s*=\s*["']?(?:https?:)?\/\/js\.rev\.iq\/[^"'\s>]*["']?[^>]*>\s*<\/script>/gi;

export function adTag(hostname: string): string {
	return `${AD_SETUP}<script src="//js.rev.iq/${hostname}" defer></script>`;
}

/** Sets the page's tag to the request's hostname: rewrites the one already there, or adds it to <head>. */
export function injectAdTag(html: string, rawHostHeader: string): string {
	const hostname = adHostname(rawHostHeader);
	if (!hostname) return html;
	const tag = adTag(hostname);

	let placed = false;
	const rewritten = html.replace(AD_TAG_PATTERN, () => {
		if (placed) return "";
		placed = true;
		return tag;
	});
	if (placed) return rewritten;

	if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, () => `${tag}</head>`);
	if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, () => `${tag}</body>`);
	return `${html}${tag}`;
}

/** Neutral path serving the minimal ad frame loaded inside the STomp corner player and OOPIF slots. */
export const AD_FRAME_PATH = "/_/v";

const SUBDOMAIN_PREFIX_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/i;

/**
 * Resolves the cross-origin OOPIF host (`AD_FRAME_ORIGIN`) for isolated ad frames.
 * Supports either:
 * - A full origin URL (e.g. `https://v.fracit.al` or `https://ads.example.com`)
 * - A subdomain prefix (e.g. `v.` or `v`) which resolves per request hostname to
 *   `https://v.<hostname>` so cloak domains stay isolated without referencing another domain.
 * Returns null when unset or when it resolves to the same origin as the current request.
 */
export function resolveAdFrameOrigin(envValue: string | undefined, rawHostHeader: string, proto = "https"): string | null {
	const raw = (envValue || "").trim();
	if (!raw) return null;
	const reqHost = rawHostHeader.split(",")[0].trim().toLowerCase().replace(/\.$/, "");
	const reqHostNoPort = reqHost.replace(/:\d+$/, "");
	if (/^https?:\/\//i.test(raw)) {
		try {
			const parsed = new URL(raw);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
			const targetHost = parsed.host.toLowerCase();
			if (targetHost === reqHost || parsed.hostname.toLowerCase() === reqHostNoPort) return null;
			return parsed.origin;
		} catch {
			return null;
		}
	}
	if (SUBDOMAIN_PREFIX_RE.test(raw)) {
		const prefix = raw.replace(/\.$/, "").toLowerCase();
		const baseHost = adHostname(rawHostHeader);
		if (!baseHost || baseHost.startsWith(`${prefix}.`)) return null;
		const scheme = proto === "http" ? "http" : "https";
		return `${scheme}://${prefix}.${baseHost}`;
	}
	return null;
}

/** Strips a configured `AD_FRAME_ORIGIN` subdomain prefix (e.g. `v.example.org` -> `example.org`) for RevIQ tag lookup. */
export function stripAdFrameSubdomain(rawHostHeader: string, envValue: string | undefined): string {
	const raw = (envValue || "").trim();
	if (!raw || /^https?:\/\//i.test(raw) || !SUBDOMAIN_PREFIX_RE.test(raw)) return rawHostHeader;
	const prefix = `${raw.replace(/\.$/, "").toLowerCase()}.`;
	const first = rawHostHeader.split(",")[0].trim();
	return first.toLowerCase().startsWith(prefix) ? first.slice(prefix.length) : rawHostHeader;
}

const CLOUDFLARE_CIDRS: ReadonlyArray<[string, number, "ipv4" | "ipv6"]> = [
	["173.245.48.0", 20, "ipv4"],
	["103.21.244.0", 22, "ipv4"],
	["103.22.200.0", 22, "ipv4"],
	["103.31.4.0", 22, "ipv4"],
	["141.101.64.0", 18, "ipv4"],
	["108.162.192.0", 18, "ipv4"],
	["190.93.240.0", 20, "ipv4"],
	["188.114.96.0", 20, "ipv4"],
	["197.234.240.0", 22, "ipv4"],
	["198.41.128.0", 17, "ipv4"],
	["162.158.0.0", 15, "ipv4"],
	["104.16.0.0", 13, "ipv4"],
	["104.24.0.0", 14, "ipv4"],
	["172.64.0.0", 13, "ipv4"],
	["131.0.72.0", 22, "ipv4"],
	["2400:cb00::", 32, "ipv6"],
	["2606:4700::", 32, "ipv6"],
	["2803:f800::", 32, "ipv6"],
	["2405:b500::", 32, "ipv6"],
	["2405:8100::", 32, "ipv6"],
	["2a06:98c0::", 29, "ipv6"],
	["2c0f:f248::", 32, "ipv6"],
];

const cloudflareBlock = new BlockList();
for (const [net, prefix, family] of CLOUDFLARE_CIDRS) cloudflareBlock.addSubnet(net, prefix, family);

const nonClientBlock = new BlockList();
// Loopback, unspecified, RFC1918 private, CGNAT, link-local.
nonClientBlock.addSubnet("0.0.0.0", 8, "ipv4");
nonClientBlock.addSubnet("10.0.0.0", 8, "ipv4");
nonClientBlock.addSubnet("100.64.0.0", 10, "ipv4");
nonClientBlock.addSubnet("127.0.0.0", 8, "ipv4");
nonClientBlock.addSubnet("169.254.0.0", 16, "ipv4");
nonClientBlock.addSubnet("172.16.0.0", 12, "ipv4");
nonClientBlock.addSubnet("192.168.0.0", 16, "ipv4");
nonClientBlock.addSubnet("::", 128, "ipv6");
nonClientBlock.addSubnet("::1", 128, "ipv6");
nonClientBlock.addSubnet("fc00::", 7, "ipv6");
nonClientBlock.addSubnet("fe80::", 10, "ipv6");
// Never report this origin host's own network interface addresses as a client IP.
for (const entries of Object.values(networkInterfaces())) {
	for (const entry of entries ?? []) {
		const fam = entry.family === "IPv6" ? "ipv6" : "ipv4";
		try {
			nonClientBlock.addAddress(entry.address, fam);
		} catch {
			// Skip malformed or scoped link-local interface addresses.
		}
	}
}

function cleanIp(raw: string): { ip: string; family: "ipv4" | "ipv6" } | null {
	const trimmed = raw.trim().replace(/^\[|\]$/g, "");
	if (!trimmed || trimmed.length > 64) return null;
	const unmapped = trimmed.toLowerCase().startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
	const ver = isIP(unmapped);
	if (ver === 4) return { ip: unmapped, family: "ipv4" };
	if (ver === 6) return { ip: unmapped.toLowerCase(), family: "ipv6" };
	return null;
}

function isCloudflareIp(parsed: { ip: string; family: "ipv4" | "ipv6" }): boolean {
	return cloudflareBlock.check(parsed.ip, parsed.family);
}

function isUsableClientIp(parsed: { ip: string; family: "ipv4" | "ipv6" }): boolean {
	if (isCloudflareIp(parsed)) return false;
	if (nonClientBlock.check(parsed.ip, parsed.family)) return false;
	return true;
}

/**
 * Extracts the true end-client public IP from reverse-proxy headers without
 * ever reporting a Cloudflare edge IP, private/loopback address, or this
 * origin server's own IP.
 */
export function clientRealIp(headers: Headers | Record<string, string | string[] | undefined>, socketAddress?: string): string {
	const readRaw = (name: string) => {
		const value = headers instanceof Headers ? headers.get(name) : headers[name];
		return (Array.isArray(value) ? value.join(",") : value) || "";
	};
	const xReal = cleanIp(readRaw("x-real-ip").split(",")[0] || "");
	const xff = readRaw("x-forwarded-for")
		.split(",")
		.map(s => cleanIp(s))
		.filter((v): v is NonNullable<typeof v> => v !== null);
	const sock = cleanIp(socketAddress || "");

	// Check if the request arrived via a Cloudflare edge (so CF-Connecting-IP is trustworthy).
	const viaCloudflare = (xReal !== null && isCloudflareIp(xReal)) || (sock !== null && isCloudflareIp(sock)) || xff.some(isCloudflareIp);

	if (viaCloudflare) {
		for (const header of ["cf-connecting-ip", "true-client-ip"]) {
			const cf = cleanIp(readRaw(header).split(",")[0] || "");
			if (cf && isUsableClientIp(cf)) return cf.ip;
		}
	}

	// OpenResty sets X-Real-IP to the client (already unwrapped when real_ip_from is configured).
	if (xReal && isUsableClientIp(xReal)) return xReal.ip;

	// Walk X-Forwarded-For right-to-left, skipping trusted Cloudflare/private/origin hops.
	for (let i = xff.length - 1; i >= 0; i--) {
		if (isUsableClientIp(xff[i])) return xff[i].ip;
	}

	if (sock && isUsableClientIp(sock)) return sock.ip;
	return "";
}
