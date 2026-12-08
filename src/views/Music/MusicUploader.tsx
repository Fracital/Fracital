import {
	ArrowUpTrayIcon,
	CheckCircleIcon,
	ChevronDownIcon,
	DocumentTextIcon,
	ExclamationTriangleIcon,
	FolderOpenIcon,
	MagnifyingGlassIcon,
	MusicalNoteIcon,
	PauseIcon,
	PhotoIcon,
	PlayIcon,
	PlusIcon,
	SparklesIcon,
	TrashIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { parseBlob } from "music-metadata";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HolyText } from "../../components/common/HolyText";
import { Slider } from "../../components/common/Slider";
import { useHolyAttr } from "../../libs/holy-attr";
import { lyricFormatOf } from "../../libs/lrc";
import { LYRICS_ACCEPT, LYRICS_PROVIDER_NAMES, findOnlineLyrics, saveLyrics, saveParsedLyrics, type Lyrics, type SongQuery } from "../../libs/lyrics";
import { TRACK_INFO_SOURCE_LABELS, audioDuration, fetchCoverDataUrl, findTrackInfo, guessFromFileName } from "../../libs/trackInfo";
import { useSettingsStore } from "../../store";
import { MusicPath } from "../../types";

export interface AudioTags {
	title: string;
	artist: string;
	album: string;
	picture?: {
		data: Uint8Array;
		format: string;
	} | null;
	genre?: string | string[];
	year?: string | number;
}

const SUPPORTED_AUDIO_RE = /\.(mp3|flac|wav|ogg|m4a)$/i;
const AUDIO_ACCEPT = ".mp3,.flac,.wav,.ogg,.m4a,audio/mpeg,audio/flac,audio/wav,audio/ogg,audio/mp4,audio/x-m4a";
const IMAGE_ACCEPT = "image/png,image/jpeg,image/jpg,image/webp,image/gif";

export const readTags = async (file: File): Promise<AudioTags | false> => {
	try {
		const metadata = await parseBlob(file);
		const common = metadata.common;
		const hasAnyTag = common.title || common.artist || common.artists || common.album || (common.picture && common.picture.length > 0) || common.genre || common.year;

		if (!hasAnyTag) return false;

		let artistString = "Unknown";
		if (common.artists && Array.isArray(common.artists)) {
			artistString = common.artists.join(", ");
		} else if (common.artist) {
			artistString = common.artist;
		}

		return {
			title: common.title ?? "Untitled",
			artist: artistString,
			album: common.album ?? "Unknown",
			picture: common.picture?.[0]
				? {
						data: common.picture[0].data,
						format: common.picture[0].format,
					}
				: null,
			genre: common.genre ?? "Unknown",
			year: common.year ?? "Unknown",
		};
	} catch (err) {
		console.error("Failed to read metadata:", err);
		return false;
	}
};

// Placeholder values written by tag readers and older uploads count as missing.
const isBlankTag = (value: unknown) => {
	const text = (Array.isArray(value) ? value.join(", ") : String(value ?? "")).trim();
	return !text || /^(unknown( (artist|album|genre|year))?|untitled|null|false)$/i.test(text);
};

const cleanTag = (value: unknown): string => {
	if (isBlankTag(value)) return "";
	return (Array.isArray(value) ? value.join(", ") : String(value ?? "")).trim();
};

const blobToDataUrl = (blob: Blob) =>
	new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result as string);
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});

