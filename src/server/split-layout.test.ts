import assert from "node:assert/strict";
import test from "node:test";
import {
	clampRatio,
	computeSplitGeometry,
	createEmptySplitSlot,
	defaultPresetForCount,
	isEmptySplitSlot,
	MAX_SPLIT_TILES,
	normalizePreset,
	sanitizeSplits,
	SPLIT_PRESETS_BY_COUNT,
	splitSlotGlyph,
} from "../libs/splitLayout";
import { useTabsStore } from "../store";

test("computeSplitGeometry covers unit square without overlaps for all 2/3/4 tile presets", () => {
	assert.equal(MAX_SPLIT_TILES, 4);
	for (const count of [2, 3, 4] as const) {
		const presets = SPLIT_PRESETS_BY_COUNT[count];
		assert.ok(presets.length >= 1, `expected presets for ${count} tiles`);
		for (const p of presets) {
			const geom = computeSplitGeometry(count, p.id, 0.45, 0.55, 0.72);
			assert.equal(geom.rects.length, count, `${p.id} should return ${count} rects`);
			if (p.id !== "cols4") {
				assert.ok(geom.dividers.length >= 1, `${p.id} should return at least 1 divider`);
			}
			let area = 0;
			for (const r of geom.rects) {
				assert.ok(r.x >= -1e-6 && r.y >= -1e-6, `${p.id} rect inside bounds`);
				assert.ok(r.w > 0.1 && r.h > 0.1, `${p.id} rect non-degenerate`);
				assert.ok(r.x + r.w <= 1 + 1e-6 && r.y + r.h <= 1 + 1e-6, `${p.id} rect fits unit square`);
				area += r.w * r.h;
			}
			assert.ok(Math.abs(area - 1) < 1e-6, `${p.id} total area should be 1, got ${area}`);
		}
	}
});

test("normalizePreset falls back to default preset when count changes", () => {
	assert.equal(defaultPresetForCount(2), "cols2");
	assert.equal(defaultPresetForCount(3), "masterRight2");
	assert.equal(defaultPresetForCount(4), "grid2x2");
	assert.equal(normalizePreset(2, "rows2"), "rows2");
	assert.equal(normalizePreset(3, "cols2"), "masterRight2");
	assert.equal(normalizePreset(4, "masterRight2"), "grid2x2");
});

test("clampRatio and splitSlotGlyph handle edge values", () => {
	assert.equal(clampRatio(0.05), 0.22);
	assert.equal(clampRatio(0.99), 0.78);
	assert.equal(clampRatio(Number.NaN), 0.5);
	assert.equal(splitSlotGlyph(0), "◧");
	assert.equal(splitSlotGlyph(3), "◪");
	assert.equal(splitSlotGlyph(9), "10");
});

test("useTabsStore split lifecycle enforces 4-tile cap and cleans up on closeTab", () => {
	useTabsStore.setState({
		tabs: [
			{ id: "a", title: "A", url: "https://a.example", displayUrl: "https://a.example", current: true },
			{ id: "b", title: "B", url: "https://b.example", displayUrl: "https://b.example", current: false },
			{ id: "c", title: "C", url: "https://c.example", displayUrl: "https://c.example", current: false },
			{ id: "d", title: "D", url: "https://d.example", displayUrl: "https://d.example", current: false },
			{ id: "e", title: "E", url: "https://e.example", displayUrl: "https://e.example", current: false },
		],
		groups: [],
		layout: [],
		splits: [],
		closedTabs: [],
	});

	const store = useTabsStore.getState();
	store.splitTabs("a", "b");
	assert.equal(useTabsStore.getState().splits.length, 1);
	assert.deepEqual(useTabsStore.getState().splits[0].tabIds, ["a", "b"]);
	assert.equal(useTabsStore.getState().splits[0].preset, "cols2");

	// Add up to 4 tiles
	store.splitTabs("a", "c");
	assert.deepEqual(useTabsStore.getState().splits[0].tabIds, ["a", "b", "c"]);
	assert.equal(useTabsStore.getState().splits[0].preset, "masterRight2");

	store.splitTabs("a", "d");
	assert.deepEqual(useTabsStore.getState().splits[0].tabIds, ["a", "b", "c", "d"]);
	assert.equal(useTabsStore.getState().splits[0].preset, "grid2x2");

	// 5th tab is ignored because cap is 4
	store.splitTabs("a", "e");
	assert.deepEqual(useTabsStore.getState().splits[0].tabIds, ["a", "b", "c", "d"]);

	// Swap & rotate
	const splitId = useTabsStore.getState().splits[0].id;
	store.swapSplitTiles(splitId, 0, 1);
	assert.deepEqual(useTabsStore.getState().splits[0].tabIds, ["b", "a", "c", "d"]);
	store.rotateSplitTiles(splitId);
	assert.deepEqual(useTabsStore.getState().splits[0].tabIds, ["a", "c", "d", "b"]);

	// Closing a member shrinks the split and keeps a sibling focused
	useTabsStore.getState().setCurrentTab("a");
	useTabsStore.getState().closeTab("a");
	assert.deepEqual(useTabsStore.getState().splits[0].tabIds, ["c", "d", "b"]);
	assert.equal(useTabsStore.getState().tabs.find(t => t.current)?.id, "c");

	// Removing a focused tab shifts focus to a remaining sibling so the removed tab exits the view
	useTabsStore.getState().setCurrentTab("d");
	useTabsStore.getState().removeTabFromSplit("d");
	assert.deepEqual(useTabsStore.getState().splits[0].tabIds, ["c", "b"]);
	assert.equal(useTabsStore.getState().tabs.find(t => t.current)?.id, "b");

	// Removing the focused tab in a 2-tile split dissolves the split and shows the other tab
	useTabsStore.getState().removeTabFromSplit("b");
	assert.equal(useTabsStore.getState().splits.length, 0);
	assert.equal(useTabsStore.getState().tabs.find(t => t.current)?.id, "c");
	assert.ok(useTabsStore.getState().tabs.some(t => t.id === "b"));
});

