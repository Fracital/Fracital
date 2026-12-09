import {
	ArrowDownTrayIcon,
	ArrowLeftIcon,
	ArrowPathIcon,
	ArrowRightIcon,
	ArrowUpIcon,
	ArrowUpTrayIcon,
	CheckIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	ClipboardIcon,
	CodeBracketIcon,
	DocumentDuplicateIcon,
	DocumentIcon,
	DocumentPlusIcon,
	EllipsisHorizontalIcon,
	EyeIcon,
	FolderIcon,
	FolderPlusIcon,
	MagnifyingGlassIcon,
	MusicalNoteIcon,
	PencilIcon,
	PhotoIcon,
	PlayIcon,
	TrashIcon,
	ViewColumnsIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HolyText } from "../../components/common/HolyText";
import { useSlidePresence } from "../../components/common/SlidePanel";
import { ContextMenu, type MenuItem } from "../../components/ContextMenu";
import { useHolyAttr } from "../../libs/holy-attr";
import { openInStudio } from "../../libs/studioNav";
import { BUNDLED_BASE_GAME_IDS } from "../../libs/updater";
import { useFilesStore, useSettingsStore, useTabsStore } from "../../store";
import { GamesPath } from "../../types";
import { joinPath, normalizePath } from "./pathUtils";

interface FilesProps {
	children?: React.ReactNode;
	query?: string | undefined;
}

type FileKind = "folder" | "audio" | "image" | "swf" | "code" | "file";
type PaneId = "a" | "b";
type SortKey = "name" | "type" | "size";

interface VfsEntry {
	name: string;
	path: string;
	isDirectory: boolean;
	size: number;
	mtime: number;
	ext: string;
	kind: FileKind;
	/** Associated human-readable title from tags.json / index.json (for /music, /games, /themes, /extensions). */
	associatedTitle?: string;
	/** Optional secondary context (e.g. artist · album, version). */
	associatedDetail?: string;
	/** Creator/author name for /themes and /games (rendered bold without a dash separator). */
	associatedAuthor?: string;
}

interface QuickPreview {
	entry: VfsEntry;
	url?: string;
	text?: string;
	loading: boolean;
	error?: string;
}

