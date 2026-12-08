/**
 * Scramjet v2 proxy engine, booted lazily once settings resolve with `"sj"`
 * selected (or when the user switches to Scramjet v2).
 *
 * Loads its stamped vendor bundles (`/vendor/core.<stamp>.js` and
 * `/vendor/ctl.<stamp>.js`), registers `/sw.js` at scope `./`, and creates the
 * v2 Controller + ResilientTransport without loading anything up front when
 * another proxy engine is active.
 */
import type { ProxyTransport } from "@mercuryworkshop/proxy-transports";
import { create } from "zustand";
import { createExtensionsPlugin, type ScramjetHookFrame, type ScramjetManagedPlugin, type ScramjetManagedPluginCtor } from "../extensions/scramjet";
import { wispURL } from "../types";
import { createHistoryUrlPlugin } from "./historyUrlPlugin";
import { CONTROLLER_GLOBAL, loadClassicScript, RUNTIME_GLOBAL, withProxyGlobalsLock } from "./proxyGlobals";

declare const __BUILD_STAMP__: string;

const stamped = (name: string) => name.replace(/\.(?=[^.]+$)/, `.${__BUILD_STAMP__}.`);

const SJ2_CORE_URL = stamped("/vendor/core.js");
const SJ2_CTL_URL = stamped("/vendor/ctl.js");

/** Version label shown before the engine has booted. */
export const SJ2_FALLBACK_VERSION = "v2.0.67-alpha.2";

interface Sj2RuntimeGlobal {
	versionInfo?: { version?: string };
	unrewriteUrl: (url: string, context: unknown) => string;
}

export interface Sj2Frame extends ScramjetHookFrame {
	element: HTMLIFrameElement;
	prefix: string;
	context: unknown;
	go: (url: string) => void;
	back: () => void;
	forward: () => void;
	reload: () => void;
}

export interface Sj2ControllerInstance {
	prefix: string;
	transport: ProxyTransport;
	serviceWorkerController: ServiceWorker;
	setupMessagePort: () => void;
	wait: () => Promise<void>;
	createFrame: (element?: HTMLIFrameElement, options?: { plugins?: ScramjetManagedPlugin[] }) => Sj2Frame;
}

interface Sj2ControllerGlobal {
	Controller: new (init: { serviceworker: ServiceWorker; transport: ProxyTransport }) => Sj2ControllerInstance;
	ManagedPlugin: ScramjetManagedPluginCtor;
}

declare global {
	interface Window {
		scramjetController?: Sj2ControllerInstance;
		scramjetReady?: Promise<void>;
	}
}

export type Sj2Status = "idle" | "booting" | "ready" | "failed";

interface Sj2State {
	status: Sj2Status;
	controller: Sj2ControllerInstance | null;
	version: string | null;
	error: string | null;
}

export const useScramjetStore = create<Sj2State>()(() => ({
	status: "idle",
	controller: null,
	version: null,
	error: null,
}));

let loadedRuntime: { core: Sj2RuntimeGlobal; ctl: Sj2ControllerGlobal } | null = null;
let bootPromise: Promise<void> | undefined;

/** Loads Scramjet v2's IIFE scripts once under the shared global-script lock. */
async function ensureSj2Scripts(): Promise<{ core: Sj2RuntimeGlobal; ctl: Sj2ControllerGlobal }> {
	if (loadedRuntime) return loadedRuntime;
	return withProxyGlobalsLock(async () => {
		if (loadedRuntime) return loadedRuntime;
		const g = globalThis as Record<string, unknown>;
		await loadClassicScript(SJ2_CORE_URL);
		const core = g[RUNTIME_GLOBAL] as Sj2RuntimeGlobal | undefined;
		if (!core || typeof core.unrewriteUrl !== "function") throw new Error("Scramjet core failed to initialize");
		await loadClassicScript(SJ2_CTL_URL);
		const ctl = g[CONTROLLER_GLOBAL] as Sj2ControllerGlobal | undefined;
		if (!ctl || typeof ctl.Controller !== "function") throw new Error("Scramjet controller failed to initialize");
		loadedRuntime = { core, ctl };
		return loadedRuntime;
	});
}

