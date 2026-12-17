/**
 * Environment-driven configuration for Fracital's self-hosted community,
 * domain-routing, TLS-validator, and multi-brand Discord bot services.
 *
 * Everything is opt-in (COMMUNITY_ENABLED=1) so local dev and tests never bind
 * extra ports or collide with another host until explicitly enabled.
 */

export const HOME_BRAND_KEY = "abstract";
export const DEFAULT_LINKS_PER_MONTH = 2;
export const DEFAULT_COLOR = 0x600080;
export const DEFAULT_UNLIMITED_LINK_ROLE_IDS = ["1580392290982301877"];

const BRAND_KEY = /^[a-z][a-z0-9_-]{0,31}$/;
const SNOWFLAKE = /^\d{17,20}$/;

export interface Brand {
	key: string;
	name: string;
	guildId: string;
	home: boolean;
	origin: string | null;
	verifiedRoleIds: string[];
	unlimitedLinkRoleIds: string[];
	altRoleId: string | null;
	mutedRoleId: string | null;
	color: number;
	webhookUrl: string | null;
	linksPerMonth: number;
}

export interface RawBrandInput {
	key?: string;
	name?: string;
	guildId?: string;
	home?: boolean;
	origin?: string;
	color?: number;
	webhookUrl?: string;
	linksPerMonth?: number;
	roleIds?: {
		verified?: string[];
		unlimitedLinks?: string[];
		alt?: string;
		muted?: string;
	};
}

export interface CommunityConfig {
	enabled: boolean;
	databaseUrl: string;
	redisUrl: string;
	domainsPort: number;
	domainsHost: string;
	loadBalancerIps: string[];
	allowedHosts: string[];
	dnsCacheTtlSeconds: number;
	botToken: string;
	clientId: string;
	defaultWebhookUrl: string | null;
	holtHookSecret: string;
	holtHookPort: number;
	brands: Brand[];
}

function cleanOrigin(raw: unknown): string | null {
	const text = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
	return /^https?:\/\/[^/\s]+$/i.test(text) ? text : null;
}

function cleanRoles(raw: unknown): string[] {
	return Array.isArray(raw) ? [...new Set(raw.filter((r): r is string => typeof r === "string" && SNOWFLAKE.test(r)))] : [];
}

function cleanRole(raw: unknown): string | null {
	return typeof raw === "string" && SNOWFLAKE.test(raw) ? raw : null;
}

function cleanAllowance(raw: unknown): number {
	return Number.isSafeInteger(raw) && (raw as number) > 0 ? (raw as number) : DEFAULT_LINKS_PER_MONTH;
}

function cleanColor(raw: unknown): number {
	return Number.isSafeInteger(raw) && (raw as number) >= 0 && (raw as number) <= 0xffffff ? (raw as number) : DEFAULT_COLOR;
}

function splitList(raw: string | undefined): string[] {
	return (raw || "")
		.split(/[\s,]+/)
		.map(s => s.trim())
		.filter(Boolean);
}

