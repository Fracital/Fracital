/**
 * Firefox throws SecurityError ("The operation is insecure.") whenever code
 * accesses window.localStorage or window.sessionStorage inside a cross-origin
 * iframe (such as an SVG loader hosted on jsDelivr) under strict cookie/storage
 * policies. Install an in-memory Storage shim before React or Zustand mounts so
 * the app renders cleanly instead of crashing.
 */
function ensureSafeStorage(prop: "localStorage" | "sessionStorage"): void {
	if (typeof window === "undefined") return;
	try {
		const s = window[prop];
		s.getItem("__probe");
	} catch {
		const mem = new Map<string, string>();
		const shim: Storage = {
			get length() {
				return mem.size;
			},
			clear() {
				mem.clear();
			},
			getItem(key: string) {
				const k = String(key);
				return mem.has(k) ? (mem.get(k) ?? null) : null;
			},
			key(index: number) {
				return Array.from(mem.keys())[index] ?? null;
			},
			removeItem(key: string) {
				mem.delete(String(key));
			},
			setItem(key: string, value: string) {
				mem.set(String(key), String(value));
			},
		};
		try {
			Object.defineProperty(window, prop, {
				configurable: true,
				enumerable: true,
				get: () => shim,
			});
		} catch {
			// Ignore if non-configurable.
		}
	}
}

ensureSafeStorage("localStorage");
ensureSafeStorage("sessionStorage");
