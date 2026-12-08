import { HeartIcon, MinusCircleIcon } from "@heroicons/react/24/solid";
import { HeartIcon as HeartOutlineIcon, MinusCircleIcon as MinusCircleOutlineIcon } from "@heroicons/react/24/outline";
import { useEffect } from "react";
import { ensurePlaylistsLoaded, isDisliked, isLiked, toggleDislike, toggleLike, trackFromPlayer, usePlaylistStore } from "../libs/playlists";
import type { Track } from "../types";
import { AddToPlaylistButton } from "./PlaylistMenu";

interface SongFeedbackProps {
	track: Track | null;
	/** Classes for each button (sized and coloured like the controls next to it). */
	buttonClassName: string;
	iconClassName?: string;
	/** Also show the plus-circle button to add the song to a playlist. */
	showPlaylist?: boolean;
	playlistMenuAlign?: "start" | "end";
}

/**
 * Add-to-playlist, "don't recommend" and like buttons for the song that's playing (src/libs/playlists.ts).
 * Liking adds it to Liked Songs and the user's library; "don't recommend" skips it and keeps radio from playing it again.
 */
export const SongFeedback = ({ track, buttonClassName, iconClassName = "size-6", showPlaylist = false, playlistMenuAlign = "start" }: SongFeedbackProps) => {
	useEffect(() => {
		ensurePlaylistsLoaded();
	}, []);
	const artist = track ? (Array.isArray(track.artists) ? track.artists.join(", ") : track.artists) : "";
	const liked = usePlaylistStore(s => !!track && isLiked(s, track.title, artist));
	const disliked = usePlaylistStore(s => !!track && isDisliked(s, track.title, artist));
	if (!track?.title || !artist) return null;

	const song = trackFromPlayer(track);

	// Plain titles: each is its icon button's only accessible name.
	return (
		<>
			{showPlaylist && <AddToPlaylistButton track={song} buttonClassName={buttonClassName} iconClassName={iconClassName} align={playlistMenuAlign} />}
			<button title={disliked ? "Recommend again" : "Don't recommend: skip it, and radio won't play it again"} aria-pressed={disliked} className={`${buttonClassName} ${disliked ? "opacity-100!" : ""}`} onClick={() => toggleDislike(song)}>
				{disliked ? <MinusCircleIcon className={iconClassName} /> : <MinusCircleOutlineIcon className={iconClassName} />}
			</button>
			<button title={liked ? "Remove from Liked Songs" : "Like: add to Liked Songs & library"} aria-pressed={liked} className={`${buttonClassName} ${liked ? "opacity-100! text-[#ff3b5c]!" : ""}`} onClick={() => toggleLike(song)}>
				{liked ? <HeartIcon className={iconClassName} /> : <HeartOutlineIcon className={iconClassName} />}
			</button>
		</>
	);
};
