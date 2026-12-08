import { useEffect, useState } from "react";

const NAV_EVENT = "fr:location";

const readPathname = () => (typeof window === "undefined" ? "/" : window.location.pathname || "/");

/** Push a same-origin path to browser history and notify `usePathname()` subscribers. */
export function navigateTo(path: string): void {
	if (typeof window === "undefined") return;
	const target = path || "/";
	if (window.location.pathname + window.location.search + window.location.hash !== target) {
		try {
			window.history.pushState(null, "", target);
		} catch {
			return;
		}
	}
	window.dispatchEvent(new Event(NAV_EVENT));
}

/** Reactive wrapper around `window.location.pathname` (replaces `react-router-dom`'s `useLocation`). */
export function usePathname(): string {
	const [pathname, setPathname] = useState(readPathname);

	useEffect(() => {
		const sync = () => setPathname(readPathname());
		window.addEventListener("popstate", sync);
		window.addEventListener(NAV_EVENT, sync);
		return () => {
			window.removeEventListener("popstate", sync);
			window.removeEventListener(NAV_EVENT, sync);
		};
	}, []);

	return pathname;
}
