import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import type { Pool } from "pg";
import type { Env } from "./accounts.ts";
import {
	normalizeExtensionPatterns,
	normalizeStoreTags,
	publishExtensionSchema,
	publishThemeSchema,
	registerStoreRoutes,
	slugifyStoreName,
	validateExtensionCss,
	validateExtensionJs,
	validateThemeExtraCss,
} from "./store.ts";

test("validateThemeExtraCss accepts clean CSS and rejects external beacons or tag breakouts", () => {
	assert.deepEqual(validateThemeExtraCss(""), { ok: true, css: "" });
	assert.deepEqual(validateThemeExtraCss("::-webkit-scrollbar-thumb { background: var(--accent); }"), {
		ok: true,
		css: "::-webkit-scrollbar-thumb { background: var(--accent); }",
	});
	assert.equal(validateThemeExtraCss("@import url('https://evil.example/a.css');").ok, false);
	assert.equal(validateThemeExtraCss("body { background: url(https://evil.example/track.png); }").ok, false);
	assert.equal(validateThemeExtraCss("</style><script>alert(1)</script>").ok, false);
	assert.equal(validateThemeExtraCss("body { width: expression(alert(1)); }").ok, false);
	assert.equal(validateThemeExtraCss("a".repeat(4001)).ok, false);
});

test("slugifyStoreName and normalizeStoreTags produce clean URL-safe slugs and deduplicated tags", () => {
	assert.equal(slugifyStoreName("  Neon Pulse!! 2026 "), "neon-pulse-2026");
	assert.equal(slugifyStoreName("!!!"), "theme");
	assert.deepEqual(normalizeStoreTags(["Dark", "dark", "Neon Glow!", "a", "pastel", "retro", "extra-dropped"]), ["dark", "neon-glow", "pastel", "retro"]);
});

test("publishThemeSchema validates strict 6-digit hex palettes and metadata bounds", () => {
	const ok = publishThemeSchema.safeParse({
		name: "Ocean Mist",
		description: "Cool teal tones.",
		palette: {
			primary: "#0F172A",
			secondary: "#1e293b",
			tertiary: "#334155",
			quaternary: "#475569",
			accent: "#38bdf8",
			logoPrimary: "#38bdf8",
			logoSecondary: "#818cf8",
			textPrimary: "#f8fafc",
			brightness: "dark",
		},
	});
	assert.equal(ok.success, true);
	if (ok.success) {
		assert.equal(ok.data.palette.primary, "#0f172a");
		assert.equal(ok.data.version, "1.0.0");
	}

	const bad = publishThemeSchema.safeParse({
		name: "X",
		palette: {
			primary: "red",
			secondary: "#1e293b",
			tertiary: "#334155",
			quaternary: "#475569",
			accent: "#38bdf8",
			logoPrimary: "#38bdf8",
			logoSecondary: "#818cf8",
			textPrimary: "#f8fafc",
			brightness: "dark",
		},
	});
	assert.equal(bad.success, false);
});

test("validateExtensionCss and validateExtensionJs reject tag breakouts and oversized payloads", () => {
	assert.deepEqual(validateExtensionCss("body { font-family: system-ui; }"), {
		ok: true,
		css: "body { font-family: system-ui; }",
	});
	assert.equal(validateExtensionCss("@import url('https://evil.example/x.css');").ok, false);
	assert.equal(validateExtensionCss("</style><script>alert(1)</script>").ok, false);
	assert.equal(validateExtensionCss("a".repeat(16001)).ok, false);

	assert.deepEqual(validateExtensionJs("console.log('hi');"), { ok: true, js: "console.log('hi');" });
	assert.equal(validateExtensionJs("alert('</script><script>x')").ok, false);
	assert.equal(validateExtensionJs("a".repeat(24001)).ok, false);
});

test("normalizeExtensionPatterns and publishExtensionSchema validate site matches and capabilities", () => {
	assert.deepEqual(normalizeExtensionPatterns([" *.YouTube.com ", "*.youtube.com", "bad space", "github.com"], 10), ["*.YouTube.com", "github.com"]);

	const ok = publishExtensionSchema.safeParse({
		kind: "extension",
		name: "Focus Mode",
		description: "Hides distracting sidebars.",
		matches: ["*.youtube.com"],
		css: "#secondary { display: none !important; }",
		runAt: "document-end",
		accentColor: "#38BDF8",
	});
	assert.equal(ok.success, true);
	if (ok.success) {
		assert.equal(ok.data.accentColor, "#38bdf8");
		assert.equal(ok.data.version, "1.0.0");
	}

	const noMatches = publishExtensionSchema.safeParse({
		kind: "extension",
		name: "Broken",
		matches: [],
		css: "body {}",
	});
	assert.equal(noMatches.success, false);
});

test("GET /api/store binds exact $1..$N SQL placeholders for both count and rows queries", async () => {
	const seen: { sql: string; params: unknown[] }[] = [];
	const mockPool = {
		query: async (sql: string, params: unknown[] = []) => {
			seen.push({ sql, params });
			const nums = [...sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1]));
			const max = nums.length ? Math.max(...nums) : 0;
			assert.equal(max, params.length, `SQL placeholder max $${max} !== params.length ${params.length}: ${sql}`);
			for (let i = 1; i <= max; i++) {
				assert.ok(nums.includes(i), `Missing placeholder $${i} in SQL: ${sql}`);
			}
			if (sql.includes("count(*) as total")) return { rows: [{ total: "1" }] };
			return {
				rows: [
					{
						id: "item-1",
						slug: "ocean-mist",
						kind: "theme",
						status: "published",
						user_id: "u1",
						name: "Ocean Mist",
						description: "Cool tones",
						version: "1.0.0",
						brightness: "dark",
						tags: ["dark"],
						payload: { palette: {} },
						featured: false,
						installs_count: 5,
						likes_count: 2,
						moderation_note: "",
						created_at: new Date("2026-12-08T00:00:00Z"),
						updated_at: new Date("2026-12-08T00:00:00Z"),
						author_name: "Alice",
						author_image: null,
						author_username: "alice",
						liked: false,
					},
				],
			};
		},
	} as unknown as Pool;

	const app = new Hono<Env>();
	registerStoreRoutes(app, {
		init: async () => ({
			pool: mockPool,
			auth: { api: { getSession: async () => null } },
		}),
		down: c => c.json({ error: "down" }, 503),
	});

	for (const qs of ["kind=theme", "kind=extension&sort=newest", "kind=theme&brightness=dark&q=ocean&by=alice&featured=1"]) {
		seen.length = 0;
		const res = await app.request(`http://localhost/api/store?${qs}`);
		assert.equal(res.status, 200, `GET /api/store?${qs} returned ${res.status}`);
		const body = (await res.json()) as { items: unknown[]; total: number; available: boolean };
		assert.equal(body.available, true);
		assert.equal(body.total, 1);
		assert.equal(body.items.length, 1);
		assert.equal(seen.length, 2);
	}
});
