#!/usr/bin/env node
/*
 * stomp-check.mjs: end-to-end check of the stomp engine inside the app. Boots
 * the app, turns on the experimental proxies setting, selects stomp, and
 * drives real tabs through the shell: a page's title and URL, the address bar
 * following the page, window.open becoming a tab, the error page for an
 * unreachable site (whose error global carries the per-build name, not the
 * engine's), the host page being controlled by Fracital's own root service
 * worker before stomp boots (the live site always is; stomp once adopted that
 * worker on a revive and hung), the tab favicon from the page's navigate
 * report, the build string in the engine selector, the address bar running
 * every navigation asked of it (the url the tab was sent to after the page
 * moved itself away, and the page's own url as a reload), and the controller
 * id surviving a reload.
 *
 *   node scripts/stomp-check.mjs http://localhost:5173/
 *
 * STOMP_CHECK_RESULTS=<file> also writes every check's name and result there
 * as JSON, even when the run stops early (stomp-update.yml reads it through
 * scripts/stomp-check-gate.mjs). A check of a site that answered a page in the
 * engine with 429 (Too Many Requests) while it was checked also carries
 * rateLimited: true. Wikipedia rate-limits the relay's shared exits on a
 * cookieless first visit, so its checks follow one warm-up visit whose
 * result is ignored; a page it still refused says nothing about the engine, and
 * its checks then fail without stopping the run.
 */
import { writeFileSync } from "node:fs";
import { chromium } from "playwright-core";

const base = process.argv[2];
if (!base) {
	console.error("usage: node scripts/stomp-check.mjs <base-url>");
	process.exit(1);
}

const ENGINE_DIR = "/vendor/rt/";
const results = [];
if (process.env.STOMP_CHECK_RESULTS) process.on("exit", () => writeFileSync(process.env.STOMP_CHECK_RESULTS, `${JSON.stringify(results)}\n`));
const check = (name, pass, detail = "", rateLimited = false) => {
	results.push(rateLimited && !pass ? { name, pass, rateLimited } : { name, pass });
	console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}${rateLimited && !pass ? " (the site answered 429)" : ""}`);
};
// 429 answers to the engine's pages so far: a response under the engine directory, or the
// console's "Failed to load resource" for one (the page's own ads load outside it).
let tooManyRequests = 0;

const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox", "--disable-gpu"] });
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", e => errors.push(String(e.stack || e)));
page.on("console", msg => {
	if (msg.type() === "error" || msg.type() === "warning") console.log(`  [console.${msg.type()}] ${msg.text().slice(0, 200)}`);
	if (/status of 429\b/.test(msg.text()) && (msg.location()?.url || "").includes(ENGINE_DIR)) tooManyRequests++;
});
page.on("response", response => {
	if (response.status() === 429 && response.url().includes(ENGINE_DIR)) tooManyRequests++;
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (fn, what, timeout = 30000) => {
	const start = Date.now();
	for (;;) {
		const value = await fn();
		if (value) return value;
		if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${what}`);
		await sleep(200);
	}
};
const appReady = async () => {
	await waitFor(() => page.evaluate(() => !!window.appReady), "appReady to be assigned");
	await page.evaluate(() => window.appReady);
};
// Opt in to the experimental engines and select stomp, then reload so the app
// reads it. Fracital's own start-up writes settings.json too (loadTheme reads
// the file, sets the theme and writes it back), so a write of ours that lands
// between that read and that write is lost: write, wait for the file to read
// back as written, and after the reload check again and repeat if it reverted.
const selectStomp = async () => {
	for (let attempt = 1; attempt <= 3; attempt++) {
		const kept = await page.evaluate(async () => {
			const path = "/settings.json";
			const fs = window.fr.fs.promises;
			for (let i = 0; i < 20; i++) {
				let data = {};
				try {
					data = JSON.parse(await fs.readFile(path, "utf8"));
				} catch {}
				if (data["experimental-proxies"] === true && data.proxy === "st") return true;
				data["experimental-proxies"] = true;
				data.proxy = "st";
				await fs.writeFile(path, JSON.stringify(data, null, 2), "utf8");
				await new Promise(r => setTimeout(r, 250));
			}
			return false;
		});
		await page.reload({ waitUntil: "load" });
		await appReady();
		const selected = await page.evaluate(async () => {
			try {
				const data = JSON.parse(await window.fr.fs.promises.readFile("/settings.json", "utf8"));
				return data["experimental-proxies"] === true && data.proxy === "st";
			} catch {
				return false;
			}
		});
		if (kept && selected) return;
	}
	throw new Error("could not keep the stomp engine selected in settings.json");
};

