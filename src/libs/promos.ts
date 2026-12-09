/** Client API wrapper for the Fracital Promo Creator. */
import { meFetch } from "./auth";
import type { AdminPromoCampaign, AdminPromoCampaignInput, AdminPromoEntry, AdminPromoEntryWinner, PromoStatus, UserPromoState } from "./promo-shared";

export * from "./promo-shared";

export const adminPromos = {
	list: () => meFetch<{ promos: AdminPromoCampaign[]; winners: AdminPromoEntryWinner[]; entries: AdminPromoEntry[] }>("/api/admin/promos"),
	create: (input: AdminPromoCampaignInput) => meFetch<{ promo: AdminPromoCampaign }>("/api/admin/promos", { method: "POST", body: JSON.stringify(input) }),
	update: (id: string, input: AdminPromoCampaignInput) => meFetch<{ promo: AdminPromoCampaign }>(`/api/admin/promos/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(input) }),
	setStatus: (id: string, status: PromoStatus) => meFetch<{ ok: true }>(`/api/admin/promos/${encodeURIComponent(id)}/status`, { method: "POST", body: JSON.stringify({ status }) }),
	remove: (id: string) => meFetch<{ ok: true }>(`/api/admin/promos/${encodeURIComponent(id)}`, { method: "DELETE" }),
	drawWinners: (promoId: string, opts: { count?: number; closePromo?: boolean } = {}) =>
		meFetch<{ ok: true; drawn: number; winnerUserIds: string[] }>(`/api/admin/promos/${encodeURIComponent(promoId)}/draw`, {
			method: "POST",
			body: JSON.stringify(opts),
		}),
	removeEntry: (promoId: string, userId: string) =>
		meFetch<{ ok: true }>(`/api/admin/promos/${encodeURIComponent(promoId)}/entries/${encodeURIComponent(userId)}`, {
			method: "DELETE",
		}),
	setWinnerFulfilled: (promoId: string, userId: string, fulfilled: boolean, note?: string) =>
		meFetch<{ ok: true }>(`/api/admin/promos/${encodeURIComponent(promoId)}/winners/${encodeURIComponent(userId)}`, {
			method: "PATCH",
			body: JSON.stringify({ fulfilled, note }),
		}),
	revokeWinner: (promoId: string, userId: string) =>
		meFetch<{ ok: true }>(`/api/admin/promos/${encodeURIComponent(promoId)}/winners/${encodeURIComponent(userId)}`, {
			method: "DELETE",
		}),
};

export const userPromos = {
	list: () => meFetch<{ promos: UserPromoState[] }>("/api/me/promos"),
	claim: (promoId: string, contact?: string) =>
		meFetch<{ ok: true; won: boolean; entered?: boolean; promo?: UserPromoState }>(`/api/me/promos/${encodeURIComponent(promoId)}/claim`, {
			method: "POST",
			body: JSON.stringify({ contact }),
		}),
};