test("useTabsStore empty split slot opens, fills with open or new tab, and dismisses cleanly", () => {
	useTabsStore.setState({
		tabs: [
			{ id: "a", title: "A", url: "https://a.example", displayUrl: "https://a.example", current: true },
			{ id: "b", title: "B", url: "https://b.example", displayUrl: "https://b.example", current: false },
		],
		groups: [],
		layout: [],
		splits: [],
		closedTabs: [],
	});

	// Opening split view creates 1 real tab + 1 empty slot
	useTabsStore.getState().openSplitSlot("cols2");
	let split = useTabsStore.getState().splits[0];
	assert.ok(split);
	assert.equal(split.tabIds.length, 2);
	assert.equal(split.tabIds[0], "a");
	assert.ok(isEmptySplitSlot(split.tabIds[1]));

	// Dismissing the empty slot dissolves the 2-slot split
	useTabsStore.getState().dismissSplitSlot(split.id, split.tabIds[1]);
	assert.equal(useTabsStore.getState().splits.length, 0);

	// Re-open and fill with existing tab "b"
	useTabsStore.getState().openSplitSlot("rows2");
	split = useTabsStore.getState().splits[0];
	assert.equal(split.preset, "rows2");
	useTabsStore.getState().fillSplitSlot(split.id, split.tabIds[1], "b");
	assert.deepEqual(useTabsStore.getState().splits[0].tabIds, ["a", "b"]);
	assert.equal(useTabsStore.getState().tabs.find(t => t.current)?.id, "b");

	// Open a 3rd empty slot and fill it with a new tab
	useTabsStore.getState().openSplitSlot();
	split = useTabsStore.getState().splits[0];
	assert.equal(split.tabIds.length, 3);
	const emptySlot3 = split.tabIds[2];
	assert.ok(isEmptySplitSlot(emptySlot3));
	useTabsStore.getState().fillSplitSlotWithNewTab(split.id, emptySlot3, { title: "Games", url: "about:games" });
	split = useTabsStore.getState().splits[0];
	assert.equal(split.tabIds.length, 3);
	assert.ok(split.tabIds.every(id => !isEmptySplitSlot(id)));
	const created = useTabsStore.getState().tabs.find(t => t.id === split.tabIds[2]);
	assert.equal(created?.url, "about:games");
	assert.equal(created?.current, true);
});

