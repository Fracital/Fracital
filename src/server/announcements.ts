/**
 * Live push toasts & top announcements managed from about:admin.
 *
 * - Admins create, push live, edit, re-push, and instantly take down custom toasts or top banners.
 * - `GET /api/announcements` is served from a short in-memory cache invalidated immediately on any
 *   admin mutation, so active browsers can poll cheaply without hitting Postgres on every tick.
 * - `pushKey` (`${id}:${published_at_ms}`) rotates on every Push Live / Re-push so users who
 *   dismissed an earlier run still see a fresh broadcast, while instant takedowns remove it right away.
 */
import { randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import type { Pool } from "pg";
import * as z from "zod";
import {
	ANNOUNCEMENT_AUDIENCES,
	ANNOUNCEMENT_KINDS,
	ANNOUNCEMENT_PLACEMENTS,
	ANNOUNCEMENT_STATUSES,
	ANNOUNCEMENT_TARGET_VIEWS,
	ANNOUNCEMENT_TONES,
	type AdminAnnouncement,
	type AnnouncementAudience,
	type AnnouncementKind,
	type AnnouncementPlacement,
	type AnnouncementStatus,
	type AnnouncementTargetView,
	type AnnouncementTone,
	defaultPlacementForKind,
	isAnnouncementPlacement,
	isAnnouncementTargetView,
	isSafeAnnouncementActionUrl,
	type PublicAnnouncement,
} from "../libs/announcements-shared.ts";
import type { Env } from "./accounts.ts";
import { isReadOnlySchemaMismatch } from "./db-connect.ts";

const HEX6 = /^#[0-9a-f]{6}$/i;
const LIVE_CACHE_TTL_MS = 15_000;

export const announcementInputSchema = z.object({
	title: z.string().trim().min(1, "Add a title").max(120, "Title must be 120 characters or fewer"),
	message: z.string().trim().max(500, "Message must be 500 characters or fewer").default(""),
	kind: z.enum(ANNOUNCEMENT_KINDS).default("toast"),
	tone: z.enum(ANNOUNCEMENT_TONES).default("accent"),
	accent: z
		.string()
		.trim()
		.regex(HEX6, "Accent must be a 6-digit hex color")
		.transform(v => v.toLowerCase())
		.nullable()
		.optional()
		.transform(v => v ?? null),
	actionLabel: z
		.string()
		.trim()
		.max(40, "Button label must be 40 characters or fewer")
		.nullable()
		.optional()
		.transform(v => (v ? v : null)),
	actionUrl: z
		.string()
		.trim()
		.max(300, "Link URL must be 300 characters or fewer")
		.refine(v => isSafeAnnouncementActionUrl(v), "Link must be an about: page or https:// URL")
		.nullable()
		.optional()
		.transform(v => (v ? v : null)),
	dismissible: z.boolean().default(true),
	autoHideSeconds: z.number().int().min(0).max(300).default(0),
	audience: z.enum(ANNOUNCEMENT_AUDIENCES).default("all"),
	placement: z.enum(ANNOUNCEMENT_PLACEMENTS).optional(),
	targetViews: z
		.array(z.enum(ANNOUNCEMENT_TARGET_VIEWS))
		.max(ANNOUNCEMENT_TARGET_VIEWS.length)
		.default([])
		.transform(list => Array.from(new Set(list))),
	status: z.enum(ANNOUNCEMENT_STATUSES).optional(),
	expiresAt: z
		.string()
		.datetime({ offset: true })
		.nullable()
		.optional()
		.transform(v => v ?? null),
});

export async function migrateAnnouncements(pool: Pool) {
	await pool.query(`create table if not exists fracital_announcements (
		id text primary key,
		title text not null,
		message text not null default '',
		kind text not null default 'toast' check (kind in ('toast', 'banner')),
		tone text not null default 'accent' check (tone in ('accent', 'info', 'success', 'warning', 'danger')),
		accent text,
		action_label text,
		action_url text,
		dismissible boolean not null default true,
		auto_hide_seconds integer not null default 0,
		audience text not null default 'all' check (audience in ('all', 'signed_in', 'signed_out')),
		placement text not null default 'bottom_right' check (placement in ('top_bar', 'top_float', 'top_right', 'bottom_right', 'bottom_left', 'inline')),
		target_views text[] not null default '{}',
		status text not null default 'draft' check (status in ('live', 'draft', 'ended')),
		published_at timestamptz,
		expires_at timestamptz,
		taken_down_at timestamptz,
		created_by text,
		created_at timestamptz not null default now(),
		updated_at timestamptz not null default now()
	)`);
	await pool.query("alter table fracital_announcements add column if not exists placement text not null default 'bottom_right'");
	await pool.query("alter table fracital_announcements add column if not exists target_views text[] not null default '{}'");
	await pool.query("create index if not exists fracital_announcements_live_idx on fracital_announcements (status, published_at desc)");
}

interface AnnouncementRow {
	id: string;
	title: string;
	message: string;
	kind: AnnouncementKind;
	tone: AnnouncementTone;
	accent: string | null;
	action_label: string | null;
	action_url: string | null;
	dismissible: boolean;
	auto_hide_seconds: number;
	audience: AnnouncementAudience;
	placement?: string | null;
	target_views?: string[] | null;
	status: AnnouncementStatus;
	published_at: Date | null;
	expires_at: Date | null;
	taken_down_at: Date | null;
	created_at: Date;
	updated_at: Date;
}

const rowPlacement = (r: AnnouncementRow): AnnouncementPlacement =>
	isAnnouncementPlacement(r.placement) ? r.placement : r.kind === "banner" ? "top_float" : "bottom_right";

const rowTargetViews = (r: AnnouncementRow): AnnouncementTargetView[] =>
	Array.isArray(r.target_views) ? r.target_views.filter(isAnnouncementTargetView) : [];

const effectiveStatus = (r: AnnouncementRow, nowMs = Date.now()): AnnouncementStatus => {
	if (r.status === "live" && r.expires_at && r.expires_at.getTime() <= nowMs) return "ended";
	return r.status;
};

const toAdminJson = (r: AnnouncementRow): AdminAnnouncement => ({
	id: r.id,
	title: r.title,
	message: r.message,
	kind: r.kind,
	tone: r.tone,
	accent: r.accent,
	actionLabel: r.action_label,
	actionUrl: r.action_url,
	dismissible: r.dismissible,
	autoHideSeconds: r.auto_hide_seconds,
	audience: r.audience,
	placement: rowPlacement(r),
	targetViews: rowTargetViews(r),
	status: effectiveStatus(r),
	publishedAt: r.published_at?.toISOString() ?? null,
	expiresAt: r.expires_at?.toISOString() ?? null,
	takenDownAt: r.taken_down_at?.toISOString() ?? null,
	createdAt: r.created_at.toISOString(),
	updatedAt: r.updated_at.toISOString(),
});

const toPublicJson = (r: AnnouncementRow): PublicAnnouncement => {
	const publishedAt = r.published_at ?? r.updated_at;
	return {
		id: r.id,
		pushKey: `${r.id}:${publishedAt.getTime()}`,
		title: r.title,
		message: r.message,
		kind: r.kind,
		tone: r.tone,
		accent: r.accent,
		actionLabel: r.action_label,
		actionUrl: r.action_url,
		dismissible: r.dismissible,
		autoHideSeconds: r.auto_hide_seconds,
		audience: r.audience,
		placement: rowPlacement(r),
		targetViews: rowTargetViews(r),
		publishedAt: publishedAt.toISOString(),
		expiresAt: r.expires_at?.toISOString() ?? null,
	};
};

const slugId = (title: string) => {
	const stem = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 28);
	return `${stem || "notice"}-${randomBytes(3).toString("hex")}`;
};

