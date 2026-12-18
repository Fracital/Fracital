import { useSettingsStore } from "../store";
import { isProxyEngine, TAB_VIEW_SETTING } from "../types";
import { isPhoneScreen } from "./bootCache";
import { applyMotionSetting, MOTION_SETTING } from "./motion";
import { initTheme } from "./theme";

export interface ApplySyncedSettingsDeps {
	applyTheme?: (themeId: string) => Promise<void> | void;
	applyMotion?: (value: unknown) => void;
	isPhone?: () => boolean;
}

/**
 * Applies a normalized `/settings.json` object (typically just pulled from `/api/me/settings`)
 * to the live Zustand store, proxy engine, motion preference, persistent-tabs flag, and active
 * theme so logging in takes effect immediately without requiring a page reload.
 */
export async function applySyncedSettings(parsed: Record<string, unknown>, deps?: ApplySyncedSettingsDeps): Promise<void> {
	const store = useSettingsStore.getState();
	const next: Record<string, unknown> = { ...parsed };
	if (next.brightness === undefined && store.settings.brightness !== undefined) {
		next.brightness = store.settings.brightness;
	}
	if ((deps?.isPhone ?? isPhoneScreen)()) {
		next[TAB_VIEW_SETTING] = true;
	}

	store.replaceSettings(next);

	if (typeof window !== "undefined") {
		try {
			window.localStorage?.setItem("fracital:persist-tabs", String(parsed["persistent-tabs"] === true));
		} catch {
			/* ignore storage failures */
		}
		if (isProxyEngine(parsed.proxy) && typeof CustomEvent === "function") {
			window.dispatchEvent(new CustomEvent("proxy-change", { detail: { proxy: parsed.proxy } }));
		}
	}

	(deps?.applyMotion ?? applyMotionSetting)(parsed[MOTION_SETTING]);

	if (typeof parsed.theme === "string" && parsed.theme) {
		await Promise.resolve((deps?.applyTheme ?? initTheme)(parsed.theme)).catch(() => undefined);
	}
}
