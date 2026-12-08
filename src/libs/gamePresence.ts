/**
 * Live game presence ("Playing <game>") for signed-in Fracital Accounts, shown on their public profile
 * (src/server/profiles.ts). Sent when a game opens, heartbeated while it stays open, and cleared when it
 * closes or the page unloads. Multiple game tabs can be open at once; the active (or most recently focused)
 * game tab is the one shown.
 */
import { getMe, meFetch } from "./auth";

export interface GamePresencePayload {
	id: string;
	title: string;
	type?: "flash" | "html5";
	author?: string;
	thumbnail?: string;
}

interface SessionEntry {
	game: GamePresencePayload;
	active: boolean;
	updatedAt: number;
}

const HEARTBEAT_MS = 60_000;
const SETTLE_MS = 1000;

const sessions = new Map<symbol, SessionEntry>();
let started = false;
/** Signature of the game last sent to the server; empty when clear. */
let lastSentSig = "";
let timer: number | undefined;

const signatureOf = (game: GamePresencePayload | null) => (game ? JSON.stringify([game.id, game.title, game.type ?? "", game.author ?? "", game.thumbnail ?? ""]) : "");

/** The game to report: prefer an active game tab, falling back to the most recently opened/focused open game. */
function currentGame(): GamePresencePayload | null {
	let bestActive: SessionEntry | null = null;
	let bestAny: SessionEntry | null = null;
	for (const entry of sessions.values()) {
		if (!bestAny || entry.updatedAt >= bestAny.updatedAt) bestAny = entry;
		if (entry.active && (!bestActive || entry.updatedAt >= bestActive.updatedAt)) bestActive = entry;
	}
	return (bestActive ?? bestAny)?.game ?? null;
}

async function sendPresence(force = false) {
	const game = currentGame();
	const sig = signatureOf(game);
	if (!force && sig === lastSentSig) return;
	if (!game && !lastSentSig) return;
	const me = await getMe();
	if (!me) {
		lastSentSig = "";
		return;
	}
	lastSentSig = sig;
	await meFetch("/api/me/game-presence", {
		method: "POST",
		body: JSON.stringify({ game }),
		keepalive: !game,
	}).catch(() => {
		// Retry on next change or heartbeat if the update failed.
		if (game) lastSentSig = "";
	});
}

const schedule = (immediate = false) => {
	window.clearTimeout(timer);
	if (immediate) {
		void sendPresence();
		return;
	}
	timer = window.setTimeout(() => void sendPresence(), SETTLE_MS);
};

/** Registers or updates an open game tab's presence. */
export function setGamePresenceSession(token: symbol, game: GamePresencePayload, active: boolean) {
	const prev = sessions.get(token);
	const bumped = !prev || prev.game.id !== game.id || (active && !prev.active);
	sessions.set(token, { game, active, updatedAt: bumped ? Date.now() : prev.updatedAt });
	schedule();
}

/** Clears a game tab's presence when the game closes or its tab unmounts. */
export function clearGamePresenceSession(token: symbol) {
	if (!sessions.delete(token)) return;
	schedule(sessions.size === 0);
}

/** Starts the heartbeat and lifecycle hooks; safe to call more than once. */
export function startGamePresence() {
	if (started) return;
	started = true;
	window.setInterval(() => {
		if (sessions.size > 0 && !document.hidden) void sendPresence(true);
	}, HEARTBEAT_MS);
	// Signing in while a game is already open immediately reports it; signing out resets local state.
	window.addEventListener("account-upd", () => {
		lastSentSig = "";
		if (sessions.size > 0) schedule();
	});
	window.addEventListener("pagehide", () => {
		if (!lastSentSig) return;
		lastSentSig = "";
		void meFetch("/api/me/game-presence", { method: "POST", body: JSON.stringify({ game: null }), keepalive: true }).catch(() => null);
	});
}