let cacheVersion = 1;
let cachedAt = 0;
let cachedRows: AnnouncementRow[] = [];

const invalidateLiveCache = () => {
	cacheVersion++;
	cachedAt = 0;
};

async function loadLiveRows(pool: Pool): Promise<{ version: number; announcements: PublicAnnouncement[] }> {
	const now = Date.now();
	if (cachedAt > 0 && now - cachedAt < LIVE_CACHE_TTL_MS) {
		const active = cachedRows.filter(r => effectiveStatus(r, now) === "live");
		return { version: cacheVersion, announcements: active.map(toPublicJson) };
	}
	try {
		const { rows } = await pool.query<AnnouncementRow>(
			`select * from fracital_announcements
			 where status = 'live' and (expires_at is null or expires_at > now())
			 order by published_at desc nulls last, created_at desc
			 limit 20`,
		);
		cachedRows = rows;
		cachedAt = now;
		return { version: cacheVersion, announcements: rows.map(toPublicJson) };
	} catch (err) {
		if (isReadOnlySchemaMismatch(err)) return { version: cacheVersion, announcements: [] };
		throw err;
	}
}

type Deps = { init: () => Promise<{ pool: Pool } | null>; down: (c: Context) => Response };

export function registerAnnouncementRoutes(app: Hono<Env>, { init }: Deps) {
	// Public live announcements feed (sealed automatically by sealApiResponses when requested via cryptoFetch).
	app.get("/api/announcements", async c => {
		const ctx = await init();
		if (!ctx) return c.json({ version: 0, announcements: [] });
		const data = await loadLiveRows(ctx.pool);
		c.header("Cache-Control", "no-store");
		return c.json(data);
	});

	// --- Admin routes (protected by the /api/admin/* middleware registered in artists.ts) ---

	app.get("/api/admin/announcements", async c => {
		const pool = c.get("pool");
		try {
			const { rows } = await pool.query<AnnouncementRow>(
				`select * from fracital_announcements
				 order by
				   case when status = 'live' and (expires_at is null or expires_at > now()) then 0
				        when status = 'draft' then 1
				        else 2 end,
				   coalesce(published_at, updated_at) desc
				 limit 100`,
			);
			return c.json({ announcements: rows.map(toAdminJson) });
		} catch (err) {
			if (isReadOnlySchemaMismatch(err)) return c.json({ announcements: [] });
			throw err;
		}
	});

	app.post("/api/admin/announcements", async c => {
		const parsed = announcementInputSchema.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || "Invalid announcement" }, 400);
		const d = parsed.data;
		const status: AnnouncementStatus = d.status ?? "live";
		if (status === "live" && d.expiresAt && new Date(d.expiresAt).getTime() <= Date.now()) {
			return c.json({ error: "Expiry time must be in the future" }, 400);
		}
		const id = slugId(d.title);
		const placement = d.placement ?? defaultPlacementForKind(d.kind);
		const { rows } = await c.get("pool").query<AnnouncementRow>(
			`insert into fracital_announcements (
				id, title, message, kind, tone, accent, action_label, action_url,
				dismissible, auto_hide_seconds, audience, placement, target_views, status, published_at, expires_at, created_by
			) values (
				$1, $2, $3, $4, $5, $6, $7, $8,
				$9, $10, $11, $12, $13, $14, case when $14 = 'live' then now() else null end, $15, $16
			) returning *`,
			[
				id,
				d.title,
				d.message,
				d.kind,
				d.tone,
				d.accent,
				d.actionLabel,
				d.actionUrl,
				d.dismissible,
				d.autoHideSeconds,
				d.audience,
				placement,
				d.targetViews,
				status,
				d.expiresAt,
				c.get("user").id,
			],
		);
		invalidateLiveCache();
		return c.json({ announcement: toAdminJson(rows[0]) }, 201);
	});

	app.put("/api/admin/announcements/:id", async c => {
		const id = c.req.param("id");
		const parsed = announcementInputSchema.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || "Invalid announcement" }, 400);
		const d = parsed.data;
		const { rows: existing } = await c.get("pool").query<AnnouncementRow>("select * from fracital_announcements where id = $1", [id]);
		if (!existing[0]) return c.json({ error: "Announcement not found" }, 404);
		const nextStatus: AnnouncementStatus = d.status ?? effectiveStatus(existing[0]);
		if (nextStatus === "live" && d.expiresAt && new Date(d.expiresAt).getTime() <= Date.now()) {
			return c.json({ error: "Expiry time must be in the future" }, 400);
		}
		const becomingLive = nextStatus === "live" && effectiveStatus(existing[0]) !== "live";
		const placement = d.placement ?? defaultPlacementForKind(d.kind);
		const { rows } = await c.get("pool").query<AnnouncementRow>(
			`update fracital_announcements set
				title = $2,
				message = $3,
				kind = $4,
				tone = $5,
				accent = $6,
				action_label = $7,
				action_url = $8,
				dismissible = $9,
				auto_hide_seconds = $10,
				audience = $11,
				placement = $12,
				target_views = $13,
				status = $14,
				published_at = case when $15 then now() else published_at end,
				taken_down_at = case when $14 = 'ended' then now() when $14 = 'live' then null else taken_down_at end,
				expires_at = $16,
				updated_at = now()
			 where id = $1
			 returning *`,
			[
				id,
				d.title,
				d.message,
				d.kind,
				d.tone,
				d.accent,
				d.actionLabel,
				d.actionUrl,
				d.dismissible,
				d.autoHideSeconds,
				d.audience,
				placement,
				d.targetViews,
				nextStatus,
				becomingLive,
				d.expiresAt,
			],
		);
		invalidateLiveCache();
		return c.json({ announcement: toAdminJson(rows[0]) });
	});

	app.post("/api/admin/announcements/:id/push", async c => {
		const id = c.req.param("id");
		const { rows } = await c.get("pool").query<AnnouncementRow>(
			`update fracital_announcements set
				status = 'live',
				published_at = now(),
				taken_down_at = null,
				expires_at = case when expires_at is not null and expires_at <= now() then null else expires_at end,
				updated_at = now()
			 where id = $1
			 returning *`,
			[id],
		);
		if (!rows[0]) return c.json({ error: "Announcement not found" }, 404);
		invalidateLiveCache();
		return c.json({ announcement: toAdminJson(rows[0]) });
	});

	app.post("/api/admin/announcements/:id/takedown", async c => {
		const id = c.req.param("id");
		const { rows } = await c.get("pool").query<AnnouncementRow>(
			`update fracital_announcements set
				status = 'ended',
				taken_down_at = now(),
				updated_at = now()
			 where id = $1
			 returning *`,
			[id],
		);
		if (!rows[0]) return c.json({ error: "Announcement not found" }, 404);
		invalidateLiveCache();
		return c.json({ announcement: toAdminJson(rows[0]) });
	});

	app.post("/api/admin/announcements/takedown-all", async c => {
		const { rowCount } = await c.get("pool").query(
			`update fracital_announcements set
				status = 'ended',
				taken_down_at = now(),
				updated_at = now()
			 where status = 'live'`,
		);
		invalidateLiveCache();
		return c.json({ ok: true, count: rowCount ?? 0 });
	});

	app.delete("/api/admin/announcements/:id", async c => {
		const { rowCount } = await c.get("pool").query("delete from fracital_announcements where id = $1", [c.req.param("id")]);
		if (!rowCount) return c.json({ error: "Announcement not found" }, 404);
		invalidateLiveCache();
		return c.json({ ok: true });
	});
}
