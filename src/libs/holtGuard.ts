import { create } from "zustand";
import { cryptoFetch } from "./api-crypto-fetch";
import { getCloakShadowRoot } from "./cloak";

export interface HoltDetection {
	extensions: string[];
	vendors: string[];
	teacherDetected: boolean;
	botFlags: number;
	tm: string;
	gpu: string;
	env: {
		sw: number;
		sh: number;
		dpr: number;
		hc: number;
		lang: string;
	};
	referer: string;
}

export interface HoltDetectResponse {
	vendors?: string[];
	detectedExtensions?: string[];
	teacherDetected?: boolean;
	filterVendorReferer?: boolean;
	permanentDecoyReferer?: boolean;
	scraperUa?: boolean;
	headerAnomaly?: boolean;
	decoyRecommended?: boolean;
	botScore?: number;
	riskLevel?: string;
	recommendedAction?: string;
}

export interface HoltUnblockedEntry {
	url: string;
	blockedVendors?: string[];
	score?: number;
	[key: string]: unknown;
}

export interface HoltUnblockedResponse {
	targetVendors?: string[];
	teacherDetected?: boolean;
	decoyRecommended?: boolean;
	totalCandidates?: number;
	unblockedCount?: number;
	bestUrl?: string | null;
	unblocked?: Array<string | HoltUnblockedEntry>;
	blocked?: Array<string | HoltUnblockedEntry>;
	detection?: HoltDetection;
}

export interface HoltGateResponse {
	decision?: string;
	status?: string;
	action?: string;
	decoy?: boolean;
	token?: string;
	nonce?: string;
	salt?: string;
	rounds?: number;
}

export interface HoltClientApi {
	version?: string;
	probes?: unknown[];
	detect: (opts?: { timeoutMs?: number }) => Promise<HoltDetection>;
	findUnblocked: (opts?: { apiBase?: string; vendors?: string[]; urls?: string[]; nocache?: boolean; maxResults?: number; timeoutMs?: number }) => Promise<HoltUnblockedResponse>;
	solveProof: (nonce: string, salt: string, rounds: number, tm: string, botFlags: number, bs?: string) => Promise<string>;
	runGate: (opts?: { apiBase?: string; timeoutMs?: number }) => Promise<HoltGateResponse>;
	mintWispTicket: (opts?: { apiBase?: string; ttlSec?: number }) => Promise<unknown>;
	botFlags: (gpu?: string) => number;
}

declare global {
	interface Window {
		HoltClient?: HoltClientApi;
	}
}

export type HoltGuardStatus = "idle" | "checking" | "ready" | "cover" | "error";

interface HoltGuardState {
	status: HoltGuardStatus;
	vendors: string[];
	extensions: string[];
	teacherDetected: boolean;
	decoyRecommended: boolean;
	riskLevel: string | null;
	lastCheckedAt: number | null;
}

export const useHoltGuardStore = create<HoltGuardState>()(() => ({
	status: "idle",
	vendors: [],
	extensions: [],
	teacherDetected: false,
	decoyRecommended: false,
	riskLevel: null,
	lastCheckedAt: null,
}));

const DETECT_SCRIPT_SRC = "/_holt/api/filter/detect.js";
const GATE_URL = "/_holt/api/t/gate?format=json";
const COVER_URL = "/_holt/api/t/cover";
const DETECT_URL = "/_holt/api/filter/detect";
const UNBLOCKED_URL = "/_holt/api/filter/unblocked";
const LINKS_POOL_URL = "/api/links/pool";

