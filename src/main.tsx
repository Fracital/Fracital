import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { SsrLoader } from "./components/SsrLoader";
import { applyBootTheme } from "./libs/bootCache";
import { getCloakShadowRoot } from "./libs/cloak";
import { IS_FIREFOX } from "./libs/device";
import { startAdTransportProbe } from "./libs/stompAds";
import "./index.css";

const AppShell = lazy(() => import("./App"));

function mount() {
	// Cloaked pages hand over a closed shadow root with its own #root; mount
	// there so the app renders above the decoy without touching its DOM.
	const shadowRoot = getCloakShadowRoot();
	const el = shadowRoot?.getElementById("root") || document.getElementById("root");
	if (!el) {
		requestAnimationFrame(mount);
		return;
	}
	// Last time's theme, before the first render: the theme itself loads from Filer only once the app has started.
	applyBootTheme(shadowRoot ?? null);
	// Defer the ad transport probe until after first paint so bootAdStomp() and
	// STomp ad iframes never contend with React + Filer + estrogen VM on initial open
	// (critical on Firefox where the SW shares the Isolated Web Content process).
	const startProbe = () => {
		try {
			if (localStorage.getItem("fr:premium") !== "1") startAdTransportProbe();
		} catch {
			startAdTransportProbe();
		}
	};
	requestAnimationFrame(() => {
		window.setTimeout(startProbe, IS_FIREFOX ? 900 : 200);
	});
	const app = (
		<BrowserRouter>
			<Suspense fallback={<SsrLoader />}>
				<AppShell />
			</Suspense>
		</BrowserRouter>
	);
	// The server prerenders a static loader into #root so the first paint needs
	// no JS; createRoot replaces it on the first commit (no hydration to match).
	createRoot(el).render(<StrictMode>{app}</StrictMode>);
}

mount();
