/**
 * In-house feature requests & feedback board (about:feedback) with admin triage in about:admin.
 * Anyone can browse public requests; submitting, upvoting, and deleting your own require an account.
 * New submissions start private (visible to their author and admins) until an admin publishes them to the public board.
 */
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { Pool } from "pg";
import * as z from "zod";
import type { Env } from "./accounts.ts";
import { userMeta } from "./artists.ts";
import { isReadOnlySchemaMismatch } from "./db-connect.ts";

export const REQUEST_TYPES = ["feature", "improvement", "content", "bug"] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

export const REQUEST_CATEGORIES = ["Browser / Proxy", "Music", "Games", "Themes & UI", "Files & Studio", "Other"] as const;
export type RequestCategory = (typeof REQUEST_CATEGORIES)[number];

export const REQUEST_STATUSES = ["new", "reviewing", "planned", "shipped", "declined"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

const TITLE_MAX = 140;
const BODY_MAX = 2000;
const REPLY_MAX = 1200;
const ENV_MAX = 240;

/** Per account: at least 15s between submissions, and at most 8 per hour. */
const RATE_GAP_MS = 15_000;
const RATE_PER_HOUR = 8;
const HOUR_MS = 60 * 60 * 1000;

export async function migrateFeedback(pool: Pool) {
	await pool.query(`create table if not exists fracital_feature_requests (
		id bigserial primary key,
		user_id text not null references "user"(id) on delete cascade,
		req_type text not null check (req_type in ('feature', 'improvement', 'content', 'bug')),
		category text not null,
		title text not null,
		body text not null,
		env text,
		status text not null default 'new' check (status in ('new', 'reviewing', 'planned', 'shipped', 'declined')),
		is_public boolean not null default false,
		admin_reply text,
		created_at timestamptz not null default now(),
		updated_at timestamptz not null default now()
	)`);
	await pool.query("create index if not exists fracital_feature_requests_public_idx on fracital_feature_requests (is_public, status, created_at desc)");
	await pool.query("create index if not exists fracital_feature_requests_user_idx on fracital_feature_requests (user_id, created_at desc)");
	await pool.query(`create table if not exists fracital_feature_request_votes (
		request_id bigint not null references fracital_feature_requests(id) on delete cascade,
		user_id text not null references "user"(id) on delete cascade,
		created_at timestamptz not null default now(),
		primary key (request_id, user_id)
	)`);
}

type FeedbackRow = {
	id: string;
	user_id: string;
	req_type: RequestType;
	category: string;
	title: string;
	body: string;
	env: string | null;
	status: RequestStatus;
	is_public: boolean;
	admin_reply: string | null;
	created_at: Date;
	updated_at: Date;
	author_name: string;
	author_image: string | null;
	author_username: string | null;
	author_email?: string | null;
	votes: string;
	voted: boolean;
};

const FEEDBACK_SELECT = `select r.id, r.user_id, r.req_type, r.category, r.title, r.body, r.env, r.status, r.is_public, r.admin_reply, r.created_at, r.updated_at,
		u.name as author_name, u.image as author_image, um.username as author_username, u.email as author_email,
		(select count(*) from fracital_feature_request_votes v where v.request_id = r.id) as votes,
		exists (select 1 from fracital_feature_request_votes v where v.request_id = r.id and v.user_id = $1) as voted
	from fracital_feature_requests r
	join "user" u on u.id = r.user_id
	left join fracital_user_meta um on um.user_id = r.user_id`;

const feedbackJson = (r: FeedbackRow, viewer: { id: string | null; isAdmin: boolean }, includeAdminFields = false) => ({
	id: Number(r.id),
	type: r.req_type,
	category: r.category,
	title: r.title,
	body: r.body,
	status: r.status,
	isPublic: r.is_public,
	adminReply: r.admin_reply ?? "",
	votes: Number(r.votes ?? 0),
	voted: !!r.voted,
	mine: viewer.id === r.user_id,
	canDelete: viewer.id === r.user_id || viewer.isAdmin,
	createdAt: r.created_at.toISOString(),
	updatedAt: r.updated_at.toISOString(),
	author: {
		id: r.user_id,
		name: r.author_name,
		username: r.author_username,
		image: r.author_image,
		...(includeAdminFields ? { email: r.author_email ?? null } : {}),
	},
	...(includeAdminFields || viewer.id === r.user_id ? { env: r.env ?? null } : {}),
});

const createBody = z.object({
	type: z.enum(REQUEST_TYPES),
	category: z.enum(REQUEST_CATEGORIES),
	title: z.string().trim().min(3, "Title must be at least 3 characters").max(TITLE_MAX),
	body: z.string().trim().min(5, "Please add a few details").max(BODY_MAX),
	env: z.string().trim().max(ENV_MAX).optional().nullable(),
});

const adminPatchBody = z.object({
	status: z.enum(REQUEST_STATUSES).optional(),
	isPublic: z.boolean().optional(),
	adminReply: z.string().trim().max(REPLY_MAX).optional(),
	type: z.enum(REQUEST_TYPES).optional(),
	category: z.enum(REQUEST_CATEGORIES).optional(),
});

const parseId = (raw: string) => (/^\d+$/.test(raw) ? raw : null);

type SessionAuth = { api: { getSession: (o: { headers: Headers }) => Promise<{ user: Env["Variables"]["user"] } | null> } };
type Deps = { init: () => Promise<{ pool: Pool; auth: SessionAuth } | null>; down: (c: Context) => Response };

export function registerFeedbackRoutes(app: Hono<Env>, { init, down }: Deps) {
	const submitted = new Map<string, number[]>();

	const viewerOf = async (c: Parameters<MiddlewareHandler<Env>>[0], pool: Pool, auth: SessionAuth) => {
		const session = await auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null);
		if (!session) return { id: null, isAdmin: false };
		return { id: session.user.id, isAdmin: (await userMeta(pool, session.user)).isAdmin };
	};

	// Public board + the signed-in user's own submissions (including private ones).
	app.get("/api/feedback", async c => {
		const ctx = await init();
		if (!ctx) return down(c);
		const viewer = await viewerOf(c, ctx.pool, ctx.auth);
		try {
			const { rows } = await ctx.pool.query<FeedbackRow>(
				`${FEEDBACK_SELECT}
				 where r.is_public = true or ($1::text is not null and r.user_id = $1)
				 order by votes desc, r.created_at desc
				 limit 200`,
				[viewer.id],
			);
			return c.json({
				requests: rows.map(r => feedbackJson(r, viewer, false)),
				viewer: { signedIn: !!viewer.id, isAdmin: viewer.isAdmin },
			});
		} catch (err) {
			if (isReadOnlySchemaMismatch(err)) return c.json({ requests: [], viewer: { signedIn: !!viewer.id, isAdmin: viewer.isAdmin } });
			throw err;
		}
	});

	// Signed-in user submits a new feature request (private by default until admin publishes to the board).
	app.post("/api/me/feedback", async c => {
		const parsed = createBody.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || "Invalid request" }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		const now = Date.now();
		const recent = (submitted.get(user.id) ?? []).filter(t => now - t < HOUR_MS);
		if (recent.length && now - recent[recent.length - 1] < RATE_GAP_MS) {
			return c.json({ error: "Please wait a few seconds before submitting another request." }, 429);
		}
		if (recent.length >= RATE_PER_HOUR) {
			return c.json({ error: "You've reached the hourly submission limit. Please try again later." }, 429);
		}
		recent.push(now);
		submitted.set(user.id, recent);

		const { type, category, title, body, env } = parsed.data;
		const { rows: ins } = await pool.query<{ id: string }>(
			`insert into fracital_feature_requests (user_id, req_type, category, title, body, env)
			 values ($1, $2, $3, $4, $5, $6)
			 returning id`,
			[user.id, type, category, title, body, env || null],
		);
		const id = ins[0].id;
		// Author starts with their own upvote on the request.
		await pool.query("insert into fracital_feature_request_votes (request_id, user_id) values ($1, $2) on conflict do nothing", [id, user.id]);
		const { rows } = await pool.query<FeedbackRow>(`${FEEDBACK_SELECT} where r.id = $2`, [user.id, id]);
		const isAdmin = (await userMeta(pool, user)).isAdmin;
		return c.json({ request: feedbackJson(rows[0], { id: user.id, isAdmin }, false) }, 201);
	});

	// Toggle upvote on a public request (or the user's own request).
	app.post("/api/me/feedback/:id/vote", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request id" }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		await pool.query(
			`insert into fracital_feature_request_votes (request_id, user_id)
			 select id, $2 from fracital_feature_requests where id = $1 and (is_public = true or user_id = $2)
			 on conflict do nothing`,
			[id, user.id],
		);
		const { rows } = await pool.query<{ n: string }>("select count(*) as n from fracital_feature_request_votes where request_id = $1", [id]);
		return c.json({ ok: true, votes: Number(rows[0]?.n ?? 0), voted: true });
	});

	app.delete("/api/me/feedback/:id/vote", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request id" }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		await pool.query("delete from fracital_feature_request_votes where request_id = $1 and user_id = $2", [id, user.id]);
		const { rows } = await pool.query<{ n: string }>("select count(*) as n from fracital_feature_request_votes where request_id = $1", [id]);
		return c.json({ ok: true, votes: Number(rows[0]?.n ?? 0), voted: false });
	});

	// Author deletes their own submission (or an admin deletes any).
	app.delete("/api/me/feedback/:id", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request id" }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		const isAdmin = (await userMeta(pool, user)).isAdmin;
		const { rowCount } = await pool.query(
			isAdmin ? "delete from fracital_feature_requests where id = $1" : "delete from fracital_feature_requests where id = $1 and user_id = $2",
			isAdmin ? [id] : [id, user.id],
		);
		if (!rowCount) return c.json({ error: "You can only delete your own requests" }, 403);
		return c.json({ ok: true });
	});

	// --- Admin routes (protected by the /api/admin/* guard installed with artist routes) ---

	app.get("/api/admin/feedback", async c => {
		const user = c.get("user");
		const pool = c.get("pool");
		try {
			const { rows } = await pool.query<FeedbackRow>(
				`${FEEDBACK_SELECT}
				 order by case when r.status = 'new' then 0 else 1 end, r.created_at desc
				 limit 300`,
				[user.id],
			);
			return c.json({
				requests: rows.map(r => feedbackJson(r, { id: user.id, isAdmin: true }, true)),
			});
		} catch (err) {
			if (isReadOnlySchemaMismatch(err)) return c.json({ requests: [] });
			throw err;
		}
	});

	app.patch("/api/admin/feedback/:id", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request id" }, 400);
		const parsed = adminPatchBody.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || "Invalid update" }, 400);
		const { status, isPublic, adminReply, type, category } = parsed.data;
		const sets: string[] = ["updated_at = now()"];
		const params: unknown[] = [];
		const add = (col: string, val: unknown) => {
			params.push(val);
			sets.push(`${col} = $${params.length}`);
		};
		if (status !== undefined) add("status", status);
		if (isPublic !== undefined) add("is_public", isPublic);
		if (adminReply !== undefined) add("admin_reply", adminReply || null);
		if (type !== undefined) add("req_type", type);
		if (category !== undefined) add("category", category);

		params.push(id);
		const pool = c.get("pool");
		const { rowCount } = await pool.query(`update fracital_feature_requests set ${sets.join(", ")} where id = $${params.length}`, params);
		if (!rowCount) return c.json({ error: "Request not found" }, 404);
		const user = c.get("user");
		const { rows } = await pool.query<FeedbackRow>(`${FEEDBACK_SELECT} where r.id = $2`, [user.id, id]);
		return c.json({ request: feedbackJson(rows[0], { id: user.id, isAdmin: true }, true) });
	});

	app.delete("/api/admin/feedback/:id", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request id" }, 400);
		const { rowCount } = await c.get("pool").query("delete from fracital_feature_requests where id = $1", [id]);
		if (!rowCount) return c.json({ error: "Request not found" }, 404);
		return c.json({ ok: true });
	});
}
