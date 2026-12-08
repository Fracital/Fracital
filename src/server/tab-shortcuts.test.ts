import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isMacPlatform, matchTabShortcut } from "../libs/tabShortcuts";
import { useTabsStore } from "../store";

const ev = (overrides: Partial<Parameters<typeof matchTabShortcut>[0]> = {}) => ({
	key: "t",
	code: "KeyT",
	ctrlKey: false,
	altKey: false,
	metaKey: false,
	shiftKey: false,
	repeat: false,
	...overrides,
});

describe("isMacPlatform", () => {
	it("matches both Chromium userAgentData ('macOS') and navigator.platform ('MacIntel')", () => {
		assert.equal(isMacPlatform("macOS"), true);
		assert.equal(isMacPlatform("MacIntel"), true);
		assert.equal(isMacPlatform("Windows"), false);
		assert.equal(isMacPlatform("Linux x86_64"), false);
	});
});

describe("matchTabShortcut", () => {
	it("uses Control+T and Control+Shift+T on macOS", () => {
		assert.equal(matchTabShortcut(ev({ ctrlKey: true }), true), "new-tab");
		assert.equal(matchTabShortcut(ev({ key: "T", ctrlKey: true, shiftKey: true }), true), "reopen-tab");
		assert.equal(matchTabShortcut(ev({ altKey: true }), true), null);
		assert.equal(matchTabShortcut(ev({ metaKey: true }), true), null);
		assert.equal(matchTabShortcut(ev({ ctrlKey: true, altKey: true }), true), null);
	});

	it("uses Alt+T and Alt+Shift+T on Windows and Linux", () => {
		assert.equal(matchTabShortcut(ev({ altKey: true }), false), "new-tab");
		assert.equal(matchTabShortcut(ev({ key: "T", altKey: true, shiftKey: true }), false), "reopen-tab");
		assert.equal(matchTabShortcut(ev({ ctrlKey: true }), false), null);
		assert.equal(matchTabShortcut(ev({ altKey: true, ctrlKey: true }), false), null);
	});

	it("ignores key repeat events", () => {
		assert.equal(matchTabShortcut(ev({ ctrlKey: true, repeat: true }), true), null);
		assert.equal(matchTabShortcut(ev({ altKey: true, shiftKey: true, repeat: true }), false), null);
	});
});

describe("useTabsStore reopenTab", () => {
	it("reopens closed tabs in LIFO order with history and skips untouched blank new tabs", () => {
		const initial = useTabsStore.getState();
		useTabsStore.setState({
			tabs: [
				{
					id: "t1",
					title: "New Tab",
					url: "about:newtab",
					displayUrl: "about:newtab",
					current: true,
					history: [{ url: "about:newtab", title: "New Tab", displayUrl: "about:newtab" }],
					historyIndex: 0,
				} as any,
			],
			closedTabs: [],
			groups: [],
			layout: ["t:t1"],
		});

		useTabsStore.getState().newTab({ id: "t2", title: "Settings", url: "about:settings", displayUrl: "about:settings" });
		useTabsStore.getState().newTab({ id: "t3", title: "Games", url: "about:games", displayUrl: "about:games" });
		useTabsStore.getState().newTab({ id: "t4", title: "New Tab", url: "about:newtab", displayUrl: "about:newtab" });

		useTabsStore.getState().closeTab("t2");
		useTabsStore.getState().closeTab("t3");
		// Blank untouched newtab should not shadow real closed tabs.
		useTabsStore.getState().closeTab("t4");

		assert.equal(useTabsStore.getState().reopenTab(), true);
		assert.equal(useTabsStore.getState().tabs.find(t => t.current)?.url, "about:games");

		assert.equal(useTabsStore.getState().reopenTab(), true);
		assert.equal(useTabsStore.getState().tabs.find(t => t.current)?.url, "about:settings");

		assert.equal(useTabsStore.getState().reopenTab(), false);

		// Restore initial store shape.
		useTabsStore.setState({
			tabs: initial.tabs,
			closedTabs: [],
			groups: initial.groups,
			layout: initial.layout,
		});
	});
});
