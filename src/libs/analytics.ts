/**
 * Direct-first, proxy-fallback Google Analytics 4 (`G-2S79VV67C6`) runner:
 * - On unblocked networks, native `gtag.js` loads directly with zero extra cost.
 * - When `googletagmanager.com` / `google-analytics.com` is blocked by a school
 *   filter, uBlock Origin, Brave Shields, or Firefox Strict ETP (either network
 *   error or a no-op surrogate shim), this module automatically fails over to
 *   sending lightweight GA4 v2 `/g/collect` hits over our shared zero-SW 0xE5
 *   `DirectTransport` (`getSharedDirectTransport()`) with `X-Real-IP`.
 * - Zero iframe, zero Service Worker, zero 110 KB JS re-parse: <20 ms hits
 *   with persistent client/session IDs and foreground engagement tracking.
 */

export const GA_MEASUREMENT_ID = "G-2S79VV67C6";
const GA_COLLECT_ORIGIN = "https://www.google-analytics.com";
const SESSION_TIMEOUT_MS = 30 * 60_000;
const PROBE_DELAY_MS = 3500;

const CID_KEY = "_fr_ga_cid";
const SID_KEY = "_fr_ga_sid";
const SCT_KEY = "_fr_ga_sct";
const LAST_KEY = "_fr_ga_last";

export interface Ga4SessionState {
	cid: string;
	sid: string;
	sct: number;
	firstVisit: boolean;
	sessionStart: boolean;
}

export interface Ga4CollectParams {
	measurementId?: string;
	cid: string;
	sid: string;
	sct: number;
	engaged?: boolean;
	firstVisit?: boolean;
	sessionStart?: boolean;
	eventName: string;
	url: string;
	title?: string;
	referrer?: string;
	language?: string;
	screenResolution?: string;
	engagementMs?: number;
	eventParams?: Record<string, string | number | boolean | null | undefined>;
}

/** Generates a GA4-compatible `<uint32>.<unixSec>` client ID. */
export function generateClientId(nowMs = Date.now()): string {
	let rand = 0;
	if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
		const buf = new Uint32Array(1);
		crypto.getRandomValues(buf);
		rand = buf[0] & 0x7fffffff;
	} else {
		rand = Math.floor(Math.random() * 0x7fffffff);
	}
	return `${rand || 1}.${Math.floor(nowMs / 1000)}`;
}

/** Computes persistent client + 30-minute sliding session state from storage. */
export function resolveSessionState(storage: Pick<Storage, "getItem" | "setItem"> | null, nowMs = Date.now()): Ga4SessionState {
	const read = (key: string): string | null => {
		try {
			return storage?.getItem(key) ?? null;
		} catch {
			return null;
		}
	};
	const write = (key: string, value: string): void => {
		try {
			storage?.setItem(key, value);
		} catch {
			// storage blocked: keep ephemeral in-memory state
		}
	};

	let cid = read(CID_KEY);
	let firstVisit = false;
	if (!cid || !/^\d+\.\d+$/.test(cid)) {
		cid = generateClientId(nowMs);
		firstVisit = true;
		write(CID_KEY, cid);
	}

	const lastMs = Number(read(LAST_KEY) || "0");
	let sid = read(SID_KEY);
	let sct = Math.max(0, Number(read(SCT_KEY) || "0") || 0);
	let sessionStart = false;

	if (!sid || !/^\d+$/.test(sid) || !lastMs || nowMs - lastMs > SESSION_TIMEOUT_MS) {
		sid = String(Math.floor(nowMs / 1000));
		sct += 1;
		sessionStart = true;
		write(SID_KEY, sid);
		write(SCT_KEY, String(sct));
	}
	write(LAST_KEY, String(nowMs));

	return { cid, sid, sct, firstVisit, sessionStart };
}

