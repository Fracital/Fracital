/**
 * Dedicated STomp controller for loading RevIQ ads through the proxy relay.
 *
 * Runs side-by-side with the browsing controller on the same service worker
 * directory under its own controller id, with the built-in adblocker turned
 * off so ad network requests are never filtered, and with a catch-all request
 * rule that attaches `X-Real-IP` to every outgoing ad network request for
 * transparent proxying.
 */

import { createId } from "@paralleldrive/cuid2";
import type { HelperNames, RequestEvent, RequestRule, StompController } from "@sysce/stomp";
import { create } from "zustand";
import { useTabsStore } from "../store";
import { wispURL } from "../types";
import { AD_TRANSPARENT_DOMAINS } from "./ad-domains";
import { extractAdDestination } from "./adSwapMatch";
import { cryptoFetch } from "./api-crypto-fetch";
import { IS_FIREFOX, IS_LOW_SPEC } from "./device";
import { ensureStompRegistration, H3_MODULE, hostOf, resetStompRegistration, STOMP_ASSETS, STOMP_DIRECTORY, TRANSPORT_MODULE } from "./stompEngine";

declare const __STOMP_NAMES__: HelperNames;

/** Neutral path served by backend.ts for the proxied corner ad frame. */
export const AD_FRAME_PATH = "/_/v";

/**
 * Runs inside the ad frame before STomp virtualizes `window.parent` / `window.top`,
 * capturing the real host window so `/_/v` can report lifecycle events (`ready`,
 * `playing`, `granted`, `closed`, `open`) back to Fracital, both when `/_/v` is
 * a top-level AdBanner/CornerAd frame and when it is mounted inside a proxied tab
 * via `slot.mount()` (where `ctx.isTop` is false).
 */
