/**
 * Headless multi-brand Discord bot hosted directly inside Fracital on terp.
 *
 * Receives relayed Discord slash commands and component interactions from
 * holt-discord.service over loopback HTTP (POST /holt-hook/commands,
 * /holt-hook/interaction, /holt-hook/event) verified by X-Holt-Signature.
 *
 * Serves both Fracital and Abstract (or any configured brand in COMMUNITY_BRANDS_JSON):
 *   - /links get|mine|plans (+ panel buttons + blocked-link reporting + unlimited role 1580392290982301877)
 *   - /linkadmin add|remove|list|panel|credit|reset
 *   - /domain add|set|remove|list|check|sync (updates terp.db Postgres + Redis linkroute:v1)
 *   - /manverify <user>
 */
import http from "node:http";
import {
	ActionRowBuilder,
	ButtonBuilder,
	type ButtonInteraction,
	ButtonStyle,
	type ChatInputCommandInteraction,
	Client,
	ClientUser,
	EmbedBuilder,
	InteractionContextType,
	MessageFlags,
	Partials,
	PermissionFlagsBits,
	Routes,
	SlashCommandBuilder,
	StringSelectMenuBuilder,
	type StringSelectMenuInteraction,
	type Interaction,
} from "discord.js";
import type { Brand, CommunityConfig } from "./config.ts";
import { SIGNATURE_HEADER, verifyHookBody } from "./holt-hook.ts";
import { addPoolLinks, creditLinks, dispenseLink, listPoolLinks, linksThisMonth, MAX_CREDIT, monthWindow, normalizeDispenserUrl, quotaThisMonth, REPORTS_TO_RETIRE, reportLink, retirePoolLinks } from "./link-dispenser.ts";
import { DEFAULT_SITE, isSite, listLinkRoutes, normalizeDomain, removeLinkRoute, SITES, SITE_NAMES, upsertLinkRoute, type LinkRouteSyncHandle, type Site } from "./link-routes.ts";
import type { RoutedDomains } from "./link-routes.ts";

const MAX_BODY = 1024 * 1024;
const GOLD = 0xf59e0b;
const LINK_ID_RE = /^[1-9]\d{0,9}$/;
const NOT_HERE = "The link dispenser is not set up for this server.";

type LinksInteraction = ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction;

function resetStamp(): string {
	const unix = Math.floor(monthWindow().reset.getTime() / 1000);
	return `<t:${unix}:R>`;
}

function memberRoleIds(interaction: LinksInteraction): string[] {
	const member = interaction.member;
	if (!member) return [];
	return Array.isArray(member.roles) ? member.roles : [...member.roles.cache.keys()];
}

export function hasUnlimitedLinks(brand: Brand, roleIds: string[]): boolean {
	return brand.unlimitedLinkRoleIds.length > 0 && brand.unlimitedLinkRoleIds.some(id => roleIds.includes(id));
}

function gateDenial(brand: Brand, interaction: LinksInteraction): string | null {
	if (interaction.guildId !== brand.guildId) return NOT_HERE;
	const roles = memberRoleIds(interaction);
	if (hasUnlimitedLinks(brand, roles)) return null;
	if (!brand.verifiedRoleIds.length) return null;
	return brand.verifiedRoleIds.some(id => roles.includes(id)) ? null : "Verify in this server first, then come back for your link.";
}

function dispenserPanel(brand: Brand) {
	const embed = new EmbedBuilder()
		.setColor(brand.color)
		.setTitle(`${brand.name} Link Dispenser`)
		.setDescription(
			[`Press **Get a link** for a fresh ${brand.name} link only you can see. You never get the same link twice.`, "", "**Links per month**", brand.home ? `Free: **${brand.linksPerMonth}**` : `Every verified member: **${brand.linksPerMonth}**`, "", "Links reset on the 1st of each month (UTC)."].join("\n"),
		);
	const row = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId("links:get").setStyle(ButtonStyle.Primary).setLabel("Get a link"), new ButtonBuilder().setCustomId("links:mine").setStyle(ButtonStyle.Secondary).setLabel("My links"));
	return { embeds: [embed], components: [row] };
}

