/**
 * Active streaks and the multi-campaign Promo Creator:
 * - Streaks: days in a row a signed-in account used the site for a while (ACTIVE_SECONDS with the app
 *   visible, counted from the client's heartbeat). Follows a school week (weekends never break a streak).
 * - Promos: admins create campaigns in about:admin with time windows, slot caps (or unlimited),
 *   stackable triggers (streak days, active minutes, user actions like songs/games/comments/store/links,
 *   or timed check-in/signup drops), and rewards (time-limited Premium, Profile Badge, or Custom Prize
 *   like Robux/Nitro with winner claim contact & admin fulfillment tracking).
 */
import { randomBytes, randomInt } from "node:crypto";
import type { Hono } from "hono";
import type { Pool, PoolClient } from "pg";
import * as z from "zod";
import { describeReward, describeRuleList, describeTrigger, type PromoActionKind, type PromoMatchLogic, type PromoMode, type PromoRewardType, type PromoStatus, type PromoTrigger, type PublicPromoSummary, type UserPromoState, type UserPromoTriggerProgress } from "../libs/promo-shared.ts";
import type { Env } from "./accounts.ts";
import { recordActivity, SITE_TZ } from "./activity.ts";
import { isReadOnlySchemaMismatch } from "./db-connect.ts";

/** Every account's day ends at midnight here, so streaks & promos share one clock. */
const STREAK_TZ = SITE_TZ;
/** Time with the app visible that makes a day count. */
const ACTIVE_SECONDS = 600;
/** What one heartbeat is worth; the client sends one a minute while the app is visible. */
const PING_CREDIT_S = 60;
/** Heartbeats closer than this (a second tab, a reload) earn nothing. */
const PING_MIN_GAP_S = 50;
/** A gap longer than this means the app was closed or hidden: the next heartbeat starts timing again. */
const PING_MAX_GAP_S = 180;
const PROMO_ID = "streak-week";
/** A "week" is a school week: five days. */
const PROMO_DEFAULTS = { slots: 20, days: 5, rewardDays: 30 };

const TODAY = `(now() at time zone '${STREAK_TZ}')::date`;
/**
 * The last day before `day` that a streak must have reached to still be alive: the day before, except that the
 * weekend is skipped (Friday for Saturday, Sunday and Monday). isodow: Monday 1 … Sunday 7.
 */
const prevSchoolDaySql = (day: string) => `(${day} - case extract(isodow from ${day}) when 1 then 3 when 7 then 2 else 1 end)`;

/** An account's current streak in SQL, 0 once it's broken (no counted day today or since the last school day). */
export const liveStreakSql = (alias: string) => `coalesce(case when ${alias}.last_day >= ${prevSchoolDaySql(TODAY)} then ${alias}.current end, 0)`;

const triggerSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("streak"), days: z.number().int().min(1).max(365) }),
	z.object({ type: z.literal("time"), minutes: z.number().int().min(1).max(100_000) }),
	z.object({
		type: z.literal("action"),
		action: z.enum(["songs_played", "games_played", "comments_posted", "store_published", "account_linked"]),
		target: z.number().int().min(1).max(100_000),
	}),
	z.object({ type: z.literal("drop"), claimMode: z.enum(["checkin", "signup"]) }),
]);

