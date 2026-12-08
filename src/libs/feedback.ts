/** Client for the in-house feature request & feedback board (about:feedback) and admin triage (about:admin). */
import { meFetch } from "./auth";

export const REQUEST_TYPES = ["feature", "improvement", "content", "bug"] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

export const REQUEST_TYPE_META: Record<RequestType, { label: string; short: string; desc: string }> = {
	feature: { label: "New Feature", short: "Feature", desc: "Something Fracital doesn't do yet" },
	improvement: { label: "Improvement", short: "Improvement", desc: "Make an existing tool faster or nicer" },
	content: { label: "Game / Music", short: "Game / Music", desc: "Catalog, uploader, or player request" },
	bug: { label: "Bug Report", short: "Bug", desc: "Something feels broken or off" },
};

export const REQUEST_CATEGORIES = ["Browser / Proxy", "Music", "Games", "Themes & UI", "Files & Studio", "Other"] as const;
export type RequestCategory = (typeof REQUEST_CATEGORIES)[number];

export const REQUEST_STATUSES = ["new", "reviewing", "planned", "shipped", "declined"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export const REQUEST_STATUS_LABELS: Record<RequestStatus, string> = {
	new: "New",
	reviewing: "Reviewing",
	planned: "Planned",
	shipped: "Shipped",
	declined: "Declined",
};

export interface FeatureRequestAuthor {
	id: string;
	name: string;
	username: string | null;
	image: string | null;
	email?: string | null;
}

export interface FeatureRequest {
	id: number;
	type: RequestType;
	category: string;
	title: string;
	body: string;
	status: RequestStatus;
	isPublic: boolean;
	adminReply: string;
	votes: number;
	voted: boolean;
	mine: boolean;
	canDelete: boolean;
	createdAt: string;
	updatedAt: string;
	author: FeatureRequestAuthor;
	env?: string | null;
}

export interface FeedbackListResponse {
	requests: FeatureRequest[];
	viewer: { signedIn: boolean; isAdmin: boolean };
}

export const feedbackApi = {
	list: async (): Promise<FeedbackListResponse> => {
		const res = await meFetch<Partial<FeedbackListResponse>>("/api/feedback");
		if (!Array.isArray(res?.requests)) {
			throw new Error("Feedback service is unavailable. Restart the server if you just updated.");
		}
		return {
			requests: res.requests,
			viewer: res.viewer ?? { signedIn: false, isAdmin: false },
		};
	},
	create: (body: { type: RequestType; category: RequestCategory; title: string; body: string; env?: string | null }) =>
		meFetch<{ request: FeatureRequest }>("/api/me/feedback", { method: "POST", body: JSON.stringify(body) }),
	vote: (id: number, voted: boolean) => meFetch<{ ok: true; votes: number; voted: boolean }>(`/api/me/feedback/${id}/vote`, { method: voted ? "POST" : "DELETE" }),
	removeOwn: (id: number) => meFetch<{ ok: true }>(`/api/me/feedback/${id}`, { method: "DELETE" }),
	adminList: async (): Promise<{ requests: FeatureRequest[] }> => {
		const res = await meFetch<{ requests?: FeatureRequest[] }>("/api/admin/feedback");
		if (!Array.isArray(res?.requests)) {
			throw new Error("Admin feedback endpoint is unavailable. Restart the server if you just updated.");
		}
		return { requests: res.requests };
	},
	adminUpdate: (id: number, patch: { status?: RequestStatus; isPublic?: boolean; adminReply?: string; type?: RequestType; category?: RequestCategory }) =>
		meFetch<{ request: FeatureRequest }>(`/api/admin/feedback/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
	adminDelete: (id: number) => meFetch<{ ok: true }>(`/api/admin/feedback/${id}`, { method: "DELETE" }),
};
