import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_UNLIMITED_LINK_ROLE_IDS, loadCommunityConfig, resolveBrands } from "./community/config.ts";
import { hasUnlimitedLinks } from "./community/discord-bot.ts";
import { startDomainsValidator } from "./community/domains-validator.ts";
import { signHookBody, verifyHookBody } from "./community/holt-hook.ts";
import { monthWindow, normalizeDispenserUrl, quotaFor, resetCreditFor } from "./community/link-dispenser.ts";
import { normalizeDomain, routeFor, type Site } from "./community/link-routes.ts";

test("resolveBrands supports multi-brand abstract + fracital with default unlimited role 1580392290982301877", () => {
	const { brands, problems } = resolveBrands([
		{
			key: "abstract",
			name: "Abstract",
			guildId: "100000000000000001",
			home: true,
			roleIds: { verified: ["200000000000000001"] },
		},
		{
			key: "fracital",
			name: "Fracital",
			guildId: "100000000000000002",
			linksPerMonth: 4,
			roleIds: { verified: ["300000000000000001"] },
		},
		{
			key: "restricted",
			name: "Restricted",
			guildId: "100000000000000003",
			roleIds: { unlimitedLinks: [] },
		},
	]);
	assert.deepEqual(problems, []);
	assert.equal(brands.length, 3);
	assert.equal(brands[0].home, true);
	assert.deepEqual(brands[0].unlimitedLinkRoleIds, DEFAULT_UNLIMITED_LINK_ROLE_IDS);
	assert.deepEqual(brands[1].unlimitedLinkRoleIds, ["1580392290982301877"]);
	assert.equal(brands[1].linksPerMonth, 4);
	assert.deepEqual(brands[2].unlimitedLinkRoleIds, []);
	assert.equal(hasUnlimitedLinks(brands[1], ["1580392290982301877"]), true);
	assert.equal(hasUnlimitedLinks(brands[1], ["999999999999999999"]), false);
});

test("normalizeDomain and routeFor match exact and parent suffixes cleanly", () => {
	assert.equal(normalizeDomain("https://www.Example.ORG/foo"), "example.org");
	assert.equal(normalizeDomain("127.0.0.1"), null);
	assert.equal(normalizeDomain("not a host"), null);

	const routes = new Map<string, Site>([
		["fracit.al", "fracital"],
		["stomp.fracit.al", "stomp"],
		["abstracteducation.loan", "abstract"],
	]);
	assert.deepEqual(routeFor(routes, "www.fracit.al"), { domain: "fracit.al", site: "fracital" });
	assert.deepEqual(routeFor(routes, "sub.stomp.fracit.al"), { domain: "stomp.fracit.al", site: "stomp" });
	assert.equal(routeFor(routes, "unknown.example"), null);
});

test("link-dispenser quota math and URL normalization", () => {
	const brand = { linksPerMonth: 2 };
	assert.deepEqual(quotaFor(brand, 2), { limit: 2, used: 2, left: 0 });
	assert.deepEqual(quotaFor(brand, 2, 3), { limit: 5, used: 2, left: 3 });
	assert.equal(resetCreditFor(brand, quotaFor(brand, 2)), 2);
	assert.equal(resetCreditFor(brand, quotaFor(brand, 0, 4)), 0);
	assert.equal(normalizeDispenserUrl("coopsa.org/"), "https://coopsa.org");
	const { start, reset } = monthWindow(new Date("2026-12-13T12:00:00Z"));
	assert.equal(start.toISOString(), "2026-12-01T00:00:00.000Z");
	assert.equal(reset.toISOString(), "2027-01-01T00:00:00.000Z");
});

test("holt-hook HMAC signature verification accepts fresh valid signatures and rejects tampered/expired ones", () => {
	const secret = "s".repeat(40);
	const body = JSON.stringify({ type: 2 });
	const now = 1_800_000_000_000;
	const sig = signHookBody(secret, body, now);
	assert.equal(verifyHookBody(secret, body, sig, now + 10_000), true);
	assert.equal(verifyHookBody(secret, `${body}x`, sig, now + 10_000), false);
	assert.equal(verifyHookBody(secret, body, sig, now + 600_000), false);
});

test("domains validator /health and /ask approve allowlisted domains and deny unknown ones", async () => {
	const cfg = loadCommunityConfig({
		COMMUNITY_ENABLED: "1",
		DOMAINS_VALIDATOR_HOST: "127.0.0.1",
		DOMAINS_VALIDATOR_PORT: "0",
		DOMAINS_ALLOWED_HOSTS: "fracit.al,coopsa.org",
	});
	// Override port to 0 for ephemeral test port.
	cfg.domainsPort = 0;
	const handle = startDomainsValidator(cfg);
	await new Promise<void>(resolve => handle.server.once("listening", resolve));
	try {
		const addr = handle.server.address();
		assert.ok(addr && typeof addr === "object");
		const base = `http://127.0.0.1:${addr.port}`;

		const health = await fetch(`${base}/health`);
		assert.equal(health.status, 200);
		const healthJson = (await health.json()) as { ok: boolean; service: string };
		assert.equal(healthJson.ok, true);
		assert.equal(healthJson.service, "fracital-domains");

		const okRes = await fetch(`${base}/ask?target=edge&domain=sub.fracit.al`);
		assert.equal(okRes.status, 204);

		const denyRes = await fetch(`${base}/ask?target=edge&domain=unregistered.invalid`);
		assert.equal(denyRes.status, 403);

		const badRes = await fetch(`${base}/ask?target=edge`);
		assert.equal(badRes.status, 400);
	} finally {
		handle.stop();
	}
});
