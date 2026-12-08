import { BareMuxConnection, type BareHeaders, type BareTransport } from "@mercuryworkshop/bare-mux";
import type { ProxyTransport, RawHeaders } from "@mercuryworkshop/proxy-transports";
import { type RequestGate, ResilientTransport } from "./resilientTransport";
import { requestVerdict, verdictResponse } from "../extensions/runtime";
import { waitForActiveWorker } from "./proxyGlobals";
import XOR from "./XOR";
import { wispURL } from "../types";

/**
 * The UV engine, booted lazily once selected. Its files ship renamed under
 * `/vendor/` (vite.config.ts UV_FILES) with its own scoped service worker under
 * `/vendor/pv/` so nothing of UV loads while another engine is selected. Its
 * requests go through bare-mux's shared worker, which hands them back to this
 * page over the same gated relay transport.
 */

declare const __BUILD_STAMP__: string;
const stamped = (name: string) => name.replace(/\.(?=[^.]+$)/, `.${__BUILD_STAMP__}.`);

/** UV's scoped service worker directory and URL prefix (kept in step with vite.config.ts). */
export const UV_DIRECTORY = "/vendor/pv/";
export const UV_PREFIX = "/vendor/pv/p/";
const UV_SW_URL = `${UV_DIRECTORY}${stamped("sw.js")}`;
/** bare-mux's shared worker, which every UV page and the service worker reach the transport through. */
const MUX_WORKER = stamped("/vendor/mx.js");

export const encodeUvUrl = (url: string) => `${UV_PREFIX}${XOR.encode(url)}`;

/** The real URL of a UV-proxied href, or null when it isn't one. */
export const decodeUvUrl = (href: string): string | null => {
	try {
		const url = new URL(href, location.origin);
		if (url.origin !== location.origin || !url.pathname.startsWith(UV_PREFIX)) return null;
		return XOR.decode(url.pathname.slice(UV_PREFIX.length) + url.search + url.hash);
	} catch {
		return null;
	}
};

const toRaw = (headers: BareHeaders): RawHeaders => Object.entries(headers).flatMap(([name, value]) => (Array.isArray(value) ? value.map(v => [name, v] as [string, string]) : [[name, value] as [string, string]]));

const toBare = (headers: RawHeaders): BareHeaders => {
	const out: BareHeaders = {};
	for (const [name, value] of headers) {
		const prev = out[name];
		out[name] = prev === undefined ? value : Array.isArray(prev) ? [...prev, value] : [prev, value];
	}
	return out;
};

/** bare-mux speaks header records; the relay transports speak header lists. */
class BareAdapter implements BareTransport {
	private inner: ProxyTransport;

	constructor(inner: ProxyTransport) {
		this.inner = inner;
	}

	get ready() {
		return this.inner.ready;
	}

	set ready(value: boolean) {
		this.inner.ready = value;
	}

	init() {
		return this.inner.init();
	}

	meta() {
		return {};
	}

	async request(remote: URL, method: string, body: BodyInit | null, headers: BareHeaders, signal: AbortSignal | undefined) {
		const response = await this.inner.request(remote, method, body, toRaw(headers), signal);
		return { ...response, headers: toBare(response.headers) };
	}

	connect(url: URL, protocols: string[], requestHeaders: BareHeaders, onopen: (protocol: string) => void, onmessage: (data: Blob | ArrayBuffer | string) => void, onclose: (code: number, reason: string) => void, onerror: (error: string) => void) {
		return this.inner.connect(url, protocols, toRaw(requestHeaders), protocol => onopen(protocol), onmessage, onclose, onerror);
	}
}

/**
 * UV's requests reach the extensions here, in the page's transport: UV's own hooks run in the service worker, which
 * the extensions don't. Only the URL and headers are known, so the requesting page comes from the Referer when sent.
 */
const uvGate: RequestGate = (remote, headers) => {
	const referer = headers.find(([name]) => name.toLowerCase() === "referer")?.[1];
	const accept = headers.find(([name]) => name.toLowerCase() === "accept")?.[1] ?? "";
	// A navigation asks for HTML; anything else is a resource (its exact kind isn't known here).
	const verdict = requestVerdict({ url: remote.href, pageUrl: referer, destination: accept.startsWith("text/html") ? "document" : undefined });
	return verdict ? verdictResponse(verdict) : null;
};

let boot: Promise<void> | null = null;

/** Registers UV's scoped service worker and starts its transport once per page; tabs on UV wait for it before loading. */
export const bootUv = () => {
	boot ??= (async () => {
		if (!("serviceWorker" in navigator)) throw new Error("Service workers are not supported in this browser");
		if (!wispURL) throw new Error("No relay URL");

		const connection = new BareMuxConnection(MUX_WORKER);
		await Promise.all([
			navigator.serviceWorker.register(UV_SW_URL, { scope: UV_DIRECTORY }).then(waitForActiveWorker),
			connection.setRemoteTransport(new BareAdapter(new ResilientTransport({ wisp: wispURL, gate: uvGate })), "relay"),
		]);
	})().catch(error => {
		boot = null;
		throw error;
	});
	return boot;
};
