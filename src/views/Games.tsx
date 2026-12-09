import { ClipboardIcon, StarIcon as StarOutlineIcon } from "@heroicons/react/24/outline";
import {
	AdjustmentsHorizontalIcon,
	ArchiveBoxIcon,
	ArrowDownTrayIcon,
	ArrowLeftIcon,
	ArrowPathIcon,
	ArrowsPointingInIcon,
	ArrowsPointingOutIcon,
	CameraIcon,
	CheckIcon,
	ChevronDownIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	ClockIcon,
	CloudArrowDownIcon,
	CloudArrowUpIcon,
	CloudIcon,
	EllipsisHorizontalIcon,
	ExclamationTriangleIcon,
	FolderIcon,
	InformationCircleIcon,
	MagnifyingGlassIcon,
	PencilIcon,
	PhotoIcon,
	PlayIcon,
	PlusIcon,
	SparklesIcon,
	SpeakerWaveIcon,
	SpeakerXMarkIcon,
	StarIcon,
	TrashIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { useEffect, useMemo, useRef, useState } from "react";
import { HolyText } from "../components/common/HolyText";
import { SlidePanel } from "../components/common/SlidePanel";
import { Slider } from "../components/common/Slider";
import { SlidingPillGroup } from "../components/common/SlidingPillGroup";
import { ContextMenu, type MenuItem } from "../components/ContextMenu";
import { GameCloudSave } from "../components/GameCloudSave";
import { GameInspectorShell } from "../components/GameInspectorShell";
import { GameInstaller } from "../components/GameInstaller";
import { GameBarButton, GameBarPopover, GameStage } from "../components/GameStage";
import { HTMLPlayer } from "../components/HTMLPlayer";
import { RufflePlayer } from "../components/RufflePlayer";
import { getPageFromUrl, updatePageTab } from "../libs/aboutPages";
import { postGameEvent, recordGamePlay, useGameHistory } from "../libs/gameHistory";
import { clearGamePresenceSession, setGamePresenceSession } from "../libs/gamePresence";
import { flashSwfFileName, gameSaveKey, prepareGame, syncGame, trackGameSession, useGameSaveStore } from "../libs/gameSaves";
import { useHolyAttr } from "../libs/holy-attr";
import { ensureInstalledGames, type InstalledGame, loadGameData, refreshInstalledGames, toggleFavorite as toggleFavoriteGame, useFavoriteGames, useInstalledGames } from "../libs/installedGames";
import { ensureBundledGames } from "../libs/init";
import { ensureBaseGamesSynced } from "../libs/updater";
import { useSettingsStore, useTabsStore } from "../store";
import { GamesPath } from "../types";

/** An installed game (src/libs/installedGames.ts) with this browser's favorite mark. */
type Game = InstalledGame & { isFavorite?: boolean };
type GameSort = "recent" | "plays" | "alpha";
type PlayerScale = "fit" | "fill" | "4:3";
type FlashQuality = "low" | "medium" | "high" | "best";

/** Small per-card options trigger button with HolyAttr tooltip/aria-label. */
const GameCardOptionsButton = ({ active, onOpen }: { active: boolean; onOpen: (rect: DOMRect) => void }) => {
	const { ref, placeholder } = useHolyAttr({ title: "Game options", "aria-label": "Game options" });
	return (
		<button
			ref={ref}
			{...placeholder}
			type="button"
			aria-haspopup="menu"
			onClick={e => {
				e.stopPropagation();
				onOpen(e.currentTarget.getBoundingClientRect());
			}}
			className={`flex items-center justify-center size-7 rounded-lg backdrop-blur-sm cursor-pointer duration-150 ${
				active ? "bg-black/80 text-white opacity-100" : "bg-black/65 text-white/85 hover:text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
			}`}
		>
			<EllipsisHorizontalIcon className="size-4" />
		</button>
	);
};

const formatDuration = (totalSeconds: number): string => {
	const s = Math.max(0, Math.floor(totalSeconds));
	const hrs = Math.floor(s / 3600);
	const mins = Math.floor((s % 3600) / 60);
	const secs = s % 60;
	const pad = (n: number) => String(n).padStart(2, "0");
	return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
};

const readLocal = (key: string): string | null => {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
};

const writeLocal = (key: string, value: string) => {
	try {
		localStorage.setItem(key, value);
	} catch {}
};

const formatLastPlayed = (ts?: number): string => {
	if (!ts) return "Never";
	const diff = Date.now() - ts;
	if (diff < 60_000) return "Just now";
	const mins = Math.floor(diff / 60_000);
	if (mins < 60) return `${mins}m ago`;
	const hrs = Math.floor(mins / 60);
	if (hrs < 24) return `${hrs}h ago`;
	const days = Math.floor(hrs / 24);
	if (days === 1) return "Yesterday";
	if (days < 14) return `${days}d ago`;
	return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

const SORT_OPTIONS: { value: GameSort; label: string }[] = [
	{ value: "recent", label: "Recently Played" },
	{ value: "plays", label: "Most Played" },
	{ value: "alpha", label: "A–Z" },
];

const GameSortDropdown = ({ value, dark, onChange }: { value: GameSort; dark: boolean; onChange: (next: GameSort) => void }) => {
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
		document.addEventListener("mousedown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);

	const selected = SORT_OPTIONS.find(o => o.value === value) ?? SORT_OPTIONS[0];
	return (
		<div ref={ref} className="relative">
			<button
				ref={triggerRef}
				type="button"
				aria-haspopup="listbox"
				aria-expanded={open}
				onClick={() => setOpen(v => !v)}
				className={`flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff10] hover:bg-[#ffffff1a] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001a] text-(--text-primary)"} ${open ? "inset-shadow-[0_0_0_1.5px_var(--accent)]" : ""}`}
			>
				<HolyText text={selected.label} />
				<ChevronDownIcon className={`size-3.5 shrink-0 stroke-current stroke-[1.5] text-(--text-tertiary) duration-150 ${open ? "rotate-180" : ""}`} />
			</button>
			{open && (
				<div role="listbox" className="absolute right-0 top-full mt-1.5 z-30 min-w-44 flex flex-col gap-0.5 p-1.5 rounded-xl bg-(--secondary) inset-shadow-(--inset-shadow-primary) shadow-xl">
					{SORT_OPTIONS.map(opt => {
						const on = opt.value === value;
						return (
							<button
								key={opt.value}
								type="button"
								role="option"
								aria-selected={on}
								onClick={() => {
									onChange(opt.value);
									setOpen(false);
									triggerRef.current?.focus();
								}}
								className={`flex items-center justify-between gap-2 w-full px-3 py-2 rounded-lg text-xs font-semibold text-left cursor-pointer duration-150 ${on ? "bg-(--accent)/15 text-(--text-primary)" : "text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#8881]"}`}
							>
								<HolyText text={opt.label} />
								{on && <CheckIcon className="size-3.5 shrink-0 text-(--accent)" />}
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
};

interface UploadModalData {
	file?: File;
	files?: FileList;
	arrayBuffer?: ArrayBuffer;
	title: string;
	thumbnail?: string;
	author: string;
	version: string;
	description: string;
	tags: string;
	type: "flash" | "html5";
	gameFile?: string;
}

interface EditModalData {
	game: Game;
	title: string;
	thumbnail?: string;
	author: string;
	version: string;
	description: string;
	tags: string;
}

interface GamesProps {
	query?: string;
	className?: string;
	active?: boolean;
}

const Games = ({ query, className, active = true }: GamesProps) => {
	const brightness = useSettingsStore(state => state.settings.brightness);
	const dark = brightness !== "light";
	const [selectedGame, setSelectedGame] = useState<Game | null>(null);
	const installed = useInstalledGames(s => s.games);
	const loading = useInstalledGames(s => !s.ready);
	const favorites = useFavoriteGames(s => s.favorites);
	const plays = useGameHistory(s => s.plays);
	const playMap = useMemo(() => {
		const map = new Map<string, { count: number; lastAt: number }>();
		for (const p of plays) map.set(p.id, { count: p.count, lastAt: p.lastAt });
		return map;
	}, [plays]);
	const games: Game[] = useMemo(() => installed.map(g => ({ ...g, isFavorite: favorites.includes(g.folderName) })), [installed, favorites]);
	/** The open Flash game's bytes, read when it's opened. */
	const [swf, setSwf] = useState<ArrayBuffer | null>(null);
	const [deleting, setDeleting] = useState(false);
	const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
	const [cardMenu, setCardMenu] = useState<{ game: Game; x: number; y: number; align: "start" | "end" } | null>(null);
	const [copiedId, setCopiedId] = useState<string | null>(null);
	const [uploadModal, setUploadModal] = useState<UploadModalData | null>(null);
	const [editModal, setEditModal] = useState<EditModalData | null>(null);
	const [activeTab, setActiveTab] = useState<"all" | "favorites" | "download">("all");
	const [selectedTag, setSelectedTag] = useState<string>("all");
	const [engineFilter, setEngineFilter] = useState<"all" | "flash" | "html5">("all");
	const [sortBy, setSortBy] = useState<GameSort>("recent");
	const [searchQuery, setSearchQuery] = useState<string>("");
	const [inspectedId, setInspectedId] = useState<string | null>(null);
	const [inspectorOpen, setInspectorOpen] = useState<boolean>(false);
	const [mobileInspectorOpen, setMobileInspectorOpen] = useState<boolean>(false);
	const [isFullscreen, setIsFullscreen] = useState(false);
	const [isMuted, setIsMuted] = useState(false);
	const [gameVolume, setGameVolume] = useState<number>(() => {
		const raw = Number(readLocal("gamesVolume"));
		return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : 1;
	});
	const [playerScale, setPlayerScale] = useState<PlayerScale>(() => {
		const raw = readLocal("gamesScale");
		return raw === "fill" || raw === "4:3" ? raw : "fit";
	});
	const [flashQuality, setFlashQuality] = useState<FlashQuality>(() => {
		const raw = readLocal("gamesFlashQuality");
		return raw === "low" || raw === "medium" || raw === "best" ? raw : "high";
	});
	const [crispPixels, setCrispPixels] = useState<boolean>(() => readLocal("gamesCrispPixels") === "1");
	const [ambientLetterbox, setAmbientLetterbox] = useState<boolean>(() => readLocal("gamesAmbientLetterbox") !== "0");
	const [reloadKey, setReloadKey] = useState(0);
	const [volumeMenuOpen, setVolumeMenuOpen] = useState(false);
	const [displayMenuOpen, setDisplayMenuOpen] = useState(false);
	const [sessionSeconds, setSessionSeconds] = useState(0);
	const [stageToast, setStageToast] = useState<string | null>(null);
	const [conflictBusy, setConflictBusy] = useState(false);
	const [showUploadTypeModal, setShowUploadTypeModal] = useState(false);

	const { ref: searchInputRef, placeholder: searchInputAttrs } = useHolyAttr({ placeholder: "Search games…", "aria-label": "Search games" });
	const { ref: clearSearchRef, placeholder: clearSearchAttrs } = useHolyAttr({ title: "Clear search", "aria-label": "Clear search" });
	const { ref: inspectorToggleRef, placeholder: inspectorToggleAttrs } = useHolyAttr({ title: inspectorOpen ? "Hide details panel" : "Show details panel", "aria-label": inspectorOpen ? "Hide details panel" : "Show details panel" });
	const { ref: closeInspectorRef, placeholder: closeInspectorAttrs } = useHolyAttr({ title: "Close details", "aria-label": "Close details" });
	const { ref: backGamesRef, placeholder: backGamesAttrs } = useHolyAttr({ title: "Back to Games", "aria-label": "Back to Games" });
	const { ref: volSliderRef, placeholder: volSliderAttrs } = useHolyAttr({ "aria-label": "Game volume" });

	const playerContainerRef = useRef<HTMLDivElement>(null);
	const rufflePlayerRef = useRef<any>(null);
	const htmlFrameRef = useRef<HTMLIFrameElement>(null);
	const stageToastTimerRef = useRef<number>(0);
	const presenceTokenRef = useRef<symbol | null>(null);
	const stopTrackingRef = useRef<(() => void) | null>(null);
	// The player mounts only once the game's cloud save (if any) is in place.
	const [savesReadyFor, setSavesReadyFor] = useState<string | null>(null);
	const [swfProgress, setSwfProgress] = useState<number | null>(null);
	const [swfError, setSwfError] = useState<string | null>(null);
	const [swfRetryNonce, setSwfRetryNonce] = useState(0);
	const savesReady = !!selectedGame && savesReadyFor === selectedGame.id;
	const selectedSaveInfo = useGameSaveStore(s => (selectedGame ? s.saves[gameSaveKey(selectedGame.title)] : undefined));

	const showStageToast = (msg: string) => {
		setStageToast(msg);
		window.clearTimeout(stageToastTimerRef.current);
		stageToastTimerRef.current = window.setTimeout(() => setStageToast(null), 2200);
	};

	useEffect(() => () => window.clearTimeout(stageToastTimerRef.current), []);

	useEffect(() => {
		setSessionSeconds(0);
		setReloadKey(0);
		setVolumeMenuOpen(false);
		setDisplayMenuOpen(false);
	}, [selectedGame?.id]);

	useEffect(() => {
		if (!selectedGame || !savesReady || !active) return;
		const timer = window.setInterval(() => {
			if (!document.hidden) setSessionSeconds(s => s + 1);
		}, 1000);
		return () => window.clearInterval(timer);
	}, [selectedGame?.id, savesReady, active]);

	useEffect(() => {
		void Promise.all([ensureBundledGames(), ensureBaseGamesSynced()]).then(() => void refreshInstalledGames());
	}, []);

	useEffect(() => {
		if (!selectedGame) {
			setSwf(null);
			setSwfProgress(null);
			setSwfError(null);
			return;
		}
		const id = selectedGame.id;
		let cancelled = false;
		recordGamePlay(selectedGame);
		// Counted for the site once it's really been played, like a song after 30 seconds.
		const eventTimer = window.setTimeout(() => void postGameEvent(selectedGame), 30_000);
		setSwf(null);
		setSwfProgress(null);
		setSwfError(null);
		if (selectedGame.type === "flash")
			loadGameData(selectedGame, pct => {
				if (!cancelled) setSwfProgress(pct);
			})
				.then(data => {
					if (!cancelled) setSwf(data);
				})
				.catch(err => {
					console.error("Could not read the game:", err);
					if (!cancelled) setSwfError(err instanceof Error ? err.message : "Could not load game.");
				});
		void prepareGame(selectedGame).finally(() => {
			if (cancelled) return;
			// Start tracking localStorage BEFORE savesReady mounts RufflePlayer/HTMLPlayer so initial save writes are never missed.
			stopTrackingRef.current?.();
			stopTrackingRef.current = trackGameSession(selectedGame);
			setSavesReadyFor(id);
		});
		return () => {
			cancelled = true;
			window.clearTimeout(eventTimer);
			stopTrackingRef.current?.();
			stopTrackingRef.current = null;
			setSavesReadyFor(null);
			setSwf(null);
			setSwfProgress(null);
			setSwfError(null);
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [selectedGame?.id, swfRetryNonce]);

	useEffect(() => {
		if (!selectedGame) {
			if (presenceTokenRef.current) clearGamePresenceSession(presenceTokenRef.current);
			return;
		}
		const token = (presenceTokenRef.current ??= Symbol("game-presence"));
		setGamePresenceSession(
			token,
			{
				id: selectedGame.id,
				title: selectedGame.title,
				type: selectedGame.type,
				author: selectedGame.author || undefined,
				thumbnail: selectedGame.thumbnail && /^https:\/\//.test(selectedGame.thumbnail) ? selectedGame.thumbnail : undefined,
			},
			active,
		);
	}, [selectedGame?.id, selectedGame?.title, selectedGame?.type, selectedGame?.author, selectedGame?.thumbnail, active]);

	useEffect(() => {
		return () => {
			if (presenceTokenRef.current) clearGamePresenceSession(presenceTokenRef.current);
		};
	}, []);

	const restoreCloudSave = async () => {
		if (!selectedGame) return;
		const id = selectedGame.id;
		const game = selectedGame;
		stopTrackingRef.current?.();
		stopTrackingRef.current = null;
		setSavesReadyFor(null);
		// Let the player unmount and the session's final flush settle before overwriting.
		await new Promise(r => setTimeout(r, 1000));
		await syncGame(game, "restore");
		// Only if no other game was opened meanwhile (opening one sets its own).
		setSavesReadyFor(current => {
			if (current !== null) return current;
			stopTrackingRef.current?.();
			stopTrackingRef.current = trackGameSession(game);
			return id;
		});
	};
	const [detailsCollapsed, setDetailsCollapsed] = useState<boolean>(() => {
		const raw = readLocal("gamesDetailsCollapsed");
		return raw === null ? true : raw === "1";
	});

	useEffect(() => {
		try {
			localStorage.setItem("gamesDetailsCollapsed", detailsCollapsed ? "1" : "0");
		} catch {}
	}, [detailsCollapsed]);

	useEffect(() => {
		ensureInstalledGames();
	}, []);

	const selectGame = (game: Game | null) => {
		setSelectedGame(game);
		if (!active) return;
		const currentTab = useTabsStore.getState().tabs.find(tab => tab.current === true);
		if (!currentTab || getPageFromUrl(currentTab.url) !== "games") return;
		if (game) {
			updatePageTab(currentTab.id, "games", { title: game.title, query: `g=${game.id}` });
		} else if (currentTab.url !== "about:games") {
			updatePageTab(currentTab.id, "games");
		}
	};

	const selectedGameIdRef = useRef<string | null>(null);
	selectedGameIdRef.current = selectedGame?.id ?? null;

	useEffect(() => {
		if (games.length === 0) return;

		if (query) {
			const params = new URLSearchParams(query.includes("=") ? query : `g=${query}`);

			const gameId = params.get("g") || params.get("id");
			if (gameId) {
				const game = games.find(g => g.id === gameId);
				if (game && selectedGameIdRef.current !== game.id) {
					setSelectedGame(game);
				}
				return;
			}

			const tagFilter = params.get("tag");
			if (tagFilter) {
				setSelectedTag(tagFilter);
			}

			const typeParam = params.get("type");
			if (typeParam === "flash" || typeParam === "html5") {
				setEngineFilter(typeParam);
			}
		} else if (selectedGameIdRef.current !== null) {
			setSelectedGame(null);
		}
	}, [query, games]);

	/** Fullscreens the bar and the game together, so the bar keeps working in fullscreen. */
	const toggleGameFullscreen = async () => {
		if (!playerContainerRef.current) return;
		if (!document.fullscreenElement) await playerContainerRef.current.requestFullscreen();
		else await document.exitFullscreen();
	};

	const effectiveVolume = isMuted ? 0 : gameVolume;

	const updateGameVolume = (next: number) => {
		const clamped = Math.max(0, Math.min(1, next));
		setGameVolume(clamped);
		writeLocal("gamesVolume", String(clamped));
		const mutedNow = clamped <= 0;
		setIsMuted(mutedNow);
		if (selectedGame?.type === "flash" && rufflePlayerRef.current && rufflePlayerRef.current.volume !== undefined) {
			rufflePlayerRef.current.volume = mutedNow ? 0 : clamped;
		}
	};

	const toggleGameMute = () => {
		const nextMuted = !isMuted;
		const restoredVol = !nextMuted && gameVolume <= 0 ? 0.8 : gameVolume;
		if (restoredVol !== gameVolume) {
			setGameVolume(restoredVol);
			writeLocal("gamesVolume", String(restoredVol));
		}
		setIsMuted(nextMuted);
		if (selectedGame?.type === "flash" && rufflePlayerRef.current && rufflePlayerRef.current.volume !== undefined) {
			rufflePlayerRef.current.volume = nextMuted ? 0 : restoredVol;
		}
	};

	const restartGame = () => {
		setReloadKey(k => k + 1);
		showStageToast("Restarted game");
	};

	const captureGameScreenshot = () => {
		if (!selectedGame) return;
		try {
			const canvases: HTMLCanvasElement[] = [];
			if (selectedGame.type === "flash") {
				const root = rufflePlayerRef.current?.shadowRoot as ShadowRoot | null | undefined;
				if (root) canvases.push(...root.querySelectorAll("canvas"));
				if (playerContainerRef.current) canvases.push(...playerContainerRef.current.querySelectorAll("canvas"));
			} else {
				const doc = htmlFrameRef.current?.contentDocument;
				if (doc) canvases.push(...doc.querySelectorAll("canvas"));
			}
			const best = canvases.filter(c => c.width > 0 && c.height > 0).sort((a, b) => b.width * b.height - a.width * a.height)[0];
			if (!best) {
				showStageToast("No canvas found to capture");
				return;
			}
			const dataUrl = best.toDataURL("image/png");
			const a = document.createElement("a");
			a.href = dataUrl;
			a.download = `${selectedGame.folderName}-${Date.now()}.png`;
			a.click();
			showStageToast("Screenshot saved");
		} catch {
			showStageToast("Screenshot unavailable for this game");
		}
	};

	useEffect(() => {
		const handleFullscreenChange = () => {
			setIsFullscreen(Boolean(document.fullscreenElement));
		};

		document.addEventListener("fullscreenchange", handleFullscreenChange);
		return () => {
			document.removeEventListener("fullscreenchange", handleFullscreenChange);
		};
	}, []);

	const isBaseGame = (game: Game) => Boolean(game.baseGameId);

	const deleteGame = async (game: Game, skipConfirm = false) => {
		const base = isBaseGame(game);
		if (base && !game.cached) return;
		if (
			!skipConfirm &&
			!confirm(base ? `Remove the downloaded game file for ${game.title}? The game will stay in your library and re-download the next time you play it.` : `Delete ${game.title}? This will remove the game folder from your library.`)
		) {
			return;
		}
		setDeleting(true);
		try {
			const folderPath = `${GamesPath}/${game.folderName}`;
			if (base) {
				// Base game metadata (index.json) is non-deletable; remove only the downloaded .swf game binary.
				const entries: string[] = await window.fr.fs.promises.readdir(folderPath);
				for (const fileName of entries) {
					if (fileName.toLowerCase().endsWith(".swf")) {
						await window.fr.fs.promises.unlink(`${folderPath}/${fileName}`);
					}
				}
			} else if (window.fr?.sh?.promises?.rm) {
				await window.fr.sh.promises.rm(folderPath, { recursive: true, force: true });
			} else {
				const entries = await window.fr.fs.promises.readdir(folderPath);
				for (const fileName of entries) {
					await window.fr.fs.promises.unlink(`${folderPath}/${fileName}`);
				}
				await window.fr.fs.promises.rmdir(folderPath);
			}
			if (selectedGame?.folderName === game.folderName) {
				selectGame(null);
			}
			if (!base && inspectedId === game.id) {
				setInspectedId(null);
				setMobileInspectorOpen(false);
			}
			setConfirmDeleteId(null);
			await refreshInstalledGames();
		} catch (err) {
			console.error("Failed to delete game:", err);
			alert("Failed to delete game");
		} finally {
			setDeleting(false);
		}
	};

	const toggleFavorite = (game: Game) => toggleFavoriteGame(game.folderName);

	const handleFolderUpload = async (files: FileList) => {
		try {
			console.log(`Processing folder with ${files.length} files`);

			const firstFile = files[0];
			const pathParts = firstFile.webkitRelativePath.split("/");
			const folderName = pathParts[0];

			console.log("Folder name:", folderName);

			let metadataFile: File | null = null;
			for (let i = 0; i < files.length; i++) {
				const file = files[i];
				const fileName = file.name;
				if (fileName === "metadata.json" || fileName === "index.json") {
					metadataFile = file;
					console.log("Found metadata file:", file.webkitRelativePath);
					break;
				}
			}

			let metadata: any = null;
			if (metadataFile) {
				const metadataText = await metadataFile.text();
				console.log("Metadata content:", metadataText);
				metadata = JSON.parse(metadataText);
				console.log("Parsed metadata:", metadata);
			} else {
				console.log("No metadata.json or index.json found in folder");
			}

			let gameFile: string | null = null;
			let gameType: "flash" | "html5" = "html5";

			for (let i = 0; i < files.length; i++) {
				const file = files[i];
				if (file.name.endsWith(".swf")) {
					gameFile = file.name;
					gameType = "flash";
					console.log("Found Flash game:", file.webkitRelativePath);
					break;
				}
				if (file.name === "index.html") {
					gameFile = file.name;
					gameType = "html5";
					console.log("Found HTML5 game:", file.webkitRelativePath);
					break;
				}
			}

			if (!gameFile) {
				alert("No valid game file found in folder (looking for .swf or index.html)");
				return;
			}

			let thumbnailUrl = metadata?.thumbnail;
			if (!thumbnailUrl) {
				for (let i = 0; i < files.length; i++) {
					const file = files[i];
					const fileName = file.name.toLowerCase();
					if (fileName === "index.png" || fileName === "icon.png" || fileName === "thumbnail.png") {
						console.log("Found thumbnail image:", file.webkitRelativePath);
						const reader = new FileReader();
						thumbnailUrl = await new Promise<string>(resolve => {
							reader.onload = () => resolve(reader.result as string);
							reader.readAsDataURL(file);
						});
						break;
					}
				}
			}

			setUploadModal({
				files,
				title: metadata?.title || folderName,
				author: metadata?.author || "",
				version: metadata?.version || "1.0",
				description: metadata?.description || "",
				tags: metadata?.tags ? (Array.isArray(metadata.tags) ? metadata.tags.join(", ") : metadata.tags) : "",
				type: gameType,
				gameFile,
				thumbnail: thumbnailUrl,
			});
		} catch (err) {
			console.error("Failed to process folder:", err);
			alert("Failed to process folder");
		}
	};

	const handleZipUpload = async (zipFile: File) => {
		try {
			const JSZip = (await import("jszip")).default;
			const zip = await JSZip.loadAsync(zipFile);

			console.log("Files in ZIP:");
			const allFiles: string[] = [];
			zip.forEach((relativePath, file) => {
				console.log(`  ${file.dir ? "[DIR]" : "[FILE]"} ${relativePath}`);
				if (!file.dir) {
					allFiles.push(relativePath);
				}
			});

			let metadataFile = null;
			for (const filePath of allFiles) {
				const fileName = filePath.split("/").pop() || "";
				if (fileName === "metadata.json" || fileName === "index.json") {
					metadataFile = zip.file(filePath);
					break;
				}
			}

			let metadata: any = null;
			if (metadataFile) {
				console.log("Found metadata file:", metadataFile.name);
				const metadataText = await metadataFile.async("text");
				console.log("Metadata content:", metadataText);
				metadata = JSON.parse(metadataText);
				console.log("Parsed metadata:", metadata);
			} else {
				console.log("No metadata.json or index.json found in ZIP");
			}

			let gameFile: string | null = null;
			let gameType: "flash" | "html5" = "html5";

			for (const filePath of allFiles) {
				const fileName = filePath.split("/").pop() || "";
				if (filePath.endsWith(".swf")) {
					gameFile = fileName;
					gameType = "flash";
					console.log("Found Flash game:", filePath);
					break;
				}
				if (fileName === "index.html") {
					gameFile = fileName;
					gameType = "html5";
					console.log("Found HTML5 game:", filePath);
					break;
				}
			}

			if (!gameFile) {
				alert("No valid game file found in ZIP (looking for .swf or index.html)");
				return;
			}

			let thumbnailUrl = metadata?.thumbnail;
			if (!thumbnailUrl) {
				for (const filePath of allFiles) {
					const fileName = filePath.split("/").pop()?.toLowerCase() || "";
					if (fileName === "index.png" || fileName === "icon.png" || fileName === "thumbnail.png") {
						const thumbnailFile = zip.file(filePath);
						if (thumbnailFile) {
							const thumbnailData = await thumbnailFile.async("base64");
							thumbnailUrl = `data:image/png;base64,${thumbnailData}`;
							console.log("Found thumbnail image:", fileName);
							break;
						}
					}
				}
			}

			setUploadModal({
				file: zipFile,
				title: metadata?.title || zipFile.name.replace(".zip", ""),
				author: metadata?.author || "",
				version: metadata?.version || "1.0",
				description: metadata?.description || "",
				tags: metadata?.tags ? (Array.isArray(metadata.tags) ? metadata.tags.join(", ") : metadata.tags) : "",
				type: gameType,
				gameFile,
				thumbnail: thumbnailUrl,
			});
		} catch (err) {
			console.error("Failed to process ZIP file:", err);
			alert("Failed to process ZIP file");
		}
	};

	const allTags = useMemo(() => Array.from(new Set(games.flatMap(game => game.tags || []))).sort((a, b) => a.localeCompare(b)), [games]);

	const recentInstalled = useMemo(() => {
		const byId = new Map(games.map(g => [g.id, g]));
		const out: Game[] = [];
		for (const p of plays) {
			const g = byId.get(p.id);
			if (g) out.push(g);
			if (out.length >= 4) break;
		}
		return out;
	}, [games, plays]);

	const heroGame = useMemo(() => recentInstalled[0] ?? games.find(g => g.isFavorite) ?? games[0] ?? null, [recentInstalled, games]);

	const displayedGames = useMemo(() => {
		const q = searchQuery.trim().toLowerCase();
		const filtered = games.filter(game => {
			if (activeTab === "favorites" && !game.isFavorite) return false;
			if (engineFilter !== "all" && game.type !== engineFilter) return false;
			if (selectedTag !== "all" && !game.tags?.includes(selectedTag)) return false;
			if (q) {
				const hay = `${game.title} ${game.author || ""} ${game.description || ""} ${(game.tags || []).join(" ")} ${game.type}`.toLowerCase();
				if (!hay.includes(q)) return false;
			}
			return true;
		});
		return [...filtered].sort((a, b) => {
			if (sortBy === "alpha") return a.title.localeCompare(b.title);
			const pa = playMap.get(a.id);
			const pb = playMap.get(b.id);
			if (sortBy === "plays") {
				const diff = (pb?.count ?? 0) - (pa?.count ?? 0);
				if (diff !== 0) return diff;
			} else {
				const diff = (pb?.lastAt ?? 0) - (pa?.lastAt ?? 0);
				if (diff !== 0) return diff;
			}
			if (Boolean(b.isFavorite) !== Boolean(a.isFavorite)) return b.isFavorite ? 1 : -1;
			return a.title.localeCompare(b.title);
		});
	}, [games, activeTab, engineFilter, selectedTag, searchQuery, sortBy, playMap]);

	const inspectedGame = useMemo(() => {
		if (inspectedId) {
			const found = games.find(g => g.id === inspectedId);
			if (found) return found;
		}
		return displayedGames[0] ?? heroGame ?? null;
	}, [inspectedId, games, displayedGames, heroGame]);

	useEffect(() => {
		if (!confirmDeleteId) return;
		const timer = window.setTimeout(() => setConfirmDeleteId(null), 3500);
		return () => window.clearTimeout(timer);
	}, [confirmDeleteId]);

	const favCount = useMemo(() => games.filter(g => g.isFavorite).length, [games]);
	const hasActiveFilters = Boolean(searchQuery.trim()) || selectedTag !== "all" || engineFilter !== "all";
	const showHero = activeTab === "all" && !hasActiveFilters && !loading && !!heroGame;
	const showRecentShelf = showHero && recentInstalled.length >= 2;

	const openEditFor = (game: Game) => {
		setEditModal({
			game,
			title: game.title,
			thumbnail: game.thumbnail,
			author: game.author || "",
			version: game.version || "1.0",
			description: game.description || "",
			tags: game.tags?.join(", ") || "",
		});
	};

	const copyGameId = (folderName: string) => {
		void navigator.clipboard.writeText(folderName);
		setCopiedId(folderName);
		window.setTimeout(() => setCopiedId(prev => (prev === folderName ? null : prev)), 2000);
	};

	const inspectGame = (game: Game, openDrawer = false) => {
		setInspectedId(game.id);
		setConfirmDeleteId(null);
		setInspectorOpen(true);
		if (openDrawer) setMobileInspectorOpen(true);
	};

	const renderInspectorBody = (game: Game, onClose: () => void) => {
		const stats = playMap.get(game.id);
		const isConfirming = confirmDeleteId === game.id;
		return (
			<div className="flex flex-col h-full min-h-0">
				{/* Inspector header */}
				<div className={`flex items-center justify-between gap-2 px-4 py-3 border-b shrink-0 ${dark ? "border-[#ffffff12]" : "border-[#00000014]"}`}>
					<HolyText as="span" className="text-xs font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Game Details" />
					<button ref={closeInspectorRef} {...closeInspectorAttrs} type="button" onClick={onClose} className={`flex items-center justify-center size-7 rounded-lg text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer duration-150 ${dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"}`}>
						<XMarkIcon className="size-4" />
					</button>
				</div>

				{/* Scrollable body */}
				<div className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-4">
					<div className={`relative aspect-video rounded-xl overflow-hidden bg-(--primary) shrink-0 border ${dark ? "border-[#ffffff16]" : "border-[#00000018]"}`}>
						{game.thumbnail ? (
							<img src={game.thumbnail} alt="" className="w-full h-full object-cover" />
						) : (
							<div className="flex items-center justify-center w-full h-full">
								<PlayIcon className="size-12 text-(--text-tertiary)" />
							</div>
						)}
						<div className="absolute top-2 left-2 flex items-center gap-1.5">
							{/* Engine type: a data value. */}
							<span className="px-2 py-0.5 rounded-md text-[11px] font-bold uppercase bg-black/70 text-white backdrop-blur-sm">{game.type === "html5" ? "HTML5" : "Flash"}</span>
							{game.version && (
								/* Game version: a data value. */
								<span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-black/70 text-white/85 backdrop-blur-sm">v{game.version}</span>
							)}
						</div>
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

					{/* Primary Actions */}
					<div className="flex items-center gap-2">
						<button
							type="button"
							onClick={() => {
								setMobileInspectorOpen(false);
								selectGame(game);
							}}
							className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
						>
							<PlayIcon className="size-4" />
							<HolyText text="Play Game" />
						</button>
						<button
							type="button"
							onClick={() => toggleFavorite(game)}
							className={`flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-lg text-sm font-semibold cursor-pointer duration-150 ${
								game.isFavorite ? "bg-amber-400/20 text-amber-400 hover:bg-amber-400/30" : dark ? "bg-[#ffffff10] text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#ffffff1a]" : "bg-[#00000010] text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#0000001a]"
							}`}
						>
							{game.isFavorite ? <StarIcon className="size-4.5" /> : <StarOutlineIcon className="size-4.5 stroke-2" />}
						</button>
					</div>

					{/* Description */}
					{game.description ? <p className="text-xs leading-relaxed text-(--text-secondary) whitespace-pre-wrap">{game.description}</p> : <HolyText as="p" className="text-xs italic text-(--text-tertiary)" text="No description added yet." />}

					{/* Stats */}
					<div className="grid grid-cols-2 gap-2">
						<div className={`p-2.5 rounded-lg border ${dark ? "bg-[#ffffff08] border-[#ffffff14]" : "bg-[#0000000a] border-[#00000014]"}`}>
							<HolyText as="div" className="text-[11px] font-medium text-(--text-tertiary)" text="Sessions" />
							{/* Play count: a data value. */}
							<div className="mt-0.5 text-sm font-bold text-(--text-primary)">{stats?.count ?? 0}</div>
						</div>
						<div className={`p-2.5 rounded-lg border ${dark ? "bg-[#ffffff08] border-[#ffffff14]" : "bg-[#0000000a] border-[#00000014]"}`}>
							<HolyText as="div" className="text-[11px] font-medium text-(--text-tertiary)" text="Last Played" />
							{/* Relative timestamp: a data value. */}
							<div className="mt-0.5 text-sm font-bold text-(--text-primary) truncate">{formatLastPlayed(stats?.lastAt)}</div>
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

					{/* Metadata */}
					<div className={`mt-auto pt-3 border-t flex flex-col gap-1.5 text-xs text-(--text-tertiary) ${dark ? "border-[#ffffff12]" : "border-[#00000014]"}`}>
						<div className="flex items-center justify-between gap-2">
							<HolyText text="Game ID" />
							<button type="button" onClick={() => copyGameId(game.folderName)} className="flex items-center gap-1 font-mono text-[11px] text-(--text-secondary) hover:text-(--text-primary) cursor-pointer truncate max-w-[65%]">
								<span className="truncate">{copiedId === game.folderName ? <HolyText text="Copied!" /> : game.folderName}</span>
								<ClipboardIcon className="size-3.5 shrink-0" />
							</button>
						</div>
						{isBaseGame(game) && (
							<div className="flex items-center justify-between gap-2">
								<HolyText text="Storage" />
								<HolyText className="text-(--text-secondary)" text={game.cached ? "Downloaded" : "Downloads on play"} />
							</div>
						)}
						{game.createdAt && (
							<div className="flex items-center justify-between gap-2">
								<HolyText text="Added" />
								<span className="text-(--text-secondary)">{new Date(game.createdAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}</span>
							</div>
						)}
					</div>
				</div>

				{/* Footer Edit / Delete */}
				<div className={`flex items-center gap-2 px-4 py-3 border-t shrink-0 ${dark ? "border-[#ffffff12]" : "border-[#00000014]"}`}>
					<button
						type="button"
						onClick={() => openEditFor(game)}
						className={`flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff10] hover:bg-[#ffffff1c] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001c] text-(--text-primary)"}`}
					>
						<PencilIcon className="size-3.5" />
						<HolyText text="Edit" />
					</button>
					{(!isBaseGame(game) || game.cached) && (
						<button
							type="button"
							disabled={deleting}
							onClick={() => {
								if (deleting) return;
								if (!isConfirming) {
									setConfirmDeleteId(game.id);
								} else {
									void deleteGame(game, true);
								}
							}}
							className={`flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 disabled:opacity-50 ${
								isConfirming ? "bg-red-500 text-white hover:bg-red-600" : dark ? "bg-red-500/15 hover:bg-red-500/25 text-red-400" : "bg-red-500/15 hover:bg-red-500/25 text-red-600"
							}`}
						>
							<TrashIcon className="size-3.5" />
							<HolyText text={isConfirming ? "Confirm?" : isBaseGame(game) ? "Remove download" : "Delete"} />
						</button>
					)}
				</div>
			</div>
		);
	};

	const tabBtn = (on: boolean) =>
		`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 whitespace-nowrap ${
			on ? "bg-(--accent) text-white" : dark ? "bg-[#ffffff0e] hover:bg-[#ffffff18] text-(--text-secondary) hover:text-(--text-primary)" : "bg-[#0000000e] hover:bg-[#00000018] text-(--text-secondary) hover:text-(--text-primary)"
		}`;

	const installedTitles = useMemo(() => new Set(games.map(g => g.title)), [games]);

	const playInstalledByTitle = async (title: string) => {
		let match = games.find(g => g.title === title);
		if (!match) {
			await refreshInstalledGames();
			const fresh = useInstalledGames.getState().games.find(g => g.title === title);
			if (fresh) match = { ...fresh, isFavorite: favorites.includes(fresh.folderName) };
		}
		if (match) selectGame(match);
	};

	const headerBar = (
		<div className="flex flex-wrap items-center justify-between gap-3">
			<div className="flex flex-wrap items-center gap-3">
				<HolyText as="h1" className="text-3xl font-bold text-(--text-primary)" text="Games" />
				<div className="flex items-center gap-1.5">
					<button type="button" className={tabBtn(activeTab === "all")} onClick={() => setActiveTab("all")}>
						<HolyText text="All Games" />
						{games.length > 0 && <span className={`px-1.5 py-0.5 rounded-md text-[11px] leading-none ${activeTab === "all" ? "bg-white/20 text-white" : dark ? "bg-[#ffffff12] text-(--text-tertiary)" : "bg-[#00000012] text-(--text-tertiary)"}`}>{games.length}</span>}
					</button>
					<button type="button" className={tabBtn(activeTab === "favorites")} onClick={() => setActiveTab("favorites")}>
						<StarIcon className="size-3.5" />
						<HolyText text="Favorites" />
						{favCount > 0 && <span className={`px-1.5 py-0.5 rounded-md text-[11px] leading-none ${activeTab === "favorites" ? "bg-white/20 text-white" : dark ? "bg-[#ffffff12] text-(--text-tertiary)" : "bg-[#00000012] text-(--text-tertiary)"}`}>{favCount}</span>}
					</button>
					<button type="button" className={tabBtn(activeTab === "download")} onClick={() => setActiveTab("download")}>
						<ArrowDownTrayIcon className="size-3.5" />
						<HolyText text="Download" />
					</button>
				</div>
			</div>

			<div className="flex items-center gap-2">
				{activeTab !== "download" && (
					<button type="button" onClick={() => setShowUploadTypeModal(true)} className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150">
						<PlusIcon className="size-4 stroke-1 stroke-current" />
						<HolyText text="Add Game" />
					</button>
				)}
				{(activeTab === "download" || inspectedGame) && (
					<button
						ref={inspectorToggleRef}
						{...inspectorToggleAttrs}
						type="button"
						onClick={e => {
							const frameWidth = e.currentTarget.closest("[data-tab-frame]")?.clientWidth ?? window.innerWidth;
							if (frameWidth < 1024) setMobileInspectorOpen(v => !v);
							else setInspectorOpen(v => !v);
						}}
						className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
							inspectorOpen ? "bg-(--accent)/15 text-(--accent)" : dark ? "bg-[#ffffff10] hover:bg-[#ffffff1a] text-(--text-secondary) hover:text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001a] text-(--text-secondary) hover:text-(--text-primary)"
						}`}
					>
						<InformationCircleIcon className="size-4" />
						<span className="hidden @tab-sm/tab:inline">
							<HolyText text="Details" />
						</span>
					</button>
				)}
			</div>
		</div>
	);

	return (
		<div className={`flex flex-col size-full min-h-0 overflow-hidden ${selectedGame ? "p-4 gap-4" : ""} ${className || ""}`}>
			{!selectedGame ? (
				activeTab === "download" ? (
					<GameInstaller
						header={headerBar}
						inspectorOpen={inspectorOpen}
						onInspectorOpenChange={setInspectorOpen}
						mobileInspectorOpen={mobileInspectorOpen}
						onMobileInspectorOpenChange={setMobileInspectorOpen}
						installedTitles={installedTitles}
						onComplete={() => void refreshInstalledGames()}
						onPlayInstalled={title => void playInstalledByTitle(title)}
					/>
				) : (
					<div className="relative flex flex-1 min-h-0 size-full overflow-hidden">
						{/* Main Arcade Pane */}
						<div className="flex-1 min-w-0 min-h-0 overflow-y-auto p-4 @tab-sm/tab:p-6 pb-24">
							<div className="flex flex-col gap-5 max-w-6xl mx-auto">
								{/* Top Bar */}
								<div className="flex flex-col gap-3">
									{headerBar}

									{/* Search + Engine + Sort Toolbar */}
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
											<GameSortDropdown value={sortBy} dark={dark} onChange={setSortBy} />
										</div>
									</div>
								</div>

								{loading ? (
									<div className="flex flex-col items-center justify-center py-24 gap-4">
										<div className="size-11 border-4 border-(--accent) border-t-transparent rounded-full animate-spin" />
										<HolyText className="text-sm font-semibold text-(--text-secondary)" text="Loading games..." />
									</div>
								) : (
									<>
										{/* Arcade Hero Spotlight */}
										{showHero && heroGame && (
											<div className={`relative rounded-xl overflow-hidden border ${dark ? "bg-(--tertiary) border-[#ffffff1a]" : "bg-(--tertiary)/40 border-[#0000001a]"}`}>
												{heroGame.thumbnail && <img src={heroGame.thumbnail} alt="" aria-hidden="true" className="absolute inset-0 w-full h-full object-cover scale-105 blur-md opacity-35 pointer-events-none select-none" />}
												<div aria-hidden="true" className={`absolute inset-0 pointer-events-none ${dark ? "bg-gradient-to-r from-(--primary)/95 via-(--primary)/80 to-(--primary)/40" : "bg-gradient-to-r from-(--secondary)/95 via-(--secondary)/85 to-(--secondary)/50"}`} />
												<div className="relative z-10 p-5 @tab-sm/tab:p-6 flex flex-col @tab-sm/tab:flex-row @tab-sm/tab:items-center justify-between gap-5">
													<div className="flex flex-col gap-2 min-w-0 max-w-xl">
														<div className="flex flex-wrap items-center gap-2 text-xs">
															<span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-bold bg-(--accent)/20 text-(--accent)">
																{playMap.has(heroGame.id) ? <ClockIcon className="size-3.5" /> : <SparklesIcon className="size-3.5" />}
																<HolyText text={playMap.has(heroGame.id) ? "Jump Back In" : "Featured"} />
															</span>
															<span className={`px-2 py-0.5 rounded-md font-semibold uppercase ${dark ? "bg-[#ffffff14] text-(--text-secondary)" : "bg-[#00000012] text-(--text-secondary)"}`}>{heroGame.type === "html5" ? "HTML5" : "Flash"}</span>
															{playMap.get(heroGame.id) && (
																<span className="text-(--text-secondary)">
																	{formatLastPlayed(playMap.get(heroGame.id)?.lastAt)} · {playMap.get(heroGame.id)?.count} <HolyText text={playMap.get(heroGame.id)?.count === 1 ? "play" : "plays"} />
																</span>
															)}
														</div>
														<h2 className="text-2xl @tab-sm/tab:text-3xl font-bold tracking-tight text-(--text-primary) truncate">{heroGame.title}</h2>
														{heroGame.description ? (
															<p className="text-xs @tab-sm/tab:text-sm text-(--text-secondary) line-clamp-2 leading-relaxed">{heroGame.description}</p>
														) : heroGame.author ? (
															<p className="text-xs @tab-sm/tab:text-sm text-(--text-secondary)">
																<HolyText text="by" /> {heroGame.author}
															</p>
														) : null}
														<div className="flex flex-wrap items-center gap-2 pt-1.5">
															<button type="button" onClick={() => selectGame(heroGame)} className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150">
																<PlayIcon className="size-4" />
																<HolyText text="Play Now" />
															</button>
															<button
																type="button"
																onClick={() => toggleFavorite(heroGame)}
																className={`flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-semibold cursor-pointer duration-150 ${
																	heroGame.isFavorite ? "bg-amber-400/20 text-amber-400 hover:bg-amber-400/30" : dark ? "bg-[#ffffff14] hover:bg-[#ffffff20] text-(--text-primary)" : "bg-[#00000014] hover:bg-[#00000020] text-(--text-primary)"
																}`}
															>
																{heroGame.isFavorite ? <StarIcon className="size-4" /> : <StarOutlineIcon className="size-4 stroke-2" />}
																<HolyText text={heroGame.isFavorite ? "Favorited" : "Favorite"} />
															</button>
															<button
																type="button"
																onClick={() => inspectGame(heroGame, true)}
																className={`flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-semibold cursor-pointer duration-150 ${
																	dark ? "bg-[#ffffff10] hover:bg-[#ffffff1c] text-(--text-secondary) hover:text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001c] text-(--text-secondary) hover:text-(--text-primary)"
																}`}
															>
																<InformationCircleIcon className="size-4" />
																<HolyText text="Details" />
															</button>
														</div>
													</div>
													{heroGame.thumbnail && (
														<div className="hidden @tab-md/tab:block w-56 aspect-video rounded-xl overflow-hidden shrink-0 shadow-xl border border-white/20">
															<img src={heroGame.thumbnail} alt="" className="w-full h-full object-cover" />
														</div>
													)}
												</div>
											</div>
										)}

										{/* Recently Played Shelf */}
										{showRecentShelf && (
											<div className="flex flex-col gap-2">
												<HolyText as="h2" className="text-xs font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Recently Played" />
												<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-xl/tab:grid-cols-4 gap-2.5">
													{recentInstalled.map(game => {
														const st = playMap.get(game.id);
														return (
															<div
																key={game.id}
																onClick={() => selectGame(game)}
																onContextMenu={e => {
																	e.preventDefault();
																	setCardMenu({ game, x: e.clientX, y: e.clientY, align: "start" });
																}}
																className={`group flex items-center gap-2.5 p-2 rounded-xl cursor-pointer duration-150 border ${
																	dark ? "bg-[#ffffff07] hover:bg-[#ffffff10] border-[#ffffff18] hover:border-[#ffffff2e]" : "bg-[#00000008] hover:bg-[#00000012] border-[#00000018] hover:border-[#0000002e]"
																}`}
															>
																<div className="relative w-16 aspect-video rounded-lg overflow-hidden bg-(--primary) shrink-0">
																	{game.thumbnail ? (
																		<img src={game.thumbnail} alt="" className="w-full h-full object-cover" />
																	) : (
																		<div className="flex items-center justify-center w-full h-full">
																			<PlayIcon className="size-5 text-(--text-tertiary)" />
																		</div>
																	)}
																	<div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center duration-150">
																		<PlayIcon className="size-4 text-white" />
																	</div>
																</div>
																<div className="min-w-0 flex-1">
																	<div className="text-xs font-bold text-(--text-primary) truncate">{game.title}</div>
																	<div className="text-[11px] text-(--text-tertiary) truncate">{formatLastPlayed(st?.lastAt)}</div>
																</div>
																<button
																	type="button"
																	onClick={e => {
																		e.stopPropagation();
																		inspectGame(game, true);
																	}}
																	className={`shrink-0 p-1.5 rounded-lg text-(--text-tertiary) hover:text-(--text-primary) opacity-0 group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer duration-150 ${dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"}`}
																>
																	<InformationCircleIcon className="size-4" />
																</button>
															</div>
														);
													})}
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

										{/* Poster-First Game Grid */}
										{displayedGames.length > 0 ? (
											<div className={`grid gap-3.5 ${inspectorOpen ? "grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-xl/tab:grid-cols-3 @tab-2xl/tab:grid-cols-4" : "grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-md/tab:grid-cols-3 @tab-xl/tab:grid-cols-4 @tab-2xl/tab:grid-cols-5"}`}>
												{displayedGames.map(game => {
													const isInspected = inspectedGame?.id === game.id && inspectorOpen;
													const stats = playMap.get(game.id);
													return (
														<div
															key={game.id}
															onClick={e => inspectGame(game, (e.currentTarget.closest("[data-tab-frame]")?.clientWidth ?? window.innerWidth) < 1024)}
															onDoubleClick={() => selectGame(game)}
															onContextMenu={e => {
																e.preventDefault();
																setCardMenu({ game, x: e.clientX, y: e.clientY, align: "start" });
															}}
															className={`group flex flex-col rounded-xl overflow-hidden cursor-pointer duration-150 border ${
																isInspected ? "bg-(--accent)/10 border-(--accent) ring-1 ring-(--accent)" : dark ? "bg-[#ffffff08] hover:bg-[#ffffff10] border-[#ffffff1a] hover:border-[#ffffff32]" : "bg-[#00000008] hover:bg-[#00000010] border-[#0000001a] hover:border-[#00000032]"
															}`}
														>
															<div className="relative aspect-video bg-(--primary) overflow-hidden shrink-0">
																{game.thumbnail ? (
																	<img src={game.thumbnail} alt="" className="w-full h-full object-cover group-hover:scale-[1.03] duration-200" />
																) : (
																	<div className="flex items-center justify-center w-full h-full">
																		<PlayIcon className="size-10 text-(--text-tertiary)" />
																	</div>
																)}
																{/* Engine badge */}
																<span className="absolute top-2 left-2 px-1.5 py-0.5 rounded-md text-[11px] font-bold uppercase leading-none bg-black/70 text-white backdrop-blur-sm z-10">{game.type === "html5" ? "HTML5" : "Flash"}</span>
																{/* Quick Favorite + Options menu */}
																<div className="absolute top-2 right-2 z-20 flex items-center gap-1">
																	<button
																		type="button"
																		onClick={e => {
																			e.stopPropagation();
																			toggleFavorite(game);
																		}}
																		className={`flex items-center justify-center size-7 rounded-lg backdrop-blur-sm cursor-pointer duration-150 ${
																			game.isFavorite ? "bg-black/75 text-amber-400" : "bg-black/65 text-white/80 hover:text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
																		}`}
																	>
																		{game.isFavorite ? <StarIcon className="size-3.5" /> : <StarOutlineIcon className="size-3.5 stroke-2" />}
																	</button>
																	<GameCardOptionsButton active={cardMenu?.game.id === game.id} onOpen={rect => setCardMenu({ game, x: rect.right, y: rect.bottom + 6, align: "end" })} />
																</div>
																{/* Hover Play overlay */}
																<div className="absolute inset-0 bg-black/45 opacity-0 group-hover:opacity-100 flex items-center justify-center duration-150 z-10">
																	<button
																		type="button"
																		onClick={e => {
																			e.stopPropagation();
																			selectGame(game);
																		}}
																		className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white shadow-lg hover:brightness-110 cursor-pointer duration-150"
																	>
																		<PlayIcon className="size-3.5" />
																		<HolyText text="Play" />
																	</button>
																</div>
															</div>
															<div className="p-3 flex flex-col gap-0.5 min-w-0">
																<h3 className="text-sm font-bold text-(--text-primary) truncate">{game.title}</h3>
																<div className="flex items-center justify-between gap-2 text-xs text-(--text-tertiary)">
																	<span className="truncate">{game.author || game.tags?.[0] || (game.type === "html5" ? "HTML5" : "Flash")}</span>
																	{stats ? (
																		<span className="shrink-0 text-[11px]">{formatLastPlayed(stats.lastAt)}</span>
																	) : game.tags?.[0] && game.author ? (
																		<span className="shrink-0 px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-(--tertiary) text-(--text-tertiary)">{game.tags[0]}</span>
																	) : null}
																</div>
															</div>
														</div>
													);
												})}
											</div>
										) : (
											<div className={`flex flex-col items-center justify-center py-16 px-6 rounded-xl text-center gap-3 border ${dark ? "bg-[#ffffff06] border-[#ffffff16]" : "bg-[#00000008] border-[#00000016]"}`}>
												{hasActiveFilters ? (
													<>
														<MagnifyingGlassIcon className="size-10 text-(--text-tertiary)" />
														<div className="flex flex-col gap-1">
															<HolyText as="h2" className="text-lg font-bold text-(--text-primary)" text="No matching games" />
															<HolyText as="p" className="text-xs text-(--text-secondary)" text="Try clearing your search or switching filters." />
														</div>
														<button
															type="button"
															onClick={() => {
																setSearchQuery("");
																setSelectedTag("all");
																setEngineFilter("all");
															}}
															className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-(--accent) text-white cursor-pointer"
														>
															<HolyText text="Reset Filters" />
														</button>
													</>
												) : activeTab === "favorites" ? (
													<>
														<StarIcon className="size-10 text-(--text-tertiary)" />
														<div className="flex flex-col gap-1">
															<HolyText as="h2" className="text-lg font-bold text-(--text-primary)" text="No favorites yet" />
															<HolyText as="p" className="text-xs text-(--text-secondary)" text="Star games to keep them handy here." />
														</div>
													</>
												) : (
													<>
														<PlayIcon className="size-10 text-(--text-tertiary)" />
														<div className="flex flex-col gap-1">
															<HolyText as="h2" className="text-lg font-bold text-(--text-primary)" text="No games yet" />
															<HolyText as="p" className="text-xs text-(--text-secondary)" text="Add your own games or open the Download tab to install bundled games." />
														</div>
														<button type="button" onClick={() => setActiveTab("download")} className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white cursor-pointer">
															<HolyText text="Browse Downloads" />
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
						{cardMenu && (
							<ContextMenu
								align={cardMenu.align}
								position={{ x: cardMenu.x, y: cardMenu.y }}
								onClose={() => setCardMenu(null)}
								items={
									[
										{ title: <HolyText text="Play" />, icon: <PlayIcon className="size-4.5" />, onClick: () => selectGame(cardMenu.game) },
										{ title: <HolyText text="Details" />, icon: <InformationCircleIcon className="size-4.5" />, onClick: () => inspectGame(cardMenu.game, true) },
										{
											title: <HolyText text={cardMenu.game.isFavorite ? "Remove from favorites" : "Add to favorites"} />,
											icon: cardMenu.game.isFavorite ? <StarIcon className="size-4.5 text-amber-400" /> : <StarOutlineIcon className="size-4.5" />,
											onClick: () => toggleFavorite(cardMenu.game),
										},
										{ title: <HolyText text="Edit" />, icon: <PencilIcon className="size-4.5" />, onClick: () => openEditFor(cardMenu.game) },
										...(!isBaseGame(cardMenu.game) || cardMenu.game.cached
											? [
													{ title: "", icon: null, isSeparator: true, onClick: () => {} },
													{
														title: <HolyText text={isBaseGame(cardMenu.game) ? "Remove download" : "Delete"} className="text-red-400" />,
														icon: <TrashIcon className="size-4.5 text-red-400" />,
														onClick: () => void deleteGame(cardMenu.game),
													},
												]
											: []),
									] satisfies MenuItem[]
								}
							/>
						)}
					</div>
				)
			) : (
				<>
					<div className="flex flex-col @tab-lg/tab:flex-row gap-3 flex-1 min-h-0">
						<div className="flex-1 flex flex-col min-h-0">
							<GameStage
								containerRef={playerContainerRef}
								dark={dark}
								fullscreen={isFullscreen}
								ambientArtwork={ambientLetterbox ? selectedGame.thumbnail : undefined}
								barStart={
									<>
										<button
											type="button"
											ref={backGamesRef}
											{...backGamesAttrs}
											className={`flex shrink-0 items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-sm font-semibold text-(--text-primary) cursor-pointer duration-150 ${dark ? "hover:bg-[#ffffff18]" : "hover:bg-[#00000012]"}`}
											onClick={() => selectGame(null)}
										>
											<ArrowLeftIcon className="size-4" />
											<span className="hidden @tab-sm/tab:inline">
												<HolyText text="Games" />
											</span>
										</button>
										<div className="flex min-w-0 items-center gap-2">
											{/* The game's own title: a data value. */}
											<span className="min-w-0 truncate text-sm font-bold text-(--text-primary)">{selectedGame.title}</span>
											<span className={`hidden @tab-md/tab:inline-flex shrink-0 px-1.5 py-0.5 rounded-md text-[11px] font-semibold ${dark ? "bg-[#ffffff12] text-(--text-secondary)" : "bg-[#00000010] text-(--text-secondary)"}`}>
												<HolyText text={selectedGame.type === "html5" ? "HTML" : "Flash"} />
											</span>
											{savesReady && (
												<span className={`hidden @tab-lg/tab:inline-flex shrink-0 items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-mono tabular-nums ${dark ? "bg-[#ffffff10] text-(--text-tertiary)" : "bg-[#0000000d] text-(--text-tertiary)"}`}>
													<span aria-hidden="true" className="size-1.5 rounded-full bg-emerald-400" />
													{formatDuration(sessionSeconds)}
												</span>
											)}
										</div>
									</>
								}
								barEnd={
									<>
										<GameBarButton
											label={selectedGame.isFavorite ? "Remove from favorites" : "Add to favorites"}
											active={Boolean(selectedGame.isFavorite)}
											onClick={() => {
												const fav = selectedGame.isFavorite;
												toggleFavorite(selectedGame);
												setSelectedGame({ ...selectedGame, isFavorite: !fav });
											}}
											dark={dark}
										>
											{selectedGame.isFavorite ? <StarIcon className="size-4.5 text-yellow-400" /> : <StarOutlineIcon className="size-4.5" />}
										</GameBarButton>
										{selectedSaveInfo && selectedSaveInfo.status !== "signed-out" && (
											<GameBarButton
												label={
													selectedSaveInfo.status === "conflict"
														? "Cloud save conflict — click for details"
														: selectedSaveInfo.status === "syncing"
															? "Backing up cloud save…"
															: selectedSaveInfo.status === "error"
																? "Cloud save error — click for details"
																: "Cloud save synced — click for details"
												}
												shape="px-2 py-1.5 rounded-lg gap-1.5"
												onClick={() => {
													if (!isFullscreen) setDetailsCollapsed(false);
												}}
												dark={dark}
											>
												<span
													aria-hidden="true"
													className={`size-2 rounded-full shrink-0 ${
														selectedSaveInfo.status === "conflict"
															? "bg-amber-400 animate-pulse"
															: selectedSaveInfo.status === "error"
																? "bg-red-400"
																: selectedSaveInfo.status === "syncing"
																	? "bg-(--accent) animate-pulse"
																	: selectedSaveInfo.status === "synced"
																		? "bg-emerald-400"
																		: "bg-(--text-tertiary)"
													}`}
												/>
												<CloudIcon className="size-4 text-(--text-secondary)" />
											</GameBarButton>
										)}
										<GameBarButton label="Restart game" onClick={restartGame} dark={dark}>
											<ArrowPathIcon className="size-4.5" />
										</GameBarButton>
										<GameBarButton label="Take screenshot" onClick={captureGameScreenshot} dark={dark}>
											<CameraIcon className="size-4.5" />
										</GameBarButton>
										<GameBarPopover
											open={volumeMenuOpen}
											onClose={() => setVolumeMenuOpen(false)}
											dark={dark}
											widthClass="w-56"
											trigger={
												<GameBarButton
													label={isMuted ? "Volume (Muted — right-click to unmute)" : `Volume (${Math.round(effectiveVolume * 100)}% — right-click to mute)`}
													expanded={volumeMenuOpen}
													active={volumeMenuOpen || isMuted}
													shape="px-2 py-1.5 rounded-lg gap-1"
													onClick={() => {
														setDisplayMenuOpen(false);
														setVolumeMenuOpen(v => !v);
													}}
													onContextMenu={e => {
														e.preventDefault();
														toggleGameMute();
													}}
													dark={dark}
												>
													{isMuted || effectiveVolume <= 0 ? <SpeakerXMarkIcon className="size-4.5" /> : <SpeakerWaveIcon className="size-4.5" />}
													<span className="hidden @tab-sm/tab:inline text-[11px] font-mono tabular-nums text-(--text-secondary)">{Math.round(effectiveVolume * 100)}%</span>
												</GameBarButton>
											}
										>
											<div className="flex flex-col gap-2.5 text-xs">
												<div className="flex items-center justify-between gap-2">
													<span className="font-semibold text-(--text-primary)">
														<HolyText text="Game Audio" />
													</span>
													<button type="button" onClick={toggleGameMute} className="font-semibold text-(--accent) hover:underline cursor-pointer">
														<HolyText text={isMuted || effectiveVolume <= 0 ? "Unmute" : "Mute"} />
													</button>
												</div>
												<div className="flex items-center gap-2.5">
													<Slider inputRef={volSliderRef} inputProps={volSliderAttrs} min={0} max={100} value={Math.round(effectiveVolume * 100)} size="compact" className="flex-1" onChange={val => updateGameVolume(val / 100)} />
													<span className="w-8 text-right font-mono tabular-nums text-(--text-secondary)">{Math.round(effectiveVolume * 100)}%</span>
												</div>
											</div>
										</GameBarPopover>
										<GameBarPopover
											open={displayMenuOpen}
											onClose={() => setDisplayMenuOpen(false)}
											dark={dark}
											widthClass="w-60"
											trigger={
												<GameBarButton
													label="Display & quality settings"
													expanded={displayMenuOpen}
													active={displayMenuOpen}
													onClick={() => {
														setVolumeMenuOpen(false);
														setDisplayMenuOpen(v => !v);
													}}
													dark={dark}
												>
													<AdjustmentsHorizontalIcon className="size-4.5" />
												</GameBarButton>
											}
										>
											<div className="flex flex-col gap-3 text-xs">
												<div className="flex flex-col gap-1.5">
													<span className="font-semibold text-(--text-primary)">
														<HolyText text="Scaling" />
													</span>
													<SlidingPillGroup value={playerScale} className={`grid grid-cols-3 gap-0.5 p-0.5 rounded-lg ${dark ? "bg-[#ffffff10]" : "bg-[#00000010]"}`} thumbClassName="rounded-md bg-(--accent-opaque)">
														{(
															[
																{ id: "fit", label: "Fit" },
																{ id: "fill", label: "Fill" },
																{ id: "4:3", label: "4:3" },
															] as const
														).map(opt => (
															<button
																key={opt.id}
																type="button"
																data-pill-value={opt.id}
																onClick={() => {
																	setPlayerScale(opt.id);
																	writeLocal("gamesScale", opt.id);
																}}
																className={`relative z-10 px-2 py-1 rounded-md font-semibold cursor-pointer duration-150 ${playerScale === opt.id ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
															>
																<HolyText text={opt.label} />
															</button>
														))}
													</SlidingPillGroup>
												</div>
												{selectedGame.type === "flash" && (
													<div className="flex flex-col gap-1.5">
														<span className="font-semibold text-(--text-primary)">
															<HolyText text="Flash Quality" />
														</span>
														<SlidingPillGroup value={flashQuality} className={`grid grid-cols-4 gap-0.5 p-0.5 rounded-lg ${dark ? "bg-[#ffffff10]" : "bg-[#00000010]"}`} thumbClassName="rounded-md bg-(--accent-opaque)">
															{(
																[
																	{ id: "low", label: "Low" },
																	{ id: "medium", label: "Med" },
																	{ id: "high", label: "High" },
																	{ id: "best", label: "Best" },
																] as const
															).map(opt => (
																<button
																	key={opt.id}
																	type="button"
																	data-pill-value={opt.id}
																	onClick={() => {
																		setFlashQuality(opt.id);
																		writeLocal("gamesFlashQuality", opt.id);
																	}}
																	className={`relative z-10 px-1.5 py-1 rounded-md font-semibold cursor-pointer duration-150 ${flashQuality === opt.id ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
																>
																	<HolyText text={opt.label} />
																</button>
															))}
														</SlidingPillGroup>
													</div>
												)}
												<div className={`flex flex-col gap-2 pt-2 border-t ${dark ? "border-[#ffffff14]" : "border-[#00000014]"}`}>
													<label className="flex items-center justify-between gap-2 cursor-pointer">
														<span className="font-medium text-(--text-secondary)">
															<HolyText text="Crisp pixel rendering" />
														</span>
														<input
															type="checkbox"
															checked={crispPixels}
															onChange={e => {
																setCrispPixels(e.target.checked);
																writeLocal("gamesCrispPixels", e.target.checked ? "1" : "0");
															}}
															className="accent-(--accent) cursor-pointer"
														/>
													</label>
													<label className="flex items-center justify-between gap-2 cursor-pointer">
														<span className="font-medium text-(--text-secondary)">
															<HolyText text="Ambient letterbox glow" />
														</span>
														<input
															type="checkbox"
															checked={ambientLetterbox}
															onChange={e => {
																setAmbientLetterbox(e.target.checked);
																writeLocal("gamesAmbientLetterbox", e.target.checked ? "1" : "0");
															}}
															className="accent-(--accent) cursor-pointer"
														/>
													</label>
												</div>
											</div>
										</GameBarPopover>
										<GameBarButton label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"} onClick={() => void toggleGameFullscreen()} dark={dark}>
											{isFullscreen ? <ArrowsPointingInIcon className="size-4.5" /> : <ArrowsPointingOutIcon className="size-4.5" />}
										</GameBarButton>
										{!isFullscreen && (
											<GameBarButton label={detailsCollapsed ? "Show game inspector" : "Hide game inspector"} active={!detailsCollapsed} onClick={() => setDetailsCollapsed(v => !v)} dark={dark}>
												{detailsCollapsed ? <ChevronLeftIcon className="size-4.5" /> : <ChevronRightIcon className="size-4.5" />}
											</GameBarButton>
										)}
									</>
								}
								overlay={
									<>
										{stageToast && (
											<div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 z-30 px-3.5 py-1.5 rounded-full bg-black/80 text-white text-xs font-semibold backdrop-blur-md border border-white/15 shadow-lg">
												<HolyText text={stageToast} />
											</div>
										)}
										{selectedSaveInfo?.status === "conflict" && (
											<div className={`absolute bottom-3 inset-x-3 z-30 flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl backdrop-blur-md shadow-xl border border-amber-400/60 text-xs ${dark ? "bg-(--secondary)/95" : "bg-(--secondary)/96"}`}>
												<div className="flex items-center gap-2 min-w-0">
													<ExclamationTriangleIcon className="size-4.5 shrink-0 text-amber-400" />
													<HolyText className="font-semibold text-(--text-primary)" text="Cloud save conflict — this device and your account differ." />
												</div>
												<div className="flex items-center gap-1.5 shrink-0">
													<button
														type="button"
														disabled={conflictBusy}
														onClick={async () => {
															setConflictBusy(true);
															try {
																await restoreCloudSave();
																showStageToast("Restored cloud save");
															} finally {
																setConflictBusy(false);
															}
														}}
														className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-(--accent-opaque) text-white font-semibold hover:brightness-110 disabled:opacity-50 cursor-pointer duration-150"
													>
														<CloudArrowDownIcon className="size-3.5" />
														<HolyText text="Use cloud save" />
													</button>
													<button
														type="button"
														disabled={conflictBusy}
														onClick={async () => {
															setConflictBusy(true);
															try {
																await syncGame(selectedGame, "upload");
																showStageToast("Kept local save");
															} finally {
																setConflictBusy(false);
															}
														}}
														className={`flex items-center gap-1 px-2.5 py-1.5 rounded-lg font-semibold disabled:opacity-50 cursor-pointer duration-150 ${dark ? "bg-[#ffffff14] hover:bg-[#ffffff20] text-(--text-primary)" : "bg-[#00000012] hover:bg-[#0000001c] text-(--text-primary)"}`}
													>
														<CloudArrowUpIcon className="size-3.5" />
														<HolyText text="Keep this device's" />
													</button>
												</div>
											</div>
										)}
									</>
								}
							>
								{!savesReady || (selectedGame.type === "flash" && !swf) ? (
									<div className="absolute inset-0 flex items-center justify-center bg-(--primary) overflow-hidden">
										{selectedGame.thumbnail && <img src={selectedGame.thumbnail} alt="" aria-hidden="true" className="absolute inset-0 size-full object-cover scale-110 blur-2xl opacity-30 pointer-events-none select-none" />}
										<div className="relative z-10 flex flex-col items-center gap-3 px-6 text-center">
											{selectedGame.thumbnail ? <img src={selectedGame.thumbnail} alt="" className="size-16 rounded-2xl object-cover shadow-xl ring-1 ring-white/20" /> : <div className="size-12 border-4 border-(--accent) border-t-transparent rounded-full animate-spin" />}
											<div className="flex flex-col items-center gap-1">
												<span className="text-base font-bold text-(--text-primary)">{selectedGame.title}</span>
												{swfError ? (
													<span className="text-xs font-medium text-red-400 max-w-xs">{swfError}</span>
												) : (
													<HolyText className="text-xs font-medium text-(--text-secondary)" text={!savesReady ? "Syncing cloud saves…" : selectedGame.cached === false ? "Downloading game for offline play…" : "Loading Flash game…"} />
												)}
											</div>
											{swfError ? (
												<button type="button" onClick={() => setSwfRetryNonce(n => n + 1)} className="px-4 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150">
													<HolyText text="Retry" />
												</button>
											) : (
												<div className="w-44 h-1.5 rounded-full bg-(--text-primary)/15 overflow-hidden">
													{swfProgress !== null ? <div className="h-full rounded-full bg-(--accent) transition-[width] duration-150" style={{ width: `${Math.max(8, Math.min(100, swfProgress))}%` }} /> : <div className="h-full w-1/2 rounded-full bg-(--accent) animate-pulse" />}
												</div>
											)}
										</div>
									</div>
								) : (
									<div className={playerScale === "4:3" ? "relative h-full max-w-full aspect-[4/3] bg-black shadow-2xl" : "relative w-full h-full"}>
										{selectedGame.type === "flash" ? (
											<RufflePlayer
												key={`swf-${selectedGame.id}-${reloadKey}`}
												data={swf ?? undefined}
												swfFileName={flashSwfFileName(selectedGame.title)}
												className="w-full h-full"
												autoplay={true}
												quality={flashQuality}
												scale={playerScale === "fill" ? "exactFit" : "showAll"}
												backgroundColor="#000000"
												volume={effectiveVolume}
												crispPixels={crispPixels}
												title={selectedGame.title}
												artwork={selectedGame.thumbnail}
												onPlayerReady={player => {
													rufflePlayerRef.current = player;
												}}
											/>
										) : (
											<HTMLPlayer
												key={`html-${selectedGame.id}-${reloadKey}`}
												folderPath={selectedGame.folderPath}
												gameFile="index.html"
												className="w-full h-full"
												muted={isMuted}
												volume={effectiveVolume}
												crispPixels={crispPixels}
												title={selectedGame.title}
												artwork={selectedGame.thumbnail}
												frameRef={htmlFrameRef}
											/>
										)}
									</div>
								)}
							</GameStage>
						</div>

						<SlidePanel open={!detailsCollapsed && !isFullscreen} side="right" unmountOnClose={false} stackBelowLg collapsedClassName="-mt-3 @tab-lg/tab:mt-0 @tab-lg/tab:-ml-3">
							<div id="game-details-panel" className={`w-full @tab-lg/tab:w-80 @tab-xl/tab:w-88 shrink-0 h-full p-4 flex flex-col gap-3.5 rounded-xl overflow-y-auto ${brightness === "dark" ? "bg-[#ffffff08] border border-[#ffffff10]" : "bg-[#00000008] border border-[#00000010]"}`}>
								<div className="flex items-center justify-between gap-2">
									<HolyText as="span" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" text="Game Inspector" />
									<button type="button" ref={closeInspectorRef} {...closeInspectorAttrs} onClick={() => setDetailsCollapsed(true)} className={`p-1 rounded-lg text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150 ${dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"}`}>
										<XMarkIcon className="size-4" />
									</button>
								</div>

								{selectedGame.thumbnail && (
									<div className="relative aspect-video rounded-xl overflow-hidden shrink-0">
										<img src={selectedGame.thumbnail} alt={selectedGame.title} className="w-full h-full object-cover" />
										<div className="absolute bottom-2 left-2 flex items-center gap-1.5">
											{selectedGame.version && <span className="px-2 py-0.5 rounded-md bg-black/65 backdrop-blur-xs text-white text-[11px] font-semibold">v{selectedGame.version}</span>}
											<span className="px-2 py-0.5 rounded-md bg-black/65 backdrop-blur-xs text-white text-[11px] font-semibold capitalize">
												<HolyText text={selectedGame.type === "html5" ? "HTML" : selectedGame.type} />
											</span>
										</div>
									</div>
								)}

								<div>
									<h2 className="text-2xl font-bold leading-tight">{selectedGame.title}</h2>
									{selectedGame.author && (
										<p className="text-sm text-(--text-secondary) mt-0.5">
											<HolyText text="by" /> {selectedGame.author}
										</p>
									)}
								</div>

								{/* Quick Actions (Favorite / Edit / Delete) */}
								<div className="grid grid-cols-3 gap-1.5">
									<button
										type="button"
										onClick={() => {
											const fav = selectedGame.isFavorite;
											toggleFavorite(selectedGame);
											setSelectedGame({ ...selectedGame, isFavorite: !fav });
										}}
										className={`flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff10] hover:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#00000018] text-(--text-primary)"}`}
									>
										{selectedGame.isFavorite ? <StarIcon className="size-4 text-yellow-400" /> : <StarOutlineIcon className="size-4" />}
										<HolyText text={selectedGame.isFavorite ? "Favorited" : "Favorite"} />
									</button>
									<button
										type="button"
										onClick={() => {
											setEditModal({
												game: selectedGame,
												title: selectedGame.title,
												thumbnail: selectedGame.thumbnail,
												author: selectedGame.author || "",
												version: selectedGame.version || "1.0",
												description: selectedGame.description || "",
												tags: selectedGame.tags?.join(", ") || "",
											});
										}}
										className={`flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff10] hover:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#00000018] text-(--text-primary)"}`}
									>
										<PencilIcon className="size-3.5" />
										<HolyText text="Edit" />
									</button>
									{(!isBaseGame(selectedGame) || selectedGame.cached) && (
										<button
											type="button"
											onClick={() => {
												if (deleting) return;
												void deleteGame(selectedGame);
											}}
											className={`flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-red-500/18 hover:bg-red-500/28 text-red-400" : "bg-red-500/18 hover:bg-red-500/28 text-red-600"}`}
										>
											<TrashIcon className="size-3.5" />
											<HolyText text={isBaseGame(selectedGame) ? "Remove download" : "Delete"} />
										</button>
									)}
								</div>

								{/* Cloud Save Card */}
								<div className={`p-3 rounded-xl ${dark ? "bg-[#ffffff0c] border border-[#ffffff10]" : "bg-[#0000000a] border border-[#00000010]"}`}>
									<GameCloudSave game={selectedGame} onRestore={restoreCloudSave} />
								</div>

								{selectedGame.description && (
									<div>
										<HolyText as="h3" className="text-xs font-bold uppercase tracking-wider mb-1.5 text-(--text-tertiary)" text="Description" />
										<p className="text-sm text-(--text-primary) leading-relaxed whitespace-pre-wrap">{selectedGame.description}</p>
									</div>
								)}

								{selectedGame.tags && selectedGame.tags.length > 0 && (
									<div>
										<HolyText as="h3" className="text-xs font-bold uppercase tracking-wider mb-1.5 text-(--text-tertiary)" text="Tags" />
										<div className="flex flex-wrap gap-1.5">
											{selectedGame.tags.map((tag, index) => (
												<span key={index} className={`px-2.5 py-0.5 rounded-full text-xs font-medium ${dark ? "bg-[#ffffff14] text-(--text-primary)" : "bg-[#00000012] text-(--text-primary)"}`}>
													{tag}
												</span>
											))}
										</div>
									</div>
								)}

								{/* Game Info */}
								<div className={`mt-auto pt-3 border-t ${dark ? "border-[#ffffff12]" : "border-[#00000012]"}`}>
									<HolyText as="h3" className="text-xs font-bold uppercase tracking-wider mb-2 text-(--text-tertiary)" text="Game Information" />
									<div className="flex flex-col gap-1.5 text-xs text-(--text-secondary)">
										<div className="flex items-center justify-between gap-2">
											<HolyText as="span" text="ID" />
											<button
												type="button"
												className="group flex items-center gap-1 font-mono opacity-85 hover:opacity-100 cursor-pointer duration-150"
												onClick={() => {
													void navigator.clipboard?.writeText(selectedGame.folderName);
													setCopiedId(selectedGame.folderName);
													showStageToast("Game ID copied");
													window.setTimeout(() => setCopiedId(c => (c === selectedGame.folderName ? null : c)), 1800);
												}}
											>
												<span>{selectedGame.folderName}</span>
												{copiedId === selectedGame.folderName ? <CheckIcon className="size-3.5 text-emerald-400" /> : <ClipboardIcon className="size-3.5 opacity-60 group-hover:opacity-100" />}
											</button>
										</div>
										<div className="flex items-center justify-between gap-2">
											<HolyText as="span" text="Session" />
											<span className="font-mono tabular-nums">{formatDuration(sessionSeconds)}</span>
										</div>
										{swf && (
											<div className="flex items-center justify-between gap-2">
												<HolyText as="span" text="Size" />
												<span className="font-mono tabular-nums">{(swf.byteLength / 1024 / 1024).toFixed(2)} MB</span>
											</div>
										)}
										{selectedGame.createdAt && (
											<div className="flex items-center justify-between gap-2">
												<HolyText as="span" text="Added" />
												<span>{new Date(selectedGame.createdAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}</span>
											</div>
										)}
										{selectedGame.modifiedAt && (
											<div className="flex items-center justify-between gap-2">
												<HolyText as="span" text="Modified" />
												<span>{new Date(selectedGame.modifiedAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}</span>
											</div>
										)}
									</div>
								</div>
							</div>
						</SlidePanel>
					</div>
				</>
			)}

			{/* Upload Modal */}
			{uploadModal && (
				<div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50 p-4">
					<div className={"w-full max-w-md sm:max-w-lg md:max-w-xl lg:max-w-2xl mx-2 sm:mx-6 rounded-xl p-4 sm:p-6 bg-(--primary) max-h-[85vh] overflow-y-auto"}>
						<div className="flex items-center justify-between mb-6">
							<h2 className="text-2xl font-bold">Add Game</h2>
							<button onClick={() => setUploadModal(null)} className={`p-2 rounded-lg duration-150 ${brightness === "dark" ? "hover:bg-[#ffffff10]" : "hover:bg-[#00000010]"}`}>
								<XMarkIcon className="size-6" />
							</button>
						</div>

						<div className="flex flex-col gap-4">
							{/* Thumbnail Preview/Upload */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">Thumbnail</label>
								<div
									className={`relative aspect-video rounded-lg overflow-hidden cursor-pointer max-h-[40vh] ${brightness === "dark" ? "bg-[#ffffff10] hover:bg-[#ffffff18]" : "bg-[#00000010] hover:bg-[#00000018]"}`}
									onClick={() => {
										const input = document.createElement("input");
										input.type = "file";
										input.accept = "image/*";
										input.onchange = async e => {
											const file = (e.target as HTMLInputElement).files?.[0];
											if (!file) return;
											const reader = new FileReader();
											reader.onload = e => {
												setUploadModal(prev => (prev ? { ...prev, thumbnail: e.target?.result as string } : null));
											};
											reader.readAsDataURL(file);
										};
										input.click();
									}}
								>
									{uploadModal.thumbnail ? (
										<img src={uploadModal.thumbnail} alt="Thumbnail" className="w-full h-full object-cover" />
									) : (
										<div className="flex flex-col items-center justify-center h-full gap-2">
											<PhotoIcon className="size-12 text-(--text-tertiary)" />
											<span className="text-sm text-(--text-tertiary)">Click to upload thumbnail</span>
										</div>
									)}
								</div>
							</div>

							{/* Title Input */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">Title</label>
								<input
									type="text"
									value={uploadModal.title}
									onChange={e => setUploadModal(prev => (prev ? { ...prev, title: e.target.value } : null))}
									className={`w-full px-4 py-2 rounded-lg outline-none duration-150 ${brightness === "dark" ? "bg-[#ffffff10] focus:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] focus:bg-[#00000018] text-(--text-primary)"}`}
									placeholder="Game title"
								/>
							</div>

							{/* Author Input */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">Author</label>
								<input
									type="text"
									value={uploadModal.author}
									onChange={e => setUploadModal(prev => (prev ? { ...prev, author: e.target.value } : null))}
									className={`w-full px-4 py-2 rounded-lg outline-none duration-150 ${brightness === "dark" ? "bg-[#ffffff10] focus:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] focus:bg-[#00000018] text-(--text-primary)"}`}
									placeholder="Author name"
								/>
							</div>

							{/* Version Input */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">Version</label>
								<input
									type="text"
									value={uploadModal.version}
									onChange={e => setUploadModal(prev => (prev ? { ...prev, version: e.target.value } : null))}
									className={`w-full px-4 py-2 rounded-lg outline-none duration-150 ${brightness === "dark" ? "bg-[#ffffff10] focus:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] focus:bg-[#00000018] text-(--text-primary)"}`}
									placeholder="1.0"
								/>
							</div>

							{/* Description Input */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">Description</label>
								<textarea
									value={uploadModal.description}
									onChange={e => setUploadModal(prev => (prev ? { ...prev, description: e.target.value } : null))}
									rows={3}
									className={`w-full px-4 py-2 rounded-lg outline-none duration-150 resize-none ${brightness === "dark" ? "bg-[#ffffff10] focus:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] focus:bg-[#00000018] text-(--text-primary)"}`}
									placeholder="Game description"
								/>
							</div>

							{/* Tags Input */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">Tags (comma separated)</label>
								<input
									type="text"
									value={uploadModal.tags}
									onChange={e => setUploadModal(prev => (prev ? { ...prev, tags: e.target.value } : null))}
									className={`w-full px-4 py-2 rounded-lg outline-none duration-150 ${brightness === "dark" ? "bg-[#ffffff10] focus:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] focus:bg-[#00000018] text-(--text-primary)"}`}
									placeholder="action, adventure, multiplayer"
								/>
							</div>

							{/* File Name Display */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">File</label>
								<div className={`px-4 py-2 rounded-lg text-sm ${brightness === "dark" ? "bg-[#ffffff10] text-(--text-tertiary)" : "bg-[#00000010] text-(--text-tertiary)"}`}>{uploadModal.file?.name || "Game files"}</div>
							</div>

							{/* Action Buttons */}
							<div className="flex gap-3 mt-2">
								<button onClick={() => setUploadModal(null)} className={`flex-1 px-4 py-2 rounded-lg font-semibold duration-150 ${brightness === "dark" ? "bg-[#ffffff10] hover:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#00000018] text-(--text-primary)"}`}>
									Cancel
								</button>
								<button
									onClick={async () => {
										try {
											const folderName = createId();
											const folderPath = `${GamesPath}/${folderName}`;

											await window.fr.fs.promises.mkdir(folderPath);

											if (uploadModal.files) {
												const filePromises: Promise<void>[] = [];
												for (let i = 0; i < uploadModal.files.length; i++) {
													const file = uploadModal.files[i];
													const fileName = file.name;
													filePromises.push(
														file.arrayBuffer().then(async data => {
															const filePath = `${folderPath}/${fileName}`;
															await window.fr.fs.promises.writeFile(filePath, window.fr.buffer.from(data));
														}),
													);
												}
												await Promise.all(filePromises);
											} else if (uploadModal.file?.name.endsWith(".zip")) {
												const JSZip = (await import("jszip")).default;
												const zip = await JSZip.loadAsync(uploadModal.file);

												const filePromises: Promise<void>[] = [];
												zip.forEach((relativePath, file) => {
													if (!file.dir) {
														const fileName = relativePath.split("/").pop() || relativePath;
														filePromises.push(
															file.async("uint8array").then(async data => {
																const filePath = `${folderPath}/${fileName}`;
																await window.fr.fs.promises.writeFile(filePath, window.fr.buffer.from(data));
															}),
														);
													}
												});

												await Promise.all(filePromises);
											} else if (uploadModal.arrayBuffer) {
												await window.fr.fs.promises.writeFile(`${folderPath}/${uploadModal.gameFile || "game.swf"}`, window.fr.buffer.from(uploadModal.arrayBuffer));
											}

											const now = new Date().toISOString();
											const metadata = {
												title: uploadModal.title,
												type: uploadModal.type,
												thumbnail: uploadModal.thumbnail,
												author: uploadModal.author || undefined,
												version: uploadModal.version || undefined,
												description: uploadModal.description || undefined,
												tags: uploadModal.tags
													? uploadModal.tags
															.split(",")
															.map(t => t.trim())
															.filter(Boolean)
													: undefined,
												gameFile: uploadModal.gameFile,
												createdAt: now,
												modifiedAt: now,
											};
											await window.fr.fs.promises.writeFile(`${folderPath}/index.json`, JSON.stringify(metadata, null, 2));

											setUploadModal(null);
											await refreshInstalledGames();
										} catch (err) {
											console.error("Failed to upload game:", err);
											alert("Failed to upload game");
										}
									}}
									className={"flex-1 px-4 py-2 rounded-lg font-semibold duration-150 bg-(--accent) hover:opacity-80 text-white"}
								>
									Add Game
								</button>
							</div>
						</div>
					</div>
				</div>
			)}

			{/* Edit Modal */}
			{editModal && (
				<div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setEditModal(null)}>
					<div className={`w-full max-w-2xl rounded-xl p-6 ${brightness === "dark" ? "bg-(--secondary)" : "bg-(--secondary)"}`} onClick={e => e.stopPropagation()}>
						<div className="flex items-center justify-between mb-6">
							<h2 className="text-2xl font-bold">Edit Game</h2>
							<button onClick={() => setEditModal(null)} className={`p-2 rounded-lg duration-150 ${brightness === "dark" ? "hover:bg-[#ffffff10]" : "hover:bg-[#00000010]"}`}>
								<XMarkIcon className="size-6" />
							</button>
						</div>

						<div className="flex flex-col gap-4 max-h-[85vh] overflow-y-auto">
							{/* Thumbnail */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">Thumbnail</label>
								<div
									className={`relative aspect-video rounded-lg overflow-hidden cursor-pointer max-h-[40vh] ${brightness === "dark" ? "bg-[#ffffff10] hover:bg-[#ffffff18]" : "bg-[#00000010] hover:bg-[#00000018]"}`}
									onClick={() => {
										const input = document.createElement("input");
										input.type = "file";
										input.accept = "image/*";
										input.onchange = async e => {
											const file = (e.target as HTMLInputElement).files?.[0];
											if (!file) return;
											const reader = new FileReader();
											reader.onload = e => {
												setEditModal(prev => (prev ? { ...prev, thumbnail: e.target?.result as string } : null));
											};
											reader.readAsDataURL(file);
										};
										input.click();
									}}
								>
									{editModal.thumbnail ? (
										<img src={editModal.thumbnail} alt="Thumbnail" className="w-full h-full object-cover" />
									) : (
										<div className="flex flex-col items-center justify-center h-full gap-2">
											<PhotoIcon className="size-12 text-(--text-tertiary)" />
											<span className="text-sm text-(--text-tertiary)">Click to upload thumbnail</span>
										</div>
									)}
								</div>
							</div>

							{/* Title Input */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">Title</label>
								<input
									type="text"
									value={editModal.title}
									onChange={e => setEditModal(prev => (prev ? { ...prev, title: e.target.value } : null))}
									className={`w-full px-4 py-2 rounded-lg outline-none duration-150 ${brightness === "dark" ? "bg-[#ffffff10] focus:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] focus:bg-[#00000018] text-(--text-primary)"}`}
									placeholder="Game title"
								/>
							</div>

							{/* Author Input */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">Author</label>
								<input
									type="text"
									value={editModal.author}
									onChange={e => setEditModal(prev => (prev ? { ...prev, author: e.target.value } : null))}
									className={`w-full px-4 py-2 rounded-lg outline-none duration-150 ${brightness === "dark" ? "bg-[#ffffff10] focus:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] focus:bg-[#00000018] text-(--text-primary)"}`}
									placeholder="Author name"
								/>
							</div>

							{/* Version Input */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">Version</label>
								<input
									type="text"
									value={editModal.version}
									onChange={e => setEditModal(prev => (prev ? { ...prev, version: e.target.value } : null))}
									className={`w-full px-4 py-2 rounded-lg outline-none duration-150 ${brightness === "dark" ? "bg-[#ffffff10] focus:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] focus:bg-[#00000018] text-(--text-primary)"}`}
									placeholder="1.0"
								/>
							</div>

							{/* Description Input */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">Description</label>
								<textarea
									value={editModal.description}
									onChange={e => setEditModal(prev => (prev ? { ...prev, description: e.target.value } : null))}
									className={`w-full px-4 py-2 rounded-lg outline-none duration-150 resize-none ${brightness === "dark" ? "bg-[#ffffff10] focus:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] focus:bg-[#00000018] text-(--text-primary)"}`}
									placeholder="Game description"
									rows={4}
								/>
							</div>

							{/* Tags Input */}
							<div>
								<label className="block text-sm font-semibold mb-2 text-(--text-secondary)">Tags (comma separated)</label>
								<input
									type="text"
									value={editModal.tags}
									onChange={e => setEditModal(prev => (prev ? { ...prev, tags: e.target.value } : null))}
									className={`w-full px-4 py-2 rounded-lg outline-none duration-150 ${brightness === "dark" ? "bg-[#ffffff10] focus:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] focus:bg-[#00000018] text-(--text-primary)"}`}
									placeholder="action, adventure, retro"
								/>
							</div>

							{/* Action Buttons */}
							<div className="flex gap-3 mt-2">
								<button onClick={() => setEditModal(null)} className={`flex-1 px-4 py-2 rounded-lg font-semibold duration-150 ${brightness === "dark" ? "bg-[#ffffff10] hover:bg-[#ffffff18] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#00000018] text-(--text-primary)"}`}>
									Cancel
								</button>
								<button
									onClick={async () => {
										try {
											const metadataPath = `${GamesPath}/${editModal.game.folderName}/index.json`;

											let existingMetadata: any = {};
											try {
												const existingContent = await window.fr.fs.promises.readFile(metadataPath, "utf8");
												existingMetadata = JSON.parse(existingContent);
											} catch (err) {}

											const metadata = {
												title: editModal.title,
												type: editModal.game.type,
												thumbnail: editModal.thumbnail,
												author: editModal.author || undefined,
												version: editModal.version || undefined,
												description: editModal.description || undefined,
												tags: editModal.tags
													? editModal.tags
															.split(",")
															.map(t => t.trim())
															.filter(Boolean)
													: undefined,
												gameFile: existingMetadata.gameFile,
												createdAt: existingMetadata.createdAt || new Date().toISOString(),
												modifiedAt: new Date().toISOString(),
											};
											await window.fr.fs.promises.writeFile(metadataPath, JSON.stringify(metadata, null, 2));
											setEditModal(null);
											await refreshInstalledGames();
										} catch (err) {
											console.error("Failed to update game:", err);
											alert("Failed to update game");
										}
									}}
									className={"flex-1 px-4 py-2 rounded-lg font-semibold duration-150 bg-(--accent) hover:opacity-80 text-white"}
								>
									Save Changes
								</button>
							</div>
						</div>
					</div>
				</div>
			)}

			{/* Upload Type Selection Modal */}
			{showUploadTypeModal && (
				<div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setShowUploadTypeModal(false)}>
					<div className={`w-full max-w-2xl rounded-xl p-6 ${brightness === "dark" ? "bg-(--secondary)" : "bg-(--secondary)"}`} onClick={e => e.stopPropagation()}>
						<div className="flex items-center justify-between mb-6">
							<h2 className="text-2xl font-bold">Add Game</h2>
							<button onClick={() => setShowUploadTypeModal(false)} className={`p-2 rounded-lg duration-150 ${brightness === "dark" ? "hover:bg-[#ffffff10]" : "hover:bg-[#00000010]"}`}>
								<XMarkIcon className="size-6" />
							</button>
						</div>

						<p className="text-(--text-secondary) mb-6">Choose how you want to add your game:</p>

						<div className="grid grid-cols-1 md:grid-cols-3 gap-4">
							{/* SWF File Option */}
							<button
								onClick={() => {
									setShowUploadTypeModal(false);
									const input = document.createElement("input");
									input.type = "file";
									input.accept = ".swf";
									input.onchange = async e => {
										const file = (e.target as HTMLInputElement).files?.[0];
										if (!file) return;
										try {
											const arrayBuffer = await file.arrayBuffer();
											setUploadModal({
												file,
												arrayBuffer,
												title: file.name.replace(".swf", ""),
												author: "",
												version: "1.0",
												description: "",
												tags: "",
												type: "flash",
												gameFile: file.name,
											});
										} catch (err) {
											console.error("Failed to read SWF file:", err);
											alert("Failed to read SWF file");
										}
									};
									input.click();
								}}
								className={`flex flex-col items-center gap-4 p-6 rounded-xl duration-150 ${brightness === "dark" ? "bg-[#ffffff10] hover:bg-[#ffffff18]" : "bg-[#00000010] hover:bg-[#00000018]"}`}
							>
								<div className="size-16 flex items-center justify-center rounded-full bg-(--accent) text-white">
									<PlayIcon className="size-8" />
								</div>
								<div className="flex flex-col gap-1 text-center">
									<h3 className="text-lg font-bold">SWF File</h3>
									<p className="text-sm text-(--text-tertiary)">Upload a single Flash game file</p>
								</div>
							</button>

							{/* ZIP File Option */}
							<button
								onClick={() => {
									setShowUploadTypeModal(false);
									const input = document.createElement("input");
									input.type = "file";
									input.accept = ".zip";
									input.onchange = async e => {
										const file = (e.target as HTMLInputElement).files?.[0];
										if (!file) return;
										try {
											await handleZipUpload(file);
										} catch (err) {
											console.error("Failed to read ZIP file:", err);
											alert("Failed to read ZIP file");
										}
									};
									input.click();
								}}
								className={`flex flex-col items-center gap-4 p-6 rounded-xl duration-150 ${brightness === "dark" ? "bg-[#ffffff10] hover:bg-[#ffffff18]" : "bg-[#00000010] hover:bg-[#00000018]"}`}
							>
								<div className="size-16 flex items-center justify-center rounded-full bg-(--accent) text-white">
									<ArchiveBoxIcon className="size-8" />
								</div>
								<div className="flex flex-col gap-1 text-center">
									<h3 className="text-lg font-bold">ZIP Archive</h3>
									<p className="text-sm text-(--text-tertiary)">Upload a compressed game archive</p>
								</div>
							</button>

							{/* Folder Option */}
							<button
								onClick={() => {
									setShowUploadTypeModal(false);
									const input = document.createElement("input");
									input.type = "file";
									input.webkitdirectory = true;
									input.onchange = async e => {
										const files = (e.target as HTMLInputElement).files;
										if (!files || files.length === 0) return;
										try {
											await handleFolderUpload(files);
										} catch (err) {
											console.error("Failed to read folder:", err);
											alert("Failed to read folder");
										}
									};
									input.click();
								}}
								className={`flex flex-col items-center gap-4 p-6 rounded-xl duration-150 ${brightness === "dark" ? "bg-[#ffffff10] hover:bg-[#ffffff18]" : "bg-[#00000010] hover:bg-[#00000018]"}`}
							>
								<div className="size-16 flex items-center justify-center rounded-full bg-(--accent) text-white">
									<FolderIcon className="size-8" />
								</div>
								<div className="flex flex-col gap-1 text-center">
									<h3 className="text-lg font-bold">Folder</h3>
									<p className="text-sm text-(--text-tertiary)">Select a folder with game files</p>
								</div>
							</button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
};

export default Games;
