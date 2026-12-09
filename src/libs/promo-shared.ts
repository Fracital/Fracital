/** Pure, environment-agnostic types, helpers, and presets shared by the server and client Promo Creator. */

export type PromoStatus = "draft" | "scheduled" | "running" | "ended";
export type PromoMode = "instant" | "raffle";
export type PromoMatchLogic = "all" | "any";
export type PromoRewardType = "premium" | "badge" | "custom";
export type PromoActionKind = "songs_played" | "games_played" | "comments_posted" | "store_published" | "account_linked";
export type PromoDropMode = "checkin" | "signup";

export type PromoTrigger = { type: "streak"; days: number } | { type: "time"; minutes: number } | { type: "action"; action: PromoActionKind; target: number } | { type: "drop"; claimMode: PromoDropMode };

export interface AdminPromoCampaign {
	id: string;
	title: string;
	subtitle: string;
	accent: string;
	mode: PromoMode;
	status: PromoStatus;
	active: boolean;
	filled: boolean;
	startsAt: string | null;
	endsAt: string | null;
	slots: number;
	unlimitedSlots: boolean;
	matchLogic: PromoMatchLogic;
	triggers: PromoTrigger[];
	rewardType: PromoRewardType;
	rewardDays: number;
	badgeTitle: string | null;
	badgeColor: string | null;
	customTitle: string | null;
	customInstructions: string | null;
	showOnHome: boolean;
	entryCount: number;
	winnerCount: number;
	pendingFulfillment: number;
	createdAt: string;
	updatedAt: string;
}

export interface AdminPromoCampaignInput {
	title: string;
	subtitle: string;
	accent: string;
	mode?: PromoMode;
	status?: PromoStatus;
	startsAt: string | null;
	endsAt: string | null;
	slots: number;
	unlimitedSlots: boolean;
	matchLogic: PromoMatchLogic;
	triggers: PromoTrigger[];
	rewardType: PromoRewardType;
	rewardDays: number;
	badgeTitle: string | null;
	badgeColor: string | null;
	customTitle: string | null;
	customInstructions: string | null;
	showOnHome: boolean;
}

export interface AdminPromoEntry {
	promoId: string;
	userId: string;
	enteredAt: string;
	name: string;
	email: string;
	username: string | null;
	streak: number;
	progressSummary: string | null;
	won: boolean;
}

export interface AdminPromoEntryWinner {
	promoId: string;
	userId: string;
	rank: number;
	wonAt: string;
	name: string;
	email: string;
	username: string | null;
	premiumUntil: string | null;
	streak: number;
	fulfilled: boolean;
	fulfilledAt: string | null;
	fulfillmentNote: string | null;
	claimContact: string | null;
	progressSummary: string | null;
}

export interface PublicPromoSummary {
	id: string;
	runKey: string;
	title: string;
	subtitle: string;
	accent: string;
	mode: PromoMode;
	rewardType: PromoRewardType;
	rewardDays: number;
	rewardLabel: string;
	ruleSummary: string;
	hasCheckinDrop: boolean;
	slots: number;
	unlimitedSlots: boolean;
	slotsLeft: number | null;
	entryCount: number;
	endsAt: string | null;
	/** Legacy streak fields for backwards compatibility with older clients. */
	need: number;
}

export interface UserPromoTriggerProgress {
	trigger: PromoTrigger;
	label: string;
	current: number;
	target: number;
	met: boolean;
}

export interface UserPromoState {
	id: string;
	title: string;
	subtitle: string;
	accent: string;
	mode: PromoMode;
	rewardType: PromoRewardType;
	rewardLabel: string;
	customInstructions: string | null;
	matchLogic: PromoMatchLogic;
	triggers: UserPromoTriggerProgress[];
	slots: number;
	unlimitedSlots: boolean;
	slotsLeft: number | null;
	entryCount: number;
	endsAt: string | null;
	ended: boolean;
	entered: boolean;
	enteredAt: string | null;
	won: boolean;
	wonAt: string | null;
	fulfilled: boolean;
	claimContact: string | null;
	canClaim: boolean;
}

export const PROMO_ACTION_LABELS: Record<PromoActionKind, string> = {
	songs_played: "Songs played",
	games_played: "Games played",
	comments_posted: "Comments posted",
	store_published: "Approved store items",
	account_linked: "Linked Last.fm / Discord",
};

export const PROMO_ACCENTS = ["#fb74fe", "#fbbf24", "#38bdf8", "#34d399", "#f87171", "#a78bfa"] as const;

export function describeTrigger(t: PromoTrigger, mode: PromoMode = "instant"): string {
	switch (t.type) {
		case "streak":
			return `${t.days}-day streak`;
		case "time":
			return t.minutes >= 60 ? `${Number((t.minutes / 60).toFixed(1))}h active` : `${t.minutes}m active`;
		case "action":
			return `${t.target} ${PROMO_ACTION_LABELS[t.action] ?? t.action}`;
		case "drop":
			return t.claimMode === "signup" ? "Sign up during window" : mode === "raffle" ? "Enter during window" : "Check in during window";
	}
}

