/**
 * On-demand TLS certificate validator (/ask) migrated from amph's
 * abulxt-domains.service onto terp.
 *
 * OpenResty's lua-resty-auto-ssl on the edge calls:
 *   GET http://<terp>:8822/ask?target=edge&domain=<host>
 * Returning 204 approves certificate issuance; 403 denies it.
 */
import dns from "node:dns/promises";
import http from "node:http";
import type { CommunityConfig } from "./config.ts";
import { communityDbReady } from "./db.ts";
import { RoutedDomains } from "./link-routes.ts";

const HOSTNAME_RE = /^(?=.{1,253}\.?$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*\.?$/i;

function normalizeHost(value: string | null): string {
	return String(value || "")
		.toLowerCase()
		.replace(/\.$/, "")
		.trim();
}

export class EdgeDnsChecker {
	private readonly ips: Set<string>;
	private readonly ttlMs: number;
	private readonly cache = new Map<string, { allowed: boolean; expires: number }>();

	constructor(loadBalancerIps: string[], ttlSeconds = 60) {
		this.ips = new Set(loadBalancerIps.map(ip => ip.trim()).filter(Boolean));
		this.ttlMs = Math.max(1, ttlSeconds) * 1000;
	}

	async isAllowed(host: string): Promise<boolean> {
		if (this.ips.size === 0) return false;
		const h = normalizeHost(host);
		if (!h || !HOSTNAME_RE.test(h)) return false;

		const now = Date.now();
		const hit = this.cache.get(h);
		if (hit && hit.expires > now) return hit.allowed;

		const allowed = await this.lookup(h);
		this.cache.set(h, { allowed, expires: now + this.ttlMs });
		if (this.cache.size > 10_000) {
			for (const [k, v] of this.cache) {
				if (v.expires <= now) this.cache.delete(k);
			}
			if (this.cache.size > 10_000) this.cache.clear();
		}
		return allowed;
	}

	private async lookup(host: string): Promise<boolean> {
		const [v4, v6] = await Promise.allSettled([dns.resolve4(host), dns.resolve6(host)]);
		const addresses: string[] = [];
		if (v4.status === "fulfilled") addresses.push(...v4.value);
		if (v6.status === "fulfilled") addresses.push(...v6.value);
		return addresses.some(addr => this.ips.has(addr));
	}
}

export interface DomainsValidatorHandle {
	server: http.Server;
	routed: RoutedDomains | null;
	stop(): void;
}

export function startDomainsValidator(cfg: CommunityConfig): DomainsValidatorHandle {
	const allowedSet = new Set(cfg.allowedHosts.map(h => normalizeHost(h)).filter(Boolean));
	const edgeDns = new EdgeDnsChecker(cfg.loadBalancerIps, cfg.dnsCacheTtlSeconds);
	const routed = communityDbReady() ? new RoutedDomains(60_000) : null;
	routed?.start();

	const matchesAllowlist = (host: string): boolean => {
		if (allowedSet.has(host)) return true;
		for (const zone of allowedSet) {
			if (host.endsWith(`.${zone}`)) return true;
		}
		return false;
	};

	const server = http.createServer((req, res) => {
		const started = process.hrtime.bigint();
		try {
			const url = new URL(req.url || "/", "http://127.0.0.1");

			if (url.pathname === "/health") {
				res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
				res.end(
					JSON.stringify({
						ok: true,
						service: "fracital-domains",
						allowedHosts: allowedSet.size,
						linkRoutes: routed?.size ?? null,
						loadBalancerIps: cfg.loadBalancerIps,
					}),
				);
				return;
			}

			if (url.pathname === "/ask") {
				const host = normalizeHost(url.searchParams.get("domain") || url.searchParams.get("host"));
				const target = normalizeHost(url.searchParams.get("target")) || "edge";
				if (!host) {
					res.writeHead(400, { "content-type": "text/plain", "cache-control": "no-store" });
					res.end("missing domain");
					return;
				}

				const finish = (allowed: boolean, why: string) => {
					const ms = Number(process.hrtime.bigint() - started) / 1e6;
					res.writeHead(allowed ? 204 : 403, { "cache-control": "no-store" });
					res.end();
					console.log(`[fracital-domains] ask target=${target} domain=${host} -> ${allowed ? 204 : 403} (${why}) ${ms.toFixed(1)}ms`);
				};

				if (matchesAllowlist(host)) {
					finish(true, "allowlist");
					return;
				}
				if (routed?.covers(host)) {
					finish(true, "link-route");
					return;
				}
				if (target === "edge" || target === "ashburn") {
					edgeDns
						.isAllowed(host)
						.then(ok => finish(ok, ok ? "dns-match" : "dns-no-match"))
						.catch(err => {
							console.error(`[fracital-domains] dns error for ${host}:`, err instanceof Error ? err.message : err);
							finish(false, "error");
						});
					return;
				}
				finish(false, "not-allowed");
				return;
			}

			res.writeHead(404, { "content-type": "text/plain" });
			res.end("not found");
		} catch (err) {
			console.error("[fracital-domains] request error:", err instanceof Error ? err.message : err);
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "text/plain" });
				res.end("internal error");
			}
		}
	});

	server.listen(cfg.domainsPort, cfg.domainsHost, () => {
		console.log(`[fracital-domains] listening on http://${cfg.domainsHost}:${cfg.domainsPort} (edge IPs: ${cfg.loadBalancerIps.join(", ") || "none"})`);
	});

	return {
		server,
		routed,
		stop() {
			routed?.stop();
			server.close();
		},
	};
}
