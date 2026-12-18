import assert from "node:assert/strict";
import test from "node:test";
import { useSettingsStore } from "../store";
import { TAB_VIEW_SETTING } from "../types";
import { applySyncedSettings } from "./settingsSync";

test("applySyncedSettings replaces stale keys, mirrors persist-tabs, emits proxy-change, and applies theme & motion", async () => {
	const store = useSettingsStore.getState();
	const prevSettings = { ...store.settings };
	const origWindow = (globalThis as { window?: unknown }).window;

	const storage = new Map<string, string>();
	const dispatched: Array<{ type: string; detail: unknown }> = [];
	const mockWindow = {
		localStorage: {
			setItem: (k: string, v: string) => storage.set(k, v),
			getItem: (k: string) => storage.get(k) ?? null,
		},
		dispatchEvent: (ev: { type: string; detail?: unknown }) => {
			dispatched.push({ type: ev.type, detail: ev.detail });
			return true;
		},
	};
	(globalThis as { window?: unknown }).window = mockWindow;

	try {
		store.replaceSettings({
			staleGuestKey: "should-be-removed",
			theme: "default",
			brightness: "dark",
			proxy: "st",
		});

		const appliedThemes: string[] = [];
		const appliedMotions: unknown[] = [];

		await applySyncedSettings(
			{
				theme: "light",
				proxy: "sj3",
				"compact-tabs": true,
				"persistent-tabs": true,
				"reduced-motion": "on",
			},
			{
				applyTheme: id => {
					appliedThemes.push(id);
				},
				applyMotion: val => {
					appliedMotions.push(val);
				},
				isPhone: () => false,
			},
		);

		const after = useSettingsStore.getState().settings;
		assert.equal("staleGuestKey" in after, false);
		assert.equal(after.theme, "light");
		assert.equal(after.proxy, "sj3");
		assert.equal(after["compact-tabs"], true);
		assert.equal(after.brightness, "dark");
		assert.equal(storage.get("fracital:persist-tabs"), "true");
		assert.deepEqual(dispatched, [{ type: "proxy-change", detail: { proxy: "sj3" } }]);
		assert.deepEqual(appliedThemes, ["light"]);
		assert.deepEqual([...appliedMotions], ["on"]);

		await applySyncedSettings(
			{
				theme: "default",
				[TAB_VIEW_SETTING]: false,
			},
			{
				applyTheme: id => {
					appliedThemes.push(id);
				},
				applyMotion: val => {
					appliedMotions.push(val);
				},
				isPhone: () => true,
			},
		);
		assert.equal(useSettingsStore.getState().settings[TAB_VIEW_SETTING], true);
	} finally {
		store.replaceSettings(prevSettings);
		if (origWindow === undefined) {
			delete (globalThis as { window?: unknown }).window;
		} else {
			(globalThis as { window?: unknown }).window = origWindow;
		}
	}
});