// --- boot on the default engine: stomp must not have started ---
await page.goto(base, { waitUntil: "load", timeout: 30000 });
await appReady();
await sleep(1500);
const idle = await page.evaluate(async dir => {
	const registrations = await navigator.serviceWorker.getRegistrations();
	return { controller: !!window.stompController, registered: registrations.some(r => new URL(r.scope).pathname === dir) };
}, ENGINE_DIR);
check("lazy boot: nothing of stomp runs while Scramjet is selected", !idle.controller && !idle.registered, JSON.stringify(idle));

// --- opt in, select stomp, reload so the app reads the setting ---
await selectStomp();

// Like the live site, the host page must be a client of Fracital's root service
// worker (sw.js at scope /) before stomp boots: stomp's worker is registered
// under its own scope next to it, and the controller must only ever adopt its
// own worker, never the root one.
const rootWorker = await page.evaluate(async () => {
	const origin = location.origin;
	const regs = await navigator.serviceWorker.getRegistrations();
	const root = regs.find(r => r.scope === `${origin}/`);
	return {
		controller: navigator.serviceWorker.controller?.scriptURL ?? null,
		rootScope: root?.scope ?? null,
		rootActive: root?.active?.scriptURL ?? null,
		expected: `${origin}/sw.js`,
	};
});
check("host page is controlled by the root service worker before stomp boots", rootWorker.controller === rootWorker.expected && rootWorker.rootActive === rootWorker.expected, JSON.stringify(rootWorker));

// Selecting the engine boots it (one controller for this browser tab).
await waitFor(() => page.evaluate(() => !!window.stompController), "the engine to boot once selected", 60000);
const stillRoot = await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null);
check("host page stays with the root worker after stomp boots", stillRoot === rootWorker.expected, stillRoot);
check("engine boots once selected", true);

// --- navigate the current tab through the address bar ---
// One address bar per tab; the current tab's is the one not parked under pointer-events-none.
const addressBar = () => page.locator("input#input:not(.pointer-events-none *)").first();
const go = async url => {
	const input = addressBar();
	await input.click();
	await input.fill(url);
	await input.press("Enter");
};
// The engine's frame for the current tab: the newest iframe routed under the engine directory.
const engineFrame = async () => {
	// Not the error page (err.<build stamp>.html).
	const frames = page.frames().filter(f => f.url().includes(ENGINE_DIR) && !/\/err\.[0-9a-f]+\.html$/.test(f.url()));
	return frames[frames.length - 1] ?? null;
};
const frameInfo = async () => {
	// The host's view: what the controller's frames report.
	return page.evaluate(() => {
		const controller = window.stompController;
		if (!controller) return null;
		const frames = controller.frames;
		const frame = frames[frames.length - 1];
		return frame ? { url: frame.url, title: frame.title, icon: frame.lastNavigate?.icon ?? null, count: frames.length, id: controller.id } : { count: 0, id: controller.id };
	});
};

