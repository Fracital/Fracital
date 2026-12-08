/**
 * Pure geometry and layout presets for split tabs / tiling (up to 4 simultaneous tabs).
 * Kept DOM-free so both the React UI and unit tests can share it cleanly.
 */

export const MAX_SPLIT_TILES = 4;

export const EMPTY_SLOT_PREFIX = "__split_empty__:";
export const isEmptySplitSlot = (id: string): boolean => id.startsWith(EMPTY_SLOT_PREFIX);
export const createEmptySplitSlot = (uid: string): string => `${EMPTY_SLOT_PREFIX}${uid}`;

export type SplitPreset =
	| "cols2"
	| "rows2"
	| "masterRight2"
	| "cols3"
	| "masterBottom2"
	| "grid2x2"
	| "masterRight3"
	| "cols4";

export interface SplitGroup {
	id: string;
	/** Ordered tab IDs in this split group (always 2..4 valid tabs). */
	tabIds: string[];
	preset: SplitPreset;
	/** Primary vertical split ratio (0.2..0.8). */
	splitX: number;
	/** Primary horizontal split ratio (0.2..0.8). */
	splitY: number;
	/** Secondary vertical split ratio for 3-column layouts (0.45..0.82). */
	splitX2: number;
}

export interface SplitRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface SplitDivider {
	axis: "v" | "h";
	pos: number;
	start: number;
	end: number;
	key: "splitX" | "splitY" | "splitX2" | "cols3_1";
}

export interface SplitPresetOption {
	id: SplitPreset;
	label: string;
}

export const SPLIT_PRESETS_BY_COUNT: Record<2 | 3 | 4, readonly SplitPresetOption[]> = {
	2: [
		{ id: "cols2", label: "Side by Side" },
		{ id: "rows2", label: "Top & Bottom" },
	],
	3: [
		{ id: "masterRight2", label: "Main Left + 2 Right" },
		{ id: "cols3", label: "3 Columns" },
		{ id: "masterBottom2", label: "Top + 2 Bottom" },
	],
	4: [
		{ id: "grid2x2", label: "2 × 2 Grid" },
		{ id: "masterRight3", label: "Main Left + 3 Right" },
		{ id: "cols4", label: "4 Columns" },
	],
};

export const clampRatio = (value: number, min = 0.22, max = 0.78): number =>
	Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : 0.5;

export const defaultPresetForCount = (count: number): SplitPreset => {
	if (count >= 4) return "grid2x2";
	if (count === 3) return "masterRight2";
	return "cols2";
};

export const normalizePreset = (count: number, preset: SplitPreset): SplitPreset => {
	const clampedCount = (count >= 4 ? 4 : count === 3 ? 3 : 2) as 2 | 3 | 4;
	const valid = SPLIT_PRESETS_BY_COUNT[clampedCount];
	return valid.some(p => p.id === preset) ? preset : valid[0].id;
};

