/**
 * The Social page (about:social): Community Feed (24h rolling), Live Lounge chat room (24h rolling),
 * Direct Messages (7 days free, up to 30 days with Premium), People & Streaks discovery, and live Listening Now status.
 * All routes live under /api/me/social behind requireUser.
 */
import type { Hono } from "hono";
import type { Pool } from "pg";
import * as z from "zod";
import type { Env } from "./accounts.ts";
import { userMeta } from "./artists.ts";
import { isReadOnlyDb, isReadOnlySchemaMismatch } from "./db-connect.ts";
import { liveStreakSql } from "./streaks.ts";

const MESSAGE_MAX = 500;
const POST_MAX = 600;
const REPLY_MAX = 400;
const DM_MAX = 1000;
const PAGE = 50;
const POSTS_PAGE = 30;
const DM_PAGE = 80;
/** A shared status this old (no heartbeat since) counts as stopped. */
const STATUS_FRESH_MINUTES = 3;
/** Storage retention windows: Live Lounge & Feed clear daily (24h); DMs keep 7d free or up to 30d with Premium. */
export const LOUNGE_TTL_HOURS = 24;
export const FEED_TTL_HOURS = 24;
export const DM_FREE_DAYS = 7;
export const DM_PREMIUM_MAX_DAYS = 30;
export const DM_RETENTION_CHOICES = [7, 14, 30] as const;
export type DmRetentionDays = (typeof DM_RETENTION_CHOICES)[number];

/** Per account: rate limits for messages, posts, replies, and DMs. */
const RATE_GAP_MS = 1500;
const RATE_PER_MINUTE = 15;
const POST_GAP_MS = 5000;
const POST_PER_MINUTE = 6;

export const SOCIAL_POST_TAGS = ["update", "music", "game", "theme"] as const;
export type SocialPostTag = (typeof SOCIAL_POST_TAGS)[number];

export async function migrateSocial(pool: Pool) {
	await pool.query(`create table if not exists fracital_social_messages (
		id bigserial primary key,
		user_id text not null references "user"(id) on delete cascade,
		body text not null,
		created_at timestamptz not null default now()
	)`);
	await pool.query("alter table fracital_social_messages add column if not exists song jsonb");
	await pool.query("alter table fracital_social_messages add column if not exists edited_at timestamptz");
	await pool.query("create index if not exists fracital_social_messages_created on fracital_social_messages (created_at desc)");

	await pool.query(`create table if not exists fracital_social_message_reactions (
		message_id bigint not null references fracital_social_messages(id) on delete cascade,
		user_id text not null references "user"(id) on delete cascade,
		emoji text not null,
		created_at timestamptz not null default now(),
		primary key (message_id, user_id, emoji)
	)`);

	await pool.query(`create table if not exists fracital_social_status (
		user_id text primary key references "user"(id) on delete cascade,
		share boolean not null default false,
		song jsonb,
		updated_at timestamptz not null default now()
	)`);

	await pool.query(`create table if not exists fracital_social_posts (
		id bigserial primary key,
		user_id text not null references "user"(id) on delete cascade,
		tag text not null default 'update' check (tag in ('update', 'music', 'game', 'theme')),
		body text not null,
		song jsonb,
		created_at timestamptz not null default now()
	)`);
	await pool.query("create index if not exists fracital_social_posts_created on fracital_social_posts (created_at desc)");
	await pool.query("create index if not exists fracital_social_posts_user on fracital_social_posts (user_id, created_at desc)");

	await pool.query(`create table if not exists fracital_social_post_likes (
		post_id bigint not null references fracital_social_posts(id) on delete cascade,
		user_id text not null references "user"(id) on delete cascade,
		created_at timestamptz not null default now(),
		primary key (post_id, user_id)
	)`);

	await pool.query(`create table if not exists fracital_social_post_replies (
		id bigserial primary key,
		post_id bigint not null references fracital_social_posts(id) on delete cascade,
		user_id text not null references "user"(id) on delete cascade,
		body text not null,
		created_at timestamptz not null default now()
	)`);
	await pool.query("create index if not exists fracital_social_post_replies_post on fracital_social_post_replies (post_id, created_at asc)");

	// Direct messages: 7 days for free accounts, up to 30 days for Premium accounts.
	await pool.query(`create table if not exists fracital_social_dms (
		id bigserial primary key,
		sender_id text not null references "user"(id) on delete cascade,
		recipient_id text not null references "user"(id) on delete cascade,
		body text not null,
		song jsonb,
		created_at timestamptz not null default now(),
		expires_at timestamptz not null,
		read_at timestamptz,
		check (sender_id <> recipient_id)
	)`);
	await pool.query("create index if not exists fracital_social_dms_pair_idx on fracital_social_dms (least(sender_id, recipient_id), greatest(sender_id, recipient_id), created_at desc)");
	await pool.query("create index if not exists fracital_social_dms_expires_idx on fracital_social_dms (expires_at)");
	await pool.query("create index if not exists fracital_social_dms_unread_idx on fracital_social_dms (recipient_id, read_at) where read_at is null");
	await pool.query("alter table fracital_social_dms add column if not exists edited_at timestamptz");

	await pool.query(`create table if not exists fracital_social_dm_reactions (
		dm_id bigint not null references fracital_social_dms(id) on delete cascade,
		user_id text not null references "user"(id) on delete cascade,
		emoji text not null,
		created_at timestamptz not null default now(),
		primary key (dm_id, user_id, emoji)
	)`);

	await pool.query(`create table if not exists fracital_social_dm_prefs (
		user_id text primary key references "user"(id) on delete cascade,
		retention_days integer not null default 30 check (retention_days in (7, 14, 30))
	)`);
}

