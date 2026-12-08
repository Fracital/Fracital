import { SJ2_FALLBACK_VERSION, useScramjetStore } from "./scramjetEngine";
import { SJ3_FALLBACK_VERSION, useScramjet3Store } from "./scramjet3Engine";
import { useStompStore } from "./stompEngine";
import type { ProxyEngine } from "../types";

/** UV's version label (shown in the engine selector). */
export const UV_VERSION = "v3.2.10";

/** Each engine's version as shown to the user; falls back to the bundled version until booted. */
export const useEngineVersions = (): Record<ProxyEngine, string> => {
	const sjVersion = useScramjetStore(state => state.version) ?? SJ2_FALLBACK_VERSION;
	const sj3Version = useScramjet3Store(state => state.version) ?? SJ3_FALLBACK_VERSION;
	const stompBuild = useStompStore(state => state.build) ?? "";
	return { sj: sjVersion, sj3: sj3Version, uv: UV_VERSION, st: stompBuild };
};
