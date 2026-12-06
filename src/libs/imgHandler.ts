import { wispURL } from "../types";

const toBlob = async (body: BodyInit, contentType: string | undefined) => new Response(body, { headers: contentType ? { "content-type": contentType } : {} }).blob();

let transportInit: Promise<void> | undefined;
let standaloneTransportPromise: Promise<any> | undefined;

const getProxyTransport = async () => {
	if (window.stompController?.transport) return window.stompController.transport;
	if (window.scramjetReady) {
		await window.scramjetReady.catch(() => undefined);
	}
	if (window.scramjetController?.transport) return window.scramjetController.transport;
	if (!wispURL) return null;
	// Fallback when neither STomp nor Scramjet is booted yet (e.g. lyrics on home screen).
	standaloneTransportPromise ??= import("./resilientTransport")
		.then(({ ResilientTransport }) => new ResilientTransport({ wisp: wispURL }))
		.catch(error => {
			standaloneTransportPromise = undefined;
			throw error;
		});
	return standaloneTransportPromise;
};

// Remote resources (favicons, lyrics APIs) usually lack CORS headers, so fetch them through the proxy transport instead of directly.
export const fetchRemote = async (src: string): Promise<Blob> => {
	const url = new URL(src);
	if (url.origin !== window.location.origin) {
		try {
			const transport = await getProxyTransport();
			if (transport) {
				// The transport is only initialized lazily once a proxied page uses it.
				if (!transport.ready) {
					transportInit ??= Promise.resolve(transport.init()).catch(error => {
						transportInit = undefined;
						throw error;
					});
					await transportInit;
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
 * One blob URL per remote image, shared by everything that shows it. Each call used to fetch again and mint a
 * blob URL that was never revoked, so every tab's favicon change (and every remount) held another copy until reload.
 */
const remoteImages = new Map<string, Promise<string | undefined>>();

export const handleImg = (src: string | React.ReactNode | null | undefined, callback: (result: string | undefined) => void): void => {
	if (typeof src !== "string") {
		callback(undefined);
		return;
	}
	if (src.startsWith("http://") || src.startsWith("https://")) {
		let pending = remoteImages.get(src);
		if (!pending) {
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
