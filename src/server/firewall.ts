import { randomBytes } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { createFirewall, type FirewallServer, type FirewallSubmission } from "@sysce/estrogen/firewall/server";
import { AD_FRAME_PATH } from "./ad-tag";
import { chatPath } from "./chat-relay";

export const FIREWALL_VERIFY_PATH = "/__estrogen_fw/verify";

const STATIC_EXT_RE = /\.(?:js|mjs|cjs|css|wasm|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf|eot|json|bin|swf|map|txt|xml|mp3|mp4|webm|ogg|wav|pdf)$/i;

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

/**
 * Returns true when a request should be gated by the human-verification firewall.
 * Skips the verify endpoint, API/ad/relay routes, and static assets.
 */
export function shouldGateRequest(method: string, pathname: string): boolean {
	if (method !== "GET" && method !== "HEAD") return false;
	if (pathname === FIREWALL_VERIFY_PATH) return false;
	if (pathname === AD_FRAME_PATH || pathname.startsWith(`${AD_FRAME_PATH}/`)) return false;
	if (pathname.startsWith("/api/")) return false;
	if (pathname.startsWith("/pipe/") || pathname.startsWith("/wisp/")) return false;
	if (pathname.startsWith("/assets/") || pathname.startsWith("/vendor/") || pathname.startsWith("/libs/")) return false;
	if (pathname === "/sw.js" || pathname === "/ads.txt" || pathname === "/robots.txt" || pathname === "/favicon.ico") return false;
	const chatBase = chatPath();
	if (chatBase && pathname.startsWith(chatBase)) return false;
	if (STATIC_EXT_RE.test(pathname)) return false;
	return true;
}

export function createSiteFirewall(overrides?: { secret?: string; secureCookie?: boolean }): FirewallServer {
	const secret = overrides?.secret && overrides.secret.length >= 16 ? overrides.secret : resolveFirewallSecret();
	return createFirewall({
		secret,
		siteName: "fracit.al",
		brandName: "Estrogen",
		theme: "dark",
		mode: "managed",
		difficulty: 14,
		verifyPath: FIREWALL_VERIFY_PATH,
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
		const cookie = c.req.header("cookie");
		if (await fw.hasClearance(cookie, ua)) {
			return next();
		}
		const host = requestHostname(forwardedHost || rawHost);
		const { html, rayId } = await fw.renderInterstitialHtml({ siteName: host });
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
