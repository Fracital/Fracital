import type { ProxyTransport } from "@mercuryworkshop/proxy-transports";
import { wispURL } from "../types";
import { IS_LOW_SPEC } from "./device";

const toBlob = async (body: BodyInit, contentType: string | undefined) => new Response(body, { headers: contentType ? { "content-type": contentType } : {} }).blob();

let standaloneTransportPromise: Promise<ProxyTransport> | undefined;
const transportInit = new WeakMap<ProxyTransport, Promise<void>>();

/**
 * Returns an active proxy transport for remote fetches (favicons, lyrics) without
 * forcing any proxy engine (STomp, Scramjet v2/v3, UV) to boot. Reuses an already
 * booted controller's transport when present, otherwise dynamically loads a
 * lightweight relay transport on first use.
 */
async function getRemoteTransport(): Promise<ProxyTransport | undefined> {
	if (window.stompController?.transport) return window.stompController.transport;
	if (window.scramjetController?.transport) return window.scramjetController.transport;
	if (window.scramjet3Controller?.transport) return window.scramjet3Controller.transport;
	if (window.scramjetReady) {
		await window.scramjetReady.catch(() => undefined);
		if (window.scramjetController?.transport) return window.scramjetController.transport;
	}
	if (!wispURL) return undefined;
	// Fallback when neither STomp nor Scramjet is booted yet (e.g. lyrics on home screen).
	standaloneTransportPromise ??= import("./resilientTransport")
		.then(({ ResilientTransport }) => new ResilientTransport({ wisp: wispURL }))
		.catch(error => {
			standaloneTransportPromise = undefined;
			throw error;
		});
	return standaloneTransportPromise;
}

// Remote resources (favicons, lyrics APIs) usually lack CORS headers, so fetch them through the proxy transport instead of directly.
export const fetchRemote = async (src: string): Promise<Blob> => {
	const url = new URL(src);
	if (url.origin !== window.location.origin) {
		try {
			const transport = await getRemoteTransport();
			if (transport) {
				// The transport is only initialized lazily once a request uses it.
				if (!transport.ready) {
					let init = transportInit.get(transport);
					if (!init) {
						init = Promise.resolve(transport.init()).catch(error => {
							transportInit.delete(transport);
							throw error;
						});
						transportInit.set(transport, init);
					}
					await init;
				}
				const resp = await transport.request(url, "GET", null, [], undefined);
				if (resp.status >= 400) {
					// Origin answered with an HTTP error (e.g. missing favicon): do not fall back to a CORS-failing direct fetch.
					throw Object.assign(new Error(`Request failed with ${resp.status}`), { httpStatus: resp.status });
				}
				const contentType = resp.headers.find(([name]: [string, string]) => name.toLowerCase() === "content-type")?.[1];
				return await toBlob(resp.body as BodyInit, contentType);
			}
		} catch (error) {
			if (typeof (error as { httpStatus?: number })?.httpStatus === "number") throw error;
		}
	}
	const response = await fetch(src);
	if (!response.ok) throw new Error(`Request failed with ${response.status}`);
	return response.blob();
};

export const fetchJson = async <T>(url: string): Promise<T> => JSON.parse(await (await fetchRemote(url)).text()) as T;

/**
 * Bounded LRU blob URL cache per remote image, shared by everything that shows it.
 * Evicting the oldest entry revokes its blob URL so long sessions never leak memory.
 */
const MAX_REMOTE_IMAGES = IS_LOW_SPEC ? 60 : 200;
const remoteImages = new Map<string, Promise<string | undefined>>();

export const handleImg = (src: string | React.ReactNode | null | undefined, callback: (result: string | undefined) => void): void => {
	if (typeof src !== "string") {
		callback(undefined);
		return;
	}
	if (src.startsWith("http://") || src.startsWith("https://")) {
		let pending = remoteImages.get(src);
		if (pending) {
			// Refresh LRU position on hit.
			remoteImages.delete(src);
			remoteImages.set(src, pending);
		} else {
			if (remoteImages.size >= MAX_REMOTE_IMAGES) {
				const oldestKey = remoteImages.keys().next().value;
				if (oldestKey !== undefined) {
					const oldest = remoteImages.get(oldestKey);
					remoteImages.delete(oldestKey);
					void oldest?.then(url => {
						if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
					});
				}
			}
			pending = fetchRemote(src).then(
				blob => URL.createObjectURL(blob),
				() => {
					// A failure isn't kept: the next caller tries again.
					remoteImages.delete(src);
					return undefined;
				},
			);
			remoteImages.set(src, pending);
		}
		void pending.then(callback);
		return;
	}
	callback(src);
};
