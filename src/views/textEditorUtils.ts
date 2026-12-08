export const getLanguageFromPath = (filePath?: string): string => {
	if (!filePath) return "plaintext";

	const extension = filePath.split(".").pop()?.toLowerCase();

	switch (extension) {
		case "ts":
		case "tsx":
			return "typescript";
		case "js":
		case "jsx":
		case "mjs":
		case "cjs":
			return "javascript";
		case "json":
		case "jsonc":
			return "json";
		case "css":
			return "css";
		case "scss":
			return "scss";
		case "less":
			return "less";
		case "html":
		case "htm":
			return "html";
		case "md":
		case "markdown":
			return "markdown";
		case "xml":
		case "svg":
			return "xml";
		case "yaml":
		case "yml":
			return "yaml";
		case "py":
			return "python";
		case "sh":
		case "bash":
		case "zsh":
			return "shell";
		case "sql":
			return "sql";
		case "ini":
		case "toml":
		case "env":
			return "ini";
		case "rules":
			return "fracital-rules";
		default:
			return "plaintext";
	}
};

export interface StudioRouteTarget {
	path?: string;
	extId?: string;
	newExt?: boolean;
}

export const parseStudioQuery = (query?: string, fallbackPath?: string): StudioRouteTarget => {
	if (fallbackPath) return { path: fallbackPath };
	if (!query) return {};
	const trimmed = query.trim();
	if (!trimmed) return {};
	if (!trimmed.includes("=")) return { path: decodeURIComponent(trimmed) };
	const params = new URLSearchParams(trimmed);
	const rawPath = params.get("path");
	const rawExt = params.get("ext");
	const rawNewExt = params.get("new-ext");
	return {
		path: rawPath ? decodeURIComponent(rawPath) : undefined,
		extId: rawExt ? decodeURIComponent(rawExt) : undefined,
		newExt: rawNewExt === "1" || rawNewExt === "true",
	};
};

export const getPathFromQuery = (query?: string, fallbackPath?: string): string | undefined => parseStudioQuery(query, fallbackPath).path;