await go("https://example.com/");
let info = await waitFor(
	async () => {
		const i = await frameInfo();
		return i?.url?.startsWith("https://example.com") && i.title ? i : null;
	},
	"example.com to report",
	45000,
);
check("example.com: frame url", info.url === "https://example.com/", info.url);
check("example.com: frame title", info.title === "Example Domain", info.title);
const docTitle = await (await engineFrame())?.title();
check("example.com: proxied document title", docTitle === "Example Domain", docTitle);
let address = await addressBar().inputValue();
check("example.com: address bar follows onNavigate", address === "https://example.com/", address);
const bodyText = await (await engineFrame())?.evaluate(() => document.body?.innerText?.slice(0, 60));
check("example.com: body rendered", (bodyText || "").length > 20, JSON.stringify(bodyText));

// --- every navigation the user asks for runs, even to the url the tab was last sent to ---
// The tab was sent to example.com; the page moves itself to example.org (the
// store's url stays example.com, only the display follows). Submitting
// example.com again must take the tab back there, and submitting the page's
// own URL must reload it rather than do nothing.
// The navigation runs as a script the page inserts, so it is page code the engine sees, not the test reaching in.
await (await engineFrame())?.evaluate(() => {
	const script = document.createElement("script");
	script.textContent = 'location.href = "https://example.org/";';
	document.body.appendChild(script);
});
info = await waitFor(
	async () => {
		const i = await frameInfo();
		return i?.url?.startsWith("https://example.org") && i.title ? i : null;
	},
	"the page to navigate itself to example.org",
	45000,
).catch(() => null);
// The controller's frame has the new url as it dispatches the report; the
// address bar follows with the render that report causes, some ms later.
address = await waitFor(
	async () => {
		const value = await addressBar().inputValue();
		return value === "https://example.org/" ? value : null;
	},
	"the address bar to follow the page",
	5000,
).catch(() => addressBar().inputValue());
check("page-made navigation: tab follows to example.org", info?.url === "https://example.org/" && address === "https://example.org/", `${info?.url} / ${address}`);
await go("https://example.com/");
info = await waitFor(
	async () => {
		const i = await frameInfo();
		return i?.url?.startsWith("https://example.com") && i.title ? i : null;
	},
	"example.com again after the page left it",
	30000,
).catch(() => null);
address = await addressBar().inputValue();
check("address bar: the url the tab was sent to runs again after the page moved", info?.url === "https://example.com/" && address === "https://example.com/", `${info?.url ?? (await frameInfo())?.url} / ${address}`);
// Mark the live document, submit its own URL, and expect a fresh document (no marker).
await (await engineFrame())?.evaluate(() => {
	window.__renavMarker = 2;
});
await go("https://example.com/");
const reloaded = await waitFor(
	async () => {
		const f = await engineFrame();
		const state = await f?.evaluate(() => ({ marker: window.__renavMarker ?? null, title: document.title })).catch(() => null);
		return state && state.marker === null && state.title === "Example Domain" ? state : null;
	},
	"the same url to load a fresh document",
	30000,
).catch(() => null);
check("address bar: the page's own url reloads it", !!reloaded, JSON.stringify(reloaded));

// Wikimedia rate-limits the relay's shared exits on a cookieless first visit:
// that 429 sets cookies, and the next visit with them (this one context) gets
// the article. So one warm-up visit first, whose result is ignored. It asks
// for the article with a query, because submitting the page's own url does
// not navigate (the known failure above), and its document is marked, so the
// checks read only the document of the visit after it.
const WIKI_URL = "https://en.wikipedia.org/wiki/Web_proxy";
await go(`${WIKI_URL}?warmup=1`);
await waitFor(
	async () => {
		const i = await frameInfo();
		return i?.url?.startsWith("https://en.wikipedia.org/") && i.title ? i : null;
	},
	"the wikipedia warm-up",
	60000,
).catch(() => null);
await (await engineFrame())
	?.evaluate(() => {
		window.__wikiWarmup = 1;
	})
	.catch(() => {});
