import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Context, MiddlewareHandler } from "hono";
import { createFirewall, type FirewallDevGateInput, type FirewallServer, type FirewallSubmission } from "@sysce/estrogen/firewall/server";
import { AD_FRAME_PATH } from "./ad-tag";
import { chatPath } from "./chat-relay";
import { discoverCloakSites } from "./cloak-routing";

export const FIREWALL_VERIFY_PATH = "/__estrogen_fw/verify";
export const FIREWALL_DEV_CONFIRM_PATH = "/__estrogen_fw/dev-confirm";

const STATIC_EXT_RE = /\.(?:js|mjs|cjs|css|wasm|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf|eot|json|bin|swf|map|txt|xml|mp3|mp4|webm|ogg|wav|pdf)$/i;

let cloakIconMap: Map<string, string> | null = null;

/** Resolve the favicon URL for a host so decoy sites show their own icon and direct hosts show /icon.svg. */
export function resolveSiteIconUrl(hostname: string): string {
	if (!cloakIconMap) {
		cloakIconMap = new Map();
		for (const [host, root] of discoverCloakSites().hostRoots) {
			const icon = existsSync(resolve(root, "favicon.svg")) ? "/favicon.svg" : "/favicon.ico";
			cloakIconMap.set(host, icon);
		}
	}
	const normalized = hostname.toLowerCase().replace(/^www\./, "");
	return cloakIconMap.get(hostname.toLowerCase()) || cloakIconMap.get(normalized) || "/icon.svg";
}

/**
 * Resolve the firewall HMAC secret from environment (>= 16 bytes).
 * Falls back to a random per-process 32-byte hex secret for local development.
 */
function resolveFirewallSecret(): string {
	const raw = (process.env.ESTROGEN_FIREWALL_SECRET || process.env.FIREWALL_SECRET || "").trim();
	if (raw.length >= 16) return raw;
	if (process.env.NODE_ENV === "production") {
		console.warn("ESTROGEN_FIREWALL_SECRET is unset or shorter than 16 bytes; using ephemeral secret (clearance cookies will reset on restart)");
	}
	return randomBytes(32).toString("hex");
}

/** Extract a clean hostname (no port) from forwarded/host headers. */
export function requestHostname(rawHostHeader: string): string {
	const first = rawHostHeader.split(",")[0].trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
	return first || "fracit.al";
}

const SEO_DIRECT_HOSTS = new Set(["fracit.al", "fracital.xyz"]);
const SEARCH_CRAWLER_PATTERNS = [
	"googlebot", "google-inspectiontool", "googleother", "mediapartners-google",
	"adsbot-google", "bingbot", "msnbot", "duckduckbot", "applebot",
	"yandexbot", "slurp", "discordbot", "twitterbot", "facebookexternalhit",
	"linkedinbot", "slackbot", "whatsapp", "telegrambot", "oai-searchbot",
	"perplexitybot", "pinterestbot", "embedly", "qwantify", "baiduspider", "sogou",
];
const BLOCKED_BOT_PATTERNS = [
	"curl/", "wget/", "python-requests", "python-urllib", "httpx/", "aiohttp/",
	"go-http-client", "libwww-perl", "scrapy", "httpie", "httpclient",
	"axios/", "node-fetch", "undici", "java/", "okhttp",
	"headlesschrome", "phantomjs", "slimerjs", "playwright", "puppeteer",
	"selenium", "sqlmap", "nikto", "nmap", "masscan", "zgrab", "censys", "shodan",
];

export const SEO_TITLE = "Fracital - Browser Workspace, Web Proxy, Games &amp; Music";
export const SEO_DESCRIPTION = "Fracital is a free browser workspace with a fast built-in web proxy, browser games, music streaming with Last.fm and ListenBrainz sync, a file manager, and a code editor.";