const AUDIO_EXTS = new Set(["mp3", "flac", "wav", "ogg", "m4a", "aac", "opus"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico"]);
const CODE_EXTS = new Set(["json", "js", "ts", "tsx", "jsx", "css", "html", "htm", "md", "txt", "lrc", "srt", "xml", "yml", "yaml", "toml", "csv", "log", "sh", "env"]);

const MIME_BY_EXT: Record<string, string> = {
	mp3: "audio/mpeg",
	flac: "audio/flac",
	wav: "audio/wav",
	ogg: "audio/ogg",
	m4a: "audio/mp4",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	svg: "image/svg+xml",
};

const extOf = (name: string): string => {
	const idx = name.lastIndexOf(".");
	return idx > 0 ? name.slice(idx + 1).toLowerCase() : "";
};

const kindOf = (name: string, isDirectory: boolean): FileKind => {
	if (isDirectory) return "folder";
	const ext = extOf(name);
	if (ext === "swf") return "swf";
	if (AUDIO_EXTS.has(ext)) return "audio";
	if (IMAGE_EXTS.has(ext)) return "image";
	if (CODE_EXTS.has(ext)) return "code";
	return "file";
};

const parentOf = (path: string): string => {
	const norm = normalizePath(path);
	if (norm === "/") return "/";
	const parts = norm.split("/").filter(Boolean);
	parts.pop();
	return parts.length ? `/${parts.join("/")}` : "/";
};

const formatBytes = (bytes: number): string => {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

const isPlaceholderMeta = (v: unknown): boolean => {
	const s = (Array.isArray(v) ? v.join(", ") : String(v ?? "")).trim();
	return !s || /^(unknown( (artist|album|genre|year))?|untitled|null|false)$/i.test(s);
};

const readAssociatedMeta = async (parentDir: string, name: string, fullPath: string, isDirectory: boolean): Promise<{ associatedTitle?: string; associatedDetail?: string; associatedAuthor?: string }> => {
	try {
		if (parentDir === "/music" && isDirectory) {
			const raw = await window.fr.fs.promises.readFile(`${fullPath}/tags.json`, "utf8");
			const meta = JSON.parse(raw) as { title?: string; artists?: string | string[]; album?: string };
			const title = !isPlaceholderMeta(meta.title) ? String(meta.title).trim() : undefined;
			const artists = !isPlaceholderMeta(meta.artists) ? (Array.isArray(meta.artists) ? meta.artists.join(", ") : String(meta.artists)).trim() : undefined;
			const album = !isPlaceholderMeta(meta.album) ? String(meta.album).trim() : undefined;
			const detail = [artists, album].filter(Boolean).join(" · ") || undefined;
			if (title || detail) return { associatedTitle: title, associatedDetail: detail };
		} else if (parentDir === "/games" && isDirectory) {
			const raw = await window.fr.fs.promises.readFile(`${fullPath}/index.json`, "utf8");
			const meta = JSON.parse(raw) as { title?: string; author?: string };
			const title = !isPlaceholderMeta(meta.title) ? String(meta.title).trim() : undefined;
			const author = !isPlaceholderMeta(meta.author) ? String(meta.author).trim() : undefined;
			if (title || author) return { associatedTitle: title, associatedAuthor: author };
		} else if (parentDir === "/themes" && isDirectory) {
			const raw = await window.fr.fs.promises.readFile(`${fullPath}/index.json`, "utf8");
			const meta = JSON.parse(raw) as { name?: string; author?: string };
			const title = !isPlaceholderMeta(meta.name) ? String(meta.name).trim() : undefined;
			const author = !isPlaceholderMeta(meta.author) ? String(meta.author).trim() : undefined;
			if (title || author) return { associatedTitle: title, associatedAuthor: author };
		} else if (parentDir === "/extensions" && !isDirectory && name.toLowerCase().endsWith(".json")) {
			const raw = await window.fr.fs.promises.readFile(fullPath, "utf8");
			const meta = JSON.parse(raw) as { name?: string; version?: string };
			const title = !isPlaceholderMeta(meta.name) ? String(meta.name).trim() : undefined;
			const ver = !isPlaceholderMeta(meta.version) ? `v${String(meta.version).trim()}` : undefined;
			if (title || ver) return { associatedTitle: title, associatedDetail: ver };
		}
	} catch {
		// Missing or malformed metadata file — fall back to raw folder/file name.
	}
	return {};
};

type AssociatedMeta = Pick<VfsEntry, "name" | "associatedTitle" | "associatedDetail" | "associatedAuthor">;

const formatAssociatedLabel = (entry: AssociatedMeta): string | null => {
	const title = entry.associatedTitle;
	const author = entry.associatedAuthor;
	const detail = entry.associatedDetail;
	if (!title && !author && !detail) return null;
	if (author) {
		if (title && title !== entry.name) return `${title} ${author}`;
		return author;
	}
	if (title && detail) {
		return title === entry.name ? detail : `${title} – ${detail}`;
	}
	if (title && title !== entry.name) return title;
	return detail || null;
};

const renderAssociatedLabel = (entry: AssociatedMeta): React.ReactNode => {
	const title = entry.associatedTitle;
	const author = entry.associatedAuthor;
	const detail = entry.associatedDetail;
	if (!title && !author && !detail) return null;
	if (author) {
		if (title && title !== entry.name) {
			return (
				<>
					{title} <strong className="font-bold text-(--text-secondary)">{author}</strong>
				</>
			);
		}
		return <strong className="font-bold text-(--text-secondary)">{author}</strong>;
	}
	if (title && detail) {
		return title === entry.name ? detail : `${title} – ${detail}`;
	}
	if (title && title !== entry.name) return title;
	return detail || null;
};

const readDirEntries = async (dirPath: string): Promise<VfsEntry[]> => {
	const norm = normalizePath(dirPath);
	const names: string[] = await window.fr.fs.promises.readdir(norm);
	const results = await Promise.all(
		names.map(async (name): Promise<VfsEntry | null> => {
			const fullPath = joinPath(norm, name);
			try {
				const st = await window.fr.fs.promises.stat(fullPath);
				const isDirectory = st.isDirectory();
				const ext = isDirectory ? "" : extOf(name);
				const assoc = await readAssociatedMeta(norm, name, fullPath, isDirectory);
				return {
					name,
					path: fullPath,
					isDirectory,
					size: isDirectory ? 0 : Number(st.size || 0),
					mtime: st.mtime ? new Date(st.mtime).getTime() : 0,
					ext,
					kind: kindOf(name, isDirectory),
					...assoc,
				};
			} catch {
				return null;
			}
		}),
	);
	return results.filter((e): e is VfsEntry => e !== null);
};

const pathExists = async (p: string): Promise<boolean> => {
	try {
		await window.fr.fs.promises.stat(p);
		return true;
	} catch {
		return false;
	}
};

const uniqueDestPath = async (destDir: string, name: string): Promise<string> => {
	const candidate = joinPath(destDir, name);
	if (!(await pathExists(candidate))) return candidate;
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot) : "";
	let i = 2;
	while (await pathExists(joinPath(destDir, `${stem} (${i})${ext}`))) i++;
	return joinPath(destDir, `${stem} (${i})${ext}`);
};

const copyRecursive = async (srcPath: string, destPath: string): Promise<void> => {
	const st = await window.fr.fs.promises.stat(srcPath);
	if (st.isDirectory()) {
		if (destPath === srcPath || destPath.startsWith(`${srcPath}/`)) {
			throw new Error("Cannot copy a folder into itself.");
		}
		await window.fr.fs.promises.mkdir(destPath);
		const children: string[] = await window.fr.fs.promises.readdir(srcPath);
		for (const child of children) {
			await copyRecursive(joinPath(srcPath, child), joinPath(destPath, child));
		}
	} else {
		const raw = await window.fr.fs.promises.readFile(srcPath);
		await window.fr.fs.promises.writeFile(destPath, window.fr.buffer.from(raw));
	}
};

const parseInitialPath = (query?: string): string => {
	if (!query) return "/";
	const params = new URLSearchParams(query);
	const p = params.get("path");
	return p ? normalizePath(p) : "/";
};

const Files = ({ query }: FilesProps) => {
	const settings = useSettingsStore(state => state.settings);
	const dark = settings.brightness === "dark";
	const setStoreDirectory = useFilesStore(state => state.setCurrentDirectory);
	const newTab = useTabsStore(state => state.newTab);

	const initialDir = useMemo(() => parseInitialPath(query), [query]);

	const [fsReady, setFsReady] = useState(false);
	const [activePane, setActivePane] = useState<PaneId>("a");
	const [dualPane, setDualPane] = useState(false);

	// Pane A state + history
	const [dirA, setDirA] = useState<string>(initialDir);
	const [histA, setHistA] = useState<string[]>([initialDir]);
	const [histIdxA, setHistIdxA] = useState(0);
	const [entriesA, setEntriesA] = useState<VfsEntry[]>([]);
	const [loadingA, setLoadingA] = useState(false);

	// Pane B state
	const [dirB, setDirB] = useState<string>("/");
	const [histB, setHistB] = useState<string[]>(["/"]);
	const [histIdxB, setHistIdxB] = useState(0);
	const [entriesB, setEntriesB] = useState<VfsEntry[]>([]);
	const [loadingB, setLoadingB] = useState(false);

	// Folder Tree state
	const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set(["/"]));
	const [treeDirs, setTreeDirs] = useState<Record<string, VfsEntry[]>>({});
	const [rootDirs, setRootDirs] = useState<string[]>([]);

	// Toolbar & selection
	const [searchQuery, setSearchQuery] = useState("");
	const [sortKey, setSortKey] = useState<SortKey>("name");
	const [sortAsc, setSortAsc] = useState(true);
	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	const [checkedPaths, setCheckedPaths] = useState<Set<string>>(new Set());
	const lastClickedRef = useRef<{ pane: PaneId; index: number } | null>(null);
	const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
	const [editingPathBar, setEditingPathBar] = useState(false);
	const [pathInputValue, setPathInputValue] = useState(initialDir);

	// Inline create & rename
	const [creating, setCreating] = useState<{ pane: PaneId; kind: "folder" | "file"; name: string } | null>(null);
	const [renaming, setRenaming] = useState<{ entry: VfsEntry; nextName: string } | null>(null);

	// Drag-over upload state per pane
	const [dragOverPane, setDragOverPane] = useState<PaneId | null>(null);
	const uploadInputRef = useRef<HTMLInputElement>(null);

	// Context menu & Quick Preview & status toast
	const [contextMenu, setContextMenu] = useState<{ x: number; y: number; align?: "start" | "end"; items: MenuItem[] } | null>(null);
	const [preview, setPreview] = useState<QuickPreview | null>(null);
	const [cachedPreview, setCachedPreview] = useState<QuickPreview | null>(null);
	const previewSlide = useSlidePresence(Boolean(preview));
	const [statusMsg, setStatusMsg] = useState<{ text: string; kind: "info" | "error" } | null>(null);
	const statusTimerRef = useRef<number>(0);

	// Obfuscated static attributes
	const { ref: filterRef, placeholder: filterAttrs } = useHolyAttr({ placeholder: "Filter files..." });
	const { ref: clearFilterRef, placeholder: clearFilterAttrs } = useHolyAttr({ "aria-label": "Clear filter" });
	const { ref: backBtnRef, placeholder: backBtnAttrs } = useHolyAttr({ "aria-label": "Go back", title: "Go back" });
	const { ref: upBtnRef, placeholder: upBtnAttrs } = useHolyAttr({ "aria-label": "Parent folder", title: "Parent folder" });
	const { ref: refreshBtnRef, placeholder: refreshBtnAttrs } = useHolyAttr({ "aria-label": "Refresh", title: "Refresh" });
	const { ref: editPathBtnRef, placeholder: editPathBtnAttrs } = useHolyAttr({ "aria-label": "Edit path", title: "Edit path" });
	const { ref: createInputRef, placeholder: createInputAttrs } = useHolyAttr({ placeholder: "Enter name..." });

	const flashStatus = useCallback((text: string, kind: "info" | "error" = "info") => {
		window.clearTimeout(statusTimerRef.current);
		setStatusMsg({ text, kind });
		statusTimerRef.current = window.setTimeout(() => setStatusMsg(null), 4000);
	}, []);

	useEffect(() => () => window.clearTimeout(statusTimerRef.current), []);

	// Keep preview content alive across its slide-out transition and revoke object URL after unmount
	useEffect(() => {
		if (preview) setCachedPreview(preview);
	}, [preview]);

	useEffect(() => {
		if (!previewSlide.mounted && !preview) setCachedPreview(null);
	}, [previewSlide.mounted, preview]);

	useEffect(() => {
		const url = cachedPreview?.url;
		return () => {
			if (url) URL.revokeObjectURL(url);
		};
	}, [cachedPreview?.url]);

	useEffect(() => {
		if (!preview) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setPreview(null);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [preview]);

	// Wait for virtual filesystem boot
	useEffect(() => {
		let alive = true;
		const waitBoot = async () => {
			for (let i = 0; !window.appReady && alive && i < 200; i++) {
				await new Promise(r => window.setTimeout(r, 50));
			}
			await window.appReady?.catch(() => undefined);
			if (!alive || !window.fr?.fs) return;
			setFsReady(true);
		};
		void waitBoot();
		return () => {
			alive = false;
		};
	}, []);

	const loadTreeBranch = useCallback(async (dirPath: string) => {
		if (!window.fr?.fs) return;
		try {
			const entries = await readDirEntries(dirPath);
			const subDirs = entries.filter(e => e.isDirectory).sort((a, b) => a.name.localeCompare(b.name));
			setTreeDirs(prev => ({ ...prev, [normalizePath(dirPath)]: subDirs }));
			if (normalizePath(dirPath) === "/") {
				setRootDirs(subDirs.map(d => d.path));
			}
		} catch {
			setTreeDirs(prev => ({ ...prev, [normalizePath(dirPath)]: [] }));
		}
	}, []);

	const loadPane = useCallback(
		async (pane: PaneId, dirPath: string) => {
			if (!window.fr?.fs) return;
			const norm = normalizePath(dirPath);
			if (pane === "a") setLoadingA(true);
			else setLoadingB(true);
			try {
				const list = await readDirEntries(norm);
				if (pane === "a") setEntriesA(list);
				else setEntriesB(list);
				const subDirs = list.filter(e => e.isDirectory).sort((a, b) => a.name.localeCompare(b.name));
				setTreeDirs(prev => ({ ...prev, [norm]: subDirs }));
				if (norm === "/") setRootDirs(subDirs.map(d => d.path));
			} catch (err) {
				console.error("Failed to read directory:", norm, err);
				if (pane === "a") setEntriesA([]);
				else setEntriesB([]);
				flashStatus(`Could not open ${norm}`, "error");
			} finally {
				if (pane === "a") setLoadingA(false);
				else setLoadingB(false);
			}
		},
		[flashStatus],
	);

	const refreshAll = useCallback(async () => {
		await Promise.all([loadPane("a", dirA), dualPane ? loadPane("b", dirB) : Promise.resolve(), loadTreeBranch("/")]);
		// Refresh any other expanded tree folders
		for (const d of expandedDirs) {
			if (d !== "/" && d !== dirA && d !== dirB) {
				void loadTreeBranch(d);
			}
		}
	}, [dirA, dirB, dualPane, expandedDirs, loadPane, loadTreeBranch]);

	// Initial load when VFS becomes ready (and pick a helpful default Pane B dir if /music or /games exists)
	const initializedRef = useRef(false);
	useEffect(() => {
		if (!fsReady) return;
		void loadPane("a", dirA);
		if (!initializedRef.current) {
			initializedRef.current = true;
			void (async () => {
				try {
					const rootEntries = await readDirEntries("/");
					const subDirs = rootEntries.filter(e => e.isDirectory).sort((a, b) => a.name.localeCompare(b.name));
					setTreeDirs(prev => ({ ...prev, "/": subDirs }));
					setRootDirs(subDirs.map(d => d.path));
					const preferredB = subDirs.find(d => d.path === "/music") ?? subDirs.find(d => d.path === "/games") ?? subDirs[0];
					const targetB = preferredB && preferredB.path !== dirA ? preferredB.path : "/";
					setDirB(targetB);
					setHistB([targetB]);
					setHistIdxB(0);
					void loadPane("b", targetB);
				} catch {
					void loadPane("b", "/");
				}
			})();
		} else {
			void loadPane("b", dirB);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [fsReady]);

	// Sync Pane A path to global useFilesStore
	useEffect(() => {
		if (fsReady) setStoreDirectory(dirA);
	}, [dirA, fsReady, setStoreDirectory]);

	// Reload pane whenever its directory changes
	useEffect(() => {
		if (fsReady) void loadPane("a", dirA);
	}, [dirA, fsReady, loadPane]);

	useEffect(() => {
		if (fsReady && dualPane) void loadPane("b", dirB);
	}, [dirB, dualPane, fsReady, loadPane]);

	// Reset batch delete confirm whenever selection changes
	useEffect(() => {
		setConfirmBatchDelete(false);
	}, [checkedPaths]);

	const navigatePane = useCallback(
		(pane: PaneId, nextRaw: string) => {
			const next = normalizePath(nextRaw);
			setActivePane(pane);
			setEditingPathBar(false);
			if (lastClickedRef.current?.pane === pane) lastClickedRef.current = null;
			setSelectedPath(prev => (prev && parentOf(prev) !== next ? null : prev));
			if (pane === "a") {
				if (next === dirA) return;
				const nextHist = [...histA.slice(0, histIdxA + 1), next];
				setHistA(nextHist);
				setHistIdxA(nextHist.length - 1);
				setDirA(next);
			} else {
				if (next === dirB) return;
				const nextHist = [...histB.slice(0, histIdxB + 1), next];
				setHistB(nextHist);
				setHistIdxB(nextHist.length - 1);
				setDirB(next);
			}
			// Expand ancestor folders in tree
			const parts = next.split("/").filter(Boolean);
			setExpandedDirs(prev => {
				const copy = new Set(prev);
				copy.add("/");
				let acc = "";
				for (const part of parts) {
					acc += `/${part}`;
					copy.add(acc);
				}
				return copy;
			});
		},
		[dirA, dirB, histA, histB, histIdxA, histIdxB],
	);

	const goBack = () => {
		if (activePane === "a") {
			if (histIdxA <= 0) return;
			const nextIdx = histIdxA - 1;
			setHistIdxA(nextIdx);
			setDirA(histA[nextIdx]);
		} else {
			if (histIdxB <= 0) return;
			const nextIdx = histIdxB - 1;
			setHistIdxB(nextIdx);
			setDirB(histB[nextIdx]);
		}
	};

	const activeDir = activePane === "a" ? dirA : dirB;
	const otherDir = activePane === "a" ? dirB : dirA;
	const canGoBack = activePane === "a" ? histIdxA > 0 : histIdxB > 0;

	const openSwfInGamesTab = (entry: VfsEntry) => {
		const segments = parentOf(entry.path).split("/").filter(Boolean);
		const gamesIndex = segments.lastIndexOf("games");
		const gameId = gamesIndex >= 0 && segments[gamesIndex + 1] ? segments[gamesIndex + 1] : segments[segments.length - 1];
		if (!gameId) {
			flashStatus("Could not determine game folder for SWF.", "error");
			return;
		}
		newTab({
			id: createId(),
			title: "Games",
			url: `about:games?g=${encodeURIComponent(gameId)}`,
			displayUrl: `about:games?g=${encodeURIComponent(gameId)}`,
			icon: <PlayIcon className="size-5" />,
			current: true,
		});
	};

	const openInTextEditor = (entry: VfsEntry) => {
		openInStudio({ path: normalizePath(entry.path) });
	};

	const openQuickPreview = async (entry: VfsEntry) => {
		if (entry.isDirectory) return;
		setPreview({ entry, loading: true });
		try {
			if (entry.kind === "image" || entry.kind === "audio") {
				const raw = await window.fr.fs.promises.readFile(entry.path);
				const mime = MIME_BY_EXT[entry.ext] || "application/octet-stream";
				const url = URL.createObjectURL(new Blob([raw], { type: mime }));
				setPreview({ entry, url, loading: false });
			} else {
				const raw = await window.fr.fs.promises.readFile(entry.path, "utf8");
				const text = typeof raw === "string" ? raw.slice(0, 24_000) : String(raw);
				setPreview({ entry, text, loading: false });
			}
		} catch (err) {
			setPreview({ entry, loading: false, error: err instanceof Error ? err.message : "Could not preview file" });
		}
	};

	const openEntry = (entry: VfsEntry, pane: PaneId) => {
		if (entry.isDirectory) {
			navigatePane(pane, entry.path);
		} else if (entry.kind === "swf") {
			openSwfInGamesTab(entry);
		} else if (entry.kind === "image" || entry.kind === "audio") {
			void openQuickPreview(entry);
		} else {
			openInTextEditor(entry);
		}
	};

	const downloadFile = async (entry: VfsEntry) => {
		if (entry.isDirectory) return;
		try {
			const raw = await window.fr.fs.promises.readFile(entry.path);
			const blob = new Blob([raw], { type: MIME_BY_EXT[entry.ext] || "application/octet-stream" });
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url;
			a.download = entry.name;
			a.click();
			window.setTimeout(() => URL.revokeObjectURL(url), 1000);
			flashStatus(`Downloaded ${entry.name}`);
		} catch {
			flashStatus(`Failed to download ${entry.name}`, "error");
		}
	};

	const uploadHostFilesTo = async (files: FileList | File[], targetDir: string) => {
		const list = Array.from(files);
		if (list.length === 0) return;
		let count = 0;
		for (const file of list) {
			try {
				const dest = await uniqueDestPath(targetDir, file.name);
				const buf = await file.arrayBuffer();
				await window.fr.fs.promises.writeFile(dest, window.fr.buffer.from(buf));
				count++;
			} catch (err) {
				console.error("Upload failed:", file.name, err);
			}
		}
		if (count > 0) {
			flashStatus(`Uploaded ${count} ${count === 1 ? "file" : "files"} to ${targetDir}`);
			await refreshAll();
		} else {
			flashStatus("Upload failed.", "error");
		}
	};

	const commitCreate = async () => {
		if (!creating) return;
		const clean = creating.name.trim().replace(/[/\\]/g, "");
		if (!clean) {
			setCreating(null);
			return;
		}
		const baseDir = creating.pane === "a" ? dirA : dirB;
		const fullPath = joinPath(baseDir, clean);
		try {
			if (await pathExists(fullPath)) {
				flashStatus(`"${clean}" already exists.`, "error");
				return;
			}
			if (creating.kind === "folder") {
				await window.fr.fs.promises.mkdir(fullPath);
				flashStatus(`Created folder ${clean}`);
			} else {
				await window.fr.fs.promises.writeFile(fullPath, "", "utf8");
				flashStatus(`Created file ${clean}`);
			}
			setCreating(null);
			await refreshAll();
		} catch (err) {
			flashStatus(err instanceof Error ? err.message : "Failed to create item", "error");
		}
	};

	const commitRename = async () => {
		if (!renaming) return;
		const clean = renaming.nextName.trim().replace(/[/\\]/g, "");
		if (!clean || clean === renaming.entry.name) {
			setRenaming(null);
			return;
		}
		const dest = joinPath(parentOf(renaming.entry.path), clean);
		try {
			if (await pathExists(dest)) {
				flashStatus(`"${clean}" already exists.`, "error");
				return;
			}
			await window.fr.fs.promises.rename(renaming.entry.path, dest);
			setCheckedPaths(prev => {
				if (!prev.has(renaming.entry.path)) return prev;
				const next = new Set(prev);
				next.delete(renaming.entry.path);
				next.add(dest);
				return next;
			});
			setRenaming(null);
			flashStatus(`Renamed to ${clean}`);
			await refreshAll();
		} catch (err) {
			flashStatus(err instanceof Error ? err.message : "Rename failed", "error");
		}
	};

	const isBaseGameFolder = async (folderPath: string): Promise<boolean> => {
		const gamesRoot = GamesPath.replace(/\/+$/, "");
		const gamesPrefix = `${gamesRoot}/`;
		if (!folderPath.startsWith(gamesPrefix)) return false;
		const rel = folderPath.slice(gamesPrefix.length);
		if (!rel || rel.includes("/")) return false;
		if (BUNDLED_BASE_GAME_IDS.has(rel.toLowerCase())) return true;
		try {
			const meta = JSON.parse(await window.fr.fs.promises.readFile(`${folderPath}/index.json`, "utf8")) as { baseGameId?: unknown };
			return typeof meta.baseGameId === "string" && meta.baseGameId.trim().length > 0;
		} catch {
			return false;
		}
	};

	const deletePaths = async (paths: string[]) => {
		if (paths.length === 0) return;
		const gamesRoot = GamesPath.replace(/\/+$/, "");
		const gamesPrefix = `${gamesRoot}/`;
		let removed = 0;
		let protectedHits = 0;
		let offloadedSwfs = 0;
		const actuallyRemovedDirs = new Set<string>();

		for (const p of paths) {
			if (p === "/" || p === gamesRoot) {
				if (p === gamesRoot) protectedHits++;
				continue;
			}
			try {
				const st = await window.fr.fs.promises.stat(p);
				if (st.isDirectory()) {
					if (await isBaseGameFolder(p)) {
						// Base game metadata (index.json) is non-deletable: remove only downloaded .swf binaries inside.
						const entries: string[] = await window.fr.fs.promises.readdir(p);
						let removedAny = false;
						for (const fileName of entries) {
							if (fileName.toLowerCase().endsWith(".swf")) {
								await window.fr.fs.promises.unlink(`${p}/${fileName}`);
								removedAny = true;
								offloadedSwfs++;
							}
						}
						if (removedAny) removed++;
						else protectedHits++;
						continue;
					}
					await window.fr.sh.promises.rm(p, { recursive: true, force: true });
					actuallyRemovedDirs.add(p);
					removed++;
				} else {
					// Block deleting index.json inside a base game folder.
					if (p.startsWith(gamesPrefix) && p.endsWith("/index.json")) {
						const parentDir = p.slice(0, -"/index.json".length);
						if (await isBaseGameFolder(parentDir)) {
							protectedHits++;
							continue;
						}
					}
					await window.fr.fs.promises.unlink(p);
					removed++;
				}
			} catch (err) {
				console.error("Failed to delete:", p, err);
			}
		}
		setCheckedPaths(prev => {
			const next = new Set(prev);
			for (const p of paths) next.delete(p);
			return next;
		});
		if (protectedHits > 0 && removed === 0) {
			flashStatus("Base game metadata can't be deleted — only the game file can.", "error");
		} else if (removed > 0) {
			if (offloadedSwfs > 0) {
				flashStatus(protectedHits > 0 ? "Removed game file(s); base metadata kept" : `Removed downloaded game ${offloadedSwfs === 1 ? "file" : "files"} (metadata kept)`);
			} else if (protectedHits > 0) {
				flashStatus(`Deleted ${removed} ${removed === 1 ? "item" : "items"} (base game metadata kept)`);
			} else {
				flashStatus(`Deleted ${removed} ${removed === 1 ? "item" : "items"}`);
			}
			// If a pane was inside a deleted folder, pop back to /
			if ([...actuallyRemovedDirs].some(p => dirA === p || dirA.startsWith(`${p}/`))) setDirA("/");
			if ([...actuallyRemovedDirs].some(p => dirB === p || dirB.startsWith(`${p}/`))) setDirB("/");
			await refreshAll();
		}
	};

	const transferPaths = async (paths: string[], destDir: string, mode: "copy" | "move") => {
		if (paths.length === 0) return;
		let done = 0;
		for (const src of paths) {
			const name = src.split("/").filter(Boolean).pop();
			if (!name) continue;
			if (mode === "move" && parentOf(src) === normalizePath(destDir)) continue;
			try {
				const dest = await uniqueDestPath(destDir, name);
				await copyRecursive(src, dest);
				if (mode === "move") {
					const st = await window.fr.fs.promises.stat(src);
					if (st.isDirectory()) await window.fr.sh.promises.rm(src, { recursive: true, force: true });
					else await window.fr.fs.promises.unlink(src);
				}
				done++;
			} catch (err) {
				flashStatus(err instanceof Error ? err.message : `Failed to ${mode} ${name}`, "error");
			}
		}
		if (done > 0) {
			if (mode === "move") {
				setCheckedPaths(prev => {
					const next = new Set(prev);
					for (const p of paths) next.delete(p);
					return next;
				});
			}
			flashStatus(`${mode === "copy" ? "Copied" : "Moved"} ${done} ${done === 1 ? "item" : "items"} to ${destDir}`);
			await refreshAll();
		}
	};

	const toggleCheck = (path: string, anchor?: { pane: PaneId; index: number }) => {
		setSelectedPath(path);
		if (anchor) lastClickedRef.current = anchor;
		setCheckedPaths(prev => {
			const next = new Set(prev);
			if (next.has(path)) next.delete(path);
			else next.add(path);
			return next;
		});
	};

	const handleRowClick = (e: React.MouseEvent, entry: VfsEntry, index: number, pane: PaneId, entries: VfsEntry[]) => {
		const isRange = e.shiftKey;
		const isMulti = e.metaKey || e.ctrlKey;

		if (isRange) {
			const anchorIdx = lastClickedRef.current && lastClickedRef.current.pane === pane ? lastClickedRef.current.index : selectedPath ? entries.findIndex(item => item.path === selectedPath) : index;
			const start = Math.max(0, Math.min(anchorIdx < 0 ? index : anchorIdx, index));
			const end = Math.min(entries.length - 1, Math.max(anchorIdx < 0 ? index : anchorIdx, index));
			setCheckedPaths(prev => {
				const next = new Set(prev);
				for (let i = start; i <= end; i++) next.add(entries[i].path);
				return next;
			});
			setSelectedPath(entry.path);
			return;
		}

		if (isMulti) {
			const prevSelected = selectedPath;
			setCheckedPaths(prev => {
				const next = new Set(prev);
				if (next.size === 0 && prevSelected && prevSelected !== entry.path && entries.some(item => item.path === prevSelected)) {
					next.add(prevSelected);
				}
				if (next.has(entry.path)) next.delete(entry.path);
				else next.add(entry.path);
				return next;
			});
			setSelectedPath(entry.path);
			lastClickedRef.current = { pane, index };
			return;
		}

		// Plain click selects/focuses this single item without checking it for bulk actions.
		setSelectedPath(entry.path);
		lastClickedRef.current = { pane, index };
		if (checkedPaths.size > 0) setCheckedPaths(new Set());
	};

	const toggleTreeDir = (dirPath: string) => {
		const norm = normalizePath(dirPath);
		setExpandedDirs(prev => {
			const next = new Set(prev);
			if (next.has(norm)) {
				next.delete(norm);
			} else {
				next.add(norm);
				if (!treeDirs[norm]) void loadTreeBranch(norm);
			}
			return next;
		});
	};

	const sortAndFilter = useCallback(
		(list: VfsEntry[], filterText: string) => {
			const q = filterText.trim().toLowerCase();
			const filtered = q ? list.filter(e => e.name.toLowerCase().includes(q) || e.ext.toLowerCase().includes(q) || e.associatedTitle?.toLowerCase().includes(q) || e.associatedDetail?.toLowerCase().includes(q) || e.associatedAuthor?.toLowerCase().includes(q)) : list;
			return [...filtered].sort((a, b) => {
				if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
				let cmp = 0;
				if (sortKey === "name") cmp = a.name.localeCompare(b.name);
				else if (sortKey === "size") cmp = a.size - b.size;
				else cmp = (a.ext || "").localeCompare(b.ext || "") || a.name.localeCompare(b.name);
				return sortAsc ? cmp : -cmp;
			});
		},
		[sortAsc, sortKey],
	);

	const visibleA = useMemo(() => sortAndFilter(entriesA, searchQuery), [entriesA, searchQuery, sortAndFilter]);
	const visibleB = useMemo(() => sortAndFilter(entriesB, searchQuery), [entriesB, searchQuery, sortAndFilter]);

	// Determine transfer target for checked items
	const checkedList = useMemo(() => Array.from(checkedPaths), [checkedPaths]);
	const transferDest = useMemo(() => {
		if (!dualPane || dirA === dirB || checkedList.length === 0) return null;
		const allInB = checkedList.every(p => parentOf(p) === dirB);
		return allInB ? { pane: "A", dir: dirA } : { pane: "B", dir: dirB };
	}, [checkedList, dirA, dirB, dualPane]);

	const openRowMenu = (e: React.MouseEvent, entry: VfsEntry, pane: PaneId) => {
		const isContext = e.type === "contextmenu";
		const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
		const x = isContext ? e.clientX : rect.right;
		const y = isContext ? e.clientY : rect.bottom + 4;
		const targetPane: PaneId = pane === "a" ? "b" : "a";
		const targetDir = pane === "a" ? dirB : dirA;
		const targetLabel = pane === "a" ? "Pane B" : "Pane A";

		const items: MenuItem[] = [
			{
				title: entry.isDirectory ? "Open Folder" : entry.kind === "swf" ? "Launch in Games" : "Open",
				icon: entry.isDirectory ? <FolderIcon className="size-4.5" /> : entry.kind === "swf" ? <PlayIcon className="size-4.5" /> : <DocumentIcon className="size-4.5" />,
				onClick: () => openEntry(entry, pane),
			},
			...(!entry.isDirectory
				? [
						{
							title: "Quick Preview",
							icon: <EyeIcon className="size-4.5" />,
							onClick: () => void openQuickPreview(entry),
						},
						...(entry.kind !== "swf"
							? [
									{
										title: "Edit in Studio",
										icon: <CodeBracketIcon className="size-4.5" />,
										onClick: () => openInTextEditor(entry),
									},
									...(/^\/extensions\/([^/]+)\.json$/i.test(entry.path)
										? [
												{
													title: "Open as Extension in Studio",
													icon: <CodeBracketIcon className="size-4.5" />,
													onClick: () => {
														const m = /^\/extensions\/([^/]+)\.json$/i.exec(entry.path);
														if (m) openInStudio({ extId: m[1] });
													},
												},
											]
										: []),
								]
							: []),
					]
				: dualPane
					? [
							{
								title: `Open in ${targetLabel}`,
								icon: <ViewColumnsIcon className="size-4.5" />,
								onClick: () => navigatePane(targetPane, entry.path),
							},
						]
					: []),
			{ title: "", icon: null, isSeparator: true, onClick: () => {} },
			...(dualPane && targetDir !== parentOf(entry.path)
				? [
						{
							title: `Copy to ${targetLabel}`,
							icon: <DocumentDuplicateIcon className="size-4.5" />,
							onClick: () => void transferPaths([entry.path], targetDir, "copy"),
						},
						{
							title: `Move to ${targetLabel}`,
							icon: <ArrowRightIcon className="size-4.5" />,
							onClick: () => void transferPaths([entry.path], targetDir, "move"),
						},
					]
				: []),
			{
				title: "Rename",
				icon: <PencilIcon className="size-4.5" />,
				onClick: () => setRenaming({ entry, nextName: entry.name }),
			},
			...(!entry.isDirectory
				? [
						{
							title: "Download",
							icon: <ArrowDownTrayIcon className="size-4.5" />,
							onClick: () => void downloadFile(entry),
						},
					]
				: []),
			{
				title: "Copy Path",
				icon: <ClipboardIcon className="size-4.5" />,
				onClick: () => {
					void navigator.clipboard?.writeText(entry.path);
					flashStatus(`Copied ${entry.path}`);
				},
			},
			{ title: "", icon: null, isSeparator: true, onClick: () => {} },
			{
				title: "Delete",
				icon: <TrashIcon className="size-4.5 text-red-400" />,
				onClick: () => void deletePaths([entry.path]),
			},
		];

		setContextMenu({ x, y, align: isContext ? "start" : "end", items });
	};

	const renderKindIcon = (kind: FileKind) => {
		if (kind === "folder") return <FolderIcon className="size-4 text-(--accent) shrink-0" />;
		if (kind === "audio") return <MusicalNoteIcon className="size-4 text-purple-400 shrink-0" />;
		if (kind === "image") return <PhotoIcon className="size-4 text-emerald-400 shrink-0" />;
		if (kind === "swf") return <PlayIcon className="size-4 text-amber-400 shrink-0" />;
		if (kind === "code") return <CodeBracketIcon className="size-4 text-sky-400 shrink-0" />;
		return <DocumentIcon className="size-4 text-(--text-tertiary) shrink-0" />;
	};

	const kindBadgeCls = (kind: FileKind) => {
		if (kind === "folder") return "bg-(--accent)/15 text-(--accent)";
		if (kind === "audio") return "bg-purple-500/15 text-purple-400";
		if (kind === "image") return "bg-emerald-500/15 text-emerald-400";
		if (kind === "swf") return "bg-amber-500/15 text-amber-400";
		if (kind === "code") return "bg-sky-500/15 text-sky-400";
		return dark ? "bg-[#ffffff12] text-(--text-secondary)" : "bg-[#00000012] text-(--text-secondary)";
	};

	const renderTreeNode = (dirPath: string, depth: number, entryMeta?: AssociatedMeta) => {
		const norm = normalizePath(dirPath);
		const label = norm === "/" ? "root (/)" : norm.split("/").pop() || "/";
		const assocLabel = entryMeta ? formatAssociatedLabel(entryMeta) : null;
		const assocNode = entryMeta ? renderAssociatedLabel(entryMeta) : null;
		const isExpanded = expandedDirs.has(norm);
		const children = treeDirs[norm];
		const isCurrent = activeDir === norm;
		const isOtherCurrent = dualPane && otherDir === norm;

		return (
			<div key={norm}>
				<div
					title={assocLabel ? `${label} (${assocLabel})` : label}
					onClick={() => {
						if (!expandedDirs.has(norm)) toggleTreeDir(norm);
						navigatePane(activePane, norm);
					}}
					style={{ paddingLeft: `${8 + depth * 14}px` }}
					className={`group flex items-center gap-1.5 pr-2 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
						isCurrent
							? "bg-(--accent)/18 text-(--accent)"
							: isOtherCurrent
								? dark
									? "bg-[#ffffff0c] text-(--text-primary)"
									: "bg-[#0000000c] text-(--text-primary)"
								: dark
									? "text-(--text-secondary) hover:bg-[#ffffff10] hover:text-(--text-primary)"
									: "text-(--text-secondary) hover:bg-[#0000000e] hover:text-(--text-primary)"
					}`}
				>
					<button
						type="button"
						onClick={e => {
							e.stopPropagation();
							toggleTreeDir(norm);
						}}
						className="flex items-center justify-center size-4 shrink-0 text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer"
					>
						{children && children.length === 0 ? null : isExpanded ? <ChevronDownIcon className="size-3.5 stroke-current stroke-[1.5]" /> : <ChevronRightIcon className="size-3.5 stroke-current stroke-[1.5]" />}
					</button>
					<FolderIcon className={`size-4 shrink-0 ${isCurrent ? "text-(--accent)" : "text-(--accent)/80"}`} />
					<div className="min-w-0 flex-1 flex flex-col gap-0.5 leading-snug">
						<span className="truncate leading-snug">{label}</span>
						{assocNode && <span className="text-[10px] font-medium text-(--text-tertiary) truncate leading-snug">{assocNode}</span>}
					</div>
				</div>
				{isExpanded && children && children.length > 0 && <div className="flex flex-col gap-0.5 mt-0.5">{children.map(child => renderTreeNode(child.path, depth + 1, child))}</div>}
			</div>
		);
	};

	const renderPane = (pane: PaneId, dir: string, entries: VfsEntry[], loading: boolean) => {
		const isFocused = activePane === pane;
		const allChecked = entries.length > 0 && entries.every(e => checkedPaths.has(e.path));
		const someChecked = !allChecked && entries.some(e => checkedPaths.has(e.path));
		const totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
		const parentEntry = dir !== "/" ? treeDirs[parentOf(dir)]?.find(e => e.path === dir) : undefined;
		const paneAssoc = parentEntry ? formatAssociatedLabel(parentEntry) : null;
		const paneAssocNode = parentEntry ? renderAssociatedLabel(parentEntry) : null;

		const toggleSort = (key: SortKey) => {
			if (sortKey === key) setSortAsc(v => !v);
			else {
				setSortKey(key);
				setSortAsc(true);
			}
		};

		return (
			<div
				onMouseDown={() => {
					if (activePane !== pane) setActivePane(pane);
				}}
				onDragOver={e => {
					e.preventDefault();
					setDragOverPane(pane);
				}}
				onDragLeave={e => {
					if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOverPane(prev => (prev === pane ? null : prev));
				}}
				onDrop={e => {
					e.preventDefault();
					setDragOverPane(null);
					if (e.dataTransfer.files?.length) void uploadHostFilesTo(e.dataTransfer.files, dir);
				}}
				className={`relative flex flex-col flex-1 min-w-0 min-h-0 overflow-hidden duration-150 ${pane === "b" ? `border-t @tab-md/tab:border-t-0 @tab-md/tab:border-l ${dark ? "border-[#ffffff14]" : "border-[#00000018]"}` : ""} ${dragOverPane === pane ? "ring-2 ring-inset ring-(--accent) bg-(--accent)/6" : ""}`}
			>
				{/* Pane Sub-header */}
				<div className={`flex items-center justify-between gap-2 px-3 py-2 border-b shrink-0 ${dark ? "bg-(--primary)/60 border-[#ffffff10]" : "bg-(--primary)/70 border-[#00000012]"}`}>
					<div className="flex items-center gap-2 min-w-0">
						<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider shrink-0 ${isFocused ? "bg-(--accent) text-white" : dark ? "bg-[#ffffff14] text-(--text-tertiary)" : "bg-[#00000014] text-(--text-tertiary)"}`}>
							<HolyText text={pane === "a" ? "Pane A" : "Pane B"} />
						</span>
						<span className="font-mono text-xs font-semibold text-(--text-primary) truncate">{dir}</span>
						{paneAssocNode && (
							<span title={paneAssoc ?? undefined} className={`hidden @tab-sm/tab:inline-block px-1.5 py-0.5 rounded-md text-[11px] font-medium truncate max-w-52 leading-snug ${dark ? "bg-[#ffffff10] text-(--text-tertiary)" : "bg-[#00000010] text-(--text-tertiary)"}`}>
								{paneAssocNode}
							</span>
						)}
					</div>

					<div className="flex items-center gap-1 shrink-0">
						{pane === "b" && rootDirs.length > 0 && (
							<div className="hidden @tab-xl/tab:flex items-center gap-1 mr-1">
								{["/", ...rootDirs.slice(0, 3)].map(p => (
									<button
										key={p}
										type="button"
										onClick={() => navigatePane("b", p)}
										className={`px-2 py-0.5 rounded-md text-[11px] font-semibold cursor-pointer duration-150 ${dir === p ? "bg-(--accent) text-white" : dark ? "bg-[#ffffff10] hover:bg-[#ffffff1a] text-(--text-secondary)" : "bg-[#00000010] hover:bg-[#0000001a] text-(--text-secondary)"}`}
									>
										{p === "/" ? "/" : p.slice(1)}
									</button>
								))}
							</div>
						)}
						{dir !== "/" && (
							<button type="button" onClick={() => navigatePane(pane, parentOf(dir))} className={`flex items-center justify-center size-6 rounded-md text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer ${dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"}`}>
								<ArrowUpIcon className="size-3.5" />
							</button>
						)}
						<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold tabular-nums ${dark ? "bg-[#ffffff10] text-(--text-tertiary)" : "bg-[#00000010] text-(--text-tertiary)"}`}>{entries.length}</span>
					</div>
				</div>

				{/* Inline Create Strip */}
				{creating && creating.pane === pane && (
					<div className={`flex items-center gap-2 px-3 py-2 border-b ${dark ? "bg-(--accent)/10 border-(--accent)/30" : "bg-(--accent)/10 border-(--accent)/30"}`}>
						{creating.kind === "folder" ? <FolderPlusIcon className="size-4 text-(--accent) shrink-0" /> : <DocumentPlusIcon className="size-4 text-(--accent) shrink-0" />}
						{/* New entry name: a form value. */}
						<input
							ref={createInputRef}
							{...createInputAttrs}
							autoFocus
							type="text"
							value={creating.name}
							onChange={e => setCreating(prev => (prev ? { ...prev, name: e.target.value } : null))}
							onKeyDown={e => {
								if (e.key === "Enter") void commitCreate();
								if (e.key === "Escape") setCreating(null);
							}}
							className={`flex-1 min-w-0 px-2.5 py-1 rounded-lg text-xs font-semibold text-(--text-primary) border outline-none ${dark ? "bg-(--secondary) border-(--accent)" : "bg-(--secondary) border-(--accent)"}`}
						/>
						<button type="button" onClick={() => void commitCreate()} className="px-2.5 py-1 rounded-lg text-xs font-bold bg-(--accent) text-white cursor-pointer">
							<HolyText text="Create" />
						</button>
						<button type="button" onClick={() => setCreating(null)} className={`p-1 rounded-lg text-(--text-secondary) hover:text-(--text-primary) cursor-pointer ${dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"}`}>
							<XMarkIcon className="size-4" />
						</button>
					</div>
				)}

				{/* File Table */}
				<div className="flex-1 min-h-0 overflow-y-auto p-2.5">
					{loading ? (
						<div className="flex items-center justify-center py-14">
							<div className="size-7 border-3 border-(--accent) border-t-transparent rounded-full animate-spin" />
						</div>
					) : entries.length === 0 ? (
						<div className={`flex flex-col items-center justify-center py-12 px-4 rounded-xl border border-dashed text-center gap-2 ${dark ? "border-[#ffffff1a] bg-[#ffffff04]" : "border-[#0000001c] bg-[#00000004]"}`}>
							<FolderIcon className="size-8 text-(--text-tertiary) opacity-60" />
							<HolyText as="p" className="text-xs font-semibold text-(--text-secondary)" text={searchQuery ? "No matching files in this folder" : "Empty folder"} />
							<HolyText as="p" className="text-[11px] text-(--text-tertiary)" text="Drop files here to upload or create a new file." />
						</div>
					) : (
						<div className={`rounded-xl border overflow-hidden ${dark ? "bg-[#ffffff06] border-[#ffffff18]" : "bg-[#00000006] border-[#00000018]"}`}>
							{/* Table Header */}
							<div className={`grid grid-cols-[22px_minmax(0,1fr)_66px_74px_28px] items-center gap-2 px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wider text-(--text-tertiary) border-b ${dark ? "bg-[#ffffff06] border-[#ffffff12]" : "bg-[#00000008] border-[#00000012]"}`}>
								<input
									type="checkbox"
									checked={allChecked}
									ref={el => {
										if (el) el.indeterminate = someChecked;
									}}
									onChange={() => {
										setCheckedPaths(prev => {
											const next = new Set(prev);
											if (allChecked) {
												for (const e of entries) next.delete(e.path);
											} else {
												for (const e of entries) next.add(e.path);
											}
											return next;
										});
									}}
									className="accent-(--accent) cursor-pointer"
								/>
								<button type="button" onClick={() => toggleSort("name")} className="text-left hover:text-(--text-primary) cursor-pointer">
									<HolyText text="Name" /> {sortKey === "name" ? (sortAsc ? "↑" : "↓") : ""}
								</button>
								<button type="button" onClick={() => toggleSort("type")} className="text-left hover:text-(--text-primary) cursor-pointer">
									<HolyText text="Type" /> {sortKey === "type" ? (sortAsc ? "↑" : "↓") : ""}
								</button>
								<button type="button" onClick={() => toggleSort("size")} className="text-right hover:text-(--text-primary) cursor-pointer">
									<HolyText text="Size" /> {sortKey === "size" ? (sortAsc ? "↑" : "↓") : ""}
								</button>
								<span />
							</div>

							{/* Rows */}
							<div className={`divide-y ${dark ? "divide-[#ffffff0d]" : "divide-[#0000000f]"}`}>
								{entries.map((entry, idx) => {
									const isChecked = checkedPaths.has(entry.path);
									const isSelected = selectedPath === entry.path;
									const isRenamingThis = renaming?.entry.path === entry.path;
									const assocLabel = formatAssociatedLabel(entry);
									const assocNode = renderAssociatedLabel(entry);
									return (
										<div
											key={entry.path}
											onClick={e => {
												if ((e.target as HTMLElement).closest("input,button")) return;
												handleRowClick(e, entry, idx, pane, entries);
											}}
											onDoubleClick={() => {
												if (!isRenamingThis) openEntry(entry, pane);
											}}
											onContextMenu={e => {
												e.preventDefault();
												setSelectedPath(entry.path);
												lastClickedRef.current = { pane, index: idx };
												openRowMenu(e, entry, pane);
											}}
											className={`group grid grid-cols-[22px_minmax(0,1fr)_66px_74px_28px] items-center gap-2 px-2.5 py-2 text-xs cursor-pointer select-none duration-100 ${
												isChecked ? "bg-(--accent)/16" : isSelected ? `${dark ? "bg-[#ffffff12]" : "bg-[#00000010]"} shadow-[inset_2px_0_0_var(--accent)]` : dark ? "hover:bg-[#ffffff0d]" : "hover:bg-[#0000000b]"
											}`}
										>
											<input
												type="checkbox"
												checked={isChecked}
												onChange={() => toggleCheck(entry.path, { pane, index: idx })}
												className={`accent-(--accent) cursor-pointer duration-100 ${isChecked || checkedPaths.size > 0 ? "opacity-100" : "opacity-35 group-hover:opacity-100 focus-visible:opacity-100"}`}
											/>
											<div className="flex items-center gap-2 min-w-0">
												{renderKindIcon(entry.kind)}
												{isRenamingThis ? (
													/* Rename field: a form value. */
													<input
														autoFocus
														type="text"
														value={renaming.nextName}
														onChange={e => setRenaming(prev => (prev ? { ...prev, nextName: e.target.value } : null))}
														onKeyDown={e => {
															if (e.key === "Enter") void commitRename();
															if (e.key === "Escape") setRenaming(null);
														}}
														onBlur={() => void commitRename()}
														className="flex-1 min-w-0 px-2 py-0.5 rounded-md text-xs font-semibold bg-(--secondary) text-(--text-primary) border border-(--accent) outline-none"
													/>
												) : (
													/* True folder/file name + associated display title from metadata. */
													<div className="flex flex-col min-w-0 gap-0.5 leading-snug">
														<span title={assocLabel ? `${entry.name} (${assocLabel})` : entry.name} className="font-semibold text-(--text-primary) truncate leading-snug">
															{entry.name}
														</span>
														{assocNode && (
															<span title={assocLabel ?? undefined} className="text-[11px] font-medium text-(--text-tertiary) truncate leading-snug">
																{assocNode}
															</span>
														)}
													</div>
												)}
											</div>
											<div className="min-w-0">
												<span className={`inline-block px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase leading-none ${kindBadgeCls(entry.kind)}`}>{entry.isDirectory ? "DIR" : entry.ext || "FILE"}</span>
											</div>
											<span className="text-[11px] text-(--text-tertiary) text-right tabular-nums truncate">{entry.isDirectory ? "—" : formatBytes(entry.size)}</span>
											<button
												type="button"
												onClick={e => {
													e.stopPropagation();
													openRowMenu(e, entry, pane);
												}}
												className={`flex items-center justify-center size-6 rounded-md text-(--text-tertiary) hover:text-(--text-primary) opacity-0 group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer duration-100 ${dark ? "hover:bg-[#ffffff18]" : "hover:bg-[#00000014]"}`}
											>
												<EllipsisHorizontalIcon className="size-4" />
											</button>
										</div>
									);
								})}
							</div>
						</div>
					)}
				</div>

				{/* Compact per-pane footer when dual-pane is active */}
				{dualPane && (
					<div className={`px-3 py-1 border-t text-[11px] text-(--text-tertiary) flex items-center justify-between shrink-0 ${dark ? "border-[#ffffff0e]" : "border-[#00000010]"}`}>
						<span className="tabular-nums">
							{entries.length} <HolyText text={entries.length === 1 ? "item" : "items"} />
						</span>
						<span className="tabular-nums">{formatBytes(totalBytes)}</span>
					</div>
				)}
			</div>
		);
	};

	const crumbs = activeDir.split("/").filter(Boolean);
	const secondaryBtn = `inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 border ${dark ? "bg-[#ffffff0c] hover:bg-[#ffffff16] border-[#ffffff18] text-(--text-primary)" : "bg-[#0000000c] hover:bg-[#00000016] border-[#00000018] text-(--text-primary)"}`;

	return (
		<div className="file-manager relative flex size-full min-h-0 overflow-hidden">
			{/* Hidden file upload input */}
			<input
				ref={uploadInputRef}
				type="file"
				multiple
				className="hidden"
				onChange={e => {
					if (e.target.files?.length) void uploadHostFilesTo(e.target.files, activeDir);
					e.target.value = "";
				}}
			/>

			{/* Flush Left Folder Tree Sidebar */}
			<aside className={`hidden @tab-lg/tab:flex flex-col w-60 shrink-0 bg-(--tertiary) border-r min-h-0 ${dark ? "border-[#ffffff14]" : "border-[#00000018]"}`}>
				<div className={`flex items-center justify-between px-3 py-2.5 border-b shrink-0 ${dark ? "border-[#ffffff12]" : "border-[#00000014]"}`}>
					<HolyText as="span" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Folder Tree" />
					<button ref={refreshBtnRef} {...refreshBtnAttrs} type="button" onClick={() => void refreshAll()} className={`flex items-center justify-center size-6 rounded-md text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer ${dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"}`}>
						<ArrowPathIcon className="size-3.5" />
					</button>
				</div>

				<div className="flex-1 min-h-0 overflow-y-auto p-2 flex flex-col gap-0.5">{fsReady ? renderTreeNode("/", 0) : null}</div>

				{/* Selection summary card */}
				<div className={`p-2.5 border-t shrink-0 ${dark ? "border-[#ffffff12]" : "border-[#00000014]"}`}>
					<div className={`p-2.5 rounded-xl border flex flex-col gap-1 ${dark ? "bg-[#ffffff07] border-[#ffffff14]" : "bg-[#00000007] border-[#00000014]"}`}>
						<div className="flex items-center justify-between text-xs font-bold text-(--text-primary)">
							<HolyText text="Workspace" />
							<span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded-md bg-(--accent)/15 text-(--accent)">
								<HolyText text={activePane === "a" ? "Pane A" : "Pane B"} />
							</span>
						</div>
						<div className="text-[11px] text-(--text-tertiary) tabular-nums">
							{checkedList.length > 0 ? (
								<>
									{checkedList.length} <HolyText text={checkedList.length === 1 ? "item checked" : "items checked"} />
								</>
							) : selectedPath ? (
								<HolyText text="1 item selected" />
							) : (
								<HolyText text="Shift/Ctrl+click or check for bulk actions" />
							)}
						</div>
					</div>
				</div>
			</aside>

			{/* Main Workspace Column */}
			<div className="flex flex-col flex-1 min-w-0 min-h-0 overflow-hidden">
				{/* Top Toolbar */}
				<div className={`flex flex-wrap items-center justify-between gap-2 px-3 @tab-sm/tab:px-4 py-2.5 border-b shrink-0 ${dark ? "border-[#ffffff12]" : "border-[#00000014]"}`}>
					{/* Navigation + Breadcrumbs + Batch Pill */}
					<div className="flex flex-wrap items-center gap-2 min-w-0">
						<div className="flex items-center gap-1">
							<button
								ref={backBtnRef}
								{...backBtnAttrs}
								type="button"
								disabled={!canGoBack}
								onClick={goBack}
								className={`flex items-center justify-center size-8 rounded-lg border cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed duration-150 ${dark ? "bg-[#ffffff0a] hover:bg-[#ffffff14] border-[#ffffff16]" : "bg-[#0000000a] hover:bg-[#00000014] border-[#00000016]"}`}
							>
								<ArrowLeftIcon className="size-3.5" />
							</button>
							<button
								ref={upBtnRef}
								{...upBtnAttrs}
								type="button"
								disabled={activeDir === "/"}
								onClick={() => navigatePane(activePane, parentOf(activeDir))}
								className={`flex items-center justify-center size-8 rounded-lg border cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed duration-150 ${dark ? "bg-[#ffffff0a] hover:bg-[#ffffff14] border-[#ffffff16]" : "bg-[#0000000a] hover:bg-[#00000014] border-[#00000016]"}`}
							>
								<ArrowUpIcon className="size-3.5" />
							</button>
						</div>

						{/* Editable Breadcrumb Bar */}
						{editingPathBar ? (
							<form
								onSubmit={e => {
									e.preventDefault();
									navigatePane(activePane, pathInputValue);
								}}
								className="flex items-center gap-1"
							>
								{/* Directory path: a form value. */}
								<input
									autoFocus
									type="text"
									value={pathInputValue}
									onChange={e => setPathInputValue(e.target.value)}
									onKeyDown={e => {
										if (e.key === "Escape") setEditingPathBar(false);
									}}
									onBlur={() => setEditingPathBar(false)}
									className={`w-56 @tab-sm/tab:w-72 px-2.5 py-1.5 rounded-lg text-xs font-mono font-semibold text-(--text-primary) border border-(--accent) outline-none ${dark ? "bg-[#ffffff0e]" : "bg-[#0000000e]"}`}
								/>
							</form>
						) : (
							<div className={`flex items-center gap-0.5 px-2 py-1 rounded-lg border max-w-sm overflow-x-auto [scrollbar-width:none] ${dark ? "bg-[#ffffff0a] border-[#ffffff14]" : "bg-[#0000000a] border-[#00000016]"}`}>
								<button type="button" onClick={() => navigatePane(activePane, "/")} className={`px-1.5 py-0.5 rounded-md text-xs font-semibold cursor-pointer whitespace-nowrap ${activeDir === "/" ? "text-(--text-primary) font-bold" : "text-(--text-secondary) hover:text-(--text-primary)"}`}>
									<HolyText text="root" />
								</button>
								{crumbs.map((c, idx) => {
									const target = normalizePath(`/${crumbs.slice(0, idx + 1).join("/")}`);
									const isLast = idx === crumbs.length - 1;
									return (
										<div key={target} className="flex items-center gap-0.5 shrink-0">
											<ChevronRightIcon className="size-3 text-(--text-tertiary)" />
											<button type="button" onClick={() => navigatePane(activePane, target)} className={`px-1.5 py-0.5 rounded-md text-xs cursor-pointer whitespace-nowrap ${isLast ? "text-(--text-primary) font-bold" : "text-(--text-secondary) hover:text-(--text-primary) font-semibold"}`}>
												{c}
											</button>
										</div>
									);
								})}
								<button
									ref={editPathBtnRef}
									{...editPathBtnAttrs}
									type="button"
									onClick={() => {
										setPathInputValue(activeDir);
										setEditingPathBar(true);
									}}
									className="ml-1 p-1 rounded-md text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer shrink-0"
								>
									<PencilIcon className="size-3" />
								</button>
							</div>
						)}

						{/* Contextual Batch Actions Bar */}
						{checkedList.length > 0 && (
							<div className="flex flex-wrap items-center gap-1.5 px-2 py-1 rounded-lg border border-(--accent)/50 bg-(--accent)/12">
								<span className="text-xs font-bold text-(--accent) px-1 tabular-nums">
									{checkedList.length} <HolyText text="selected" />
								</span>
								{transferDest && (
									<>
										<button
											type="button"
											onClick={() => void transferPaths(checkedList, transferDest.dir, "copy")}
											className={`px-2 py-1 rounded-md text-[11px] font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff14] hover:bg-[#ffffff22] text-(--text-primary)" : "bg-[#00000014] hover:bg-[#00000022] text-(--text-primary)"}`}
										>
											<HolyText text={`Copy → Pane ${transferDest.pane}`} />
										</button>
										<button
											type="button"
											onClick={() => void transferPaths(checkedList, transferDest.dir, "move")}
											className={`px-2 py-1 rounded-md text-[11px] font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff14] hover:bg-[#ffffff22] text-(--text-primary)" : "bg-[#00000014] hover:bg-[#00000022] text-(--text-primary)"}`}
										>
											<HolyText text={`Move → Pane ${transferDest.pane}`} />
										</button>
									</>
								)}
								<button
									type="button"
									onClick={() => {
										if (!confirmBatchDelete) setConfirmBatchDelete(true);
										else {
											setConfirmBatchDelete(false);
											void deletePaths(checkedList);
										}
									}}
									className={`px-2 py-1 rounded-md text-[11px] font-bold cursor-pointer duration-150 ${confirmBatchDelete ? "bg-red-500 text-white hover:bg-red-600" : "bg-red-500/20 text-red-400 hover:bg-red-500/30"}`}
								>
									<HolyText text={confirmBatchDelete ? "Confirm?" : "Delete"} />
								</button>
								<button type="button" onClick={() => setCheckedPaths(new Set())} className="p-0.5 rounded-md text-(--text-secondary) hover:text-(--text-primary) cursor-pointer">
									<XMarkIcon className="size-3.5" />
								</button>
							</div>
						)}
					</div>

					{/* Right Actions: Filter, Dual-Pane, + Folder, + File, Upload */}
					<div className="flex flex-wrap items-center gap-1.5">
						<div className={`flex items-center gap-1.5 w-40 @tab-sm/tab:w-44 px-2.5 py-1.5 rounded-lg duration-150 ${dark ? "bg-[#ffffff0e] focus-within:inset-shadow-[0_0_0_1.5px_var(--accent)]" : "bg-[#00000010] focus-within:inset-shadow-[0_0_0_1.5px_var(--accent)]"}`}>
							<MagnifyingGlassIcon className="size-3.5 shrink-0 text-(--text-tertiary)" />
							{/* Filter query: a form value. */}
							<input
								ref={filterRef}
								{...filterAttrs}
								type="text"
								value={searchQuery}
								onChange={e => setSearchQuery(e.target.value)}
								onKeyDown={e => {
									if (e.key === "Escape" && searchQuery) setSearchQuery("");
								}}
								className="min-w-0 flex-1 bg-transparent text-xs font-medium text-(--text-primary) outline-none"
							/>
							{searchQuery && (
								<button ref={clearFilterRef} {...clearFilterAttrs} type="button" onClick={() => setSearchQuery("")} className="shrink-0 text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer">
									<XMarkIcon className="size-3.5" />
								</button>
							)}
						</div>

						<button
							type="button"
							onClick={() =>
								setDualPane(v => {
									if (v) setActivePane("a");
									return !v;
								})
							}
							className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 border ${
								dualPane ? "bg-(--accent) text-white border-(--accent)" : dark ? "bg-[#ffffff0c] hover:bg-[#ffffff16] border-[#ffffff18] text-(--text-primary)" : "bg-[#0000000c] hover:bg-[#00000016] border-[#00000018] text-(--text-primary)"
							}`}
						>
							<ViewColumnsIcon className="size-3.5" />
							<span className="hidden @tab-sm/tab:inline">
								<HolyText text="Dual Pane" />
							</span>
						</button>

						<button type="button" onClick={() => openInStudio()} className={secondaryBtn}>
							<CodeBracketIcon className="size-3.5" />
							<span className="hidden @tab-lg/tab:inline">
								<HolyText text="Studio" />
							</span>
						</button>

						<button type="button" onClick={() => setCreating({ pane: activePane, kind: "folder", name: "" })} className={secondaryBtn}>
							<FolderPlusIcon className="size-3.5" />
							<span className="hidden @tab-xl/tab:inline">
								<HolyText text="Folder" />
							</span>
						</button>

						<button type="button" onClick={() => setCreating({ pane: activePane, kind: "file", name: "" })} className={secondaryBtn}>
							<DocumentPlusIcon className="size-3.5" />
							<span className="hidden @tab-xl/tab:inline">
								<HolyText text="File" />
							</span>
						</button>

						<button type="button" onClick={() => uploadInputRef.current?.click()} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150">
							<ArrowUpTrayIcon className="size-3.5" />
							<span className="hidden @tab-sm/tab:inline">
								<HolyText text="Upload" />
							</span>
						</button>
					</div>
				</div>

				{/* Single or Dual Panes */}
				<div className={`flex-1 min-h-0 flex flex-col ${dualPane ? "@tab-md/tab:grid @tab-md/tab:grid-cols-2" : ""} overflow-hidden`}>
					{renderPane("a", dirA, visibleA, loadingA)}
					{dualPane && renderPane("b", dirB, visibleB, loadingB)}
				</div>

				{/* Bottom Status Bar */}
				<div className={`flex flex-wrap items-center justify-between gap-2 px-3.5 py-1.5 border-t text-[11px] shrink-0 ${dark ? "bg-(--primary)/80 border-[#ffffff12] text-(--text-tertiary)" : "bg-(--primary)/80 border-[#00000014] text-(--text-tertiary)"}`}>
					<div className="flex items-center gap-2 min-w-0 truncate">
						<span className="truncate">
							<HolyText text="Pane A:" /> <strong className="text-(--text-secondary) font-mono">{dirA}</strong>
							{dualPane && (
								<>
									{" · "}
									<HolyText text="Pane B:" /> <strong className="text-(--text-secondary) font-mono">{dirB}</strong>
								</>
							)}
						</span>
					</div>
					{statusMsg ? (
						<span className={`inline-flex items-center gap-1 font-semibold ${statusMsg.kind === "error" ? "text-red-400" : "text-(--accent)"}`}>
							{statusMsg.kind === "info" && <CheckIcon className="size-3.5" />}
							{statusMsg.text}
						</span>
					) : (
						<HolyText as="span" text="Double-click to open · Drop files into either pane to upload" />
					)}
				</div>
			</div>

			{/* Quick Preview Slide-Over Panel */}
			{previewSlide.mounted &&
				(preview ?? cachedPreview) &&
				(() => {
					const activePreview = (preview ?? cachedPreview)!;
					return (
						<div
							aria-hidden={!previewSlide.shown}
							inert={!previewSlide.shown}
							className={`fixed inset-0 z-50 flex justify-end bg-black/55 backdrop-blur-xs transition-opacity duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${previewSlide.shown ? "opacity-100" : "opacity-0 pointer-events-none"}`}
							onClick={() => setPreview(null)}
						>
							<aside
								onClick={e => e.stopPropagation()}
								className={`w-full max-w-xl h-full flex flex-col border-l shadow-2xl overflow-hidden bg-(--secondary) transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${dark ? "border-[#ffffff1c]" : "border-[#0000001e]"} ${previewSlide.shown ? "translate-x-0" : "translate-x-full"}`}
							>
								<div className={`flex items-center justify-between gap-3 px-4 py-3 border-b shrink-0 ${dark ? "border-[#ffffff14]" : "border-[#00000014]"}`}>
									<div className="flex items-center gap-2 min-w-0">
										{renderKindIcon(activePreview.entry.kind)}
										<div className="min-w-0">
											<div className="text-sm font-bold text-(--text-primary) truncate">{activePreview.entry.name}</div>
											<div className="text-[11px] font-mono text-(--text-tertiary) truncate">
												{activePreview.entry.path} · {formatBytes(activePreview.entry.size)}
											</div>
										</div>
									</div>
									<div className="flex items-center gap-1.5 shrink-0">
										{activePreview.entry.kind !== "image" && activePreview.entry.kind !== "audio" && activePreview.entry.kind !== "swf" && (
											<button
												type="button"
												onClick={() => {
													openInTextEditor(activePreview.entry);
													setPreview(null);
												}}
												className={secondaryBtn}
											>
												<CodeBracketIcon className="size-3.5" />
												<HolyText text="Edit" />
											</button>
										)}
										<button type="button" onClick={() => void downloadFile(activePreview.entry)} className={secondaryBtn}>
											<ArrowDownTrayIcon className="size-3.5" />
											<HolyText text="Download" />
										</button>
										<button type="button" onClick={() => setPreview(null)} className={`p-1.5 rounded-lg text-(--text-secondary) hover:text-(--text-primary) cursor-pointer ${dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"}`}>
											<XMarkIcon className="size-4" />
										</button>
									</div>
								</div>

								<div className="flex-1 min-h-0 overflow-auto p-4 flex items-center justify-center">
									{activePreview.loading ? (
										<div className="size-8 border-3 border-(--accent) border-t-transparent rounded-full animate-spin my-12" />
									) : activePreview.error ? (
										<p className="text-xs text-red-400">{activePreview.error}</p>
									) : activePreview.entry.kind === "image" && activePreview.url ? (
										<img src={activePreview.url} alt="" className="max-w-full max-h-[80vh] rounded-lg object-contain border border-white/10" />
									) : activePreview.entry.kind === "audio" && activePreview.url ? (
										<div className="w-full max-w-md flex flex-col items-center gap-4 py-6">
											<div className="flex items-center justify-center size-16 rounded-xl bg-purple-500/15 text-purple-400 border border-purple-500/30">
												<MusicalNoteIcon className="size-8" />
											</div>
											<audio src={activePreview.url} controls autoPlay className="w-full" />
										</div>
									) : (
										<pre className={`w-full h-full p-3.5 rounded-lg border text-xs font-mono leading-relaxed whitespace-pre-wrap break-words overflow-auto ${dark ? "bg-(--primary) border-[#ffffff14] text-(--text-secondary)" : "bg-(--primary) border-[#00000014] text-(--text-secondary)"}`}>
											{activePreview.text || ""}
										</pre>
									)}
								</div>
							</aside>
						</div>
					);
				})()}

			{contextMenu && <ContextMenu items={contextMenu.items} position={{ x: contextMenu.x, y: contextMenu.y }} align={contextMenu.align} onClose={() => setContextMenu(null)} />}
		</div>
	);
};

export default Files;