const AD_BRIDGE_PRE_HOOK = `
var ctx = arguments[0];
if (!ctx || (ctx.kind && ctx.kind !== "document")) return;
var win = this;
var fid = ctx.frameId || "";
var u = String(ctx.url || "");
var isAdFrame = ctx.isTop || u.indexOf("/_/v") !== -1;
var host = null;
if (isAdFrame) {
	host = (win.top && win.top !== win) ? win.top : win.parent;
	try {
		win.__frAdHost = host;
		win.__frAdFid = fid;
	} catch (_) {}
} else {
	try {
		var p = win.parent;
		var hops = 0;
		while (p && hops++ < 8) {
			if (p.__frAdHost) {
				host = p.__frAdHost;
				if (!fid && p.__frAdFid) fid = p.__frAdFid;
				break;
			}
			if (p === p.parent) break;
			p = p.parent;
		}
	} catch (_) {}
}
var send = host && typeof host.postMessage === "function" ? host.postMessage.bind(host) : null;
if (!send) return;
var handleAdClick = function (e) {
	if (!e || !e.isTrusted) return;
	var node = e.target;
	var el = null;
	if (node && typeof node.closest === "function") {
		el = node.closest("a[href]");
	}
	while (!el && node && node.parentNode) {
		if (node.tagName && String(node.tagName).toUpperCase() === "A" && node.getAttribute && node.getAttribute("href")) {
			el = node;
			break;
		}
		node = node.parentNode;
	}
	if (!el) return;
	var raw = el.getAttribute("href") || "";
	if (!raw || raw.charAt(0) === "#" || /^javascript:/i.test(raw)) return;
	var href = typeof el.href === "string" ? el.href : (el.href && el.href.baseVal) || raw;
	if (!/^https?:/i.test(href)) return;
	e.preventDefault();
	e.stopImmediatePropagation();
	try {
		send({ __frAd: true, frameId: fid, state: "open", url: href }, "*");
	} catch (_) {}
};
var attachClickGuard = function (doc) {
	try {
		var root = doc && doc.documentElement;
		if (root && !root.__frClickHooked) {
			root.__frClickHooked = true;
			doc.addEventListener("click", handleAdClick, true);
		}
		var view = doc && doc.defaultView;
		if (view && !view.__frClickWinHooked) {
			view.__frClickWinHooked = true;
			view.addEventListener("click", handleAdClick, true);
		}
		if (doc && !doc.__frCloseHooked && typeof doc.close === "function") {
			doc.__frCloseHooked = true;
			var origClose = doc.close;
			doc.close = function () {
				var res = origClose.apply(this, arguments);
				try { scanAdFrames(this, 0); } catch (_) {}
				return res;
			};
		}
	} catch (_) {}
};
var scanAdFrames = function (doc, depth) {
	if (!doc || depth > 5) return;
	attachClickGuard(doc);
	try {
		var frames = doc.querySelectorAll("iframe");
		for (var i = 0; i < frames.length; i++) {
			var sub = frames[i];
			if (!sub.__frClickLoadBound) {
				sub.__frClickLoadBound = true;
				sub.addEventListener("load", function () {
					try { scanAdFrames(this.contentDocument, depth + 1); } catch (_) {}
				});
				win.setTimeout(function (el, d) {
					try { if (el.isConnected && el.contentDocument) scanAdFrames(el.contentDocument, d + 1); } catch (_) {}
				}, 600, sub, depth);
				win.setTimeout(function (el, d) {
					try { if (el.isConnected && el.contentDocument) scanAdFrames(el.contentDocument, d + 1); } catch (_) {}
				}, 2500, sub, depth);
			}
			try {
				if (sub.contentDocument) scanAdFrames(sub.contentDocument, depth + 1);
			} catch (_) {}
		}
	} catch (_) {}
};
win.addEventListener("click", handleAdClick, true);
if (!isAdFrame) return;
var scanTimer = 0;
var scheduleScan = function () {
	if (scanTimer) return;
	scanTimer = win.setTimeout(function () {
		scanTimer = 0;
		try { if (win.document) scanAdFrames(win.document, 0); } catch (_) {}
	}, 250);
};
var watchAdFrames = function () {
	try {
		var doc = win.document;
		if (!doc || !doc.documentElement) return;
		scanAdFrames(doc, 0);
		if (!doc.documentElement.__frClickObs) {
			doc.documentElement.__frClickObs = true;
			var mo = new win.MutationObserver(function (records) {
				for (var i = 0; i < records.length; i++) {
					var added = records[i].addedNodes;
					for (var j = 0; j < added.length; j++) {
						var n = added[j];
						if (!n || n.nodeType !== 1) continue;
						if (n.tagName === "IFRAME" || (typeof n.querySelector === "function" && n.querySelector("iframe"))) {
							scheduleScan();
							return;
						}
					}
				}
			});
			mo.observe(doc.documentElement, { childList: true, subtree: true });
		}
	} catch (_) {}
};
watchAdFrames();
if (win.document) win.document.addEventListener("DOMContentLoaded", watchAdFrames, { once: true });
win.addEventListener("load", watchAdFrames, { once: true });
if (typeof win.__frAdBridge !== "function") {
	win.__frAdBridge = function (detail) {
		try {
			var payload = { __frAd: true, frameId: fid };
			if (detail && typeof detail === "object") {
				for (var k in detail) payload[k] = detail[k];
			}
			send(payload, "*");
		} catch (_) {}
	};
}
if (/[?&]t=rewarded(?:&|$)/.test(String(ctx.url || ""))) {
	var anchorTries = 0;
	var ensureAnchor = function () {
		try {
			var doc = win.document;
			if (!doc || !doc.body) {
				if (++anchorTries < 60) win.setTimeout(ensureAnchor, 50);
				return;
			}
			if (doc.querySelector("[data-av-rewarded='true']")) return;
			var btn = doc.createElement("button");
			btn.setAttribute("data-av-rewarded", "true");
			btn.setAttribute("aria-hidden", "true");
			btn.tabIndex = -1;
			btn.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none";
			doc.body.appendChild(btn);
		} catch (_) {}
	};
	ensureAnchor();
	if (win.document) win.document.addEventListener("DOMContentLoaded", ensureAnchor, { once: true });
	win.addEventListener("load", ensureAnchor, { once: true });
	var g = (win.googletag = win.googletag || {});
	g.cmd = g.cmd || [];
	g.cmd.push(function () {
		ensureAnchor();
		var gt = win.googletag;
		var p = gt && typeof gt.pubads === "function" ? gt.pubads() : null;
		if (!p) return;
		var origOn = p.addEventListener;
		var origDestroy = gt.destroySlots;
		var heldSlot = null;
		var heldEntry = null;
		var activeSlot = null;
		var visTimer = 0;
		var shownAt = 0;
		var earned = 0;
		var notifyHost = function (detail) {
			if (typeof win.__frAdBridge !== "function") return;
			var out = { tag: "rewarded" };
			for (var k in detail) out[k] = detail[k];
			win.__frAdBridge(out);
		};
		var stopVisPoll = function () {
			if (visTimer) { win.clearInterval(visTimer); visTimer = 0; }
		};
		var startVisPoll = function (entry) {
			stopVisPoll();
			visTimer = win.setInterval(function () {
				if (!activeSlot) { stopVisPoll(); return; }
				notifyHost({ state: "rewarded-visible", visible: entry.adOnScreen() });
			}, 450);
		};
		win.addEventListener("message", function (ev) {
			var cmd = ev && ev.data && ev.data.__frAdCmd;
			if (!cmd || !heldEntry) return;
			if (cmd === "show-rewarded") {
				try {
					var opened = heldEntry.show();
					if (opened === false) notifyHost({ state: "rewarded-closed", seconds: 0 });
					else startVisPoll(heldEntry);
				} catch (_) {
					notifyHost({ state: "rewarded-closed", seconds: 0 });
				}
			} else if (cmd === "refresh-rewarded") {
				heldEntry.refresh();
			}
		});
		var capture = function (e) {
			if (!e || e.__frAdHeld || typeof e.makeRewardedVisible !== "function") return;
			e.__frAdHeld = true;
			e.__cornerShown = true;
			var realShow = e.makeRewardedVisible;
			e.makeRewardedVisible = function () { return true; };
			heldSlot = e.slot || null;
			var entry = {
				slot: heldSlot,
				fromFrame: true,
				isLive: function () {
					try { return typeof gt.pubads === "function" && gt.pubads().getSlots().indexOf(heldSlot) !== -1; } catch (_) { return false; }
				},
				adOnScreen: function () {
					try {
						var w = win.innerWidth || 0;
						var h = win.innerHeight || 0;
						if (!w || !h) return false;
						// Query bare tag names and check .id directly: under STomp obfuscateDom,
						// comma-separated [id^=...] attribute-prefix selectors do not match
						// obfuscated DOM ids, whereas el.id returns the virtual id.
						var els = win.document.querySelectorAll("ins, iframe");
						for (var i = 0; i < els.length; i++) {
							var el = els[i];
							var id = String(el.id || "");
							if (id.indexOf("gpt_unit_") !== 0 && id.indexOf("google_ads_iframe_") !== 0) continue;
							var cs = win.getComputedStyle ? win.getComputedStyle(el) : null;
							if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) continue;
							var r = el.getBoundingClientRect();
							if (r.width >= w * 0.5 && r.height >= h * 0.5) return true;
						}
					} catch (_) {}
					return false;
				},
				refresh: function () {
					try {
						var slots = win.av && win.av.slots;
						if (Array.isArray(slots)) {
							for (var i = 0; i < slots.length; i++) {
								if (slots[i] && slots[i].type === "rewarded" && typeof slots[i].triggerRefresh === "function") {
									try { slots[i].triggerRefresh(); } catch (_) {}
								}
							}
						}
					} catch (_) {}
				},
				show: function () {
					activeSlot = heldSlot;
					shownAt = Date.now();
					earned = 0;
					return realShow.call(e);
				}
			};
			heldEntry = entry;
			var attachedDirect = false;
			try {
				host.__heldRewarded = entry;
				host.dispatchEvent(new host.Event("rewarded-held"));
				attachedDirect = true;
			} catch (_) {}
			// Cross-origin sitePool OOPIF path: notify host over postMessage.
			if (!attachedDirect) notifyHost({ state: "rewarded-ready" });
		};
		if (typeof origDestroy === "function") {
			gt.destroySlots = function (slots) {
				if (heldSlot && (!slots || slots.indexOf(heldSlot) !== -1)) {
					heldSlot = null;
					heldEntry = null;
					var clearedDirect = false;
					try {
						if (host.__heldRewarded && host.__heldRewarded.fromFrame) {
							host.__heldRewarded = null;
							host.dispatchEvent(new host.Event("rewarded-held"));
						}
						clearedDirect = true;
					} catch (_) {}
					if (!clearedDirect) notifyHost({ state: "rewarded-cleared" });
				}
				return origDestroy.apply(this, arguments);
			};
		}
		p.addEventListener = function (type, fn) {
			if (type === "rewardedSlotReady" && typeof fn === "function") {
				return origOn.call(this, type, function (e) { capture(e); return fn.apply(this, arguments); });
			}
			return origOn.apply(this, arguments);
		};
		origOn.call(p, "rewardedSlotReady", capture);
		origOn.call(p, "rewardedSlotGranted", function (e) {
			if (activeSlot && e.slot !== activeSlot) return;
			earned = (Date.now() - shownAt) / 1000;
			notifyHost({ state: "rewarded-granted", seconds: earned });
		});
		origOn.call(p, "rewardedSlotClosed", function (e) {
			if (activeSlot && e.slot !== activeSlot) return;
			activeSlot = null;
			stopVisPoll();
			notifyHost({ state: "rewarded-closed", seconds: earned });
		});
	});
} else if (/[?&]slot=/.test(u)) {
	var slotM = /[?&]slot=([a-z0-9-]+)/i.exec(u);
	var tagM = /[?&]t=([a-z0-9_-]+)/i.exec(u);
	var slotName = slotM ? slotM[1] : "";
	var slotTag = tagM ? tagM[1] : "";
	if (slotName && slotName !== "rewarded") {
		var dg = (win.googletag = win.googletag || {});
		dg.cmd = dg.cmd || [];
		dg.cmd.push(function () {
			if (win.__frAdSlotWatched) return;
			var gt = win.googletag;
			var p = gt && typeof gt.pubads === "function" ? gt.pubads() : null;
			if (!p || typeof p.addEventListener !== "function") return;
			win.__frAdSlotWatched = true;
			var filled = false;
			var emptyTries = 0;
			var brokenTries = 0;
			var isUnpaintedOrBroken = function (root) {
				try {
					var docs = [];
					var queue = [{ node: root, depth: 0 }];
					var seen = [root];
					var crossOriginFrame = false;
					var visibleAdFrame = false;
					for (var q = 0; q < queue.length && docs.length < 16; q++) {
						var item = queue[q];
						var fr = item.node && item.node.querySelectorAll ? item.node.querySelectorAll("iframe") : [];
						for (var i = 0; i < fr.length; i++) {
							var f = fr[i];
							var frRect = f.getBoundingClientRect ? f.getBoundingClientRect() : null;
							var isVis = !!(frRect && frRect.width >= 100 && frRect.height >= 40);
							if (isVis) visibleAdFrame = true;
							try {
								var cd = f.contentDocument;
								if (cd && seen.indexOf(cd) === -1) {
									seen.push(cd);
									docs.push(cd);
									if (item.depth < 4) queue.push({ node: cd, depth: item.depth + 1 });
								}
							} catch (_) {
								if (isVis) crossOriginFrame = true;
							}
						}
					}
					if (crossOriginFrame) return false;
					var broken = false, painted = false, textChars = 0;
					var chromeRe = /advertisement|ads by|ad options|send feedback|why this ad\\??|seen this ad multiple times|not interested in this ad|ad was inappropriate|ad covered content|stop seeing this ad|thanks\\.?\\s*feedback improves google ads|report this ad|open/gi;
					for (var d = 0; d < docs.length; d++) {
						var doc = docs[d];
						if (!doc || !doc.body) continue;
						var view = doc.defaultView;
						var imgs = doc.querySelectorAll("img");
						for (var k = 0; k < imgs.length; k++) {
							var im = imgs[k];
							if (!im.complete) continue;
							if ((im.naturalWidth >= 80 && im.naturalHeight >= 40) || (im.naturalWidth >= 48 && im.naturalHeight >= 48)) {
								painted = true;
								continue;
							}
							if (im.naturalWidth === 0) {
								var aw = Number(im.getAttribute("width") || 0), ah = Number(im.getAttribute("height") || 0);
								var alt = String(im.getAttribute("alt") || "");
								var r = im.getBoundingClientRect();
								if (aw >= 100 || ah >= 50 || /advert/i.test(alt) || (r.width >= 100 && r.height >= 40)) broken = true;
							}
						}
						if (!painted) {
							var media = doc.querySelectorAll("canvas,video,svg");
							for (var m = 0; m < media.length; m++) {
								var mr = media[m].getBoundingClientRect();
								if (mr.width >= 80 && mr.height >= 40) { painted = true; break; }
							}
						}
						if (!painted && view && typeof view.getComputedStyle === "function") {
							var els = doc.querySelectorAll("div,a,span,section");
							for (var b = 0; b < els.length && b < 40; b++) {
								var br = els[b].getBoundingClientRect();
								if (br.width < 80 || br.height < 40) continue;
								var bg = view.getComputedStyle(els[b]).backgroundImage;
								if (bg && bg !== "none") { painted = true; break; }
							}
						}
						var txt = (doc.body.innerText || "").replace(chromeRe, "").replace(/\\s+/g, " ").trim();
						textChars += txt.length;
					}
					if (painted || textChars >= 24) return false;
					return broken || visibleAdFrame;
				} catch (_) { return false; }
			};
			p.addEventListener("slotRenderEnded", function (e) {
				if (!e || !e.slot) return;
				// Ignore out-of-page / rewarded / anchor slots RevIQ defines outside #v-wrap:
				// an unfilled REWARD-1 slot must never kill the display slot inside #v-wrap.
				var wrap = win.document && win.document.getElementById("v-wrap");
				var sid = typeof e.slot.getSlotElementId === "function" ? e.slot.getSlotElementId() : "";
				var target = sid && win.document ? win.document.getElementById(sid) : null;
				if (!wrap || !target || !wrap.contains(target)) return;
				var maxEmpty = slotName === "left-rail-2" ? 1 : 2;
				if (e.isEmpty) {
					if (filled) return;
					if (emptyTries < maxEmpty) {
						emptyTries++;
						win.setTimeout(function () { try { if (!filled) p.refresh([e.slot]); } catch (_) {} }, slotName === "left-rail-2" ? 2000 : 2500);
					} else if (typeof win.__frAdBridge === "function") {
						win.__frAdBridge({ state: "empty", tag: slotTag, reason: "unfilled" });
					}
					return;
				}
				filled = true;
				if (brokenTries < 2) {
					win.setTimeout(function () {
						if (brokenTries >= 2) return;
						var curWrap = win.document && win.document.getElementById("v-wrap");
						if (curWrap && isUnpaintedOrBroken(curWrap)) {
							brokenTries++;
							try { p.refresh([e.slot]); } catch (_) {}
						}
					}, 4200);
				}
			});
		});
	}
}
`;

