import { meFetch, refreshMe } from "./libs/auth";
import { readSettingsFile, writeValidatedSettingsJson } from "./libs/settingsFile";
import { applySyncedSettings } from "./libs/settingsSync";
import { startStreak } from "./libs/streak";
import { applySettingsDefaults } from "./libs/updater";
import { startScrobbler } from "./libs/scrobbler";
import { startDiscordPresence } from "./libs/discordPresence";
import { startGamePresence } from "./libs/gamePresence";
import { startSocialStatus } from "./libs/social";
import { initRadio } from "./libs/radio";
import { useSettingsStore } from "./store";
import { getLogin, SettingsPath, ThemePath, type COM } from "./types";
import { libcurl } from "libcurl.js";

let libcurlWasmLoaded = false;
const ensureLibcurlWasm = () => {
	if (libcurlWasmLoaded) return;
	libcurlWasmLoaded = true;
	// The name carries the build's stamp, like every vendored file the build rewrites (vite.config.ts buildStamp).
	void libcurl.load_wasm(`/vendor/net.${__BUILD_STAMP__}.wasm`).catch(error => {
		libcurlWasmLoaded = false;
		console.error("Failed to load libcurl WASM:", error);
	});
};

// Lazy proxy so the 1.4 MB libcurl WASM is only fetched if something actually touches window.fr.net.
const lazyNet = new Proxy(libcurl, {
	get(target, prop, receiver) {
		ensureLibcurlWasm();
		return Reflect.get(target, prop, receiver);
	},
});
declare const __BUILD_STAMP__: string;
declare global {
	interface Window {
		fr: COM;
	}
}

/** filer.min.js (index.html) must have run before window.fr exists: views restored at startup read the file system as they mount. */
const filerReady = () =>
	typeof Filer !== "undefined"
		? Promise.resolve()
		: new Promise<void>((resolve, reject) => {
				const script = document.querySelector<HTMLScriptElement>('script[src$="/filer.min.js"]');
				if (!script) return reject(new Error("Filer script is missing"));
				script.addEventListener("load", () => resolve(), { once: true });
				script.addEventListener("error", () => reject(new Error("Filer failed to load")), { once: true });
			});

export const Api = async () => {
	await filerReady();
	const { getSettings, setSettings } = useSettingsStore.getState();
	if (!window.loadLock) window.loadLock = false;
	let syncGetInFlight: Promise<boolean> | null = null;
	let settingsWatchAttached = false;
	let lastSyncedJson: string | null = null;
	let lastSyncedUserId: string | null = null;

	const ensureSettingsWatcher = () => {
		if (settingsWatchAttached) return;
		settingsWatchAttached = true;
		window.fr.fs.watch(SettingsPath, async (e: string, _f: string) => {
			if (e !== "change" || window.fr.sync.syncing) return;
			if ((await getLogin()) === null) return;
			void window.fr.sync.set();
		});
	};

	const runSyncGet = async (): Promise<boolean> => {
		window.fr.sync.syncing = true;
		try {
			const settings = await meFetch<{ value: string | null }>("/api/me/settings");
			ensureSettingsWatcher();
			if (!settings.value) return false;
			await writeValidatedSettingsJson(settings.value);
			// Settings saved by an older version lack newer keys; add their defaults.
			await applySettingsDefaults();
			const parsed = await readSettingsFile();
			if (!parsed) return false;
			lastSyncedJson = JSON.stringify(parsed, null, 4);
			await applySyncedSettings(parsed);
			return true;
		} catch {
			return false;
		} finally {
			window.fr.sync.syncing = false;
		}
	};

	window.fr = {
		theme: {
			getTheme: () => {
				const theme = getSettings("theme");
				return theme;
			},
			setTheme: async (name: string) => {
				if (getSettings("theme") === name) return false;
				const themes = await window.fr.fs.promises.readdir(ThemePath, "utf8");
				if (themes.find(theme => theme === name)) {
					setSettings("theme", name);
					return true;
				} else return false;
			},
		},
		dialog: {
			prompt: ({ title, message, defaultValue, onOk }: { title: string; message: string; defaultValue?: string; onOk: (value: string) => void }) => {
				console.log(title, message);
				const value = window.prompt(message, defaultValue || "");
				if (value !== null) {
					onOk(value);
				}
				return null;
			},
			alert: ({ title, message, onOk }: { title: string; message: string; onOk?: () => void }) => {
				console.log(title, message);
				window.alert(message);
				onOk?.();
			},
		},
		fs: Filer.fs,
		buffer: Filer.Buffer,
		sh: new Filer.fs.Shell(),
		net: lazyNet,
		sync: {
			// Settings sync with the signed-in Fracital Account (stores the raw settings.json text).
			get: () => {
				if (!syncGetInFlight) {
					syncGetInFlight = runSyncGet().finally(() => {
						syncGetInFlight = null;
					});
				}
				return syncGetInFlight;
			},
			set: async () => {
				window.fr.sync.syncing = true;
				try {
					const parsed = await readSettingsFile();
					if (!parsed) return;
					const value = JSON.stringify(parsed, null, 4);
					if (value === lastSyncedJson) return;
					await meFetch("/api/me/settings", { method: "PUT", body: JSON.stringify({ value }) });
					lastSyncedJson = value;
				} catch (err) {
					console.error("Settings sync failed:", err);
				} finally {
					window.fr.sync.syncing = false;
				}
			},
			syncing: false,
		},
	};

	if (!window.loadLock) {
		window.loadLock = true;

		startScrobbler();
		startDiscordPresence();
		startSocialStatus();
		startGamePresence();
		startStreak();
		initRadio();

		window.addEventListener("account-upd", () => {
			void (async () => {
				const login = await getLogin();
				if (!login?.id) {
					lastSyncedUserId = null;
					lastSyncedJson = null;
					return;
				}
				ensureSettingsWatcher();
				if (login.id !== lastSyncedUserId) {
					lastSyncedUserId = login.id;
					await window.fr.sync.get();
				}
			})();
		});

		void (async () => {
			// Confirm the saved login still has a live session (clears it if it expired).
			if ((await getLogin()) !== null) await refreshMe();
			const login = await getLogin();
			if (login !== null) {
				if (login.id) lastSyncedUserId = login.id;
				await window.fr.sync.get();
				ensureSettingsWatcher();
			}
		})();
	}
};