function isLocalHostname(hostname: string): boolean {
	const h = hostname.trim().toLowerCase();
	return !h || h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

/**
 * Decides whether a direct-host visitor should be routed to the educational cover page.
 * Decoy/embedded shadow-root hosts and local dev hosts always return false.
 */
export function shouldRouteToCover(res: Partial<HoltDetectResponse> | null | undefined, opts: { isCloaked: boolean; hostname: string }): boolean {
	if (opts.isCloaked || isLocalHostname(opts.hostname)) return false;
	if (!res) return false;
	return res.teacherDetected === true || res.filterVendorReferer === true || res.permanentDecoyReferer === true || res.recommendedAction === "cover";
}

let clientPromise: Promise<HoltClientApi | null> | null = null;

/**
 * Loads `/_holt/api/filter/detect.js` once and resolves to `window.HoltClient`,
 * or `null` on error or timeout.
 */
export function loadHoltClient(timeoutMs = 4000): Promise<HoltClientApi | null> {
	if (typeof window === "undefined") return Promise.resolve(null);
	if (window.HoltClient) return Promise.resolve(window.HoltClient);
	if (clientPromise) return clientPromise;

	clientPromise = new Promise<HoltClientApi | null>(resolve => {
		let settled = false;
		const finish = (api: HoltClientApi | null) => {
			if (settled) return;
			settled = true;
			window.clearTimeout(timer);
			if (!api) clientPromise = null;
			resolve(api);
		};
		const timer = window.setTimeout(() => finish(window.HoltClient ?? null), timeoutMs);
		const existing = document.querySelector<HTMLScriptElement>(`script[src="${DETECT_SCRIPT_SRC}"]`);
		if (existing) {
			existing.addEventListener("load", () => finish(window.HoltClient ?? null), { once: true });
			existing.addEventListener("error", () => finish(null), { once: true });
			return;
		}
		const script = document.createElement("script");
		script.src = DETECT_SCRIPT_SRC;
		script.async = true;
		script.addEventListener("load", () => finish(window.HoltClient ?? null), { once: true });
		script.addEventListener("error", () => finish(null), { once: true });
		(document.head || document.documentElement).appendChild(script);
	});
	return clientPromise;
}

let guardStarted = false;

/**
 * Runs the Holt client guard once on direct hosts (never inside decoy shadow roots,
 * ad frames, or local dev hosts). Routes teacher extensions and filter-vendor referrers
 * to `/_holt/api/t/cover`.
 */
export function scheduleHoltClientGuard(): void {
	if (guardStarted || typeof window === "undefined") return;
	if (window.location.pathname === "/_/v") return;
	if (getCloakShadowRoot()) return;
	if (isLocalHostname(window.location.hostname)) return;
	guardStarted = true;

	void (async () => {
		useHoltGuardStore.setState({ status: "checking" });
		let gateData: HoltGateResponse | null = null;
		try {
			const gateRes = await fetch(GATE_URL, { credentials: "same-origin", cache: "no-store" });
			if (gateRes.ok) {
				gateData = (await gateRes.json()) as HoltGateResponse;
				if (
					gateData?.decision === "cover" ||
					gateData?.action === "cover" ||
					gateData?.status === "cover" ||
					gateData?.decoy === true
				) {
					useHoltGuardStore.setState({ status: "cover", decoyRecommended: true, lastCheckedAt: Date.now() });
					window.location.replace(COVER_URL);
					return;
				}
			}
		} catch {
			// Continue with client extension detection when gate endpoint is unavailable.
		}

		try {
			const client = await loadHoltClient();
			if (!client) {
				useHoltGuardStore.setState({ status: "error", lastCheckedAt: Date.now() });
				return;
			}
			const det = await client.detect();
			if (gateData?.decision === "challenge" || gateData?.status === "challenge") {
				void client.runGate().catch(() => undefined);
			}
			let detectRes: HoltDetectResponse | null = null;
			try {
				const res = await fetch(DETECT_URL, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					credentials: "same-origin",
					body: JSON.stringify({
						extensions: det.extensions,
						botFlags: det.botFlags,
						referer: det.referer || document.referrer || "",
						userAgent: navigator.userAgent || "",
					}),
				});
				if (res.ok) detectRes = (await res.json()) as HoltDetectResponse;
			} catch {
				// Keep raw client extension probe results even if server scoring fails.
			}

			const vendors = Array.isArray(detectRes?.vendors) ? detectRes.vendors : det.vendors;
			const extensions = Array.isArray(detectRes?.detectedExtensions) ? detectRes.detectedExtensions : det.extensions;
			const teacherDetected = Boolean(detectRes?.teacherDetected ?? det.teacherDetected);
			const decoyRecommended = Boolean(detectRes?.decoyRecommended);

			useHoltGuardStore.setState({
				status: "ready",
				vendors,
				extensions,
				teacherDetected,
				decoyRecommended,
				riskLevel: typeof detectRes?.riskLevel === "string" ? detectRes.riskLevel : null,
				lastCheckedAt: Date.now(),
			});

			if (shouldRouteToCover(detectRes, { isCloaked: Boolean(getCloakShadowRoot()), hostname: window.location.hostname })) {
				useHoltGuardStore.setState({ status: "cover", decoyRecommended: true });
				window.location.replace(COVER_URL);
			}
		} catch {
			useHoltGuardStore.setState({ status: "error", lastCheckedAt: Date.now() });
		}
	})();
}