const hexColor = z
	.string()
	.trim()
	.regex(/^#[0-9a-fA-F]{6}$/);

const isoOrNull = z
	.string()
	.trim()
	.nullable()
	.optional()
	.transform(v => {
		if (!v) return null;
		const d = new Date(v);
		return Number.isNaN(d.getTime()) ? null : d.toISOString();
	});

const campaignInputSchema = z.object({
	title: z.string().trim().min(1).max(120),
	subtitle: z.string().trim().max(320).default(""),
	accent: hexColor.default("#fb74fe"),
	mode: z.enum(["instant", "raffle"]).default("instant"),
	status: z.enum(["draft", "scheduled", "running", "ended"]).optional(),
	startsAt: isoOrNull,
	endsAt: isoOrNull,
	slots: z.number().int().min(1).max(100_000).default(20),
	unlimitedSlots: z.boolean().default(false),
	matchLogic: z.enum(["all", "any"]).default("all"),
	triggers: z.array(triggerSchema).min(1).max(8),
	rewardType: z.enum(["premium", "badge", "custom"]).default("premium"),
	rewardDays: z.number().int().min(1).max(3650).default(30),
	badgeTitle: z.string().trim().max(60).nullable().optional(),
	badgeColor: hexColor.nullable().optional(),
	customTitle: z.string().trim().max(120).nullable().optional(),
	customInstructions: z.string().trim().max(320).nullable().optional(),
	showOnHome: z.boolean().default(true),
});

/** Unbiased Fisher-Yates partial sample without replacement using crypto.randomInt by default. */
export function pickRandomItems<T>(items: readonly T[], count: number, randInt: (max: number) => number = max => randomInt(0, max)): T[] {
	const n = Math.min(Math.max(0, Math.floor(count)), items.length);
	if (n === 0) return [];
	const pool = [...items];
	for (let i = 0; i < n; i++) {
		const j = i + randInt(pool.length - i);
		[pool[i], pool[j]] = [pool[j], pool[i]];
	}
	return pool.slice(0, n);
}

/** True when a user can satisfy this promo right now by clicking Claim / Enter. */
export function canManuallyClaimPromo(items: readonly UserPromoTriggerProgress[], matchLogic: PromoMatchLogic): boolean {
	if (!items.length) return false;
	const metOnClick = (i: UserPromoTriggerProgress) => i.met || (i.trigger.type === "drop" && i.trigger.claimMode === "checkin");
	return matchLogic === "any" ? items.some(metOnClick) : items.every(metOnClick);
}

export async function migrateStreaks(pool: Pool) {
	await pool.query(`create table if not exists fracital_streaks (
		user_id text primary key references "user"(id) on delete cascade,
		current int not null default 0,
		best int not null default 0,
		last_day date,
		today date,
		today_seconds int not null default 0,
		last_ping_at timestamptz
	)`);
	await pool.query(`create table if not exists fracital_promos (
		id text primary key,
		starts_at timestamptz,
		ends_at timestamptz,
		filled boolean not null default false,
		slots int not null,
		days int not null,
		reward_days int not null,
		active boolean not null default false
	)`);
	await pool.query(`
		alter table fracital_promos add column if not exists title text not null default 'Streak promo';
		alter table fracital_promos add column if not exists subtitle text not null default '';
		alter table fracital_promos add column if not exists accent text not null default '#fb74fe';
		alter table fracital_promos add column if not exists status text not null default 'draft';
		alter table fracital_promos add column if not exists unlimited_slots boolean not null default false;
		alter table fracital_promos add column if not exists match_logic text not null default 'all';
		alter table fracital_promos add column if not exists triggers jsonb not null default '[]'::jsonb;
		alter table fracital_promos add column if not exists reward_type text not null default 'premium';
		alter table fracital_promos add column if not exists badge_title text;
		alter table fracital_promos add column if not exists badge_color text;
		alter table fracital_promos add column if not exists custom_title text;
		alter table fracital_promos add column if not exists custom_instructions text;
		alter table fracital_promos add column if not exists show_on_home boolean not null default true;
		alter table fracital_promos add column if not exists mode text not null default 'instant';
		alter table fracital_promos add column if not exists created_at timestamptz not null default now();
		alter table fracital_promos add column if not exists updated_at timestamptz not null default now();
	`);
	// Backfill legacy streak-week rows that predate the multi-promo columns.
	await pool.query(`
		update fracital_promos
		set triggers = jsonb_build_array(jsonb_build_object('type', 'streak', 'days', greatest(1, days))),
			status = case when active then 'running' when filled or ends_at is not null then 'ended' else 'draft' end
		where jsonb_typeof(triggers) <> 'array' or jsonb_array_length(triggers) = 0
	`);
	await pool.query(`create table if not exists fracital_promo_winners (
		promo_id text not null references fracital_promos(id) on delete cascade,
		user_id text not null references "user"(id) on delete cascade,
		rank int not null,
		won_at timestamptz not null default now(),
		primary key (promo_id, user_id),
		-- Deferred: renumbering ranks after a revoke briefly repeats one.
		unique (promo_id, rank) deferrable initially deferred
	)`);
	await pool.query(`
		alter table fracital_promo_winners add column if not exists fulfilled boolean not null default true;
		alter table fracital_promo_winners add column if not exists fulfilled_at timestamptz;
		alter table fracital_promo_winners add column if not exists fulfillment_note text;
		alter table fracital_promo_winners add column if not exists claim_contact text;
		alter table fracital_promo_winners add column if not exists progress_summary text;
	`);
	await pool.query(`create table if not exists fracital_promo_entries (
		promo_id text not null references fracital_promos(id) on delete cascade,
		user_id text not null references "user"(id) on delete cascade,
		entered_at timestamptz not null default now(),
		progress_summary text,
		primary key (promo_id, user_id)
	)`);
	await pool.query(`create table if not exists fracital_promo_progress (
		promo_id text not null references fracital_promos(id) on delete cascade,
		user_id text not null references "user"(id) on delete cascade,
		active_seconds int not null default 0,
		updated_at timestamptz not null default now(),
		primary key (promo_id, user_id)
	)`);
	await pool.query(`create table if not exists fracital_user_badges (
		user_id text not null references "user"(id) on delete cascade,
		promo_id text not null references fracital_promos(id) on delete cascade,
		title text not null,
		color text not null default '#38bdf8',
		awarded_at timestamptz not null default now(),
		primary key (user_id, promo_id)
	)`);
}

type PromoRow = {
	id: string;
	title: string;
	subtitle: string;
	accent: string;
	mode?: PromoMode;
	status: PromoStatus;
	active: boolean;
	filled: boolean;
	starts_at: Date | null;
	ends_at: Date | null;
	slots: number;
	days: number;
	reward_days: number;
	unlimited_slots: boolean;
	match_logic: PromoMatchLogic;
	triggers: PromoTrigger[];
	reward_type: PromoRewardType;
	badge_title: string | null;
	badge_color: string | null;
	custom_title: string | null;
	custom_instructions: string | null;
	show_on_home: boolean;
	entry_count?: number;
	winner_count?: number;
	pending_fulfillment?: number;
	created_at: Date;
	updated_at: Date;
};

const normalizeMode = (raw: unknown): PromoMode => (raw === "raffle" ? "raffle" : "instant");

type LegacyPromoRow = {
	id: string;
	starts_at: Date | null;
	ends_at: Date | null;
	filled: boolean;
	slots: number;
	days: number;
	reward_days: number;
	active: boolean;
	winner_count?: number;
};

const legacyPromoToRow = (r: LegacyPromoRow): PromoRow => {
	const fallbackDate = r.starts_at ?? r.ends_at ?? new Date(0);
	return {
		id: r.id,
		title: r.id === PROMO_ID ? "Streak promo" : r.id,
		subtitle: "",
		accent: "#fb74fe",
		mode: "instant",
		status: r.active ? "running" : r.filled || r.ends_at ? "ended" : "draft",
		active: r.active,
		filled: r.filled,
		starts_at: r.starts_at,
		ends_at: r.ends_at,
		slots: r.slots,
		days: r.days,
		reward_days: r.reward_days,
		unlimited_slots: false,
		match_logic: "all",
		triggers: [{ type: "streak", days: Math.max(1, r.days || PROMO_DEFAULTS.days) }],
		reward_type: "premium",
		badge_title: null,
		badge_color: null,
		custom_title: null,
		custom_instructions: null,
		show_on_home: true,
		entry_count: 0,
		winner_count: r.winner_count ?? 0,
		pending_fulfillment: 0,
		created_at: fallbackDate,
		updated_at: fallbackDate,
	};
};

const normalizeTriggers = (raw: unknown, fallbackDays: number): PromoTrigger[] => {
	if (Array.isArray(raw) && raw.length) return raw as PromoTrigger[];
	return [{ type: "streak", days: Math.max(1, fallbackDays || PROMO_DEFAULTS.days) }];
};

const isPromoLive = (p: PromoRow, nowMs = Date.now()) => {
	if (p.filled) return false;
	if (p.ends_at && p.ends_at.getTime() <= nowMs) return false;
	if (p.status === "running" || p.active) return !p.starts_at || p.starts_at.getTime() <= nowMs;
	if (p.status === "scheduled" && p.starts_at && p.starts_at.getTime() <= nowMs) return true;
	return false;
};

const effectiveStatus = (p: PromoRow, nowMs = Date.now()): PromoStatus => {
	if (p.filled || (p.ends_at && p.ends_at.getTime() <= nowMs)) return "ended";
	if (p.status === "scheduled" && p.starts_at && p.starts_at.getTime() <= nowMs) return "running";
	if (p.status === "running" || p.active) return "running";
	if (p.status === "scheduled") return "scheduled";
	if (p.status === "ended") return "ended";
	return "draft";
};

const promoToAdminJson = (p: PromoRow) => {
	const triggers = normalizeTriggers(p.triggers, p.days);
	const mode = normalizeMode(p.mode);
	const status = effectiveStatus(p);
	return {
		id: p.id,
		title: p.title || "Streak promo",
		subtitle: p.subtitle || "",
		accent: p.accent || "#fb74fe",
		mode,
		status,
		active: status === "running",
		filled: p.filled,
		startsAt: p.starts_at?.toISOString() ?? null,
		endsAt: p.ends_at?.toISOString() ?? null,
		slots: p.slots,
		unlimitedSlots: mode === "raffle" ? false : p.unlimited_slots,
		matchLogic: p.match_logic === "any" ? ("any" as const) : ("all" as const),
		triggers,
		rewardType: p.reward_type || "premium",
		rewardDays: p.reward_days,
		badgeTitle: p.badge_title,
		badgeColor: p.badge_color,
		customTitle: p.custom_title,
		customInstructions: p.custom_instructions,
		showOnHome: p.show_on_home,
		entryCount: p.entry_count ?? 0,
		winnerCount: p.winner_count ?? 0,
		pendingFulfillment: p.pending_fulfillment ?? 0,
		createdAt: p.created_at.toISOString(),
		updatedAt: p.updated_at.toISOString(),
	};
};

const promoToPublicSummary = (p: PromoRow, winners: number): PublicPromoSummary => {
	const triggers = normalizeTriggers(p.triggers, p.days);
	const mode = normalizeMode(p.mode);
	const streakTrig = triggers.find((t): t is { type: "streak"; days: number } => t.type === "streak");
	const unlimited = mode === "raffle" ? false : p.unlimited_slots;
	const slotsLeft = unlimited ? null : Math.max(0, p.slots - winners);
	const rewardLabel = describeReward({
		rewardType: p.reward_type || "premium",
		rewardDays: p.reward_days,
		badgeTitle: p.badge_title,
		customTitle: p.custom_title,
	});
	return {
		id: p.id,
		runKey: `${p.id}:${p.starts_at?.getTime() ?? p.updated_at.getTime()}`,
		title: p.title || "Streak promo",
		subtitle: p.subtitle || "",
		accent: p.accent || "#fb74fe",
		mode,
		rewardType: p.reward_type || "premium",
		rewardDays: p.reward_days,
		rewardLabel,
		ruleSummary: describeRuleList(triggers, p.match_logic === "any" ? "any" : "all", mode),
		hasCheckinDrop: triggers.some(t => t.type === "drop" && t.claimMode === "checkin"),
		slots: p.slots,
		unlimitedSlots: unlimited,
		slotsLeft,
		entryCount: p.entry_count ?? 0,
		endsAt: p.ends_at?.toISOString() ?? null,
		need: streakTrig?.days ?? p.days,
	};
};

type StateRow = {
	live: number;
	best: number;
	active_today: boolean;
	today_seconds: number;
	promo_active: boolean | null;
	slots: number | null;
	days: number | null;
	reward_days: number | null;
	winners: number;
	won_at: Date | null;
	premium_until: Date | null;
	progress: number;
};

const loadState = async (db: Pool | PoolClient, userId: string) => {
	const { rows } = await db.query<StateRow>(
		`select ${liveStreakSql("s")} live, coalesce(s.best, 0) best,
			coalesce(s.last_day = d.day, false) active_today,
			case when s.today = d.day then s.today_seconds else 0 end today_seconds,
			p.active promo_active, p.slots, p.days, p.reward_days,
			(select count(*) from fracital_promo_winners pw where pw.promo_id = '${PROMO_ID}')::int winners,
			w.won_at, um.premium_until,
			-- Only days counted since the promo started: a streak from before it can't win at launch.
			case when s.last_day >= ${prevSchoolDaySql("d.day")} and p.starts_at is not null
				then greatest(0, least(s.current, s.last_day - (p.starts_at at time zone '${STREAK_TZ}')::date + 1)) else 0 end progress
		from (select ${TODAY} as day) d
		left join fracital_streaks s on s.user_id = $1
		left join fracital_promos p on p.id = '${PROMO_ID}'
		left join fracital_promo_winners w on w.promo_id = '${PROMO_ID}' and w.user_id = $1
		left join fracital_user_meta um on um.user_id = $1`,
		[userId],
	);
	return rows[0];
};

const stateJson = (r: StateRow) => ({
	current: r.live,
	best: Math.max(r.best, r.live),
	activeToday: r.active_today,
	todayMinutes: Math.floor(r.today_seconds / 60),
	goalMinutes: ACTIVE_SECONDS / 60,
	promo: r.slots
		? {
				active: !!r.promo_active,
				need: r.days ?? PROMO_DEFAULTS.days,
				progress: Math.min(r.progress, r.days ?? PROMO_DEFAULTS.days),
				slotsLeft: Math.max(0, r.slots - r.winners),
				rewardDays: r.reward_days ?? PROMO_DEFAULTS.rewardDays,
				won: !!r.won_at,
				premiumUntil: r.won_at && r.premium_until ? r.premium_until.toISOString() : null,
			}
		: null,
});

const transaction = async <T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> => {
	const db = await pool.connect();
	try {
		await db.query("begin");
		const result = await work(db);
		await db.query("commit");
		return result;
	} catch (e) {
		await db.query("rollback").catch(() => undefined);
		throw e;
	} finally {
		db.release();
	}
};

/** Credits one heartbeat; returns true if the ping credited active time. */
const creditPing = (pool: Pool, userId: string) =>
	transaction(pool, async db => {
		await db.query("insert into fracital_streaks (user_id) values ($1) on conflict do nothing", [userId]);
		const { rows } = await db.query<{ current: number; best: number; last_day: string | null; today: string | null; today_seconds: number; since: number | null; day: string; yesterday: string }>(
			`select current, best, to_char(last_day, 'YYYY-MM-DD') last_day, to_char(today, 'YYYY-MM-DD') today, today_seconds,
				extract(epoch from now() - last_ping_at)::float8 since,
				to_char(${TODAY}, 'YYYY-MM-DD') as day, to_char(${prevSchoolDaySql(TODAY)}, 'YYYY-MM-DD') as yesterday
			from fracital_streaks where user_id = $1 for update`,
			[userId],
		);
		const r = rows[0];
		if (r.since !== null && r.since < PING_MIN_GAP_S) return false;
		let seconds = r.today === r.day ? r.today_seconds : 0;
		const credited = r.since !== null && r.since <= PING_MAX_GAP_S;
		// The first heartbeat after a break only starts the clock.
		if (credited) seconds += PING_CREDIT_S;
		let { current, best, last_day } = r;
		if (seconds >= ACTIVE_SECONDS && last_day !== r.day) {
			// Alive when the last counted day is the previous school day or a weekend day after it (ISO dates sort as text).
			current = last_day !== null && last_day >= r.yesterday ? current + 1 : 1;
			best = Math.max(best, current);
			last_day = r.day;
		}
		await db.query("update fracital_streaks set today = $2::date, today_seconds = $3, last_ping_at = now(), current = $4, best = $5, last_day = $6::date where user_id = $1", [userId, r.day, Math.min(seconds, 86_400), current, best, last_day]);
		return credited;
	});

/** Evaluates a single promo's trigger rules for a user against real Postgres tables. */
async function evaluateTriggers(pool: Pool, p: PromoRow, userId: string, opts: { manualClaim?: boolean } = {}): Promise<{ items: UserPromoTriggerProgress[]; qualified: boolean; summary: string }> {
	const triggers = normalizeTriggers(p.triggers, p.days);
	const mode = normalizeMode(p.mode);
	const since = p.starts_at ?? p.created_at;
	const until = p.ends_at;

	const countAction = async (action: PromoActionKind): Promise<number> => {
		const bound = until ? [userId, since, until] : [userId, since];
		const untilAt = until ? " and at <= $3" : "";
		const untilCreated = until ? " and created_at <= $3" : "";
		switch (action) {
			case "songs_played": {
				const { rows } = await pool.query<{ n: number }>(`select count(*)::int n from music_play_events where user_id = $1 and at >= $2${untilAt}`, bound);
				return rows[0]?.n ?? 0;
			}
			case "games_played": {
				const { rows } = await pool.query<{ n: number }>(`select count(*)::int n from game_play_events where user_id = $1 and at >= $2${untilAt}`, bound);
				return rows[0]?.n ?? 0;
			}
			case "comments_posted": {
				const { rows } = await pool.query<{ n: number }>(`select count(*)::int n from fracital_comments where user_id = $1 and created_at >= $2${untilCreated}`, bound);
				return rows[0]?.n ?? 0;
			}
			case "store_published": {
				try {
					const { rows } = await pool.query<{ n: number }>(`select count(*)::int n from fracital_store_items where user_id = $1 and status = 'published' and created_at >= $2${untilCreated}`, bound);
					return rows[0]?.n ?? 0;
				} catch (err) {
					if (isReadOnlySchemaMismatch(err)) return 0;
					throw err;
				}
			}
			case "account_linked": {
				const [{ rows: acc }, { rows: lb }] = await Promise.all([
					pool.query<{ n: number }>(`select count(*)::int n from account where "userId" = $1 and "providerId" <> 'credential'`, [userId]),
					pool.query<{ n: number }>("select count(*)::int n from fracital_listenbrainz where user_id = $1 and token <> ''", [userId]),
				]);
				return (acc[0]?.n ?? 0) + (lb[0]?.n ?? 0);
			}
		}
	};

	const items: UserPromoTriggerProgress[] = [];
	for (const t of triggers) {
		if (t.type === "streak") {
			const { rows } = await pool.query<{ progress: number }>(
				`select case when s.last_day >= ${prevSchoolDaySql(TODAY)}
					then greatest(0, least(s.current, s.last_day - ($2::timestamptz at time zone '${STREAK_TZ}')::date + 1)) else 0 end::int progress
				from fracital_streaks s where s.user_id = $1`,
				[userId, since],
			);
			const current = rows[0]?.progress ?? 0;
			items.push({ trigger: t, label: describeTrigger(t, mode), current: Math.min(current, t.days), target: t.days, met: current >= t.days });
		} else if (t.type === "time") {
			const { rows } = await pool.query<{ sec: number }>("select active_seconds::int sec from fracital_promo_progress where promo_id = $1 and user_id = $2", [p.id, userId]).catch(err => {
				if (isReadOnlySchemaMismatch(err)) return { rows: [] as { sec: number }[] };
				throw err;
			});
			const current = Math.floor((rows[0]?.sec ?? 0) / 60);
			items.push({ trigger: t, label: describeTrigger(t, mode), current: Math.min(current, t.minutes), target: t.minutes, met: current >= t.minutes });
		} else if (t.type === "action") {
			const current = await countAction(t.action);
			items.push({ trigger: t, label: describeTrigger(t, mode), current: Math.min(current, t.target), target: t.target, met: current >= t.target });
		} else if (t.type === "drop") {
			if (t.claimMode === "signup") {
				const { rows } = await pool.query<{ ok: boolean }>(`select ("createdAt" >= $2 and ($3::timestamptz is null or "createdAt" <= $3)) as ok from "user" where id = $1`, [userId, since, until]);
				const met = !!rows[0]?.ok;
				items.push({ trigger: t, label: describeTrigger(t, mode), current: met ? 1 : 0, target: 1, met });
			} else {
				const met = !!opts.manualClaim;
				items.push({ trigger: t, label: describeTrigger(t, mode), current: met ? 1 : 0, target: 1, met });
			}
		}
	}

	const qualified = items.length > 0 && (p.match_logic === "any" ? items.some(i => i.met) : items.every(i => i.met));
	const summary = items.map(i => `${i.current}/${i.target} ${i.label}`).join(" · ");
	return { items, qualified, summary };
}

const awardWinnerInTx = async (db: PoolClient, promo: PromoRow, userId: string, rank: number, opts: { contact?: string | null; progressSummary?: string | null } = {}) => {
	const autoFulfilled = promo.reward_type !== "custom";
	await db.query(
		`insert into fracital_promo_winners (promo_id, user_id, rank, fulfilled, fulfilled_at, claim_contact, progress_summary)
		 values ($1, $2, $3, $4, case when $4 then now() end, $5, $6)`,
		[promo.id, userId, rank, autoFulfilled, opts.contact?.trim() || null, opts.progressSummary || null],
	);
	if (promo.reward_type === "premium") {
		await db.query("insert into fracital_user_meta (user_id) values ($1) on conflict do nothing", [userId]);
		await db.query("update fracital_user_meta set premium_until = greatest(coalesce(premium_until, now()), now()) + make_interval(days => $2) where user_id = $1", [userId, promo.reward_days]);
	} else if (promo.reward_type === "badge") {
		await db.query(
			`insert into fracital_user_badges (user_id, promo_id, title, color) values ($1, $2, $3, $4)
			 on conflict (user_id, promo_id) do update set title = excluded.title, color = excluded.color`,
			[userId, promo.id, promo.badge_title?.trim() || promo.title, promo.badge_color || promo.accent || "#38bdf8"],
		);
	}
};

/** Enters this account into a live raffle/giveaway promo. True when newly entered. */
const enterRaffleById = (pool: Pool, promoId: string, userId: string, progressSummary?: string | null) =>
	transaction(pool, async db => {
		await db.query("select pg_advisory_xact_lock(hashtext($1))", [`fracital-promo:${promoId}`]);
		const { rows } = await db.query<PromoRow>("select * from fracital_promos where id = $1", [promoId]);
		const promo = rows[0];
		if (!promo || normalizeMode(promo.mode) !== "raffle" || !isPromoLive(promo)) return false;
		const { rowCount } = await db.query(
			`insert into fracital_promo_entries (promo_id, user_id, progress_summary)
			 values ($1, $2, $3)
			 on conflict (promo_id, user_id) do nothing`,
			[promoId, userId, progressSummary || null],
		);
		return (rowCount ?? 0) > 0;
	});

/** Gives this account a slot on any live instant promo. True when it just won. */
const claimPromoById = (pool: Pool, promoId: string, userId: string, opts: { contact?: string | null; progressSummary?: string | null } = {}) =>
	transaction(pool, async db => {
		// One claim at a time per promo, so two accounts qualifying together can't both take the last slot.
		await db.query("select pg_advisory_xact_lock(hashtext($1))", [`fracital-promo:${promoId}`]);
		const { rows } = await db.query<PromoRow>("select * from fracital_promos where id = $1", [promoId]);
		const promo = rows[0];
		if (!promo || normalizeMode(promo.mode) === "raffle" || !isPromoLive(promo)) return false;
		const { rows: won } = await db.query<{ count: number; mine: boolean }>("select count(*)::int count, bool_or(user_id = $2) mine from fracital_promo_winners where promo_id = $1", [promoId, userId]);
		const taken = won[0]?.count ?? 0;
		if (won[0]?.mine) return false;
		if (!promo.unlimited_slots && taken >= promo.slots) return false;

		await awardWinnerInTx(db, promo, userId, taken + 1, opts);
		if (!promo.unlimited_slots && taken + 1 >= promo.slots) {
			await db.query("update fracital_promos set active = false, filled = true, status = 'ended', ends_at = now(), updated_at = now() where id = $1", [promoId]);
		}
		return true;
	});

/**
 * All currently live promos marked `show_on_home` (public, signed-out visitors too).
 */
export const publicPromos = async (pool: Pool): Promise<PublicPromoSummary[]> => {
	try {
		const { rows } = await pool.query<PromoRow & { winner_count: number; entry_count: number }>(
			`select p.*,
				(select count(*) from fracital_promo_winners w where w.promo_id = p.id)::int winner_count,
				(select count(*) from fracital_promo_entries e where e.promo_id = p.id)::int entry_count
			 from fracital_promos p
			 where p.show_on_home and not p.filled
			   and (p.status = 'running' or p.active or (p.status = 'scheduled' and p.starts_at <= now()))
			   and (p.starts_at is null or p.starts_at <= now())
			   and (p.ends_at is null or p.ends_at > now())
			 order by p.created_at desc`,
		);
		return rows.filter(r => normalizeMode(r.mode) === "raffle" || r.unlimited_slots || r.winner_count < r.slots).map(r => promoToPublicSummary(r, r.winner_count));
	} catch (err) {
		if (!isReadOnlySchemaMismatch(err)) throw err;
		const { rows } = await pool.query<LegacyPromoRow & { winner_count: number }>(
			`select p.id, p.starts_at, p.ends_at, p.filled, p.slots, p.days, p.reward_days, p.active,
				(select count(*) from fracital_promo_winners w where w.promo_id = p.id)::int winner_count
			 from fracital_promos p
			 where p.active and not p.filled
			   and (p.starts_at is null or p.starts_at <= now())
			   and (p.ends_at is null or p.ends_at > now())
			 order by p.starts_at desc nulls last`,
		);
		return rows.filter(r => r.winner_count < r.slots).map(r => promoToPublicSummary(legacyPromoToRow(r), r.winner_count));
	}
};

/** Legacy single-promo helper kept for /api/promo backwards compatibility. */
export const publicPromo = async (pool: Pool): Promise<PublicPromoSummary | null> => (await publicPromos(pool))[0] ?? null;

async function listUserPromos(pool: Pool, userId: string): Promise<UserPromoState[]> {
	let rows: (PromoRow & { winner_count: number; entry_count: number; entered_at: Date | null; won_at: Date | null; fulfilled: boolean | null; claim_contact: string | null })[];
	try {
		const res = await pool.query<PromoRow & { winner_count: number; entry_count: number; entered_at: Date | null; won_at: Date | null; fulfilled: boolean | null; claim_contact: string | null }>(
			`select p.*,
				(select count(*) from fracital_promo_winners w where w.promo_id = p.id)::int winner_count,
				(select count(*) from fracital_promo_entries e where e.promo_id = p.id)::int entry_count,
				me.entered_at,
				mw.won_at, mw.fulfilled, mw.claim_contact
			 from fracital_promos p
			 left join fracital_promo_entries me on me.promo_id = p.id and me.user_id = $1
			 left join fracital_promo_winners mw on mw.promo_id = p.id and mw.user_id = $1
			 where mw.won_at is not null
				or me.entered_at is not null
				or (not p.filled
					and (p.status = 'running' or p.active or (p.status = 'scheduled' and p.starts_at <= now()))
					and (p.starts_at is null or p.starts_at <= now())
					and (p.ends_at is null or p.ends_at > now()))
			 order by (mw.won_at is not null) asc, p.created_at desc`,
			[userId],
		);
		rows = res.rows;
	} catch (err) {
		if (!isReadOnlySchemaMismatch(err)) throw err;
		const res = await pool.query<LegacyPromoRow & { winner_count: number; won_at: Date | null }>(
			`select p.id, p.starts_at, p.ends_at, p.filled, p.slots, p.days, p.reward_days, p.active,
				(select count(*) from fracital_promo_winners w where w.promo_id = p.id)::int winner_count,
				mw.won_at
			 from fracital_promos p
			 left join fracital_promo_winners mw on mw.promo_id = p.id and mw.user_id = $1
			 where mw.won_at is not null
				or (p.active and not p.filled
					and (p.starts_at is null or p.starts_at <= now())
					and (p.ends_at is null or p.ends_at > now()))
			 order by (mw.won_at is not null) asc, p.starts_at desc nulls last`,
			[userId],
		);
		rows = res.rows.map(r => ({
			...legacyPromoToRow(r),
			winner_count: r.winner_count,
			entry_count: 0,
			entered_at: null,
			won_at: r.won_at,
			fulfilled: r.won_at ? true : null,
			claim_contact: null,
		}));
	}
	const out: UserPromoState[] = [];
	for (const p of rows) {
		const mode = normalizeMode(p.mode);
		const live = isPromoLive(p);
		const unlimited = mode === "raffle" ? false : p.unlimited_slots;
		const slotsLeft = unlimited ? null : Math.max(0, p.slots - p.winner_count);
		if (!p.won_at && !p.entered_at && (!live || (mode === "instant" && slotsLeft !== null && slotsLeft <= 0))) continue;
		const { items } = await evaluateTriggers(pool, p, userId, { manualClaim: false });
		const matchLogic: PromoMatchLogic = p.match_logic === "any" ? "any" : "all";
		const manualQualified = canManuallyClaimPromo(items, matchLogic);
		const canClaim = mode === "raffle" ? !p.won_at && !p.entered_at && live && manualQualified : !p.won_at && live && manualQualified;
		out.push({
			id: p.id,
			title: p.title || "Streak promo",
			subtitle: p.subtitle || "",
			accent: p.accent || "#fb74fe",
			mode,
			rewardType: p.reward_type || "premium",
			rewardLabel: describeReward({
				rewardType: p.reward_type || "premium",
				rewardDays: p.reward_days,
				badgeTitle: p.badge_title,
				customTitle: p.custom_title,
			}),
			customInstructions: p.custom_instructions,
			matchLogic,
			triggers: items,
			slots: p.slots,
			unlimitedSlots: unlimited,
			slotsLeft,
			entryCount: p.entry_count ?? 0,
			endsAt: p.ends_at?.toISOString() ?? null,
			ended: !live,
			entered: !!p.entered_at || !!p.won_at,
			enteredAt: p.entered_at?.toISOString() ?? null,
			won: !!p.won_at,
			wonAt: p.won_at?.toISOString() ?? null,
			fulfilled: !!p.fulfilled,
			claimContact: p.claim_contact,
			canClaim,
		});
	}
	return out;
}

const slugId = (title: string) => {
	const stem = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	return `${stem || "promo"}-${randomBytes(3).toString("hex")}`;
};

export function registerStreakRoutes(app: Hono<Env>) {
	app.get("/api/me/streak", async c => c.json(stateJson(await loadState(c.get("pool"), c.get("user").id))));

	app.get("/api/me/promos", async c => c.json({ promos: await listUserPromos(c.get("pool"), c.get("user").id) }));

	// Claim a drop promo, enter a giveaway/raffle, auto-check qualification now, or submit/update custom prize contact info.
	app.post("/api/me/promos/:id/claim", async c => {
		const pool = c.get("pool");
		const userId = c.get("user").id;
		const promoId = c.req.param("id");
		const body = z.object({ contact: z.string().trim().max(200).optional() }).safeParse(await c.req.json().catch(() => ({})));
		if (!body.success) return c.json({ error: "Contact info must be 200 characters or less" }, 400);

		const { rows } = await pool.query<PromoRow>("select * from fracital_promos where id = $1", [promoId]);
		const promo = rows[0];
		if (!promo) return c.json({ error: "Promo not found" }, 404);

		const existingWin = await pool.query("select 1 from fracital_promo_winners where promo_id = $1 and user_id = $2", [promoId, userId]);
		if (existingWin.rows.length) {
			if (body.data.contact !== undefined) {
				await pool.query("update fracital_promo_winners set claim_contact = $3 where promo_id = $1 and user_id = $2", [promoId, userId, body.data.contact || null]);
			}
			const list = await listUserPromos(pool, userId);
			return c.json({ ok: true, won: true, entered: true, promo: list.find(x => x.id === promoId) });
		}

		if (normalizeMode(promo.mode) === "raffle") {
			const existingEntry = await pool.query("select 1 from fracital_promo_entries where promo_id = $1 and user_id = $2", [promoId, userId]);
			if (existingEntry.rows.length) {
				const list = await listUserPromos(pool, userId);
				return c.json({ ok: true, won: false, entered: true, promo: list.find(x => x.id === promoId) });
			}
			if (!isPromoLive(promo)) return c.json({ error: "This giveaway isn't currently accepting entries" }, 409);
			const evalResult = await evaluateTriggers(pool, promo, userId, { manualClaim: true });
			if (!evalResult.qualified) return c.json({ error: "You haven't met the requirements to enter this giveaway yet" }, 400);
			await enterRaffleById(pool, promoId, userId, evalResult.summary);
			const list = await listUserPromos(pool, userId);
			return c.json({ ok: true, won: false, entered: true, promo: list.find(x => x.id === promoId) });
		}

		if (!isPromoLive(promo)) return c.json({ error: "This promo isn't currently active" }, 409);
		const evalResult = await evaluateTriggers(pool, promo, userId, { manualClaim: true });
		if (!evalResult.qualified) return c.json({ error: "You haven't met the requirements for this promo yet" }, 400);

		const won = await claimPromoById(pool, promoId, userId, { contact: body.data.contact, progressSummary: evalResult.summary });
		if (!won) return c.json({ error: "All spots for this promo are filled" }, 409);
		const list = await listUserPromos(pool, userId);
		return c.json({ ok: true, won: true, entered: false, promo: list.find(x => x.id === promoId) });
	});

	// The client's heartbeat while the app is visible.
	app.post("/api/me/activity", async c => {
		const pool = c.get("pool");
		const userId = c.get("user").id;
		const credited = await creditPing(pool, userId);
		await recordActivity(pool, userId);

		// Credit active time & evaluate all live auto-award promos and auto-entry raffles.
		const { rows: livePromos } = await pool.query<PromoRow>(
			`select p.* from fracital_promos p
			 left join fracital_promo_winners w on w.promo_id = p.id and w.user_id = $1
			 left join fracital_promo_entries e on e.promo_id = p.id and e.user_id = $1
			 where w.user_id is null
			   and (coalesce(p.mode, 'instant') <> 'raffle' or e.user_id is null)
			   and not p.filled
			   and (p.status = 'running' or p.active or (p.status = 'scheduled' and p.starts_at <= now()))
			   and (p.starts_at is null or p.starts_at <= now())
			   and (p.ends_at is null or p.ends_at > now())`,
			[userId],
		);

		let wonPromo = false;
		for (const p of livePromos) {
			const triggers = normalizeTriggers(p.triggers, p.days);
			if (credited && triggers.some(t => t.type === "time")) {
				await pool.query(
					`insert into fracital_promo_progress (promo_id, user_id, active_seconds, updated_at)
					 values ($1, $2, $3, now())
					 on conflict (promo_id, user_id) do update set active_seconds = fracital_promo_progress.active_seconds + $3, updated_at = now()`,
					[p.id, userId, PING_CREDIT_S],
				);
			}
			const evalResult = await evaluateTriggers(pool, p, userId, { manualClaim: false });
			if (evalResult.qualified) {
				if (normalizeMode(p.mode) === "raffle") {
					await enterRaffleById(pool, p.id, userId, evalResult.summary);
				} else {
					const claimed = await claimPromoById(pool, p.id, userId, { progressSummary: evalResult.summary });
					if (claimed) wonPromo = true;
				}
			}
		}

		const state = await loadState(pool, userId);
		return c.json({ ...stateJson(state), wonPromo });
	});

	// --- Admin Promo Creator CRUD (guarded by /api/admin/* middleware in artists.ts) ---

	app.get("/api/admin/promos", async c => {
		const pool = c.get("pool");
		let promos: PromoRow[];
		let winners: Record<string, unknown>[];
		let entries: Record<string, unknown>[] = [];
		try {
			const [promoRes, winnerRes, entryRes] = await Promise.all([
				pool.query<PromoRow>(
					`select p.*,
						(select count(*) from fracital_promo_entries e where e.promo_id = p.id)::int entry_count,
						(select count(*) from fracital_promo_winners w where w.promo_id = p.id)::int winner_count,
						(select count(*) from fracital_promo_winners w where w.promo_id = p.id and not w.fulfilled)::int pending_fulfillment
					 from fracital_promos p
					 order by case when p.status = 'running' or p.active then 0 when p.status = 'scheduled' then 1 when p.status = 'draft' then 2 else 3 end, p.created_at desc`,
				),
				pool.query(
					`select w.promo_id, w.user_id, w.rank, w.won_at, w.fulfilled, w.fulfilled_at, w.fulfillment_note, w.claim_contact, w.progress_summary,
						u.name, u.email, um.username, um.premium_until, ${liveStreakSql("s")} streak
					 from fracital_promo_winners w
					 join "user" u on u.id = w.user_id
					 left join fracital_user_meta um on um.user_id = w.user_id
					 left join fracital_streaks s on s.user_id = w.user_id
					 order by w.won_at desc, w.rank asc
					 limit 500`,
				),
				pool.query(
					`select e.promo_id, e.user_id, e.entered_at, e.progress_summary,
						exists(select 1 from fracital_promo_winners w where w.promo_id = e.promo_id and w.user_id = e.user_id) as won,
						u.name, u.email, um.username, ${liveStreakSql("s")} streak
					 from fracital_promo_entries e
					 join "user" u on u.id = e.user_id
					 left join fracital_user_meta um on um.user_id = e.user_id
					 left join fracital_streaks s on s.user_id = e.user_id
					 order by e.entered_at desc
					 limit 1000`,
				),
			]);
			promos = promoRes.rows;
			winners = winnerRes.rows;
			entries = entryRes.rows;
		} catch (err) {
			if (!isReadOnlySchemaMismatch(err)) throw err;
			const promoRes = await pool.query<LegacyPromoRow>(
				`select p.id, p.starts_at, p.ends_at, p.filled, p.slots, p.days, p.reward_days, p.active,
					(select count(*) from fracital_promo_winners w where w.promo_id = p.id)::int winner_count
				 from fracital_promos p
				 order by p.active desc, p.starts_at desc nulls last`,
			);
			const winnerRes = await pool.query(
				`select w.promo_id, w.user_id, w.rank, w.won_at, true as fulfilled, w.won_at as fulfilled_at,
					null::text as fulfillment_note, null::text as claim_contact, null::text as progress_summary,
					u.name, u.email, um.username, um.premium_until, ${liveStreakSql("s")} streak
				 from fracital_promo_winners w
				 join "user" u on u.id = w.user_id
				 left join fracital_user_meta um on um.user_id = w.user_id
				 left join fracital_streaks s on s.user_id = w.user_id
				 order by w.won_at desc, w.rank asc
				 limit 500`,
			);
			promos = promoRes.rows.map(legacyPromoToRow);
			winners = winnerRes.rows;
		}
		return c.json({
			promos: promos.map(promoToAdminJson),
			winners: winners.map(w => ({
				promoId: w.promo_id,
				userId: w.user_id,
				rank: w.rank,
				wonAt: (w.won_at as Date).toISOString(),
				name: w.name,
				email: w.email,
				username: w.username,
				premiumUntil: w.premium_until ? (w.premium_until as Date).toISOString() : null,
				streak: w.streak,
				fulfilled: !!w.fulfilled,
				fulfilledAt: w.fulfilled_at ? (w.fulfilled_at as Date).toISOString() : null,
				fulfillmentNote: w.fulfillment_note ?? null,
				claimContact: w.claim_contact ?? null,
				progressSummary: w.progress_summary ?? null,
			})),
			entries: entries.map(e => ({
				promoId: e.promo_id,
				userId: e.user_id,
				enteredAt: (e.entered_at as Date).toISOString(),
				name: e.name,
				email: e.email,
				username: e.username,
				streak: e.streak,
				progressSummary: e.progress_summary ?? null,
				won: !!e.won,
			})),
		});
	});

	app.post("/api/admin/promos", async c => {
		const body = campaignInputSchema.safeParse(await c.req.json().catch(() => null));
		if (!body.success) return c.json({ error: body.error.issues[0]?.message || "Invalid promo settings" }, 400);
		const d = body.data;
		const id = slugId(d.title);
		const streakTrig = d.triggers.find((t): t is { type: "streak"; days: number } => t.type === "streak");
		const status: PromoStatus = d.status ?? (d.startsAt && new Date(d.startsAt).getTime() > Date.now() ? "scheduled" : "draft");
		const active = status === "running";
		const startsAt = active && !d.startsAt ? new Date().toISOString() : d.startsAt;
		const unlimitedSlots = d.mode === "raffle" ? false : d.unlimitedSlots;
		const { rows } = await c.get("pool").query<PromoRow>(
			`insert into fracital_promos (
				id, title, subtitle, accent, mode, status, active, filled, starts_at, ends_at, slots, days, reward_days,
				unlimited_slots, match_logic, triggers, reward_type, badge_title, badge_color, custom_title, custom_instructions, show_on_home
			) values ($1,$2,$3,$4,$5,$6,$7,false,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19,$20,$21)
			returning *`,
			[
				id,
				d.title,
				d.subtitle,
				d.accent,
				d.mode,
				status,
				active,
				startsAt,
				d.endsAt,
				d.slots,
				streakTrig?.days ?? PROMO_DEFAULTS.days,
				d.rewardDays,
				unlimitedSlots,
				d.matchLogic,
				JSON.stringify(d.triggers),
				d.rewardType,
				d.badgeTitle || null,
				d.badgeColor || null,
				d.customTitle || null,
				d.customInstructions || null,
				d.showOnHome,
			],
		);
		return c.json({ promo: promoToAdminJson(rows[0]) }, 201);
	});

	app.put("/api/admin/promos/:id", async c => {
		const body = campaignInputSchema.safeParse(await c.req.json().catch(() => null));
		if (!body.success) return c.json({ error: body.error.issues[0]?.message || "Invalid promo settings" }, 400);
		const d = body.data;
		const id = c.req.param("id");
		const streakTrig = d.triggers.find((t): t is { type: "streak"; days: number } => t.type === "streak");
		const status: PromoStatus | undefined = d.status;
		const active = status ? status === "running" : undefined;
		const startsAt = active && !d.startsAt ? new Date().toISOString() : d.startsAt;
		const unlimitedSlots = d.mode === "raffle" ? false : d.unlimitedSlots;
		const { rows } = await c.get("pool").query<PromoRow>(
			`update fracital_promos set
				title = $2, subtitle = $3, accent = $4, mode = $5,
				status = coalesce($6, status), active = coalesce($7, active),
				starts_at = $8, ends_at = $9, slots = $10, days = $11, reward_days = $12,
				unlimited_slots = $13, match_logic = $14, triggers = $15::jsonb,
				reward_type = $16, badge_title = $17, badge_color = $18,
				custom_title = $19, custom_instructions = $20, show_on_home = $21,
				filled = case when $6 = 'running' then false else filled end,
				updated_at = now()
			 where id = $1 returning *`,
			[
				id,
				d.title,
				d.subtitle,
				d.accent,
				d.mode,
				status ?? null,
				active ?? null,
				startsAt,
				d.endsAt,
				d.slots,
				streakTrig?.days ?? PROMO_DEFAULTS.days,
				d.rewardDays,
				unlimitedSlots,
				d.matchLogic,
				JSON.stringify(d.triggers),
				d.rewardType,
				d.badgeTitle || null,
				d.badgeColor || null,
				d.customTitle || null,
				d.customInstructions || null,
				d.showOnHome,
			],
		);
		if (!rows[0]) return c.json({ error: "Promo not found" }, 404);
		return c.json({ promo: promoToAdminJson(rows[0]) });
	});

	app.post("/api/admin/promos/:id/draw", async c => {
		const body = z
			.object({
				count: z.number().int().min(1).max(100_000).optional(),
				closePromo: z.boolean().optional(),
			})
			.safeParse(await c.req.json().catch(() => ({})));
		if (!body.success) return c.json({ error: "Invalid draw request" }, 400);
		const promoId = c.req.param("id");
		const result = await transaction(c.get("pool"), async db => {
			await db.query("select pg_advisory_xact_lock(hashtext($1))", [`fracital-promo:${promoId}`]);
			const { rows: promoRows } = await db.query<PromoRow>("select * from fracital_promos where id = $1", [promoId]);
			const promo = promoRows[0];
			if (!promo) return { status: 404 as const, error: "Promo not found" };
			if (normalizeMode(promo.mode) !== "raffle") return { status: 400 as const, error: "Only giveaway/raffle promos can draw winners" };

			const { rows: wonRows } = await db.query<{ count: number }>("select count(*)::int count from fracital_promo_winners where promo_id = $1", [promoId]);
			const taken = wonRows[0]?.count ?? 0;
			const remaining = Math.max(0, promo.slots - taken);
			if (remaining <= 0) return { status: 409 as const, error: "All winner slots are already filled. Increase winners or revoke one first." };

			const toDraw = Math.min(body.data.count ?? remaining, remaining);
			const { rows: eligible } = await db.query<{ user_id: string; progress_summary: string | null }>(
				`select e.user_id, e.progress_summary
				 from fracital_promo_entries e
				 left join fracital_promo_winners w on w.promo_id = e.promo_id and w.user_id = e.user_id
				 left join fracital_user_meta um on um.user_id = e.user_id
				 where e.promo_id = $1
				   and w.user_id is null
				   and um.banned_at is null`,
				[promoId],
			);
			if (!eligible.length) return { status: 409 as const, error: "No eligible entrants left to draw from" };

			const picked = pickRandomItems(eligible, Math.min(toDraw, eligible.length));
			for (let i = 0; i < picked.length; i++) {
				await awardWinnerInTx(db, promo, picked[i].user_id, taken + i + 1, { progressSummary: picked[i].progress_summary });
			}
			const nowFilled = taken + picked.length >= promo.slots;
			const shouldClose = body.data.closePromo ?? nowFilled;
			if (shouldClose || nowFilled) {
				await db.query(
					`update fracital_promos
					 set active = false,
						 filled = $2,
						 status = 'ended',
						 ends_at = coalesce(ends_at, now()),
						 updated_at = now()
					 where id = $1`,
					[promoId, nowFilled],
				);
			}
			return { status: 200 as const, drawn: picked.length, winnerUserIds: picked.map(p => p.user_id) };
		});
		if ("error" in result) return c.json({ error: result.error }, result.status);
		return c.json({ ok: true, drawn: result.drawn, winnerUserIds: result.winnerUserIds });
	});

	app.delete("/api/admin/promos/:id/entries/:userId", async c => {
		const { rowCount } = await c.get("pool").query("delete from fracital_promo_entries where promo_id = $1 and user_id = $2", [c.req.param("id"), c.req.param("userId")]);
		return rowCount ? c.json({ ok: true }) : c.json({ error: "Entry not found" }, 404);
	});

	app.post("/api/admin/promos/:id/status", async c => {
		const body = z.object({ status: z.enum(["draft", "scheduled", "running", "ended"]) }).safeParse(await c.req.json().catch(() => null));
		if (!body.success) return c.json({ error: "Invalid status" }, 400);
		const id = c.req.param("id");
		const st = body.data.status;
		const { rowCount } = await c.get("pool").query(
			`update fracital_promos set
				status = $2,
				active = ($2 = 'running'),
				filled = case when $2 = 'running' then false else filled end,
				starts_at = case when $2 = 'running' and (starts_at is null or starts_at > now()) then now() else starts_at end,
				ends_at = case when $2 = 'ended' then coalesce(ends_at, now()) when $2 = 'running' and ends_at is not null and ends_at <= now() then null else ends_at end,
				updated_at = now()
			 where id = $1`,
			[id, st],
		);
		return rowCount ? c.json({ ok: true }) : c.json({ error: "Promo not found" }, 404);
	});

	app.delete("/api/admin/promos/:id", async c => {
		const { rowCount } = await c.get("pool").query("delete from fracital_promos where id = $1", [c.req.param("id")]);
		return rowCount ? c.json({ ok: true }) : c.json({ error: "Promo not found" }, 404);
	});

	app.patch("/api/admin/promos/:id/winners/:userId", async c => {
		const body = z.object({ fulfilled: z.boolean(), note: z.string().trim().max(240).optional() }).safeParse(await c.req.json().catch(() => null));
		if (!body.success) return c.json({ error: "Invalid request" }, 400);
		const { rowCount } = await c.get("pool").query(
			`update fracital_promo_winners
			 set fulfilled = $3,
				 fulfilled_at = case when $3 then now() else null end,
				 fulfillment_note = coalesce($4, fulfillment_note)
			 where promo_id = $1 and user_id = $2`,
			[c.req.param("id"), c.req.param("userId"), body.data.fulfilled, body.data.note ?? null],
		);
		return rowCount ? c.json({ ok: true }) : c.json({ error: "Winner not found" }, 404);
	});

	const revokeWinner = async (pool: Pool, promoId: string, userId: string) =>
		transaction(pool, async db => {
			await db.query("select pg_advisory_xact_lock(hashtext($1))", [`fracital-promo:${promoId}`]);
			const { rows: promoRows } = await db.query<{ reward_type: PromoRewardType; mode?: PromoMode }>("select reward_type, mode from fracital_promos where id = $1", [promoId]);
			const { rowCount } = await db.query("delete from fracital_promo_winners where promo_id = $1 and user_id = $2", [promoId, userId]);
			if (!rowCount) return false;
			if (promoRows[0]?.reward_type === "badge") {
				await db.query("delete from fracital_user_badges where promo_id = $1 and user_id = $2", [promoId, userId]);
			} else if (promoRows[0]?.reward_type !== "custom") {
				await db.query("update fracital_user_meta set premium_until = null where user_id = $1", [userId]);
			}
			// Ranks stay 1..n so the next winner takes the free number.
			await db.query("update fracital_promo_winners w set rank = r.n from (select user_id, row_number() over (order by rank)::int n from fracital_promo_winners where promo_id = $1) r where w.promo_id = $1 and w.user_id = r.user_id and w.rank <> r.n", [promoId]);
			if (normalizeMode(promoRows[0]?.mode) === "raffle") {
				await db.query("update fracital_promos set filled = false, updated_at = now() where id = $1 and filled", [promoId]);
			} else {
				await db.query("update fracital_promos set active = true, status = 'running', filled = false, ends_at = null, updated_at = now() where id = $1 and filled", [promoId]);
			}
			return true;
		});

	app.delete("/api/admin/promos/:id/winners/:userId", async c => {
		const removed = await revokeWinner(c.get("pool"), c.req.param("id"), c.req.param("userId"));
		return removed ? c.json({ ok: true }) : c.json({ error: "Not a winner" }, 404);
	});

	// --- Legacy single-promo routes (kept for compatibility) ---

	app.get("/api/admin/promo", async c => {
		const pool = c.get("pool");
		const { rows: promo } = await pool.query("select starts_at, ends_at, filled, slots, days, reward_days, active from fracital_promos where id = $1", [PROMO_ID]);
		const { rows: winners } = await pool.query(
			`select w.user_id, w.rank, w.won_at, u.name, u.email, um.username, um.premium_until, ${liveStreakSql("s")} streak
			from fracital_promo_winners w join "user" u on u.id = w.user_id
			left join fracital_user_meta um on um.user_id = w.user_id left join fracital_streaks s on s.user_id = w.user_id
			where w.promo_id = $1 order by w.rank`,
			[PROMO_ID],
		);
		const p = promo[0];
		return c.json({
			promo: p ? { active: p.active, startsAt: p.starts_at, endsAt: p.ends_at, filled: p.filled, slots: p.slots, days: p.days, rewardDays: p.reward_days } : { active: false, startsAt: null, endsAt: null, filled: false, ...PROMO_DEFAULTS },
			winners: winners.map(w => ({ userId: w.user_id, rank: w.rank, wonAt: w.won_at, name: w.name, email: w.email, username: w.username, premiumUntil: w.premium_until, streak: w.streak })),
		});
	});

	app.post("/api/admin/promo", async c => {
		const body = z.object({ action: z.enum(["start", "stop"]), slots: z.number().int().min(1).max(1000).optional(), days: z.number().int().min(1).max(365).optional(), rewardDays: z.number().int().min(1).max(365).optional() }).safeParse(await c.req.json().catch(() => null));
		if (!body.success) return c.json({ error: "Invalid request" }, 400);
		const pool = c.get("pool");
		const { action, slots = PROMO_DEFAULTS.slots, days = PROMO_DEFAULTS.days, rewardDays = PROMO_DEFAULTS.rewardDays } = body.data;
		if (action === "start")
			await pool.query(
				`insert into fracital_promos (id, title, starts_at, ends_at, filled, slots, days, reward_days, active, status, triggers, reward_type)
				 values ($1, 'Streak promo', now(), null, false, $2, $3, $4, true, 'running', jsonb_build_array(jsonb_build_object('type', 'streak', 'days', $3::int)), 'premium')
				 on conflict (id) do update set starts_at = now(), ends_at = null, filled = false, slots = $2, days = $3, reward_days = $4, active = true, status = 'running', updated_at = now()`,
				[PROMO_ID, slots, days, rewardDays],
			);
		else await pool.query("update fracital_promos set active = false, status = 'ended', ends_at = now(), updated_at = now() where id = $1 and active", [PROMO_ID]);
		return c.json({ ok: true });
	});

	app.delete("/api/admin/promo/winners/:userId", async c => {
		const removed = await revokeWinner(c.get("pool"), PROMO_ID, c.req.param("userId"));
		return removed ? c.json({ ok: true }) : c.json({ error: "Not a winner" }, 404);
	});
}
