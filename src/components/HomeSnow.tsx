import { memo, type RefObject, useEffect, useRef } from "react";
import { IS_LOW_SPEC } from "../libs/device";
import { MOTION_SETTING, reducedMotion } from "../libs/motion";
import { useSettingsStore } from "../store";

interface Flake {
	x: number;
	y: number;
	depth: number;
	radius: number;
	speedY: number;
	swayAmp: number;
	swayFreq: number;
	phase: number;
	/** Quantized opacity bucket (0 = distant, 1 = mid, 2 = foreground) so all round flakes batch into 3 draw calls. */
	bucket: 0 | 1 | 2;
	crystal: boolean;
	angle: number;
	spin: number;
}

type SurfaceKind = "pill" | "card";

interface SurfaceState {
	kind: SurfaceKind;
	cols: number;
	maxH: number;
	heights: Float32Array;
	/** Precomputed column caps for the last measured width/height, avoiding sqrt() in inner deposit/render loops. */
	caps: Float32Array;
	rimOffsets: Float32Array;
	cosThetas: Float32Array;
	cachedW: number;
	cachedH: number;
	/** Current smooth hover lift offset (px) matching LinkCard's `hover:-translate-y-0.5`. */
	liftY: number;
	liftTarget: number;
	lastShakeAt: number;
}

interface CachedSurface {
	el: HTMLElement;
	st: SurfaceState;
	left: number;
	top: number;
	w: number;
	h: number;
	inScroll: boolean;
}

interface ShakenFlake {
	x: number;
	y: number;
	vx: number;
	vy: number;
	radius: number;
	alpha: number;
	life: number;
	maxLife: number;
}

const GROUND_COLS = 140;
const GROUND_MAX_H = 22;
const CARD_HOVER_LIFT = -2;
const FRAME_BUDGET_MS = IS_LOW_SPEC ? 45 : 31; // ~22fps on low-spec Chromebooks, ~30fps elsewhere.
const LOW_SPEC_MAX_FLAKES = 36;
const BUCKET_ALPHAS_DARK = [0.42, 0.66, 0.9] as const;
const BUCKET_ALPHAS_LIGHT = [0.36, 0.56, 0.74] as const;

const smoothstep = (t: number) => {
	const c = Math.max(0, Math.min(1, t));
	return c * c * (3 - 2 * c);
};

/** Exact vertical offset of a rounded rectangle's top contour below its flat top edge. */
const topSurfaceOffset = (x: number, w: number, cornerRadius: number): { offsetY: number; cosTheta: number } => {
	const r = Math.min(cornerRadius, w * 0.5);
	if (r <= 0) return { offsetY: 0, cosTheta: 1 };
	let dx = 0;
	if (x < r) dx = r - x;
	else if (x > w - r) dx = x - (w - r);
	else return { offsetY: 0, cosTheta: 1 };

	if (dx >= r) return { offsetY: r, cosTheta: 0 };
	const dy = Math.sqrt(Math.max(0, r * r - dx * dx));
	return { offsetY: r - dy, cosTheta: dy / r };
};

const radiusFor = (kind: SurfaceKind, w: number, h: number) => (kind === "pill" ? Math.min(h * 0.5, w * 0.5) : Math.min(16, h * 0.5, w * 0.5));

const ensureSurfaceGeometry = (st: SurfaceState, w: number, h: number) => {
	const rw = Math.round(w);
	const rh = Math.round(h);
	if (st.cachedW === rw && st.cachedH === rh) return;
	st.cachedW = rw;
	st.cachedH = rh;
	const r = radiusFor(st.kind, w, h);
	const stepX = w / (st.cols - 1);
	for (let i = 0; i < st.cols; i++) {
		const { offsetY, cosTheta } = topSurfaceOffset(i * stepX, w, r);
		st.rimOffsets[i] = offsetY;
		st.cosThetas[i] = cosTheta;
		st.caps[i] = st.maxH * smoothstep((cosTheta - 0.24) / 0.66);
	}
};

const GROUND_CAPS = new Float32Array(GROUND_COLS);
for (let i = 0; i < GROUND_COLS; i++) {
	const u = i / (GROUND_COLS - 1);
	const hill = 0.74 + 0.16 * Math.sin(u * Math.PI * 3.2 + 0.6) + 0.1 * Math.cos(u * Math.PI * 6.5);
	GROUND_CAPS[i] = GROUND_MAX_H * hill;
}

const makeFlake = (w: number, h: number, randomY: boolean): Flake => {
	const layerRoll = Math.random();
	const depth = layerRoll < 0.45 ? 0.35 + Math.random() * 0.25 : layerRoll < 0.82 ? 0.6 + Math.random() * 0.22 : 0.82 + Math.random() * 0.25;
	const crystal = depth > 0.78 && Math.random() < 0.3;
	const bucket: 0 | 1 | 2 = layerRoll < 0.45 ? 0 : layerRoll < 0.82 ? 1 : 2;
	return {
		x: Math.random() * w,
		y: randomY ? Math.random() * h : -10 - Math.random() * 24,
		depth,
		radius: (crystal ? 3.2 : 1.25) * depth + Math.random() * 0.9,
		speedY: (20 + Math.random() * 24) * depth,
		swayAmp: (8 + Math.random() * 14) * depth,
		swayFreq: 0.45 + Math.random() * 0.75,
		phase: Math.random() * Math.PI * 2,
		bucket,
		crystal,
		angle: Math.random() * Math.PI,
		spin: (Math.random() - 0.5) * 0.7,
	};
};

