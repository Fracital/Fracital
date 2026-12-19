import "./libs/safeStorage";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { ErrorBoundary } from "./components/common/ErrorBoundary";
import { SsrLoader } from "./components/SsrLoader";
import { applyBootTheme } from "./libs/bootCache";
import { getCloakShadowRoot, portalTarget } from "./libs/cloak";
import { IS_FIREFOX, IS_LOW_SPEC } from "./libs/device";
import "./index.css";

const AppShell = lazy(() => import("./App"));

function mount() {
	// Hard guard: never boot the Fracital app inside an ad-frame route (/_/v) or recursively inside another
	// Fracital window (e.g. if a misconfigured proxy or dev fallback ever returns index.html for an ad slot).
	if (window.location.pathname === "/_/v") return;
	try {
		if (window.self !== window.top && !getCloakShadowRoot() && (window.parent as Window & { appReady?: unknown })?.appReady) {
			return;
		}
	} catch {
		// Cross-origin parent frame: allow normal mount.
	}
	// Cloaked pages hand over a closed shadow root with its own #root; mount
	// there so the app renders above the decoy without touching its DOM.
	const shadowRoot = getCloakShadowRoot();
	const el = shadowRoot?.getElementById("root") || document.getElementById("root");
	if (!el) {
		requestAnimationFrame(mount);
		return;
	}
	// Mark low-spec hardware (2-4 core / <=4 GB Chromebooks) on the root (and decoy portal root) so CSS can drop heavy GPU blurs.
	if (IS_LOW_SPEC) {
		if (shadowRoot) {
			el.setAttribute("data-low-spec", "true");
			portalTarget().setAttribute("data-low-spec", "true");
		} else {
			document.documentElement.setAttribute("data-low-spec", "true");
		}
	}
	// Last time's theme, before the first render: the theme itself loads from Filer only once the app has started.
	applyBootTheme(shadowRoot ?? null);
	// Defer loading stompAds and starting the ad transport probe until after first paint
	// and app boot settle, keeping stompAds/stompEngine out of the initial entry chunk so
	// React mounts the shell before any proxy/ad code enters the VM.
	const scheduleProbe = () => {
		void import("./libs/analytics").then(m => m.scheduleAnalyticsProbe()).catch(() => undefined);
		void import("./libs/holtGuard").then(m => m.scheduleHoltClientGuard()).catch(() => undefined);
		try {
			if (localStorage.getItem("fr:premium") === "1") return;
		} catch {
			// continue when storage is blocked
		}
		void import("./libs/stompAds").then(m => m.scheduleAdTransportProbe()).catch(() => undefined);
	};
	requestAnimationFrame(() => {
		window.setTimeout(scheduleProbe, IS_FIREFOX || IS_LOW_SPEC ? 1200 : 400);
	});
	const app = (
		<ErrorBoundary scope="app">
			<Suspense fallback={<SsrLoader />}>
				<AppShell />
			</Suspense>
		</ErrorBoundary>
	);
	// The server prerenders a static loader into #root so the first paint needs
	// no JS; createRoot replaces it on the first commit (no hydration to match).
	createRoot(el).render(<StrictMode>{app}</StrictMode>);
}

mount();
