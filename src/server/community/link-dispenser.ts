/**
 * Multi-brand Discord link dispenser sharing the existing terp.db tables:
 *   link_dispenser_link, link_dispenser_grant, link_dispenser_credit, link_dispenser_report.
 *
 * Preserves per-brand pools, 30-day least-distributed selection, blocked-link
 * retirement after REPORTS_TO_RETIRE distinct reporters, staff credits/resets,
 * and unlimited-access role bypass (default role 1580392290982301877).
 */
import type { PoolClient } from "pg";
import type { Brand } from "./config.ts";
import { communityQuery, getCommunityPool } from "./db.ts";

export const REPORTS_TO_RETIRE = 3;
export const MAX_CREDIT = 20;

export interface LinkIdentity {
	discordId: string;
	userId: number | null;
	plan: "free";
}

export interface Quota {
	limit: number;
	used: number;
	left: number;
}

export function monthWindow(now: Date = new Date()): { start: Date; reset: Date } {
	return {
		start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
		reset: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
	};
}

export function quotaFor(brand: Pick<Brand, "linksPerMonth">, used: number, credit = 0): Quota {
	const limit = brand.linksPerMonth + credit;
	return { limit, used, left: Math.max(0, limit - used) };
}

export function resetCreditFor(brand: Pick<Brand, "linksPerMonth">, quota: Quota): number {
	return Math.max(0, brand.linksPerMonth - (quota.limit - quota.used));
}

const IDENTITY_MATCH = "(g.brand = $1 AND (g.discord_id = $2 OR g.user_id = $3::int))";

async function quotaQuery(db: Pick<PoolClient, "query">, brand: Brand, identity: LinkIdentity, now: Date): Promise<Quota> {
	const { rows } = await db.query<{ used: string; credit: string }>(
		`SELECT (SELECT COUNT(*) FROM link_dispenser_grant g WHERE ${IDENTITY_MATCH} AND g.granted_at >= $4) AS used,
		        (SELECT COALESCE(SUM(g.amount), 0) FROM link_dispenser_credit g WHERE ${IDENTITY_MATCH} AND g.month_start = $4) AS credit`,
		[brand.key, identity.discordId, identity.userId, monthWindow(now).start],
	);
	return quotaFor(brand, Number(rows[0]?.used || 0), Number(rows[0]?.credit || 0));
}

export async function quotaThisMonth(brand: Brand, identity: LinkIdentity, now: Date = new Date()): Promise<Quota> {
	return quotaQuery(getCommunityPool(), brand, identity, now);
}

async function lockIdentity(client: PoolClient, brand: Brand, identity: LinkIdentity): Promise<void> {
	const who = identity.userId !== null ? `u:${identity.userId}` : `d:${identity.discordId}`;
	await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`link-dispenser:${brand.key}:${who}`]);
}

export type DispenseResult = { kind: "granted"; linkId: number; url: string; limit: number; used: number; left: number; unlimited: boolean } | { kind: "exhausted"; limit: number; used: number; left: 0; unlimited: false } | { kind: "empty"; limit: number; used: number; left: number; unlimited: boolean };