/** Resolve canonical direct SEO host (`fracit.al` or `fracital.xyz`). Excludes `byod.*` and decoys. */
export function canonicalSeoHost(rawHostHeader: string): string | null {
	const host = requestHostname(rawHostHeader);
	if (host.startsWith("byod.")) return null;
	const bare = host.startsWith("www.") ? host.slice(4) : host;
	return SEO_DIRECT_HOSTS.has(bare) ? bare : null;
}

/** True for recognized search/social crawlers (never CLI/automation tools). */
export function isSearchCrawlerUa(ua: string): boolean {
	const lower = (ua || "").trim().toLowerCase();
	if (!lower) return false;
	if (BLOCKED_BOT_PATTERNS.some(p => lower.includes(p))) return false;
	return SEARCH_CRAWLER_PATTERNS.some(p => lower.includes(p));
}

function buildSeoMetaBlock(canonicalHost: string): string {
	return `<meta name="description" content="${SEO_DESCRIPTION}" />` +
		`<link rel="canonical" href="https://${canonicalHost}/" />` +
		`<meta property="og:type" content="website" />` +
		`<meta property="og:site_name" content="Fracital" />` +
		`<meta property="og:title" content="${SEO_TITLE}" />` +
		`<meta property="og:description" content="${SEO_DESCRIPTION}" />` +
		`<meta property="og:url" content="https://${canonicalHost}/" />` +
		`<meta property="og:image" content="https://${canonicalHost}/icon.svg" />` +
		`<meta name="twitter:card" content="summary" />` +
		`<meta name="twitter:title" content="${SEO_TITLE}" />` +
		`<meta name="twitter:description" content="${SEO_DESCRIPTION}" />` +
		`<meta name="twitter:image" content="https://${canonicalHost}/icon.svg" />` +
		`<script type="application/ld+json">${JSON.stringify({
			"@context": "https://schema.org",
			"@graph": [
				{ "@type": "Organization", name: "Fracital", url: `https://${canonicalHost}/`, logo: `https://${canonicalHost}/icon.svg` },
				{ "@type": "WebSite", name: "Fracital", url: `https://${canonicalHost}/` },
				{ "@type": "WebApplication", name: "Fracital", url: `https://${canonicalHost}/`, applicationCategory: "BrowserApplication", operatingSystem: "Any", description: SEO_DESCRIPTION, offers: { "@type": "Offer", price: "0", priceCurrency: "USD" } },
			],
		})}</script>`;
}

/** Inject direct-host SEO head metadata into the SPA shell without touching dist/index.html. */
export function injectSeoHead(html: string, canonicalHost: string): string {
	const robotsIndex = `<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1" />`;
	let out = html.replace(/<meta\b[^>]*\bname\s*=\s*["']?robots["']?[^>]*\bnoindex\b[^>]*>/i, robotsIndex);
	out = out.replace(/<title>\s*Workspace\s*<\/title>/i, `<title>${SEO_TITLE}</title>`);
	const block = buildSeoMetaBlock(canonicalHost);
	return /<\/head>/i.test(out) ? out.replace(/<\/head>/i, () => `${block}</head>`) : out;
}

/** Semantic SSR landing page for search/social crawlers (never exposes WISP_GATE_KEY or wcs). */
export function renderCrawlerSeoPage(canonicalHost: string): string {
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1" />
<meta name="theme-color" content="#1a1a1a" />
<link rel="icon" type="image/svg+xml" href="/icon.svg" />
<title>${SEO_TITLE}</title>${buildSeoMetaBlock(canonicalHost)}
<style>:root{color-scheme:dark;--bg:#1a1a1d;--fg:#e8e8ea;--muted:#a3a3ab;--line:#ffffff1f;--link:#8ab4ff}@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#fafafa;--fg:#1d1d20;--muted:#5d5d66;--line:#0000001a;--link:#1f5fd6}}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}main{max-width:760px;margin:0 auto;padding:40px 20px 64px}nav{display:flex;gap:16px;flex-wrap:wrap;align-items:center;margin-bottom:32px;font-size:15px}nav .brand{font-weight:800;margin-right:auto;color:var(--fg);text-decoration:none}h1{font-size:34px;line-height:1.2;margin:0 0 12px}h2{font-size:20px;margin:28px 0 8px}p,li{color:var(--fg)}.lead{color:var(--muted);font-size:18px}a{color:var(--link)}footer{margin-top:48px;color:var(--muted);font-size:14px;border-top:1px solid var(--line);padding-top:16px}</style></head>
<body><main>
<nav><a class="brand" href="/">Fracital</a><a href="/blog">Blog</a><a href="/tos">Terms</a><a href="/privacy">Privacy</a></nav>
<header><h1>Fracital</h1><p class="lead">${SEO_DESCRIPTION}</p></header>
<section><h2>What is inside Fracital</h2><ul>
<li><strong>Web proxy:</strong> Browse websites inside tabbed and split-screen views directly in your browser.</li>
<li><strong>Music player:</strong> Search and stream tracks, albums, artists, charts, and radio with optional Last.fm and ListenBrainz scrobbling.</li>
<li><strong>Browser games:</strong> Play web and Flash games (via Ruffle) with optional cloud save backups.</li>
<li><strong>Files and editor:</strong> Organize browser files and edit code or text with a built-in Monaco editor.</li>
<li><strong>Optional accounts:</strong> Sync settings, playlists, saved music, themes, and extensions across devices.</li>
</ul></section>
<section><h2>Updates and policies</h2><ul>
<li><a href="/blog">Dev blog and policy updates</a></li>
<li><a href="/tos">Terms of Service</a></li>
<li><a href="/privacy">Privacy Policy</a></li>
</ul></section>
<footer>&copy; Fracital 2026 &middot; <a href="/blog">Blog</a> &middot; <a href="/tos">Terms</a> &middot; <a href="/privacy">Privacy</a> &middot; <a href="mailto:contact@fracit.al">contact@fracit.al</a></footer>
</main></body></html>`;
}

function isPublicSeoContentPath(pathname: string): boolean {
	if (pathname === "/robots.txt" || pathname === "/sitemap.xml" || pathname === "/tos" || pathname === "/privacy" || pathname === "/terms" || pathname === "/blog") return true;
	return pathname.startsWith("/blog/") && pathname.length > 6 && !pathname.slice(6).includes("/");
}

/**
 * Returns true when a request should be gated by the human-verification firewall.
 * Skips the verify endpoint, API/ad/relay routes, public SEO/legal/blog routes, and static assets.
 */
export function shouldGateRequest(method: string, pathname: string): boolean {
	if (method !== "GET" && method !== "HEAD") return false;
	if (pathname === FIREWALL_VERIFY_PATH || pathname === FIREWALL_DEV_CONFIRM_PATH) return false;
	if (pathname === AD_FRAME_PATH || pathname.startsWith(`${AD_FRAME_PATH}/`)) return false;
	if (pathname.startsWith("/api/")) return false;
	if (pathname.startsWith("/pipe/") || pathname.startsWith("/wisp/")) return false;
	if (pathname.startsWith("/assets/") || pathname.startsWith("/vendor/") || pathname.startsWith("/libs/")) return false;
	if (pathname === "/health" || pathname === "/sw.js" || pathname === "/ads.txt" || pathname === "/favicon.ico") return false;
	if (isPublicSeoContentPath(pathname)) return false;
	const chatBase = chatPath();
	if (chatBase && pathname.startsWith(chatBase)) return false;
	if (STATIC_EXT_RE.test(pathname)) return false;
	return true;
}

export function createSiteFirewall(overrides?: { secret?: string; secureCookie?: boolean; devGate?: boolean }): FirewallServer {
	const secret = overrides?.secret && overrides.secret.length >= 16 ? overrides.secret : resolveFirewallSecret();
	return createFirewall({
		secret,
		siteName: "fracit.al",
		brandName: "Estrogen",
		theme: "dark",
		mode: "managed",
		difficulty: 14,
		verifyPath: FIREWALL_VERIFY_PATH,
		devConfirmPath: FIREWALL_DEV_CONFIRM_PATH,
		...(overrides?.devGate !== undefined ? { devGate: overrides.devGate } : {}),
		secureCookie: overrides?.secureCookie ?? process.env.FIREWALL_SECURE_COOKIE !== "0",
	});
}

/** POST /__estrogen_fw/verify handler. */
export function firewallVerifyHandler(fw: FirewallServer) {
	return async (c: Context) => {
		const body = (await c.req.json().catch(() => null)) as FirewallSubmission | null;
		const ua = c.req.header("user-agent") || "";
		if (!body || typeof body !== "object") {
			c.header("Cache-Control", "no-store");
			return c.json({ ok: false, rayId: "", reason: "invalid-body" }, 403);
		}
		const result = await fw.verifySubmission(body, ua);
		c.header("Cache-Control", "no-store");
		if (result.rayId) c.header("X-Ray-ID", result.rayId);
		if (!result.ok) {
			return c.json({ ok: false, rayId: result.rayId, reason: result.reason }, 403);
		}
		if (result.setCookie) c.header("Set-Cookie", result.setCookie);
		return c.json({ ok: true, rayId: result.rayId }, 200);
	};
}

/** POST /__estrogen_fw/dev-confirm handler for the opt-in dev-only fallback gate. */
export function firewallDevConfirmHandler(fw: FirewallServer) {
	return async (c: Context) => {
		const body = (await c.req.json().catch(() => null)) as FirewallDevGateInput | null;
		const ua = c.req.header("user-agent") || "";
		const result = await fw.verifyDevGate(body, ua);
		c.header("Cache-Control", "no-store");
		if (result.rayId) c.header("X-Ray-ID", result.rayId);
		if (result.ok && result.setCookie) {
			c.header("Set-Cookie", result.setCookie);
			return c.json({ ok: true, rayId: result.rayId }, 200);
		}
		return c.json({ ok: false, reason: result.reason }, 403);
	};
}

/** Hono middleware that gates page routes behind the human-verification interstitial. */
export function firewallMiddleware(fw: FirewallServer): MiddlewareHandler {
	return async (c, next) => {
		const pathname = new URL(c.req.url).pathname;
		if (!shouldGateRequest(c.req.method, pathname)) {
			return next();
		}
		// Allow local terp deploy-gate health checks (`curl http://127.0.0.1:8080/`)
		// without gating, while still gating browser traffic and forwarded hosts.
		const rawHost = (c.req.header("host") || "").toLowerCase();
		const forwardedHost = c.req.header("x-forwarded-host");
		const ua = c.req.header("user-agent") || "";
		if (!forwardedHost && rawHost.startsWith("127.0.0.1:") && /^curl\//i.test(ua)) {
			return next();
		}
		const seoHost = canonicalSeoHost(forwardedHost || rawHost);
		if (seoHost && (pathname === "/" || pathname === "/index.html") && isSearchCrawlerUa(ua)) {
			return new Response(renderCrawlerSeoPage(seoHost), {
				status: 200,
				headers: {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "public, max-age=300",
					Vary: "User-Agent, Host",
				},
			});
		}
		const decision = await fw.checkRequest({
			cookie: c.req.header("cookie"),
			userAgent: ua,
			accept: c.req.header("accept"),
			acceptLanguage: c.req.header("accept-language"),
			secFetchMode: c.req.header("sec-fetch-mode"),
			secFetchDest: c.req.header("sec-fetch-dest"),
		});
		if (decision.action === "allow") {
			return next();
		}
		if (decision.action === "block") {
			const { html, rayId } = fw.renderBlockedHtml(decision.rayId);
			return new Response(html, {
				status: 403,
				headers: {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "no-store",
					"X-Ray-ID": rayId,
				},
			});
		}
		const host = requestHostname(forwardedHost || rawHost);
		const { html, rayId } = await fw.renderInterstitialHtml({
			siteName: host,
			siteIconUrl: resolveSiteIconUrl(host),
		});
		return new Response(html, {
			status: 403,
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"X-Ray-ID": rayId,
			},
		});
	};
}
