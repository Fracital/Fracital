import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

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

export interface AdFrameOptions {
	rewardedUnit?: string | null;
	slot?: string | null;
	slots?: readonly string[] | null;
	maxWidth?: number | null;
	frameTag?: string | null;
}

/**
 * Minimal HTML page loaded inside a proxied STomp ad frame (RevIQ over 0xE5):
 * - default (corner): RevIQ rewarded + video slot, auto-shown inside this small viewport;
 * - slot (`?slot=<name>`): single RevIQ `data-ad` slot;
 * - slots (`?slots=a,b,c`): vertical stack of RevIQ slots sharing one js.rev.iq / GPT / Prebid instance.
 */
export function renderAdFrameHtml(rawHostHeader: string, options?: AdFrameOptions): string {
	const hostname = adHostname(rawHostHeader) || "fracit.al";
	const rewardedUnit = options?.rewardedUnit?.trim() || "";
	const rawSlot = options?.slot?.trim() || "";
	const slot = /^[a-z0-9-]+$/i.test(rawSlot) ? rawSlot : "";
	const slots = (options?.slots ?? [])
		.map(s => s.trim())
		.filter(s => /^[a-z0-9-]+$/i.test(s))
		.slice(0, 8);
	const hasSlots = slots.length > 0;
	const maxWidth = Number.isFinite(options?.maxWidth) && (options?.maxWidth ?? 0) > 0 ? Math.min(1200, Math.round(options!.maxWidth!)) : 0;
	const rawTag = options?.frameTag?.trim() || "";
	const frameTag = /^[a-z0-9_-]{1,32}$/i.test(rawTag) ? rawTag : "";
	const rewardedOnly = slot === "rewarded" || frameTag === "rewarded";
	const cornerMode = !slot && !hasSlots && !rewardedOnly;

	const bodySlot = rewardedOnly
		? `<button data-av-rewarded="true" aria-hidden="true" tabindex="-1" style="position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none"></button>`
		: hasSlots
			? slots.map(s => `<div data-ad="${s}"></div>`).join("")
			: slot
				? `<div data-ad="${slot}"></div>`
				: `<div data-ad="video"></div>`;
	const revScript = `<script src="https://js.rev.iq/${hostname}" async onerror="window.__frRevErr&&window.__frRevErr()"></script>`;

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="color-scheme" content="dark" />
<meta name="robots" content="noindex, nofollow" />
<base target="_blank" />
<link rel="preconnect" href="https://js.rev.iq" crossorigin />
<link rel="preconnect" href="https://securepubads.g.doubleclick.net" crossorigin />
<title></title>
<style>
html,body{margin:0;padding:0;width:100%;height:100%;overflow:${hasSlots ? "hidden auto" : "hidden"};color-scheme:dark;background:transparent;color:#e5e5e5;font-family:system-ui,-apple-system,sans-serif;scrollbar-width:none}
body::-webkit-scrollbar{display:none}
#v-wrap{position:relative;width:100%;${hasSlots ? "min-height:100%;display:flex;flex-direction:column;align-items:center;gap:8px" : "height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;border-radius:10px"}}
#v-wrap>div{${hasSlots ? "width:100%;display:flex;justify-content:center;overflow:hidden" : "width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden"}}
#v-wrap iframe,#v-wrap video{max-width:100%;${hasSlots ? "" : "max-height:100%"}}
[data-dev-placeholder]{display:none!important}
</style>
<script>(function(){
window.__reviqRewardedGate=true;
window.__frAdSlotWatched=true;
var TAG=${JSON.stringify(frameTag)};
var SLOT=${JSON.stringify(slot || (hasSlots ? slots[0] : ""))};
var MAX_W=${maxWidth};
var CORNER=${JSON.stringify(cornerMode)};
var REWARDED_ONLY=${JSON.stringify(rewardedOnly)};
var emit=function(state,extra){
var payload=Object.assign({__frAd:true,state:state,tag:TAG},extra||{});
try{if(typeof window.__frAdBridge==="function"){window.__frAdBridge(payload);return;}}catch(e){}
try{var target=window.top&&window.top!==window?window.top:window.parent;if(target&&target!==window)target.postMessage(payload,"*");}catch(e){}
};
var add=EventTarget.prototype.addEventListener;
EventTarget.prototype.addEventListener=function(type,fn,opts){
if(type==="click"&&this instanceof Element&&this.hasAttribute("data-google-rewarded")&&this.getAttribute("data-av-rewarded")!=="true")return;
return add.call(this,type,fn,opts);
};
var muteMedia=function(root){
if(REWARDED_ONLY)return;
try{
var els=(root||document).querySelectorAll("video,audio");
for(var i=0;i<els.length;i++){
if(!els[i].dataset.frUserAudio){els[i].muted=true;els[i].setAttribute("muted","");}
}
}catch(e){}
};
var activeSlot=null,shownAt=0,earned=0,notifiedPlay=false,emptyRetries=0,creativeRetries=0;
var markPlaying=function(kind){
if(notifiedPlay)return;
notifiedPlay=true;
try{var w=document.getElementById("v-wrap");if(w)w.classList.add("fr-live");}catch(e){}
emit("playing",{kind:kind||"video"});
};
var hasOnlyBrokenBanner=function(root){
try{
var docs=[],queue=[{node:root,depth:0}],seen=[root],crossOrigin=false,visibleFrame=false;
for(var q=0;q<queue.length&&docs.length<16;q++){
var item=queue[q];
var frames=item.node&&item.node.querySelectorAll?item.node.querySelectorAll("iframe"):[];
for(var i=0;i<frames.length;i++){
var f=frames[i];
var fr=f.getBoundingClientRect?f.getBoundingClientRect():null;
var isVis=!!(fr&&fr.width>=100&&fr.height>=40);
if(isVis)visibleFrame=true;
try{var cd=f.contentDocument;if(cd&&seen.indexOf(cd)===-1){seen.push(cd);docs.push(cd);if(item.depth<4)queue.push({node:cd,depth:item.depth+1});}}catch(e){if(isVis)crossOrigin=true;}
}
}
if(crossOrigin)return false;
var brokenBanner=false,painted=false,textChars=0;
var chromeRe=/advertisement|ads by|ad options|send feedback|why this ad\\??|seen this ad multiple times|not interested in this ad|ad was inappropriate|ad covered content|stop seeing this ad|thanks\\.?\\s*feedback improves google ads|report this ad|open/gi;
for(var d=0;d<docs.length;d++){
var doc=docs[d];
if(!doc||!doc.body)continue;
var view=doc.defaultView;
var imgs=doc.querySelectorAll("img");
for(var k=0;k<imgs.length;k++){
var im=imgs[k];
if(!im.complete)continue;
if((im.naturalWidth>=80&&im.naturalHeight>=40)||(im.naturalWidth>=48&&im.naturalHeight>=48)){painted=true;continue;}
if(im.naturalWidth===0){
var aw=Number(im.getAttribute("width")||0),ah=Number(im.getAttribute("height")||0);
var alt=String(im.getAttribute("alt")||"");
var r=im.getBoundingClientRect();
if(aw>=100||ah>=50||/advert/i.test(alt)||(r.width>=100&&r.height>=40))brokenBanner=true;
}
}
if(!painted){
var media=doc.querySelectorAll("canvas,video,svg");
for(var m=0;m<media.length;m++){
var mr=media[m].getBoundingClientRect();
if(mr.width>=80&&mr.height>=40){painted=true;break;}
}
}
if(!painted&&view&&typeof view.getComputedStyle==="function"){
var els=doc.querySelectorAll("div,a,span,section");
for(var b=0;b<els.length&&b<40;b++){
var br=els[b].getBoundingClientRect();
if(br.width<80||br.height<40)continue;
var bg=view.getComputedStyle(els[b]).backgroundImage;
if(bg&&bg!=="none"){painted=true;break;}
}
}
var txt=(doc.body.innerText||"").replace(chromeRe,"").replace(/\\s+/g," ").trim();
textChars+=txt.length;
}
if(painted||textChars>=24)return false;
return brokenBanner||visibleFrame;
}catch(e){return false;}
};
window.__frRevErr=function(){
emit("empty",{reason:"rev-error"});
};
var triggerRewarded=function(e){
if(!e||e.__cornerShown||typeof e.makeRewardedVisible!=="function")return;
e.__cornerShown=true;
if(!CORNER){e.makeRewardedVisible=function(){return true;};return;}
activeSlot=e.slot||null;
shownAt=Date.now();
earned=0;
emit("ready",{kind:"rewarded"});
try{
e.makeRewardedVisible();
markPlaying("rewarded");
muteMedia(document);
}catch(err){emit("error",{message:String(err)});}
};
var g=(window.googletag=window.googletag||{});
g.cmd=g.cmd||[];
g.cmd.push(function(){
var p=window.googletag.pubads(),on=p.addEventListener;
p.addEventListener=function(type,fn){
if(type==="rewardedSlotReady"&&typeof fn==="function"){
return on.call(this,type,function(e){triggerRewarded(e);return fn.apply(this,arguments);});
}
return on.apply(this,arguments);
};
on.call(p,"rewardedSlotReady",triggerRewarded);
on.call(p,"rewardedSlotGranted",function(e){
if(activeSlot&&e.slot!==activeSlot)return;
earned=(Date.now()-shownAt)/1000;
emit("granted",{seconds:earned});
});
on.call(p,"rewardedSlotClosed",function(e){
if(activeSlot&&e.slot!==activeSlot)return;
activeSlot=null;
notifiedPlay=false;
emit("closed",{seconds:earned});
});
on.call(p,"slotRenderEnded",function(e){
if(!e||!e.slot)return;
if(SLOT&&!REWARDED_ONLY&&!CORNER){
var sw=document.getElementById("v-wrap");
var sid=typeof e.slot.getSlotElementId==="function"?e.slot.getSlotElementId():"";
var st=sid?document.getElementById(sid):null;
if(!sw||!st||!sw.contains(st))return;
}
var w=Array.isArray(e.size)?e.size[0]:0;
var tooWide=MAX_W>0&&w>MAX_W+40;
if(e.isEmpty||tooWide){
if(SLOT&&!REWARDED_ONLY&&!CORNER&&!notifiedPlay){
if(tooWide){
emit("empty",{reason:"too-wide"});
}else{
var maxEmpty=SLOT==="left-rail-2"?1:2;
if(emptyRetries<maxEmpty){
emptyRetries++;
setTimeout(function(){try{if(!notifiedPlay)p.refresh([e.slot]);}catch(err){}},SLOT==="left-rail-2"?2000:2500);
}else{
emit("empty",{reason:"unfilled"});
}
}
}
return;
}
emptyRetries=0;
markPlaying("slot");
muteMedia(document);
if(SLOT&&!REWARDED_ONLY&&!CORNER&&creativeRetries<2){
setTimeout(function(){
if(creativeRetries>=2)return;
var wrap=document.getElementById("v-wrap");
if(wrap&&hasOnlyBrokenBanner(wrap)){
creativeRetries++;
try{p.refresh([e.slot]);}catch(err){}
}
},4200);
}
});
var unit=${JSON.stringify(rewardedUnit)};
if(unit&&(CORNER||REWARDED_ONLY)){
try{
var own=g.defineOutOfPageSlot(unit,g.enums.OutOfPageFormat.REWARDED);
if(own){
own.addService(p);
g.enableServices();
g.display(own);
if(p.isInitialLoadDisabled())p.refresh([own]);
}
}catch(err){}
}
});
document.addEventListener("click",function(e){
var a=e.target&&e.target.closest?e.target.closest("a[href]"):null;
if(!a)return;
var href=a.getAttribute("href")||"";
if(!href||href.charAt(0)==="#"||/^javascript:/i.test(href))return;
if((typeof window.__frAdBridge==="function"||(window.parent&&window.parent!==window))&&/^https?:/i.test(a.href)){
e.preventDefault();
emit("open",{url:a.href});
return;
}
a.setAttribute("target","_blank");
a.setAttribute("rel","noopener");
},true);
document.addEventListener("DOMContentLoaded",function(){
var host=document.getElementById("v-wrap");
if(!host)return;
var moTimer=0,mo=null,disconnectTimer=0;
var stopObserver=function(){
if(moTimer){clearTimeout(moTimer);moTimer=0;}
if(disconnectTimer){clearTimeout(disconnectTimer);disconnectTimer=0;}
if(mo){mo.disconnect();mo=null;}
};
var checkTooWide=function(){
if(!(MAX_W>0&&SLOT))return false;
var frames=host.querySelectorAll("iframe");
for(var i=0;i<frames.length;i++){
if(frames[i].offsetWidth>MAX_W+40){emit("empty",{reason:"too-wide"});stopObserver();return true;}
}
return false;
};
var scan=function(){
moTimer=0;
muteMedia(host);
if(checkTooWide())return;
if(!notifiedPlay){
var f=host.querySelector("video,iframe");
if(f&&f.offsetWidth>40&&f.offsetHeight>40){
var blocked=false;
try{
var txt=(f.contentDocument&&f.contentDocument.body&&f.contentDocument.body.innerText)||"";
if(/anonymous proxy/i.test(txt))blocked=true;
}catch(e){}
if(blocked){emit("empty",{reason:"proxy-detected"});stopObserver();return;}
markPlaying(SLOT?"slot":"video");
// Always disconnect after fill + one bounded post-fill width check so animated
// replacement slots never keep running 250ms forced-reflow scans forever.
if(MAX_W>0&&SLOT){
if(!disconnectTimer)disconnectTimer=setTimeout(function(){checkTooWide();stopObserver();},1500);
}else{
stopObserver();
}
}
}
};
mo=new MutationObserver(function(){
if(!moTimer)moTimer=setTimeout(scan,250);
});
mo.observe(host,{childList:true,subtree:true,attributes:true,attributeFilter:["width","style"]});
if(SLOT&&!REWARDED_ONLY&&!CORNER){
setTimeout(function(){
stopObserver();
if(!notifiedPlay)emit("empty",{reason:"timeout"});
},22000);
}else{
// Hard upper bound: never keep observing indefinitely if a slot stays unfilled.
setTimeout(stopObserver,20000);
}
});
})();</script>
${revScript}
</head>
<body><div id="v-wrap">${bodySlot}</div></body>
</html>`;
}
