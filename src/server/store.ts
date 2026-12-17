/**
 * Community Web Store for sharing Fracital themes and site extensions.
 *
 * Publishing policy:
 * - Themes (`kind = 'theme'`) publish immediately for signed-in accounts after strict
 *   palette + CSS validation (no external `url()`, `@import`, or tag breakouts).
 * - Extensions (`kind = 'extension'`) enter `pending` for admin review in about:admin
 *   (admins publish directly; non-admin code/match edits re-enter `pending`).
 * - Anyone can browse, preview/inspect, and install published items; publishing, liking,
 *   editing, deleting, and reporting require a signed-in account. Admins can feature,
 *   approve/reject, hide, clear reports, or delete any item from about:admin.
 */
import { randomUUID } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { Pool } from "pg";
import * as z from "zod";
import type { Env } from "./accounts.ts";
import { userMeta } from "./artists.ts";
import { isReadOnlySchemaMismatch } from "./db-connect.ts";

export const STORE_KINDS = ["theme", "extension"] as const;
export type StoreKind = (typeof STORE_KINDS)[number];

export const STORE_STATUSES = ["published", "pending", "rejected", "removed"] as const;
export type StoreStatus = (typeof STORE_STATUSES)[number];

const MAX_ITEMS_PER_USER = 50;
const MAX_EXTRA_CSS_LEN = 4000;
const MAX_EXT_CSS_LEN = 16000;
const MAX_EXT_JS_LEN = 24000;
const MAX_EXT_MATCHES = 20;
const MAX_EXT_BLOCK_RULES = 50;
const MAX_PATTERN_LEN = 160;
const MAX_TAGS = 4;
const PAGE_LIMIT = 48;
const PUBLISH_WINDOW_MS = 10 * 60 * 1000;
const PUBLISH_PER_WINDOW = 5;
const INSTALL_COOLDOWN_MS = 60 * 1000;
const INSTALL_CACHE_MAX = 5000;

const HEX6 = /^#[0-9a-f]{6}$/i;
const TAG_RE = /^[a-z0-9][a-z0-9-]{1,19}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,58}[a-z0-9]?$/;

