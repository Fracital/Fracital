import { loader, type Monaco } from "@monaco-editor/react";
import type * as MonacoEditor from "monaco-editor";

// Self-host the editor: the default loader pulls from a CDN at runtime, which
// filters block (and it leaks the dependency graph). The vendored tree is
// copied to /vendor/editor/vs at build time (see vite.config.ts).
loader.config({ paths: { vs: "/vendor/editor/vs" } });

export const STUDIO_THEME_NAME = "fracital-studio";
export const BLOCK_RULES_LANG = "fracital-rules";

let languagesRegistered = false;

/** Normalizes any CSS color string (`#rgb`, `#rrggbb`, `rgb(...)`) into `#rrggbb` for Monaco. */
const toHexColor = (raw: string | null | undefined, fallback: string): string => {
	const value = (raw ?? "").trim();
	if (/^#[0-9a-f]{6}$/i.test(value)) return value.toLowerCase();
	if (/^#[0-9a-f]{3}$/i.test(value)) {
		const [, a, b, c] = value;
		return `#${a}${a}${b}${b}${c}${c}`.toLowerCase();
	}
	const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(value);
	if (rgb) {
		const hex = (n: string) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, "0");
		return `#${hex(rgb[1])}${hex(rgb[2])}${hex(rgb[3])}`;
	}
	return fallback;
};

const readCssVar = (name: string, fallback: string): string => {
	if (typeof window === "undefined") return fallback;
	const root = document.getElementById("root") ?? document.documentElement;
	const val = getComputedStyle(root).getPropertyValue(name) || getComputedStyle(document.documentElement).getPropertyValue(name);
	return toHexColor(val, fallback);
};

/**
 * Defines and applies the Monaco theme synced to Fracital's active CSS variables
 * (`--primary`, `--secondary`, `--tertiary`, `--accent`, `--text-*`).
 */
export const applyStudioMonacoTheme = (monaco: Monaco, dark: boolean): void => {
	const bg = readCssVar("--primary", dark ? "#141218" : "#f7f4ef");
	const surface = readCssVar("--secondary", dark ? "#1d1a24" : "#efeae2");
	const elevated = readCssVar("--tertiary", dark ? "#272332" : "#e3dcd2");
	const accent = readCssVar("--accent", dark ? "#fb74fe" : "#d97706");
	const fg = readCssVar("--text-primary", dark ? "#f3effa" : "#221d18");
	const muted = readCssVar("--text-tertiary", dark ? "#7a7290" : "#8a7f73");

	const accNoHash = accent.replace("#", "");

	monaco.editor.defineTheme(STUDIO_THEME_NAME, {
		base: dark ? "vs-dark" : "vs",
		inherit: true,
		rules: [
			{ token: "comment", foreground: dark ? "6f6885" : "9ca3af", fontStyle: "italic" },
			{ token: "keyword", foreground: accNoHash, fontStyle: "bold" },
			{ token: "string", foreground: dark ? "86efac" : "15803d" },
			{ token: "number", foreground: dark ? "fbbf24" : "b45309" },
			{ token: "type", foreground: dark ? "7dd3fc" : "0284c7" },
			{ token: "delimiter", foreground: dark ? "9b92b5" : "6b7280" },
			{ token: "rule.pattern", foreground: dark ? "86efac" : "15803d" },
			{ token: "rule.wildcard", foreground: accNoHash, fontStyle: "bold" },
			{ token: "rule.scheme", foreground: dark ? "7dd3fc" : "0284c7" },
		],
		colors: {
			"editor.background": bg,
			"editor.foreground": fg,
			"editorGutter.background": bg,
			"editorLineNumber.foreground": muted,
			"editorLineNumber.activeForeground": fg,
			"editorCursor.foreground": accent,
			"editor.lineHighlightBackground": dark ? "#ffffff0a" : "#00000009",
			"editor.selectionBackground": `${accent}36`,
			"editor.inactiveSelectionBackground": `${accent}20`,
			"editorIndentGuide.background1": dark ? "#ffffff12" : "#00000012",
			"editorIndentGuide.activeBackground1": `${accent}60`,
			"editorWidget.background": surface,
			"editorWidget.border": dark ? "#ffffff20" : "#00000020",
			"editorSuggestWidget.background": surface,
			"editorSuggestWidget.selectedBackground": elevated,
			"editorSuggestWidget.highlightForeground": accent,
			"scrollbarSlider.background": dark ? "#ffffff18" : "#00000018",
			"scrollbarSlider.hoverBackground": dark ? "#ffffff2e" : "#0000002e",
		},
	});

	monaco.editor.setTheme(STUDIO_THEME_NAME);
};

