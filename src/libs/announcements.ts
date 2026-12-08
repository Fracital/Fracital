/** Client API wrapper for live push toasts & announcements (sealed via cryptoFetch / meFetch). */
import { cryptoFetch } from "./api-crypto-fetch";
import { meFetch } from "./auth";
import type { AdminAnnouncement, AdminAnnouncementInput, PublicAnnouncement } from "./announcements-shared";

export * from "./announcements-shared";

export const ANNOUNCEMENTS_CHANGED_EVENT = "fracital:announcements-changed";

/** Triggers an immediate refresh in the local browser's AnnouncementHost after an admin push or takedown. */
export function notifyAnnouncementsChanged() {
	if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(ANNOUNCEMENTS_CHANGED_EVENT));
}

export async function fetchLiveAnnouncements(): Promise<{ version: number; announcements: PublicAnnouncement[] }> {
	const res = await cryptoFetch("/api/announcements", { credentials: "include", cache: "no-store" });
	if (!res.ok) return { version: 0, announcements: [] };
	const data = (await res.json().catch(() => null)) as { version?: number; announcements?: PublicAnnouncement[] } | null;
	return {
		version: typeof data?.version === "number" ? data.version : 0,
		announcements: Array.isArray(data?.announcements) ? data.announcements : [],
	};
}

export const adminAnnouncements = {
	list: () => meFetch<{ announcements: AdminAnnouncement[] }>("/api/admin/announcements"),
	create: async (input: AdminAnnouncementInput) => {
		const res = await meFetch<{ announcement: AdminAnnouncement }>("/api/admin/announcements", { method: "POST", body: JSON.stringify(input) });
		notifyAnnouncementsChanged();
		return res;
	},
	update: async (id: string, input: AdminAnnouncementInput) => {
		const res = await meFetch<{ announcement: AdminAnnouncement }>(`/api/admin/announcements/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(input) });
		notifyAnnouncementsChanged();
		return res;
	},
	pushLive: async (id: string) => {
		const res = await meFetch<{ announcement: AdminAnnouncement }>(`/api/admin/announcements/${encodeURIComponent(id)}/push`, { method: "POST" });
		notifyAnnouncementsChanged();
		return res;
	},
	takeDown: async (id: string) => {
		const res = await meFetch<{ announcement: AdminAnnouncement }>(`/api/admin/announcements/${encodeURIComponent(id)}/takedown`, { method: "POST" });
		notifyAnnouncementsChanged();
		return res;
	},
	takeDownAll: async () => {
		const res = await meFetch<{ ok: true; count: number }>("/api/admin/announcements/takedown-all", { method: "POST" });
		notifyAnnouncementsChanged();
		return res;
	},
	remove: async (id: string) => {
		const res = await meFetch<{ ok: true }>(`/api/admin/announcements/${encodeURIComponent(id)}`, { method: "DELETE" });
		notifyAnnouncementsChanged();
		return res;
	},
};
