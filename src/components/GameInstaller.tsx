import { ArrowDownTrayIcon, ArrowPathIcon, CheckIcon, ChevronDownIcon, ExclamationTriangleIcon, InformationCircleIcon, MagnifyingGlassIcon, PlayIcon, SparklesIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHolyAttr } from "../libs/holy-attr";
import { OFFICIAL_GAME_STORE_URL, unmarkBaseGameRemoved } from "../libs/updater";
import { useSettingsStore } from "../store";
import { GamesPath } from "../types";
import { HolyText } from "./common/HolyText";
import { SlidingPillGroup } from "./common/SlidingPillGroup";
import { GameInspectorShell } from "./GameInspectorShell";

interface StoreGame {
	id: string;
	title: string;
	description: string;
	type: "flash" | "html5";
	thumbnail?: string;
	author?: string;
	tags?: string[];
	swfUrl?: string;
	filesUrl?: string;
	// A single-file HTML5 game: saved as index.html, no zip.
	htmlUrl?: string;
	gameFile?: string;
	source: "base" | "store";
	storeName?: string;
	installed?: boolean;
}

interface GameStore {
	name: string;
	url: string;
	description?: string;
	// Turns a catalog that is not in the store.json shape into store games.
	parse?: (data: any) => Omit<StoreGame, "source" | "storeName">[];
	// Fixes up a single-file game's HTML before it is saved.
	patchHtml?: (html: string) => string;
}

interface GameInstallerProps {
	header?: ReactNode;
	inspectorOpen?: boolean;
	onInspectorOpenChange?: (open: boolean) => void;
	mobileInspectorOpen?: boolean;
	onMobileInspectorOpenChange?: (open: boolean) => void;
	installedTitles?: Set<string>;
	onComplete: () => void;
	onPlayInstalled?: (title: string) => void;
}

type StoreSort = "featured" | "available" | "alpha" | "zalpha";
type StatusFilter = "all" | "available" | "installed";
type EngineFilter = "all" | "flash" | "html5";

const PAGE_SIZE_OPTIONS = [24, 48, 96, 192] as const;
const DEFAULT_PAGE_SIZE = 48;
const PAGE_SIZE_STORAGE_KEY = "storePageSize";

const readStoredPageSize = (): number => {
	try {
		const raw = Number(localStorage.getItem(PAGE_SIZE_STORAGE_KEY));
		if ((PAGE_SIZE_OPTIONS as readonly number[]).includes(raw)) return raw;
	} catch {
		// Ignore storage errors.
	}
	return DEFAULT_PAGE_SIZE;
};

const SORT_OPTIONS: { value: StoreSort; label: string }[] = [
	{ value: "featured", label: "Featured" },
	{ value: "available", label: "Not Installed" },
	{ value: "alpha", label: "A–Z" },
	{ value: "zalpha", label: "Z–A" },
];

const GAME_STORES: GameStore[] = [
	{
		name: "Official Store",
		url: OFFICIAL_GAME_STORE_URL,
		description: "Curated official game catalog",
	},
	{
		name: "gn-math",
		url: "https://raw.githubusercontent.com/gn-math/assets/main/zones.json",
		description: "Community catalog of single-file HTML5 games",
		parse: parseGnMath,
		patchHtml: patchGnMathHtml,
	},
];

// gn-math's zones.json is a flat list whose URLs carry {COVER_URL}/{HTML_URL} placeholders.
// Entries that link elsewhere (its Discord invite) and its non-game "tools" are skipped.
function parseGnMath(zones: any) {
	if (!Array.isArray(zones)) return [];
	const base = "https://raw.githubusercontent.com/gn-math";
	return zones
		.filter((zone: any) => typeof zone.url === "string" && zone.url.startsWith("{HTML_URL}/") && !zone.special?.includes("tools"))
		.map((zone: any) => ({
			id: `gn-${zone.id}`,
			title: zone.name,
			description: "",
			type: "html5" as const,
			author: zone.author,
			tags: zone.special || [],
			thumbnail: zone.cover?.replace("{COVER_URL}", `${base}/covers/main`),
			htmlUrl: zone.url.replace("{HTML_URL}", `${base}/html/main`),
		}));
}

// About 40 of gn-math's Flash pages size the player with a stylesheet from a GitHub account
// that no longer exists, so the player collapses to nothing; this stands in for it.
function patchGnMathHtml(html: string) {
	return html.replace(/<link[^>]*cdn\.jsdelivr\.net\/gh\/AndreajnRcm4\/[^>]*>/gi, "<style>html,body{margin:0;height:100%;overflow:hidden}</style>");
}

/**
 * Parses catalog JSON while tolerating BOMs, JSONC comments, and trailing commas
 * (upstream community catalogs like gn-math's zones.json occasionally ship with trailing commas).
 */
function parseCatalogJson(raw: string): any {
	const cleaned = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
	try {
		return JSON.parse(cleaned);
	} catch {
		let noComments = "";
		let inString = false;
		let escaped = false;
		for (let i = 0; i < cleaned.length; i++) {
			const ch = cleaned[i];
			const next = cleaned[i + 1];
			if (inString) {
				noComments += ch;
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') {
				inString = true;
				noComments += ch;
				continue;
			}
			if (ch === "/" && next === "/") {
				i += 2;
				while (i < cleaned.length && cleaned[i] !== "\n") i++;
				if (i < cleaned.length) noComments += "\n";
				continue;
			}
			if (ch === "/" && next === "*") {
				i += 2;
				while (i < cleaned.length && !(cleaned[i] === "*" && cleaned[i + 1] === "/")) i++;
				i++;
				continue;
			}
			noComments += ch;
		}
		let out = "";
		inString = false;
		escaped = false;
		for (let i = 0; i < noComments.length; i++) {
			const ch = noComments[i];
			if (inString) {
				out += ch;
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') {
				inString = true;
				out += ch;
				continue;
			}
			if (ch === ",") {
				let j = i + 1;
				while (j < noComments.length && /\s/.test(noComments[j])) j++;
				if (noComments[j] === "}" || noComments[j] === "]") continue;
			}
			out += ch;
		}
		return JSON.parse(out);
	}
}

const discoverBaseGames = async (): Promise<StoreGame[]> => {
	const games: StoreGame[] = [];

	const gameMetadata = import.meta.glob("../assets/games/**/*.json", { eager: true });
	const gameAssets = import.meta.glob("../assets/games/**/*.swf", { eager: true, query: "?url", import: "default" });
	const gameThumbnails = import.meta.glob("../assets/games/**/*.{png,jpg,jpeg}", { eager: true, query: "?url", import: "default" });

	for (const [path, metadata] of Object.entries(gameMetadata)) {
		const data = metadata as any;
		if (!data.title) continue;

		const pathParts = path.split("/");
		const gameId = pathParts[pathParts.length - 2];

		let swfUrl: string | undefined;
		for (const [assetPath, assetUrl] of Object.entries(gameAssets)) {
			if (assetPath.includes(`/${gameId}/`)) {
				swfUrl = assetUrl as string;
				break;
			}
		}

		let thumbnail: string | undefined;
		for (const [assetPath, assetUrl] of Object.entries(gameThumbnails)) {
			if (assetPath.includes(`/${gameId}/`) && assetPath.includes("index.")) {
				thumbnail = assetUrl as string;
				break;
			}
		}

		games.push({
			id: gameId,
			title: data.title,
			description: data.description,
			type: data.type || "flash",
			author: data.author,
			tags: data.tags || [],
			swfUrl,
			thumbnail,
			source: "base",
		});
	}

	return games;
};

