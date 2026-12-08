import { type RefObject, useEffect, useRef, useState } from "react";
import { useSettingsStore } from "../store";
import { HolyText } from "./common/HolyText";

interface HTMLPlayerProps {
	folderPath?: string;
	gameFile?: string;
	className?: string;
	width?: string | number;
	height?: string | number;
	muted?: boolean;
	/** Numeric audio level (0..1); combined with `muted` to drive the injected Web Audio GainNode & media tags. */
	volume?: number;
	crispPixels?: boolean;
	title?: string;
	artwork?: string;
	/** Optional external ref to the game iframe (e.g. for screenshot capture). */
	frameRef?: RefObject<HTMLIFrameElement | null>;
}

// Helper to get MIME type from file extension
const getMimeType = (filename: string): string => {
	const ext = filename.split(".").pop()?.toLowerCase();
	const mimeTypes: Record<string, string> = {
		html: "text/html",
		css: "text/css",
		js: "application/javascript",
		json: "application/json",
		png: "image/png",
		jpg: "image/jpeg",
		jpeg: "image/jpeg",
		gif: "image/gif",
		svg: "image/svg+xml",
		webp: "image/webp",
		mp3: "audio/mpeg",
		ogg: "audio/ogg",
		wav: "audio/wav",
		woff: "font/woff",
		woff2: "font/woff2",
		ttf: "font/ttf",
		otf: "font/otf",
	};
	return mimeTypes[ext || ""] || "application/octet-stream";
};

// Injected before the game's own scripts so it can intercept AudioContext from the start for volume & mute.
const muteScript = `<script>(function(){
var V=1,M=false,G=null,C=[],O=window.AudioContext||window.webkitAudioContext;
function eff(){return M?0:Math.max(0,Math.min(1,V))}
if(O){var W=function(){var c=new O();var g=c.createGain();g.connect(c.destination);
g.gain.value=eff();C.push({ctx:c,gain:g});
Object.defineProperty(c,'destination',{get:function(){return g}});
return c};W.prototype=O.prototype;window.AudioContext=W;if(window.webkitAudioContext)window.webkitAudioContext=W}
function apply(){var e=eff();C.forEach(function(x){try{x.gain.gain.value=e}catch(_){}});
document.querySelectorAll('audio,video').forEach(function(el){try{el.volume=e;el.muted=e<=0}catch(_){}});
if(G&&e>0){try{G.close()}catch(_){}G=null}if(e<=0&&!G&&O){try{var a=new O();G=a;var g=a.createGain();g.gain.value=0;g.connect(a.destination)}catch(_){}}}
new MutationObserver(function(){if(M||V<1)document.querySelectorAll('audio,video').forEach(function(el){try{el.volume=eff();el.muted=eff()<=0}catch(_){}})}).observe(document.documentElement,{childList:true,subtree:true});
window.__setMuted=function(m){M=!!m;apply()};
window.__setVolume=function(v){var n=Number(v);V=Number.isFinite(n)?Math.max(0,Math.min(1,n)):1;apply()};
})()<\/script>`;

