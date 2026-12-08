/**
 * Scramjet v3 proxy engine, booted lazily once settings resolve with `"sj3"`
 * selected (or when the user switches to Scramjet v3).
 *
 * Ships under its own neutral directory and service worker scope (`/vendor/s3/`,
 * prefix `/vendor/s3/p/`) so it coexists cleanly with Scramjet v2 (`/sw.js`,
 * `/~/sj/`), UV (`/vendor/pv/`), and STomp (`/vendor/rt/`). Its IIFE bundles are
 * loaded into the same realm under the shared global-script lock while restoring
 * any previous globals immediately, so v3 stays zero-cost until selected and has
 * no cross-realm ReadableStream / ArrayBuffer instanceof issues.
 */
import type { ProxyTransport } from "@mercuryworkshop/proxy-transports";
import { create } from "zustand";
import { createExtensionsPlugin, type ScramjetHookFrame, type ScramjetManagedPlugin, type ScramjetManagedPluginCtor } from "../extensions/scramjet";
import { wispURL } from "../types";
import { CONTROLLER_GLOBAL, loadClassicScript, RUNTIME_GLOBAL, waitForActiveWorker, withProxyGlobalsLock } from "./proxyGlobals";

declare const __BUILD_STAMP__: string;

const stamped = (name: string) => name.replace(/\.(?=[^.]+$)/, `.${__BUILD_STAMP__}.`);

export const SJ3_DIRECTORY = "/vendor/s3/";
export const SJ3_PREFIX = "/vendor/s3/p/";
const SJ3_CORE_URL = `${SJ3_DIRECTORY}${stamped("core.js")}`;
const SJ3_CTL_URL = `${SJ3_DIRECTORY}${stamped("ctl.js")}`;
const SJ3_SW_URL = `${SJ3_DIRECTORY}${stamped("sw.js")}`;

/** Version label shown before the engine has booted. */
export const SJ3_FALLBACK_VERSION = "v3.0.0-alpha.1";

interface Sj3RuntimeGlobal {
	versionInfo?: { version?: string };
	unrewriteUrl: (url: string, context: unknown) => string;
}

export interface Sj3Frame extends ScramjetHookFrame {
	element: HTMLIFrameElement;
	prefix: string;
	context: unknown;
	go: (url: string) => void;
	back: () => void;
	forward: () => void;
	reload: () => void;
}

export interface Sj3ControllerInstance {
	prefix: string;
	transport: ProxyTransport;
	serviceWorkerController: ServiceWorker;
	setupMessagePort: () => void;
	wait: () => Promise<void>;
	createFrame: (element?: HTMLIFrameElement, options?: { plugins?: ScramjetManagedPlugin[] }) => Sj3Frame;
}

interface Sj3ControllerGlobal {
	Controller: new (init: { serviceworker: ServiceWorker; transport: ProxyTransport }) => Sj3ControllerInstance;
	ManagedPlugin: ScramjetManagedPluginCtor;
}

declare global {
	interface Window {
		/** The booted Scramjet v3 controller, for debugging (like scramjetController). */
		scramjet3Controller?: Sj3ControllerInstance;
	}
}

export type Sj3Status = "idle" | "booting" | "ready" | "failed";

interface Sj3State {
	status: Sj3Status;
	controller: Sj3ControllerInstance | null;
	version: string | null;
	error: string | null;
}

export const useScramjet3Store = create<Sj3State>()(() => ({
	status: "idle",
	controller: null,
	version: null,
	error: null,
}));

let loadedRuntime: { core: Sj3RuntimeGlobal; ctl: Sj3ControllerGlobal } | null = null;
let bootPromise: Promise<Sj3ControllerInstance> | undefined;

/** Loads Scramjet v3's IIFE scripts once while preserving any existing globals on window. */
async function ensureSj3Scripts(): Promise<{ core: Sj3RuntimeGlobal; ctl: Sj3ControllerGlobal }> {
	if (loadedRuntime) return loadedRuntime;
	return withProxyGlobalsLock(async () => {
		if (loadedRuntime) return loadedRuntime;
		const g = globalThis as Record<string, unknown>;
		const savedCore = g[RUNTIME_GLOBAL];
		const savedCtl = g[CONTROLLER_GLOBAL];
		try {
			await loadClassicScript(SJ3_CORE_URL);
			const core = g[RUNTIME_GLOBAL] as Sj3RuntimeGlobal | undefined;
			if (!core || typeof core.unrewriteUrl !== "function") throw new Error("v3 core failed to initialize");
			await loadClassicScript(SJ3_CTL_URL);
			const ctl = g[CONTROLLER_GLOBAL] as Sj3ControllerGlobal | undefined;
			if (!ctl || typeof ctl.Controller !== "function") throw new Error("v3 controller failed to initialize");
			loadedRuntime = { core, ctl };
			return loadedRuntime;
		} finally {
			if (savedCore === undefined) delete g[RUNTIME_GLOBAL];
			else g[RUNTIME_GLOBAL] = savedCore;
			if (savedCtl === undefined) delete g[CONTROLLER_GLOBAL];
			else g[CONTROLLER_GLOBAL] = savedCtl;
		}
	});
}

/** Boots Scramjet v3 once (idempotent; a failed boot retries on the next call). */
export const bootScramjet3 = (): Promise<Sj3ControllerInstance> => {
	bootPromise ??= (async () => {
		useScramjet3Store.setState({ status: "booting", error: null });
		try {
			if (!("serviceWorker" in navigator)) throw new Error("Service workers are not supported in this browser");
			if (!wispURL) throw new Error("No relay URL");

			const [{ core, ctl }, registration, { ResilientTransport }] = await Promise.all([ensureSj3Scripts(), navigator.serviceWorker.register(SJ3_SW_URL, { scope: SJ3_DIRECTORY }), import("./resilientTransport")]);
			const worker = await waitForActiveWorker(registration);

			const controller = new ctl.Controller({
				serviceworker: worker,
				transport: new ResilientTransport({ wisp: wispURL }),
			});
			await controller.wait();

			// If a newer worker activates under /vendor/s3/, rebind the controller's MessagePort to it.
			registration.addEventListener("updatefound", () => {
				const next = registration.installing;
				if (!next) return;
				next.addEventListener("statechange", () => {
					if (next.state === "activated" && controller.serviceWorkerController !== next) {
						controller.serviceWorkerController = next;
						controller.setupMessagePort();
					}
				});
			});

			const version = core.versionInfo?.version ? `v${core.versionInfo.version}` : SJ3_FALLBACK_VERSION;
			useScramjet3Store.setState({ status: "ready", controller, version, error: null });
			window.scramjet3Controller = controller;
			return controller;
		} catch (error) {
			bootPromise = undefined;
			const message = error instanceof Error ? error.message : String(error);
			useScramjet3Store.setState({ status: "failed", error: message });
			console.error("Scramjet v3 failed to start:", error);
			throw error;
		}
	})();
	return bootPromise;
};

/** Creates a Scramjet v3 frame handle for `ExternalSite` once booted. */
export function createSj3Frame(iframe: HTMLIFrameElement): { frame: Sj3Frame; unrewrite: (href: string) => string } | null {
	const controller = useScramjet3Store.getState().controller;
	if (!controller || !loadedRuntime) return null;
	const { core, ctl } = loadedRuntime;
	const frame = controller.createFrame(iframe, { plugins: [createExtensionsPlugin(ctl.ManagedPlugin)] });
	return {
		frame,
		unrewrite: (href: string) => core.unrewriteUrl(href, frame.context),
	};
}
