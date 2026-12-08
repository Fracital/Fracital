/**
 * The omnibox's rows for what's typed: local sources at once, search completions after a fast debounce (keeping
 * prefix-matching previous completions so inline ghost text never flickers while typing), and the music catalog
 * shortly after. The empty box gets top picks + top searches.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useMusicStore, useTabsStore } from "../../store";
import { getMe } from "../auth";
import { useBrowsingHistory } from "../browsingHistory";
import { useGameHistory } from "../gameHistory";
import { ensureInstalledGames, useFavoriteGames, useInstalledGames } from "../installedGames";
import { ensurePlaylistsLoaded, usePlaylistStore } from "../playlists";
import { ensureSavedLoaded, useSavedStore } from "../savedLibrary";
import { fold, type Ranked, rankAndGroup, type Suggestion, topPicks } from "./rank";
import { ensureTrendingLoaded, useSearchHistory } from "./searchHistory";
import { completionsSource, localSuggestions, pickParts, rankOptions, remoteMusicSource } from "./sources";

const COMPLETE_DELAY_MS = 120;
const MUSIC_DELAY_MS = 240;
const REMOTE_MIN_CHARS = 2;
const EMPTY: Ranked = { groups: [], rows: [] };

export function useOmniSuggestions(query: string, enabled: boolean): { ranked: Ranked; loading: boolean } {
	const q = query.trim();
	// Only subscribe while the omnibox is open: otherwise Search (in Shell) and every open Home tab
	// would re-render on every tab switch, browsing visit, song change, or game play while closed.
	const visits = useBrowsingHistory(s => (enabled ? s.visits : null));
	const tabs = useTabsStore(s => (enabled ? s.tabs : null));
	const games = useInstalledGames(s => (enabled ? s.games : null));
	const favorites = useFavoriteGames(s => (enabled ? s.favorites : null));
	const plays = useGameHistory(s => (enabled ? s.plays : null));
	const currentTrack = useMusicStore(s => (enabled ? s.currentTrack : null));
	const playedHistory = useMusicStore(s => (enabled ? s.playedHistory : null));
	const savedTracks = useSavedStore(s => (enabled ? s.tracks : null));
	const savedArtists = useSavedStore(s => (enabled ? s.artists : null));
	const liked = usePlaylistStore(s => (enabled ? s.liked : null));
	const searchEntries = useSearchHistory(s => (enabled ? s.entries : null));
	const trendingSearches = useSearchHistory(s => (enabled ? s.trending : null));

	const [isAdmin, setIsAdmin] = useState(false);

	useEffect(() => {
		if (!enabled) return;
		ensureInstalledGames();
		ensureSavedLoaded();
		ensurePlaylistsLoaded();
		ensureTrendingLoaded();
		void getMe()
			.then(m => setIsAdmin(!!m?.isAdmin))
			.catch(() => undefined);
	}, [enabled]);

	const [completions, setCompletions] = useState<{ forQuery: string; rows: Suggestion[] } | null>(null);
	const [musicRemote, setMusicRemote] = useState<{ forQuery: string; rows: Suggestion[] } | null>(null);
	const [loading, setLoading] = useState(false);
	const completeAc = useRef<AbortController | null>(null);
	const musicAc = useRef<AbortController | null>(null);

	// Fast search-query completions (120ms debounce)
	useEffect(() => {
		completeAc.current?.abort();
		completeAc.current = null;
		const opts = rankOptions(q);
		if (!enabled || q.length < REMOTE_MIN_CHARS || opts.urlLike) {
			setLoading(false);
			return;
		}
		const ac = new AbortController();
		completeAc.current = ac;
		const timer = window.setTimeout(() => {
			setLoading(true);
			completionsSource(q, ac.signal)
				.then(rows => {
					if (!ac.signal.aborted) setCompletions({ forQuery: q, rows });
				})
				.catch(() => undefined)
				.finally(() => {
					if (!ac.signal.aborted) setLoading(false);
				});
		}, COMPLETE_DELAY_MS);
		return () => {
			window.clearTimeout(timer);
			ac.abort();
		};
	}, [q, enabled]);

	// Music catalog search (240ms debounce)
	useEffect(() => {
		musicAc.current?.abort();
		musicAc.current = null;
		const opts = rankOptions(q);
		if (!enabled || q.length < REMOTE_MIN_CHARS || opts.urlLike) return;
		const ac = new AbortController();
		musicAc.current = ac;
		const timer = window.setTimeout(() => {
			remoteMusicSource(q, ac.signal)
				.then(rows => {
					if (!ac.signal.aborted) setMusicRemote({ forQuery: q, rows });
				})
				.catch(() => undefined);
		}, MUSIC_DELAY_MS);
		return () => {
			window.clearTimeout(timer);
			ac.abort();
		};
	}, [q, enabled]);

	// The store slices are read inside the sources; they're listed so a change re-ranks.
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above
	const ranked = useMemo(() => {
		if (!enabled) return EMPTY;
		if (!q) return topPicks(pickParts());
		const fq = fold(q);
		let completionRows: Suggestion[] = [];
		if (completions) {
			if (completions.forQuery === q) {
				completionRows = completions.rows;
			} else if (fq.startsWith(fold(completions.forQuery))) {
				// Keep prefix-matching completions from the previous keystroke until fresh results arrive (zero flicker).
				completionRows = completions.rows.filter(r => fold(r.title).startsWith(fq));
			}
		}
		const musicRows = musicRemote && musicRemote.forQuery === q ? musicRemote.rows : [];
		return rankAndGroup(q, [...localSuggestions(q, isAdmin), ...completionRows, ...musicRows], rankOptions(q));
	}, [q, enabled, isAdmin, completions, musicRemote, visits, tabs, games, favorites, plays, currentTrack, playedHistory, savedTracks, savedArtists, liked, searchEntries, trendingSearches]);

	return { ranked, loading };
}
