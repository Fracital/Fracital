import { useEffect, useRef, useState } from "react";
import { useMusicStore, useSettingsStore, useTabsStore } from "../../store";
import { ArrowUpOnSquareIcon, BarsArrowUpIcon, DocumentTextIcon, MagnifyingGlassIcon, MusicalNoteIcon, PhotoIcon, PlayIcon, QueueListIcon, RectangleGroupIcon, SignalIcon, TrashIcon } from "@heroicons/react/24/solid";
import { MusicPath, type Track } from "../../types";
import { createId } from "@paralleldrive/cuid2";
import { ContextMenu, type MenuItem } from "../../components/ContextMenu";
import { SlidingPillGroup } from "../../components/common/SlidingPillGroup";
import { LYRICS_ACCEPT, LYRICS_PROVIDER_NAMES, findOnlineLyrics, readLocalLyrics, saveLyrics, saveParsedLyrics, type Lyrics, type SongQuery } from "../../libs/lyrics";
import { TRACK_INFO_SOURCE_LABELS, fetchCoverDataUrl, findTrackInfo, guessFromFileName } from "../../libs/trackInfo";
import { splitArtistCredit } from "../../libs/artistCredit";
import { DigitalLibrary } from "../DigitalLibrary";
import { getPageFromUrl, updatePageTab } from "../../libs/aboutPages";
import { MusicPlayer } from "./MusicPlayer";
import { MusicUploader } from "./MusicUploader";

export { readTags, type AudioTags } from "./MusicUploader";

type MusicSection = "digilib" | "library" | "upload" | "player";
const SECTIONS: MusicSection[] = ["digilib", "library", "upload", "player"];
const SECTION_TITLES: Record<MusicSection, string> = { digilib: "Music", library: "My Music", upload: "Upload Music", player: "Now Playing" };

/** `about:music?digilib&artist=1` → section "digilib" + that section's own params (player: its mode). */
function parseMusicQuery(query: string | undefined): { section: MusicSection; sub: string | undefined } {
	const [key, ...rest] = (query ?? "").split("&");
	if (SECTIONS.includes(key as MusicSection)) return { section: key as MusicSection, sub: rest.join("&") || undefined };
	return { section: "digilib", sub: query || undefined };
}

interface MusicLibraryProps {
	query: string | undefined;
}

// Placeholder values written by tag readers and older uploads count as missing.
const isBlankTag = (value: unknown) => {
	const text = (Array.isArray(value) ? value.join(", ") : String(value ?? "")).trim();
	return !text || /^(unknown( (artist|album|genre|year))?|untitled|null|false)$/i.test(text);
};

const lyricsSummary = (lyrics: Lyrics) => `${lyrics.wordSynced ? "word-synced" : lyrics.synced ? "synced" : "plain"} lyrics from ${LYRICS_PROVIDER_NAMES[lyrics.source] ?? lyrics.source}`;

