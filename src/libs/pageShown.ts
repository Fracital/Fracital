/**
 * Whether a page's element is on screen: the browser tab is in view and the page's app tab is open (or shown in the
 * tab view's cards). An about: page stays mounted in the background (gui/View.tsx hides it), so its polling checks
 * this instead of only the browser tab's visibility.
 */
export const pageShown = (el: Element | null | undefined) => {
	if (document.visibilityState !== "visible" || !el) return false;
	if (typeof el.checkVisibility === "function") return el.checkVisibility({ visibilityProperty: true });
	return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
};
