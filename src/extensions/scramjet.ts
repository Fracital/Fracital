import { attachAdSwap } from "../libs/adSwap";
import { applyPageStyles, requestVerdict, runPageScripts, verdictResponse } from "./runtime";

export interface ScramjetHookFrame {
	hooks: {
		fetch: { intercept: unknown };
		init: { post: unknown };
	};
}

export interface ScramjetManagedPlugin {
	tap(hook: unknown, fn: (...args: any[]) => void): void;
	install(frame: any): void;
}

export type ScramjetManagedPluginCtor = new (name: string, dependencies: string[]) => ScramjetManagedPlugin;

/**
 * Builds the extensions plugin against a lazily loaded Scramjet controller's
 * `ManagedPlugin` class (works for both Scramjet v2 and Scramjet v3 without
 * touching vendor globals at import time). Every request the frame's pages make
 * passes the `intercept` hook first so a blocked one never goes out, and every
 * page (nested frames included) runs extensions' scripts, adSwap, and CSS at start.
 */
export function createExtensionsPlugin(ManagedPlugin: ScramjetManagedPluginCtor): ScramjetManagedPlugin {
	class ExtensionsPlugin extends ManagedPlugin {
		constructor() {
			super("fx", []);
		}

		install(frame: ScramjetHookFrame) {
			super.install(frame);
			this.tap(frame.hooks.fetch.intercept, (context: { parsed: { url: URL; clientUrl?: URL; destination: string } }, props: { response?: unknown }) => {
				const { url, clientUrl, destination } = context.parsed;
				const verdict = requestVerdict({ url: url.href, pageUrl: clientUrl?.href, destination });
				if (!verdict) return;
				const { headers, ...response } = verdictResponse(verdict);
				// The controller reads the headers back with toRawHeaders().
				props.response = { ...response, headers: { toRawHeaders: () => headers } };
			});
			this.tap(frame.hooks.init.post, (context: { window: Window; client: { url: URL } }) => {
				const doc = context.window.document;
				const pageUrl = String(context.client.url);
				// The extensions' scripts run first, before any of the page's own. At its very start a page may not have an
				// <html> yet: then both go in as soon as it does.
				runPageScripts(doc, pageUrl);
				attachAdSwap(context.window, pageUrl);
				if (!applyPageStyles(doc, pageUrl))
					doc.addEventListener(
						"readystatechange",
						() => {
							runPageScripts(doc, pageUrl);
							attachAdSwap(context.window, pageUrl);
							applyPageStyles(doc, pageUrl);
						},
						{ once: true },
					);
			});
		}
	}
	return new ExtensionsPlugin();
}
