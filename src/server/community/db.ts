/**
 * Postgres pool for the migrated community, link-dispenser, and link-routing
 * tables on terp.db. Uses the same TLS verification rules as db-connect.ts and
 * points at COMMUNITY_DATABASE_URL (falling back to DATABASE_URL) so the
 * existing terp.db tables (link_route, link_dispenser_*, discord_verification)
 * are shared with zero data loss.
 */
import { Pool, type QueryResult, type QueryResultRow } from "pg";
import { poolConfig } from "../db-connect.ts";

let pool: Pool | null = null;
let configuredUrl = "";

export function configureCommunityDb(url: string): Pool | null {
	const trimmed = url.trim();
	if (!trimmed) return null;
	if (pool && configuredUrl === trimmed) return pool;
	if (pool) {
		void pool.end().catch(() => {});
		pool = null;
	}
	configuredUrl = trimmed;
	pool = new Pool({ ...poolConfig(trimmed), max: 8 });
	pool.on("error", err => {
		console.error("[community-db] idle client error:", err.message);
	});
	return pool;
}

export function getCommunityPool(): Pool {
	if (!pool) throw new Error("community database is not configured");
	return pool;
}

export function communityDbReady(): boolean {
	return pool !== null;
}

export function communityQuery<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
	return getCommunityPool().query<T>(text, params);
}

/**
 * Ensures the tables exist on a fresh database without altering existing
 * columns on terp.db's production schema.
 */
export async function ensureCommunitySchema(): Promise<void> {
	if (!pool) return;
	await pool.query(`
		CREATE TABLE IF NOT EXISTS link_route (
			domain TEXT PRIMARY KEY,
			site TEXT NOT NULL,
			brand TEXT NOT NULL DEFAULT 'abstract',
			added_by TEXT NOT NULL DEFAULT 'system',
			created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
			updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);

		CREATE TABLE IF NOT EXISTS link_dispenser_link (
			id SERIAL PRIMARY KEY,
			brand TEXT NOT NULL DEFAULT 'abstract',
			url TEXT NOT NULL,
			added_by TEXT NOT NULL DEFAULT 'system',
			added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
			retired_at TIMESTAMPTZ,
			UNIQUE (brand, url)
		);

		CREATE TABLE IF NOT EXISTS link_dispenser_grant (
			id SERIAL PRIMARY KEY,
			link_id INTEGER NOT NULL REFERENCES link_dispenser_link(id) ON DELETE CASCADE,
			brand TEXT NOT NULL DEFAULT 'abstract',
			discord_id TEXT NOT NULL,
			user_id INTEGER,
			plan TEXT NOT NULL DEFAULT 'free',
			granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);

		CREATE TABLE IF NOT EXISTS link_dispenser_credit (
			id SERIAL PRIMARY KEY,
			brand TEXT NOT NULL DEFAULT 'abstract',
			discord_id TEXT NOT NULL,
			user_id INTEGER,
			month_start TIMESTAMPTZ NOT NULL,
			amount INTEGER NOT NULL,
			granted_by TEXT NOT NULL,
			reason TEXT,
			created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);

		CREATE TABLE IF NOT EXISTS link_dispenser_report (
			id SERIAL PRIMARY KEY,
			link_id INTEGER NOT NULL REFERENCES link_dispenser_link(id) ON DELETE CASCADE,
			discord_id TEXT NOT NULL,
			user_id INTEGER,
			reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
			UNIQUE (link_id, discord_id)
		);
	`);
}

export async function closeCommunityDb(): Promise<void> {
	if (!pool) return;
	const p = pool;
	pool = null;
	configuredUrl = "";
	await p.end().catch(() => {});
}
