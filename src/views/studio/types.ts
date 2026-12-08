import type { UserExtensionRecord } from "../../extensions/userExtensions";
import type { ExtensionRunAt } from "../../libs/storeApi";
import { BLOCK_RULES_LANG } from "./monacoTheme";

export type ExtVirtualFile = "styles.css" | "script.js" | "blocks.rules" | "manifest.json";

export const EXT_VIRTUAL_FILES: readonly { file: ExtVirtualFile; label: string; language: string }[] = [
	{ file: "styles.css", label: "styles.css", language: "css" },
	{ file: "script.js", label: "script.js", language: "javascript" },
	{ file: "blocks.rules", label: "blocks.rules", language: BLOCK_RULES_LANG },
	{ file: "manifest.json", label: "manifest.json", language: "json" },
];

export const EXT_ACCENT_SWATCHES = ["#fb74fe", "#a78bfa", "#38bdf8", "#34d399", "#fbbf24", "#fb7185", "#f97316", "#60a5fa"] as const;
export const EXT_QUICK_SITES = ["*", "youtube.com", "*.reddit.com", "github.com", "wikipedia.org"] as const;

export interface StudioExtensionDraft {
	/** Stable key inside Studio (existing extension `id`, or `new-<cuid>` for an unsaved project). */
	key: string;
	/** Persisted `/extensions/<id>.json` stem when saved. */
	savedId?: string;
	name: string;
	description: string;
	author: string;
	version: string;
	enabled: boolean;
	allow: string[];
	matches: string[];
	runAt: ExtensionRunAt;
	accentColor: string;
	css: string;
	js: string;
	blockText: string;
	/** Raw manifest override while user types invalid JSON mid-edit. */
	manifestRaw?: string;
	storeId?: string;
	storeSlug?: string;
	dirty: boolean;
}

export type StudioTab =
	| {
			kind: "file";
			id: string;
			path: string;
			name: string;
			language: string;
			content: string;
			savedContent: string;
			size: number;
			loading?: boolean;
			error?: string;
	  }
	| {
			kind: "ext";
			id: string;
			extKey: string;
			file: ExtVirtualFile;
			language: string;
	  };

export type StudioActivity = "explorer" | "extensions" | "search" | "templates";

export interface StudioVfsNode {
	name: string;
	path: string;
	isDirectory: boolean;
	size: number;
}

export const extDraftFromRecord = (ext: UserExtensionRecord): StudioExtensionDraft => ({
	key: ext.id,
	savedId: ext.id,
	name: ext.name,
	description: ext.description,
	author: ext.author,
	version: ext.version,
	enabled: ext.enabled,
	allow: [...ext.allow],
	matches: ext.matches.length ? [...ext.matches] : ["*"],
	runAt: ext.runAt,
	accentColor: ext.accentColor,
	css: ext.css ?? "",
	js: ext.js ?? "",
	blockText: (ext.blockRules ?? []).join("\n"),
	storeId: ext.storeId,
	storeSlug: ext.storeSlug,
	dirty: false,
});

export const parseBlockRulesText = (raw: string): string[] =>
	raw
		.split(/\r?\n/)
		.map(s => s.trim())
		.filter(s => s.length >= 3 && !s.startsWith("#"));

export const serializeExtManifest = (draft: StudioExtensionDraft): string =>
	JSON.stringify(
		{
			name: draft.name,
			description: draft.description,
			author: draft.author,
			version: draft.version,
			enabled: draft.enabled,
			runAt: draft.runAt,
			accentColor: draft.accentColor,
			matches: draft.matches,
		},
		null,
		2,
	);

export const getExtFileContent = (draft: StudioExtensionDraft, file: ExtVirtualFile): string => {
	switch (file) {
		case "styles.css":
			return draft.css;
		case "script.js":
			return draft.js;
		case "blocks.rules":
			return draft.blockText;
		case "manifest.json":
			return draft.manifestRaw ?? serializeExtManifest(draft);
	}
};

export const applyExtFileEdit = (draft: StudioExtensionDraft, file: ExtVirtualFile, value: string): StudioExtensionDraft => {
	if (file === "styles.css") return { ...draft, css: value, dirty: true };
	if (file === "script.js") return { ...draft, js: value, dirty: true };
	if (file === "blocks.rules") return { ...draft, blockText: value, dirty: true };
	// manifest.json: sync parsed fields live when valid JSON, keep raw text while user types
	try {
		const parsed = JSON.parse(value) as Partial<UserExtensionRecord>;
		if (parsed && typeof parsed === "object") {
			return {
				...draft,
				name: typeof parsed.name === "string" ? parsed.name : draft.name,
				description: typeof parsed.description === "string" ? parsed.description : draft.description,
				author: typeof parsed.author === "string" ? parsed.author : draft.author,
				version: typeof parsed.version === "string" ? parsed.version : draft.version,
				enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : draft.enabled,
				runAt: parsed.runAt === "document-start" ? "document-start" : parsed.runAt === "document-end" ? "document-end" : draft.runAt,
				accentColor: typeof parsed.accentColor === "string" && /^#[0-9a-f]{6}$/i.test(parsed.accentColor) ? parsed.accentColor : draft.accentColor,
				matches: Array.isArray(parsed.matches) ? parsed.matches.map(String).filter(Boolean) : draft.matches,
				manifestRaw: value,
				dirty: true,
			};
		}
	} catch {
		// Allow invalid JSON mid-edit without clobbering fields.
	}
	return { ...draft, manifestRaw: value, dirty: true };
};

export const formatFileSize = (bytes: number): string => {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};
