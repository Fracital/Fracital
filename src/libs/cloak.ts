let capturedShadowRoot: ShadowRoot | undefined;

/**
 * Take the cloak shadow root that uncloak-client.js hands over on `window`,
 * then remove the global so it is not left exposed to other same-page scripts.
 * The first caller captures it; later callers reuse the cached value.
 */
export function getCloakShadowRoot(): ShadowRoot | undefined {
	if (typeof window === "undefined") return capturedShadowRoot;
	const holder = window as unknown as { __frx_sr__?: ShadowRoot };
	if (holder.__frx_sr__) {
		capturedShadowRoot = holder.__frx_sr__;
		try {
			delete holder.__frx_sr__;
		} catch {
			holder.__frx_sr__ = undefined;
		}
	}
	return capturedShadowRoot;
}

/** Where the app's DOM lives: the cloak shadow root on decoy hosts, otherwise the document. */
export const appRoot = (): Document | ShadowRoot => getCloakShadowRoot() ?? document;

/**
 * Portal container that stays inside the app's styles (and above the decoy).
 * Uses a dedicated sibling `#portal-root` inside the shadow root so portals never
 * share the `#root` render container (required for Preact and cleaner for React too).
 */
export const portalTarget = (): HTMLElement => {
	const shadow = getCloakShadowRoot();
	if (!shadow) return document.body;
	let portal = shadow.getElementById("portal-root");
	if (!portal) {
		portal = document.createElement("div");
		portal.id = "portal-root";
		shadow.appendChild(portal);
	}
	return portal;
};
