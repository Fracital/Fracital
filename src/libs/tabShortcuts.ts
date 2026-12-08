export type TabShortcutAction = "new-tab" | "reopen-tab" | "close-tab" | "close-all-tabs" | "toggle-panels" | "open-settings";

/** Detects the host OS platform string synchronously (safe in SSR/Node). */
export function detectPlatform(): string {
	if (typeof navigator === "undefined") return "";
	const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
	if (nav.userAgentData?.platform) return nav.userAgentData.platform;
	if (navigator.platform) return navigator.platform;
	const ua = navigator.userAgent || "";
	if (/Windows/i.test(ua)) return "Windows";
	if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
	if (/Linux/i.test(ua)) return "Linux";
	if (/Android/i.test(ua)) return "Android";
	if (/iPhone|iPad|iPod/i.test(ua)) return "iOS";
	return "Unknown";
}

/** Case-insensitive macOS check (`userAgentData.platform` returns `"macOS"`, `navigator.platform` returns `"MacIntel"`). */
export function isMacPlatform(platform: string): boolean {
	return /mac/i.test(platform);
}

export interface ShortcutKeyEvent {
	key: string;
	code?: string;
	ctrlKey: boolean;
	altKey: boolean;
	metaKey: boolean;
	shiftKey: boolean;
	repeat?: boolean;
}

/**
 * Matches Fracital's tab/panel keyboard shortcuts:
 * - macOS: Control + T (new tab), Control + Shift + T (re-open closed tab), Control + W/Q/S, Control + Shift + S
 * - Windows / Linux: Alt + T (new tab), Alt + Shift + T (re-open closed tab), Alt + W/Q/S
 */
export function matchTabShortcut(e: ShortcutKeyEvent, isMac: boolean): TabShortcutAction | null {
	if (e.repeat) return null;
	const hasPrimaryModifier = isMac ? e.ctrlKey && !e.altKey && !e.metaKey : e.altKey && !e.ctrlKey && !e.metaKey;
	if (!hasPrimaryModifier) return null;

	const key = e.key.toLowerCase();
	const isKey = (letter: string, code: string) => key === letter || (e.altKey && e.code === code);

	if (isKey("t", "KeyT")) {
		return e.shiftKey ? "reopen-tab" : "new-tab";
	}
	if (isKey("s", "KeyS")) {
		if (isMac && e.shiftKey) return "open-settings";
		if (!e.shiftKey) return "toggle-panels";
		return null;
	}
	if (!e.shiftKey && isKey("w", "KeyW")) {
		return "close-tab";
	}
	if (!e.shiftKey && isKey("q", "KeyQ")) {
		return "close-all-tabs";
	}
	return null;
}
