/**
 * Entrypoint for Fracital's self-hosted community, domain-routing, TLS /ask
 * validator, and multi-brand Discord bot services on terp.
 *
 * Completely inactive unless COMMUNITY_ENABLED=1 is set in .env.
 */
import { loadCommunityConfig } from "./config.ts";
import { closeCommunityDb, configureCommunityDb, ensureCommunitySchema } from "./db.ts";
import { startCommunityBot, type CommunityBotHandle } from "./discord-bot.ts";
import { startDomainsValidator, type DomainsValidatorHandle } from "./domains-validator.ts";
import { startLinkRouteSync, type LinkRouteSyncHandle } from "./link-routes.ts";

let started = false;
let routeSync: LinkRouteSyncHandle | null = null;
let domainsValidator: DomainsValidatorHandle | null = null;
let communityBot: CommunityBotHandle | null = null;

export async function startCommunityServices(): Promise<void> {
	if (started) return;
	const cfg = loadCommunityConfig();
	if (!cfg.enabled) return;
	started = true;

	if (cfg.databaseUrl) {
		configureCommunityDb(cfg.databaseUrl);
		await ensureCommunitySchema().catch(err => {
			console.error("[community] schema init failed:", err instanceof Error ? err.message : err);
		});
	}

	routeSync = startLinkRouteSync(cfg.redisUrl);
	domainsValidator = startDomainsValidator(cfg);
	communityBot = await startCommunityBot(cfg, routeSync, domainsValidator.routed).catch(err => {
		console.error("[community] discord bot startup failed:", err instanceof Error ? err.message : err);
		return null;
	});
}

export async function stopCommunityServices(): Promise<void> {
	if (!started) return;
	started = false;
	communityBot?.stop();
	communityBot = null;
	domainsValidator?.stop();
	domainsValidator = null;
	routeSync?.stop();
	routeSync = null;
	await closeCommunityDb();
}