const formatFileSize = (bytes: number): string => {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const formatTime = (sec?: number): string => {
	if (sec == null || !Number.isFinite(sec) || sec < 0) return "--:--";
	const total = Math.floor(sec);
	const m = Math.floor(total / 60);
	const s = total % 60;
	return `${m}:${String(s).padStart(2, "0")}`;
};

const formatLrcTimestamp = (sec: number): string => {
	const m = Math.floor(sec / 60);
	const s = Math.floor(sec % 60);
	return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

const extOf = (name: string): string => {
	const i = name.lastIndexOf(".");
	return i >= 0 ? name.slice(i + 1).toUpperCase() : "AUDIO";
};

const sanitizeFolderName = (name: string): string => {
	const base = name.replace(/\.[^/.]+$/, "").replace(/[/\\:*?"<>|]/g, "_").trim();
	return base || `track-${createId().slice(0, 6)}`;
};

const lyricsSummary = (lyrics: Lyrics) => `${lyrics.synced ? "synced" : "plain"} lyrics from ${LYRICS_PROVIDER_NAMES[lyrics.source] ?? lyrics.source}`;

interface UploadItem {
	id: string;
	file: File;
	previewUrl: string;
	duration?: number;
	title: string;
	artist: string;
	album: string;
	genre: string;
	year: string;
	cover: string | false;
	lyricsFile: File | null;
	foundLyrics: Lyrics | null;
	readingTags: boolean;
	lookup: { searching: boolean; message: string };
	status: "ready" | "uploading" | "done" | "error";
	error: string | null;
}

interface MusicUploaderProps {
	onGoToLibrary: () => void;
}

export const MusicUploader = ({ onGoToLibrary }: MusicUploaderProps) => {
	const settings = useSettingsStore(state => state.settings);
	const dark = settings.brightness === "dark";

	const [items, setItems] = useState<UploadItem[]>([]);
	const [activeId, setActiveId] = useState<string | null>(null);
	const [dragActive, setDragActive] = useState(false);
	const [coverDragActive, setCoverDragActive] = useState(false);
	const [lyricsDragActive, setLyricsDragActive] = useState(false);
	const [lyricsPreviewOpen, setLyricsPreviewOpen] = useState(false);
	const [notice, setNotice] = useState<{ kind: "info" | "warn" | "success" | "error"; text: string; uploadedCount?: number } | null>(null);
	const [uploading, setUploading] = useState(false);
	const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number; currentTitle: string } | null>(null);

	// Built-in audio preview state
	const audioElRef = useRef<HTMLAudioElement | null>(null);
	const [previewPlayingId, setPreviewPlayingId] = useState<string | null>(null);
	const [previewTime, setPreviewTime] = useState(0);

	// Track per-item lookup generation to ignore stale async results
	const lookupGenRef = useRef<Record<string, number>>({});
	const itemsRef = useRef<UploadItem[]>(items);
	itemsRef.current = items;

	// Hidden file inputs
	const audioInputRef = useRef<HTMLInputElement>(null);
	const replaceAudioInputRef = useRef<HTMLInputElement>(null);
	const coverInputRef = useRef<HTMLInputElement>(null);
	const lyricsInputRef = useRef<HTMLInputElement>(null);

	// Accessible / obfuscated static attributes
	const { ref: titleInputRef, placeholder: titleAttrs } = useHolyAttr({ placeholder: "Song title" });
	const { ref: artistInputRef, placeholder: artistAttrs } = useHolyAttr({ placeholder: "Artist 1, Artist 2" });
	const { ref: albumInputRef, placeholder: albumAttrs } = useHolyAttr({ placeholder: "Album name" });
	const { ref: genreInputRef, placeholder: genreAttrs } = useHolyAttr({ placeholder: "Pop, Electronic, Indie..." });
	const { ref: yearInputRef, placeholder: yearAttrs } = useHolyAttr({ placeholder: "2024" });
	const { ref: removeCoverRef, placeholder: removeCoverAttrs } = useHolyAttr({ "aria-label": "Remove cover artwork", title: "Remove cover artwork" });
	const { ref: previewBtnRef, placeholder: previewBtnAttrs } = useHolyAttr({ "aria-label": "Toggle audio preview" });

	const activeItem = useMemo(() => {
		if (items.length === 0) return null;
		return items.find(i => i.id === activeId) ?? items[0];
	}, [items, activeId]);

	// Clean up blob URLs on unmount
	useEffect(() => {
		return () => {
			for (const item of itemsRef.current) {
				URL.revokeObjectURL(item.previewUrl);
			}
		};
	}, []);

	// Stop audio preview if active item changes or disappears
	useEffect(() => {
		if (!activeItem || previewPlayingId !== activeItem.id) {
			const el = audioElRef.current;
			if (el && !el.paused) el.pause();
			if (previewPlayingId && (!activeItem || previewPlayingId !== activeItem.id)) {
				setPreviewPlayingId(null);
				setPreviewTime(0);
			}
		}
		setLyricsPreviewOpen(false);
	}, [activeItem?.id, previewPlayingId]);

	const patchItem = useCallback((id: string, updater: (item: UploadItem) => UploadItem) => {
		setItems(prev => prev.map(item => (item.id === id ? updater(item) : item)));
	}, []);

	const runLookupForItem = useCallback(
		async (id: string, seed?: { title: string; artist: string; duration?: number; hasCover: boolean; hasLyrics: boolean }) => {
			const current = itemsRef.current.find(i => i.id === id);
			const title = (seed?.title ?? current?.title ?? "").trim();
			const artist = (seed?.artist ?? current?.artist ?? "").trim();
			const duration = seed?.duration ?? current?.duration;
			const hasCover = seed?.hasCover ?? (current ? current.cover !== false : false);
			const hasLyrics = seed?.hasLyrics ?? Boolean(current?.lyricsFile);

			if (!title) {
				patchItem(id, item => ({ ...item, lookup: { searching: false, message: "Enter a title to search online." } }));
				return;
			}

			const gen = (lookupGenRef.current[id] || 0) + 1;
			lookupGenRef.current[id] = gen;
			patchItem(id, item => ({ ...item, lookup: { searching: true, message: "Searching online for song info and lyrics…" } }));

			const songQuery: SongQuery = { title, artist: isBlankTag(artist) ? "" : artist, duration };
			const [info, lyrics] = await Promise.all([findTrackInfo(songQuery), hasLyrics ? Promise.resolve(null) : findOnlineLyrics(songQuery)]);
			if (lookupGenRef.current[id] !== gen) return;

			let downloadedCover: string | null = null;
			if (info?.coverUrl && !hasCover) {
				try {
					downloadedCover = await fetchCoverDataUrl(info.coverUrl);
				} catch (err) {
					console.warn("Failed to download cover:", err);
				}
			}
			if (lookupGenRef.current[id] !== gen) return;

			patchItem(id, item => {
				const filled: string[] = [];
				let nextArtist = item.artist;
				let nextAlbum = item.album;
				let nextGenre = item.genre;
				let nextYear = item.year;
				let nextCover = item.cover;

				if (info) {
					if (info.artist && isBlankTag(nextArtist)) {
						nextArtist = info.artist;
						filled.push("artist");
					}
					if (info.album && isBlankTag(nextAlbum)) {
						nextAlbum = info.album;
						filled.push("album");
					}
					if (info.genre && isBlankTag(nextGenre)) {
						nextGenre = info.genre;
						filled.push("genre");
					}
					if (info.year && isBlankTag(nextYear)) {
						nextYear = String(info.year);
						filled.push("year");
					}
					if (downloadedCover && nextCover === false) {
						nextCover = downloadedCover;
						filled.push("cover");
					}
				}

				const parts: string[] = [];
				if (info) {
					parts.push(
						filled.length
							? `Added ${filled.join(", ")} from ${TRACK_INFO_SOURCE_LABELS[info.source]}`
							: `Found on ${TRACK_INFO_SOURCE_LABELS[info.source]}, nothing new to add`
					);
				}
				if (lyrics) parts.push(`found ${lyricsSummary(lyrics)}`);
				const rawMsg = parts.length ? `${parts.join("; ")}.` : "Nothing found online. Check the title and artist, then try again.";
				const message = rawMsg.charAt(0).toUpperCase() + rawMsg.slice(1);

				return {
					...item,
					artist: nextArtist,
					album: nextAlbum,
					genre: nextGenre,
					year: nextYear,
					cover: nextCover,
					foundLyrics: lyrics ?? item.foundLyrics,
					lookup: { searching: false, message },
				};
			});
		},
		[patchItem]
	);

	const hydrateAudioItem = useCallback(
		async (item: UploadItem) => {
			const [tags, dur] = await Promise.all([readTags(item.file), audioDuration(item.file)]);
			const parsed = tags || undefined;
			const guess = guessFromFileName(item.file.name);

			const title = cleanTag(parsed?.title) || guess.title;
			const artist = cleanTag(parsed?.artist) || guess.artist || "";
			const album = cleanTag(parsed?.album);
			const genre = cleanTag(parsed?.genre);
			const year = cleanTag(parsed?.year);

			let cover: string | false = false;
			if (parsed?.picture?.data) {
				try {
					cover = await blobToDataUrl(new Blob([Uint8Array.from(parsed.picture.data)], { type: parsed.picture.format }));
				} catch {
					cover = false;
				}
			}

			patchItem(item.id, cur => ({
				...cur,
				duration: dur,
				title: cur.title || title,
				artist: cur.artist || artist,
				album: cur.album || album,
				genre: cur.genre || genre,
				year: cur.year || year,
				cover: cur.cover !== false ? cur.cover : cover,
				readingTags: false,
			}));

			void runLookupForItem(item.id, {
				title,
				artist,
				duration: dur,
				hasCover: cover !== false,
				hasLyrics: false,
			});
		},
		[patchItem, runLookupForItem]
	);

	const attachCoverFile = useCallback(
		async (targetId: string, file: File) => {
			if (!file.type.startsWith("image/")) {
				setNotice({ kind: "warn", text: "Please pick an image file (PNG, JPG, WebP, or GIF) for album artwork." });
				return;
			}
			try {
				const dataUrl = await blobToDataUrl(file);
				patchItem(targetId, item => ({ ...item, cover: dataUrl }));
			} catch {
				setNotice({ kind: "error", text: "Could not read the selected image file." });
			}
		},
		[patchItem]
	);

	const attachLyricsFile = useCallback(
		(targetId: string, file: File) => {
			if (!lyricFormatOf(file.name)) {
				setNotice({ kind: "warn", text: "Unsupported lyrics format. Please choose an LRC, SRT, or TXT file." });
				return;
			}
			patchItem(targetId, item => ({ ...item, lyricsFile: file }));
		},
		[patchItem]
	);

	const addAudioFiles = useCallback(
		(fileList: FileList | File[]) => {
			const files = Array.from(fileList);
			if (files.length === 0) return;

			const audioFiles: File[] = [];
			const extraImages: File[] = [];
			const extraLyrics: File[] = [];
			const rejected: string[] = [];

			for (const f of files) {
				if (SUPPORTED_AUDIO_RE.test(f.name)) audioFiles.push(f);
				else if (lyricFormatOf(f.name)) extraLyrics.push(f);
				else if (f.type.startsWith("image/")) extraImages.push(f);
				else rejected.push(f.name);
			}

			if (rejected.length > 0) {
				setNotice({
					kind: "warn",
					text: `Skipped unsupported file${rejected.length > 1 ? "s" : ""}: ${rejected.slice(0, 3).join(", ")}${rejected.length > 3 ? ` (+${rejected.length - 3} more)` : ""}. Supported audio: MP3, FLAC, WAV, OGG, M4A.`,
				});
			} else {
				setNotice(null);
			}

			const targetActive = itemsRef.current.find(i => i.id === activeId) ?? itemsRef.current[0];

			if (audioFiles.length > 0) {
				const created: UploadItem[] = audioFiles.map(file => {
					const guess = guessFromFileName(file.name);
					return {
						id: createId(),
						file,
						previewUrl: URL.createObjectURL(file),
						title: guess.title,
						artist: guess.artist || "",
						album: "",
						genre: "",
						year: "",
						cover: false,
						lyricsFile: null,
						foundLyrics: null,
						readingTags: true,
						lookup: { searching: false, message: "" },
						status: "ready",
						error: null,
					};
				});

				setItems(prev => [...prev, ...created]);
				setActiveId(prev => prev ?? created[0].id);

				for (const item of created) {
					void hydrateAudioItem(item);
				}

				// If a single audio + image or lyrics were dropped together, attach them to the first added track
				if (extraImages[0]) void attachCoverFile(created[0].id, extraImages[0]);
				if (extraLyrics[0]) attachLyricsFile(created[0].id, extraLyrics[0]);
			} else if (targetActive) {
				if (extraImages[0]) void attachCoverFile(targetActive.id, extraImages[0]);
				if (extraLyrics[0]) attachLyricsFile(targetActive.id, extraLyrics[0]);
			}
		},
		[activeId, attachCoverFile, attachLyricsFile, hydrateAudioItem]
	);

	const replaceActiveAudio = useCallback(
		(file: File) => {
			if (!activeItem) return;
			if (!SUPPORTED_AUDIO_RE.test(file.name)) {
				setNotice({ kind: "warn", text: "Unsupported audio format. Choose MP3, FLAC, WAV, OGG, or M4A." });
				return;
			}
			const oldUrl = activeItem.previewUrl;
			const newUrl = URL.createObjectURL(file);
			const updated: UploadItem = {
				...activeItem,
				file,
				previewUrl: newUrl,
				duration: undefined,
				title: "",
				artist: "",
				album: "",
				genre: "",
				year: "",
				cover: false,
				foundLyrics: null,
				readingTags: true,
				lookup: { searching: false, message: "" },
				status: "ready",
				error: null,
			};
			patchItem(activeItem.id, () => updated);
			URL.revokeObjectURL(oldUrl);
			void hydrateAudioItem(updated);
		},
		[activeItem, hydrateAudioItem, patchItem]
	);

	const removeItem = (id: string) => {
		const victim = items.find(i => i.id === id);
		if (victim) URL.revokeObjectURL(victim.previewUrl);
		const remaining = items.filter(i => i.id !== id);
		setItems(remaining);
		if (activeId === id) {
			setActiveId(remaining[0]?.id ?? null);
		}
	};

	const clearAll = () => {
		if (audioElRef.current) audioElRef.current.pause();
		setPreviewPlayingId(null);
		setPreviewTime(0);
		for (const item of items) URL.revokeObjectURL(item.previewUrl);
		setItems([]);
		setActiveId(null);
		setNotice(null);
	};

	const togglePreview = () => {
		if (!activeItem) return;
		const el = audioElRef.current;
		if (!el) return;
		if (previewPlayingId === activeItem.id && !el.paused) {
			el.pause();
			setPreviewPlayingId(null);
		} else {
			if (el.src !== activeItem.previewUrl) {
				el.src = activeItem.previewUrl;
				el.currentTime = 0;
			}
			void el.play().then(
				() => setPreviewPlayingId(activeItem.id),
				() => setPreviewPlayingId(null)
			);
		}
	};

	const applyAlbumAndCoverToAll = () => {
		if (!activeItem || items.length < 2) return;
		setItems(prev =>
			prev.map(item => ({
				...item,
				album: activeItem.album || item.album,
				cover: activeItem.cover !== false ? activeItem.cover : item.cover,
				genre: !item.genre && activeItem.genre ? activeItem.genre : item.genre,
				year: !item.year && activeItem.year ? activeItem.year : item.year,
			}))
		);
		setNotice({ kind: "info", text: "Applied album and artwork to all queued tracks." });
	};

	const findAllOnline = () => {
		for (const item of items) {
			if (!item.lookup.searching) {
				void runLookupForItem(item.id);
			}
		}
	};

	const uploadAll = async () => {
		if (uploading) return;
		const pending = items.filter(i => i.status !== "done");
		if (pending.length === 0) return;

		if (audioElRef.current) audioElRef.current.pause();
		setPreviewPlayingId(null);
		setUploading(true);
		setNotice(null);

		let existingFolders = new Set<string>();
		try {
			const dirs = await window.fr.fs.promises.readdir(MusicPath);
			existingFolders = new Set(dirs);
		} catch {
			try {
				await window.fr.fs.promises.mkdir(MusicPath);
			} catch {
				// Ignore if already exists.
			}
		}

		let succeeded = 0;
		const lyricWarnings: string[] = [];
		const failedTitles: string[] = [];
		const uploadedIds = new Set<string>();

		for (let i = 0; i < pending.length; i++) {
			const item = pending[i];
			setUploadProgress({ done: i, total: pending.length, currentTitle: item.title || item.file.name });
			patchItem(item.id, cur => ({ ...cur, status: "uploading", error: null }));

			try {
				const arrayBuffer = await item.file.arrayBuffer();
				const fallbackTitle = sanitizeFolderName(item.file.name);
				let folderName = createId().slice(0, 10);
				while (existingFolders.has(folderName)) {
					folderName = createId().slice(0, 10);
				}
				existingFolders.add(folderName);

				await window.fr.fs.promises.mkdir(`${MusicPath}/${folderName}`);

				const dotIdx = item.file.name.lastIndexOf(".");
				const ext = dotIdx >= 0 ? item.file.name.substring(dotIdx).toLowerCase() : ".mp3";
				const audioFileName = `audio${ext}`;
				await window.fr.fs.promises.writeFile(`${MusicPath}/${folderName}/${audioFileName}`, window.fr.buffer.from(arrayBuffer));

				const artistsRaw = item.artist.trim();
				const artistsArray = artistsRaw
					? artistsRaw
							.split(",")
							.map(a => a.trim())
							.filter(Boolean)
					: [];

				const providedTags = {
					title: item.title.trim() || fallbackTitle,
					artists: artistsArray,
					album: item.album.trim(),
					genre: item.genre.trim(),
					cover: item.cover,
					year: item.year.trim(),
				};
				await window.fr.fs.promises.writeFile(`${MusicPath}/${folderName}/tags.json`, JSON.stringify(providedTags, null, 2));

				if (item.lyricsFile || item.foundLyrics) {
					try {
						if (item.lyricsFile) await saveLyrics(folderName, item.lyricsFile);
						else if (item.foundLyrics) await saveParsedLyrics(folderName, item.foundLyrics);
					} catch (err) {
						console.error("Failed to save lyrics:", err);
						lyricWarnings.push(item.title || item.file.name);
					}
				}

				succeeded++;
				uploadedIds.add(item.id);
				patchItem(item.id, cur => ({ ...cur, status: "done" }));
			} catch (err) {
				console.error("Failed to upload track:", item.file.name, err);
				const msg = err instanceof Error ? err.message : "Upload failed";
				failedTitles.push(item.title || item.file.name);
				patchItem(item.id, cur => ({ ...cur, status: "error", error: msg }));
			}
		}

		setUploadProgress(null);
		setUploading(false);

		// Remove successfully uploaded items from queue and revoke their object URLs
		setItems(prev => {
			for (const it of prev) {
				if (uploadedIds.has(it.id)) URL.revokeObjectURL(it.previewUrl);
			}
			const leftover = prev.filter(it => !uploadedIds.has(it.id));
			setActiveId(leftover[0]?.id ?? null);
			return leftover;
		});

		if (failedTitles.length > 0) {
			setNotice({
				kind: "error",
				text: `Uploaded ${succeeded} of ${pending.length}. Failed: ${failedTitles.join(", ")}.`,
				uploadedCount: succeeded,
			});
		} else if (lyricWarnings.length > 0) {
			setNotice({
				kind: "warn",
				text: `Uploaded ${succeeded} track${succeeded === 1 ? "" : "s"}, but lyrics couldn't be saved for ${lyricWarnings.join(", ")}.`,
				uploadedCount: succeeded,
			});
		} else {
			setNotice({
				kind: "success",
				text: succeeded === 1 ? "Track uploaded to My Music!" : `Uploaded ${succeeded} tracks to My Music!`,
				uploadedCount: succeeded,
			});
		}
	};

	const parsedArtists = useMemo(() => {
		if (!activeItem?.artist.trim()) return [];
		return activeItem.artist
			.split(",")
			.map(a => a.trim())
			.filter(Boolean);
	}, [activeItem?.artist]);

	const cardCls = `rounded-xl border ${dark ? "bg-[#ffffff07] border-[#ffffff18]" : "bg-[#00000007] border-[#00000018]"}`;
	const inputCls = `w-full px-3 py-2 rounded-lg text-sm font-medium text-(--text-primary) border outline-none duration-150 ${
		dark
			? "bg-[#ffffff0b] border-[#ffffff16] focus:border-(--accent) focus:bg-[#ffffff10]"
			: "bg-[#0000000a] border-[#00000018] focus:border-(--accent) focus:bg-[#0000000f]"
	}`;

	return (
		<div className="max-w-5xl mx-auto py-4 pb-16 flex flex-col gap-5">
			{/* Hidden inputs & audio preview element */}
			<input
				ref={audioInputRef}
				type="file"
				accept={AUDIO_ACCEPT}
				multiple
				className="hidden"
				onChange={e => {
					if (e.target.files) addAudioFiles(e.target.files);
					e.target.value = "";
				}}
			/>
			<input
				ref={replaceAudioInputRef}
				type="file"
				accept={AUDIO_ACCEPT}
				className="hidden"
				onChange={e => {
					const file = e.target.files?.[0];
					if (file) replaceActiveAudio(file);
					e.target.value = "";
				}}
			/>
			<input
				ref={coverInputRef}
				type="file"
				accept={IMAGE_ACCEPT}
				className="hidden"
				onChange={e => {
					const file = e.target.files?.[0];
					if (file && activeItem) void attachCoverFile(activeItem.id, file);
					e.target.value = "";
				}}
			/>
			<input
				ref={lyricsInputRef}
				type="file"
				accept={LYRICS_ACCEPT}
				className="hidden"
				onChange={e => {
					const file = e.target.files?.[0];
					if (file && activeItem) attachLyricsFile(activeItem.id, file);
					e.target.value = "";
				}}
			/>
			<audio
				ref={audioElRef}
				onTimeUpdate={e => setPreviewTime(e.currentTarget.currentTime)}
				onEnded={() => {
					setPreviewPlayingId(null);
					setPreviewTime(0);
				}}
				className="hidden"
			/>

			{/* Header */}
			<div className="flex flex-wrap items-end justify-between gap-3">
				<div>
					<HolyText as="h1" className="text-3xl font-bold text-(--text-primary)" text="Upload Music" />
					<HolyText as="p" className="mt-1 text-xs @tab-sm/tab:text-sm text-(--text-secondary)" text="Drop local audio files to auto-fill tags, cover art, and synced lyrics." />
				</div>
				{items.length > 0 && (
					<div className="flex items-center gap-2">
						<button
							type="button"
							disabled={uploading}
							onClick={() => audioInputRef.current?.click()}
							className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 border disabled:opacity-50 ${
								dark
									? "bg-[#ffffff0c] hover:bg-[#ffffff16] border-[#ffffff18] text-(--text-primary)"
									: "bg-[#0000000c] hover:bg-[#00000016] border-[#00000018] text-(--text-primary)"
							}`}
						>
							<PlusIcon className="size-3.5 stroke-current stroke-1" />
							<HolyText text="Add More" />
						</button>
						<button
							type="button"
							disabled={uploading}
							onClick={clearAll}
							className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 disabled:opacity-50 ${
								dark ? "bg-red-500/15 hover:bg-red-500/25 text-red-400" : "bg-red-500/15 hover:bg-red-500/25 text-red-600"
							}`}
						>
							<TrashIcon className="size-3.5" />
							<HolyText text="Clear" />
						</button>
					</div>
				)}
			</div>

			{/* Status / Completion Banner */}
			{notice && (
				<div
					className={`flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-xl border text-xs @tab-sm/tab:text-sm ${
						notice.kind === "success"
							? "border-emerald-500/35 bg-emerald-500/12 text-emerald-400"
							: notice.kind === "error"
								? "border-red-500/35 bg-red-500/12 text-red-400"
								: notice.kind === "warn"
									? "border-amber-500/35 bg-amber-500/12 text-amber-400"
									: "border-(--accent)/35 bg-(--accent)/12 text-(--accent)"
					}`}
				>
					<div className="flex items-center gap-2 min-w-0">
						{notice.kind === "success" ? (
							<CheckCircleIcon className="size-5 shrink-0" />
						) : notice.kind === "info" ? (
							<SparklesIcon className="size-4 shrink-0" />
						) : (
							<ExclamationTriangleIcon className="size-5 shrink-0" />
						)}
						<span className="font-medium break-words">{notice.text}</span>
					</div>
					<div className="flex items-center gap-2 shrink-0">
						{notice.uploadedCount && notice.uploadedCount > 0 ? (
							<button
								type="button"
								onClick={onGoToLibrary}
								className="px-3 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
							>
								<HolyText text="Open My Music" />
							</button>
						) : null}
						<button
							type="button"
							onClick={() => setNotice(null)}
							className="p-1 rounded-lg opacity-75 hover:opacity-100 cursor-pointer"
						>
							<XMarkIcon className="size-4" />
						</button>
					</div>
				</div>
			)}

			{/* Empty State: Full Interactive Dropzone */}
			{items.length === 0 ? (
				<div
					onDragOver={e => {
						e.preventDefault();
						setDragActive(true);
					}}
					onDragLeave={e => {
						if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragActive(false);
					}}
					onDrop={e => {
						e.preventDefault();
						setDragActive(false);
						if (e.dataTransfer.files?.length) addAudioFiles(e.dataTransfer.files);
					}}
					onClick={() => audioInputRef.current?.click()}
					className={`group flex flex-col items-center justify-center gap-4 px-6 py-16 rounded-xl border-2 border-dashed cursor-pointer text-center duration-150 ${
						dragActive
							? "border-(--accent) bg-(--accent)/12"
							: dark
								? "border-[#ffffff22] hover:border-(--accent)/70 bg-[#ffffff06] hover:bg-[#ffffff0b]"
								: "border-[#00000024] hover:border-(--accent)/70 bg-[#00000006] hover:bg-[#0000000b]"
					}`}
				>
					<div
						className={`flex items-center justify-center size-14 rounded-lg border duration-150 ${
							dragActive
								? "bg-(--accent) text-white border-(--accent)"
								: dark
									? "bg-[#ffffff0e] border-[#ffffff1a] text-(--accent) group-hover:scale-105"
									: "bg-[#0000000e] border-[#0000001a] text-(--accent) group-hover:scale-105"
						}`}
					>
						<ArrowUpTrayIcon className="size-6" />
					</div>
					<div className="flex flex-col gap-1 max-w-md">
						<HolyText as="h2" className="text-lg font-bold text-(--text-primary)" text={dragActive ? "Drop audio files to load" : "Drop audio files here"} />
						<HolyText
							as="p"
							className="text-xs @tab-sm/tab:text-sm text-(--text-secondary)"
							text="Upload a single song or drop an entire album at once. Tags, artwork, and lyrics are fetched automatically."
						/>
					</div>
					<button
						type="button"
						onClick={e => {
							e.stopPropagation();
							audioInputRef.current?.click();
						}}
						className="flex items-center gap-2 px-4 py-2.5 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
					>
						<FolderOpenIcon className="size-4" />
						<HolyText text="Browse Audio Files" />
					</button>
					<div className="flex flex-wrap items-center justify-center gap-1.5 pt-1 text-[11px] font-semibold text-(--text-tertiary)">
						{["MP3", "FLAC", "WAV", "OGG", "M4A"].map(fmt => (
							<span key={fmt} className={`px-2 py-0.5 rounded-md border ${dark ? "bg-[#ffffff08] border-[#ffffff12]" : "bg-[#00000008] border-[#00000012]"}`}>
								{fmt}
							</span>
						))}
					</div>
				</div>
			) : (
				<div
					onDragOver={e => {
						e.preventDefault();
						setDragActive(true);
					}}
					onDragLeave={e => {
						if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragActive(false);
					}}
					onDrop={e => {
						e.preventDefault();
						setDragActive(false);
						if (e.dataTransfer.files?.length) addAudioFiles(e.dataTransfer.files);
					}}
					className={`flex flex-col gap-5 rounded-xl duration-150 ${dragActive ? "ring-2 ring-(--accent) ring-offset-4 ring-offset-transparent" : ""}`}
				>
					{/* Multi-Track Queue Strip (when 2+ tracks queued) */}
					{items.length > 1 && (
						<div className={`${cardCls} p-3.5 flex flex-col gap-3`}>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<HolyText as="h2" className="text-xs font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Upload Queue" />
									<span className={`px-1.5 py-0.5 rounded-md text-[11px] font-bold tabular-nums ${dark ? "bg-[#ffffff14] text-(--text-primary)" : "bg-[#00000014] text-(--text-primary)"}`}>
										{items.length}
									</span>
								</div>
								<div className="flex flex-wrap items-center gap-1.5">
									{activeItem && (activeItem.album || activeItem.cover !== false) && (
										<button
											type="button"
											disabled={uploading}
											onClick={applyAlbumAndCoverToAll}
											className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 disabled:opacity-50 ${
												dark ? "bg-[#ffffff10] hover:bg-[#ffffff1a] text-(--text-secondary) hover:text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001a] text-(--text-secondary) hover:text-(--text-primary)"
											}`}
										>
											<HolyText text="Apply Album & Cover to All" />
										</button>
									)}
									<button
										type="button"
										disabled={uploading || items.every(i => i.lookup.searching)}
										onClick={findAllOnline}
										className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 disabled:opacity-50 ${
											dark ? "bg-[#ffffff10] hover:bg-[#ffffff1a] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001a] text-(--text-primary)"
										}`}
									>
										<SparklesIcon className="size-3.5 text-(--accent)" />
										<HolyText text="Find All Online" />
									</button>
								</div>
							</div>

							<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-lg/tab:grid-cols-3 gap-2 max-h-52 overflow-y-auto pr-0.5">
								{items.map((item, idx) => {
									const selected = activeItem?.id === item.id;
									return (
										<div
											key={item.id}
											onClick={() => setActiveId(item.id)}
											className={`group flex items-center gap-2.5 p-2 rounded-lg border cursor-pointer duration-150 ${
												selected
													? "bg-(--accent)/12 border-(--accent) ring-1 ring-(--accent)"
													: dark
														? "bg-[#ffffff07] hover:bg-[#ffffff10] border-[#ffffff14]"
														: "bg-[#00000007] hover:bg-[#00000010] border-[#00000014]"
											}`}
										>
											<div className={`relative size-10 rounded-md overflow-hidden shrink-0 flex items-center justify-center border ${dark ? "bg-(--primary) border-[#ffffff14]" : "bg-(--primary) border-[#00000014]"}`}>
												{item.cover !== false ? (
													<img src={item.cover} alt="" className="size-full object-cover" />
												) : (
													<MusicalNoteIcon className="size-4 text-(--text-tertiary)" />
												)}
											</div>
											<div className="min-w-0 flex-1">
												<div className="text-xs font-bold text-(--text-primary) truncate">{item.title || item.file.name}</div>
												<div className="flex items-center gap-1.5 text-[11px] text-(--text-tertiary) truncate">
													<span className="truncate">{item.artist || `#${idx + 1}`}</span>
													{item.duration != null && <span className="shrink-0 tabular-nums">· {formatTime(item.duration)}</span>}
												</div>
											</div>
											<div className="flex items-center gap-1 shrink-0">
												{item.lookup.searching && <span className="size-2 rounded-full bg-(--accent) animate-pulse" />}
												{item.status === "error" && <ExclamationTriangleIcon className="size-4 text-red-400" />}
												<button
													type="button"
													disabled={uploading}
													onClick={e => {
														e.stopPropagation();
														removeItem(item.id);
													}}
													className={`p-1 rounded-md opacity-60 hover:opacity-100 cursor-pointer disabled:opacity-30 ${dark ? "hover:bg-[#ffffff18]" : "hover:bg-[#00000018]"}`}
												>
													<XMarkIcon className="size-3.5" />
												</button>
											</div>
										</div>
									);
								})}
							</div>
						</div>
					)}

					{/* Main Two-Column Studio Workspace */}
					{activeItem && (
						<div className="grid grid-cols-1 @tab-lg/tab:grid-cols-[minmax(0,1fr)_320px] gap-5 items-start">
							{/* Left Column: Audio File + Metadata + Lyrics */}
							<div className="flex flex-col gap-4 min-w-0">
								{/* Active Audio File & Preview Card */}
								<div className={`${cardCls} p-4 flex flex-col gap-3`}>
									<div className="flex items-center gap-3">
										<button
											ref={previewBtnRef}
											{...previewBtnAttrs}
											type="button"
											onClick={togglePreview}
											className="flex items-center justify-center size-11 rounded-lg bg-(--accent) text-white hover:brightness-110 shrink-0 cursor-pointer duration-150"
										>
											{previewPlayingId === activeItem.id ? <PauseIcon className="size-5" /> : <PlayIcon className="size-5 translate-x-0.5" />}
										</button>
										<div className="min-w-0 flex-1">
											{/* File name: a data value. */}
											<div className="text-sm font-bold text-(--text-primary) truncate">{activeItem.file.name}</div>
											<div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-xs text-(--text-tertiary)">
												<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${dark ? "bg-[#ffffff12] text-(--text-secondary)" : "bg-[#00000012] text-(--text-secondary)"}`}>
													{extOf(activeItem.file.name)}
												</span>
												<span className="tabular-nums">{formatFileSize(activeItem.file.size)}</span>
												<span>·</span>
												<span className="tabular-nums">{formatTime(activeItem.duration)}</span>
												{activeItem.readingTags && (
													<span className="text-(--accent) animate-pulse">
														· <HolyText text="Reading tags..." />
													</span>
												)}
											</div>
										</div>
										<div className="flex items-center gap-1.5 shrink-0">
											<button
												type="button"
												disabled={uploading}
												onClick={() => replaceAudioInputRef.current?.click()}
												className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 disabled:opacity-50 ${
													dark ? "bg-[#ffffff10] hover:bg-[#ffffff1a] text-(--text-secondary) hover:text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001a] text-(--text-secondary) hover:text-(--text-primary)"
												}`}
											>
												<HolyText text="Replace" />
											</button>
											{items.length === 1 && (
												<button
													type="button"
													disabled={uploading}
													onClick={() => removeItem(activeItem.id)}
													className={`p-1.5 rounded-lg text-(--text-tertiary) hover:text-red-400 cursor-pointer duration-150 disabled:opacity-50 ${
														dark ? "hover:bg-[#ffffff12]" : "hover:bg-[#00000012]"
													}`}
												>
													<XMarkIcon className="size-4" />
												</button>
											)}
										</div>
									</div>

									{/* Mini Scrub Bar when previewing or paused mid-track */}
									{(previewPlayingId === activeItem.id || previewTime > 0) && activeItem.duration ? (
										<div className="flex items-center gap-2.5 text-[11px] text-(--text-tertiary) tabular-nums">
											<span>{formatTime(previewTime)}</span>
											<Slider
												min={0}
												max={activeItem.duration}
												step={0.1}
												value={Math.min(previewTime, activeItem.duration)}
												size="compact"
												thumbOnHover={false}
												trackClassName={dark ? "bg-[#ffffff1c]" : "bg-[#00000018]"}
												className="flex-1"
												onChange={t => {
													setPreviewTime(t);
													if (audioElRef.current) audioElRef.current.currentTime = t;
												}}
											/>
											<span>{formatTime(activeItem.duration)}</span>
										</div>
									) : null}

									{activeItem.error && (
										<div className="flex items-center gap-2 px-3 py-2 rounded-lg border border-red-500/30 bg-red-500/12 text-xs text-red-400">
											<ExclamationTriangleIcon className="size-4 shrink-0" />
											<span>{activeItem.error}</span>
										</div>
									)}
								</div>

								{/* Metadata Editor Card */}
								<div className={`${cardCls} p-4 @tab-sm/tab:p-5 flex flex-col gap-4`}>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<HolyText as="h2" className="text-xs font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Track Details" />
										<button
											type="button"
											disabled={uploading || activeItem.lookup.searching}
											onClick={() => void runLookupForItem(activeItem.id)}
											className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 border disabled:opacity-50 disabled:cursor-wait ${
												dark
													? "bg-[#ffffff0c] hover:bg-[#ffffff16] border-[#ffffff18] text-(--text-primary)"
													: "bg-[#0000000c] hover:bg-[#00000016] border-[#00000018] text-(--text-primary)"
											}`}
										>
											<MagnifyingGlassIcon className={`size-3.5 text-(--accent) ${activeItem.lookup.searching ? "animate-pulse" : ""}`} />
											<HolyText text={activeItem.lookup.searching ? "Searching..." : "Find Info Online"} />
										</button>
									</div>

									{activeItem.lookup.message && (
										<div
											className={`px-3 py-2 rounded-lg text-xs border ${
												activeItem.lookup.searching
													? "border-(--accent)/30 bg-(--accent)/10 text-(--accent) animate-pulse"
													: dark
														? "border-[#ffffff12] bg-[#ffffff06] text-(--text-secondary)"
														: "border-[#00000012] bg-[#00000006] text-(--text-secondary)"
											}`}
										>
											{activeItem.lookup.message}
										</div>
									)}

									<div className="flex flex-col gap-3.5">
										<label className="flex flex-col gap-1.5">
											<HolyText as="span" className="text-xs font-semibold text-(--text-secondary)" text="Title" />
											{/* Track title: a form value. */}
											<input
												ref={titleInputRef}
												{...titleAttrs}
												type="text"
												value={activeItem.title}
												onChange={e => patchItem(activeItem.id, item => ({ ...item, title: e.target.value }))}
												className={inputCls}
											/>
										</label>

										<div className="flex flex-col gap-1.5">
											<label className="flex flex-col gap-1.5">
												<div className="flex items-center justify-between gap-2">
													<HolyText as="span" className="text-xs font-semibold text-(--text-secondary)" text="Artist(s)" />
													<HolyText as="span" className="text-[11px] text-(--text-tertiary)" text="Separate multiple artists with commas" />
												</div>
												{/* Track artist(s): a form value. */}
												<input
													ref={artistInputRef}
													{...artistAttrs}
													type="text"
													value={activeItem.artist}
													onChange={e => patchItem(activeItem.id, item => ({ ...item, artist: e.target.value }))}
													className={inputCls}
												/>
											</label>
											{parsedArtists.length > 1 && (
												<div className="flex flex-wrap gap-1 pt-0.5">
													{parsedArtists.map((name, i) => (
														<span
															key={`${name}-${i}`}
															className={`px-2 py-0.5 rounded-md text-[11px] font-semibold border ${
																dark ? "bg-[#ffffff0c] border-[#ffffff14] text-(--text-secondary)" : "bg-[#0000000c] border-[#00000014] text-(--text-secondary)"
															}`}
														>
															{name}
														</span>
													))}
												</div>
											)}
										</div>

										<label className="flex flex-col gap-1.5">
											<HolyText as="span" className="text-xs font-semibold text-(--text-secondary)" text="Album" />
											{/* Album name: a form value. */}
											<input
												ref={albumInputRef}
												{...albumAttrs}
												type="text"
												value={activeItem.album}
												onChange={e => patchItem(activeItem.id, item => ({ ...item, album: e.target.value }))}
												className={inputCls}
											/>
										</label>

										<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 gap-3.5">
											<label className="flex flex-col gap-1.5">
												<HolyText as="span" className="text-xs font-semibold text-(--text-secondary)" text="Genre(s)" />
												{/* Genre: a form value. */}
												<input
													ref={genreInputRef}
													{...genreAttrs}
													type="text"
													value={activeItem.genre}
													onChange={e => patchItem(activeItem.id, item => ({ ...item, genre: e.target.value }))}
													className={inputCls}
												/>
											</label>
											<label className="flex flex-col gap-1.5">
												<HolyText as="span" className="text-xs font-semibold text-(--text-secondary)" text="Year" />
												{/* Release year: a form value. */}
												<input
													ref={yearInputRef}
													{...yearAttrs}
													type="text"
													inputMode="numeric"
													value={activeItem.year}
													onChange={e => patchItem(activeItem.id, item => ({ ...item, year: e.target.value }))}
													className={inputCls}
												/>
											</label>
										</div>
									</div>
								</div>

								{/* Lyrics Card */}
								<div
									onDragOver={e => {
										e.preventDefault();
										e.stopPropagation();
										setLyricsDragActive(true);
									}}
									onDragLeave={e => {
										if (!e.currentTarget.contains(e.relatedTarget as Node)) setLyricsDragActive(false);
									}}
									onDrop={e => {
										e.preventDefault();
										e.stopPropagation();
										setLyricsDragActive(false);
										const file = e.dataTransfer.files?.[0];
										if (file) attachLyricsFile(activeItem.id, file);
									}}
									className={`rounded-xl border p-4 flex flex-col gap-3 duration-150 ${
										lyricsDragActive
											? "border-(--accent) bg-(--accent)/10"
											: dark
												? "bg-[#ffffff07] border-[#ffffff18]"
												: "bg-[#00000007] border-[#00000018]"
									}`}
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="flex items-center gap-2">
											<DocumentTextIcon className="size-4 text-(--text-tertiary)" />
											<HolyText as="h2" className="text-xs font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Lyrics" />
											{activeItem.lyricsFile ? (
												<span className="px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase bg-emerald-500/20 text-emerald-400">
													{extOf(activeItem.lyricsFile.name)}
												</span>
											) : activeItem.foundLyrics ? (
												<span className="px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase bg-(--accent)/20 text-(--accent)">
													<HolyText text={activeItem.foundLyrics.synced ? "Synced" : "Plain"} />
												</span>
											) : null}
										</div>

										<div className="flex items-center gap-1.5">
											<button
												type="button"
												disabled={uploading}
												onClick={() => lyricsInputRef.current?.click()}
												className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 disabled:opacity-50 ${
													dark ? "bg-[#ffffff10] hover:bg-[#ffffff1a] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001a] text-(--text-primary)"
												}`}
											>
												<HolyText text={activeItem.lyricsFile || activeItem.foundLyrics ? "Replace File" : "Attach Lyrics"} />
											</button>
											{(activeItem.lyricsFile || activeItem.foundLyrics) && (
												<button
													type="button"
													disabled={uploading}
													onClick={() =>
														patchItem(activeItem.id, item =>
															item.lyricsFile ? { ...item, lyricsFile: null } : { ...item, foundLyrics: null }
														)
													}
													className={`p-1.5 rounded-lg text-(--text-tertiary) hover:text-red-400 cursor-pointer duration-150 disabled:opacity-50 ${
														dark ? "hover:bg-[#ffffff12]" : "hover:bg-[#00000012]"
													}`}
												>
													<XMarkIcon className="size-4" />
												</button>
											)}
										</div>
									</div>

									{activeItem.lyricsFile ? (
										<div className="text-xs text-(--text-secondary) truncate">
											<HolyText text="Attached file:" /> <span className="font-semibold text-(--text-primary)">{activeItem.lyricsFile.name}</span>
										</div>
									) : activeItem.foundLyrics ? (
										<div className="flex flex-col gap-2">
											<div className="flex items-center justify-between gap-2 text-xs text-(--text-secondary)">
												<span>
													<HolyText text="Found online:" /> {lyricsSummary(activeItem.foundLyrics)} ({activeItem.foundLyrics.lines.length} <HolyText text="lines" />)
												</span>
												<button
													type="button"
													onClick={() => setLyricsPreviewOpen(v => !v)}
													className="inline-flex items-center gap-1 font-semibold text-(--accent) hover:underline cursor-pointer shrink-0"
												>
													<HolyText text={lyricsPreviewOpen ? "Hide Preview" : "Preview"} />
													<ChevronDownIcon className={`size-3.5 stroke-current stroke-[1.5] duration-150 ${lyricsPreviewOpen ? "rotate-180" : ""}`} />
												</button>
											</div>
											{lyricsPreviewOpen && (
												<div
													className={`max-h-44 overflow-y-auto p-3 rounded-lg border text-xs leading-relaxed flex flex-col gap-1 ${
														dark ? "bg-[#00000030] border-[#ffffff12] text-(--text-secondary)" : "bg-[#00000008] border-[#00000012] text-(--text-secondary)"
													}`}
												>
													{activeItem.foundLyrics.lines.slice(0, 60).map((line, idx) => (
														<div key={idx} className="flex items-baseline gap-2">
															{line.time != null && <span className="font-mono text-[10px] text-(--text-tertiary) shrink-0">{formatLrcTimestamp(line.time)}</span>}
															<span>{line.text || "♪"}</span>
														</div>
													))}
													{activeItem.foundLyrics.lines.length > 60 && (
														<div className="text-[11px] italic text-(--text-tertiary) pt-1">
															+{activeItem.foundLyrics.lines.length - 60} <HolyText text="more lines" />
														</div>
													)}
												</div>
											)}
										</div>
									) : (
										<HolyText as="p" className="text-xs text-(--text-tertiary)" text="Drop an LRC, SRT, or TXT file here, or use Find Info Online to fetch synced lyrics." />
									)}
								</div>
							</div>

							{/* Right Column: Artwork, Live Track Preview & Primary Upload CTA */}
							<div className="flex flex-col gap-4 @tab-lg/tab:sticky @tab-lg/tab:top-4">
								{/* Artwork & Live Preview Card */}
								<div className={`${cardCls} p-4 flex flex-col gap-4 overflow-hidden`}>
									<HolyText as="h2" className="text-xs font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Artwork & Preview" />

									{/* Square Cover Picker */}
									<div
										onDragOver={e => {
											e.preventDefault();
											e.stopPropagation();
											setCoverDragActive(true);
										}}
										onDragLeave={e => {
											if (!e.currentTarget.contains(e.relatedTarget as Node)) setCoverDragActive(false);
										}}
										onDrop={e => {
											e.preventDefault();
											e.stopPropagation();
											setCoverDragActive(false);
											const file = e.dataTransfer.files?.[0];
											if (file) void attachCoverFile(activeItem.id, file);
										}}
										onClick={() => coverInputRef.current?.click()}
										className={`group relative aspect-square w-full rounded-xl overflow-hidden cursor-pointer border duration-150 flex items-center justify-center ${
											coverDragActive
												? "border-(--accent) ring-2 ring-(--accent) bg-(--accent)/10"
												: dark
													? "bg-(--primary) border-[#ffffff18] hover:border-(--accent)/70"
													: "bg-(--primary) border-[#00000018] hover:border-(--accent)/70"
										}`}
									>
										{activeItem.cover !== false ? (
											<>
												<img src={activeItem.cover} alt="" className="size-full object-cover group-hover:scale-[1.02] duration-200" />
												<div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 flex flex-col items-center justify-center gap-1.5 text-white duration-150">
													<PhotoIcon className="size-6" />
													<HolyText as="span" className="text-xs font-bold" text="Change Artwork" />
												</div>
												<button
													ref={removeCoverRef}
													{...removeCoverAttrs}
													type="button"
													onClick={e => {
														e.stopPropagation();
														patchItem(activeItem.id, item => ({ ...item, cover: false }));
													}}
													className="absolute top-2.5 right-2.5 z-10 flex items-center justify-center size-7 rounded-lg bg-black/70 text-white/85 hover:text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer duration-150"
												>
													<XMarkIcon className="size-4" />
												</button>
											</>
										) : (
											<div className="flex flex-col items-center justify-center gap-2 p-6 text-center text-(--text-tertiary) group-hover:text-(--text-primary) duration-150">
												<PhotoIcon className="size-9 opacity-70" />
												<HolyText as="span" className="text-sm font-semibold" text="Add Album Artwork" />
												<HolyText as="span" className="text-[11px] opacity-75" text="Click or drop PNG, JPG, or WebP" />
											</div>
										)}
									</div>

									{/* Live Track Info Preview */}
									<div className="flex flex-col gap-0.5 min-w-0">
										<div className="text-base font-bold text-(--text-primary) truncate">
											{activeItem.title.trim() || <HolyText text="Untitled Track" />}
										</div>
										<div className="text-xs font-medium text-(--text-secondary) truncate">
											{activeItem.artist.trim() || <HolyText text="Unknown Artist" />}
										</div>
										<div className="text-[11px] text-(--text-tertiary) truncate">
											{[activeItem.album.trim(), activeItem.year.trim(), activeItem.duration != null ? formatTime(activeItem.duration) : ""].filter(Boolean).join(" · ") || (
												<HolyText text="No album metadata yet" />
											)}
										</div>
									</div>

									{/* Readiness Badges */}
									<div className={`pt-3 border-t flex flex-wrap gap-1.5 text-[11px] font-semibold ${dark ? "border-[#ffffff12]" : "border-[#00000014]"}`}>
										<span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-400">
											<CheckCircleIcon className="size-3.5" />
											<HolyText text="Audio" />
										</span>
										<span
											className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md ${
												activeItem.cover !== false
													? "bg-emerald-500/15 text-emerald-400"
													: dark
														? "bg-[#ffffff0e] text-(--text-tertiary)"
														: "bg-[#0000000e] text-(--text-tertiary)"
											}`}
										>
											<PhotoIcon className="size-3.5" />
											<HolyText text={activeItem.cover !== false ? "Artwork" : "No Art"} />
										</span>
										<span
											className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md ${
												activeItem.lyricsFile || activeItem.foundLyrics
													? "bg-emerald-500/15 text-emerald-400"
													: dark
														? "bg-[#ffffff0e] text-(--text-tertiary)"
														: "bg-[#0000000e] text-(--text-tertiary)"
											}`}
										>
											<DocumentTextIcon className="size-3.5" />
											<HolyText text={activeItem.lyricsFile ? "Lyrics File" : activeItem.foundLyrics ? (activeItem.foundLyrics.synced ? "Synced Lyrics" : "Plain Lyrics") : "No Lyrics"} />
										</span>
									</div>
								</div>

								{/* Upload Action Card */}
								<div className={`${cardCls} p-4 flex flex-col gap-3`}>
									{uploadProgress && (
										<div className="flex flex-col gap-1.5">
											<div className="flex items-center justify-between text-xs font-semibold">
												<span className="truncate text-(--text-secondary)">{uploadProgress.currentTitle}</span>
												<span className="text-(--accent) tabular-nums shrink-0">
													{uploadProgress.done + 1}/{uploadProgress.total}
												</span>
											</div>
											<div className={`w-full h-1.5 rounded-full overflow-hidden ${dark ? "bg-[#ffffff14]" : "bg-[#00000014]"}`}>
												<div
													className="h-full bg-(--accent) transition-all duration-200 rounded-full"
													style={{ width: `${Math.round(((uploadProgress.done + 0.5) / uploadProgress.total) * 100)}%` }}
												/>
											</div>
										</div>
									)}

									<button
										type="button"
										disabled={uploading || items.length === 0}
										onClick={() => void uploadAll()}
										className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer disabled:opacity-50 disabled:cursor-wait duration-150"
									>
										<ArrowUpTrayIcon className="size-4" />
										{uploading ? (
											<HolyText text="Uploading..." />
										) : items.length > 1 ? (
											<span>
												<HolyText text="Upload All" /> ({items.length})
											</span>
										) : (
											<HolyText text="Upload Track" />
										)}
									</button>
								</div>
							</div>
						</div>
					)}
				</div>
			)}
		</div>
	);
};