// A 429 on the visit after the warm-up still fails its checks marked
// rateLimited, and the run goes on to the checks after them.
const tooManyBefore = tooManyRequests;
const wikiCheck = (name, pass, detail) => check(name, pass, detail, tooManyRequests > tooManyBefore);
await go(WIKI_URL);
info = await waitFor(
	async () => {
		const i = await frameInfo();
		if (!(i?.url?.startsWith("https://en.wikipedia.org/wiki/") && /Wikipedia/.test(i.title || ""))) return null;
		const fresh = await (await engineFrame())?.evaluate(() => !window.__wikiWarmup).catch(() => false);
		return fresh ? i : null;
	},
	"wikipedia to report",
	60000,
).catch(async error => {
	console.log(`  ${error.message}${tooManyRequests > tooManyBefore ? " (the site answered 429)" : ""}`);
	return (await frameInfo()) ?? {};
});
wikiCheck("wikipedia: frame url", /^https:\/\/en\.wikipedia\.org\/wiki\/(Web_proxy|Proxy_server)/.test(info.url || ""), info.url);
wikiCheck("wikipedia: frame title", /Wikipedia/.test(info.title || ""), info.title);
address = await addressBar().inputValue();
wikiCheck("wikipedia: address bar", /^https:\/\/en\.wikipedia\.org\/wiki\//.test(address), address);
await sleep(1500);
const wikiHeading = await (await engineFrame())?.evaluate(() => document.querySelector("h1")?.textContent?.trim()).catch(() => null);
wikiCheck("wikipedia: heading rendered", !!wikiHeading && !/too many requests/i.test(wikiHeading), wikiHeading);
// The icon comes from the page's own navigate report (NavigateInfo.icon), not from reading the frame's DOM.
wikiCheck("wikipedia: icon reported by the page", /^https:\/\/en\.wikipedia\.org\/.*favicon/.test(info.icon || ""), info.icon);
const tabIcon = await waitFor(
	() =>
		page.evaluate(() => {
			const tabs = [...document.querySelectorAll("[data-url][id]")];
			const img = tabs.map(t => t.querySelector("img")).find(Boolean);
			return img?.getAttribute("src") || null;
		}),
	"the tab favicon image",
	20000,
).catch(() => null);
wikiCheck("wikipedia: tab shows the favicon", !!tabIcon, tabIcon ? tabIcon.slice(0, 60) : "no img in the tab");
// The engine's rewrite workers (rw.js, vendor/rt) took scripts off the service
// worker: the request log reports where each script it rewrote was rewritten.
// Missing from the build, every script would say "service-worker".
const rewrittenIn = await page.evaluate(() => (window.stompRequestLog || []).filter(r => r.rewriteIn).map(r => r.rewriteIn));
// Wikipedia's scripts are the ones this counts (example.com has none).
wikiCheck("scripts are rewritten by the rewrite workers", rewrittenIn.includes("pool"), `${rewrittenIn.filter(w => w === "pool").length} pool, ${rewrittenIn.filter(w => w !== "pool").length} service worker`);

// --- the engine selector shows the controller's build ---
const build = await page.evaluate(() => window.stompController?.build);
const rowShowsBuild = await page.evaluate(b => [...document.querySelectorAll("span")].some(s => s.textContent === b), build);
check("selector shows the controller build", typeof build === "string" && build.length > 0 && rowShowsBuild, build);

// --- window.open from the page becomes a tab ---
const tabsBefore = await page.evaluate(() => document.querySelectorAll("[data-url][id]").length);
// Opened by a click in the page, as a user opens one: the engine keeps Chrome's
// popup rule, under which an activation another frame's input gave (the
// address bar's, seconds before) opens nothing, and a call from DevTools
// comes with no input event of the frame's own
const opener = await engineFrame();
await opener?.evaluate(() => {
	const button = document.createElement("button");
	button.id = "stomp-check-open";
	button.textContent = "open";
	button.style.cssText = "position:fixed;top:0;left:0;z-index:2147483647";
	button.onclick = () => window.open("https://example.org/", "_blank");
	document.body.append(button);
});
await opener?.click("#stomp-check-open").catch(error => console.log(`  the opener click failed: ${error.message.split("\n")[0]}`));
const tabsAfter = await waitFor(
	async () => {
		const n = await page.evaluate(() => document.querySelectorAll("[data-url][id]").length);
		return n > tabsBefore ? n : null;
	},
	"a new tab from window.open",
	15000,
).catch(() => tabsBefore);
check("window.open becomes a tab", tabsAfter === tabsBefore + 1, `${tabsBefore} -> ${tabsAfter}`);
info = await waitFor(
	async () => {
		const i = await frameInfo();
		return i?.url?.startsWith("https://example.org") ? i : null;
	},
	"the new tab to load example.org",
	30000,
).catch(() => null);
check("new tab loads the opened url", info?.url === "https://example.org/", info?.url);
address = await addressBar().inputValue();
check("new tab is current: address bar shows it", address === "https://example.org/", address);

// --- error page for an unreachable site ---
await go("https://nonexistent.invalid/");
// The global the service worker sets on the error page is the per-build name (names.error), never the engine's default.
const errorName = await page.evaluate(() => window.stompController?.config?.names?.error ?? null);
const errorInfo = await waitFor(
	async () => {
		for (const f of page.frames()) {
			if (!f.url().includes(ENGINE_DIR)) continue;
			const e = await f
				.evaluate(name => {
					const info = name ? globalThis[name] : null;
					if (!info) return null;
					return { ...info, heading: document.getElementById("title")?.textContent, shownUrl: document.getElementById("url")?.textContent, hasRetry: !!document.getElementById("retry"), defaultGlobal: "stompError" in globalThis };
				}, errorName)
				.catch(() => null);
			if (e) return e;
		}
		return null;
	},
	"the error page",
	45000,
).catch(() => null);
check("error page shows for nonexistent.invalid", !!errorInfo, JSON.stringify(errorInfo));
check("error page has Retry", !!errorInfo?.hasRetry);
check("error global carries the per-build name", !!errorName && errorName !== "stompError" && errorInfo?.defaultGlobal === false, `${errorName}`);
check("error page rendered the failure", errorInfo?.shownUrl === "https://nonexistent.invalid/" && !!errorInfo?.heading, `${errorInfo?.heading}: ${errorInfo?.shownUrl}`);
address = await addressBar().inputValue();
check("error page: address bar keeps the real url", address === "https://nonexistent.invalid/", address);

// --- reload keeps the controller id ---
const idBefore = await page.evaluate(() => ({ id: window.stompController?.id, saved: sessionStorage.getItem("fracital:st-controller") }));
await page.reload({ waitUntil: "load" });
await appReady();
await go("https://example.com/");
await waitFor(() => page.evaluate(() => !!window.stompController), "the engine after reload", 60000);
const idAfter = await page.evaluate(() => ({ id: window.stompController?.id, saved: sessionStorage.getItem("fracital:st-controller") }));
check("reload keeps the controller id", !!idBefore.id && idBefore.id === idAfter.id && idAfter.saved === idAfter.id, `${idBefore.id} -> ${idAfter.id}`);
const routed = await waitFor(async () => {
	const f = await engineFrame();
	return f?.url() || null;
}, "a routed frame after reload");
check("routed url carries the id", routed.includes(`${ENGINE_DIR}${idAfter.id}/`), routed);

console.log("page exceptions:", errors.length ? errors.slice(0, 3) : "none");
const failed = results.filter(r => !r.pass);
console.log(failed.length ? `STOMP E2E FAILED (${failed.length}/${results.length})` : `STOMP E2E PASSED (${results.length} checks)`);
await browser.close();
process.exit(failed.length ? 2 : 0);
