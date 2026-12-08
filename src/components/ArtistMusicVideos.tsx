import {
	BarsArrowUpIcon,
	EllipsisHorizontalIcon,
	FilmIcon,
	PlayIcon,
	QueueListIcon,
} from "@heroicons/react/24/solid";
import { useHolyAttr } from "../libs/holy-attr";
import { type ArtistMusicVideo, formatCount, formatDuration } from "../libs/music-service";
import { useMusicStore, usePlaybackStore } from "../store";
import { HolyDynamic, HolyRich } from "./common/HolyRich";
import { HolyText } from "./common/HolyText";
import { Shelf } from "./Shelf";

function MusicVideoTile({
	video,
	dark,
	active,
	playing,
	onPlay,
	onPlayNext,
	onAddToQueue,
	onMenu,
}: {
	video: ArtistMusicVideo;
	dark: boolean;
	active: boolean;
	playing: boolean;
	onPlay: () => void;
	onPlayNext: () => void;
	onAddToQueue: () => void;
	onMenu: (e: React.MouseEvent) => void;
}) {
	const { ref: playNextRef, placeholder: playNextAttrs } = useHolyAttr({ title: "Play next", "aria-label": "Play next" });
	const { ref: queueRef, placeholder: queueAttrs } = useHolyAttr({ title: "Add to queue", "aria-label": "Add to queue" });
	const { ref: moreRef, placeholder: moreAttrs } = useHolyAttr({ title: "More options", "aria-label": "More options" });

	const hover = dark ? "hover:bg-[#ffffff10]" : "hover:bg-[#00000008]";
	const iconBtn = "size-7 rounded-full bg-black/70 hover:bg-black/90 text-white backdrop-blur-sm flex items-center justify-center cursor-pointer transition-[background-color,scale] duration-150 active:scale-92";

	return (
		<div
			role="button"
			tabIndex={0}
			onClick={onPlay}
			onKeyDown={e => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onPlay();
				}
			}}
			onContextMenu={e => {
				e.preventDefault();
				onMenu(e);
			}}
			className={`group flex flex-col gap-1.5 w-56 shrink-0 p-1.5 rounded-xl text-left cursor-pointer transition-colors duration-150 ${
				active ? (dark ? "bg-(--accent)/15 ring-1 ring-(--accent)/50" : "bg-(--accent)/12 ring-1 ring-(--accent)/45") : hover
			}`}
		>
			<div className="relative w-full aspect-video rounded-lg overflow-hidden bg-(--tertiary)">
				<img src={video.thumbnail} alt="" loading="lazy" className="size-full object-cover transition-transform duration-300 ease-out group-hover:scale-105" />

				{/* Active playing pill */}
				{active && (
					<span className="absolute top-1.5 left-1.5 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-black/75 backdrop-blur-sm text-[10px] font-bold text-white">
						<span className="listening-eq h-2.5!" data-idle={!playing ? "true" : undefined} aria-hidden="true">
							<span className="bg-(--accent)" />
							<span className="bg-(--accent)" />
							<span className="bg-(--accent)" />
							<span className="bg-(--accent)" />
						</span>
						<HolyText text={playing ? "Playing" : "Paused"} />
					</span>
				)}

				{/* Top-right hover quick actions: Play next, Add to queue, More */}
				<div className="absolute top-1.5 right-1.5 flex items-center gap-1 opacity-0 -translate-y-1 pointer-events-none group-hover:opacity-100 group-hover:translate-y-0 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:translate-y-0 focus-within:pointer-events-auto transition-[opacity,translate] duration-200 ease-out">
					<button
						ref={playNextRef}
						{...playNextAttrs}
						type="button"
						className={iconBtn}
						onClick={e => {
							e.stopPropagation();
							onPlayNext();
						}}
					>
						<BarsArrowUpIcon className="size-3.5" />
					</button>
					<button
						ref={queueRef}
						{...queueAttrs}
						type="button"
						className={iconBtn}
						onClick={e => {
							e.stopPropagation();
							onAddToQueue();
						}}
					>
						<QueueListIcon className="size-3.5" />
					</button>
					<button
						ref={moreRef}
						{...moreAttrs}
						type="button"
						className={iconBtn}
						onClick={e => {
							e.stopPropagation();
							onMenu(e);
						}}
					>
						<EllipsisHorizontalIcon className="size-4" />
					</button>
				</div>

				{/* Duration badge */}
				{video.seconds !== null && (
					<span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded-md bg-black/75 text-[10px] font-semibold text-white tabular-nums leading-none">
						{formatDuration(video.seconds)}
					</span>
				)}

				{/* Smooth accent Play button */}
				<div className="absolute right-2 bottom-2 size-9 rounded-full bg-(--accent) text-white shadow-xl flex items-center justify-center opacity-0 translate-y-2 scale-90 pointer-events-none group-hover:opacity-100 group-hover:translate-y-0 group-hover:scale-100 transition-[opacity,translate,scale,filter] duration-220 ease-[cubic-bezier(0.22,1,0.36,1)]">
					<PlayIcon className="size-4 translate-x-px" />
				</div>
			</div>

			<div className="flex flex-col items-start min-w-0 w-full gap-0.5">
				<span title={video.rawTitle} className={`max-w-full text-xs font-semibold leading-tight line-clamp-2 ${active ? "text-(--accent)" : ""}`}>
					{video.title}
				</span>
				{video.views !== null && video.ago ? (
					<HolyRich className="max-w-full text-[10px] text-(--text-tertiary) truncate leading-tight">
						<HolyDynamic>{formatCount(video.views)}</HolyDynamic> views · <HolyDynamic>{video.ago}</HolyDynamic>
					</HolyRich>
				) : video.views !== null ? (
					<HolyRich className="max-w-full text-[10px] text-(--text-tertiary) truncate leading-tight">
						<HolyDynamic>{formatCount(video.views)}</HolyDynamic> views
					</HolyRich>
				) : video.ago ? (
					<span className="max-w-full text-[10px] text-(--text-tertiary) truncate leading-tight">{video.ago}</span>
				) : null}
			</div>
		</div>
	);
}