interface WireSegment {
	x0: number;
	y0: number;
	cx: number;
	cy: number;
	x1: number;
	y1: number;
}

const WIRE_VIEW_H = 30;
/** Shared quadratic Bezier swags (cx = midpoint of x0..x1 so x(t) is linear in t). */
const WIRE_SEGMENTS: readonly WireSegment[] = [
	{ x0: 0, y0: 4, cx: 11, cy: 26, x1: 22, y1: 8 },
	{ x0: 22, y0: 8, cx: 34, cy: 28, x1: 46, y1: 8 },
	{ x0: 46, y0: 8, cx: 58, cy: 28, x1: 70, y1: 9 },
	{ x0: 70, y0: 9, cx: 85, cy: 27, x1: 100, y1: 10 },
];

const WIRE_PATH_D = `M ${WIRE_SEGMENTS[0].x0},${WIRE_SEGMENTS[0].y0} ${WIRE_SEGMENTS.map(s => `Q ${s.cx},${s.cy} ${s.x1},${s.y1}`).join(" ")}`;

const wireYAt = (x: number): number => {
	const seg = WIRE_SEGMENTS.find(s => x >= s.x0 && x <= s.x1) ?? WIRE_SEGMENTS[WIRE_SEGMENTS.length - 1];
	const a = seg.x0 - 2 * seg.cx + seg.x1;
	const b = 2 * (seg.cx - seg.x0);
	const c = seg.x0 - x;
	const t = Math.abs(a) < 1e-6 ? (x - seg.x0) / (seg.x1 - seg.x0) : (-b + Math.sqrt(Math.max(0, b * b - 4 * a * c))) / (2 * a);
	const u = 1 - t;
	return u * u * seg.y0 + 2 * u * t * seg.cy + t * t * seg.y1;
};

const LIGHT_BULBS = [
	{ x: 4, color: "#ef4444", delay: "0s", dur: "2.6s" },
	{ x: 10, color: "#fbbf24", delay: "0.5s", dur: "3.1s" },
	{ x: 16, color: "#22c55e", delay: "1.1s", dur: "2.4s" },
	{ x: 22, color: "#38bdf8", delay: "0.3s", dur: "2.9s" },
	{ x: 28, color: "#ef4444", delay: "1.4s", dur: "2.7s" },
	{ x: 34, color: "#fbbf24", delay: "0.8s", dur: "3.3s" },
	{ x: 40, color: "#22c55e", delay: "1.7s", dur: "2.5s" },
	{ x: 46, color: "#ef4444", delay: "0.2s", dur: "3.0s" },
	{ x: 52, color: "#38bdf8", delay: "1.2s", dur: "2.8s" },
	{ x: 58, color: "#fbbf24", delay: "0.6s", dur: "2.6s" },
	{ x: 64, color: "#22c55e", delay: "1.5s", dur: "3.2s" },
	{ x: 70, color: "#ef4444", delay: "0.9s", dur: "2.7s" },
	{ x: 76, color: "#fbbf24", delay: "1.9s", dur: "2.9s" },
	{ x: 82, color: "#38bdf8", delay: "0.4s", dur: "2.5s" },
	{ x: 88, color: "#22c55e", delay: "1.3s", dur: "3.1s" },
	{ x: 94, color: "#ef4444", delay: "0.7s", dur: "2.6s" },
].map(b => ({ ...b, topPct: (wireYAt(b.x) / WIRE_VIEW_H) * 100 }));

const PILL_KERNEL = [
	[-3, 0.14],
	[-2, 0.42],
	[-1, 0.78],
	[0, 1.0],
	[1, 0.78],
	[2, 0.42],
	[3, 0.14],
] as const;

const CARD_KERNEL = [
	[-2, 0.28],
	[-1, 0.72],
	[0, 1.0],
	[1, 0.72],
	[2, 0.28],
] as const;

const GROUND_KERNEL = [
	[-4, 0.1],
	[-3, 0.25],
	[-2, 0.5],
	[-1, 0.82],
	[0, 1.0],
	[1, 0.82],
	[2, 0.5],
	[3, 0.25],
	[4, 0.1],
] as const;

const COS60 = 0.5;
const SIN60 = Math.sqrt(3) / 2;

interface HomeSnowProps {
	/** Whether snow particles should be shown. */
	showSnow: boolean;
	/** Maximum number of falling snowflakes. */
	maxParticles: number;
	/** Whether Christmas lights & winter frost ambient glow should be shown. */
	festive: boolean;
	/** Dark vs light surface brightness for contrast tuning. */
	dark: boolean;
	/** Whether the Home tab is currently visible/active. */
	active?: boolean;
	/** Root Home container holding all `[data-snow-surface]` elements (search bar + quick links). */
	sceneRef?: RefObject<HTMLElement | null>;
	/** Scrollable content viewport holding quick link cards (clips their snow caps cleanly on scroll). */
	scrollRef?: RefObject<HTMLElement | null>;
	/** Foreground overlay canvas (`z-20`) where snow caps on UI surfaces are drawn. */
	pileCanvasRef?: RefObject<HTMLCanvasElement | null>;
	/** Ref populated with a callback that gradually clears snow off the search bar on each keystroke. */
	clearSearchSnowRef?: RefObject<(() => void) | null>;
}

