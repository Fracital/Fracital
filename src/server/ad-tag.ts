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
var p = window.googletag.pubads(), on = p.addEventListener;
p.addEventListener = function (type, fn) {
if (type === "rewardedSlotReady" && typeof fn === "function") return on.call(this, type, function (e) { hold(e); return fn.apply(this, arguments); });
return on.apply(this, arguments);
};
on.call(p, "rewardedSlotReady", hold);
});
})();</script>`;

/** The tag, with the setup script before it when the page already has one (so a rewrite never doubles it). */
const AD_TAG_PATTERN = /(?:<script data-ad-setup>[\s\S]*?<\/script>\s*)?<script\b[^>]*?\bsrc\s*=\s*["']?(?:https?:)?\/\/js\.rev\.iq\/[^"'\s>]*["']?[^>]*>\s*<\/script>/gi;

/**
 * The hostname the tag is keyed by: lowercase, no port, no leading `www.`.
 * Returns "" for anything that is not a plain DNS name, which also keeps a
 * hostile Host header out of the markup.
 */
export function adHostname(rawHostHeader: string): string {
	const host = rawHostHeader.split(",")[0].trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
	const hostname = host.startsWith("www.") ? host.slice(4) : host;
	if (!hostname || hostname.length > 253) return "";
	const labels = hostname.split(".");
	if (labels.length < 2) return "";
	if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return "";
	// A numeric last label is an IP address, not a site.
	if (/^\d+$/.test(labels[labels.length - 1])) return "";
	return hostname;
}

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