export async function dispenseLink(brand: Brand, identity: LinkIdentity, now: Date = new Date(), options: { unlimited?: boolean } = {}): Promise<DispenseResult> {
	const unlimited = Boolean(options.unlimited);
	const client = await getCommunityPool().connect();
	try {
		await client.query("BEGIN");
		await lockIdentity(client, brand, identity);
		const quota = await quotaQuery(client, brand, identity, now);
		if (!unlimited && quota.left <= 0) {
			await client.query("ROLLBACK");
			return { kind: "exhausted", limit: quota.limit, used: quota.used, left: 0, unlimited: false };
		}
		const { rows: picked } = await client.query<{ id: number; url: string }>(
			`SELECT l.id, l.url FROM link_dispenser_link l
			 WHERE l.brand = $1 AND l.retired_at IS NULL
			   AND NOT EXISTS (SELECT 1 FROM link_dispenser_grant g WHERE g.link_id = l.id AND ${IDENTITY_MATCH})
			 ORDER BY (SELECT COUNT(*) FROM link_dispenser_grant r WHERE r.link_id = l.id AND r.granted_at > NOW() - INTERVAL '30 days'), random()
			 LIMIT 1`,
			[brand.key, identity.discordId, identity.userId],
		);
		const link = picked[0];
		if (!link) {
			await client.query("ROLLBACK");
			return { kind: "empty", ...quota, unlimited };
		}
		await client.query("INSERT INTO link_dispenser_grant (link_id, brand, discord_id, user_id, plan) VALUES ($1, $2, $3, $4, $5)", [link.id, brand.key, identity.discordId, identity.userId, identity.plan]);
		await client.query("COMMIT");
		return {
			kind: "granted",
			linkId: link.id,
			url: link.url,
			limit: quota.limit,
			used: quota.used + 1,
			left: Math.max(0, quota.left - 1),
			unlimited,
		};
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	} finally {
		client.release();
	}
}

export async function linksThisMonth(brand: Brand, identity: LinkIdentity, now: Date = new Date()): Promise<Array<{ linkId: number; url: string; retired: boolean; reported: boolean }>> {
	const { rows } = await communityQuery<{ link_id: number; url: string; retired: boolean; reported: boolean }>(
		`SELECT l.id AS link_id, l.url, (l.retired_at IS NOT NULL) AS retired,
		        EXISTS (SELECT 1 FROM link_dispenser_report p WHERE p.link_id = l.id AND (p.discord_id = $2 OR p.user_id = $3::int)) AS reported
		 FROM link_dispenser_grant g JOIN link_dispenser_link l ON l.id = g.link_id
		 WHERE ${IDENTITY_MATCH} AND g.granted_at >= $4
		 ORDER BY g.granted_at DESC`,
		[brand.key, identity.discordId, identity.userId, monthWindow(now).start],
	);
	return rows.map(r => ({ linkId: r.link_id, url: r.url, retired: r.retired, reported: r.reported }));
}