/** Builds a GA4 v2 `/g/collect` URL carrying standard page, session, and event params. */
export function buildGa4CollectUrl(input: Ga4CollectParams): string {
	const params = new URLSearchParams();
	params.set("v", "2");
	params.set("tid", input.measurementId || GA_MEASUREMENT_ID);
	params.set("gtm", "45je51");
	params.set("_p", String(Math.floor(Math.random() * 2_000_000_000)));
	params.set("cid", input.cid);
	params.set("ul", (input.language || "en-us").toLowerCase());
	if (input.screenResolution) params.set("sr", input.screenResolution);
	params.set("sid", input.sid);
	params.set("sct", String(Math.max(1, input.sct)));
	params.set("seg", input.engaged ? "1" : "0");
	params.set("dl", input.url);
	if (input.title) params.set("dt", input.title.slice(0, 200));
	if (input.referrer) params.set("dr", input.referrer);
	params.set("en", input.eventName);
	params.set("_ee", "1");
	if (input.firstVisit) params.set("_fv", "1");
	if (input.sessionStart) params.set("_ss", "1");
	if (typeof input.engagementMs === "number" && input.engagementMs > 0) {
		params.set("_et", String(Math.round(input.engagementMs)));
	}
	if (input.eventParams) {
		for (const [key, value] of Object.entries(input.eventParams)) {
			if (value === null || value === undefined || !/^[a-zA-Z0-9_]{1,40}$/.test(key)) continue;
			if (typeof value === "number" && Number.isFinite(value)) {
				params.set(`epn.${key}`, String(value));
			} else if (typeof value === "boolean") {
				params.set(`ep.${key}`, value ? "true" : "false");
			} else if (typeof value === "string" && value.length > 0) {
				params.set(`ep.${key}`, value.slice(0, 100));
			}
		}
	}
	return `${GA_COLLECT_ORIGIN}/g/collect?${params.toString()}`;
}

/**
 * Returns true only when real Google Tag Manager / gtag.js initialized for our
 * measurement ID (rejects missing scripts and uBlock / SmartBlock no-op stubs).
 */
export function isGtagHealthy(win: Record<string, unknown>, measurementId = GA_MEASUREMENT_ID): boolean {
	if (win.__frGtagFailed === true) return false;
	const gtm = win.google_tag_manager as Record<string, unknown> | undefined;
	if (!gtm || typeof gtm !== "object") return false;
	const container = gtm[measurementId];
	if (!container || typeof container !== "object") return false;
	// uBlock/SmartBlock surrogates expose an empty object without dataLayer/gtm internals.
	return Object.keys(container as Record<string, unknown>).length > 0 || typeof gtm.dataLayer === "object";
}

let probeScheduled = false;
let fallbackActive = false;
let sessionState: Ga4SessionState | null = null;
let visibleSinceMs = 0;
let engagedSent = false;

function getSession(): Ga4SessionState {
	const storage = typeof localStorage !== "undefined" ? localStorage : null;
	if (!sessionState) {
		sessionState = resolveSessionState(storage);
	} else {
		try {
			storage?.setItem(LAST_KEY, String(Date.now()));
		} catch {
			// ignore
		}
	}
	return sessionState;
}

async function sendProxiedGa4Event(
	eventName: string,
	options?: {
		eventParams?: Record<string, string | number | boolean | null | undefined>;
		engagementMs?: number;
		firstVisit?: boolean;
		sessionStart?: boolean;
		url?: string;
		title?: string;
	},
): Promise<void> {
	try {
		const session = getSession();
		const { fetchAdConfig, getSharedDirectTransport } = await import("./stompAds");
		const [transport, config] = await Promise.all([getSharedDirectTransport(), fetchAdConfig()]);
		const url = buildGa4CollectUrl({
			measurementId: GA_MEASUREMENT_ID,
			cid: session.cid,
			sid: session.sid,
			sct: session.sct,
			engaged: engagedSent || (options?.engagementMs ?? 0) > 0,
			firstVisit: options?.firstVisit,
			sessionStart: options?.sessionStart,
			eventName,
			url: options?.url || window.location.href,
			title: options?.title || document.title || "Workspace",
			referrer: document.referrer || undefined,
			language: navigator.language || "en-US",
			screenResolution: typeof screen !== "undefined" ? `${screen.width}x${screen.height}` : undefined,
			engagementMs: options?.engagementMs,
			eventParams: options?.eventParams,
		});
		const headers: Record<string, string> = {
			accept: "*/*",
			"accept-language": navigator.language || "en-US,en;q=0.9",
			"user-agent": navigator.userAgent,
			origin: window.location.origin,
			referer: `${window.location.origin}/`,
		};
		if (config.ip) headers["X-Real-IP"] = config.ip;
		const res = await transport.request(new URL(url), "POST", null, Object.entries(headers), undefined);
		// Drain body so the underlying 0xE5 stream closes cleanly.
		if (res.body && typeof (res.body as ReadableStream).cancel === "function") {
			await (res.body as ReadableStream).cancel().catch(() => undefined);
		}
	} catch {
		// Analytics must never throw or disrupt the app.
	}
}