function buildCommands() {
	const linksCmd = new SlashCommandBuilder()
		.setName("links")
		.setDescription("Get links from the link dispenser.")
		.setContexts(InteractionContextType.Guild)
		.addSubcommand(s => s.setName("get").setDescription("Get a new link (counts toward your monthly allowance)."))
		.addSubcommand(s => s.setName("mine").setDescription("Show the links you got this month and how many you have left."))
		.addSubcommand(s => s.setName("plans").setDescription("See the monthly link allowance."));

	const linkadminCmd = new SlashCommandBuilder()
		.setName("linkadmin")
		.setDescription("Manage the link dispenser pool and member allowances.")
		.setContexts(InteractionContextType.Guild)
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
		.addSubcommand(s =>
			s
				.setName("add")
				.setDescription("Add one or more URLs (space or newline separated) to this server's pool.")
				.addStringOption(o => o.setName("urls").setDescription("URLs to add").setRequired(true)),
		)
		.addSubcommand(s =>
			s
				.setName("remove")
				.setDescription("Retire one or more URLs from this server's pool.")
				.addStringOption(o => o.setName("urls").setDescription("URLs to retire").setRequired(true)),
		)
		.addSubcommand(s => s.setName("list").setDescription("List active links in this server's pool."))
		.addSubcommand(s => s.setName("panel").setDescription("Post the public link dispenser panel in this channel."))
		.addSubcommand(s =>
			s
				.setName("credit")
				.setDescription("Grant extra link draws to a member for this month.")
				.addUserOption(o => o.setName("user").setDescription("Member to credit").setRequired(true))
				.addIntegerOption(o => o.setName("amount").setDescription(`Extra links (1-${MAX_CREDIT})`).setMinValue(1).setMaxValue(MAX_CREDIT).setRequired(true))
				.addStringOption(o => o.setName("reason").setDescription("Optional reason")),
		)
		.addSubcommand(s =>
			s
				.setName("reset")
				.setDescription("Restore a member back to a full monthly allowance.")
				.addUserOption(o => o.setName("user").setDescription("Member to reset").setRequired(true))
				.addStringOption(o => o.setName("reason").setDescription("Optional reason")),
		);

	const siteChoices = SITES.map(s => ({ name: SITE_NAMES[s], value: s }));
	const domainCmd = new SlashCommandBuilder()
		.setName("domain")
		.setDescription("Manage edge link routing domains (terp.db linkroute:v1).")
		.setContexts(InteractionContextType.Guild)
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
		.addSubcommand(s =>
			s
				.setName("add")
				.setDescription("Register a domain to route to a site.")
				.addStringOption(o => o.setName("domain").setDescription("Domain name").setRequired(true))
				.addStringOption(o =>
					o
						.setName("site")
						.setDescription("Target site")
						.addChoices(...siteChoices),
				),
		)
		.addSubcommand(s =>
			s
				.setName("set")
				.setDescription("Change a registered domain's target site.")
				.addStringOption(o => o.setName("domain").setDescription("Domain name").setRequired(true))
				.addStringOption(o =>
					o
						.setName("site")
						.setDescription("Target site")
						.addChoices(...siteChoices)
						.setRequired(true),
				),
		)
		.addSubcommand(s =>
			s
				.setName("remove")
				.setDescription("Remove a domain from link routing.")
				.addStringOption(o => o.setName("domain").setDescription("Domain name").setRequired(true)),
		)
		.addSubcommand(s =>
			s
				.setName("list")
				.setDescription("List registered domains.")
				.addStringOption(o =>
					o
						.setName("site")
						.setDescription("Filter by site")
						.addChoices(...siteChoices),
				),
		)
		.addSubcommand(s => s.setName("sync").setDescription("Force a full Postgres -> Redis linkroute:v1 sync now."));

	const manverifyCmd = new SlashCommandBuilder()
		.setName("manverify")
		.setDescription("Manually grant this server's verified role(s) to a member.")
		.setContexts(InteractionContextType.Guild)
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
		.addUserOption(o => o.setName("user").setDescription("Member to verify").setRequired(true));

	return [linksCmd, linkadminCmd, domainCmd, manverifyCmd];
}