const waitForServiceWorker = async (scope: string, scriptURL: string): Promise<ServiceWorker> => {
	let registration = await navigator.serviceWorker.getRegistration(scope);

	if (!registration) {
		registration = await navigator.serviceWorker.register(scriptURL, { scope });
	}

	registration.update().catch(() => undefined);

	// Prefer the already-active worker. An updated worker can't activate while the old one still has fetch
	// events in flight (e.g. stalled proxy requests), so waiting on it would time out and break the proxy.
	// The update takes over on its own once the old worker goes idle.
	let worker = registration.active ?? registration.waiting ?? registration.installing;

	if (!worker) {
		throw new Error(`No service worker found: ${scope}`);
	}

	if (worker.state !== "activated") {
		await new Promise<void>((resolve, reject) => {
			const timeout = window.setTimeout(() => {
				cleanup();
				reject(new Error(`Service worker activation timed out: ${scope}`));
			}, 15_000);

			const finish = () => {
				if (worker!.state === "activated") {
					cleanup();
					resolve();
				} else if (worker!.state === "redundant") {
					cleanup();
					reject(new Error(`Service worker became redundant: ${scope}`));
				}
			};

			const cleanup = () => {
				window.clearTimeout(timeout);
				worker!.removeEventListener("statechange", finish);
			};

			worker!.addEventListener("statechange", finish);
			finish();
		});
	}

	const expectedScript = new URL(scriptURL, location.href).href;

	const isExpectedController = () => navigator.serviceWorker.controller?.scriptURL === expectedScript;

	// An active worker that doesn't control this page yet (first visit, hard reload) is asked to claim it,
	// which takes a moment instead of a second page load. Reloading stays the fallback.
	if (!isExpectedController()) {
		await new Promise<void>(resolve => {
			const done = () => {
				window.clearTimeout(timeout);
				navigator.serviceWorker.removeEventListener("controllerchange", done);
				resolve();
			};
			const timeout = window.setTimeout(done, 2000);
			navigator.serviceWorker.addEventListener("controllerchange", done);
			(registration.active ?? worker)?.postMessage("claim");
		});
	}

	if (!isExpectedController()) {
		const reloadKey = "fracital-sw-controller-reload";
		const previousReload = sessionStorage.getItem(reloadKey);

		if (previousReload !== expectedScript) {
			sessionStorage.setItem(reloadKey, expectedScript);
			window.location.reload();

			await new Promise<never>(() => undefined);
		}
	}

	await new Promise<void>((resolve, reject) => {
		if (isExpectedController()) {
			sessionStorage.removeItem("fracital-sw-controller-reload");
			resolve();
			return;
		}

		const timeout = window.setTimeout(() => {
			cleanup();
			reject(new Error(`Service worker did not take control: ${scope}`));
		}, 15_000);

		const finish = () => {
			if (!isExpectedController()) return;

			cleanup();
			sessionStorage.removeItem("fracital-sw-controller-reload");
			resolve();
		};

		const cleanup = () => {
			window.clearTimeout(timeout);
			navigator.serviceWorker.removeEventListener("controllerchange", finish);
		};

		navigator.serviceWorker.addEventListener("controllerchange", finish);
		finish();
	});

	// Return the worker that actually controls the page.
	worker = registration.active ?? worker;

	return worker;
};

/** Boots Scramjet v2 once (idempotent; a failed boot retries on the next call). */
export const bootScramjet = (): Promise<void> => {
	if (!bootPromise) {
		bootPromise = (async () => {
			useScramjetStore.setState({ status: "booting", error: null });
			try {
				if (!("serviceWorker" in navigator)) throw new Error("Service workers are not supported in this browser");
				if (!wispURL) throw new Error("No relay URL");

				const [{ core, ctl }, serviceWorker, { ResilientTransport }] = await Promise.all([ensureSj2Scripts(), waitForServiceWorker("./", "./sw.js"), import("./resilientTransport")]);
				const controller = new ctl.Controller({
					serviceworker: serviceWorker,
					transport: new ResilientTransport({ wisp: wispURL }),
				});

				// A worker of a new build takes the page over a moment after a visit begins (sw.js differs with every build,
				// and the new worker claims its clients). Rebind the controller's MessagePort so requests keep routing.
				navigator.serviceWorker.addEventListener("controllerchange", () => {
					const worker = navigator.serviceWorker.controller;
					if (!worker || worker === controller.serviceWorkerController) return;
					controller.serviceWorkerController = worker;
					controller.setupMessagePort();
				});

				// The SW only routes a frame's requests after the controller handshake finishes.
				await controller.wait();
				const version = core.versionInfo?.version ? `v${core.versionInfo.version}` : SJ2_FALLBACK_VERSION;
				window.scramjetController = controller;
				useScramjetStore.setState({ status: "ready", controller, version, error: null });
			} catch (error) {
				bootPromise = undefined;
				window.scramjetReady = undefined;
				const message = error instanceof Error ? error.message : String(error);
				useScramjetStore.setState({ status: "failed", error: message });
				console.error("Proxy service worker initialization failed:", error);
				throw error;
			}
		})();
		window.scramjetReady = bootPromise;
	}
	return bootPromise;
};

/** Creates a Scramjet v2 frame handle for `ExternalSite` once booted. */
export function createSj2Frame(iframe: HTMLIFrameElement): { frame: Sj2Frame; unrewrite: (href: string) => string } | null {
	const controller = useScramjetStore.getState().controller;
	if (!controller || !loadedRuntime) return null;
	const { core, ctl } = loadedRuntime;
	const frame = controller.createFrame(iframe, {
		plugins: [createExtensionsPlugin(ctl.ManagedPlugin), createHistoryUrlPlugin(ctl.ManagedPlugin)],
	});
	return {
		frame,
		unrewrite: (href: string) => core.unrewriteUrl(href, frame.context),
	};
}