/**
 * Runs inside proxied ad frames right after the engine installs its hooks and
 * before any ad script runs:
 * 1. Keeps `workerTransport` enabled so `<script src="mys.js"></script><script>mys.engine.init(...)</script>`
 *    written via `document.write()` into Google/GAM ad iframes executes in exact synchronous order
 *    (disabling `workerTransport` caused `ReferenceError: mys is not defined` / `osdlfm is not defined`
 *    and left display ad slots blank with only the AdChoices icon). Instead, caps the sync bridge
 *    `fetch()` timeout at 2200 ms (well below STomp's 4000 ms `sitePool` RPC timeout) so a dead
 *    tracker script can never stall the OOPIF or trigger `Controller closed` / `500`.
 * 2. Replaces the engine's synchronous Service-Worker cookie/storage busy-spin
 *    bridge with instant in-memory shims. HTTP Cookie/Set-Cookie headers still
 *    flow through the real SW jar untouched.
 */
function buildAdBridgePostHook(clientKey: string): string {
	return `
(function (win) {
	try {
		var cli = win[${JSON.stringify(clientKey)}];
		if (cli && typeof cli === "object") {
			var bridge = cli.$ao;
			if (bridge && typeof bridge.fetch === "function" && !bridge.__frCapped) {
				bridge.__frCapped = true;
				var origFetch = bridge.fetch;
				bridge.fetch = function (t, e, o, r, i) {
					var cap = 2200;
					var lim = typeof r === "number" && r > 0 ? Math.min(r, cap) : cap;
					return arguments.length >= 5
						? origFetch.call(this, t, e, o, lim, i)
						: origFetch.call(this, t, e, o, lim);
				};
			}
		}
	} catch (_) {}
	try {
		var jar = new Map();
		var cookieProto = win.Document && win.Document.prototype;
		if (cookieProto) {
			Object.defineProperty(cookieProto, "cookie", {
				configurable: true,
				enumerable: true,
				get: function () {
					var out = [];
					jar.forEach(function (v, k) { out.push(k + "=" + v); });
					return out.join("; ");
				},
				set: function (raw) {
					var s = String(raw == null ? "" : raw);
					var parts = s.split(";");
					var pair = (parts[0] || "").trim();
					var eq = pair.indexOf("=");
					if (eq <= 0) return;
					var name = pair.slice(0, eq).trim();
					var val = pair.slice(eq + 1).trim();
					var expired = false;
					for (var i = 1; i < parts.length; i++) {
						var attr = parts[i].trim();
						var low = attr.toLowerCase();
						if (low.indexOf("max-age=") === 0) {
							var ma = Number(attr.slice(8));
							if (!isNaN(ma) && ma <= 0) expired = true;
						} else if (low.indexOf("expires=") === 0) {
							var ts = Date.parse(attr.slice(8));
							if (!isNaN(ts) && ts <= Date.now()) expired = true;
						}
					}
					if (expired) jar.delete(name);
					else {
						if (jar.size >= 250 && !jar.has(name)) {
							var first = jar.keys().next().value;
							if (first !== undefined) jar.delete(first);
						}
						jar.set(name, val);
					}
				}
			});
		}
		var makeMemStorage = function () {
			var map = new Map();
			var api = {
				get length() { return map.size; },
				key: function (i) {
					var n = Number(i);
					if (isNaN(n) || n < 0 || n >= map.size) return null;
					var idx = 0;
					var res = null;
					map.forEach(function (_, k) { if (idx++ === n) res = k; });
					return res;
				},
				getItem: function (k) {
					var key = String(k);
					return map.has(key) ? map.get(key) : null;
				},
				setItem: function (k, v) {
					var key = String(k);
					if (map.size >= 250 && !map.has(key)) {
						var first = map.keys().next().value;
						if (first !== undefined) map.delete(first);
					}
					map.set(key, String(v));
				},
				removeItem: function (k) { map.delete(String(k)); },
				clear: function () { map.clear(); }
			};
			return typeof Proxy === "function"
				? new Proxy(api, {
						get: function (t, p, r) {
							if (typeof p === "string" && !(p in t)) return map.has(p) ? map.get(p) : undefined;
							var val = Reflect.get(t, p, r);
							return typeof val === "function" ? val.bind(t) : val;
						},
						set: function (t, p, v) {
							if (typeof p === "string" && !(p in t)) { t.setItem(p, v); return true; }
							return Reflect.set(t, p, v);
						},
						deleteProperty: function (t, p) {
							if (typeof p === "string" && !(p in t)) { map.delete(p); return true; }
							return Reflect.deleteProperty(t, p);
						},
						ownKeys: function () { return Array.from(map.keys()); },
						getOwnPropertyDescriptor: function (t, p) {
							if (typeof p === "string" && map.has(p)) return { configurable: true, enumerable: true, writable: true, value: map.get(p) };
							return Reflect.getOwnPropertyDescriptor(t, p);
						}
					})
				: api;
		};
		var ls = makeMemStorage();
		var ss = makeMemStorage();
		Object.defineProperty(win, "localStorage", { configurable: true, enumerable: true, get: function () { return ls; } });
		Object.defineProperty(win, "sessionStorage", { configurable: true, enumerable: true, get: function () { return ss; } });
	} catch (_) {}
	try {
		// Cosmetic-filter shield: STomp obfuscateDom scrambles id/class/name/data-*,
		// but external adblockers (uBlock Origin, AdGuard, AdBlock Plus, EasyList)
		// still hide elements inside proxied frames using generic CSS rules targeting
		// aria-label="Advertisement", title="3rd party ad content", alt="Advertisement",
		// iframe[width="728"][height="90"], iframe[scrolling="no"], iframe[frameborder="0"],
		// img[width="728"], and ins[style*="width:300px;height:250px"].
		// Strip those matching attributes from the real DOM while keeping exact visual
		// layout via logical CSS (inline-size/block-size) and shadowing values in a WeakMap
		// so GPT/Active View/creatives still read their original values.
		var elProto = win.Element && win.Element.prototype;
		if (elProto && !elProto.__frCosmeticShield) {
			elProto.__frCosmeticShield = true;
			var shadow = new WeakMap();
			var prevSetAttr = elProto.setAttribute;
			var prevSetAttrNS = elProto.setAttributeNS;
			var prevGetAttr = elProto.getAttribute;
			var prevHasAttr = elProto.hasAttribute;
			var prevRemoveAttr = elProto.removeAttribute;
			var labelRe = /advert|\\bads?\\b|3rd\\s*party|sponsor|promo|banner|google|why this ad|dismiss ad|close the ad/i;
			var cssLen = function (raw) {
				var s = String(raw == null ? "" : raw).trim();
				if (!s) return "";
				return /^\\d+(?:\\.\\d+)?$/.test(s) ? s + "px" : s;
			};
			var getBag = function (el, create) {
				var bag = shadow.get(el);
				if (!bag && create) { bag = Object.create(null); shadow.set(el, bag); }
				return bag;
			};
			var handleAttr = function (el, rawName, rawVal) {
				if (!el || !rawName) return false;
				var name = String(rawName).toLowerCase();
				var val = String(rawVal == null ? "" : rawVal);
				var tag = el.tagName ? String(el.tagName).toUpperCase() : "";
				if (name === "aria-label" || name === "title" || name === "alt") {
					if (labelRe.test(val)) {
						getBag(el, true)[name] = val;
						try { prevRemoveAttr.call(el, rawName); } catch (_) {}
						return true;
					}
					var b0 = getBag(el, false);
					if (b0 && name in b0) delete b0[name];
					return false;
				}
				if (tag === "IFRAME" && (name === "width" || name === "height" || name === "scrolling" || name === "frameborder")) {
					getBag(el, true)[name] = val;
					try { prevRemoveAttr.call(el, rawName); } catch (_) {}
					try {
						if (name === "width") { var w = cssLen(val); if (w) el.style.inlineSize = w; }
						else if (name === "height") { var h = cssLen(val); if (h) el.style.blockSize = h; }
						else if (name === "scrolling" && val.toLowerCase() === "no") el.style.overflow = "hidden";
						else if (name === "frameborder" && (val === "0" || val.toLowerCase() === "no")) el.style.border = "0";
					} catch (_) {}
					return true;
				}
				if (tag === "IMG" && (name === "width" || name === "height")) {
					var num = Number(val);
					if (Number.isFinite(num) && num >= 40) {
						getBag(el, true)[name] = val;
						try { prevRemoveAttr.call(el, rawName); } catch (_) {}
						try {
							if (name === "width") el.style.inlineSize = num + "px";
							else el.style.blockSize = num + "px";
						} catch (_) {}
						return true;
					}
				}
				return false;
			};
			elProto.setAttribute = function (name, val) {
				if (handleAttr(this, name, val)) return;
				return prevSetAttr.call(this, name, val);
			};
			if (typeof prevSetAttrNS === "function") {
				elProto.setAttributeNS = function (ns, name, val) {
					if ((ns === null || ns === "") && handleAttr(this, name, val)) return;
					return prevSetAttrNS.call(this, ns, name, val);
				};
			}
			elProto.getAttribute = function (name) {
				var bag = getBag(this, false);
				if (bag) {
					var k = String(name).toLowerCase();
					if (k in bag) return bag[k];
				}
				return prevGetAttr.call(this, name);
			};
			elProto.hasAttribute = function (name) {
				var bag = getBag(this, false);
				if (bag && String(name).toLowerCase() in bag) return true;
				return prevHasAttr.call(this, name);
			};
			elProto.removeAttribute = function (name) {
				var bag = getBag(this, false);
				if (bag) delete bag[String(name).toLowerCase()];
				return prevRemoveAttr.call(this, name);
			};
			var wrapProp = function (proto, prop, attrName) {
				if (!proto) return;
				var desc = Object.getOwnPropertyDescriptor(proto, prop);
				if (!desc || !desc.get || !desc.set) return;
				Object.defineProperty(proto, prop, {
					configurable: true,
					enumerable: desc.enumerable,
					get: function () {
						var bag = getBag(this, false);
						if (bag && attrName in bag) return bag[attrName];
						return desc.get.call(this);
					},
					set: function (v) {
						if (handleAttr(this, attrName, v)) return;
						return desc.set.call(this, v);
					}
				});
			};
			wrapProp(win.HTMLElement && win.HTMLElement.prototype, "title", "title");
			wrapProp(elProto, "ariaLabel", "aria-label");
			wrapProp(win.HTMLImageElement && win.HTMLImageElement.prototype, "alt", "alt");
			wrapProp(win.HTMLIFrameElement && win.HTMLIFrameElement.prototype, "width", "width");
			wrapProp(win.HTMLIFrameElement && win.HTMLIFrameElement.prototype, "height", "height");
			wrapProp(win.HTMLIFrameElement && win.HTMLIFrameElement.prototype, "scrolling", "scrolling");
			wrapProp(win.HTMLIFrameElement && win.HTMLIFrameElement.prototype, "frameBorder", "frameborder");
			var scrubAttrs = ["aria-label", "title", "alt", "width", "height", "scrolling", "frameborder"];
			var scrubEl = function (el) {
				if (!el || el.nodeType !== 1) return;
				for (var i = 0; i < scrubAttrs.length; i++) {
					var a = scrubAttrs[i];
					var v = prevGetAttr.call(el, a);
					if (v !== null) handleAttr(el, a, v);
				}
				if (el.tagName === "INS" && el.style) {
					try {
						var sw = el.style.width, sh = el.style.height;
						if (sw) { el.style.inlineSize = sw; el.style.width = ""; }
						if (sh) { el.style.blockSize = sh; el.style.height = ""; }
					} catch (_) {}
				}
			};
			var scrubTree = function (root) {
				if (!root) return;
				try {
					if (root.nodeType === 1) scrubEl(root);
					if (typeof root.querySelectorAll === "function") {
						var nodes = root.querySelectorAll("iframe,img,ins,[aria-label],[title],[alt]");
						for (var i = 0; i < nodes.length; i++) scrubEl(nodes[i]);
					}
				} catch (_) {}
			};
			var docProto = win.Document && win.Document.prototype;
			if (docProto) {
				for (var wIdx = 0; wIdx < 2; wIdx++) {
					(function (mName) {
						var origW = docProto[mName];
						if (typeof origW !== "function") return;
						docProto[mName] = function () {
							var res = origW.apply(this, arguments);
							scrubTree(this);
							return res;
						};
					})(wIdx === 0 ? "write" : "writeln");
				}
			}
			var startShield = function () {
				try {
					var doc = win.document;
					if (!doc || !doc.documentElement) return;
					scrubTree(doc);
					if (!doc.documentElement.__frCosmeticObs && typeof win.MutationObserver === "function") {
						doc.documentElement.__frCosmeticObs = true;
						var obs = new win.MutationObserver(function (records) {
							for (var r = 0; r < records.length; r++) {
								var rec = records[r];
								if (rec.type === "attributes" && rec.target) {
									scrubEl(rec.target);
								} else if (rec.addedNodes) {
									for (var n = 0; n < rec.addedNodes.length; n++) scrubTree(rec.addedNodes[n]);
								}
							}
						});
						obs.observe(doc.documentElement, {
							childList: true,
							subtree: true,
							attributes: true,
							attributeFilter: ["aria-label", "title", "alt", "width", "height", "scrolling", "frameborder", "style"]
						});
					}
				} catch (_) {}
			};
			startShield();
			if (win.document) win.document.addEventListener("DOMContentLoaded", startShield, { once: true });
		}
	} catch (_) {}
})(this);
`;
}