const releaseCanvas = (c: HTMLCanvasElement | null | undefined) => {
	if (!c) return;
	if (c.width !== 0) c.width = 0;
	if (c.height !== 0) c.height = 0;
};

export const HomeSnow = memo(function HomeSnow({ showSnow, maxParticles, festive, dark, active = true, sceneRef, scrollRef, pileCanvasRef, clearSearchSnowRef }: HomeSnowProps) {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const motionPref = useSettingsStore(s => s.settings[MOTION_SETTING]);
	const surfaceMapRef = useRef<WeakMap<Element, SurfaceState>>(new WeakMap());
	const groundHeightsRef = useRef<Float32Array>(new Float32Array(GROUND_COLS));
	const maxParticlesRef = useRef(maxParticles);
	maxParticlesRef.current = maxParticles;

	useEffect(() => {
		const canvas = canvasRef.current;
		const pcInit = pileCanvasRef?.current;

		// When snow is turned off OR this Home tab is in the background, tear down all observers/timers
		// and shrink canvas backing stores to 0×0 so Firefox releases GPU/RAM memory immediately.
		if (!showSnow || !active) {
			if (!showSnow) groundHeightsRef.current.fill(0);
			releaseCanvas(canvas);
			releaseCanvas(pcInit);
			if (clearSearchSnowRef) clearSearchSnowRef.current = null;
			return;
		}
		if (!canvas) return;
		const ctx = canvas.getContext("2d", { alpha: true });
		if (!ctx) return;

		let width = 0;
		let height = 0;
		let dpr = 1;
		let flakes: Flake[] = [];
		let shaken: ShakenFlake[] = [];
		let raf = 0;
		let measureRaf = 0;
		let lastTime = 0;
		let elapsed = 0;
		let surfaceEls: HTMLElement[] = [];
		let cachedSurfaces: CachedSurface[] = [];
		let clipRect: { left: number; top: number; width: number; height: number } | null = null;
		let pileDirty = true;
		let groundGrad: CanvasGradient | null = null;
		let groundHasSnow = false;

		const surfaceMap = surfaceMapRef.current;
		const groundHeights = groundHeightsRef.current;
		for (let i = 0; i < GROUND_COLS; i++) {
			if (groundHeights[i] >= 0.25) {
				groundHasSnow = true;
				break;
			}
		}

		const stateFor = (el: HTMLElement): SurfaceState => {
			let st = surfaceMap.get(el);
			if (!st) {
				const kind: SurfaceKind = el.dataset.snowSurface === "pill" ? "pill" : "card";
				const cols = kind === "pill" ? 120 : 44;
				const maxH = kind === "pill" ? 11.5 : 8.5;
				st = {
					kind,
					cols,
					maxH,
					heights: new Float32Array(cols),
					caps: new Float32Array(cols),
					rimOffsets: new Float32Array(cols),
					cosThetas: new Float32Array(cols),
					cachedW: 0,
					cachedH: 0,
					liftY: 0,
					liftTarget: 0,
					lastShakeAt: 0,
				};
				surfaceMap.set(el, st);
			}
			return st;
		};

		const scanSurfaces = () => {
			const root = sceneRef?.current ?? scrollRef?.current;
			if (!root) {
				surfaceEls = [];
				return;
			}
			surfaceEls = Array.from(root.querySelectorAll<HTMLElement>("[data-snow-surface]"));
		};

		/** Single batched DOM measurement pass — NEVER called inside the per-frame animation loop. */
		const measureSurfaces = () => {
			measureRaf = 0;
			if (!canvas.isConnected || !width || !height) {
				cachedSurfaces = [];
				clipRect = null;
				return;
			}
			const cRect = canvas.getBoundingClientRect();
			if (cRect.width < 1 || cRect.height < 1) {
				cachedSurfaces = [];
				clipRect = null;
				return;
			}
			// Normalize viewport-space rects back to un-transformed canvas coordinates when an
			// ancestor (such as TabView's card scale transition) applies a CSS transform.
			const invX = width / cRect.width;
			const invY = height / cRect.height;
			const scrollElNow = scrollRef?.current;
			clipRect = scrollElNow
				? (() => {
						const sr = scrollElNow.getBoundingClientRect();
						return {
							left: (sr.left - cRect.left) * invX,
							top: (sr.top - cRect.top) * invY,
							width: sr.width * invX,
							height: sr.height * invY,
						};
					})()
				: null;

			const next: CachedSurface[] = [];
			for (const el of surfaceEls) {
				if (!el.isConnected) continue;
				const r = el.getBoundingClientRect();
				const w = r.width * invX;
				const h = r.height * invY;
				if (w < 32 || h < 16) continue;
				const left = (r.left - cRect.left) * invX;
				let top = (r.top - cRect.top) * invY;
				// Keep `top` anchored at the card's resting position so hover `liftY` never double-applies on scroll/resize.
				if (el === hoveredCard && el.matches(":hover")) top -= CARD_HOVER_LIFT;
				const inScroll = !!(scrollElNow && scrollElNow.contains(el));
				if (inScroll && clipRect) {
					if (top + h < clipRect.top || top > clipRect.top + clipRect.height + 16) continue;
				} else if (top > height + 24 || top + h < -24) {
					continue;
				}
				const st = stateFor(el);
				ensureSurfaceGeometry(st, w, h);
				next.push({ el, st, left, top, w, h, inScroll });
			}
			cachedSurfaces = next;
			pileDirty = true;
		};

		const scheduleMeasure = (rescan = false) => {
			if (rescan) scanSurfaces();
			if (!measureRaf) {
				measureRaf = window.requestAnimationFrame(() => {
					measureSurfaces();
					if (reducedMotion()) renderFrame(0);
				});
			}
		};

		const depositOnSurface = (st: SurfaceState, u: number, amount: number) => {
			const center = Math.round(u * (st.cols - 1));
			const kernel = st.kind === "pill" ? PILL_KERNEL : CARD_KERNEL;
			for (let k = 0; k < kernel.length; k++) {
				const idx = center + kernel[k][0];
				if (idx < 0 || idx >= st.cols) continue;
				const cap = st.caps[idx];
				if (cap <= 0.1) continue;
				st.heights[idx] = Math.min(cap, st.heights[idx] + amount * kernel[k][1]);
			}
			const span = st.kind === "pill" ? 5 : 3;
			const lo = Math.max(1, center - span);
			const hi = Math.min(st.cols - 2, center + span);
			for (let i = lo; i <= hi; i++) {
				st.heights[i] = Math.min(st.caps[i], st.heights[i] * 0.88 + (st.heights[i - 1] + st.heights[i + 1]) * 0.06);
			}
			pileDirty = true;
		};

		const depositOnGround = (u: number, amount: number) => {
			const center = Math.round(u * (GROUND_COLS - 1));
			for (let k = 0; k < GROUND_KERNEL.length; k++) {
				const idx = center + GROUND_KERNEL[k][0];
				if (idx < 0 || idx >= GROUND_COLS) continue;
				groundHeights[idx] = Math.min(GROUND_CAPS[idx], groundHeights[idx] + amount * GROUND_KERNEL[k][1]);
			}
			const lo = Math.max(1, center - 6);
			const hi = Math.min(GROUND_COLS - 2, center + 6);
			for (let i = lo; i <= hi; i++) {
				groundHeights[i] = Math.min(GROUND_CAPS[i], groundHeights[i] * 0.9 + (groundHeights[i - 1] + groundHeights[i + 1]) * 0.05);
			}
			groundHasSnow = true;
		};

		const drawGroundPile = () => {
			if (!groundHasSnow) return;
			const stepX = width / (GROUND_COLS - 1);
			ctx.fillStyle = groundGrad ?? (dark ? "rgba(232, 244, 255, 0.8)" : "rgba(244, 250, 255, 0.92)");
			if (!dark) {
				ctx.strokeStyle = "rgba(148, 184, 212, 0.42)";
				ctx.lineWidth = 0.75;
			}

			let i = 0;
			while (i < GROUND_COLS) {
				while (i < GROUND_COLS && groundHeights[i] < 0.18) i++;
				if (i >= GROUND_COLS) break;
				const start = Math.max(0, i - 1);
				while (i < GROUND_COLS && groundHeights[i] >= 0.18) i++;
				const end = Math.min(GROUND_COLS - 1, i);
				if (end - start < 2) continue;

				ctx.beginPath();
				ctx.moveTo(start * stepX, height);
				for (let k = start; k < end; k++) {
					const x1 = k * stepX;
					const y1 = height - groundHeights[k];
					const x2 = (k + 1) * stepX;
					const y2 = height - groundHeights[k + 1];
					ctx.quadraticCurveTo(x1, y1, (x1 + x2) * 0.5, (y1 + y2) * 0.5);
				}
				ctx.lineTo(end * stepX, height);
				ctx.closePath();
				ctx.fill();
				if (!dark) ctx.stroke();
			}
		};

		const drawSurfacePile = (pctx: CanvasRenderingContext2D, s: CachedSurface) => {
			const { st, left, w } = s;
			const top = s.top + st.liftY;
			let peak = 0;
			for (let i = 0; i < st.cols; i++) {
				if (st.heights[i] > peak) peak = st.heights[i];
			}
			if (peak < 0.2) return;

			const stepX = w / (st.cols - 1);
			// Avoid pctx.shadowBlur (CPU software Gaussian blur in Firefox); use a crisp solid/subtle rim stroke instead.
			pctx.fillStyle = dark ? "rgba(242, 249, 255, 0.95)" : "rgba(248, 252, 255, 0.97)";
			pctx.strokeStyle = dark ? "rgba(186, 230, 253, 0.24)" : "rgba(148, 184, 212, 0.45)";
			pctx.lineWidth = 0.85;

			let i = 0;
			while (i < st.cols) {
				while (i < st.cols && st.heights[i] < 0.16) i++;
				if (i >= st.cols) break;
				const start = Math.max(0, i - 1);
				while (i < st.cols && st.heights[i] >= 0.16) i++;
				const end = Math.min(st.cols - 1, i);
				if (end - start < 2) continue;

				pctx.beginPath();
				pctx.moveTo(left + start * stepX, top + st.rimOffsets[start]);
				for (let k = start; k < end; k++) {
					const x1 = left + k * stepX;
					const y1 = top + st.rimOffsets[k] - st.heights[k];
					const x2 = left + (k + 1) * stepX;
					const y2 = top + st.rimOffsets[k + 1] - st.heights[k + 1];
					pctx.quadraticCurveTo(x1, y1, (x1 + x2) * 0.5, (y1 + y2) * 0.5);
				}
				pctx.lineTo(left + end * stepX, top + st.rimOffsets[end]);

				for (let k = end; k >= start; k--) {
					const sh = st.heights[k];
					const overhang = sh > 0.35 ? Math.min(2.4, sh * 0.25) * (0.8 + 0.2 * Math.sin(k * 0.5)) * (0.45 + 0.55 * st.cosThetas[k]) : 0;
					pctx.lineTo(left + k * stepX, top + st.rimOffsets[k] + overhang);
				}
				pctx.closePath();
				pctx.fill();
				pctx.stroke();
			}
		};

		const syncFlakeCount = () => {
			if (!width || !height) return;
			const requested = Math.max(10, maxParticlesRef.current);
			const target = IS_LOW_SPEC ? Math.min(requested, LOW_SPEC_MAX_FLAKES) : requested;
			if (flakes.length < target) {
				while (flakes.length < target) flakes.push(makeFlake(width, height, true));
			} else if (flakes.length > target) {
				flakes.length = target;
			}
		};

		const renderPileOverlay = (dt: number) => {
			const pc = pileCanvasRef?.current;
			if (!pc || !pc.width || !pc.height) return;
			const pctx = pc.getContext("2d", { alpha: true });
			if (!pctx) return;

			pctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			pctx.clearRect(0, 0, width, height);

			for (let i = 0; i < cachedSurfaces.length; i++) {
				const s = cachedSurfaces[i];
				if (!s.inScroll) drawSurfacePile(pctx, s);
			}
			if (clipRect) {
				pctx.save();
				pctx.beginPath();
				pctx.rect(clipRect.left, clipRect.top, clipRect.width, clipRect.height);
				pctx.clip();
				for (let i = 0; i < cachedSurfaces.length; i++) {
					const s = cachedSurfaces[i];
					if (s.inScroll) drawSurfacePile(pctx, s);
				}
				pctx.restore();
			} else {
				for (let i = 0; i < cachedSurfaces.length; i++) {
					const s = cachedSurfaces[i];
					if (s.inScroll) drawSurfacePile(pctx, s);
				}
			}

			if (shaken.length > 0) {
				pctx.fillStyle = dark ? "#ffffff" : "#6494b8";
				const kept: ShakenFlake[] = [];
				for (let i = 0; i < shaken.length; i++) {
					const p = shaken[i];
					p.life += dt;
					if (p.life >= p.maxLife) continue;
					p.vy += 125 * dt;
					p.x += p.vx * dt;
					p.y += p.vy * dt;
					const fade = 1 - p.life / p.maxLife;
					pctx.globalAlpha = p.alpha * fade;
					pctx.beginPath();
					pctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
					pctx.fill();
					kept.push(p);
				}
				pctx.globalAlpha = 1;
				shaken = kept;
			}
			pileDirty = shaken.length > 0;
		};

		const renderFrame = (dt: number) => {
			if (!width || !height) return;
			syncFlakeCount();
			ctx.clearRect(0, 0, width, height);
			elapsed += dt;

			const surfaces = cachedSurfaces;
			const surfaceCount = surfaces.length;

			if (dt > 0) {
				// Smoothly glide hovered quick-link snow caps up/down in sync with LinkCard's `hover:-translate-y-0.5`.
				for (let j = 0; j < surfaceCount; j++) {
					const st = surfaces[j].st;
					const diff = st.liftTarget - st.liftY;
					if (Math.abs(diff) > 0.02) {
						st.liftY += diff * Math.min(1, dt * 18);
						pileDirty = true;
					} else if (st.liftY !== st.liftTarget) {
						st.liftY = st.liftTarget;
						pileDirty = true;
					}
				}
			}

			if (dt > 0) {
				for (let i = 0; i < flakes.length; i++) {
					const f = flakes[i];
					const prevY = f.y;
					f.y += f.speedY * dt;
					f.x += Math.sin(elapsed * f.swayFreq + f.phase) * f.swayAmp * dt;
					if (f.crystal) f.angle += f.spin * dt;

					let landed = false;
					if (f.depth > 0.45 && surfaceCount > 0) {
						for (let j = 0; j < surfaceCount; j++) {
							const s = surfaces[j];
							if (f.x < s.left || f.x > s.left + s.w) continue;
							const localX = f.x - s.left;
							const u = localX / s.w;
							const col = Math.max(0, Math.min(s.st.cols - 1, Math.round(u * (s.st.cols - 1))));
							const cap = s.st.caps[col];
							if (cap <= 0.35 || s.st.heights[col] >= cap * 0.97) continue;
							const surfaceY = s.top + s.st.liftY + s.st.rimOffsets[col] - s.st.heights[col];
							if (s.inScroll && clipRect && (surfaceY < clipRect.top || surfaceY > clipRect.top + clipRect.height)) continue;
							if (prevY <= surfaceY + 4 && f.y >= surfaceY) {
								depositOnSurface(s.st, u, (f.crystal ? 1.15 : 0.8) * f.depth);
								f.y = -f.radius - Math.random() * 18;
								f.x = Math.random() * width;
								landed = true;
								break;
							}
						}
					}
					if (landed) continue;

					const gx = Math.max(0, Math.min(1, f.x / width));
					const gCol = Math.round(gx * (GROUND_COLS - 1));
					const groundY = height - groundHeights[gCol];
					if (f.y + f.radius >= groundY) {
						depositOnGround(gx, (f.crystal ? 0.95 : 0.62) * f.depth);
						f.y = -f.radius - Math.random() * 14;
						f.x = Math.random() * width;
						continue;
					}

					if (f.x < -16) f.x = width + 16;
					else if (f.x > width + 16) f.x = -16;
				}
			}

			// Batch ALL round flakes into 3 draw calls (1 per depth opacity bucket) — zero per-flake string allocs.
			const dotColor = dark ? "#ffffff" : "#6494b8";
			const alphas = dark ? BUCKET_ALPHAS_DARK : BUCKET_ALPHAS_LIGHT;
			ctx.fillStyle = dotColor;
			for (let b = 0; b < 3; b++) {
				ctx.globalAlpha = alphas[b];
				ctx.beginPath();
				for (let i = 0; i < flakes.length; i++) {
					const f = flakes[i];
					if (f.crystal || f.bucket !== b) continue;
					ctx.moveTo(f.x + f.radius, f.y);
					ctx.arc(f.x, f.y, f.radius, 0, Math.PI * 2);
				}
				ctx.fill();
			}

			// Batch ALL crystals into 1 single path stroke without save/translate/rotate/restore.
			ctx.globalAlpha = alphas[2];
			ctx.strokeStyle = dotColor;
			ctx.lineWidth = 0.9;
			ctx.lineCap = "round";
			ctx.beginPath();
			for (let i = 0; i < flakes.length; i++) {
				const f = flakes[i];
				if (!f.crystal) continue;
				const r = f.radius;
				const c0 = Math.cos(f.angle) * r;
				const s0 = Math.sin(f.angle) * r;
				// 3 axes separated by 60°: (c0, s0), (c0*cos60 - s0*sin60, ...), (c0*cos60 + s0*sin60, ...)
				const c1 = c0 * COS60 - s0 * SIN60;
				const s1 = s0 * COS60 + c0 * SIN60;
				const c2 = c0 * COS60 + s0 * SIN60;
				const s2 = s0 * COS60 - c0 * SIN60;
				ctx.moveTo(f.x - c0, f.y - s0);
				ctx.lineTo(f.x + c0, f.y + s0);
				ctx.moveTo(f.x - c1, f.y - s1);
				ctx.lineTo(f.x + c1, f.y + s1);
				ctx.moveTo(f.x - c2, f.y - s2);
				ctx.lineTo(f.x + c2, f.y + s2);
			}
			ctx.stroke();
			ctx.globalAlpha = 1;

			drawGroundPile();

			// Only touch the foreground pile canvas when snow actually landed, scrolled, shook, or resized.
			if (pileDirty || shaken.length > 0) renderPileOverlay(dt);
		};

		const clearSearchSnow = () => {
			let changed = false;
			for (let j = 0; j < cachedSurfaces.length; j++) {
				const s = cachedSurfaces[j];
				if (s.st.kind !== "pill") continue;
				const { st, left, top, w } = s;
				const snowyCols: number[] = [];
				for (let i = 0; i < st.cols; i++) {
					if (st.heights[i] > 0.35) snowyCols.push(i);
					if (st.heights[i] > 0) {
						st.heights[i] = Math.max(0, st.heights[i] * 0.87 - 0.32);
						changed = true;
					}
				}
				if (snowyCols.length > 0 && !reducedMotion() && shaken.length < 40) {
					const stepX = w / (st.cols - 1);
					const burst = Math.min(5, snowyCols.length);
					for (let b = 0; b < burst; b++) {
						const col = snowyCols[Math.floor(Math.random() * snowyCols.length)];
						shaken.push({
							x: left + col * stepX,
							y: top + st.rimOffsets[col] - st.heights[col],
							vx: (Math.random() - 0.5) * 52,
							vy: -(16 + Math.random() * 26),
							radius: 1.0 + Math.random() * 1.1,
							alpha: 0.72 + Math.random() * 0.22,
							life: 0,
							maxLife: 0.5 + Math.random() * 0.4,
						});
					}
				}
			}
			if (changed) {
				pileDirty = true;
				if (reducedMotion()) renderFrame(0);
			}
		};

		let hoveredCard: HTMLElement | null = null;

		/** Knocks part of a quick link card's snow cap loose and gently slumps the remaining snow on hover. */
		const shakeCardSnow = (cardEl: HTMLElement) => {
			const s = cachedSurfaces.find(surf => surf.el === cardEl);
			if (!s) return;
			const { st, left, w } = s;
			const top = s.top + st.liftY;
			const now = performance.now();
			if (now - st.lastShakeAt < 220) return;
			st.lastShakeAt = now;

			const snowyCols: number[] = [];
			for (let i = 0; i < st.cols; i++) {
				if (st.heights[i] > 0.35) snowyCols.push(i);
			}
			if (snowyCols.length === 0) return;

			// Knock more snow off the curved shoulders where it slides off easiest, plus a subtle lateral slump.
			const prev = new Float32Array(st.heights);
			const shiftDir = Math.random() < 0.5 ? -1 : 1;
			for (let i = 0; i < st.cols; i++) {
				const h = prev[i];
				if (h <= 0) continue;
				const edgeDist = Math.abs(i / (st.cols - 1) - 0.5) * 2; // 0 at center, 1 at corners
				const keep = Math.max(0.32, 0.64 - edgeDist * 0.16 + (Math.random() - 0.5) * 0.08);
				const neighbor = prev[Math.max(0, Math.min(st.cols - 1, i + shiftDir))];
				const slumped = h * 0.8 + neighbor * 0.2;
				st.heights[i] = Math.min(st.caps[i], Math.max(0, slumped * keep - 0.28));
			}

			if (!reducedMotion() && shaken.length < 72) {
				const stepX = w / (st.cols - 1);
				const burst = Math.min(9, Math.max(4, Math.ceil(snowyCols.length / 4)));
				const midX = left + w * 0.5;
				for (let b = 0; b < burst; b++) {
					const col = snowyCols[Math.floor(Math.random() * snowyCols.length)];
					const px = left + col * stepX;
					const outward = (px - midX) / Math.max(1, w * 0.5);
					shaken.push({
						x: px,
						y: top + st.rimOffsets[col] - prev[col],
						vx: outward * (24 + Math.random() * 26) + (Math.random() - 0.5) * 34,
						vy: -(18 + Math.random() * 28),
						radius: 1.0 + Math.random() * 1.25,
						alpha: 0.74 + Math.random() * 0.22,
						life: 0,
						maxLife: 0.52 + Math.random() * 0.45,
					});
				}
			}

			pileDirty = true;
			if (reducedMotion()) renderFrame(0);
		};

		const setCardHover = (cardEl: HTMLElement | null) => {
			if (cardEl === hoveredCard) return;
			if (hoveredCard) {
				const prevSt = surfaceMap.get(hoveredCard);
				if (prevSt) {
					prevSt.liftTarget = 0;
					if (reducedMotion()) prevSt.liftY = 0;
				}
			}
			hoveredCard = cardEl;
			if (cardEl) {
				const nextSt = surfaceMap.get(cardEl);
				if (nextSt) {
					nextSt.liftTarget = CARD_HOVER_LIFT;
					if (reducedMotion()) nextSt.liftY = CARD_HOVER_LIFT;
				}
				shakeCardSnow(cardEl);
			}
			pileDirty = true;
			if (reducedMotion()) renderFrame(0);
		};

		const onPointerOver = (e: PointerEvent) => {
			const card = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-snow-surface="card"]') : null;
			if (card) setCardHover(card);
		};

		const onPointerOut = (e: PointerEvent) => {
			if (!hoveredCard) return;
			const next = e.relatedTarget instanceof Element ? e.relatedTarget.closest<HTMLElement>('[data-snow-surface="card"]') : null;
			if (next !== hoveredCard) setCardHover(next);
		};

		if (clearSearchSnowRef) clearSearchSnowRef.current = clearSearchSnow;

		const resize = () => {
			// Use un-transformed layout dimensions (`clientWidth`/`clientHeight`) rather than
			// `getBoundingClientRect()`: when switching back from TabView, the tab frame is still
			// CSS-scaled down, and ResizeObserver doesn't re-fire when a CSS transform finishes.
			const nextW = Math.round(canvas.clientWidth);
			const nextH = Math.round(canvas.clientHeight);
			if (nextW < 2 || nextH < 2) return;
			width = nextW;
			height = nextH;
			// Cap DPR to 1 on low-spec Chromebooks and large viewports to cut 2D canvas GPU/RAM backing store by >50%.
			dpr = IS_LOW_SPEC ? 1 : Math.min(window.devicePixelRatio || 1, width > 1440 ? 1 : 1.5);
			canvas.width = Math.round(width * dpr);
			canvas.height = Math.round(height * dpr);
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

			groundGrad = ctx.createLinearGradient(0, height - GROUND_MAX_H, 0, height);
			if (dark) {
				groundGrad.addColorStop(0, "rgba(248, 252, 255, 0.88)");
				groundGrad.addColorStop(0.55, "rgba(224, 240, 255, 0.76)");
				groundGrad.addColorStop(1, "rgba(194, 222, 246, 0.65)");
			} else {
				groundGrad.addColorStop(0, "rgba(255, 255, 255, 0.95)");
				groundGrad.addColorStop(0.55, "rgba(232, 244, 252, 0.88)");
				groundGrad.addColorStop(1, "rgba(204, 224, 240, 0.8)");
			}

			const pc = pileCanvasRef?.current;
			if (pc) {
				pc.width = Math.round(width * dpr);
				pc.height = Math.round(height * dpr);
			}

			measureSurfaces();
			syncFlakeCount();
			pileDirty = true;
			renderFrame(0);
		};

		const tick = (now: number) => {
			raf = 0;
			if (document.hidden || reducedMotion()) return;
			if (lastTime && now - lastTime < FRAME_BUDGET_MS) {
				raf = window.requestAnimationFrame(tick);
				return;
			}
			const dt = lastTime ? Math.min(0.06, (now - lastTime) / 1000) : 0.032;
			lastTime = now;
			if (canvas.offsetParent !== null) renderFrame(dt);
			raf = window.requestAnimationFrame(tick);
		};

		const seedStaticDusting = () => {
			if (!groundHasSnow) {
				for (let i = 0; i < GROUND_COLS; i++) {
					groundHeights[i] = GROUND_CAPS[i] * 0.42;
				}
				groundHasSnow = true;
			}
			for (let j = 0; j < cachedSurfaces.length; j++) {
				const { st } = cachedSurfaces[j];
				let hasSnow = false;
				for (let i = 0; i < st.cols; i++) {
					if (st.heights[i] > 0.2) {
						hasSnow = true;
						break;
					}
				}
				if (!hasSnow) {
					for (let i = 0; i < st.cols; i++) {
						st.heights[i] = st.caps[i] * (0.36 + 0.1 * Math.sin(i * 0.35));
					}
				}
			}
			pileDirty = true;
		};

		const start = () => {
			if (document.hidden) return;
			if (reducedMotion()) {
				seedStaticDusting();
				renderFrame(0);
				return;
			}
			if (!raf) {
				lastTime = 0;
				raf = window.requestAnimationFrame(tick);
			}
		};

		const stop = () => {
			if (raf) {
				window.cancelAnimationFrame(raf);
				raf = 0;
			}
			shaken = [];
		};

		const onVisibility = () => {
			if (document.hidden) {
				stop();
			} else {
				scheduleMeasure(false);
				start();
			}
		};

		const onScroll = () => {
			scheduleMeasure(false);
		};

		scanSurfaces();
		resize();

		const ro = new ResizeObserver(resize);
		ro.observe(canvas);

		const scrollEl = scrollRef?.current;
		const observeRoot = sceneRef?.current ?? scrollEl;
		let mo: MutationObserver | null = null;
		if (scrollEl) scrollEl.addEventListener("scroll", onScroll, { passive: true });
		if (observeRoot) {
			mo = new MutationObserver(() => scheduleMeasure(true));
			mo.observe(observeRoot, { childList: true, subtree: true });
			observeRoot.addEventListener("pointerover", onPointerOver);
			observeRoot.addEventListener("pointerout", onPointerOut);
		}
		document.addEventListener("visibilitychange", onVisibility);
		start();

		return () => {
			if (clearSearchSnowRef && clearSearchSnowRef.current === clearSearchSnow) {
				clearSearchSnowRef.current = null;
			}
			setCardHover(null);
			stop();
			if (measureRaf) window.cancelAnimationFrame(measureRaf);
			ro.disconnect();
			mo?.disconnect();
			scrollEl?.removeEventListener("scroll", onScroll);
			observeRoot?.removeEventListener("pointerover", onPointerOver);
			observeRoot?.removeEventListener("pointerout", onPointerOut);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [showSnow, dark, active, motionPref, sceneRef, scrollRef, pileCanvasRef, clearSearchSnowRef]);

	if (!showSnow && !festive) return null;

	return (
		<div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden select-none">
			{/* Subtle winter frost & holiday glow when a Christmas theme is active */}
			{festive && (
				<>
					<div
						className="absolute inset-x-0 top-0 h-64"
						style={{
							background: dark
								? "radial-gradient(65% 85% at 50% 0%, rgba(230, 57, 70, 0.14) 0%, rgba(251, 191, 36, 0.06) 42%, rgba(56, 189, 248, 0.04) 68%, transparent 100%)"
								: "radial-gradient(65% 85% at 50% 0%, rgba(56, 189, 248, 0.16) 0%, rgba(214, 40, 57, 0.07) 48%, transparent 100%)",
						}}
					/>

					{/* Delicate twinkling holiday string lights along the top edge */}
					<div className="absolute inset-x-0 top-0 h-10">
						<svg viewBox={`0 0 100 ${WIRE_VIEW_H}`} preserveAspectRatio="none" className="size-full opacity-90">
							<path
								d={WIRE_PATH_D}
								fill="none"
								stroke={dark ? "rgba(255,255,255,0.18)" : "rgba(18,38,32,0.22)"}
								strokeWidth="1.25"
								vectorEffect="non-scaling-stroke"
							/>
						</svg>
						{LIGHT_BULBS.map((b, idx) => (
							<span
								key={idx}
								className="holiday-bulb absolute -translate-x-1/2 -translate-y-0.5 flex flex-col items-center"
								style={{
									left: `${b.x}%`,
									top: `${b.topPct}%`,
									animationDelay: b.delay,
									animationDuration: b.dur,
									animationPlayState: active ? "running" : "paused",
								}}
							>
								<span className={`block w-1.5 h-1 rounded-t-xs ${dark ? "bg-neutral-400/70" : "bg-neutral-700/70"}`} />
								<span
									className="block w-2 h-2.5 rounded-full"
									style={{
										backgroundColor: b.color,
										boxShadow: dark ? `0 0 8px 1px ${b.color}88` : `0 0 6px 1px ${b.color}70`,
									}}
								/>
							</span>
						))}
					</div>
				</>
			)}

			{showSnow && <canvas ref={canvasRef} className="absolute inset-0 size-full" />}
		</div>
	);
});