export function describeRuleList(triggers: PromoTrigger[], matchLogic: PromoMatchLogic, mode: PromoMode = "instant"): string {
	if (!triggers.length) return "No trigger set";
	return triggers.map(t => describeTrigger(t, mode)).join(matchLogic === "any" ? " or " : " + ");
}

export function describeReward(p: Pick<AdminPromoCampaignInput, "rewardType" | "rewardDays" | "badgeTitle" | "customTitle">): string {
	if (p.rewardType === "premium") return `${p.rewardDays} days of Premium`;
	if (p.rewardType === "badge") return `${p.badgeTitle?.trim() || "Promo"} Badge`;
	return p.customTitle?.trim() || "Custom Prize";
}

export const PROMO_PRESETS: { id: string; label: string; data: AdminPromoCampaignInput }[] = [
	{
		id: "raffle-giveaway",
		label: "Enter-to-Win Giveaway",
		data: {
			title: "1,000 Robux Giveaway",
			subtitle: "Enter before the giveaway closes for a chance to win 1,000 Robux!",
			accent: "#a78bfa",
			mode: "raffle",
			status: "draft",
			startsAt: null,
			endsAt: null,
			slots: 1,
			unlimitedSlots: false,
			matchLogic: "all",
			triggers: [{ type: "drop", claimMode: "checkin" }],
			rewardType: "custom",
			rewardDays: 30,
			badgeTitle: null,
			badgeColor: "#a78bfa",
			customTitle: "1,000 Robux Gift Code",
			customInstructions: "Enter your Discord tag or Roblox username so we can send your prize.",
			showOnHome: true,
		},
	},
	{
		id: "robux-sprint",
		label: "Robux Listening Sprint",
		data: {
			title: "1,000 Robux Listening Sprint",
			subtitle: "First 10 listeners to play 30 songs and spend 1 hour active win 1,000 Robux!",
			accent: "#fbbf24",
			status: "draft",
			startsAt: null,
			endsAt: null,
			slots: 10,
			unlimitedSlots: false,
			matchLogic: "all",
			triggers: [
				{ type: "action", action: "songs_played", target: 30 },
				{ type: "time", minutes: 60 },
			],
			rewardType: "custom",
			rewardDays: 30,
			badgeTitle: null,
			badgeColor: "#fbbf24",
			customTitle: "1,000 Robux Gift Code",
			customInstructions: "Enter your Discord tag or Roblox username so we can send your code.",
			showOnHome: true,
		},
	},
	{
		id: "streak-week",
		label: "5-Day School Streak",
		data: {
			title: "5-Day Streak Challenge",
			subtitle: "Keep a 5-day streak (10 min/day; weekends never break a streak) to earn 30 days of Premium.",
			accent: "#fb74fe",
			status: "draft",
			startsAt: null,
			endsAt: null,
			slots: 25,
			unlimitedSlots: false,
			matchLogic: "all",
			triggers: [{ type: "streak", days: 5 }],
			rewardType: "premium",
			rewardDays: 30,
			badgeTitle: null,
			badgeColor: "#fb74fe",
			customTitle: null,
			customInstructions: null,
			showOnHome: true,
		},
	},
	{
		id: "midnight-drop",
		label: "Timed Drop Badge",
		data: {
			title: "Limited Drop Badge",
			subtitle: "Check in while the window is open to claim an exclusive profile badge.",
			accent: "#38bdf8",
			status: "draft",
			startsAt: null,
			endsAt: null,
			slots: 100,
			unlimitedSlots: true,
			matchLogic: "all",
			triggers: [{ type: "drop", claimMode: "checkin" }],
			rewardType: "badge",
			rewardDays: 14,
			badgeTitle: "Early Supporter",
			badgeColor: "#38bdf8",
			customTitle: null,
			customInstructions: null,
			showOnHome: true,
		},
	},
	{
		id: "creator-jam",
		label: "Store Creator Giveaway",
		data: {
			title: "Theme & Extension Jam",
			subtitle: "Publish an approved theme or extension to the Store to win a custom prize.",
			accent: "#34d399",
			status: "draft",
			startsAt: null,
			endsAt: null,
			slots: 15,
			unlimitedSlots: false,
			matchLogic: "all",
			triggers: [{ type: "action", action: "store_published", target: 1 }],
			rewardType: "custom",
			rewardDays: 30,
			badgeTitle: null,
			badgeColor: "#34d399",
			customTitle: "1 Month Discord Nitro",
			customInstructions: "Leave your Discord username when you claim so staff can DM your Nitro gift.",
			showOnHome: true,
		},
	},
];