/**
 * Checks candidate URLs against Holt's live filter engine for the visitor's detected
 * school filter. Fetches candidates from `/api/links/pool` when `opts.urls` is omitted.
 */
export async function findUnblockedLinks(opts?: { urls?: string[]; vendors?: string[]; nocache?: boolean; maxResults?: number }): Promise<HoltUnblockedResponse | null> {
	if (typeof window === "undefined") return null;
	let urls = opts?.urls ? [...opts.urls] : [];
	if (urls.length === 0) {
		try {
			const poolRes = await cryptoFetch(LINKS_POOL_URL, { cache: "no-store" });
			if (poolRes.ok) {
				const data = (await poolRes.json()) as { urls?: unknown };
				if (Array.isArray(data?.urls)) {
					urls = data.urls.filter((u): u is string => typeof u === "string" && u.length > 0);
				}
			}
		} catch {
			return null;
		}
	}
	if (urls.length === 0) {
		return {
			targetVendors: opts?.vendors ?? useHoltGuardStore.getState().vendors,
			totalCandidates: 0,
			unblockedCount: 0,
			bestUrl: null,
			unblocked: [],
			blocked: [],
		};
	}

	const maxResults = opts?.maxResults ?? 20;
	let result: HoltUnblockedResponse | null = null;
	const client = window.HoltClient ?? (await loadHoltClient());
	if (client) {
		try {
			result = await client.findUnblocked({
				urls,
				vendors: opts?.vendors,
				nocache: opts?.nocache,
				maxResults,
			});
		} catch {
			result = null;
		}
	}

	if (!result) {
		try {
			const res = await fetch(UNBLOCKED_URL, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				credentials: "same-origin",
				body: JSON.stringify({
					extensions: useHoltGuardStore.getState().extensions,
					vendors: opts?.vendors ?? useHoltGuardStore.getState().vendors,
					urls,
					nocache: Boolean(opts?.nocache),
					maxResults,
				}),
			});
			if (res.ok) result = (await res.json()) as HoltUnblockedResponse;
		} catch {
			return null;
		}
	}

	if (result) {
		const nextVendors = Array.isArray(result.targetVendors) ? result.targetVendors : Array.isArray(result.detection?.vendors) ? result.detection.vendors : undefined;
		useHoltGuardStore.setState(state => ({
			vendors: nextVendors && nextVendors.length > 0 ? nextVendors : state.vendors,
			extensions: Array.isArray(result?.detection?.extensions) ? result.detection.extensions : state.extensions,
			teacherDetected: Boolean(result?.teacherDetected ?? result?.detection?.teacherDetected ?? state.teacherDetected),
			decoyRecommended: Boolean(result?.decoyRecommended ?? state.decoyRecommended),
			lastCheckedAt: Date.now(),
		}));
	}
	return result;
}
