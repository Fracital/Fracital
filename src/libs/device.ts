/**
 * Lightweight browser & hardware capability flags used to scale concurrency,
 * ad-frame budgets, and background tab sleeping on low-spec Chromebooks and Firefox.
 */

export const IS_LOW_SPEC =
	typeof navigator !== "undefined" &&
	((navigator.hardwareConcurrency || 8) <= 4 || ((navigator as Navigator & { deviceMemory?: number }).deviceMemory || 8) <= 4);

export const IS_FIREFOX = typeof navigator !== "undefined" && /firefox/i.test(navigator.userAgent);