function readBody(req: http.IncomingMessage): Promise<string | null> {
	return new Promise(resolve => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				resolve(null);
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", () => resolve(null));
	});
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify(body));
}

export interface CommunityBotHandle {
	server: http.Server;
	stop(): void;
}

export async function startCommunityBot(cfg: CommunityConfig, routeSync: LinkRouteSyncHandle | null, routedDomains: RoutedDomains | null): Promise<CommunityBotHandle | null> {
	if (!cfg.botToken || !cfg.holtHookSecret || cfg.brands.length === 0) {
		console.log("[community-bot] botToken, holtHookSecret, or brands unset; skipping Discord bot hook server");
		return null;
	}

	const brandForGuild = (guildId: string | null | undefined): Brand | null => {
		if (!guildId) return null;
		return cfg.brands.find(b => b.guildId === guildId) ?? null;
	};

	const client = new Client({
		intents: [],
		partials: [Partials.Channel, Partials.GuildMember, Partials.User, Partials.Message],
	});
	client.token = cfg.botToken;
	client.rest.setToken(cfg.botToken);

	const rawUser = await client.rest.get(Routes.user());
	const botUser = new (ClientUser as unknown as new (c: Client, data: unknown) => ClientUser)(client, rawUser);
	client.user = botUser;

	for (const brand of cfg.brands) {
		const guild = await client.guilds.fetch({ guild: brand.guildId, force: true }).catch(() => null);
		if (!guild) {
			console.warn(`[community-bot] ${brand.name}: bot not in guild ${brand.guildId}`);
		} else {
			await guild.channels.fetch().catch(() => null);
			console.log(`[community-bot] ready for ${guild.name} (${brand.key})`);
		}
	}

	const commands = buildCommands();

	const handleLinksGet = async (interaction: LinksInteraction) => {
		const brand = brandForGuild(interaction.guildId);
		const denial = brand ? gateDenial(brand, interaction) : NOT_HERE;
		if (!brand || denial) return interaction.reply({ content: denial || NOT_HERE, flags: [MessageFlags.Ephemeral] });
		await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
		const unlimited = hasUnlimitedLinks(brand, memberRoleIds(interaction));
		const identity = { discordId: interaction.user.id, userId: null, plan: "free" as const };
		const result = await dispenseLink(brand, identity, new Date(), { unlimited });

		if (result.kind === "granted") {
			const embed = new EmbedBuilder()
				.setColor(brand.color)
				.setTitle("Your link")
				.setDescription(
					[`**${result.url}**`, "", `Open it, then press **Ctrl+E** (**⌘+E** on a Mac) to get into ${brand.name}. It remembers you after that.`, "This link was picked for you and won't be handed to you again. Keep it to yourself so it lasts longer. Blocked where you are? Press **Report blocked**."].join(
						"\n",
					),
				)
				.addFields({
					name: "This month",
					value: result.unlimited ? `Unlimited access (${result.used} drawn this month).` : `${result.left} of ${result.limit} links left. Resets ${resetStamp()}.`,
				});
			const report = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`links:report:${result.linkId}`).setStyle(ButtonStyle.Danger).setLabel("Report blocked"));
			return interaction.editReply({ embeds: [embed], components: [report] });
		}

		if (result.kind === "empty") {
			const quotaText = result.unlimited ? `unlimited access (${result.used} drawn this month)` : `${result.left} of ${result.limit} left this month`;
			return interaction.editReply({
				content: `No new ${brand.name} links are available right now, so nothing was taken from your allowance (${quotaText}). Staff add links regularly. Try again later.`,
			});
		}

		const embed = new EmbedBuilder().setColor(GOLD).setTitle(`You've used all ${result.limit} of your ${brand.name} links this month`).setDescription(`New links unlock ${resetStamp()}.`);
		return interaction.editReply({ embeds: [embed] });
	};

	const handleLinksMine = async (interaction: LinksInteraction) => {
		const brand = brandForGuild(interaction.guildId);
		const denial = brand ? gateDenial(brand, interaction) : NOT_HERE;
		if (!brand || denial) return interaction.reply({ content: denial || NOT_HERE, flags: [MessageFlags.Ephemeral] });
		await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
		const unlimited = hasUnlimitedLinks(brand, memberRoleIds(interaction));
		const identity = { discordId: interaction.user.id, userId: null, plan: "free" as const };
		const [links, quota] = await Promise.all([linksThisMonth(brand, identity), quotaThisMonth(brand, identity)]);
		const list = links.length ? links.map(l => `• ${l.retired ? `~~${l.url}~~ (retired)` : `${l.url}${l.reported ? " (you reported it)" : ""}`}`).join("\n") : `You haven't drawn any ${brand.name} links this month.`;
		const embed = new EmbedBuilder()
			.setColor(brand.color)
			.setTitle(`Your ${brand.name} links this month`)
			.setDescription(list.slice(0, 3500))
			.addFields({
				name: "Allowance",
				value: unlimited ? `Unlimited access (${quota.used} drawn this month).` : `${quota.left} of ${quota.limit} left. Resets ${resetStamp()}.`,
			});
		const reportable = links.filter(l => !l.retired && !l.reported).slice(0, 25);
		const picker = reportable.length
			? [
					new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
						new StringSelectMenuBuilder()
							.setCustomId("links:reportpick")
							.setPlaceholder("Report a blocked link")
							.addOptions(reportable.map(l => ({ label: l.url.replace(/^https?:\/\//, "").slice(0, 100), value: String(l.linkId) }))),
					),
				]
			: [];
		return interaction.editReply({ embeds: [embed], components: picker });
	};

	const handleLinksReport = async (interaction: LinksInteraction, linkId: number) => {
		const brand = brandForGuild(interaction.guildId);
		const denial = brand ? gateDenial(brand, interaction) : NOT_HERE;
		if (!brand || denial) return interaction.reply({ content: denial || NOT_HERE, flags: [MessageFlags.Ephemeral] });
		await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
		const identity = { discordId: interaction.user.id, userId: null, plan: "free" as const };
		const result = await reportLink(brand, identity, linkId);
		if (result.kind === "not-drawn") return interaction.editReply({ content: "You can only report links you got from the dispenser here." });
		if (result.kind === "already-retired") return interaction.editReply({ content: `${result.url} has already been retired. Thanks anyway.` });
		if (result.kind === "already-reported") return interaction.editReply({ content: `You already reported ${result.url}. Thanks!` });
		return interaction.editReply({
			content: result.retiredNow ? `Thanks. ${result.url} has been pulled from the dispenser.` : `Thanks. ${result.url} is reported as blocked. It's pulled automatically once ${REPORTS_TO_RETIRE} people report it.`,
		});
	};

	const handleLinksPlans = async (interaction: LinksInteraction) => {
		const brand = brandForGuild(interaction.guildId);
		if (!brand) return interaction.reply({ content: NOT_HERE, flags: [MessageFlags.Ephemeral] });
		const unlimited = hasUnlimitedLinks(brand, memberRoleIds(interaction));
		const desc = unlimited ? `**${brand.name}: Unlimited link access.**\n\nKeep your links to yourself so they last.` : `**${brand.name}: ${brand.linksPerMonth} link${brand.linksPerMonth === 1 ? "" : "s"} every month.**\n\nAllowances refill ${resetStamp()}. Keep your links to yourself so they last.`;
		const embed = new EmbedBuilder().setColor(brand.color).setTitle(`${brand.name} links`).setDescription(desc);
		return interaction.reply({ embeds: [embed], flags: [MessageFlags.Ephemeral] });
	};

	const handleLinkAdmin = async (interaction: ChatInputCommandInteraction) => {
		const brand = brandForGuild(interaction.guildId);
		if (!brand) return interaction.reply({ content: NOT_HERE, flags: [MessageFlags.Ephemeral] });
		const sub = interaction.options.getSubcommand();
		if (sub === "panel") {
			const panel = dispenserPanel(brand);
			if (interaction.channel && "send" in interaction.channel) {
				await interaction.channel.send(panel);
				return interaction.reply({ content: `Posted the ${brand.name} link dispenser panel.`, flags: [MessageFlags.Ephemeral] });
			}
			return interaction.reply({ content: "Cannot post in this channel.", flags: [MessageFlags.Ephemeral] });
		}
		await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
		if (sub === "add" || sub === "remove") {
			const raw = interaction.options.getString("urls", true);
			const urls = [
				...new Set(
					raw
						.split(/[\s,]+/)
						.map(normalizeDispenserUrl)
						.filter((u): u is string => Boolean(u)),
				),
			];
			if (!urls.length) return interaction.editReply({ content: "No valid URLs found." });
			if (sub === "add") {
				const r = await addPoolLinks(brand, urls, interaction.user.id);
				return interaction.editReply({ content: `${brand.name} pool updated: ${r.added} added, ${r.restored} restored, ${r.existing} already active.` });
			}
			const retired = await retirePoolLinks(brand, urls);
			return interaction.editReply({ content: `Retired ${retired} link(s) from ${brand.name}.` });
		}
		if (sub === "list") {
			const rows = await listPoolLinks(brand);
			if (!rows.length) return interaction.editReply({ content: `No active links in the ${brand.name} pool.` });
			const lines = rows.map(r => `• ${r.url} (${r.grants30d} grants, ${r.reports30d} reports)`);
			return interaction.editReply({ content: lines.join("\n").slice(0, 1950) });
		}
		if (sub === "credit" || sub === "reset") {
			const target = interaction.options.getUser("user", true);
			const reason = interaction.options.getString("reason");
			const amount = sub === "reset" ? "reset" : interaction.options.getInteger("amount", true);
			const identity = { discordId: target.id, userId: null, plan: "free" as const };
			const r = await creditLinks(brand, identity, amount, interaction.user.id, reason);
			return interaction.editReply({
				content: `Credited +${r.credited} link(s) to <@${target.id}> for ${brand.name} (${r.quota.left} of ${r.quota.limit} left this month).`,
			});
		}
	};

	const handleDomain = async (interaction: ChatInputCommandInteraction) => {
		const brand = brandForGuild(interaction.guildId);
		if (!brand) return interaction.reply({ content: NOT_HERE, flags: [MessageFlags.Ephemeral] });
		await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
		const sub = interaction.options.getSubcommand();

		if (sub === "sync") {
			const count = routeSync ? await routeSync.syncNow() : 0;
			await routedDomains?.refresh();
			return interaction.editReply({ content: `Synced ${count} domain route(s) to terp.db Redis (linkroute:v1).` });
		}
		if (sub === "list") {
			const filter = interaction.options.getString("site");
			const rows = await listLinkRoutes(isSite(filter) ? filter : undefined);
			if (!rows.length) return interaction.editReply({ content: "No registered domains." });
			const lines = rows.map(r => `• \`${r.domain}\` -> **${SITE_NAMES[r.site]}** (${r.brand})`);
			return interaction.editReply({ content: lines.join("\n").slice(0, 1950) });
		}
		const raw = interaction.options.getString("domain", true);
		const domain = normalizeDomain(raw);
		if (!domain) return interaction.editReply({ content: `Invalid domain: \`${raw}\`` });

		if (sub === "remove") {
			const removed = await removeLinkRoute(domain);
			if (!removed) return interaction.editReply({ content: `\`${domain}\` is not registered.` });
			await routeSync?.deleteRoute(domain);
			await routedDomains?.refresh();
			return interaction.editReply({ content: `Removed \`${domain}\` from link routing.` });
		}
		const siteRaw = interaction.options.getString("site");
		const site: Site = isSite(siteRaw) ? siteRaw : DEFAULT_SITE;
		await upsertLinkRoute(domain, site, brand.key, interaction.user.id);
		await routeSync?.pushRoute(domain, site);
		await routedDomains?.refresh();
		return interaction.editReply({ content: `Routed \`${domain}\` -> **${SITE_NAMES[site]}**.` });
	};

	const handleManverify = async (interaction: ChatInputCommandInteraction) => {
		const brand = brandForGuild(interaction.guildId);
		if (!brand) return interaction.reply({ content: NOT_HERE, flags: [MessageFlags.Ephemeral] });
		if (!brand.verifiedRoleIds.length) return interaction.reply({ content: "No verified role is configured for this server.", flags: [MessageFlags.Ephemeral] });
		await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
		const target = interaction.options.getUser("user", true);
		const guild = await client.guilds.fetch(brand.guildId);
		const member = await guild.members.fetch(target.id);
		await member.roles.add(brand.verifiedRoleIds);
		return interaction.editReply({ content: `Granted verified role(s) to <@${target.id}> in ${brand.name}.` });
	};

	client.on("interactionCreate", async (interaction: Interaction) => {
		try {
			if (interaction.isChatInputCommand()) {
				if (interaction.commandName === "links") {
					const sub = interaction.options.getSubcommand();
					if (sub === "get") await handleLinksGet(interaction);
					else if (sub === "mine") await handleLinksMine(interaction);
					else if (sub === "plans") await handleLinksPlans(interaction);
				} else if (interaction.commandName === "linkadmin") {
					await handleLinkAdmin(interaction);
				} else if (interaction.commandName === "domain") {
					await handleDomain(interaction);
				} else if (interaction.commandName === "manverify") {
					await handleManverify(interaction);
				}
			} else if (interaction.isButton()) {
				const [, action = "", arg = ""] = interaction.customId.split(":");
				if (action === "get") await handleLinksGet(interaction);
				else if (action === "mine") await handleLinksMine(interaction);
				else if (action === "plans") await handleLinksPlans(interaction);
				else if (action === "report" && LINK_ID_RE.test(arg)) await handleLinksReport(interaction, Number(arg));
			} else if (interaction.isStringSelectMenu()) {
				const [, action = ""] = interaction.customId.split(":");
				const value = interaction.values[0] || "";
				if (action === "reportpick" && LINK_ID_RE.test(value)) await handleLinksReport(interaction, Number(value));
			}
		} catch (err) {
			console.error("[community-bot] interaction error:", err instanceof Error ? err.message : err);
		}
	});

	const described = {
		guild: [] as ReturnType<SlashCommandBuilder["toJSON"]>[],
		global: commands.map(c => c.toJSON()),
		components: ["links"],
	};

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url || "/", "http://127.0.0.1");
		if (url.pathname === "/health") return sendJson(res, 200, { ok: true, service: "fracital-community" });
		if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
		const body = await readBody(req);
		if (body === null) return sendJson(res, 413, { error: "body too large" });
		if (!verifyHookBody(cfg.holtHookSecret, body, req.headers[SIGNATURE_HEADER])) {
			return sendJson(res, 403, { error: "bad signature" });
		}
		if (url.pathname === "/holt-hook/commands") {
			return sendJson(res, 200, described);
		}
		if (url.pathname === "/holt-hook/interaction") {
			try {
				const payload = JSON.parse(body || "{}") as { interaction?: Record<string, unknown> };
				const interaction = payload.interaction;
				if (!interaction || typeof interaction.id !== "string") return sendJson(res, 400, { error: "bad interaction" });
				sendJson(res, 202, { ok: true });
				const actions = (client as unknown as { actions: { InteractionCreate: { handle(d: unknown): void } } }).actions;
				actions.InteractionCreate.handle(interaction);
				return;
			} catch (err) {
				console.error("[community-bot] bad interaction payload:", err instanceof Error ? err.message : err);
				return sendJson(res, 400, { error: "bad payload" });
			}
		}
		if (url.pathname === "/holt-hook/event") {
			return sendJson(res, 202, { ok: true });
		}
		return sendJson(res, 404, { error: "not found" });
	});

	server.listen(cfg.holtHookPort, "127.0.0.1", () => {
		console.log(`[community-bot] listening for holt relays on http://127.0.0.1:${cfg.holtHookPort} as ${botUser.tag}`);
	});

	return {
		server,
		stop() {
			server.close();
			client.destroy();
		},
	};
}