interface AdConfig {
	rewarded: string | null;
	ip: string | null;
	adHost: string | null;
	frameOrigin: string | null;
	proxyFallback: boolean;
}

let adConfigPromise: Promise<AdConfig> | null = null;
export function fetchAdConfig(): Promise<AdConfig> {
	adConfigPromise ??= cryptoFetch("/api/v/cfg")
		.then(res => {
			if (!res.ok) throw new Error(`ad config ${res.status}`);
			return res.json();
		})
		.then((data: { rewarded?: unknown; ip?: unknown; adHost?: unknown; frameOrigin?: unknown; proxyFallback?: unknown } | null) => ({
			rewarded: typeof data?.rewarded === "string" && data.rewarded ? data.rewarded : null,
			ip: typeof data?.ip === "string" && data.ip ? data.ip : null,
			adHost: typeof data?.adHost === "string" && data.adHost ? data.adHost : null,
			frameOrigin: typeof data?.frameOrigin === "string" && /^https?:\/\/[^/\s]+$/i.test(data.frameOrigin) ? data.frameOrigin : null,
			proxyFallback: data?.proxyFallback !== false,
		}))
		.catch(() => {
			adConfigPromise = null;
			return { rewarded: null, ip: null, adHost: null, frameOrigin: null, proxyFallback: true };
		});
	return adConfigPromise;
}