/**
 * Purges expired social data to save database storage:
 * - Live Lounge messages older than 24 hours
 * - Daily Community Feed posts older than 24 hours (likes & replies cascade)
 * - Direct Messages past their expires_at (7d free, up to 30d Premium)
 */
export async function purgeExpiredSocial(pool: Pool) {
	try {
		await pool.query(`delete from fracital_social_messages where created_at < now() - interval '${LOUNGE_TTL_HOURS} hours'`);
		await pool.query(`delete from fracital_social_posts where created_at < now() - interval '${FEED_TTL_HOURS} hours'`);
		await pool.query("delete from fracital_social_dms where expires_at <= now()");
	} catch (err) {
		console.error("Social retention purge failed:", err);
	}
}

const song = z.object({
	title: z.string().min(1).max(200),
	artist: z.string().min(1).max(200),
	album: z.string().max(200).optional(),
	artwork: z
		.string()
		.max(400)
		.regex(/^https:\/\//)
		.optional(),
});
type SongData = z.infer<typeof song>;

type ReactionRow = { emoji: string; count: number; reacted: boolean };

type MessageRow = {
	id: string;
	body: string;
	song: SongData | null;
	created_at: Date;
	edited_at: Date | null;
	reactions: ReactionRow[] | null;
	user_id: string;
	name: string;
	image: string | null;
	username: string | null;
	streak: number;
};

type PostRow = {
	id: string;
	tag: SocialPostTag;
	body: string;
	song: SongData | null;
	created_at: Date;
	user_id: string;
	name: string;
	image: string | null;
	username: string | null;
	streak: number;
	likes: string;
	liked: boolean;
	replies: string;
	followed: boolean;
};

type ReplyRow = {
	id: string;
	post_id: string;
	body: string;
	created_at: Date;
	user_id: string;
	name: string;
	image: string | null;
	username: string | null;
	streak: number;
};

type DmRow = {
	id: string;
	sender_id: string;
	recipient_id: string;
	body: string;
	song: SongData | null;
	created_at: Date;
	edited_at: Date | null;
	expires_at: Date;
	read_at: Date | null;
	reactions: ReactionRow[] | null;
};

const messageJson = (r: MessageRow) => ({
	id: Number(r.id),
	body: r.body,
	song: r.song ?? null,
	at: r.created_at.toISOString(),
	editedAt: r.edited_at ? r.edited_at.toISOString() : null,
	reactions: Array.isArray(r.reactions) ? r.reactions : [],
	user: { id: r.user_id, name: r.name, image: r.image, username: r.username, streak: r.streak },
});

const postJson = (r: PostRow, viewerId: string, isAdmin: boolean) => ({
	id: Number(r.id),
	tag: r.tag,
	body: r.body,
	song: r.song ?? null,
	at: r.created_at.toISOString(),
	likes: Number(r.likes ?? 0),
	liked: !!r.liked,
	repliesCount: Number(r.replies ?? 0),
	followed: !!r.followed,
	mine: r.user_id === viewerId,
	canDelete: r.user_id === viewerId || isAdmin,
	user: { id: r.user_id, name: r.name, image: r.image, username: r.username, streak: r.streak },
});

const replyJson = (r: ReplyRow, viewerId: string, isAdmin: boolean) => ({
	id: Number(r.id),
	postId: Number(r.post_id),
	body: r.body,
	at: r.created_at.toISOString(),
	mine: r.user_id === viewerId,
	canDelete: r.user_id === viewerId || isAdmin,
	user: { id: r.user_id, name: r.name, image: r.image, username: r.username, streak: r.streak },
});

const dmJson = (r: DmRow, viewerId: string) => ({
	id: Number(r.id),
	senderId: r.sender_id,
	recipientId: r.recipient_id,
	mine: r.sender_id === viewerId,
	body: r.body,
	song: r.song ?? null,
	at: r.created_at.toISOString(),
	editedAt: r.edited_at ? r.edited_at.toISOString() : null,
	expiresAt: r.expires_at.toISOString(),
	readAt: r.read_at ? r.read_at.toISOString() : null,
	reactions: Array.isArray(r.reactions) ? r.reactions : [],
});

const MESSAGE_REACTIONS_SQL = `coalesce((
	select json_agg(json_build_object('emoji', g.emoji, 'count', g.cnt, 'reacted', g.reacted) order by g.first_at asc)
	from (
		select emoji, count(*)::int as cnt, bool_or(user_id = $1) as reacted, min(created_at) as first_at
		from fracital_social_message_reactions
		where message_id = m.id
		group by emoji
	) g
), '[]'::json)`;

const DM_REACTIONS_SQL = `coalesce((
	select json_agg(json_build_object('emoji', g.emoji, 'count', g.cnt, 'reacted', g.reacted) order by g.first_at asc)
	from (
		select emoji, count(*)::int as cnt, bool_or(user_id = $1) as reacted, min(created_at) as first_at
		from fracital_social_dm_reactions
		where dm_id = d.id
		group by emoji
	) g
), '[]'::json)`;

const MESSAGE_SELECT = `select m.id, m.body, m.song, m.created_at, m.edited_at, ${MESSAGE_REACTIONS_SQL} as reactions, m.user_id, u.name, u.image, um.username, ${liveStreakSql("st")} streak
	from fracital_social_messages m
	join "user" u on u.id = m.user_id
	left join fracital_user_meta um on um.user_id = m.user_id
	left join fracital_streaks st on st.user_id = m.user_id`;

const DM_SELECT = `select d.id, d.sender_id, d.recipient_id, d.body, d.song, d.created_at, d.edited_at, d.expires_at, d.read_at, ${DM_REACTIONS_SQL} as reactions
	from fracital_social_dms d`;

const emojiInput = z.object({ emoji: z.string().trim().min(1).max(16) });

const POST_SELECT = `select p.id, p.tag, p.body, p.song, p.created_at, p.user_id, u.name, u.image, um.username, ${liveStreakSql("st")} streak,
		(select count(*) from fracital_social_post_likes l where l.post_id = p.id) likes,
		exists (select 1 from fracital_social_post_likes l where l.post_id = p.id and l.user_id = $1) liked,
		(select count(*) from fracital_social_post_replies rp where rp.post_id = p.id) replies,
		exists (select 1 from fracital_user_follows f where f.follower_id = $1 and f.followee_id = p.user_id) followed
	from fracital_social_posts p
	join "user" u on u.id = p.user_id
	left join fracital_user_meta um on um.user_id = p.user_id
	left join fracital_streaks st on st.user_id = p.user_id`;

const REPLY_SELECT = `select rp.id, rp.post_id, rp.body, rp.created_at, rp.user_id, u.name, u.image, um.username, ${liveStreakSql("st")} streak
	from fracital_social_post_replies rp
	join "user" u on u.id = rp.user_id
	left join fracital_user_meta um on um.user_id = rp.user_id
	left join fracital_streaks st on st.user_id = rp.user_id`;

const parseId = (raw: string) => (/^\d+$/.test(raw) ? raw : null);

/** Resolves an account's effective DM retention window: 7d free, or saved preference (7/14/30d, default 30d) for Premium. */
async function effectiveDmRetention(pool: Pool, userId: string): Promise<{ premium: boolean; retentionDays: DmRetentionDays; maxRetentionDays: number }> {
	let row: { admin_premium: boolean; promo_active: boolean; paid: boolean; pref_days: number | null } | undefined;
	try {
		const { rows } = await pool.query<{ admin_premium: boolean; promo_active: boolean; paid: boolean; pref_days: number | null }>(
			`select coalesce(m.premium, false) admin_premium,
				(m.premium_until is not null and m.premium_until > now()) promo_active,
				coalesce(b.status in ('active', 'trialing', 'past_due'), false) paid,
				p.retention_days pref_days
			 from "user" u
			 left join fracital_user_meta m on m.user_id = u.id
			 left join fracital_billing b on b.user_id = u.id
			 left join fracital_social_dm_prefs p on p.user_id = u.id
			 where u.id = $1`,
			[userId],
		);
		row = rows[0];
	} catch (err) {
		if (!isReadOnlySchemaMismatch(err)) throw err;
		return { premium: false, retentionDays: DM_FREE_DAYS, maxRetentionDays: DM_FREE_DAYS };
	}
	const premium = !!row && (row.admin_premium || row.promo_active || row.paid);
	if (!premium) return { premium: false, retentionDays: DM_FREE_DAYS, maxRetentionDays: DM_FREE_DAYS };
	const pref = row.pref_days;
	const retentionDays: DmRetentionDays = pref === 7 || pref === 14 || pref === 30 ? pref : DM_PREMIUM_MAX_DAYS;
	return { premium: true, retentionDays, maxRetentionDays: DM_PREMIUM_MAX_DAYS };
}

export function registerSocialRoutes(app: Hono<Env>) {
	const sentMsg = new Map<string, number[]>();
	const sentPost = new Map<string, number[]>();

	const hitRate = (bucket: Map<string, number[]>, userId: string, gapMs: number, perMin: number) => {
		const now = Date.now();
		const recent = (bucket.get(userId) ?? []).filter(t => now - t < 60_000);
		if (recent.length >= perMin || (recent.length && now - recent[recent.length - 1] < gapMs)) return true;
		bucket.set(userId, [...recent, now]);
		return false;
	};

	// --- Community Feed Posts (24h rolling daily window) ---

	app.get("/api/me/social/posts", async c => {
		const user = c.get("user");
		const pool = c.get("pool");
		const { isAdmin } = await userMeta(pool, user);
		const filter = c.req.query("filter") === "following" ? "following" : "all";
		const offset = Math.max(0, Math.min(1000, Number(c.req.query("offset")) || 0));
		const fresh = `p.created_at > now() - interval '${FEED_TTL_HOURS} hours'`;
		const where =
			filter === "following"
				? `where ${fresh} and (p.user_id = $1 or exists (select 1 from fracital_user_follows f where f.follower_id = $1 and f.followee_id = p.user_id))`
				: `where ${fresh}`;
		try {
			const { rows } = await pool.query<PostRow>(`${POST_SELECT} ${where} order by p.created_at desc, p.id desc limit ${POSTS_PAGE + 1} offset $2`, [user.id, offset]);
			return c.json({
				posts: rows.slice(0, POSTS_PAGE).map(r => postJson(r, user.id, isAdmin)),
				more: rows.length > POSTS_PAGE,
				ttlHours: FEED_TTL_HOURS,
			});
		} catch (err) {
			if (isReadOnlySchemaMismatch(err)) return c.json({ posts: [], more: false, ttlHours: FEED_TTL_HOURS });
			throw err;
		}
	});

	app.post("/api/me/social/posts", async c => {
		const parsed = z
			.object({
				body: z.string().max(POST_MAX).default(""),
				tag: z.enum(SOCIAL_POST_TAGS).default("update"),
				song: song.nullable().optional(),
			})
			.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: "Invalid post" }, 400);
		const text = parsed.data.body.trim();
		const attached = parsed.data.song ?? null;
		if (!text && !attached) return c.json({ error: "Write a message or attach a song" }, 400);
		const user = c.get("user");
		if (hitRate(sentPost, user.id, POST_GAP_MS, POST_PER_MINUTE)) return c.json({ error: "You're posting too fast — wait a few seconds" }, 429);
		const pool = c.get("pool");
		const { isAdmin } = await userMeta(pool, user);
		const { rows: ins } = await pool.query<{ id: string }>(
			"insert into fracital_social_posts (user_id, tag, body, song) values ($1, $2, $3, $4) returning id",
			[user.id, parsed.data.tag, text, attached ? JSON.stringify(attached) : null],
		);
		const { rows } = await pool.query<PostRow>(`${POST_SELECT} where p.id = $2`, [user.id, ins[0].id]);
		return c.json({ post: postJson(rows[0], user.id, isAdmin) }, 201);
	});

	app.delete("/api/me/social/posts/:id", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request" }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		const { isAdmin } = await userMeta(pool, user);
		const { rowCount } = isAdmin
			? await pool.query("delete from fracital_social_posts where id = $1", [id])
			: await pool.query("delete from fracital_social_posts where id = $1 and user_id = $2", [id, user.id]);
		return rowCount ? c.json({ ok: true }) : c.json({ error: "Post not found" }, 404);
	});

	app.post("/api/me/social/posts/:id/like", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request" }, 400);
		const pool = c.get("pool");
		await pool.query("insert into fracital_social_post_likes (post_id, user_id) select id, $2 from fracital_social_posts where id = $1 on conflict do nothing", [id, c.get("user").id]);
		const { rows } = await pool.query<{ n: string }>("select count(*) as n from fracital_social_post_likes where post_id = $1", [id]);
		return c.json({ ok: true, likes: Number(rows[0]?.n ?? 0), liked: true });
	});

	app.delete("/api/me/social/posts/:id/like", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request" }, 400);
		const pool = c.get("pool");
		await pool.query("delete from fracital_social_post_likes where post_id = $1 and user_id = $2", [id, c.get("user").id]);
		const { rows } = await pool.query<{ n: string }>("select count(*) as n from fracital_social_post_likes where post_id = $1", [id]);
		return c.json({ ok: true, likes: Number(rows[0]?.n ?? 0), liked: false });
	});

	app.get("/api/me/social/posts/:id/replies", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request" }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		const { isAdmin } = await userMeta(pool, user);
		try {
			const { rows } = await pool.query<ReplyRow>(`${REPLY_SELECT} where rp.post_id = $1 order by rp.created_at asc, rp.id asc limit 100`, [id]);
			return c.json({ replies: rows.map(r => replyJson(r, user.id, isAdmin)) });
		} catch (err) {
			if (isReadOnlySchemaMismatch(err)) return c.json({ replies: [] });
			throw err;
		}
	});

	app.post("/api/me/social/posts/:id/replies", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request" }, 400);
		const parsed = z.object({ body: z.string().trim().min(1).max(REPLY_MAX) }).safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: `Replies are 1 to ${REPLY_MAX} characters` }, 400);
		const user = c.get("user");
		if (hitRate(sentMsg, user.id, RATE_GAP_MS, RATE_PER_MINUTE)) return c.json({ error: "You're replying too fast" }, 429);
		const pool = c.get("pool");
		const { isAdmin } = await userMeta(pool, user);
		const { rows: ins } = await pool.query<{ id: string }>(
			"insert into fracital_social_post_replies (post_id, user_id, body) select id, $2, $3 from fracital_social_posts where id = $1 returning id",
			[id, user.id, parsed.data.body],
		);
		if (!ins.length) return c.json({ error: "Post not found" }, 404);
		const { rows } = await pool.query<ReplyRow>(`${REPLY_SELECT} where rp.id = $1`, [ins[0].id]);
		return c.json({ reply: replyJson(rows[0], user.id, isAdmin) }, 201);
	});

	app.delete("/api/me/social/posts/:id/replies/:replyId", async c => {
		const replyId = parseId(c.req.param("replyId"));
		if (!replyId) return c.json({ error: "Invalid request" }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		const { isAdmin } = await userMeta(pool, user);
		const { rowCount } = isAdmin
			? await pool.query("delete from fracital_social_post_replies where id = $1", [replyId])
			: await pool.query("delete from fracital_social_post_replies where id = $1 and user_id = $2", [replyId, user.id]);
		return rowCount ? c.json({ ok: true }) : c.json({ error: "Reply not found" }, 404);
	});

	// --- Direct Messages (7d free, up to 30d Premium) ---

	app.get("/api/me/social/dms", async c => {
		const user = c.get("user");
		const pool = c.get("pool");
		const ret = await effectiveDmRetention(pool, user.id);
		try {
			const { rows } = await pool.query<{
				peer_id: string;
				name: string;
				image: string | null;
				username: string | null;
				streak: number;
				last_body: string;
				last_has_song: boolean;
				last_at: Date;
				last_mine: boolean;
				unread: string;
			}>(
				`with active as (
					select d.*,
						case when d.sender_id = $1 then d.recipient_id else d.sender_id end as peer_id
					from fracital_social_dms d
					where d.expires_at > now() and (d.sender_id = $1 or d.recipient_id = $1)
				),
				latest as (
					select distinct on (peer_id) peer_id, body as last_body, (song is not null) as last_has_song, created_at as last_at, (sender_id = $1) as last_mine
					from active
					order by peer_id, created_at desc, id desc
				),
				unreads as (
					select sender_id as peer_id, count(*) as unread
					from active
					where recipient_id = $1 and read_at is null
					group by sender_id
				)
				select l.peer_id, u.name, u.image, um.username, ${liveStreakSql("st")} streak,
					l.last_body, l.last_has_song, l.last_at, l.last_mine, coalesce(ur.unread, 0) as unread
				from latest l
				join "user" u on u.id = l.peer_id
				left join fracital_user_meta um on um.user_id = l.peer_id
				left join fracital_streaks st on st.user_id = l.peer_id
				left join unreads ur on ur.peer_id = l.peer_id
				where um.banned_at is null
				order by l.last_at desc
				limit 60`,
				[user.id],
			);
			return c.json({
				threads: rows.map(r => ({
					peer: { id: r.peer_id, name: r.name, image: r.image, username: r.username, streak: r.streak },
					lastBody: r.last_body,
					lastHasSong: !!r.last_has_song,
					lastAt: r.last_at.toISOString(),
					lastMine: !!r.last_mine,
					unread: Number(r.unread ?? 0),
				})),
				...ret,
			});
		} catch (err) {
			if (isReadOnlySchemaMismatch(err)) return c.json({ threads: [], ...ret });
			throw err;
		}
	});

	app.put("/api/me/social/dms/retention", async c => {
		const parsed = z.object({ days: z.union([z.literal(7), z.literal(14), z.literal(30)]) }).safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: "Retention must be 7, 14, or 30 days" }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		const ret = await effectiveDmRetention(pool, user.id);
		if (parsed.data.days > DM_FREE_DAYS && !ret.premium) {
			return c.json({ error: "Premium is required to keep DMs longer than 7 days" }, 403);
		}
		await pool.query(
			"insert into fracital_social_dm_prefs (user_id, retention_days) values ($1, $2) on conflict (user_id) do update set retention_days = $2",
			[user.id, parsed.data.days],
		);
		return c.json({ ok: true, retentionDays: parsed.data.days, maxRetentionDays: ret.maxRetentionDays, premium: ret.premium });
	});

	app.get("/api/me/social/dms/:peerId", async c => {
		const peerId = c.req.param("peerId");
		const user = c.get("user");
		if (!peerId || peerId === user.id) return c.json({ error: "Invalid conversation" }, 400);
		const pool = c.get("pool");
		const { rows: peerRows } = await pool.query<{ id: string; name: string; image: string | null; username: string | null; streak: number; banned: boolean }>(
			`select u.id, u.name, u.image, um.username, ${liveStreakSql("st")} streak, (um.banned_at is not null) banned
			 from "user" u
			 left join fracital_user_meta um on um.user_id = u.id
			 left join fracital_streaks st on st.user_id = u.id
			 where u.id = $1`,
			[peerId],
		);
		const peer = peerRows[0];
		if (!peer || peer.banned) return c.json({ error: "User not found" }, 404);

		// Mark incoming unread messages as read.
		if (!isReadOnlyDb()) {
			await pool.query("update fracital_social_dms set read_at = now() where sender_id = $1 and recipient_id = $2 and read_at is null and expires_at > now()", [peerId, user.id]);
		}

		const after = Number(c.req.query("after"));
		const [myRet, peerRet, { rows }] = await Promise.all([
			effectiveDmRetention(pool, user.id),
			effectiveDmRetention(pool, peerId),
			(Number.isSafeInteger(after) && after > 0
				? pool.query<DmRow>(
						`${DM_SELECT}
						 where d.expires_at > now() and d.id > $3 and ((d.sender_id = $1 and d.recipient_id = $2) or (d.sender_id = $2 and d.recipient_id = $1))
						 order by d.id asc limit ${DM_PAGE}`,
						[user.id, peerId, after],
					)
				: pool
						.query<DmRow>(
							`${DM_SELECT}
							 where d.expires_at > now() and ((d.sender_id = $1 and d.recipient_id = $2) or (d.sender_id = $2 and d.recipient_id = $1))
							 order by d.id desc limit ${DM_PAGE}`,
							[user.id, peerId],
						)
						.then(r => ({ rows: r.rows.reverse() }))
			).catch(err => {
				if (isReadOnlySchemaMismatch(err)) return { rows: [] as DmRow[] };
				throw err;
			}),
		]);

		return c.json({
			peer: { id: peer.id, name: peer.name, image: peer.image, username: peer.username, streak: peer.streak },
			messages: rows.map(r => dmJson(r, user.id)),
			retentionDays: Math.max(myRet.retentionDays, peerRet.retentionDays),
			myRetentionDays: myRet.retentionDays,
			maxRetentionDays: myRet.maxRetentionDays,
			premium: myRet.premium,
		});
	});

	app.post("/api/me/social/dms/:peerId", async c => {
		const peerId = c.req.param("peerId");
		const user = c.get("user");
		if (!peerId || peerId === user.id) return c.json({ error: "You cannot message yourself" }, 400);
		const parsed = z
			.object({
				body: z.string().max(DM_MAX).default(""),
				song: song.nullable().optional(),
			})
			.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: `Messages are 1 to ${DM_MAX} characters` }, 400);
		const text = parsed.data.body.trim();
		const attached = parsed.data.song ?? null;
		if (!text && !attached) return c.json({ error: "Write a message or attach a song" }, 400);
		if (hitRate(sentMsg, user.id, RATE_GAP_MS, RATE_PER_MINUTE)) return c.json({ error: "You're sending messages too fast" }, 429);

		const pool = c.get("pool");
		const { rows: target } = await pool.query<{ id: string; banned: boolean }>(
			`select u.id, (um.banned_at is not null) banned from "user" u left join fracital_user_meta um on um.user_id = u.id where u.id = $1`,
			[peerId],
		);
		if (!target[0] || target[0].banned) return c.json({ error: "User not found" }, 404);

		const [myRet, peerRet] = await Promise.all([effectiveDmRetention(pool, user.id), effectiveDmRetention(pool, peerId)]);
		const days = Math.max(myRet.retentionDays, peerRet.retentionDays);

		const { rows } = await pool.query<DmRow>(
			`insert into fracital_social_dms (sender_id, recipient_id, body, song, expires_at)
			 values ($1, $2, $3, $4, now() + ($5 || ' days')::interval)
			 returning id, sender_id, recipient_id, body, song, created_at, edited_at, expires_at, read_at, '[]'::json as reactions`,
			[user.id, peerId, text, attached ? JSON.stringify(attached) : null, String(days)],
		);
		return c.json({ message: dmJson(rows[0], user.id), retentionDays: days }, 201);
	});

	app.patch("/api/me/social/dms/:id", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request" }, 400);
		const parsed = z.object({ body: z.string().trim().min(1).max(DM_MAX) }).safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: `Messages are 1 to ${DM_MAX} characters` }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		const { rowCount } = await pool.query("update fracital_social_dms set body = $3, edited_at = now() where id = $1 and sender_id = $2 and expires_at > now()", [id, user.id, parsed.data.body]);
		if (!rowCount) return c.json({ error: "You can only edit your own messages" }, 403);
		const { rows } = await pool.query<DmRow>(`${DM_SELECT} where d.id = $2`, [user.id, id]);
		return c.json({ message: dmJson(rows[0], user.id) });
	});

	app.post("/api/me/social/dms/:id/reactions", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request" }, 400);
		const parsed = emojiInput.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: "Invalid emoji" }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		const { rows: dmCheck } = await pool.query<{ id: string }>(
			"select id from fracital_social_dms where id = $1 and expires_at > now() and (sender_id = $2 or recipient_id = $2)",
			[id, user.id],
		);
		if (!dmCheck.length) return c.json({ error: "Message not found" }, 404);
		const { rowCount: deleted } = await pool.query("delete from fracital_social_dm_reactions where dm_id = $1 and user_id = $2 and emoji = $3", [id, user.id, parsed.data.emoji]);
		if (!deleted) {
			await pool.query("insert into fracital_social_dm_reactions (dm_id, user_id, emoji) values ($1, $2, $3) on conflict do nothing", [id, user.id, parsed.data.emoji]);
		}
		const { rows } = await pool.query<{ reactions: ReactionRow[] }>(`select ${DM_REACTIONS_SQL} as reactions from fracital_social_dms d where d.id = $2`, [user.id, id]);
		return c.json({ reactions: rows[0]?.reactions ?? [] });
	});

	app.delete("/api/me/social/dms/:id", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request" }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		const { isAdmin } = await userMeta(pool, user);
		const { rowCount } = isAdmin
			? await pool.query("delete from fracital_social_dms where id = $1", [id])
			: await pool.query("delete from fracital_social_dms where id = $1 and sender_id = $2", [id, user.id]);
		return rowCount ? c.json({ ok: true }) : c.json({ error: "Message not found" }, 404);
	});

	// --- People & Streaks Directory ---

	app.get("/api/me/social/people", async c => {
		const user = c.get("user");
		const pool = c.get("pool");
		const q = (c.req.query("q") ?? "").trim().slice(0, 80);
		const params: unknown[] = [user.id];
		let searchClause = "";
		if (q) {
			params.push(`%${q}%`);
			searchClause = `and (u.name ilike $2 or um.username ilike $2)`;
		}
		const { rows } = await pool.query<{
			id: string;
			name: string;
			image: string | null;
			username: string | null;
			streak: number;
			bio: string | null;
			followers: string;
			followed: boolean;
			listening_song: SongData | null;
		}>(
			`select u.id, u.name, u.image, um.username, ${liveStreakSql("st")} streak,
				case when coalesce(pr.private, false) and u.id <> $1 then '' else coalesce(pr.bio, '') end as bio,
				(select count(*) from fracital_user_follows f where f.followee_id = u.id) as followers,
				exists (select 1 from fracital_user_follows f where f.follower_id = $1 and f.followee_id = u.id) as followed,
				case when s.share and s.song is not null and s.updated_at > now() - interval '${STATUS_FRESH_MINUTES} minutes' then s.song else null end as listening_song
			 from "user" u
			 left join fracital_user_meta um on um.user_id = u.id
			 left join fracital_profiles pr on pr.user_id = u.id
			 left join fracital_streaks st on st.user_id = u.id
			 left join fracital_social_status s on s.user_id = u.id
			 where um.banned_at is null
			   and (coalesce(pr.private, false) = false or u.id = $1)
			   ${searchClause}
			 order by (case when s.share and s.song is not null and s.updated_at > now() - interval '${STATUS_FRESH_MINUTES} minutes' then 0 else 1 end),
				${liveStreakSql("st")} desc,
				followers desc,
				u."createdAt" desc
			 limit 60`,
			params,
		);
		return c.json({
			people: rows.map(r => ({
				user: { id: r.id, name: r.name, image: r.image, username: r.username, streak: r.streak },
				bio: r.bio ?? "",
				followers: Number(r.followers ?? 0),
				followed: !!r.followed,
				listening: r.listening_song ?? null,
			})),
		});
	});

	// --- Live Lounge Chat (clears daily after 24h) ---

	// The newest page from the last 24 hours, or (with ?after=) what came after the last message the page has.
	app.get("/api/me/social/messages", async c => {
		const user = c.get("user");
		const pool = c.get("pool");
		const after = Number(c.req.query("after"));
		const fresh = `m.created_at > now() - interval '${LOUNGE_TTL_HOURS} hours'`;
		try {
			const { rows } =
				Number.isSafeInteger(after) && after > 0
					? await pool.query<MessageRow>(`${MESSAGE_SELECT} where ${fresh} and m.id > $2 order by m.id asc limit ${PAGE}`, [user.id, after])
					: await pool.query<MessageRow>(`${MESSAGE_SELECT} where ${fresh} order by m.id desc limit ${PAGE}`, [user.id]).then(r => ({ rows: r.rows.reverse() }));
			return c.json({ messages: rows.map(messageJson), ttlHours: LOUNGE_TTL_HOURS });
		} catch (err) {
			if (!isReadOnlySchemaMismatch(err)) throw err;
			const legacySelect = `select m.id, m.body, null::jsonb as song, m.created_at, null::timestamptz as edited_at, '[]'::json as reactions, m.user_id, u.name, u.image, um.username, ${liveStreakSql("st")} streak
				from fracital_social_messages m
				join "user" u on u.id = m.user_id
				left join fracital_user_meta um on um.user_id = m.user_id
				left join fracital_streaks st on st.user_id = m.user_id`;
			const { rows } =
				Number.isSafeInteger(after) && after > 0
					? await pool.query<MessageRow>(`${legacySelect} where ${fresh} and m.id > $1 order by m.id asc limit ${PAGE}`, [after])
					: await pool.query<MessageRow>(`${legacySelect} where ${fresh} order by m.id desc limit ${PAGE}`).then(r => ({ rows: r.rows.reverse() }));
			return c.json({ messages: rows.map(messageJson), ttlHours: LOUNGE_TTL_HOURS });
		}
	});

	app.post("/api/me/social/messages", async c => {
		const parsed = z
			.object({
				body: z.string().max(MESSAGE_MAX).default(""),
				song: song.nullable().optional(),
			})
			.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: `Messages are 1 to ${MESSAGE_MAX} characters` }, 400);
		const text = parsed.data.body.trim();
		const attached = parsed.data.song ?? null;
		if (!text && !attached) return c.json({ error: `Messages are 1 to ${MESSAGE_MAX} characters` }, 400);
		const user = c.get("user");
		if (hitRate(sentMsg, user.id, RATE_GAP_MS, RATE_PER_MINUTE)) return c.json({ error: "You're sending messages too fast" }, 429);
		const pool = c.get("pool");
		const { rows } = await pool.query<{ id: string }>("insert into fracital_social_messages (user_id, body, song) values ($1, $2, $3) returning id", [user.id, text, attached ? JSON.stringify(attached) : null]);
		const { rows: full } = await pool.query<MessageRow>(`${MESSAGE_SELECT} where m.id = $2`, [user.id, rows[0].id]);
		return c.json({ message: messageJson(full[0]) });
	});

	app.patch("/api/me/social/messages/:id", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request" }, 400);
		const parsed = z.object({ body: z.string().trim().min(1).max(MESSAGE_MAX) }).safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: `Messages are 1 to ${MESSAGE_MAX} characters` }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		const { rowCount } = await pool.query(`update fracital_social_messages set body = $3, edited_at = now() where id = $1 and user_id = $2 and created_at > now() - interval '${LOUNGE_TTL_HOURS} hours'`, [
			id,
			user.id,
			parsed.data.body,
		]);
		if (!rowCount) return c.json({ error: "You can only edit your own messages" }, 403);
		const { rows } = await pool.query<MessageRow>(`${MESSAGE_SELECT} where m.id = $2`, [user.id, id]);
		return c.json({ message: messageJson(rows[0]) });
	});

	app.post("/api/me/social/messages/:id/reactions", async c => {
		const id = parseId(c.req.param("id"));
		if (!id) return c.json({ error: "Invalid request" }, 400);
		const parsed = emojiInput.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: "Invalid emoji" }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		const { rows: check } = await pool.query<{ id: string }>(`select id from fracital_social_messages where id = $1 and created_at > now() - interval '${LOUNGE_TTL_HOURS} hours'`, [id]);
		if (!check.length) return c.json({ error: "Message not found" }, 404);
		const { rowCount: deleted } = await pool.query("delete from fracital_social_message_reactions where message_id = $1 and user_id = $2 and emoji = $3", [id, user.id, parsed.data.emoji]);
		if (!deleted) {
			await pool.query("insert into fracital_social_message_reactions (message_id, user_id, emoji) values ($1, $2, $3) on conflict do nothing", [id, user.id, parsed.data.emoji]);
		}
		const { rows } = await pool.query<{ reactions: ReactionRow[] }>(`select ${MESSAGE_REACTIONS_SQL} as reactions from fracital_social_messages m where m.id = $2`, [user.id, id]);
		return c.json({ reactions: rows[0]?.reactions ?? [] });
	});

	// Your own message, or any message for an admin.
	app.delete("/api/me/social/messages/:id", async c => {
		const id = Number(c.req.param("id"));
		if (!Number.isSafeInteger(id)) return c.json({ error: "Invalid request" }, 400);
		const user = c.get("user");
		const pool = c.get("pool");
		const { isAdmin } = await userMeta(pool, user);
		const { rowCount } = isAdmin ? await pool.query("delete from fracital_social_messages where id = $1", [id]) : await pool.query("delete from fracital_social_messages where id = $1 and user_id = $2", [id, user.id]);
		return rowCount ? c.json({ ok: true }) : c.json({ error: "Message not found" }, 404);
	});

	// --- Listening Now Status ---

	app.get("/api/me/social/listening", async c => {
		const { rows } = await c.get("pool").query<{ user_id: string; name: string; image: string | null; username: string | null; streak: number; song: SongData; updated_at: Date }>(
			`select s.user_id, u.name, u.image, um.username, ${liveStreakSql("st")} streak, s.song, s.updated_at
			 from fracital_social_status s join "user" u on u.id = s.user_id left join fracital_user_meta um on um.user_id = s.user_id left join fracital_streaks st on st.user_id = s.user_id
			 where s.share and s.song is not null and s.updated_at > now() - interval '${STATUS_FRESH_MINUTES} minutes'
			 order by s.updated_at desc limit 50`,
		);
		return c.json({ listening: rows.map(r => ({ user: { id: r.user_id, name: r.name, image: r.image, username: r.username, streak: r.streak }, song: r.song, at: r.updated_at.toISOString() })) });
	});

	app.get("/api/me/social/share", async c => {
		const { rows } = await c.get("pool").query<{ share: boolean }>("select share from fracital_social_status where user_id = $1", [c.get("user").id]);
		return c.json({ share: !!rows[0]?.share });
	});

	app.put("/api/me/social/share", async c => {
		const body = z.object({ share: z.boolean() }).safeParse(await c.req.json().catch(() => null));
		if (!body.success) return c.json({ error: "Invalid request" }, 400);
		await c
			.get("pool")
			.query("insert into fracital_social_status (user_id, share, song, updated_at) values ($1, $2, null, now()) on conflict (user_id) do update set share = $2, song = case when $2 then fracital_social_status.song else null end, updated_at = now()", [
				c.get("user").id,
				body.data.share,
			]);
		return c.json({ share: body.data.share });
	});

	// What's playing now (null when it stopped); kept only for accounts that share it.
	app.post("/api/me/social/status", async c => {
		const body = z.object({ song: song.nullable() }).safeParse(await c.req.json().catch(() => null));
		if (!body.success) return c.json({ error: "Invalid request" }, 400);
		await c.get("pool").query("update fracital_social_status set song = $2, updated_at = now() where user_id = $1 and share", [c.get("user").id, body.data.song ? JSON.stringify(body.data.song) : null]);
		return c.json({ ok: true });
	});
}