function flushEngagement(): void {
	if (!fallbackActive || !visibleSinceMs) return;
	const elapsed = Date.now() - visibleSinceMs;
	visibleSinceMs = document.hidden ? 0 : Date.now();
	if (elapsed < 1000) return;
	engagedSent = true;
	void sendProxiedGa4Event("user_engagement", { engagementMs: elapsed });
}

function activateProxyFallback(): void {
	if (fallbackActive || typeof window === "undefined") return;
	fallbackActive = true;
	visibleSinceMs = document.hidden ? 0 : Date.now();

	const session = getSession();
	void sendProxiedGa4Event("page_view", {
		firstVisit: session.firstVisit,
		sessionStart: session.sessionStart,
	});
	// Clear one-shot flags so subsequent events in this session don't re-send _fv/_ss.
	session.firstVisit = false;
	session.sessionStart = false;

	const win = window as unknown as {
		dataLayer?: unknown[];
		gtag?: (...args: unknown[]) => void;
	};
	const forwardGtagCall = (args: unknown[]) => {
		const cmd = args[0];
		if (cmd === "event" && typeof args[1] === "string") {
			const params = args[2] && typeof args[2] === "object" ? (args[2] as Record<string, string | number | boolean | null | undefined>) : undefined;
			engagedSent = true;
			void sendProxiedGa4Event(args[1], { eventParams: params });
		} else if (cmd === "config" && typeof args[2] === "object" && args[2] !== null) {
			const cfg = args[2] as { page_path?: string; page_location?: string; page_title?: string };
			if (cfg.page_path || cfg.page_location) {
				const nextUrl = cfg.page_location || new URL(cfg.page_path!, window.location.origin).href;
				void sendProxiedGa4Event("page_view", { url: nextUrl, title: cfg.page_title });
			}
		}
	};

	// Replay any custom events queued before fallback activated.
	if (Array.isArray(win.dataLayer)) {
		for (const item of win.dataLayer) {
			if (item && typeof item === "object" && "0" in item) {
				forwardGtagCall(Array.from(item as unknown as ArrayLike<unknown>));
			}
		}
	}

	const prevGtag = win.gtag;
	win.gtag = (...args: unknown[]) => {
		if (typeof prevGtag === "function") {
			try {
				prevGtag(...args);
			} catch {
				// ignore
			}
		}
		forwardGtagCall(args);
	};

	document.addEventListener("visibilitychange", () => {
		if (document.hidden) flushEngagement();
		else visibleSinceMs = Date.now();
	});
	window.addEventListener("pagehide", flushEngagement);
}

/**
 * Schedules the direct-first GA4 health check after first paint.
 * - Fails over immediately when `window.__frGtagFailed` is set (blocked by DNS/filter/uBO).
 * - Otherwise verifies `google_tag_manager[GA_MEASUREMENT_ID]` after a short probe window
 *   and switches to the shared 0xE5 `DirectTransport` fallback if blocked or shimmed.
 */
export function scheduleAnalyticsProbe(): void {
	if (probeScheduled || typeof window === "undefined") return;
	probeScheduled = true;

	const win = window as unknown as Record<string, unknown>;
	if (win.__frGtagFailed === true) {
		activateProxyFallback();
		return;
	}

	const onScriptError = (e: Event) => {
		const target = e.target as HTMLScriptElement | null;
		if (target?.tagName === "SCRIPT" && target.src && /googletagmanager\.com\/gtag\/js/i.test(target.src)) {
			win.__frGtagFailed = true;
			activateProxyFallback();
		}
	};
	window.addEventListener("error", onScriptError, true);

	window.setTimeout(() => {
		window.removeEventListener("error", onScriptError, true);
		if (!isGtagHealthy(win)) {
			activateProxyFallback();
		}
	}, PROBE_DELAY_MS);
}