/** Canonical domain every ad placement runs under so RevIQ/GPT always sees fracit.al. */
export const CANONICAL_AD_HOST = "fracit.al";

/** Public DNS hostname for the current site, falling back to fracit.al on localhost/IPs. */
export function resolveAdHost(): string {
	if (typeof window === "undefined") return CANONICAL_AD_HOST;
	const raw = window.location.hostname.toLowerCase().replace(/\.$/, "");
	const host = raw.startsWith("www.") ? raw.slice(4) : raw;
	if (!host || host.length > 253) return CANONICAL_AD_HOST;
	const labels = host.split(".");
	if (labels.length < 2) return CANONICAL_AD_HOST;
	if (!labels.every(l => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return CANONICAL_AD_HOST;
	if (/^\d+$/.test(labels[labels.length - 1])) return CANONICAL_AD_HOST;
	return host;
}

/** True only when the browser is actually on fracit.al (or www.fracit.al). */
export function isOnCanonicalAdHost(): boolean {
	if (typeof window === "undefined") return false;
	const raw = window.location.hostname.toLowerCase().replace(/\.$/, "");
	const host = raw.startsWith("www.") ? raw.slice(4) : raw;
	return host === CANONICAL_AD_HOST;
}

export interface AdFrameUrlOptions {
	slot?: string;
	slots?: readonly string[];
	maxWidth?: number;
	tag?: string;
}

/** Target URL the STomp ad frame navigates to (always canonical fracit.al). */
export function buildAdFrameUrl(options?: AdFrameUrlOptions | string): string {
	const host = useAdStompStore.getState().adHost || CANONICAL_AD_HOST;
	const opts: AdFrameUrlOptions = typeof options === "string" ? { slot: options } : (options ?? {});
	const params = new URLSearchParams();
	if (opts.slots?.length) params.set("slots", opts.slots.join(","));
	else if (opts.slot) params.set("slot", opts.slot);
	if (opts.maxWidth) params.set("mw", String(opts.maxWidth));
	if (opts.tag) params.set("t", opts.tag);
	const qs = params.toString();
	return `https://${host}${AD_FRAME_PATH}${qs ? `?${qs}` : ""}`;
}

/** Request rules applied to every outgoing request of the ad controller. */
export function buildAdRequestRules(clientIp: string | null): RequestRule[] {
	if (!clientIp) return [];
	return [{ match: {}, action: { requestHeaders: { "X-Real-IP": clientIp } } }];
}

export type AdStompStatus = "idle" | "booting" | "ready" | "failed";
export type AdTransportMode = "direct" | "blocked" | "stomp";
export type AdFrameOriginState = "pending" | "ready" | "none";

interface AdStompState {
	mode: AdTransportMode;
	status: AdStompStatus;
	controller: StompController | null;
	frameId: string | null;
	clientIp: string | null;
	adHost: string | null;
	/** Verified cross-origin OOPIF origin for isolated direct display ad frames (never equal to window.location.origin). */
	frameOrigin: string | null;
	frameOriginState: AdFrameOriginState;
	error: string | null;
}

export const useAdStompStore = create<AdStompState>()(() => ({
	// On fracit.al itself, direct mode already runs on fracit.al (with STomp fallback if blocked).
	// On any other domain (cloak domains, alt hosts), start directly in STomp mode so every ad
	// placement runs inside https://fracit.al/_/v instead of the current hostname.
	mode: isOnCanonicalAdHost() ? "direct" : "stomp",
	status: "idle",
	controller: null,
	frameId: null,
	clientIp: null,
	adHost: CANONICAL_AD_HOST,
	frameOrigin: null,
	frameOriginState: "pending",
	error: null,
}));

let lastOpenedAd: { url: string; at: number } | null = null;

/**
 * Opens a clicked ad landing URL in a new Fracital tab (unwrapping any
 * embedded click-tracker destination like `adurl=` so the browsing tab loads
 * the advertiser page directly instead of hitting a blocked tracker).
 */
export async function openAdUrl(url: string): Promise<void> {
	const controller = useAdStompStore.getState().controller;
	const unrouted = ((controller?.unroute ? await controller.unroute(url).catch(() => null) : null) || url).trim();
	if (!/^https?:\/\//i.test(unrouted)) return;
	try {
		if (new URL(unrouted).pathname === AD_FRAME_PATH) return;
	} catch {
		return;
	}
	const target = extractAdDestination(unrouted) || unrouted;
	const now = Date.now();
	if (lastOpenedAd && lastOpenedAd.url === target && now - lastOpenedAd.at < 1500) return;
	lastOpenedAd = { url: target, at: now };
	useTabsStore.getState().newTab({ id: createId(), url: target, displayUrl: target, title: hostOf(target), icon: null, current: true });
}

if (typeof window !== "undefined") {
	window.addEventListener("message", event => {
		const data = event.data as { __frAd?: boolean; frameId?: string; state?: string; url?: string } | null;
		if (!data || data.__frAd !== true || data.state !== "open" || typeof data.url !== "string") return;
		const { frameId, frameOrigin } = useAdStompStore.getState();
		if (frameId && data.frameId && data.frameId !== frameId) return;
		if (!data.frameId && event.origin !== window.location.origin && (!frameOrigin || event.origin !== frameOrigin)) return;
		void openAdUrl(data.url);
	});
}

/**
 * Handles external adblocker / network filter detection:
 * - Default (`AD_PROXY_FALLBACK !== "0"`): switches to `"stomp"` and boots the dedicated
 *   X-Real-IP / 0xE5 STomp ad controller (isolated in `sitePool` OOPIF Process B when `frameOrigin`
 *   is available!), falling back to zero-RAM first-party cards only if STomp ad boot fails.
 * - Opt-out (`AD_PROXY_FALLBACK=0`): skips STomp deep-proxying and shows first-party cards immediately.
 */
export function switchAdsToStomp(): void {
	const current = useAdStompStore.getState().mode;
	if (current === "blocked") return;
	if (current !== "stomp") useAdStompStore.setState({ mode: "stomp" });
	void fetchAdConfig().then(config => {
		if (!config.proxyFallback) {
			useAdStompStore.setState({ mode: "blocked" });
			return;
		}
		void bootAdStomp().catch(() => {
			useAdStompStore.setState({ mode: "blocked" });
		});
	});
}

let probeStarted = false;
let frameOriginPromise: Promise<string | null> | null = null;
// Give direct js.rev.iq + gpt.js enough headroom on cold loads before falling back to STomp so unblocked
// browsers don't falsely spin up a second STomp controller + double-proxied ad frames.
// Blocked networks/ETP/uBlock still fail over in 0 ms via isShimmedGpt() / error listeners.
const DIRECT_PROBE_MS = IS_LOW_SPEC ? 6000 : 5000;

/** Resolves to the verified cross-origin OOPIF ad-frame origin (never same-origin), or null if unavailable. */
export function waitForAdFrameOrigin(): Promise<string | null> {
	startAdTransportProbe();
	return frameOriginPromise ?? Promise.resolve(useAdStompStore.getState().frameOrigin);
}

/**
 * Direct-first on fracit.al, STomp-canonical on all other domains:
 * - On fracit.al itself, lets unblocked clients load RevIQ directly on fracit.al
 *   and switches to the STomp + obfuscateDom fallback only when blocked.
 * - On any other domain (cloak domains, alt hosts), boots the STomp ad controller
 *   immediately so every ad runs under https://fracit.al/_/v.
 */
export function startAdTransportProbe(): void {
	if (probeStarted || typeof window === "undefined") return;
	probeStarted = true;

	// Warm /api/v/cfg immediately so adHost + IP are ready with zero extra round-trip if fallback triggers,
	// and verify any configured cross-origin OOPIF host (`frameOrigin`) so display ads run in a separate OS process.
	const configPromise = fetchAdConfig();
	frameOriginPromise = configPromise.then(async config => {
		const candidate = config.frameOrigin;
		if (!candidate || candidate === window.location.origin) {
			useAdStompStore.setState({ frameOrigin: null, frameOriginState: "none" });
			return null;
		}
		const ac = new AbortController();
		const timer = window.setTimeout(() => ac.abort(), 1500);
		try {
			const res = await fetch(`${candidate}${AD_FRAME_PATH}`, { method: "HEAD", mode: "cors", cache: "no-store", signal: ac.signal });
			if (res.ok && res.headers.get("x-v-frame") === "1") {
				useAdStompStore.setState({ frameOrigin: candidate, frameOriginState: "ready" });
				return candidate;
			}
		} catch {
			// Alternate origin unreachable (e.g. wildcard DNS not configured yet or loopback bound to single interface).
		} finally {
			window.clearTimeout(timer);
		}
		useAdStompStore.setState({ frameOrigin: null, frameOriginState: "none" });
		return null;
	});

	if (!isOnCanonicalAdHost()) {
		// Wait past first paint before booting the second STomp ad controller so
		// React + Filer + estrogen VM stay responsive on initial open (especially on
		// Firefox where the SW shares the Isolated Web Content process).
		window.setTimeout(switchAdsToStomp, IS_FIREFOX ? 900 : 200);
		return;
	}

	// Detects browser/adblock GPT surrogates (Firefox SmartBlock `google-publisher-tags.js` shim
	// from Betterfox / Strict ETP, uBlock Origin's `googletagservices_gpt.js`, etc.) which set
	// `pubadsReady = true` with no-op `noopthisfn` stubs and an empty `getVersion()`, tricking a
	// naive `pubadsReady` check into staying in direct mode with zero ads ever rendering.
	const isShimmedGpt = (): boolean => {
		const gt = (
			window as unknown as {
				googletag?: {
					pubadsReady?: boolean;
					getVersion?: () => string;
					pubads?: () => Record<string, unknown> | null;
					enableServices?: () => void;
				};
			}
		).googletag;
		if (!gt) return false;
		try {
			const pubads = typeof gt.pubads === "function" ? gt.pubads() : null;
			for (const fn of [pubads?.clearCategoryExclusions, pubads?.setTargeting, gt.enableServices]) {
				if (typeof fn !== "function") continue;
				if (/^noop/i.test(fn.name)) return true;
				const src = Function.prototype.toString.call(fn).replace(/\s+/g, "");
				if (/^function[^{]*\{(?:returnthis;?)?\}$/.test(src) || /^\([^)]*\)=>(?:\{\}|this)$/.test(src)) return true;
			}
			if (gt.pubadsReady && (typeof gt.getVersion !== "function" || !String(gt.getVersion() || "").trim())) return true;
		} catch {
			return false;
		}
		return false;
	};

	// Require real GPT (`pubadsReady` + non-empty `getVersion()` + not a no-op SmartBlock/uBO shim).
	const directLoaded = () => {
		const gt = (window as unknown as { googletag?: { pubadsReady?: boolean; getVersion?: () => string } }).googletag;
		if (!gt?.pubadsReady || isShimmedGpt()) return false;
		return typeof gt.getVersion === "function" && String(gt.getVersion() || "").trim().length > 0;
	};

	// Check as soon as GPT runs its command queue: Firefox's SmartBlock shim drains `googletag.cmd`
	// immediately with `noopthisfn` stubs, letting us switch to STomp in 0 ms without waiting for timeout.
	const gtQueue = (window as Window & { googletag?: { cmd?: Array<() => void> } }).googletag;
	gtQueue?.cmd?.push(() => {
		if (isShimmedGpt()) switchAdsToStomp();
	});
	if (isShimmedGpt()) {
		switchAdsToStomp();
		return;
	}

	// If GPT itself fails to load (e.g. Firefox Enhanced Tracking Protection blocking doubleclick.net),
	// switch directly to STomp fallback immediately.
	const onScriptError = (e: Event) => {
		const target = e.target as HTMLScriptElement | null;
		if (target?.tagName === "SCRIPT" && target.src && /doubleclick\.net\/tag\/js\/gpt\.js/i.test(target.src)) {
			if (!directLoaded()) switchAdsToStomp();
		}
	};
	window.addEventListener("error", onScriptError, true);

	const fallbackToStomp = () => {
		if (!directLoaded()) switchAdsToStomp();
	};

	const revTag = document.querySelector<HTMLScriptElement>('script[src*="js.rev.iq/"]');
	const earlyGptFailed = Boolean((window as Window & { __frGptFailed?: boolean }).__frGptFailed);
	if (earlyGptFailed && !directLoaded()) {
		switchAdsToStomp();
		return;
	}
	const earlyFailed = Boolean((window as Window & { __frRevFailed?: boolean }).__frRevFailed);
	if (!revTag || earlyFailed) {
		fallbackToStomp();
		return;
	}
	revTag.addEventListener("error", fallbackToStomp, { once: true });

	// Start the probe timer right away (do not wait for window.load, which stalls on slow subresources).
	window.setTimeout(fallbackToStomp, DIRECT_PROBE_MS);
}

const AD_LOG_SIZE = 100;
const adRequestLog: RequestEvent[] = [];
const logAdRequest = (info: RequestEvent) => {
	adRequestLog.push(info);
	if (adRequestLog.length > AD_LOG_SIZE) adRequestLog.splice(0, adRequestLog.length - AD_LOG_SIZE);
};

let adBootPromise: Promise<StompController> | undefined;

/**
 * Boots the dedicated STomp controller for ads once (idempotent).
 * Shares the same service worker and Wisp carrier with the browsing engine,
 * but keeps adblock off and injects `X-Real-IP` on all ad network traffic.
 */
export function bootAdStomp(): Promise<StompController> {
	adBootPromise ??= (async () => {
		useAdStompStore.setState({ status: "booting", error: null });
		try {
			if (!("serviceWorker" in navigator)) throw new Error("Service workers are not supported");
			if (!wispURL) throw new Error("No relay URL");

			const [{ StompController, registration }, config] = await Promise.all([ensureStompRegistration(), fetchAdConfig()]);

			const id = `v-${createId().slice(0, 12)}`;
			const rules = buildAdRequestRules(config.ip);
			// Keep sitePool off for the STomp ad controller: @sysce/stomp's sitePool agentOptions()
			// builder omits `obfuscateDom`, which leaves `data-ad`, `data-google-*`, `gpt_unit_*`,
			// and `google_ads_iframe_*` in plaintext in the real DOM where external adblockers
			// immediately hide them with cosmetic CSS filters. Direct (unblocked) ads still use the
			// cross-origin OOPIF (`frameOrigin`) in AdBanner and nativeAdSlots.
			const sitePool = false;

			const adFrameHome = new WeakMap<object, string>();
			const controller = new StompController({
				serviceworker: registration,
				// Always keep 1 rewrite worker on the ad controller: it shares the same Service Worker
				// with browsing tabs, so rewriteWorkers: 0 dumps megabytes of Prebid/GPT/RevIQ JS rewriting
				// and obfuscateCSS() onto the SW's single main thread and stalls every browsing tab.
				rewriteWorkers: 1,
				// Ad frames report via AD_BRIDGE_PRE_HOOK / onNavigate; disable STomp's 500ms frame poll loop.
				...({ pollInterval: 0 } as Record<string, unknown>),
				serviceWorkers: false,
				membrane: false,
				// Isolate proxied X-Real-IP / 0xE5 ad frames into a separate OS renderer process (OOPIF)
				// so Prebid + GPT + obfuscateDom never contend with Fracital + YouTube's main JS thread.
				sitePool,
				transport: {
					module: TRANSPORT_MODULE,
					options: [{ wisp: wispURL }],
					http3: { module: H3_MODULE },
					webTransport: true,
					transparentDomains: AD_TRANSPARENT_DOMAINS,
				},
				directory: STOMP_DIRECTORY,
				assets: STOMP_ASSETS,
				id,
				codec: "xor",
				cache: true,
				adblock: false,
				obfuscateDom: true,
				frameBridge: "__frAdBridge",
				onFrameMessage: data => {
					if (!data || typeof data !== "object") return;
					window.postMessage({ ...(data as Record<string, unknown>), __frAd: true, frameId: id }, "*");
				},
				names: __STOMP_NAMES__,
				rules,
				hooks: {
					init: {
						pre: { source: AD_BRIDGE_PRE_HOOK },
						post: { source: buildAdBridgePostHook(__STOMP_NAMES__.client) },
					},
				},
				onOpen: url => {
					void openAdUrl(url);
				},
				onRequest: logAdRequest,
				onNavigate: (info, frame) => {
					const rawUrl = info?.url || "";
					if (!/^https?:\/\//i.test(rawUrl)) return;
					try {
						if (new URL(rawUrl).pathname === AD_FRAME_PATH) {
							adFrameHome.set(frame, rawUrl);
							return;
						}
					} catch {
						return;
					}
					// If an ad click navigated the ad frame itself (e.g. target="_top" or top.location),
					// open the destination in a new Fracital tab and restore the ad frame.
					void openAdUrl(rawUrl);
					const home = adFrameHome.get(frame);
					if (home) void frame.go(home).catch(() => undefined);
					else void frame.back().catch(() => undefined);
				},
			});

			try {
				await controller.wait(15000);
			} catch (error) {
				resetStompRegistration();
				throw error;
			}
			useAdStompStore.setState({ status: "ready", controller, frameId: id, clientIp: config.ip, adHost: config.adHost || CANONICAL_AD_HOST });
			return controller;
		} catch (error) {
			adBootPromise = undefined;
			const message = error instanceof Error ? error.message : String(error);
			useAdStompStore.setState({ status: "failed", error: message });
			throw error;
		}
	})();
	return adBootPromise;
}

export function getAdRequestLog(): readonly RequestEvent[] {
	return adRequestLog;
}