/** Pure brand list parser, matching abulxt's discord-brands.ts contract. */
export function resolveBrands(rawBrands: RawBrandInput[], defaultWebhookUrl: string | null = null): { brands: Brand[]; problems: string[] } {
	const brands: Brand[] = [];
	const problems: string[] = [];

	for (const [index, entry] of rawBrands.entries()) {
		const where = `brands[${index}]`;
		if (!entry || typeof entry !== "object") {
			problems.push(`${where} is not an object`);
			continue;
		}
		const key = typeof entry.key === "string" ? entry.key.trim() : "";
		const name = typeof entry.name === "string" ? entry.name.trim() : "";
		const guildId = typeof entry.guildId === "string" ? entry.guildId.trim() : "";
		const faults: string[] = [];

		if (!BRAND_KEY.test(key)) faults.push("key must be lowercase letters, digits, - or _ (up to 32)");
		else if (brands.some(b => b.key === key)) faults.push(`key ${key} is used twice`);
		if (!name || name.length > 40) faults.push("name is required (up to 40 characters)");
		if (!SNOWFLAKE.test(guildId)) faults.push("guildId is not a Discord id");
		else if (brands.some(b => b.guildId === guildId)) faults.push(`guildId ${guildId} is already a brand`);
		if (entry.origin !== undefined && entry.origin !== "" && !cleanOrigin(entry.origin)) {
			faults.push("origin must be an https origin without a path");
		}
		if (faults.length) {
			problems.push(`${where}: ${faults.join("; ")}`);
			continue;
		}
		const webhook = typeof entry.webhookUrl === "string" && entry.webhookUrl.trim() ? entry.webhookUrl.trim() : null;
		const home = entry.home === true || key === HOME_BRAND_KEY;
		brands.push({
			key,
			name,
			guildId,
			home,
			origin: cleanOrigin(entry.origin),
			verifiedRoleIds: cleanRoles(entry.roleIds?.verified),
			unlimitedLinkRoleIds: entry.roleIds?.unlimitedLinks !== undefined ? cleanRoles(entry.roleIds.unlimitedLinks) : [...DEFAULT_UNLIMITED_LINK_ROLE_IDS],
			altRoleId: cleanRole(entry.roleIds?.alt),
			mutedRoleId: cleanRole(entry.roleIds?.muted),
			color: cleanColor(entry.color),
			webhookUrl: webhook ?? defaultWebhookUrl,
			linksPerMonth: cleanAllowance(entry.linksPerMonth),
		});
	}

	return { brands, problems };
}

export function loadCommunityConfig(env: NodeJS.ProcessEnv = process.env): CommunityConfig {
	const enabled = env.COMMUNITY_ENABLED === "1" || env.COMMUNITY_ENABLED === "true";
	const defaultWebhookUrl = env.COMMUNITY_DISCORD_WEBHOOK_URL?.trim() || null;

	let rawBrands: RawBrandInput[] = [];
	if (env.COMMUNITY_BRANDS_JSON?.trim()) {
		try {
			const parsed = JSON.parse(env.COMMUNITY_BRANDS_JSON);
			if (Array.isArray(parsed)) rawBrands = parsed;
		} catch (err) {
			console.error("[community] failed to parse COMMUNITY_BRANDS_JSON:", err instanceof Error ? err.message : err);
		}
	}

	const { brands, problems } = resolveBrands(rawBrands, defaultWebhookUrl);
	if (problems.length) {
		console.error(`[community] brand config problems:\n  ${problems.join("\n  ")}`);
	}

	const domainsPort = Number.parseInt(env.DOMAINS_VALIDATOR_PORT || "8822", 10);
	const dnsCacheTtlSeconds = Number.parseInt(env.DOMAINS_DNS_TTL_SECONDS || "60", 10);
	const holtHookPort = Number.parseInt(env.HOLT_HOOK_PORT || "8825", 10);

	return {
		enabled,
		databaseUrl: (env.COMMUNITY_DATABASE_URL || env.DATABASE_URL || "").trim(),
		redisUrl: (env.LINK_ROUTES_REDIS_URL || "").trim(),
		domainsPort: Number.isSafeInteger(domainsPort) && domainsPort > 0 ? domainsPort : 8822,
		domainsHost: (env.DOMAINS_VALIDATOR_HOST || "127.0.0.1").trim(),
		loadBalancerIps: splitList(env.DOMAINS_LOAD_BALANCER_IPS),
		allowedHosts: splitList(env.DOMAINS_ALLOWED_HOSTS).map(h => h.toLowerCase().replace(/\.$/, "")),
		dnsCacheTtlSeconds: Number.isSafeInteger(dnsCacheTtlSeconds) && dnsCacheTtlSeconds > 0 ? dnsCacheTtlSeconds : 60,
		botToken: (env.COMMUNITY_DISCORD_BOT_TOKEN || "").trim(),
		clientId: (env.COMMUNITY_DISCORD_CLIENT_ID || "").trim(),
		defaultWebhookUrl,
		holtHookSecret: (env.HOLT_HOOK_SECRET || "").trim(),
		holtHookPort: Number.isSafeInteger(holtHookPort) && holtHookPort > 0 ? holtHookPort : 8825,
		brands,
	};
}