export const MusicLibrary = ({ query }: MusicLibraryProps) => {
	const settings = useSettingsStore(state => state.settings);
	const playList = useMusicStore(state => state.playList);
	/** Plays an upload and replaces the queue with the uploads after it. */
	const playUpload = (song: Track) => playList(library, Math.max(0, library.indexOf(song)));
	const addTrack = useMusicStore(state => state.addTrack);
	const removeTrack = useMusicStore(state => state.removeTrack);
	const playNext = useMusicStore(state => state.playNext);

	const currentTrack = useMusicStore(state => state.currentTrack);
	const initial = parseMusicQuery(query);
	const [page, setPageState] = useState<MusicSection>(initial.section);
	/** The Digital Library's own params; kept while other sections are open so it doesn't reset. */
	const [digiQuery, setDigiQuery] = useState(initial.section === "digilib" ? initial.sub : undefined);
	const [homeResetKey, setHomeResetKey] = useState(0);
	const [playerMode, setPlayerMode] = useState(initial.section === "player" ? initial.sub : undefined);
	// Follow the tab URL (back/forward, links from the player and artist pages).
	const [prevQuery, setPrevQuery] = useState(query);
	if (query !== prevQuery) {
		setPrevQuery(query);
		const next = parseMusicQuery(query);
		setPageState(next.section);
		if (next.section === "digilib") setDigiQuery(next.sub);
		if (next.section === "player") setPlayerMode(next.sub);
	}
	const rootRef = useRef<HTMLDivElement>(null);
	/** Switches section and reflects it in the tab URL. */
	const setpage = (section: string) => {
		const key = section as MusicSection;
		const autoVideo = key === "player" && !!useMusicStore.getState().currentTrack?.videoId;
		setPageState(key);
		if (autoVideo) setPlayerMode("video");
		const { tabs } = useTabsStore.getState();
		const ownId = rootRef.current?.closest("[data-tab-frame]")?.getAttribute("data-tab-frame");
		const tab = (ownId ? tabs.find(t => t.id === ownId) : undefined) ?? tabs.find(t => t.current && getPageFromUrl(t.url) === "music");
		if (!tab) return;
		const q = key === "digilib" ? ["digilib", digiQuery].filter(Boolean).join("&") : autoVideo ? "player&video" : key;
		updatePageTab(tab.id, "music", { query: q, title: SECTION_TITLES[key] });
	};
	const [contextMenu, setContextMenu] = useState<null | { x: number; y: number; visible: boolean; align?: "start" | "end"; items: MenuItem[] }>(null);

	const [library, setLibrary] = useState<Track[]>([]);
	const [uploadFormats, setUploadFormats] = useState<Record<string, string>>({});

	/**
	 * Each song folder's audio as a blob URL, with its id, kept while the audio file is unchanged (same name, size and
	 * time): a re-read (the folder changes on every upload, tag or lyrics edit) reuses them instead of reading every
	 * song's whole file again, and a song that's gone gives its memory back.
	 */
	const audioCache = useRef(new Map<string, { stamp: string; id: string; src: string }>());

	useEffect(() => {
		let alive = true;
		let timer = 0;
		let watcher: { close: () => void } | undefined;
		const cache = audioCache.current;
		/** Frees a blob URL unless the player still has the song (playing, queued or in the list it shows). */
		const release = (src: string) => {
			const { currentTrack, queue, playedHistory } = useMusicStore.getState();
			if (currentTrack?.src === src || queue.some(t => t.src === src) || playedHistory.some(t => t.src === src)) return;
			URL.revokeObjectURL(src);
		};

		const readLibraryOnce = async () => {
			try {
				const folders = await window.fr.fs.promises.readdir(MusicPath);
				const songs: Track[] = [];
				const formats: Record<string, string> = {};
				const present = new Set<string>();

				for (const folderName of folders) {
					try {
						const folderPath = `${MusicPath}/${folderName}`;
						const entries = await window.fr.fs.promises.readdir(folderPath);

						const audioFileName = entries.find(name => /^audio\.(mp3|flac|wav|ogg|m4a)$/i.test(name));
						if (!audioFileName) continue;

						const extension = audioFileName.split(".").pop()?.toLowerCase();
						const audioPath = `${folderPath}/${audioFileName}`;
						const stat = await window.fr.fs.promises.stat(audioPath).catch(() => null);
						const stamp = stat ? `${audioFileName}:${stat.size}:${new Date(stat.mtime).getTime()}` : "";
						let audio = cache.get(folderName);
						if (!audio || !stamp || audio.stamp !== stamp) {
							const audioData = await window.fr.fs.promises.readFile(audioPath);
							const mimeType = extension === "mp3" ? "audio/mpeg" : extension === "wav" ? "audio/wav" : extension === "ogg" ? "audio/ogg" : extension === "m4a" ? "audio/mp4" : "application/octet-stream";
							if (audio) release(audio.src);
							audio = { stamp, id: audio?.id ?? createId(), src: URL.createObjectURL(new Blob([audioData], { type: mimeType })) };
							cache.set(folderName, audio);
						}
						if (extension) formats[audio.id] = extension.toUpperCase();
						present.add(folderName);
						const blobUrl = audio.src;

						let tagsFromJson = {};
						if (entries.includes("tags.json")) {
							try {
								const tagsJsonData = await window.fr.fs.promises.readFile(`${folderPath}/tags.json`, "utf8");
								tagsFromJson = JSON.parse(tagsJsonData);
							} catch {}
						}

						const mergedTags = {
							id: audio.id,
							folderName: folderName,
							// @ts-expect-error
							title: tagsFromJson.title || folderName,
							// @ts-expect-error
							artists: tagsFromJson.artists || "Unknown Artist",
							// @ts-expect-error
							album: tagsFromJson.album || "Unknown Album",
							// @ts-expect-error
							genre: tagsFromJson.genre || "Unknown Genre",
							// @ts-expect-error
							year: tagsFromJson.year || "Unknown Year",
							// @ts-expect-error
							cover: tagsFromJson.cover || null,
							explicit: false,
							src: blobUrl,
						};

						songs.push(mergedTags);
					} catch (err) {
						console.error("Error reading folder:", folderName, err);
					}
				}

				// Songs no longer in the folder.
				for (const [folderName, audio] of cache) {
					if (present.has(folderName)) continue;
					cache.delete(folderName);
					release(audio.src);
				}
				if (!alive) return;
				setUploadFormats(formats);
				setLibrary(prevLibrary => {
					const newJson = JSON.stringify(songs);
					const prevJson = JSON.stringify(prevLibrary);
					return newJson !== prevJson ? songs : prevLibrary;
				});
			} catch (err) {
				console.error("Failed to read music directory:", err);
			}
		};

		// One read at a time: two at once (the watcher reads at once and again a second later) would each make a URL for a new song.
		let reading: Promise<void> = Promise.resolve();
		const readLibrary = () => {
			reading = reading.then(readLibraryOnce);
			return reading;
		};

		const watch = () => {
			try {
				// @ts-expect-error types
				watcher = window.fr.fs.watch(MusicPath, { recursive: true }, () => {
					watcher?.close();
					watcher = undefined;
					void readLibrary();
					// An upload writes several files: re-read once it settles, then keep watching.
					timer = window.setTimeout(() => {
						if (!alive) return;
						void readLibrary();
						watch();
					}, 1000);
				});
			} catch (err) {
				console.error("Failed to watch music directory:", err);
			}
		};

		// The virtual filesystem (window.fr) isn't there until the app finishes booting. App starts
		// booting in its own effect, which runs after ours on first mount, so wait for it to begin too.
		const start = async () => {
			for (let i = 0; !window.appReady && alive && i < 200; i++) await new Promise(r => window.setTimeout(r, 50));
			await window.appReady?.catch(() => undefined);
			if (!alive || !window.fr?.fs) return;
			void readLibrary();
			watch();
		};
		void start();

		return () => {
			alive = false;
			window.clearTimeout(timer);
			watcher?.close();
			for (const audio of cache.values()) release(audio.src);
			cache.clear();
		};
	}, []);

	/** Library action: fills missing tags, cover art and lyrics for a song already in the library. */
	const findOnlineForSong = async (song: Track) => {
		setContextMenu(null);
		if (!song.folderName) {
			window.fr.dialog.alert({ title: "Error", message: "Cannot look up this song: folder information missing." });
			return;
		}
		const folderName = song.folderName;
		const folderPath = `${MusicPath}/${folderName}`;

		let tags: Record<string, unknown> = {};
		try {
			tags = JSON.parse(await window.fr.fs.promises.readFile(`${folderPath}/tags.json`, "utf8"));
		} catch {
			tags = {};
		}

		const guess = guessFromFileName(folderName);
		const title = isBlankTag(tags.title) ? guess.title : String(tags.title);
		const artist = isBlankTag(tags.artists) ? guess.artist : Array.isArray(tags.artists) ? tags.artists.join(", ") : String(tags.artists);
		const local = await readLocalLyrics(song);
		const songQuery: SongQuery = { title, artist, duration: local.duration };

		const [info, lyrics] = await Promise.all([findTrackInfo(songQuery), local.lyrics ? Promise.resolve(null) : findOnlineLyrics(songQuery)]);

		const filled: string[] = [];
		if (info) {
			const setTag = (key: string, value: unknown, label: string) => {
				if (value && isBlankTag(tags[key])) {
					tags[key] = value;
					filled.push(label);
				}
			};
			setTag("title", info.title, "title");
			setTag("artists", splitArtistCredit(info.artist), "artist");
			setTag("album", info.album, "album");
			setTag("genre", info.genre, "genre");
			setTag("year", info.year, "year");
			if (info.coverUrl && isBlankTag(tags.cover)) {
				try {
					tags.cover = await fetchCoverDataUrl(info.coverUrl);
					filled.push("cover");
				} catch (err) {
					console.warn("Failed to download cover:", err);
				}
			}
		}

		try {
			if (filled.length) await window.fr.fs.promises.writeFile(`${folderPath}/tags.json`, JSON.stringify(tags, null, 2));
			if (lyrics) await saveParsedLyrics(folderName, lyrics);
		} catch (err) {
			console.error("Failed to save song info:", err);
			window.fr.dialog.alert({ title: "Error", message: "Found info online but couldn't save it." });
			return;
		}

		if (filled.length) {
			const updated: Partial<Track> = {};
			if (filled.includes("title")) updated.title = String(tags.title);
			if (filled.includes("artist")) updated.artists = tags.artists as string[];
			if (filled.includes("album")) updated.album = String(tags.album);
			if (filled.includes("genre")) updated.genre = String(tags.genre);
			if (filled.includes("year")) updated.year = String(tags.year);
			if (filled.includes("cover")) updated.cover = String(tags.cover);
			setLibrary(prev => prev.map(s => (s.id === song.id ? { ...s, ...updated } : s)));
		}

		const parts: string[] = [];
		if (info) parts.push(filled.length ? `Added ${filled.join(", ")} from ${TRACK_INFO_SOURCE_LABELS[info.source]}.` : `Found "${song.title}" on ${TRACK_INFO_SOURCE_LABELS[info.source]}, but its info is already complete.`);
		if (lyrics) parts.push(`Saved ${lyricsSummary(lyrics)}.`);
		else if (local.lyrics) parts.push("It already has lyrics.");
		window.fr.dialog.alert({
			title: info || lyrics ? "Song Info Updated" : "Nothing Found",
			message: info || lyrics ? parts.join(" ") : `Couldn't find "${title}" online. Try setting the title and artist first.`,
		});
	};

	const openUploadMenu = (e: React.MouseEvent, song: Track) => {
		const isContext = e.type === "contextmenu";
		const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
		const x = isContext ? e.clientX : rect.right;
		const y = isContext ? e.clientY : rect.bottom + 4;

		const items: MenuItem[] = [
			{
				title: "Play",
				onClick: () => {
					playUpload(song);
				},
				icon: <PlayIcon className="size-5" />,
			},
			{
				title: "Play next",
				onClick: () => {
					useMusicStore.getState().queueNext([song]);
					setContextMenu(null);
				},
				icon: <BarsArrowUpIcon className="size-5" />,
			},
			{
				title: "Add to Queue",
				onClick: () => {
					addTrack(song);
				},
				icon: <QueueListIcon className="size-5" />,
			},
			{
				title: "",
				onClick: () => {},
				icon: null,
				isSeparator: true,
			},
			{
				title: "Add Album Art",
				onClick: () => {
					(async () => {
						try {
							if (!song.folderName) {
								window.fr.dialog.alert({ title: "Error", message: "Cannot add album art: folder information missing." });
								return;
							}

							const input = document.createElement("input");
							input.type = "file";
							input.accept = "image/*";
							input.onchange = async ev => {
								const file = (ev.target as HTMLInputElement).files?.[0];
								if (!file) return;

								const reader = new FileReader();
								reader.onload = async loadEv => {
									const dataUrl = loadEv.target?.result as string;
									const folderPath = `${MusicPath}/${song.folderName}`;

									let tags: any = {};
									try {
										const existing = await window.fr.fs.promises.readFile(`${folderPath}/tags.json`, "utf8");
										tags = JSON.parse(existing);
									} catch {
										tags = {};
									}

									tags.cover = dataUrl;

									try {
										await window.fr.fs.promises.writeFile(`${folderPath}/tags.json`, JSON.stringify(tags, null, 2));
									} catch (err) {
										console.error("Failed to write tags.json:", err);
										window.fr.dialog.alert({ title: "Error", message: "Failed to save album art to disk." });
										return;
									}

									setLibrary(prev => prev.map(s => (s.id === song.id ? { ...s, cover: dataUrl } : s)));

									window.fr.dialog.alert({ title: "Album Art Added", message: `Album art added for "${song.title}".` });
									setContextMenu(null);
								};
								reader.readAsDataURL(file);
							};
							input.click();
						} catch (err) {
							console.error("Add album art failed:", err);
							window.fr.dialog.alert({ title: "Error", message: "An error occurred while adding album art." });
						}
					})();
				},
				icon: <PhotoIcon className="size-5" />,
			},
			{
				title: "Find Info Online",
				onClick: () => {
					void findOnlineForSong(song);
				},
				icon: <MagnifyingGlassIcon className="size-5" />,
			},
			{
				title: "Add Lyrics",
				onClick: () => {
					if (!song.folderName) {
						window.fr.dialog.alert({ title: "Error", message: "Cannot add lyrics: folder information missing." });
						return;
					}
					const folderName = song.folderName;
					const input = document.createElement("input");
					input.type = "file";
					input.accept = LYRICS_ACCEPT;
					input.onchange = async ev => {
						const file = (ev.target as HTMLInputElement).files?.[0];
						if (!file) return;
						try {
							await saveLyrics(folderName, file);
							window.fr.dialog.alert({ title: "Lyrics Added", message: `Lyrics added for "${song.title}".` });
						} catch (err) {
							console.error("Add lyrics failed:", err);
							window.fr.dialog.alert({ title: "Error", message: err instanceof Error ? err.message : "An error occurred while adding lyrics." });
						}
						setContextMenu(null);
					};
					input.click();
				},
				icon: <DocumentTextIcon className="size-5" />,
			},
			{
				title: "",
				onClick: () => {},
				icon: null,
				isSeparator: true,
			},
			{
				title: "Remove from Library",
				onClick: async () => {
					try {
						if (!song.folderName) {
							window.fr.dialog.alert({
								title: "Error",
								message: "Cannot delete track: folder information missing.",
							});
							return;
						}

						const folderPath = `${MusicPath}/${song.folderName}`;
						try {
							await window.fr.fs.promises.readdir(folderPath);
						} catch {
							window.fr.dialog.alert({
								title: "Error",
								message: "Track folder not found. It may have already been deleted.",
							});
							setLibrary(prev => prev.filter(s => s.id !== song.id));
							return;
						}

						await window.fr.sh.promises.rm(folderPath, { recursive: true, force: true });
						if (song.src) {
							try {
								URL.revokeObjectURL(song.src);
							} catch {}
						}

						try {
							removeTrack(song.id);
						} catch {}

						setLibrary(prev => prev.filter(s => s.id !== song.id));
						window.fr.dialog.alert({
							title: "Track Removed",
							message: `"${song.title}" has been removed from your library.`,
						});

						if (currentTrack && currentTrack.id === song.id) {
							playNext();
						}
					} catch (err) {
						console.error("Failed to remove track:", err);
						window.fr.dialog.alert({
							title: "Error",
							message: "An error occurred while removing the track.",
						});
					}
				},
				icon: <TrashIcon className="size-5 text-red-400" />,
			},
		];

		setContextMenu({ x, y, visible: true, align: isContext ? "start" : "end", items });
	};

	const dark = settings.brightness === "dark";
	const pill = (active: boolean) => `relative z-10 flex items-center gap-1.5 shrink-0 px-3 py-1.5 rounded-full text-sm font-semibold duration-150 cursor-pointer ${active ? (dark ? "text-black" : "text-white") : "text-(--text-secondary) hover:text-(--text-primary)"}`;

	// One header for every section: section pills + the shared search box.
	const nav = (
		<SlidingPillGroup value={page} watchKey={`${page}-${currentTrack?.id ?? ""}`} className="inline-flex shrink-0 items-center gap-1 max-w-full overflow-x-auto @3xl:max-w-none @3xl:overflow-visible [scrollbar-width:none]" thumbClassName={dark ? "rounded-full bg-white" : "rounded-full bg-black"}>
			<button
				type="button"
				data-pill-value="digilib"
				className={pill(page === "digilib")}
				onClick={() => {
					if (page === "digilib") {
						setDigiQuery(undefined);
						setHomeResetKey(k => k + 1);
					} else {
						setpage("digilib");
					}
				}}
			>
				<SignalIcon className="size-4" />
				Browse
			</button>
			<button type="button" data-pill-value="library" className={pill(page === "library")} onClick={() => setpage("library")}>
				<RectangleGroupIcon className="size-4" />
				My Music
			</button>
			<button type="button" data-pill-value="upload" className={pill(page === "upload")} onClick={() => setpage("upload")}>
				<ArrowUpOnSquareIcon className="size-4" />
				Upload
			</button>
			<button type="button" data-pill-value="player" className={pill(page === "player")} onClick={() => setpage("player")} title={currentTrack ? `${currentTrack.title}` : "Nothing playing"}>
				{currentTrack?.cover ? <img src={currentTrack.cover} alt="" className="size-4 rounded-sm object-cover" /> : <MusicalNoteIcon className="size-4" />}
				Now Playing
			</button>
		</SlidingPillGroup>
	);

	// Upload renders under the shared header (kept mounted so a half-filled upload survives switching).
	const uploadSection = (
		<div className={page === "upload" ? "h-full overflow-y-auto" : "hidden"}>
			<MusicUploader onGoToLibrary={() => setpage("library")} />
		</div>
	);

	return (
		<div ref={rootRef} className="size-full">
			<DigitalLibrary
				query={digiQuery}
				urlPage="music"
				urlPrefix="digilib"
				nav={nav}
				override={uploadSection}
				showOverride={page === "upload"}
				fullBleed={page === "player" ? header => <MusicPlayer query={playerMode} header={header} className="relative size-full" onClose={() => setpage("digilib")} /> : undefined}
				onBrowse={() => page !== "digilib" && setpage("digilib")}
				myMusicUploads={{
					tracks: library,
					formats: uploadFormats,
					currentTrackId: currentTrack?.id,
					onPlay: playUpload,
					onPlayAll: () => library.length > 0 && playList(library, 0),
					onMenu: openUploadMenu,
					onGoToUpload: () => setpage("upload"),
				}}
				showMyMusic={page === "library"}
				homeResetKey={homeResetKey}
			/>
			{contextMenu?.visible && <ContextMenu items={contextMenu.items} position={{ x: contextMenu.x, y: contextMenu.y }} align={contextMenu.align} onClose={() => setContextMenu(null)} />}
		</div>
	);
};