/** Computes normalized [0..1] tile rects and draggable dividers for a split group. */
export const computeSplitGeometry = (
	count: number,
	rawPreset: SplitPreset,
	rawSplitX = 0.5,
	rawSplitY = 0.5,
	rawSplitX2 = 0.67,
): { rects: SplitRect[]; dividers: SplitDivider[] } => {
	const sx = clampRatio(rawSplitX);
	const sy = clampRatio(rawSplitY);
	const preset = normalizePreset(count, rawPreset);

	if (count <= 2) {
		if (preset === "rows2") {
			return {
				rects: [
					{ x: 0, y: 0, w: 1, h: sy },
					{ x: 0, y: sy, w: 1, h: 1 - sy },
				],
				dividers: [{ axis: "h", pos: sy, start: 0, end: 1, key: "splitY" }],
			};
		}
		return {
			rects: [
				{ x: 0, y: 0, w: sx, h: 1 },
				{ x: sx, y: 0, w: 1 - sx, h: 1 },
			],
			dividers: [{ axis: "v", pos: sx, start: 0, end: 1, key: "splitX" }],
		};
	}

	if (count === 3) {
		if (preset === "cols3") {
			const c1 = clampRatio(sx * 0.66, 0.2, 0.48);
			const c2 = clampRatio(rawSplitX2, c1 + 0.2, 0.8);
			return {
				rects: [
					{ x: 0, y: 0, w: c1, h: 1 },
					{ x: c1, y: 0, w: c2 - c1, h: 1 },
					{ x: c2, y: 0, w: 1 - c2, h: 1 },
				],
				dividers: [
					{ axis: "v", pos: c1, start: 0, end: 1, key: "cols3_1" },
					{ axis: "v", pos: c2, start: 0, end: 1, key: "splitX2" },
				],
			};
		}
		if (preset === "masterBottom2") {
			return {
				rects: [
					{ x: 0, y: 0, w: 1, h: sy },
					{ x: 0, y: sy, w: sx, h: 1 - sy },
					{ x: sx, y: sy, w: 1 - sx, h: 1 - sy },
				],
				dividers: [
					{ axis: "h", pos: sy, start: 0, end: 1, key: "splitY" },
					{ axis: "v", pos: sx, start: sy, end: 1, key: "splitX" },
				],
			};
		}
		return {
			rects: [
				{ x: 0, y: 0, w: sx, h: 1 },
				{ x: sx, y: 0, w: 1 - sx, h: sy },
				{ x: sx, y: sy, w: 1 - sx, h: 1 - sy },
			],
			dividers: [
				{ axis: "v", pos: sx, start: 0, end: 1, key: "splitX" },
				{ axis: "h", pos: sy, start: sx, end: 1, key: "splitY" },
			],
		};
	}

	// 4 tiles
	if (preset === "masterRight3") {
		return {
			rects: [
				{ x: 0, y: 0, w: sx, h: 1 },
				{ x: sx, y: 0, w: 1 - sx, h: 1 / 3 },
				{ x: sx, y: 1 / 3, w: 1 - sx, h: 1 / 3 },
				{ x: sx, y: 2 / 3, w: 1 - sx, h: 1 / 3 },
			],
			dividers: [{ axis: "v", pos: sx, start: 0, end: 1, key: "splitX" }],
		};
	}
	if (preset === "cols4") {
		return {
			rects: [
				{ x: 0, y: 0, w: 0.25, h: 1 },
				{ x: 0.25, y: 0, w: 0.25, h: 1 },
				{ x: 0.5, y: 0, w: 0.25, h: 1 },
				{ x: 0.75, y: 0, w: 0.25, h: 1 },
			],
			dividers: [],
		};
	}
	return {
		rects: [
			{ x: 0, y: 0, w: sx, h: sy },
			{ x: sx, y: 0, w: 1 - sx, h: sy },
			{ x: 0, y: sy, w: sx, h: 1 - sy },
			{ x: sx, y: sy, w: 1 - sx, h: 1 - sy },
		],
		dividers: [
			{ axis: "v", pos: sx, start: 0, end: 1, key: "splitX" },
			{ axis: "h", pos: sy, start: 0, end: 1, key: "splitY" },
		],
	};
};

const SLOT_GLYPHS = ["◧", "◨", "◩", "◪"] as const;
/** Compact slot indicator glyph for "Slot Badges" sidebar mode. */
export const splitSlotGlyph = (index: number): string => SLOT_GLYPHS[index] ?? String(index + 1);

/** Validates and normalizes persisted split groups against the restored tab IDs. */
export const sanitizeSplits = (raw: unknown, validTabIds: Iterable<string>): SplitGroup[] => {
	if (!Array.isArray(raw)) return [];
	const valid = new Set(validTabIds);
	const usedTabs = new Set<string>();
	const usedSplitIds = new Set<string>();
	const out: SplitGroup[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const item = entry as Partial<SplitGroup>;
		if (typeof item.id !== "string" || !item.id || usedSplitIds.has(item.id) || !Array.isArray(item.tabIds)) continue;
		const tabIds: string[] = [];
		for (const tid of item.tabIds) {
			if (typeof tid !== "string" || !tid) continue;
			if (tabIds.length >= MAX_SPLIT_TILES) break;
			if (isEmptySplitSlot(tid)) {
				if (!tabIds.includes(tid)) tabIds.push(tid);
			} else if (valid.has(tid) && !usedTabs.has(tid) && !tabIds.includes(tid)) {
				tabIds.push(tid);
			}
		}
		if (tabIds.length < 2 || !tabIds.some(tid => !isEmptySplitSlot(tid))) continue;
		usedSplitIds.add(item.id);
		for (const tid of tabIds) {
			if (!isEmptySplitSlot(tid)) usedTabs.add(tid);
		}
		out.push({
			id: item.id,
			tabIds,
			preset: normalizePreset(tabIds.length, (typeof item.preset === "string" ? item.preset : defaultPresetForCount(tabIds.length)) as SplitPreset),
			splitX: clampRatio(Number(item.splitX ?? 0.5)),
			splitY: clampRatio(Number(item.splitY ?? 0.5)),
			splitX2: clampRatio(Number(item.splitX2 ?? 0.67), 0.44, 0.82),
		});
	}
	return out;
};