/** Horizontally scrollable Music Videos shelf for an artist profile page. */
export function ArtistMusicVideosShelf({
	videos,
	dark,
	onPlay,
	onPlayNext,
	onAddToQueue,
	onQueueAll,
	onMenu,
}: {
	videos: ArtistMusicVideo[];
	dark: boolean;
	onPlay: (index: number) => void;
	onPlayNext: (video: ArtistMusicVideo) => void;
	onAddToQueue: (video: ArtistMusicVideo) => void;
	onQueueAll: () => void;
	onMenu: (e: React.MouseEvent, video: ArtistMusicVideo, index: number) => void;
}) {
	const currentVideoId = useMusicStore(s => s.currentTrack?.videoId ?? null);
	const isPlaying = usePlaybackStore(s => s.isPlaying);
	const { ref: playAllRef, placeholder: playAllAttrs } = useHolyAttr({ title: "Play all music videos in fullscreen player" });
	const { ref: queueAllRef, placeholder: queueAllAttrs } = useHolyAttr({ title: "Add all music videos to queue" });

	if (!videos.length) return null;

	const chip = dark ? "bg-[#ffffff1a] hover:bg-[#ffffff2c]" : "bg-[#0000000f] hover:bg-[#0000001a]";

	return (
		<Shelf
			title={
				<span className="inline-flex items-center gap-1.5">
					<FilmIcon className="size-4 text-(--accent)" />
					<HolyText text="Music Videos" />
				</span>
			}
			count={videos.length}
			dark={dark}
			gridMin={224}
			action={
				<div className="flex items-center gap-1 mr-1">
					<button
						ref={playAllRef}
						{...playAllAttrs}
						type="button"
						onClick={() => onPlay(0)}
						className="inline-flex items-center gap-1 text-[11px] font-semibold px-2.5 py-1 rounded-full bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
					>
						<PlayIcon className="size-3 translate-x-px" />
						<HolyText text="Play all" />
					</button>
					<button
						ref={queueAllRef}
						{...queueAllAttrs}
						type="button"
						onClick={onQueueAll}
						className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2.5 py-1 rounded-full text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150 ${chip}`}
					>
						<QueueListIcon className="size-3" />
						<HolyText text="Queue all" />
					</button>
				</div>
			}
		>
			{videos.map((v, i) => (
				<MusicVideoTile
					key={v.videoId}
					video={v}
					dark={dark}
					active={currentVideoId === v.videoId}
					playing={currentVideoId === v.videoId && isPlaying}
					onPlay={() => onPlay(i)}
					onPlayNext={() => onPlayNext(v)}
					onAddToQueue={() => onAddToQueue(v)}
					onMenu={e => onMenu(e, v, i)}
				/>
			))}
		</Shelf>
	);
}