/** Disallowed CSS constructs in community-published themes (prevents external beacons, IP leaks, or style-tag breakouts). */
const FORBIDDEN_CSS: { pattern: RegExp; reason: string }[] = [
	{ pattern: /@import\b/i, reason: "@import rules are not allowed in store themes" },
	{ pattern: /\burl\s*\(/i, reason: "External url() references are not allowed in store themes" },
	{ pattern: /\bexpression\s*\(/i, reason: "Legacy CSS expression() is not allowed" },
	{ pattern: /-moz-binding\b/i, reason: "-moz-binding is not allowed" },
	{ pattern: /\bbehavior\s*:/i, reason: "behavior rules are not allowed" },
	{ pattern: /javascript\s*:/i, reason: "javascript: URIs are not allowed" },
	{ pattern: /<\/\s*style/i, reason: "Closing style tags are not allowed" },
	{ pattern: /<\s*script/i, reason: "Script tags are not allowed" },
];

export function validateThemeExtraCss(css: string | undefined): { ok: true; css: string } | { ok: false; error: string } {
	const trimmed = (css ?? "").trim();
	if (!trimmed) return { ok: true, css: "" };
	if (trimmed.length > MAX_EXTRA_CSS_LEN) {
		return { ok: false, error: `Extra CSS must be ${MAX_EXTRA_CSS_LEN} characters or fewer` };
	}
	for (const rule of FORBIDDEN_CSS) {
		if (rule.pattern.test(trimmed)) return { ok: false, error: rule.reason };
	}
	return { ok: true, css: trimmed };
}

/** Disallowed constructs in extension CSS (runs inside proxied pages, still blocks tag breakouts & legacy script vectors). */
const FORBIDDEN_EXT_CSS: { pattern: RegExp; reason: string }[] = [
	{ pattern: /@import\b/i, reason: "@import rules are not allowed in extension CSS" },
	{ pattern: /\bexpression\s*\(/i, reason: "Legacy CSS expression() is not allowed" },
	{ pattern: /-moz-binding\b/i, reason: "-moz-binding is not allowed" },
	{ pattern: /\bbehavior\s*:/i, reason: "behavior rules are not allowed" },
	{ pattern: /javascript\s*:/i, reason: "javascript: URIs are not allowed" },
	{ pattern: /<\/\s*style/i, reason: "Closing style tags are not allowed" },
	{ pattern: /<\s*script/i, reason: "Script tags are not allowed" },
];

export function validateExtensionCss(css: string | undefined): { ok: true; css: string } | { ok: false; error: string } {
	const trimmed = (css ?? "").trim();
	if (!trimmed) return { ok: true, css: "" };
	if (trimmed.length > MAX_EXT_CSS_LEN) {
		return { ok: false, error: `Extension CSS must be ${MAX_EXT_CSS_LEN} characters or fewer` };
	}
	for (const rule of FORBIDDEN_EXT_CSS) {
		if (rule.pattern.test(trimmed)) return { ok: false, error: rule.reason };
	}
	return { ok: true, css: trimmed };
}

export function validateExtensionJs(js: string | undefined): { ok: true; js: string } | { ok: false; error: string } {
	const trimmed = (js ?? "").trim();
	if (!trimmed) return { ok: true, js: "" };
	if (trimmed.length > MAX_EXT_JS_LEN) {
		return { ok: false, error: `Extension script must be ${MAX_EXT_JS_LEN} characters or fewer` };
	}
	if (/<\/\s*script/i.test(trimmed)) {
		return { ok: false, error: "Closing script tags are not allowed in extension scripts" };
	}
	return { ok: true, js: trimmed };
}

export function normalizeExtensionPatterns(patterns: readonly string[] | undefined, max: number, minLen = 1): string[] {
	if (!Array.isArray(patterns)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of patterns) {
		const clean = String(raw).trim().slice(0, MAX_PATTERN_LEN);
		if (clean.length < minLen || /\s/.test(clean)) continue;
		const key = clean.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(clean);
		if (out.length >= max) break;
	}
	return out;
}

export function slugifyStoreName(name: string): string {
	const base = name
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return base || "theme";
}

export function normalizeStoreTags(tags: readonly string[] | undefined): string[] {
	if (!Array.isArray(tags)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of tags) {
		const clean = String(raw)
			.toLowerCase()
			.trim()
			.replace(/[^a-z0-9-]+/g, "-")
			.replace(/^-+|-+$/g, "");
		if (!clean || !TAG_RE.test(clean) || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
		if (out.length >= MAX_TAGS) break;
	}
	return out;
}

const hexField = z
	.string()
	.trim()
	.regex(HEX6, "Expected a 6-digit hex color")
	.transform(v => v.toLowerCase());

export const themePaletteSchema = z.object({
	primary: hexField,
	secondary: hexField,
	tertiary: hexField,
	quaternary: hexField,
	accent: hexField,
	logoPrimary: hexField,
	logoSecondary: hexField,
	textPrimary: hexField,
	brightness: z.enum(["dark", "light"]),
});

export const publishThemeSchema = z.object({
	kind: z.literal("theme").default("theme"),
	name: z.string().trim().min(2, "Name must be at least 2 characters").max(40, "Name must be 40 characters or fewer"),
	description: z.string().trim().max(160, "Description must be 160 characters or fewer").default(""),
	version: z.string().trim().regex(VERSION_RE, "Version must look like 1.0.0").default("1.0.0"),
	tags: z.array(z.string()).max(8).optional(),
	palette: themePaletteSchema,
	extraCss: z.string().max(MAX_EXTRA_CSS_LEN).optional(),
});

export const updateThemeSchema = z.object({
	name: z.string().trim().min(2).max(40).optional(),
	description: z.string().trim().max(160).optional(),
	version: z.string().trim().regex(VERSION_RE).optional(),
	tags: z.array(z.string()).max(8).optional(),
	palette: themePaletteSchema.optional(),
	extraCss: z.string().max(MAX_EXTRA_CSS_LEN).optional(),
});

export const EXTENSION_RUN_AT = ["document-start", "document-end"] as const;

export const publishExtensionSchema = z.object({
	kind: z.literal("extension"),
	name: z.string().trim().min(2, "Name must be at least 2 characters").max(40, "Name must be 40 characters or fewer"),
	description: z.string().trim().max(160, "Description must be 160 characters or fewer").default(""),
	version: z.string().trim().regex(VERSION_RE, "Version must look like 1.0.0").default("1.0.0"),
	tags: z.array(z.string()).max(8).optional(),
	matches: z.array(z.string()).min(1, "Add at least one target site (or * for all sites)").max(MAX_EXT_MATCHES),
	css: z.string().max(MAX_EXT_CSS_LEN).optional(),
	js: z.string().max(MAX_EXT_JS_LEN).optional(),
	blockRules: z.array(z.string()).max(MAX_EXT_BLOCK_RULES).optional(),
	runAt: z.enum(EXTENSION_RUN_AT).default("document-end"),
	accentColor: hexField.default("#fb74fe"),
});

export const updateExtensionSchema = z.object({
	name: z.string().trim().min(2).max(40).optional(),
	description: z.string().trim().max(160).optional(),
	version: z.string().trim().regex(VERSION_RE).optional(),
	tags: z.array(z.string()).max(8).optional(),
	matches: z.array(z.string()).min(1).max(MAX_EXT_MATCHES).optional(),
	css: z.string().max(MAX_EXT_CSS_LEN).optional(),
	js: z.string().max(MAX_EXT_JS_LEN).optional(),
	blockRules: z.array(z.string()).max(MAX_EXT_BLOCK_RULES).optional(),
	runAt: z.enum(EXTENSION_RUN_AT).optional(),
	accentColor: hexField.optional(),
});

const listQuerySchema = z.object({
	kind: z.enum(STORE_KINDS).default("theme"),
	q: z.string().trim().max(80).default(""),
	brightness: z.enum(["dark", "light"]).optional(),
	sort: z.enum(["popular", "newest", "liked"]).default("popular"),
	featured: z.enum(["1", "true"]).optional(),
	mine: z.enum(["1", "true"]).optional(),
	by: z.string().trim().max(100).optional(),
	limit: z.coerce.number().int().min(1).max(PAGE_LIMIT).default(24),
	offset: z.coerce.number().int().min(0).max(5000).default(0),
});

const adminUpdateSchema = z.object({
	status: z.enum(STORE_STATUSES).optional(),
	featured: z.boolean().optional(),
	moderationNote: z.string().trim().max(300).optional(),
	clearReports: z.boolean().optional(),
});

export async function migrateStore(pool: Pool) {
	await pool.query(`create table if not exists fracital_store_items (
		id text primary key,
		slug text not null unique,
		kind text not null check (kind in ('theme', 'extension')),
		status text not null check (status in ('published', 'pending', 'rejected', 'removed')),
		user_id text not null references "user"(id) on delete cascade,
		name text not null,
		description text not null default '',
		version text not null default '1.0.0',
		brightness text check (brightness in ('dark', 'light')),
		tags text[] not null default '{}',
		payload jsonb not null,
		featured boolean not null default false,
		installs_count integer not null default 0,
		likes_count integer not null default 0,
		moderation_note text not null default '',
		created_at timestamptz not null default now(),
		updated_at timestamptz not null default now()
	)`);
	await pool.query("create index if not exists fracital_store_items_browse on fracital_store_items (kind, status, featured desc, installs_count desc, created_at desc)");
	await pool.query("create index if not exists fracital_store_items_user on fracital_store_items (user_id, created_at desc)");

	await pool.query(`create table if not exists fracital_store_likes (
		item_id text not null references fracital_store_items(id) on delete cascade,
		user_id text not null references "user"(id) on delete cascade,
		created_at timestamptz not null default now(),
		primary key (item_id, user_id)
	)`);

	await pool.query(`create table if not exists fracital_store_reports (
		item_id text not null references fracital_store_items(id) on delete cascade,
		user_id text not null references "user"(id) on delete cascade,
		reason text not null default '',
		created_at timestamptz not null default now(),
		primary key (item_id, user_id)
	)`);
}

type StoreRow = {
	id: string;
	slug: string;
	kind: StoreKind;
	status: StoreStatus;
	user_id: string;
	name: string;
	description: string;
	version: string;
	brightness: "dark" | "light" | null;
	tags: string[] | null;
	payload: Record<string, unknown>;
	featured: boolean;
	installs_count: number;
	likes_count: number;
	moderation_note: string;
	created_at: Date;
	updated_at: Date;
	author_name: string;
	author_image: string | null;
	author_username: string | null;
	liked?: boolean;
	report_count?: string;
};

const SORTS = {
	popular: "i.featured desc, i.installs_count desc, i.likes_count desc, i.created_at desc",
	liked: "i.likes_count desc, i.installs_count desc, i.created_at desc",
	newest: "i.created_at desc",
} as const;

const toPublicItem = (r: StoreRow, viewer: { id: string | null; isAdmin: boolean }) => ({
	id: r.id,
	slug: r.slug,
	kind: r.kind,
	status: r.status,
	name: r.name,
	description: r.description,
	version: r.version,
	brightness: r.brightness,
	tags: r.tags ?? [],
	payload: r.payload,
	featured: r.featured,
	installs: Number(r.installs_count ?? 0),
	likes: Number(r.likes_count ?? 0),
	liked: !!r.liked,
	mine: viewer.id !== null && viewer.id === r.user_id,
	canManage: viewer.id !== null && (viewer.id === r.user_id || viewer.isAdmin),
	...(viewer.id !== null && (viewer.id === r.user_id || viewer.isAdmin) && r.moderation_note ? { moderationNote: r.moderation_note } : {}),
	author: {
		id: r.user_id,
		name: r.author_name,
		username: r.author_username,
		image: r.author_image,
	},
	createdAt: r.created_at.toISOString(),
	updatedAt: r.updated_at.toISOString(),
});

type SessionAuth = { api: { getSession: (o: { headers: Headers }) => Promise<{ user: Env["Variables"]["user"] } | null> } };
type Deps = { init: () => Promise<{ pool: Pool; auth: SessionAuth } | null>; down: (c: Context) => Response };

export function registerStoreRoutes(app: Hono<Env>, { init, down }: Deps) {
	const publishTimes = new Map<string, number[]>();
	const installSeen = new Map<string, number>();

	const viewerOf = async (c: Parameters<MiddlewareHandler<Env>>[0], pool: Pool, auth: SessionAuth) => {
		const session = await auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null);
		if (!session) return { id: null, isAdmin: false };
		return { id: session.user.id, isAdmin: (await userMeta(pool, session.user)).isAdmin };
	};

	const bumpInstallCooldown = (key: string): boolean => {
		const now = Date.now();
		const prev = installSeen.get(key);
		if (prev && now - prev < INSTALL_COOLDOWN_MS) return false;
		if (installSeen.size >= INSTALL_CACHE_MAX) {
			const firstKey = installSeen.keys().next().value;
			if (firstKey !== undefined) installSeen.delete(firstKey);
		}
		installSeen.set(key, now);
		return true;
	};

	// --- Public browse / detail / install ---

	app.get("/api/store", async c => {
		const ctx = await init();
		if (!ctx) return c.json({ items: [], total: 0, available: false });
		const parsed = listQuerySchema.safeParse({
			kind: c.req.query("kind") || undefined,
			q: c.req.query("q") || undefined,
			brightness: c.req.query("brightness") || undefined,
			sort: c.req.query("sort") || undefined,
			featured: c.req.query("featured") || undefined,
			mine: c.req.query("mine") || undefined,
			by: c.req.query("by") || undefined,
			limit: c.req.query("limit") || undefined,
			offset: c.req.query("offset") || undefined,
		});
		if (!parsed.success) return c.json({ error: "Invalid query" }, 400);

		const viewer = await viewerOf(c, ctx.pool, ctx.auth);
		const { kind, q, brightness, sort, featured, mine, by, limit, offset } = parsed.data;

		const where: string[] = ["i.kind = $1"];
		const whereParams: unknown[] = [kind];

		if (mine && viewer.id) {
			whereParams.push(viewer.id);
			where.push(`i.user_id = $${whereParams.length}`);
			where.push("i.status <> 'removed'");
		} else {
			where.push("i.status = 'published'");
		}

		if (brightness) {
			whereParams.push(brightness);
			where.push(`i.brightness = $${whereParams.length}`);
		}
		if (featured) {
			where.push("i.featured = true");
		}
		if (by) {
			whereParams.push(by.trim().replace(/^@/, ""));
			where.push(`(lower(coalesce(um.username, '')) = lower($${whereParams.length}) or i.user_id = $${whereParams.length})`);
		}
		if (q) {
			whereParams.push(`%${q.toLowerCase()}%`);
			const p = `$${whereParams.length}`;
			where.push(`(lower(i.name) like ${p} or lower(i.description) like ${p} or lower(u.name) like ${p} or lower(coalesce(um.username, '')) like ${p} or exists (select 1 from unnest(i.tags) t where t like ${p}))`);
		}

		const whereSql = where.join(" and ");
		try {
			const countRes = await ctx.pool.query<{ total: string }>(`select count(*) as total from fracital_store_items i join "user" u on u.id = i.user_id left join fracital_user_meta um on um.user_id = i.user_id where ${whereSql}`, whereParams);
			const total = Number(countRes.rows[0]?.total ?? 0);

			const viewerParam = `$${whereParams.length + 1}`;
			const limitParam = `$${whereParams.length + 2}`;
			const offsetParam = `$${whereParams.length + 3}`;
			const { rows } = await ctx.pool.query<StoreRow>(
				`select i.*, u.name as author_name, u.image as author_image, um.username as author_username,
					exists (select 1 from fracital_store_likes l where l.item_id = i.id and l.user_id = ${viewerParam}::text) as liked
				 from fracital_store_items i
				 join "user" u on u.id = i.user_id
				 left join fracital_user_meta um on um.user_id = i.user_id
				 where ${whereSql}
				 order by ${SORTS[sort]}
				 limit ${limitParam} offset ${offsetParam}`,
				[...whereParams, viewer.id, limit, offset],
			);

			return c.json({
				items: rows.map(r => toPublicItem(r, viewer)),
				total,
				available: true,
			});
		} catch (err) {
			if (isReadOnlySchemaMismatch(err)) return c.json({ items: [], total: 0, available: true });
			throw err;
		}
	});

	app.get("/api/store/:slug", async c => {
		const ctx = await init();
		if (!ctx) return down(c);
		const slug = c.req.param("slug").trim().toLowerCase();
		if (!SLUG_RE.test(slug)) return c.json({ error: "Not found" }, 404);
		const viewer = await viewerOf(c, ctx.pool, ctx.auth);
		try {
			const { rows } = await ctx.pool.query<StoreRow>(
				`select i.*, u.name as author_name, u.image as author_image, um.username as author_username,
					exists (select 1 from fracital_store_likes l where l.item_id = i.id and l.user_id = $1) as liked
				 from fracital_store_items i
				 join "user" u on u.id = i.user_id
				 left join fracital_user_meta um on um.user_id = i.user_id
				 where i.slug = $2`,
				[viewer.id, slug],
			);
			const row = rows[0];
			if (!row) return c.json({ error: "Not found" }, 404);
			if (row.status !== "published" && row.user_id !== viewer.id && !viewer.isAdmin) {
				return c.json({ error: "Not found" }, 404);
			}
			return c.json({ item: toPublicItem(row, viewer) });
		} catch (err) {
			if (isReadOnlySchemaMismatch(err)) return c.json({ error: "Not found" }, 404);
			throw err;
		}
	});

	app.post("/api/store/:slug/install", async c => {
		const ctx = await init();
		if (!ctx) return down(c);
		const slug = c.req.param("slug").trim().toLowerCase();
		if (!SLUG_RE.test(slug)) return c.json({ error: "Not found" }, 404);
		const viewer = await viewerOf(c, ctx.pool, ctx.auth);
		const ip = c.req.header("x-real-ip")?.split(",")[0]?.trim() || c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "anon";
		const shouldCount = bumpInstallCooldown(`${slug}|${viewer.id ?? ip}`);

		const { rows } = await ctx.pool.query<{ id: string; installs_count: number; payload: Record<string, unknown>; name: string; description: string; version: string; brightness: string | null; author_name: string }>(
			shouldCount
				? `update fracital_store_items i set installs_count = installs_count + 1
				   from "user" u
				   where i.slug = $1 and i.status = 'published' and u.id = i.user_id
				   returning i.id, i.installs_count, i.payload, i.name, i.description, i.version, i.brightness, u.name as author_name`
				: `select i.id, i.installs_count, i.payload, i.name, i.description, i.version, i.brightness, u.name as author_name
				   from fracital_store_items i join "user" u on u.id = i.user_id
				   where i.slug = $1 and i.status = 'published'`,
			[slug],
		);
		const row = rows[0];
		if (!row) return c.json({ error: "Not found" }, 404);
		return c.json({
			id: row.id,
			installs: Number(row.installs_count),
			name: row.name,
			description: row.description,
			version: row.version,
			brightness: row.brightness,
			author: row.author_name,
			payload: row.payload,
		});
	});

	// --- Signed-in author / community routes (/api/me/store/* protected by requireUser) ---

	app.post("/api/me/store", async c => {
		const raw = await c.req.json().catch(() => null);
		const isExtension = Boolean(raw && typeof raw === "object" && (raw as { kind?: unknown }).kind === "extension");
		const user = c.get("user");
		const pool = c.get("pool");

		// Per-user publish rate limit.
		const now = Date.now();
		const recent = (publishTimes.get(user.id) ?? []).filter(t => now - t < PUBLISH_WINDOW_MS);
		if (recent.length >= PUBLISH_PER_WINDOW) {
			return c.json({ error: "You're publishing too fast — wait a few minutes and try again." }, 429);
		}

		const countRes = await pool.query<{ n: string }>("select count(*) as n from fracital_store_items where user_id = $1 and status <> 'removed'", [user.id]);
		if (Number(countRes.rows[0]?.n ?? 0) >= MAX_ITEMS_PER_USER) {
			return c.json({ error: `You can publish up to ${MAX_ITEMS_PER_USER} store items.` }, 409);
		}

		let name: string;
		let description: string;
		let version: string;
		let brightness: "dark" | "light" | null = null;
		let tags: string[];
		let payload: Record<string, unknown>;
		let status: StoreStatus = "published";
		const meta = await userMeta(pool, user);

		if (isExtension) {
			const parsed = publishExtensionSchema.safeParse(raw);
			if (!parsed.success) {
				return c.json({ error: parsed.error.issues[0]?.message || "Invalid extension payload" }, 400);
			}
			const matches = normalizeExtensionPatterns(parsed.data.matches, MAX_EXT_MATCHES, 1);
			if (matches.length === 0) {
				return c.json({ error: "Add at least one valid target site (e.g. * or youtube.com)" }, 400);
			}
			const cssCheck = validateExtensionCss(parsed.data.css);
			if (!cssCheck.ok) return c.json({ error: cssCheck.error }, 400);
			const jsCheck = validateExtensionJs(parsed.data.js);
			if (!jsCheck.ok) return c.json({ error: jsCheck.error }, 400);
			const blockRules = normalizeExtensionPatterns(parsed.data.blockRules, MAX_EXT_BLOCK_RULES, 3);
			if (!cssCheck.css && !jsCheck.js && blockRules.length === 0) {
				return c.json({ error: "Add custom CSS, a userscript, or at least one URL block rule" }, 400);
			}
			name = parsed.data.name;
			description = parsed.data.description;
			version = parsed.data.version;
			tags = normalizeStoreTags(parsed.data.tags);
			payload = {
				matches,
				runAt: parsed.data.runAt,
				accentColor: parsed.data.accentColor,
				...(cssCheck.css ? { css: cssCheck.css } : {}),
				...(jsCheck.js ? { js: jsCheck.js } : {}),
				...(blockRules.length ? { blockRules } : {}),
			};
			// Non-admin extensions require moderator approval before appearing publicly in the store.
			status = meta.isAdmin ? "published" : "pending";
		} else {
			const parsed = publishThemeSchema.safeParse(raw);
			if (!parsed.success) {
				return c.json({ error: parsed.error.issues[0]?.message || "Invalid theme payload" }, 400);
			}
			const cssCheck = validateThemeExtraCss(parsed.data.extraCss);
			if (!cssCheck.ok) return c.json({ error: cssCheck.error }, 400);
			name = parsed.data.name;
			description = parsed.data.description;
			version = parsed.data.version;
			brightness = parsed.data.palette.brightness;
			tags = normalizeStoreTags(parsed.data.tags);
			payload = {
				palette: parsed.data.palette,
				...(cssCheck.css ? { extraCss: cssCheck.css } : {}),
			};
		}

		const baseSlug = slugifyStoreName(name);
		let slug = baseSlug;
		for (let i = 0; i < 6; i++) {
			const exists = await pool.query("select 1 from fracital_store_items where slug = $1", [slug]);
			if (!exists.rowCount) break;
			slug = `${baseSlug.slice(0, 40)}-${randomUUID().slice(0, 6)}`;
		}

		const id = randomUUID();
		await pool.query(
			`insert into fracital_store_items (id, slug, kind, status, user_id, name, description, version, brightness, tags, payload)
			 values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
			[id, slug, isExtension ? "extension" : "theme", status, user.id, name, description, version, brightness, tags, JSON.stringify(payload)],
		);
		recent.push(now);
		publishTimes.set(user.id, recent);

		const { rows } = await pool.query<StoreRow>(
			`select i.*, u.name as author_name, u.image as author_image, um.username as author_username, false as liked
			 from fracital_store_items i
			 join "user" u on u.id = i.user_id
			 left join fracital_user_meta um on um.user_id = i.user_id
			 where i.id = $1`,
			[id],
		);
		return c.json({ item: toPublicItem(rows[0], { id: user.id, isAdmin: meta.isAdmin }) }, 201);
	});

	app.patch("/api/me/store/:id", async c => {
		const id = c.req.param("id");
		const raw = await c.req.json().catch(() => null);
		const pool = c.get("pool");
		const user = c.get("user");
		const existingRes = await pool.query<StoreRow>("select * from fracital_store_items where id = $1 and user_id = $2 and status <> 'removed'", [id, user.id]);
		const existing = existingRes.rows[0];
		if (!existing) return c.json({ error: "Item not found" }, 404);

		if (existing.kind === "extension") {
			const parsed = updateExtensionSchema.safeParse(raw);
			if (!parsed.success) {
				return c.json({ error: parsed.error.issues[0]?.message || "Invalid update" }, 400);
			}
			const prev = (existing.payload ?? {}) as {
				matches?: string[];
				css?: string;
				js?: string;
				blockRules?: string[];
				runAt?: "document-start" | "document-end";
				accentColor?: string;
			};
			const nextMatches = parsed.data.matches !== undefined ? normalizeExtensionPatterns(parsed.data.matches, MAX_EXT_MATCHES, 1) : (prev.matches ?? ["*"]);
			if (nextMatches.length === 0) return c.json({ error: "Add at least one valid target site" }, 400);
			let nextCss = prev.css ?? "";
			if (parsed.data.css !== undefined) {
				const cssCheck = validateExtensionCss(parsed.data.css);
				if (!cssCheck.ok) return c.json({ error: cssCheck.error }, 400);
				nextCss = cssCheck.css;
			}
			let nextJs = prev.js ?? "";
			if (parsed.data.js !== undefined) {
				const jsCheck = validateExtensionJs(parsed.data.js);
				if (!jsCheck.ok) return c.json({ error: jsCheck.error }, 400);
				nextJs = jsCheck.js;
			}
			const nextBlockRules = parsed.data.blockRules !== undefined ? normalizeExtensionPatterns(parsed.data.blockRules, MAX_EXT_BLOCK_RULES, 3) : (prev.blockRules ?? []);
			if (!nextCss && !nextJs && nextBlockRules.length === 0) {
				return c.json({ error: "Extension must include CSS, a userscript, or at least one block rule" }, 400);
			}
			const nextRunAt = parsed.data.runAt ?? prev.runAt ?? "document-end";
			const nextAccent = parsed.data.accentColor ?? prev.accentColor ?? "#fb74fe";
			const nextPayload = {
				matches: nextMatches,
				runAt: nextRunAt,
				accentColor: nextAccent,
				...(nextCss ? { css: nextCss } : {}),
				...(nextJs ? { js: nextJs } : {}),
				...(nextBlockRules.length ? { blockRules: nextBlockRules } : {}),
			};
			const meta = await userMeta(pool, user);
			const codeChanged = parsed.data.matches !== undefined || parsed.data.css !== undefined || parsed.data.js !== undefined || parsed.data.blockRules !== undefined || parsed.data.runAt !== undefined;
			const nextStatus: StoreStatus = !meta.isAdmin && (codeChanged || existing.status === "rejected") ? "pending" : existing.status;

			await pool.query(
				`update fracital_store_items
				 set name = $2, description = $3, version = $4, tags = $5, payload = $6, status = $7, moderation_note = case when $7 = 'pending' then '' else moderation_note end, updated_at = now()
				 where id = $1`,
				[id, parsed.data.name ?? existing.name, parsed.data.description ?? existing.description, parsed.data.version ?? existing.version, parsed.data.tags !== undefined ? normalizeStoreTags(parsed.data.tags) : (existing.tags ?? []), JSON.stringify(nextPayload), nextStatus],
			);
			return c.json({ ok: true, status: nextStatus });
		}

		const parsed = updateThemeSchema.safeParse(raw);
		if (!parsed.success) {
			return c.json({ error: parsed.error.issues[0]?.message || "Invalid update" }, 400);
		}
		const prevPayload = (existing.payload ?? {}) as { palette?: Record<string, unknown>; extraCss?: string };
		let nextExtraCss = prevPayload.extraCss ?? "";
		if (parsed.data.extraCss !== undefined) {
			const cssCheck = validateThemeExtraCss(parsed.data.extraCss);
			if (!cssCheck.ok) return c.json({ error: cssCheck.error }, 400);
			nextExtraCss = cssCheck.css;
		}
		const nextPalette = parsed.data.palette ?? prevPayload.palette;
		const nextPayload = {
			palette: nextPalette,
			...(nextExtraCss ? { extraCss: nextExtraCss } : {}),
		};
		const nextBrightness = parsed.data.palette?.brightness ?? existing.brightness;
		const nextName = parsed.data.name ?? existing.name;
		const nextDesc = parsed.data.description ?? existing.description;
		const nextVersion = parsed.data.version ?? existing.version;
		const nextTags = parsed.data.tags !== undefined ? normalizeStoreTags(parsed.data.tags) : (existing.tags ?? []);

		await pool.query(
			`update fracital_store_items
			 set name = $2, description = $3, version = $4, brightness = $5, tags = $6, payload = $7, updated_at = now()
			 where id = $1`,
			[id, nextName, nextDesc, nextVersion, nextBrightness, nextTags, JSON.stringify(nextPayload)],
		);
		const meta = await userMeta(pool, user);
		const { rows: updatedRows } = await pool.query<StoreRow>(
			`select i.*, u.name as author_name, u.image as author_image, um.username as author_username,
				exists (select 1 from fracital_store_likes l where l.item_id = i.id and l.user_id = $2::text) as liked
			 from fracital_store_items i
			 join "user" u on u.id = i.user_id
			 left join fracital_user_meta um on um.user_id = i.user_id
			 where i.id = $1`,
			[id, user.id],
		);
		const updatedItem = updatedRows[0] ? toPublicItem(updatedRows[0], { id: user.id, isAdmin: meta.isAdmin }) : undefined;
		return c.json({ ok: true, ...(updatedItem ? { item: updatedItem } : {}) });
	});

	app.delete("/api/me/store/:id", async c => {
		const { rowCount } = await c.get("pool").query("delete from fracital_store_items where id = $1 and user_id = $2", [c.req.param("id"), c.get("user").id]);
		return rowCount ? c.json({ ok: true }) : c.json({ error: "Item not found" }, 404);
	});

	app.post("/api/me/store/:id/like", async c => {
		const id = c.req.param("id");
		const userId = c.get("user").id;
		const pool = c.get("pool");
		const exists = await pool.query("select 1 from fracital_store_items where id = $1 and status = 'published'", [id]);
		if (!exists.rowCount) return c.json({ error: "Item not found" }, 404);

		const del = await pool.query("delete from fracital_store_likes where item_id = $1 and user_id = $2", [id, userId]);
		let liked = false;
		if (!del.rowCount) {
			await pool.query("insert into fracital_store_likes (item_id, user_id) values ($1, $2) on conflict do nothing", [id, userId]);
			liked = true;
		}
		const countRes = await pool.query<{ likes_count: number }>("update fracital_store_items set likes_count = (select count(*) from fracital_store_likes where item_id = $1) where id = $1 returning likes_count", [id]);
		return c.json({ liked, likes: Number(countRes.rows[0]?.likes_count ?? 0) });
	});

	app.post("/api/me/store/:id/report", async c => {
		const id = c.req.param("id");
		const body = z.object({ reason: z.string().trim().min(3, "Add a brief reason").max(300) }).safeParse(await c.req.json().catch(() => null));
		if (!body.success) return c.json({ error: body.error.issues[0]?.message || "Invalid report" }, 400);
		const pool = c.get("pool");
		const exists = await pool.query("select 1 from fracital_store_items where id = $1", [id]);
		if (!exists.rowCount) return c.json({ error: "Item not found" }, 404);
		await pool.query("insert into fracital_store_reports (item_id, user_id, reason) values ($1, $2, $3) on conflict (item_id, user_id) do update set reason = excluded.reason, created_at = now()", [id, c.get("user").id, body.data.reason]);
		return c.json({ ok: true });
	});

	// --- Admin moderation routes (/api/admin/store/* protected by /api/admin/* guard) ---

	app.get("/api/admin/store", async c => {
		const pool = c.get("pool");
		try {
			const { rows } = await pool.query<StoreRow>(
				`select i.*, u.name as author_name, u.image as author_image, um.username as author_username,
					(select count(*) from fracital_store_reports r where r.item_id = i.id) as report_count
				 from fracital_store_items i
				 join "user" u on u.id = i.user_id
				 left join fracital_user_meta um on um.user_id = i.user_id
				 order by (select count(*) from fracital_store_reports r where r.item_id = i.id) desc,
				          case i.status when 'pending' then 0 when 'published' then 1 else 2 end,
				          i.created_at desc
				 limit 150`,
			);
			return c.json({
				items: rows.map(r => ({
					...toPublicItem(r, { id: c.get("user").id, isAdmin: true }),
					moderationNote: r.moderation_note,
					reports: Number(r.report_count ?? 0),
				})),
			});
		} catch (err) {
			if (isReadOnlySchemaMismatch(err)) return c.json({ items: [] });
			throw err;
		}
	});

	app.patch("/api/admin/store/:id", async c => {
		const id = c.req.param("id");
		const parsed = adminUpdateSchema.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: "Invalid request" }, 400);
		const pool = c.get("pool");
		const { status, featured, moderationNote, clearReports } = parsed.data;
		const res = await pool.query(
			`update fracital_store_items
			 set status = coalesce($2, status),
			     featured = coalesce($3, featured),
			     moderation_note = coalesce($4, moderation_note),
			     updated_at = now()
			 where id = $1`,
			[id, status ?? null, featured ?? null, moderationNote ?? null],
		);
		if (!res.rowCount) return c.json({ error: "Item not found" }, 404);
		if (clearReports) {
			await pool.query("delete from fracital_store_reports where item_id = $1", [id]);
		}
		return c.json({ ok: true });
	});

	app.delete("/api/admin/store/:id", async c => {
		const { rowCount } = await c.get("pool").query("delete from fracital_store_items where id = $1", [c.req.param("id")]);
		return rowCount ? c.json({ ok: true }) : c.json({ error: "Item not found" }, 404);
	});
}