test("setSplitTileCount and dropTabOnSplitSlot manage multi-slot empty tiles and drag-drop", () => {
	useTabsStore.setState({
		tabs: [
			{ id: "a", title: "A", url: "https://a.example", displayUrl: "https://a.example", current: true },
			{ id: "b", title: "B", url: "https://b.example", displayUrl: "https://b.example", current: false },
			{ id: "c", title: "C", url: "https://c.example", displayUrl: "https://c.example", current: false },
			{ id: "d", title: "D", url: "https://d.example", displayUrl: "https://d.example", current: false },
		],
		groups: [],
		layout: [],
		splits: [],
		closedTabs: [],
	});

	// Start with 2 tiles (1 real + 1 empty), then grow to 4 tiles directly from the picker
	useTabsStore.getState().openSplitSlot("cols2");
	let split = useTabsStore.getState().splits[0];
	useTabsStore.getState().setSplitTileCount(split.id, 4);
	split = useTabsStore.getState().splits[0];
	assert.equal(split.tabIds.length, 4);
	assert.equal(split.preset, "grid2x2");
	assert.equal(split.tabIds.filter(isEmptySplitSlot).length, 3);

	// Drag tab "b" into empty slot index 2
	useTabsStore.getState().dropTabOnSplitSlot(split.id, 2, "b");
	split = useTabsStore.getState().splits[0];
	assert.equal(split.tabIds[2], "b");

	// Drag tab "c" onto filled slot index 2 (replaces "b")
	useTabsStore.getState().dropTabOnSplitSlot(split.id, 2, "c");
	split = useTabsStore.getState().splits[0];
	assert.equal(split.tabIds[2], "c");

	// Drag tab "c" onto filled slot index 0 ("a") swaps them
	useTabsStore.getState().dropTabOnSplitSlot(split.id, 0, "c");
	split = useTabsStore.getState().splits[0];
	assert.equal(split.tabIds[0], "c");
	assert.equal(split.tabIds[2], "a");

	// Drag already-tiled tab "a" onto empty slot index 1 moves it there and leaves slot 2 empty
	useTabsStore.getState().dropTabOnSplitSlot(split.id, 1, "a");
	split = useTabsStore.getState().splits[0];
	assert.equal(split.tabIds[1], "a");
	assert.ok(isEmptySplitSlot(split.tabIds[2]));

	// Shrink back to 2 tiles (drops empty slots first, preserving "c" and "a")
	useTabsStore.getState().setSplitTileCount(split.id, 2);
	split = useTabsStore.getState().splits[0];
	assert.deepEqual(split.tabIds, ["c", "a"]);
	assert.equal(split.preset, "cols2");

	// Replace a filled tile directly with a fresh tab without leaving split view
	useTabsStore.getState().replaceSplitSlotWithNewTab(split.id, 1, { title: "Fresh", url: "about:settings" });
	split = useTabsStore.getState().splits[0];
	assert.equal(split.tabIds.length, 2);
	assert.equal(split.tabIds[0], "c");
	assert.notEqual(split.tabIds[1], "a");
	const replaced = useTabsStore.getState().tabs.find(t => t.id === split.tabIds[1]);
	assert.equal(replaced?.url, "about:settings");
	assert.equal(replaced?.current, true);
	// Previous tab "a" stays open in the tab bar
	assert.ok(useTabsStore.getState().tabs.some(t => t.id === "a"));
});

test("sanitizeSplits restores valid split views, clamps ratios, and drops stale or duplicate entries", () => {
	const emptySlot = createEmptySplitSlot("slot1");
	const restored = sanitizeSplits(
		[
			{ id: "s1", tabIds: ["a", "b", "missing"], preset: "rows2", splitX: 0.99, splitY: 0.35, splitX2: 0.7 },
			// Duplicate split id "s1" and duplicate tab "a" are skipped
			{ id: "s1", tabIds: ["c", "d"], preset: "cols2", splitX: 0.5, splitY: 0.5, splitX2: 0.67 },
			{ id: "s2", tabIds: ["a", "c"], preset: "cols2", splitX: 0.5, splitY: 0.5, splitX2: 0.67 },
			// Valid split with 1 real tab + 1 empty slot survives
			{ id: "s3", tabIds: ["c", emptySlot], preset: "grid2x2", splitX: 0.5, splitY: 0.5, splitX2: 0.67 },
			// Split with only empty slots is dropped
			{ id: "s4", tabIds: [createEmptySplitSlot("x"), createEmptySplitSlot("y")], preset: "cols2", splitX: 0.5, splitY: 0.5, splitX2: 0.67 },
		],
		["a", "b", "c", "d"],
	);

	assert.equal(restored.length, 2);
	assert.equal(restored[0].id, "s1");
	assert.deepEqual(restored[0].tabIds, ["a", "b"]);
	assert.equal(restored[0].preset, "rows2");
	assert.equal(restored[0].splitX, 0.78);
	assert.equal(restored[0].splitY, 0.35);

	assert.equal(restored[1].id, "s3");
	assert.deepEqual(restored[1].tabIds, ["c", emptySlot]);
	assert.equal(restored[1].preset, "cols2");
});