const sourceLabel = (game: StoreGame) => (game.source === "base" ? "Base" : game.storeName || "Store");

const sourceDescription = (game: StoreGame) => {
	if (game.source === "base") return "Bundled directly with the app for offline installation.";
	return GAME_STORES.find(s => s.name === game.storeName)?.description || "External game catalog.";
};

const formatKind = (game: StoreGame) => {
	if (game.type === "flash") return "Flash SWF";
	if (game.htmlUrl) return "HTML5 Single-File";
	return "HTML5 Archive";
};

const StoreSortDropdown = ({ value, dark, onChange }: { value: StoreSort; dark: boolean; onChange: (next: StoreSort) => void }) => {
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (!open) return;
		const onDown = (e: MouseEvent) => {
			if (ref.current && !e.composedPath().includes(ref.current)) setOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				setOpen(false);
				triggerRef.current?.focus();
			}
		};
		document.addEventListener("mousedown", onDown, true);
		document.addEventListener("keydown", onKey, true);
		return () => {
			document.removeEventListener("mousedown", onDown, true);
			document.removeEventListener("keydown", onKey, true);
		};
	}, [open]);

	const active = SORT_OPTIONS.find(o => o.value === value) ?? SORT_OPTIONS[0];

	return (
		<div ref={ref} className="relative">
			<button
				ref={triggerRef}
				type="button"
				aria-haspopup="listbox"
				aria-expanded={open}
				onClick={() => setOpen(v => !v)}
				className={`flex items-center justify-between gap-2 min-w-36 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
					open ? "bg-(--accent)/15 text-(--text-primary) inset-shadow-[0_0_0_1.5px_var(--accent)]" : dark ? "bg-[#ffffff0e] hover:bg-[#ffffff16] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#00000018] text-(--text-primary)"
				}`}
			>
				<HolyText text={active.label} />
				<ChevronDownIcon className={`size-3.5 shrink-0 stroke-current stroke-[1.5] text-(--text-secondary) duration-150 ${open ? "rotate-180 text-(--accent)" : ""}`} />
			</button>
			{open && (
				<div role="listbox" className={`absolute right-0 mt-1.5 z-30 min-w-44 p-1 rounded-xl shadow-xl border ${dark ? "bg-(--secondary) border-[#ffffff18]" : "bg-(--secondary) border-[#0000001a]"}`}>
					{SORT_OPTIONS.map(opt => {
						const selected = opt.value === value;
						return (
							<button
								key={opt.value}
								type="button"
								role="option"
								aria-selected={selected}
								onClick={() => {
									onChange(opt.value);
									setOpen(false);
								}}
								className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs font-semibold text-left cursor-pointer duration-150 ${
									selected ? "bg-(--accent)/18 text-(--accent)" : dark ? "text-(--text-primary) hover:bg-[#ffffff10]" : "text-(--text-primary) hover:bg-[#00000010]"
								}`}
							>
								<HolyText text={opt.label} />
								{selected && <CheckIcon className="size-3.5 shrink-0" />}
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
};

const PageSizeDropdown = ({ value, dark, onChange }: { value: number; dark: boolean; onChange: (next: number) => void }) => {
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (!open) return;
		const onDown = (e: MouseEvent) => {
			if (ref.current && !e.composedPath().includes(ref.current)) setOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				setOpen(false);
				triggerRef.current?.focus();
			}
		};
		document.addEventListener("mousedown", onDown, true);
		document.addEventListener("keydown", onKey, true);
		return () => {
			document.removeEventListener("mousedown", onDown, true);
			document.removeEventListener("keydown", onKey, true);
		};
	}, [open]);

	return (
		<div ref={ref} className="relative">
			<button
				ref={triggerRef}
				type="button"
				aria-haspopup="listbox"
				aria-expanded={open}
				onClick={() => setOpen(v => !v)}
				className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 border ${
					open ? "bg-(--accent)/15 text-(--text-primary) border-(--accent)" : dark ? "bg-[#ffffff0c] hover:bg-[#ffffff16] border-[#ffffff18] text-(--text-secondary) hover:text-(--text-primary)" : "bg-[#0000000c] hover:bg-[#00000016] border-[#00000018] text-(--text-secondary) hover:text-(--text-primary)"
				}`}
			>
				<span className="tabular-nums">
					{value} <HolyText text="per load" />
				</span>
				<ChevronDownIcon className={`size-3.5 shrink-0 stroke-current stroke-[1.5] text-(--text-secondary) duration-150 ${open ? "rotate-180 text-(--accent)" : ""}`} />
			</button>
			{open && (
				<div role="listbox" className={`absolute right-0 bottom-full mb-1.5 z-30 min-w-36 p-1 rounded-xl shadow-xl border ${dark ? "bg-(--secondary) border-[#ffffff18]" : "bg-(--secondary) border-[#0000001a]"}`}>
					{PAGE_SIZE_OPTIONS.map(size => {
						const selected = size === value;
						return (
							<button
								key={size}
								type="button"
								role="option"
								aria-selected={selected}
								onClick={() => {
									onChange(size);
									setOpen(false);
								}}
								className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs font-semibold text-left cursor-pointer duration-150 ${
									selected ? "bg-(--accent)/18 text-(--accent)" : dark ? "text-(--text-primary) hover:bg-[#ffffff10]" : "text-(--text-primary) hover:bg-[#00000010]"
								}`}
							>
								<span className="tabular-nums">
									{size} <HolyText text="per load" />
								</span>
								{selected && <CheckIcon className="size-3.5 shrink-0" />}
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
};

export const GameInstaller = ({ header, inspectorOpen: controlledInspectorOpen, onInspectorOpenChange, mobileInspectorOpen: controlledMobileOpen, onMobileInspectorOpenChange, installedTitles, onComplete, onPlayInstalled }: GameInstallerProps) => {
	const settings = useSettingsStore(state => state.settings);
	const dark = settings.brightness === "dark";

	const [availableGames, setAvailableGames] = useState<StoreGame[]>([]);
	const [diskInstalledTitles, setDiskInstalledTitles] = useState<Set<string>>(new Set());
	const [installingIds, setInstallingIds] = useState<Set<string>>(new Set());
	const [progress, setProgress] = useState<Record<string, number>>({});
	const [completed, setCompleted] = useState<Set<string>>(new Set());
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [failedStores, setFailedStores] = useState<string[]>([]);
	const [loading, setLoading] = useState(true);

	const [searchQuery, setSearchQuery] = useState("");
	const [selectedStore, setSelectedStore] = useState<string>("all");
	const [engineFilter, setEngineFilter] = useState<EngineFilter>("all");
	const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
	const [selectedTag, setSelectedTag] = useState<string>("all");
	const [sortBy, setSortBy] = useState<StoreSort>("featured");
	const [pageSize, setPageSize] = useState<number>(readStoredPageSize);
	const [visibleCount, setVisibleCount] = useState<number>(readStoredPageSize);

	const handlePageSizeChange = (nextSize: number) => {
		setPageSize(nextSize);
		setVisibleCount(nextSize);
		try {
			localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(nextSize));
		} catch {
			// Ignore storage errors.
		}
	};

	const [internalInspectorOpen, setInternalInspectorOpen] = useState(true);
	const [internalMobileOpen, setInternalMobileOpen] = useState(false);
	const [inspectedId, setInspectedId] = useState<string | null>(null);

	const inspectorOpen = controlledInspectorOpen ?? internalInspectorOpen;
	const setInspectorOpen = onInspectorOpenChange ?? setInternalInspectorOpen;
	const mobileInspectorOpen = controlledMobileOpen ?? internalMobileOpen;
	const setMobileInspectorOpen = onMobileInspectorOpenChange ?? setInternalMobileOpen;

	const { ref: searchInputRef, placeholder: searchInputAttrs } = useHolyAttr({ placeholder: "Search store games, authors, tags..." });
	const { ref: clearSearchRef, placeholder: clearSearchAttrs } = useHolyAttr({ "aria-label": "Clear search" });
	const { ref: refreshRef, placeholder: refreshAttrs } = useHolyAttr({ "aria-label": "Refresh catalogs", title: "Refresh catalogs" });
	const { ref: closeInspectorRef, placeholder: closeInspectorAttrs } = useHolyAttr({ "aria-label": "Close details" });

	const loadCatalog = useCallback(async () => {
		setLoading(true);
		setFailedStores([]);
		try {
			const installedSet = new Set<string>();
			try {
				const folders = await window.fr.fs.promises.readdir(GamesPath);
				for (const folder of folders) {
					try {
						const metadataPath = `${GamesPath}/${folder}/index.json`;
						const metadataContent = await window.fr.fs.promises.readFile(metadataPath, "utf8");
						const metadata = JSON.parse(metadataContent);
						if (metadata.title) installedSet.add(metadata.title);
					} catch {
						// Ignore malformed entries.
					}
				}
			} catch {
				// Games folder will be created on first install.
			}
			setDiskInstalledTitles(installedSet);

			const baseGames = await discoverBaseGames();
			const allGames: StoreGame[] = [...baseGames];
			const seenIds = new Set(baseGames.map(g => g.id));
			const seenTitles = new Set(baseGames.map(g => g.title));
			const failed: string[] = [];

			const results = await Promise.all(
				GAME_STORES.map(async store => {
					try {
						const response = await fetch(store.url);
						if (!response.ok) return { store, games: null as StoreGame[] | null };
						const storeData = parseCatalogJson(await response.text());
						const storeGames: StoreGame[] = (store.parse ? store.parse(storeData) : storeData.games || []).map((game: any) => ({
							...game,
							source: "store" as const,
							storeName: store.name,
						}));
						return { store, games: storeGames };
					} catch (err) {
						console.error(`Failed to load store ${store.name}:`, err);
						return { store, games: null as StoreGame[] | null };
					}
				}),
			);

			for (const { store, games: storeGames } of results) {
				if (!storeGames) {
					failed.push(store.name);
					continue;
				}
				// A game the app already bundles (or another store listed) shows once: the first copy wins.
				for (const game of storeGames) {
					if (seenIds.has(game.id) || seenTitles.has(game.title)) continue;
					seenIds.add(game.id);
					seenTitles.add(game.title);
					allGames.push(game);
				}
			}

			setFailedStores(failed);
			setAvailableGames(allGames);
		} catch (err) {
			console.error("Failed to load games:", err);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadCatalog();
	}, [loadCatalog]);

	const isGameInstalled = useCallback((game: StoreGame) => completed.has(game.id) || (installedTitles ? installedTitles.has(game.title) : diskInstalledTitles.has(game.title)), [completed, installedTitles, diskInstalledTitles]);

	const installGame = async (game: StoreGame) => {
		if (installingIds.has(game.id)) return;
		setInstallingIds(prev => new Set(prev).add(game.id));
		setErrors(prev => {
			if (!(game.id in prev)) return prev;
			const next = { ...prev };
			delete next[game.id];
			return next;
		});
		setProgress(prev => ({ ...prev, [game.id]: 0 }));

		try {
			const folderName = createId();
			const folderPath = `${GamesPath}/${folderName}`;

			await window.fr.fs.promises.mkdir(folderPath);

			if (game.type === "flash" && game.swfUrl) {
				const response = await fetch(game.swfUrl);
				if (!response.ok) throw new Error(`Failed to fetch ${game.title}`);

				const reader = response.body?.getReader();
				const contentLength = Number.parseInt(response.headers.get("Content-Length") || "0");
				let receivedLength = 0;
				const chunks: Uint8Array[] = [];

				if (reader) {
					while (true) {
						const { done, value } = await reader.read();
						if (done) break;
						chunks.push(value);
						receivedLength += value.length;
						const percent = contentLength > 0 ? (receivedLength / contentLength) * 100 : 50;
						setProgress(prev => ({ ...prev, [game.id]: Math.min(percent, 95) }));
					}
				}

				const allChunks = new Uint8Array(receivedLength);
				let position = 0;
				for (const chunk of chunks) {
					allChunks.set(chunk, position);
					position += chunk.length;
				}

				await window.fr.fs.promises.writeFile(`${folderPath}/game.swf`, window.fr.buffer.from(allChunks.buffer));
			} else if (game.type === "html5" && game.htmlUrl) {
				const response = await fetch(game.htmlUrl);
				if (!response.ok) throw new Error(`Failed to fetch ${game.title}`);
				setProgress(prev => ({ ...prev, [game.id]: 50 }));
				const html = await response.text();
				const patchHtml = GAME_STORES.find(store => store.name === game.storeName)?.patchHtml;
				await window.fr.fs.promises.writeFile(`${folderPath}/index.html`, patchHtml ? patchHtml(html) : html);
			} else if (game.type === "html5" && game.filesUrl) {
				const response = await fetch(game.filesUrl);
				if (!response.ok) throw new Error(`Failed to fetch ${game.title}`);

				const blob = await response.blob();
				setProgress(prev => ({ ...prev, [game.id]: 50 }));

				const JSZip = (await import("jszip")).default;
				const zip = await JSZip.loadAsync(blob);

				const files = Object.keys(zip.files);
				let processed = 0;

				for (const filename of files) {
					const file = zip.files[filename];
					if (!file.dir) {
						const content = await file.async("uint8array");
						await window.fr.fs.promises.writeFile(`${folderPath}/${filename}`, window.fr.buffer.from(content.buffer));
					}
					processed++;
					setProgress(prev => ({ ...prev, [game.id]: 50 + (processed / files.length) * 45 }));
				}
			}

			const now = new Date().toISOString();
			const metadata = {
				title: game.title,
				description: game.description,
				type: game.type,
				author: game.author,
				tags: game.tags,
				thumbnail: game.thumbnail,
				gameFile: game.gameFile || "index.html",
				createdAt: now,
				modifiedAt: now,
			};

			await window.fr.fs.promises.writeFile(`${folderPath}/index.json`, JSON.stringify(metadata, null, 2));
			if (game.storeName === "Official Store") {
				await unmarkBaseGameRemoved(game.id);
			}

			setProgress(prev => ({ ...prev, [game.id]: 100 }));
			setCompleted(prev => new Set([...prev, game.id]));
			setDiskInstalledTitles(prev => new Set([...prev, game.title]));
			onComplete();
		} catch (err) {
			console.error(`Failed to install ${game.title}:`, err);
			setErrors(prev => ({ ...prev, [game.id]: err instanceof Error ? err.message : "Installation failed" }));
		} finally {
			setInstallingIds(prev => {
				const next = new Set(prev);
				next.delete(game.id);
				return next;
			});
		}
	};

	// Source list with counts
	const sourceStats = useMemo(() => {
		const counts = new Map<string, number>();
		let baseCount = 0;
		for (const g of availableGames) {
			if (g.source === "base") baseCount++;
			else if (g.storeName) counts.set(g.storeName, (counts.get(g.storeName) || 0) + 1);
		}
		const list: { key: string; label: string; count: number }[] = [{ key: "all", label: "All Sources", count: availableGames.length }];
		if (baseCount > 0) list.push({ key: "base", label: "Base", count: baseCount });
		for (const [name, count] of counts.entries()) {
			list.push({ key: name, label: name, count });
		}
		return list;
	}, [availableGames]);

	const totalInstalledCount = useMemo(() => availableGames.filter(g => isGameInstalled(g)).length, [availableGames, isGameInstalled]);

	// Games scoped to current source (for tag strip)
	const sourceScopedGames = useMemo(() => availableGames.filter(game => selectedStore === "all" || (selectedStore === "base" && game.source === "base") || game.storeName === selectedStore), [availableGames, selectedStore]);

	const allTags = useMemo(() => {
		const set = new Set<string>();
		for (const g of sourceScopedGames) {
			for (const t of g.tags || []) {
				const clean = t.trim();
				if (clean) set.add(clean);
			}
		}
		return Array.from(set).sort((a, b) => a.localeCompare(b));
	}, [sourceScopedGames]);

	// Reset selected tag if no longer present in active source
	useEffect(() => {
		if (selectedTag !== "all" && !allTags.includes(selectedTag)) setSelectedTag("all");
	}, [allTags, selectedTag]);

	// Reset pagination when filters change
	useEffect(() => {
		setVisibleCount(pageSize);
	}, [searchQuery, selectedStore, engineFilter, statusFilter, selectedTag, sortBy, pageSize]);

	const filteredGames = useMemo(() => {
		const q = searchQuery.trim().toLowerCase();
		const list = sourceScopedGames.filter(game => {
			if (engineFilter !== "all" && game.type !== engineFilter) return false;
			const inst = isGameInstalled(game);
			if (statusFilter === "available" && inst) return false;
			if (statusFilter === "installed" && !inst) return false;
			if (selectedTag !== "all" && !game.tags?.includes(selectedTag)) return false;
			if (q) {
				const hit = game.title.toLowerCase().includes(q) || game.description?.toLowerCase().includes(q) || game.author?.toLowerCase().includes(q) || game.tags?.some(tag => tag.toLowerCase().includes(q));
				if (!hit) return false;
			}
			return true;
		});

		if (sortBy === "alpha") return [...list].sort((a, b) => a.title.localeCompare(b.title));
		if (sortBy === "zalpha") return [...list].sort((a, b) => b.title.localeCompare(a.title));
		if (sortBy === "available") {
			return [...list].sort((a, b) => Number(isGameInstalled(a)) - Number(isGameInstalled(b)));
		}
		return list;
	}, [sourceScopedGames, engineFilter, statusFilter, selectedTag, searchQuery, sortBy, isGameInstalled]);

	const hasActiveFilters = Boolean(searchQuery.trim()) || selectedStore !== "all" || engineFilter !== "all" || statusFilter !== "all" || selectedTag !== "all";

	// Pick a featured game when browsing unfiltered All Sources (prefer an uninstalled Base/Official game with cover art)
	const featuredGame = useMemo(() => {
		if (hasActiveFilters || availableGames.length === 0) return null;
		return availableGames.find(g => !isGameInstalled(g) && g.thumbnail && (g.source === "base" || g.storeName === "Official Store")) ?? availableGames.find(g => !isGameInstalled(g) && g.thumbnail) ?? availableGames.find(g => g.thumbnail) ?? availableGames[0];
	}, [hasActiveFilters, availableGames, isGameInstalled]);

	// Keep inspected game synced
	const inspectedGame = useMemo(() => {
		if (availableGames.length === 0) return null;
		if (inspectedId) {
			const found = availableGames.find(g => g.id === inspectedId);
			if (found) return found;
		}
		return filteredGames[0] ?? featuredGame ?? availableGames[0] ?? null;
	}, [availableGames, inspectedId, filteredGames, featuredGame]);

	const inspectStoreGame = (game: StoreGame, openPanel = false, el?: Element | null) => {
		setInspectedId(game.id);
		if (openPanel) {
			const frameWidth = el?.closest("[data-tab-frame]")?.clientWidth ?? window.innerWidth;
			if (frameWidth < 1024) setMobileInspectorOpen(true);
			else setInspectorOpen(true);
		}
	};

	const visibleGames = useMemo(() => filteredGames.slice(0, visibleCount), [filteredGames, visibleCount]);
	const remainingCount = Math.max(0, filteredGames.length - visibleGames.length);

	const renderInspectorBody = (game: StoreGame, onClose: () => void) => {
		const isInstalling = installingIds.has(game.id);
		const isInstalled = isGameInstalled(game);
		const errorMsg = errors[game.id];
		const pct = Math.round(progress[game.id] || 0);

		return (
			<div className="flex flex-col h-full min-h-0">
				{/* Inspector header */}
				<div className={`flex items-center justify-between gap-2 px-4 py-3 border-b shrink-0 ${dark ? "border-[#ffffff12]" : "border-[#00000014]"}`}>
					<HolyText as="span" className="text-xs font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Store Details" />
					<button ref={closeInspectorRef} {...closeInspectorAttrs} type="button" onClick={onClose} className={`flex items-center justify-center size-7 rounded-lg text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer duration-150 ${dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"}`}>
						<XMarkIcon className="size-4" />
					</button>
				</div>

				{/* Scrollable body */}
				<div className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-4">
					{/* Cover preview */}
					<div className={`relative aspect-video rounded-xl overflow-hidden bg-(--primary) shrink-0 border ${dark ? "border-[#ffffff16]" : "border-[#00000018]"}`}>
						{game.thumbnail ? (
							<img src={game.thumbnail} alt="" className="w-full h-full object-cover" />
						) : (
							<div className="flex items-center justify-center w-full h-full">
								<ArrowDownTrayIcon className="size-12 text-(--text-tertiary)" />
							</div>
						)}
						<div className="absolute top-2 left-2 flex items-center gap-1.5">
							{/* Engine type: a data value. */}
							<span className="px-2 py-0.5 rounded-md text-[11px] font-bold uppercase bg-black/70 text-white backdrop-blur-sm">{game.type === "html5" ? "HTML5" : "Flash"}</span>
							<span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-black/70 text-white/90 backdrop-blur-sm">{sourceLabel(game)}</span>
						</div>
						{isInstalled && (
							<span className="absolute top-2 right-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-emerald-500/90 text-white backdrop-blur-sm">
								<CheckIcon className="size-3" />
								<HolyText text="Installed" />
							</span>
						)}
					</div>

					{/* Title & Author */}
					<div className="min-w-0">
						{/* Game title & author: data values. */}
						<h2 className="text-xl font-bold leading-snug text-(--text-primary) break-words">{game.title}</h2>
						{game.author && (
							<p className="mt-0.5 text-xs text-(--text-secondary) truncate">
								<HolyText text="by" /> {game.author}
							</p>
						)}
					</div>

					{/* Primary Action */}
					{isInstalling ? (
						<div className={`p-3 rounded-lg border flex flex-col gap-2 ${dark ? "bg-[#ffffff08] border-[#ffffff16]" : "bg-[#00000008] border-[#00000016]"}`}>
							<div className="flex items-center justify-between text-xs font-semibold">
								<HolyText text="Downloading..." />
								<span className="text-(--accent) tabular-nums">{pct}%</span>
							</div>
							<div className={`w-full h-2 rounded-full overflow-hidden ${dark ? "bg-[#ffffff14]" : "bg-[#00000014]"}`}>
								<div className="h-full bg-(--accent) transition-all duration-200 rounded-full" style={{ width: `${pct}%` }} />
							</div>
						</div>
					) : isInstalled ? (
						<div className="flex items-center gap-2">
							{onPlayInstalled ? (
								<button
									type="button"
									onClick={() => {
										setMobileInspectorOpen(false);
										onPlayInstalled(game.title);
									}}
									className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
								>
									<PlayIcon className="size-4" />
									<HolyText text="Play Now" />
								</button>
							) : (
								<div className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-bold bg-emerald-500/20 text-emerald-400">
									<CheckIcon className="size-4" />
									<HolyText text="Installed" />
								</div>
							)}
						</div>
					) : (
						<div className="flex flex-col gap-2">
							{errorMsg && (
								<div className="flex items-start gap-2 p-2.5 rounded-lg border border-red-500/30 bg-red-500/12 text-xs text-red-400">
									<ExclamationTriangleIcon className="size-4 shrink-0 mt-0.5" />
									<span className="break-words">{errorMsg}</span>
								</div>
							)}
							<button
								type="button"
								onClick={() => void installGame(game)}
								className={`w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-bold cursor-pointer duration-150 ${errorMsg ? "bg-red-500 text-white hover:bg-red-600" : "bg-(--accent) text-white hover:brightness-110"}`}
							>
								<ArrowDownTrayIcon className="size-4" />
								<HolyText text={errorMsg ? "Retry Download" : "Download Game"} />
							</button>
						</div>
					)}

					{/* Description */}
					{game.description ? <p className="text-xs leading-relaxed text-(--text-secondary) whitespace-pre-wrap">{game.description}</p> : <HolyText as="p" className="text-xs italic text-(--text-tertiary)" text="No description provided by this catalog." />}

					{/* Info grid */}
					<div className="grid grid-cols-2 gap-2">
						<div className={`p-2.5 rounded-lg border ${dark ? "bg-[#ffffff08] border-[#ffffff14]" : "bg-[#0000000a] border-[#00000014]"}`}>
							<HolyText as="div" className="text-[11px] font-medium text-(--text-tertiary)" text="Source" />
							{/* Catalog source name: a data value. */}
							<div className="mt-0.5 text-sm font-bold text-(--text-primary) truncate">{sourceLabel(game)}</div>
						</div>
						<div className={`p-2.5 rounded-lg border ${dark ? "bg-[#ffffff08] border-[#ffffff14]" : "bg-[#0000000a] border-[#00000014]"}`}>
							<HolyText as="div" className="text-[11px] font-medium text-(--text-tertiary)" text="Format" />
							<HolyText as="div" className="mt-0.5 text-sm font-bold text-(--text-primary) truncate" text={formatKind(game)} />
						</div>
					</div>

					{/* Tags */}
					{game.tags && game.tags.length > 0 && (
						<div className="flex flex-col gap-1.5">
							<HolyText as="span" className="text-[11px] font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Tags" />
							<div className="flex flex-wrap gap-1.5">
								{game.tags.map((tag, i) => (
									<button
										key={`${tag}-${i}`}
										type="button"
										onClick={() => {
											setSelectedTag(prev => (prev === tag ? "all" : tag));
											setMobileInspectorOpen(false);
										}}
										className={`px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
											selectedTag === tag ? "bg-(--accent) text-white" : dark ? "bg-[#ffffff10] text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#ffffff1c]" : "bg-[#00000010] text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#0000001c]"
										}`}
									>
										{tag}
									</button>
								))}
							</div>
						</div>
					)}

					{/* Source note */}
					<div className={`mt-auto pt-3 border-t text-xs text-(--text-tertiary) leading-relaxed ${dark ? "border-[#ffffff12]" : "border-[#00000014]"}`}>
						<HolyText text={sourceDescription(game)} />
					</div>
				</div>
			</div>
		);
	};

	const featuredInstalling = featuredGame ? installingIds.has(featuredGame.id) : false;
	const featuredInstalled = featuredGame ? isGameInstalled(featuredGame) : false;
	const featuredPct = featuredGame ? Math.round(progress[featuredGame.id] || 0) : 0;

	return (
		<div className="relative flex flex-1 min-h-0 size-full overflow-hidden">
			{/* Main Catalog Pane */}
			<div className="flex-1 min-w-0 min-h-0 overflow-y-auto p-4 @tab-sm/tab:p-6 pb-24">
				<div className="flex flex-col gap-5 max-w-6xl mx-auto">
					{header}

					{/* Source pills + catalog summary + refresh */}
					<div className="flex flex-col gap-3">
						<div className="flex flex-wrap items-center justify-between gap-2.5">
							<div className="flex flex-wrap items-center gap-1.5">
								{sourceStats.map(src => {
									const active = selectedStore === src.key;
									return (
										<button
											key={src.key}
											type="button"
											onClick={() => setSelectedStore(src.key)}
											className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 border ${
												active
													? "bg-(--accent) text-white border-(--accent)"
													: dark
														? "bg-[#ffffff0a] hover:bg-[#ffffff14] text-(--text-secondary) hover:text-(--text-primary) border-[#ffffff14]"
														: "bg-[#0000000a] hover:bg-[#00000014] text-(--text-secondary) hover:text-(--text-primary) border-[#00000014]"
											}`}
										>
											{src.key === "all" || src.key === "base" ? <HolyText text={src.label} /> : <span>{src.label}</span>}
											<span className={`px-1.5 py-0.5 rounded-md text-[11px] leading-none tabular-nums ${active ? "bg-white/20 text-white" : dark ? "bg-[#ffffff12] text-(--text-tertiary)" : "bg-[#00000012] text-(--text-tertiary)"}`}>{src.count}</span>
										</button>
									);
								})}
							</div>

							<div className="flex items-center gap-2 text-xs text-(--text-tertiary)">
								{installingIds.size > 0 && (
									<span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg font-semibold bg-(--accent)/15 text-(--accent)">
										<span className="size-2 rounded-full bg-(--accent) animate-pulse" />
										<span>
											{installingIds.size} <HolyText text="downloading" />
										</span>
									</span>
								)}
								{!loading && availableGames.length > 0 && (
									<span className="hidden @tab-sm/tab:inline tabular-nums">
										{totalInstalledCount}/{availableGames.length} <HolyText text="installed" />
									</span>
								)}
								<button
									ref={refreshRef}
									{...refreshAttrs}
									type="button"
									disabled={loading}
									onClick={() => void loadCatalog()}
									className={`flex items-center justify-center size-8 rounded-lg cursor-pointer duration-150 disabled:opacity-50 ${
										dark ? "bg-[#ffffff0e] hover:bg-[#ffffff18] text-(--text-secondary) hover:text-(--text-primary)" : "bg-[#0000000e] hover:bg-[#00000018] text-(--text-secondary) hover:text-(--text-primary)"
									}`}
								>
									<ArrowPathIcon className={`size-4 ${loading ? "animate-spin" : ""}`} />
								</button>
							</div>
						</div>

						{/* Search + Engine + Status + Sort Toolbar */}
						<div className="flex flex-wrap items-center justify-between gap-2.5">
							<div className={`flex items-center gap-2 flex-1 min-w-52 max-w-sm px-3 py-2 rounded-lg duration-150 ${dark ? "bg-[#ffffff0e] focus-within:inset-shadow-[0_0_0_1.5px_var(--accent)]" : "bg-[#00000010] focus-within:inset-shadow-[0_0_0_1.5px_var(--accent)]"}`}>
								<MagnifyingGlassIcon className="size-4 shrink-0 text-(--text-tertiary)" />
								{/* User's search query: a form value. */}
								<input
									ref={searchInputRef}
									{...searchInputAttrs}
									type="text"
									value={searchQuery}
									onChange={e => setSearchQuery(e.target.value)}
									onKeyDown={e => {
										if (e.key === "Escape" && searchQuery) setSearchQuery("");
									}}
									className="min-w-0 flex-1 bg-transparent text-sm font-medium text-(--text-primary) outline-none"
								/>
								{searchQuery && (
									<button ref={clearSearchRef} {...clearSearchAttrs} type="button" onClick={() => setSearchQuery("")} className="shrink-0 rounded-full p-0.5 text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer">
										<XMarkIcon className="size-3.5" />
									</button>
								)}
							</div>

							<div className="flex flex-wrap items-center gap-2">
								{/* Engine filter */}
								<SlidingPillGroup value={engineFilter} className={`inline-flex p-1 rounded-lg gap-0.5 ${dark ? "bg-[#ffffff0e]" : "bg-[#00000012]"}`} thumbClassName="rounded-md bg-(--accent)">
									{(
										[
											["all", "All"],
											["flash", "Flash"],
											["html5", "HTML5"],
										] as const
									).map(([val, label]) => (
										<button
											key={val}
											type="button"
											data-pill-value={val}
											onClick={() => setEngineFilter(val)}
											className={`relative z-10 px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer duration-150 ${engineFilter === val ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
										>
											<HolyText text={label} />
										</button>
									))}
								</SlidingPillGroup>

								{/* Install status filter */}
								<SlidingPillGroup value={statusFilter} className={`inline-flex p-1 rounded-lg gap-0.5 ${dark ? "bg-[#ffffff0e]" : "bg-[#00000012]"}`} thumbClassName="rounded-md bg-(--accent)">
									{(
										[
											["all", "All"],
											["available", "New"],
											["installed", "Installed"],
										] as const
									).map(([val, label]) => (
										<button
											key={val}
											type="button"
											data-pill-value={val}
											onClick={() => setStatusFilter(val)}
											className={`relative z-10 px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer duration-150 ${statusFilter === val ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
										>
											<HolyText text={label} />
										</button>
									))}
								</SlidingPillGroup>

								<StoreSortDropdown value={sortBy} dark={dark} onChange={setSortBy} />
							</div>
						</div>
					</div>

					{/* Failed store warning banner */}
					{failedStores.length > 0 && !loading && (
						<div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 text-xs text-amber-400">
							<div className="flex items-center gap-2">
								<ExclamationTriangleIcon className="size-4 shrink-0" />
								<span>
									<HolyText text="Could not reach catalog:" /> {failedStores.join(", ")}
								</span>
							</div>
							<button type="button" onClick={() => void loadCatalog()} className="px-2.5 py-1 rounded-lg font-semibold bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 cursor-pointer duration-150">
								<HolyText text="Retry" />
							</button>
						</div>
					)}

					{loading ? (
						<div className="flex flex-col items-center justify-center py-24 gap-4">
							<div className="size-11 border-4 border-(--accent) border-t-transparent rounded-full animate-spin" />
							<HolyText className="text-sm font-semibold text-(--text-secondary)" text="Loading catalogs..." />
						</div>
					) : (
						<>
							{/* Featured Store Spotlight */}
							{featuredGame && (
								<div className={`relative rounded-xl overflow-hidden border ${dark ? "bg-(--tertiary) border-[#ffffff1a]" : "bg-(--tertiary)/40 border-[#0000001a]"}`}>
									{featuredGame.thumbnail && <img src={featuredGame.thumbnail} alt="" aria-hidden="true" className="absolute inset-0 w-full h-full object-cover scale-105 blur-md opacity-35 pointer-events-none select-none" />}
									<div aria-hidden="true" className={`absolute inset-0 pointer-events-none ${dark ? "bg-gradient-to-r from-(--primary)/95 via-(--primary)/80 to-(--primary)/40" : "bg-gradient-to-r from-(--secondary)/95 via-(--secondary)/85 to-(--secondary)/50"}`} />
									<div className="relative z-10 p-5 @tab-sm/tab:p-6 flex flex-col @tab-sm/tab:flex-row @tab-sm/tab:items-center justify-between gap-5">
										<div className="flex flex-col gap-2 min-w-0 max-w-xl">
											<div className="flex flex-wrap items-center gap-2 text-xs">
												<span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-bold bg-(--accent)/20 text-(--accent)">
													<SparklesIcon className="size-3.5" />
													<HolyText text="Featured Pick" />
												</span>
												<span className={`px-2 py-0.5 rounded-md font-semibold uppercase ${dark ? "bg-[#ffffff14] text-(--text-secondary)" : "bg-[#00000012] text-(--text-secondary)"}`}>{featuredGame.type === "html5" ? "HTML5" : "Flash"}</span>
												<span className={`px-2 py-0.5 rounded-md font-semibold ${dark ? "bg-[#ffffff14] text-(--text-secondary)" : "bg-[#00000012] text-(--text-secondary)"}`}>{sourceLabel(featuredGame)}</span>
											</div>
											<h2 className="text-2xl @tab-sm/tab:text-3xl font-bold tracking-tight text-(--text-primary) truncate">{featuredGame.title}</h2>
											{featuredGame.description ? (
												<p className="text-xs @tab-sm/tab:text-sm text-(--text-secondary) line-clamp-2 leading-relaxed">{featuredGame.description}</p>
											) : featuredGame.author ? (
												<p className="text-xs @tab-sm/tab:text-sm text-(--text-secondary)">
													<HolyText text="by" /> {featuredGame.author}
												</p>
											) : null}
											<div className="flex flex-wrap items-center gap-2 pt-1.5">
												{featuredInstalling ? (
													<div className="flex items-center gap-3 px-4 py-2 rounded-lg bg-(--accent)/20 text-(--accent) text-sm font-bold">
														<HolyText text="Downloading..." />
														<span className="tabular-nums">{featuredPct}%</span>
													</div>
												) : featuredInstalled ? (
													<button type="button" onClick={() => onPlayInstalled?.(featuredGame.title)} className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-bold bg-emerald-500 text-white hover:brightness-110 cursor-pointer duration-150">
														<PlayIcon className="size-4" />
														<HolyText text="Play Now" />
													</button>
												) : (
													<button type="button" onClick={() => void installGame(featuredGame)} className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150">
														<ArrowDownTrayIcon className="size-4" />
														<HolyText text="Download" />
													</button>
												)}
												<button
													type="button"
													onClick={() => inspectStoreGame(featuredGame, true)}
													className={`flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-semibold cursor-pointer duration-150 ${
														dark ? "bg-[#ffffff10] hover:bg-[#ffffff1c] text-(--text-secondary) hover:text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001c] text-(--text-secondary) hover:text-(--text-primary)"
													}`}
												>
													<InformationCircleIcon className="size-4" />
													<HolyText text="Details" />
												</button>
											</div>
										</div>
										{featuredGame.thumbnail && (
											<div className="hidden @tab-md/tab:block w-56 aspect-video rounded-xl overflow-hidden shrink-0 shadow-xl border border-white/20">
												<img src={featuredGame.thumbnail} alt="" className="w-full h-full object-cover" />
											</div>
										)}
									</div>
								</div>
							)}

							{/* Tag Strip */}
							{allTags.length > 0 && (
								<div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
									<button
										type="button"
										onClick={() => setSelectedTag("all")}
										className={`shrink-0 px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
											selectedTag === "all" ? "bg-(--accent) text-white" : dark ? "bg-[#ffffff0c] hover:bg-[#ffffff16] text-(--text-secondary) hover:text-(--text-primary)" : "bg-[#0000000e] hover:bg-[#00000018] text-(--text-secondary) hover:text-(--text-primary)"
										}`}
									>
										<HolyText text="All Tags" />
									</button>
									{allTags.map(tag => (
										<button
											key={tag}
											type="button"
											onClick={() => setSelectedTag(prev => (prev === tag ? "all" : tag))}
											className={`shrink-0 px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
												selectedTag === tag ? "bg-(--accent) text-white" : dark ? "bg-[#ffffff0c] hover:bg-[#ffffff16] text-(--text-secondary) hover:text-(--text-primary)" : "bg-[#0000000e] hover:bg-[#00000018] text-(--text-secondary) hover:text-(--text-primary)"
											}`}
										>
											{tag}
										</button>
									))}
								</div>
							)}

							{/* Catalog Grid */}
							{visibleGames.length > 0 ? (
								<>
									<div className={`grid gap-3.5 ${inspectorOpen ? "grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-xl/tab:grid-cols-3 @tab-2xl/tab:grid-cols-4" : "grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-md/tab:grid-cols-3 @tab-xl/tab:grid-cols-4 @tab-2xl/tab:grid-cols-5"}`}>
										{visibleGames.map(game => {
											const isInspected = inspectedGame?.id === game.id && inspectorOpen;
											const isInstalling = installingIds.has(game.id);
											const isInstalled = isGameInstalled(game);
											const hasError = Boolean(errors[game.id]);
											const pct = Math.round(progress[game.id] || 0);

											return (
												<div
													key={game.id}
													onClick={e => {
														const w = e.currentTarget.closest("[data-tab-frame]")?.clientWidth ?? window.innerWidth;
														inspectStoreGame(game, w < 1024, e.currentTarget);
													}}
													className={`group flex flex-col rounded-xl overflow-hidden cursor-pointer duration-150 border ${
														isInspected ? "bg-(--accent)/10 border-(--accent) ring-1 ring-(--accent)" : dark ? "bg-[#ffffff08] hover:bg-[#ffffff10] border-[#ffffff1a] hover:border-[#ffffff32]" : "bg-[#00000008] hover:bg-[#00000010] border-[#0000001a] hover:border-[#00000032]"
													}`}
												>
													{/* Thumbnail */}
													<div className="relative aspect-video bg-(--primary) overflow-hidden shrink-0">
														{game.thumbnail ? (
															<img src={game.thumbnail} alt="" loading="lazy" className="w-full h-full object-cover group-hover:scale-[1.03] duration-200" />
														) : (
															<div className="flex items-center justify-center w-full h-full">
																<ArrowDownTrayIcon className="size-10 text-(--text-tertiary)" />
															</div>
														)}

														{/* Engine pill */}
														<span className="absolute top-2 left-2 px-1.5 py-0.5 rounded-md text-[11px] font-bold uppercase leading-none bg-black/70 text-white backdrop-blur-sm z-10">{game.type === "html5" ? "HTML5" : "Flash"}</span>

														{/* Installed or Source pill */}
														{isInstalled ? (
															<span className="absolute top-2 right-2 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] font-bold leading-none bg-emerald-500/90 text-white backdrop-blur-sm z-10">
																<CheckIcon className="size-3" />
																<HolyText text="Installed" />
															</span>
														) : (
															<span className="absolute top-2 right-2 px-1.5 py-0.5 rounded-md text-[11px] font-semibold leading-none bg-black/70 text-white/90 backdrop-blur-sm z-10">{sourceLabel(game)}</span>
														)}

														{/* Installing live overlay OR Hover quick action */}
														{isInstalling ? (
															<div className="absolute inset-0 bg-black/65 flex flex-col items-center justify-center gap-2 px-4 z-20">
																<span className="text-xs font-bold text-white tabular-nums">{pct}%</span>
																<div className="w-full h-1.5 bg-white/20 rounded-full overflow-hidden">
																	<div className="h-full bg-(--accent) transition-all duration-200 rounded-full" style={{ width: `${pct}%` }} />
																</div>
															</div>
														) : (
															<div className="absolute inset-0 bg-black/45 opacity-0 group-hover:opacity-100 flex items-center justify-center duration-150 z-10">
																{isInstalled ? (
																	onPlayInstalled ? (
																		<button
																			type="button"
																			onClick={e => {
																				e.stopPropagation();
																				onPlayInstalled(game.title);
																			}}
																			className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold bg-emerald-500 text-white shadow-lg hover:brightness-110 cursor-pointer duration-150"
																		>
																			<PlayIcon className="size-3.5" />
																			<HolyText text="Play" />
																		</button>
																	) : null
																) : hasError ? (
																	<button
																		type="button"
																		onClick={e => {
																			e.stopPropagation();
																			void installGame(game);
																		}}
																		className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold bg-red-500 text-white shadow-lg hover:bg-red-600 cursor-pointer duration-150"
																	>
																		<ArrowPathIcon className="size-3.5" />
																		<HolyText text="Retry" />
																	</button>
																) : (
																	<button
																		type="button"
																		onClick={e => {
																			e.stopPropagation();
																			void installGame(game);
																		}}
																		className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white shadow-lg hover:brightness-110 cursor-pointer duration-150"
																	>
																		<ArrowDownTrayIcon className="size-3.5" />
																		<HolyText text="Download" />
																	</button>
																)}
															</div>
														)}
													</div>

													{/* Card Footer */}
													<div className="p-3 flex flex-col gap-0.5 min-w-0">
														<h3 className="text-sm font-bold text-(--text-primary) truncate">{game.title}</h3>
														<div className="flex items-center justify-between gap-2 text-xs text-(--text-tertiary)">
															<span className="truncate">{game.author || game.tags?.[0] || sourceLabel(game)}</span>
															{hasError ? (
																<HolyText as="span" className="shrink-0 text-[11px] font-semibold text-red-400" text="Failed" />
															) : isInstalling ? (
																<span className="shrink-0 text-[11px] font-semibold text-(--accent) tabular-nums">{pct}%</span>
															) : isInstalled ? (
																<span className="shrink-0 text-[11px] font-medium text-emerald-400">{sourceLabel(game)}</span>
															) : game.tags?.[0] && game.author ? (
																<span className="shrink-0 px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-(--tertiary) text-(--text-tertiary)">{game.tags[0]}</span>
															) : null}
														</div>
													</div>
												</div>
											);
										})}
									</div>

									{/* Pagination footer */}
									{filteredGames.length > PAGE_SIZE_OPTIONS[0] && (
										<div className="flex flex-wrap items-center justify-center gap-2.5 pt-2">
											<span className="text-xs text-(--text-tertiary) tabular-nums">
												<HolyText text="Showing" /> {visibleGames.length} / {filteredGames.length}
											</span>
											{remainingCount > 0 && (
												<>
													<button type="button" onClick={() => setVisibleCount(c => c + pageSize)} className="px-4 py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150 border border-(--accent)">
														<HolyText text="Show More" /> ({Math.min(pageSize, remainingCount)})
													</button>
													<button
														type="button"
														onClick={() => setVisibleCount(filteredGames.length)}
														className={`px-3.5 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 border ${
															dark ? "bg-[#ffffff0c] hover:bg-[#ffffff16] border-[#ffffff18] text-(--text-secondary) hover:text-(--text-primary)" : "bg-[#0000000c] hover:bg-[#00000016] border-[#00000018] text-(--text-secondary) hover:text-(--text-primary)"
														}`}
													>
														<HolyText text="Show All" />
													</button>
												</>
											)}
											<PageSizeDropdown value={pageSize} dark={dark} onChange={handlePageSizeChange} />
										</div>
									)}
								</>
							) : (
								<div className={`flex flex-col items-center justify-center py-16 px-6 rounded-xl text-center gap-3 border ${dark ? "bg-[#ffffff06] border-[#ffffff16]" : "bg-[#00000008] border-[#00000016]"}`}>
									{hasActiveFilters ? (
										<>
											<MagnifyingGlassIcon className="size-10 text-(--text-tertiary)" />
											<div className="flex flex-col gap-1">
												<HolyText as="h2" className="text-lg font-bold text-(--text-primary)" text="No matching games" />
												<HolyText as="p" className="text-xs text-(--text-secondary)" text="Try clearing your search or switching catalog filters." />
											</div>
											<button
												type="button"
												onClick={() => {
													setSearchQuery("");
													setSelectedStore("all");
													setEngineFilter("all");
													setStatusFilter("all");
													setSelectedTag("all");
												}}
												className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-(--accent) text-white cursor-pointer"
											>
												<HolyText text="Reset Filters" />
											</button>
										</>
									) : (
										<>
											<CheckIcon className="size-10 text-emerald-400" />
											<div className="flex flex-col gap-1">
												<HolyText as="h2" className="text-lg font-bold text-(--text-primary)" text="No catalog games available" />
												<HolyText as="p" className="text-xs text-(--text-secondary)" text="Try refreshing to fetch the latest catalogs." />
											</div>
											<button type="button" onClick={() => void loadCatalog()} className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white cursor-pointer">
												<HolyText text="Refresh" />
											</button>
										</>
									)}
								</div>
							)}
						</>
					)}
				</div>
			</div>

			<GameInspectorShell item={inspectedGame} desktopOpen={inspectorOpen} onDesktopClose={() => setInspectorOpen(false)} mobileOpen={mobileInspectorOpen} onMobileClose={() => setMobileInspectorOpen(false)} dark={dark} renderBody={renderInspectorBody} />
		</div>
	);
};