export async function creditLinks(brand: Brand, identity: LinkIdentity, amount: number | "reset", grantedBy: string, reason: string | null, now: Date = new Date()): Promise<{ credited: number; quota: Quota }> {
	if (amount !== "reset" && (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_CREDIT)) {
		throw new RangeError(`credit must be 1 to ${MAX_CREDIT}`);
	}
	const client = await getCommunityPool().connect();
	try {
		await client.query("BEGIN");
		await lockIdentity(client, brand, identity);
		const before = await quotaQuery(client, brand, identity, now);
		const credited = amount === "reset" ? resetCreditFor(brand, before) : amount;
		if (credited > 0) {
			await client.query(
				`INSERT INTO link_dispenser_credit (brand, discord_id, user_id, month_start, amount, granted_by, reason)
				 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
				[brand.key, identity.discordId, identity.userId, monthWindow(now).start, credited, grantedBy, reason],
			);
		}
		await client.query("COMMIT");
		return { credited, quota: quotaFor(brand, before.used, before.limit - brand.linksPerMonth + credited) };
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	} finally {
		client.release();
	}
}

export async function reportLink(brand: Brand, identity: LinkIdentity, linkId: number): Promise<{ kind: "not-drawn" } | { kind: "already-retired"; url: string } | { kind: "already-reported"; url: string } | { kind: "reported"; url: string; reports: number; retiredNow: boolean }> {
	const { rows } = await communityQuery<{ url: string; retired: boolean; reported: boolean }>(
		`SELECT l.url, (l.retired_at IS NOT NULL) AS retired,
		        EXISTS (SELECT 1 FROM link_dispenser_report p WHERE p.link_id = l.id AND (p.discord_id = $2 OR p.user_id = $3::int)) AS reported
		 FROM link_dispenser_link l
		 WHERE l.id = $4 AND l.brand = $1
		   AND EXISTS (SELECT 1 FROM link_dispenser_grant g WHERE g.link_id = l.id AND ${IDENTITY_MATCH})`,
		[brand.key, identity.discordId, identity.userId, linkId],
	);
	const row = rows[0];
	if (!row) return { kind: "not-drawn" };
	if (row.retired) return { kind: "already-retired", url: row.url };
	if (row.reported) return { kind: "already-reported", url: row.url };

	await communityQuery("INSERT INTO link_dispenser_report (link_id, discord_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [linkId, identity.discordId, identity.userId]);
	const { rows: countRows } = await communityQuery<{ reports: string }>("SELECT COUNT(DISTINCT COALESCE(user_id::text, discord_id)) AS reports FROM link_dispenser_report WHERE link_id = $1 AND reported_at > NOW() - INTERVAL '30 days'", [linkId]);
	const reports = Number(countRows[0]?.reports || 0);
	const retiredNow = reports >= REPORTS_TO_RETIRE && ((await communityQuery("UPDATE link_dispenser_link SET retired_at = NOW() WHERE id = $1 AND retired_at IS NULL", [linkId])).rowCount ?? 0) > 0;
	return { kind: "reported", url: row.url, reports, retiredNow };
}

export function normalizeDispenserUrl(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
	try {
		const u = new URL(withScheme);
		if (u.protocol !== "https:" && u.protocol !== "http:") return null;
		return u.toString().replace(/\/$/, "");
	} catch {
		return null;
	}
}

export async function addPoolLinks(brand: Brand, urls: string[], addedBy: string): Promise<{ added: number; restored: number; existing: number }> {
	let added = 0;
	let restored = 0;
	let existing = 0;
	for (const url of urls) {
		const { rows } = await communityQuery<{ id: number; was_retired: boolean; inserted: boolean }>(
			`WITH prev AS (SELECT retired_at FROM link_dispenser_link WHERE brand = $1 AND url = $2)
			 INSERT INTO link_dispenser_link (brand, url, added_by) VALUES ($1, $2, $3)
			 ON CONFLICT (brand, url) DO UPDATE SET retired_at = NULL
			 RETURNING id, (SELECT retired_at IS NOT NULL FROM prev) AS was_retired, (xmax = 0) AS inserted`,
			[brand.key, url, addedBy],
		);
		const row = rows[0];
		if (!row) continue;
		if (row.inserted) added++;
		else if (row.was_retired) {
			restored++;
			await communityQuery("DELETE FROM link_dispenser_report WHERE link_id = $1", [row.id]);
		} else existing++;
	}
	return { added, restored, existing };
}

export async function retirePoolLinks(brand: Brand, urls: string[]): Promise<number> {
	let retired = 0;
	for (const url of urls) {
		const res = await communityQuery("UPDATE link_dispenser_link SET retired_at = NOW() WHERE brand = $1 AND url = $2 AND retired_at IS NULL", [brand.key, url]);
		retired += res.rowCount ?? 0;
	}
	return retired;
}

export async function listPoolLinks(brand: Brand): Promise<Array<{ url: string; grants30d: number; reports30d: number }>> {
	const { rows } = await communityQuery<{ url: string; grants: string; reports: string }>(
		`SELECT l.url,
		        COUNT(g.id) FILTER (WHERE g.granted_at > NOW() - INTERVAL '30 days') AS grants,
		        (SELECT COUNT(*) FROM link_dispenser_report p WHERE p.link_id = l.id AND p.reported_at > NOW() - INTERVAL '30 days') AS reports
		 FROM link_dispenser_link l LEFT JOIN link_dispenser_grant g ON g.link_id = l.id
		 WHERE l.brand = $1 AND l.retired_at IS NULL
		 GROUP BY l.id, l.url
		 ORDER BY l.url`,
		[brand.key],
	);
	return rows.map(r => ({ url: r.url, grants30d: Number(r.grants || 0), reports30d: Number(r.reports || 0) }));
}