/** Registers block-rule highlighting and extension-authoring snippets once per Monaco session. */
export const registerStudioLanguages = (monaco: Monaco): void => {
	if (languagesRegistered) return;
	languagesRegistered = true;

	monaco.languages.register({ id: BLOCK_RULES_LANG });
	monaco.languages.setMonarchTokensProvider(BLOCK_RULES_LANG, {
		tokenizer: {
			root: [
				[/^\s*#.*$/, "comment"],
				[/^(https?|\*):\/\//, "rule.scheme"],
				[/\*/, "rule.wildcard"],
				[/[^\s*#]+/, "rule.pattern"],
			],
		},
	});

	monaco.languages.registerCompletionItemProvider("javascript", {
		provideCompletionItems(model: MonacoEditor.editor.ITextModel, position: MonacoEditor.Position) {
			const word = model.getWordUntilPosition(position);
			const range = {
				startLineNumber: position.lineNumber,
				endLineNumber: position.lineNumber,
				startColumn: word.startColumn,
				endColumn: word.endColumn,
			};
			const kind = monaco.languages.CompletionItemKind.Snippet;
			const insertTextRules = monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet;
			return {
				suggestions: [
					{
						label: "fr-observe",
						kind,
						insertTextRules,
						range,
						detail: "Fracital Extension · Watch DOM mutations",
						insertText: [
							"const run = () => {",
							"\tdocument.querySelectorAll(\"${1:.selector}\").forEach(el => {",
							"\t\t${2:el.remove();}",
							"\t});",
							"};",
							"run();",
							"new MutationObserver(run).observe(document.documentElement, { childList: true, subtree: true });",
						].join("\n"),
					},
					{
						label: "fr-shortcut",
						kind,
						insertTextRules,
						range,
						detail: "Fracital Extension · Keyboard shortcut listener",
						insertText: [
							"window.addEventListener(\"keydown\", (e) => {",
							"\tif (e.altKey && e.key.toLowerCase() === \"${1:f}\") {",
							"\t\te.preventDefault();",
							"\t\t${2:document.documentElement.classList.toggle(\"fr-active\");}",
							"\t}",
							"});",
						].join("\n"),
					},
					{
						label: "fr-style",
						kind,
						insertTextRules,
						range,
						detail: "Fracital Extension · Inject dynamic <style> tag",
						insertText: [
							"const style = document.createElement(\"style\");",
							"style.textContent = `${1:body { outline: none; }}`;",
							"(document.head || document.documentElement).appendChild(style);",
						].join("\n"),
					},
				],
			};
		},
	});
};

export interface ExtensionTemplate {
	id: string;
	name: string;
	tagline: string;
	accentColor: string;
	matches: string[];
	runAt: "document-start" | "document-end";
	css?: string;
	js?: string;
	blockRules?: string[];
}

export const EXTENSION_TEMPLATES: readonly ExtensionTemplate[] = [
	{
		id: "yt-focus",
		name: "YouTube Focus Mode",
		tagline: "Hides Shorts shelves, dims related videos, and strips promo popups.",
		accentColor: "#fb74fe",
		matches: ["youtube.com", "*.youtube.com"],
		runAt: "document-end",
		css: `/* Hide Shorts shelves & gently dim related sidebar until hovered */\nytd-reel-shelf-renderer,\nytd-rich-section-renderer:has(ytd-rich-shelf-renderer[is-shorts]) {\n  display: none !important;\n}\n\n#secondary #related {\n  opacity: 0.35;\n  transition: opacity 180ms ease;\n}\n\n#secondary #related:hover {\n  opacity: 1;\n}\n`,
		js: `// Removes promotional banners as YouTube navigates\nconst clean = () => {\n  document.querySelectorAll("ytd-mealbar-promo-renderer, yt-mealbar-promo-renderer").forEach(el => el.remove());\n};\nclean();\nnew MutationObserver(clean).observe(document.documentElement, { childList: true, subtree: true });\n`,
		blockRules: ["*://www.youtube.com/pagead/*", "*://www.youtube.com/api/stats/ads*"],
	},
	{
		id: "universal-dark",
		name: "Quick Dark Mode",
		tagline: "Applies a clean inverted dark filter to bright sites while preserving media.",
		accentColor: "#a78bfa",
		matches: ["wikipedia.org", "*.wikipedia.org"],
		runAt: "document-start",
		css: `/* Smart inversion that keeps images and videos natural */\nhtml {\n  filter: invert(0.92) hue-rotate(180deg);\n  background: #111 !important;\n}\n\nimg, video, picture, canvas, iframe {\n  filter: invert(1) hue-rotate(180deg);\n}\n`,
	},
	{
		id: "tracker-shield",
		name: "Tracker Shield Pack",
		tagline: "Blocks common analytics, beacon, and telemetry endpoints across all sites.",
		accentColor: "#34d399",
		matches: ["*"],
		runAt: "document-start",
		blockRules: [
			"# Common analytics & telemetry endpoints",
			"*://*.google-analytics.com/*",
			"*://*.googletagmanager.com/*",
			"*://*.doubleclick.net/*",
			"*://*.hotjar.com/*",
			"*://*.segment.io/*",
		],
	},
	{
		id: "reading-helper",
		name: "Clean Reader Tweaks",
		tagline: "Adds smooth scrolling, comfortable line height, and Alt+R reader toggle.",
		accentColor: "#38bdf8",
		matches: ["*"],
		runAt: "document-end",
		css: `html {\n  scroll-behavior: smooth;\n}\n\nhtml.fr-reader article, html.fr-reader main {\n  max-width: 72ch !important;\n  margin-inline: auto !important;\n  line-height: 1.75 !important;\n  font-size: 1.06rem !important;\n}\n`,
		js: `// Press Alt+R to toggle centered reading width\nwindow.addEventListener("keydown", (e) => {\n  if (e.altKey && e.key.toLowerCase() === "r") {\n    e.preventDefault();\n    document.documentElement.classList.toggle("fr-reader");\n  }\n});\n`,
	},
];
