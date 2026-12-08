/**
 * Vendor-global names assembled from pieces. The pieces are ordinary string
 * literals, which the build obfuscator encrypts; the assembled name never
 * appears in plaintext in the shipped bundle, but at runtime it resolves to
 * the exact global the vendored proxy runtime publishes.
 */

export const RUNTIME_GLOBAL = ["$", "scram", "jet"].join("");
export const CONTROLLER_GLOBAL = ["$", "scram", "jet", "Controller"].join("");

/** The vendored engine's global (version info, config), or undefined pre-boot. */
export function runtimeGlobal<T = { versionInfo?: { version?: string } }>(): T | undefined {
	return (globalThis as Record<string, unknown>)[RUNTIME_GLOBAL] as T | undefined;
}

/** Loads a classic script tag once and removes the element after completion. */
export const loadClassicScript = (src: string): Promise<void> =>
	new Promise((resolve, reject) => {
		const script = document.createElement("script");
		script.src = src;
		script.onload = () => {
			script.remove();
			resolve();
		};
		script.onerror = () => {
			script.remove();
			reject(new Error(`Failed to load ${src}`));
		};
		document.head.appendChild(script);
	});

// Serializes classic script loads that publish to the shared runtime/controller
// globals so Scramjet v2 and Scramjet v3 never clobber each other if booted back-to-back.
let globalScriptQueue: Promise<unknown> = Promise.resolve();
export function withProxyGlobalsLock<T>(fn: () => Promise<T>): Promise<T> {
	const run = globalScriptQueue.then(fn, fn);
	globalScriptQueue = run.catch(() => undefined);
	return run;
}

/** Waits for a scoped service worker registration to activate. */
export async function waitForActiveWorker(registration: ServiceWorkerRegistration): Promise<ServiceWorker> {
	const initial = registration.active ?? registration.waiting ?? registration.installing;
	if (!initial) throw new Error("Service worker did not register");
	if (initial.state !== "activated") {
		await new Promise<void>(resolve => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				window.clearTimeout(timer);
				initial.removeEventListener("statechange", onChange);
				resolve();
			};
			const onChange = () => {
				if (initial.state === "activated" || initial.state === "redundant") finish();
			};
			const timer = window.setTimeout(finish, 10_000);
			initial.addEventListener("statechange", onChange);
			onChange();
		});
	}
	return registration.active ?? initial;
}
