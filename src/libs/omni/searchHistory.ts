/**
 * Local search query history ("Top searched") + session-cached trending queries from /api/complete/trending.
 * Personal search queries stay strictly in localStorage (never sent to a history endpoint); trending queries are
 * fetched once per session from the server's cached RSS proxy.
 */
import { create } from "zustand";
import { cryptoFetch } from "../api-crypto-fetch";
import { fold, recencyWeight } from "./rank";

const STORAGE_KEY = "fracital:search-history";
const MAX_ENTRIES = 100;

export interface SearchHistoryEntry {
	query: string;
	key: string;
	count: number;
	lastAt: number;
}

function readStored(): SearchHistoryEntry[] {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed
			.filter((e): e is SearchHistoryEntry => !!e && typeof e.query === "string" && typeof e.key === "string" && typeof e.count === "number" && typeof e.lastAt === "number")
			.slice(0, MAX_ENTRIES);
	} catch {
		return [];
	}
}

function writeStored(entries: SearchHistoryEntry[]) {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES)));
	} catch {
		// Ignore quota / private-mode storage failures.
	}
}

interface SearchHistoryState {
	entries: SearchHistoryEntry[];
	trending: string[];
	record: (query: string) => void;
	remove: (key: string) => void;
	clear: () => void;
	setTrending: (items: string[]) => void;
}

export const useSearchHistory = create<SearchHistoryState>((set, get) => ({
	entries: typeof window !== "undefined" ? readStored() : [],
	trending: [],
	record: raw => {
		const cleaned = raw.replace(/\s+/g, " ").trim();
		const key = fold(cleaned);
		if (!key || cleaned.length < 2 || cleaned.length > 200) return;
		const now = Date.now();
		const existing = get().entries;
		const hit = existing.find(e => e.key === key);
		const next = hit
			? [{ query: cleaned, key, count: hit.count + 1, lastAt: now }, ...existing.filter(e => e.key !== key)]
			: [{ query: cleaned, key, count: 1, lastAt: now }, ...existing].slice(0, MAX_ENTRIES);
		writeStored(next);
		set({ entries: next });
	},
	remove: key => {
		const next = get().entries.filter(e => e.key !== key);
		writeStored(next);
		set({ entries: next });
	},
	clear: () => {
		writeStored([]);
		set({ entries: [] });
	},
	setTrending: items => set({ trending: items }),
}));

/** Records a submitted search query in the user's local top-searched history. */
export const recordSearch = (query: string) => useSearchHistory.getState().record(query);

/** Entries ordered by frecency (frequency weighted by recency). */
export function topPersonalSearches(entries: SearchHistoryEntry[], now = Date.now()): SearchHistoryEntry[] {
	return [...entries].sort((a, b) => {
		const sa = a.count * (0.5 + recencyWeight(Math.max(0, now - a.lastAt)));
		const sb = b.count * (0.5 + recencyWeight(Math.max(0, now - b.lastAt)));
		return sb - sa || b.lastAt - a.lastAt;
	});
}

let trendingRequested = false;

/** Loads live trending searches once per session (silent fallback to [] if unavailable). */
export function ensureTrendingLoaded() {
	if (trendingRequested || typeof window === "undefined") return;
	trendingRequested = true;
	void cryptoFetch("/api/complete/trending")
		.then(r => (r.ok ? r.json() : { s: [] }))
		.then((d: { s?: unknown }) => {
			if (Array.isArray(d?.s)) {
				const list = d.s.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
				useSearchHistory.getState().setTrending(list);
			}
		})
		.catch(() => undefined);
}