export const HTMLPlayer = ({
	folderPath,
	gameFile = "index.html",
	className = "",
	width = "100%",
	height = "100%",
	muted = false,
	volume = 1,
	crispPixels = false,
	title,
	artwork,
	frameRef,
}: HTMLPlayerProps) => {
	const internalRef = useRef<HTMLIFrameElement>(null);
	const iframeRef = frameRef ?? internalRef;
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [htmlContent, setHtmlContent] = useState<string>("");
	const [retryCount, setRetryCount] = useState(0);
	const settings = useSettingsStore(state => state.settings);

	useEffect(() => {
		if (!folderPath) {
			return;
		}
		let cancelled = false;

		const loadGame = async () => {
			try {
				setLoading(true);
				setError(null);

				// Read the main HTML file
				const htmlPath = `${folderPath}/${gameFile}`;
				console.log("[HTMLPlayer] Reading HTML from:", htmlPath);
				let html = await window.fr.fs.promises.readFile(htmlPath, "utf8");

				// Get all files in the folder
				const entries = await window.fr.fs.promises.readdir(folderPath);
				console.log("[HTMLPlayer] Files in folder:", entries);

				// Create a map of filename to data URI
				const fileMap = new Map<string, string>();

				// Load all files and convert to data URIs
				for (const filename of entries) {
					if (filename === "index.json" || filename === gameFile) continue; // Skip metadata and the HTML file itself

					try {
						const filePath = `${folderPath}/${filename}`;
						const mimeType = getMimeType(filename);

						// Read file as binary buffer
						const buffer = await window.fr.fs.promises.readFile(filePath);
						const bytes = new Uint8Array(buffer);

						// Convert to base64
						let binary = "";
						for (let i = 0; i < bytes.length; i++) {
							binary += String.fromCharCode(bytes[i]);
						}
						const base64 = btoa(binary);
						const dataUri = `data:${mimeType};base64,${base64}`;

						fileMap.set(filename, dataUri);
						console.log("[HTMLPlayer] Loaded:", filename, "as data URI");
					} catch (err) {
						console.warn(`[HTMLPlayer] Failed to load ${filename}:`, err);
					}
				}

				console.log("[HTMLPlayer] Total files loaded:", fileMap.size);

				// Replace all src/href references with data URIs
				html = html.replace(/(src|href)=["'](?!http|https:|\/\/|data:)([^"']+)["']/gi, (_match: string, attr: string, path: string) => {
					// Clean the path
					const cleanPath = path
						.replace(/^\.?\/+/, "")
						.split("?")[0]
						.split("#")[0];

					if (fileMap.has(cleanPath)) {
						console.log("[HTMLPlayer] Replacing", cleanPath, "with data URI");
						return `${attr}="${fileMap.get(cleanPath)}"`;
					}

					console.warn(`[HTMLPlayer] File not found: ${cleanPath}`);
					return _match;
				});

				console.log("[HTMLPlayer] Setting HTML content");
				// Inject the mute-intercept script as early as possible.
				const headIdx = html.indexOf("<head");
				if (headIdx !== -1) {
					const closeTag = html.indexOf(">", headIdx);
					if (closeTag !== -1) html = html.slice(0, closeTag + 1) + muteScript + html.slice(closeTag + 1);
					else html = muteScript + html;
				} else {
					html = muteScript + html;
				}
				if (cancelled) return;
				setHtmlContent(html);
				setLoading(false);
			} catch (err) {
				if (cancelled) return;
				console.error("[HTMLPlayer] Failed to load HTML game:", err);
				setError(`Failed to load game: ${err instanceof Error ? err.message : "Unknown error"}`);
				setLoading(false);
			}
		};

		void loadGame();
		return () => {
			cancelled = true;
		};
	}, [folderPath, gameFile, retryCount]);

	useEffect(() => {
		try {
			const win = iframeRef.current?.contentWindow as (Window & { __setMuted?: (m: boolean) => void; __setVolume?: (v: number) => void }) | null;
			win?.__setVolume?.(volume);
			win?.__setMuted?.(muted);
		} catch {
			/* cross-origin guard */
		}
	}, [muted, volume, iframeRef]);

	const handleIframeLoad = () => {
		setLoading(false);
		try {
			const win = iframeRef.current?.contentWindow as (Window & { __setMuted?: (m: boolean) => void; __setVolume?: (v: number) => void }) | null;
			win?.__setVolume?.(volume);
			win?.__setMuted?.(muted);
		} catch {
			/* cross-origin guard */
		}
	};

	const handleIframeError = () => {
		setError("Failed to load game");
		setLoading(false);
	};

	return (
		<div className={`relative flex items-center justify-center ${className}`} style={{ width, height }}>
			{htmlContent && (
				<iframe
					ref={iframeRef}
					srcDoc={htmlContent}
					className={`w-full h-full ${crispPixels ? "[image-rendering:pixelated]" : ""}`}
					title={title || "HTML Game"}
					sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-pointer-lock"
					onLoad={handleIframeLoad}
					onError={handleIframeError}
				/>
			)}
			{loading && (
				<div className="absolute inset-0 flex items-center justify-center bg-(--primary) overflow-hidden">
					{artwork && <img src={artwork} alt="" aria-hidden="true" className="absolute inset-0 size-full object-cover scale-110 blur-2xl opacity-30 pointer-events-none select-none" />}
					<div className="relative z-10 flex flex-col items-center gap-3 px-6 text-center">
						{artwork ? (
							<img src={artwork} alt="" className="size-16 rounded-2xl object-cover shadow-xl ring-1 ring-white/20" />
						) : (
							<div className="size-12 border-4 border-(--accent) border-t-transparent rounded-full animate-spin" />
						)}
						<div className="flex flex-col items-center gap-1">
							{title && <span className="text-base font-bold text-(--text-primary)">{title}</span>}
							<span className="text-xs font-medium text-(--text-secondary)">
								<HolyText text="Loading HTML game…" />
							</span>
						</div>
						<div className="w-44 h-1.5 rounded-full bg-(--text-primary)/15 overflow-hidden">
							<div className="h-full w-1/2 rounded-full bg-(--accent) animate-pulse" />
						</div>
					</div>
				</div>
			)}
			{error && (
				<div className="absolute inset-0 flex items-center justify-center bg-(--primary) p-4">
					<div className={`flex flex-col items-center gap-3 p-6 rounded-2xl max-w-md text-center ${settings.brightness === "dark" ? "bg-[#ffffff10]" : "bg-[#00000018]"}`}>
						<span className="text-lg font-bold text-(--text-primary)">
							<HolyText text="Could not load game" />
						</span>
						<span className="text-sm text-(--text-secondary)">{error}</span>
						<button
							type="button"
							onClick={() => setRetryCount(c => c + 1)}
							className="mt-1 px-4 py-1.5 rounded-lg bg-(--accent-opaque) text-white text-xs font-semibold hover:brightness-110 cursor-pointer duration-150"
						>
							<HolyText text="Try again" />
						</button>
					</div>
				</div>
			)}
		</div>
	);
};
