import {
	ArrowDownTrayIcon,
	ArrowUpTrayIcon,
	CloudArrowUpIcon,
	CodeBracketIcon,
	PaintBrushIcon,
	PauseIcon,
	PencilSquareIcon,
	PlusIcon,
	PuzzlePieceIcon,
	ShieldExclamationIcon,
	ShoppingBagIcon,
	TrashIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { useEffect, useRef, useState } from "react";
import { ExtensionCreator, type ExtensionCreatorDraft } from "../components/ExtensionCreator";
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import { ADBLOCK_LISTS, type AdblockSettings, adblock } from "../extensions/adblock";
import { EXTENSIONS } from "../extensions/registry";
import { useExtensionsStore } from "../extensions/runtime";
import { saveExtensionSettings, useExtensionSettings } from "../extensions/state";
import type { Extension, ExtensionSettings } from "../extensions/types";
import {
	deleteUserExtension,
	exportExtensionJson,
	initUserExtensions,
	parseImportedExtension,
	saveUserExtension,
	updateUserExtensionSettings,
	useUserExtensionsStore,
	type UserExtensionRecord,
} from "../extensions/userExtensions";
import { getMe } from "../libs/auth";
import { useHolyAttr } from "../libs/holy-attr";
import { openInStudio } from "../libs/studioNav";
import { publishStoreExtension } from "../libs/storeApi";
import { useSettingsStore, useTabsStore } from "../store";

/** about:extensions: built-in & installed community/custom extensions, with creation, import/export, and store sharing. */
const Extensions = ({ className = "" }: { className?: string }) => {
	const dark = useSettingsStore(state => state.settings.brightness !== "light");
	const userExtensions = useUserExtensionsStore(state => state.extensions);
	const [creatorDraft, setCreatorDraft] = useState<ExtensionCreatorDraft | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [sharingId, setSharingId] = useState<string | null>(null);
	const importRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		void initUserExtensions();
	}, []);

	const openStore = () =>
		useTabsStore.getState().newTab({
			id: createId(),
			url: "about:store?kind=extension",
			displayUrl: "about:store?kind=extension",
			title: "Web Store",
			icon: null,
			current: true,
		});

	const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		e.target.value = "";
		if (!file) return;
		setError(null);
		setNotice(null);
		try {
			const raw = await file.text();
			const parsed = parseImportedExtension(raw, file.name.replace(/\.json$/i, ""));
			const saved = await saveUserExtension(parsed);
			setNotice(`Imported "${saved.name}".`);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not import extension file.");
		}
	};

	const handleShareToStore = async (ext: UserExtensionRecord) => {
		setError(null);
		setNotice(null);
		const me = await getMe().catch(() => null);
		if (!me) {
			useTabsStore.getState().newTab({ id: createId(), url: "about:account", displayUrl: "about:account", title: "Account", icon: null, current: true });
			return;
		}
		setSharingId(ext.id);
		try {
			const created = await publishStoreExtension({
				name: ext.name,
				description: ext.description,
				version: ext.version,
				matches: ext.matches,
				css: ext.css,
				js: ext.js,
				blockRules: ext.blockRules,
				runAt: ext.runAt,
				accentColor: ext.accentColor,
			});
			await saveUserExtension({
				...ext,
				id: ext.id,
				storeId: created.id,
				storeSlug: created.slug,
			});
			setNotice(created.status === "published" ? `Published "${created.name}" to the Web Store!` : `Submitted "${created.name}" for moderator review.`);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not submit extension.");
		} finally {
			setSharingId(null);
		}
	};

	const btnGhost = `flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-semibold cursor-pointer duration-150 shrink-0 ${
		dark ? "bg-[#ffffff10] hover:bg-[#ffffff1c]" : "bg-[#00000012] hover:bg-[#0000001e]"
	}`;

	return (
		<div className={`size-full overflow-y-auto p-6 ${className}`}>
			<div className="flex max-w-4xl flex-col gap-5">
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div className="flex flex-col gap-1">
						<HolyText as="h1" className="text-3xl font-bold" text="Extensions" />
						<HolyText
							as="p"
							className="text-sm text-(--text-secondary)"
							text="Add styles, userscripts, and block rules to the sites you visit. Extensions run only inside proxied tabs, and you can pause any of them per site."
						/>
					</div>
					<div className="flex flex-wrap items-center gap-2 shrink-0">
						<input ref={importRef} type="file" accept=".json,application/json" onChange={handleImportFile} className="hidden" />
						<button
							type="button"
							onClick={() => openInStudio({ newExt: true })}
							className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150 shrink-0"
						>
							<CodeBracketIcon className="size-4" />
							<HolyText text="Code in Studio" />
						</button>
						<button
							type="button"
							onClick={() => {
								setError(null);
								setCreatorDraft({
									name: "",
									description: "",
									author: "You",
									version: "1.0.0",
									matches: ["*"],
									runAt: "document-end",
									accentColor: "#fb74fe",
								});
							}}
							className={btnGhost}
						>
							<PlusIcon className="size-4 text-(--text-secondary)" />
							<HolyText text="Quick Create" />
						</button>
						<button type="button" onClick={() => importRef.current?.click()} className={btnGhost}>
							<ArrowUpTrayIcon className="size-4 text-(--text-secondary)" />
							<HolyText text="Import" />
						</button>
						<button type="button" onClick={openStore} className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-semibold bg-(--accent)/15 text-(--accent) hover:bg-(--accent) hover:text-white cursor-pointer duration-150 shrink-0">
							<ShoppingBagIcon className="size-4" />
							<HolyText text="Browse Store" />
						</button>
					</div>
				</div>

				{notice && <div className="px-3.5 py-2 rounded-lg text-xs font-semibold bg-emerald-500/15 text-emerald-300 self-start">{notice}</div>}
				{error && <div className="px-3.5 py-2 rounded-lg text-xs font-semibold bg-red-500/15 text-red-300 self-start">{error}</div>}

				{/* Installed & Custom Extensions */}
				<div className="flex flex-col gap-3">
					<div className="flex items-center justify-between gap-2">
						<HolyText as="h2" className="text-sm font-bold uppercase tracking-wider text-(--text-tertiary)" text="Installed Extensions" />
						{userExtensions.length > 0 && <span className="text-xs font-semibold text-(--text-tertiary)">{userExtensions.length}</span>}
					</div>

					{userExtensions.length === 0 ? (
						<div className={`flex flex-wrap items-center justify-between gap-3 p-4 rounded-xl border border-dashed ${dark ? "border-[#ffffff22] bg-[#ffffff05]" : "border-[#00000022] bg-[#00000005]"}`}>
							<div className="flex items-center gap-3 min-w-0">
								<span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-(--accent)/15 text-(--accent)">
									<PuzzlePieceIcon className="size-5" />
								</span>
								<div className="flex flex-col">
									<HolyText as="span" className="text-sm font-semibold" text="No custom or community extensions yet" />
									<HolyText as="span" className="text-xs text-(--text-tertiary)" text="Build your own site style, userscript, or block pack — or browse community extensions in the Web Store." />
								</div>
							</div>
							<button type="button" onClick={openStore} className="px-3 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150 shrink-0">
								<HolyText text="Explore Store" />
							</button>
						</div>
					) : (
						userExtensions.map(ext => (
							<UserExtensionCard
								key={ext.id}
								ext={ext}
								dark={dark}
								sharing={sharingId === ext.id}
								onEdit={() =>
									setCreatorDraft({
										editId: ext.id,
										name: ext.name,
										description: ext.description,
										author: ext.author,
										version: ext.version,
										matches: ext.matches,
										css: ext.css,
										js: ext.js,
										blockRules: ext.blockRules,
										runAt: ext.runAt,
										accentColor: ext.accentColor,
									})
								}
								onShare={() => void handleShareToStore(ext)}
								onDelete={() => void deleteUserExtension(ext.id)}
							/>
						))
					)}
				</div>

				{/* Built-in Extensions */}
				<div className="flex flex-col gap-3 pt-1">
					<HolyText as="h2" className="text-sm font-bold uppercase tracking-wider text-(--text-tertiary)" text="Built-in Extensions" />
					{EXTENSIONS.map(extension => (
						<ExtensionCard key={extension.id} extension={extension} />
					))}
				</div>
			</div>

			{creatorDraft && (
				<ExtensionCreator
					initial={creatorDraft}
					onClose={() => setCreatorDraft(null)}
					onSaved={saved => {
						setNotice(`Saved "${saved.name}".`);
					}}
				/>
			)}
		</div>
	);
};

const ActionBtn = ({ label, onClick, danger = false, children }: { label: string; onClick: () => void; danger?: boolean; children: React.ReactNode }) => {
	const { ref, placeholder } = useHolyAttr({ title: label, "aria-label": label });
	return (
		<button
			ref={ref}
			{...placeholder}
			type="button"
			onClick={onClick}
			className={`flex items-center justify-center size-8 rounded-lg cursor-pointer duration-150 ${
				danger ? "text-(--text-tertiary) hover:text-red-400 hover:bg-red-500/15" : "text-(--text-tertiary) hover:text-(--text-primary) hover:bg-(--text-primary)/10"
			}`}
		>
			{children}
		</button>
	);
};

const UserExtensionCard = ({
	ext,
	dark,
	sharing,
	onEdit,
	onShare,
	onDelete,
}: {
	ext: UserExtensionRecord;
	dark: boolean;
	sharing: boolean;
	onEdit: () => void;
	onShare: () => void;
	onDelete: () => void;
}) => {
	const [confirmDelete, setConfirmDelete] = useState(false);
	const blocked = useExtensionsStore(state => state.blocked[`user:${ext.id}`] ?? 0);

	useEffect(() => {
		if (!confirmDelete) return;
		const timer = window.setTimeout(() => setConfirmDelete(false), 3500);
		return () => window.clearTimeout(timer);
	}, [confirmDelete]);

	const handleExport = () => {
		const blob = new Blob([exportExtensionJson(ext)], { type: "application/json" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `${ext.id}.extension.json`;
		document.body.appendChild(a);
		a.click();
		a.remove();
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	};

	const siteLabel = ext.matches.includes("*")
		? "All sites"
		: ext.matches.length <= 2
			? ext.matches.join(", ")
			: `${ext.matches.slice(0, 2).join(", ")} +${ext.matches.length - 2}`;

	return (
		<section className={`flex flex-col gap-3.5 p-4 rounded-xl inset-shadow-(--inset-shadow-secondary) ${dark ? "bg-[#ffffff08]" : "bg-[#00000008]"}`}>
			<div className="flex items-start gap-3">
				<span
					className="flex size-11 shrink-0 items-center justify-center rounded-lg text-white duration-150 shadow-sm"
					style={{ backgroundColor: ext.enabled ? ext.accentColor : undefined, opacity: ext.enabled ? 1 : 0.45 }}
				>
					<PuzzlePieceIcon className="size-6" />
				</span>
				<div className="flex min-w-0 flex-1 flex-col gap-1">
					<div className="flex flex-wrap items-center gap-2">
						{/* Extension name and version: data values. */}
						<h3 className="text-lg font-bold truncate">{ext.name}</h3>
						<span className={`px-1.5 py-0.5 rounded-md text-[11px] font-mono font-semibold ${dark ? "bg-[#ffffff12]" : "bg-[#00000010]"}`}>v{ext.version}</span>
						{ext.storeId && (
							<HolyText as="span" text="Store" className="px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase bg-(--accent)/20 text-(--accent)" />
						)}
					</div>
					{ext.description && <p className="text-sm text-(--text-secondary)">{ext.description}</p>}
					<div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs text-(--text-tertiary)">
						<HolyRich as="span">
							by <HolyDynamic className="font-semibold text-(--text-secondary)">{ext.author}</HolyDynamic>
						</HolyRich>
						<span>·</span>
						<span className="font-mono text-[11px]">{siteLabel}</span>
						{ext.css && (
							<span className="flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-sky-500/15 text-sky-400">
								<PaintBrushIcon className="size-2.5" />
								<HolyText text="CSS" />
							</span>
						)}
						{ext.js && (
							<span className="flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-amber-500/15 text-amber-400">
								<CodeBracketIcon className="size-2.5" />
								<HolyText text="JS" />
							</span>
						)}
						{!!ext.blockRules?.length && (
							<span className="flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-rose-500/15 text-rose-400">
								<ShieldExclamationIcon className="size-2.5" />
								<span>{ext.blockRules.length}</span>
								<HolyText text={ext.blockRules.length === 1 ? "rule" : "rules"} />
							</span>
						)}
						{blocked > 0 && (
							<span>
								· {blocked.toLocaleString()} <HolyText text="blocked" />
							</span>
						)}
					</div>
				</div>

				<div className="flex items-center gap-1 shrink-0">
					{confirmDelete ? (
						<button
							type="button"
							onClick={() => {
								setConfirmDelete(false);
								onDelete();
							}}
							className="px-2.5 py-1 rounded-lg text-xs font-bold bg-red-500 text-white hover:bg-red-600 cursor-pointer duration-150"
						>
							<HolyText text="Remove?" />
						</button>
					) : (
						<>
							{!ext.storeId && (
								<ActionBtn label={sharing ? "Submitting…" : "Submit to Web Store"} onClick={() => !sharing && onShare()}>
									<CloudArrowUpIcon className={`size-4 ${sharing ? "animate-pulse text-(--accent)" : ""}`} />
								</ActionBtn>
							)}
							<ActionBtn label="Code in Studio" onClick={() => openInStudio({ extId: ext.id })}>
								<CodeBracketIcon className="size-4" />
							</ActionBtn>
							<ActionBtn label="Quick edit" onClick={onEdit}>
								<PencilSquareIcon className="size-4" />
							</ActionBtn>
							<ActionBtn label="Export extension JSON" onClick={handleExport}>
								<ArrowDownTrayIcon className="size-4" />
							</ActionBtn>
							<ActionBtn label="Remove extension" danger onClick={() => setConfirmDelete(true)}>
								<TrashIcon className="size-4" />
							</ActionBtn>
						</>
					)}
					<div className="pl-1">
						<Switch checked={ext.enabled} label={ext.name} onChange={enabled => void updateUserExtensionSettings(ext.id, { enabled })} />
					</div>
				</div>
			</div>

			<div className={`duration-150 ${ext.enabled ? "" : "opacity-50"}`}>
				<PausedSites allow={ext.allow} onChange={allow => void updateUserExtensionSettings(ext.id, { allow })} />
			</div>
		</section>
	);
};

const ExtensionCard = ({ extension }: { extension: Extension }) => {
	const settings = useExtensionSettings(extension);
	const status = useExtensionsStore(state => state.status[extension.id]);
	const blocked = useExtensionsStore(state => state.blocked[extension.id] ?? 0);
	const dark = useSettingsStore(state => state.settings.brightness !== "light");
	const Icon = extension.icon;
	const save = (changes: Partial<ExtensionSettings>) => void saveExtensionSettings(extension, changes);

	return (
		<section className={`flex flex-col gap-4 p-4 rounded-xl inset-shadow-(--inset-shadow-secondary) ${dark ? "bg-[#ffffff08]" : "bg-[#00000008]"}`}>
			<div className="flex items-start gap-3">
				<span className={`flex size-11 shrink-0 items-center justify-center rounded-lg duration-150 ${settings.enabled ? "bg-(--accent) text-white" : dark ? "bg-[#ffffff12] text-(--text-secondary)" : "bg-[#00000012] text-(--text-secondary)"}`}>
					<Icon className="size-6" />
				</span>
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<HolyText as="h2" className="text-xl font-semibold" text={extension.name} />
					<HolyText as="p" className="text-sm text-(--text-secondary)" text={extension.description} />
					<StatusLine enabled={settings.enabled} status={status} blocked={blocked} />
				</div>
				<Switch checked={settings.enabled} label={extension.name} onChange={enabled => save({ enabled })} />
			</div>
			<div className={`flex flex-col gap-4 duration-150 ${settings.enabled ? "" : "opacity-50"}`}>
				{extension.id === adblock.id && <AdblockOptions settings={settings as AdblockSettings} onChange={changes => save(changes)} />}
				<PausedSites allow={settings.allow} onChange={allow => save({ allow })} />
			</div>
		</section>
	);
};

const StatusLine = ({ enabled, status, blocked }: { enabled: boolean; status: ReturnType<typeof useExtensionsStore.getState>["status"][string] | undefined; blocked: number }) => {
	if (!enabled) return <HolyText as="p" className="text-xs font-medium text-(--text-tertiary)" text="Off" />;
	if (!status || status.state === "loading") return <HolyText as="p" className="text-xs font-medium text-(--text-tertiary)" text="Getting ready…" />;
	if (status.state === "error")
		return (
			<p className="text-xs font-medium text-red-400">
				<HolyText text="Couldn't start: " />
				{/* The reason it gave: a data value. */}
				{status.detail}
			</p>
		);
	return (
		<p className="flex flex-wrap gap-x-1.5 text-xs font-medium text-(--text-tertiary)">
			<HolyText className="text-(--accent)" text="On" />
			{status.state === "ready" && status.detail && (
				<span>
					{/* Counts: data values. */}· {status.detail} <HolyText text="rules" />
				</span>
			)}
			<span>
				· {blocked.toLocaleString()} <HolyText text="blocked since you opened Fracital" />
			</span>
		</p>
	);
};

const Switch = ({ checked, label, onChange }: { checked: boolean; label: string; onChange: (checked: boolean) => void }) => {
	const dark = useSettingsStore(state => state.settings.brightness !== "light");
	const { ref, placeholder } = useHolyAttr({ "aria-label": label });
	return (
		<label className="flex shrink-0 cursor-pointer select-none items-center pt-1">
			<input ref={ref} {...placeholder} type="checkbox" checked={checked} onChange={() => onChange(!checked)} className="sr-only peer" />
			<span className={`relative inline-block w-12 h-7 transition-colors duration-200 rounded-full peer-focus-visible:ring-2 peer-focus-visible:ring-(--accent) ${checked ? "bg-(--accent)" : dark ? "bg-[#ffffff18] hover:bg-[#ffffff24]" : "bg-[#00000025] hover:bg-[#00000035]"}`}>
				<span className={`absolute left-1 top-1 w-5 h-5 bg-white rounded-full shadow transform transition-transform duration-200 ${checked ? "translate-x-5" : ""}`} />
			</span>
		</label>
	);
};

/** The ad blocker's filter lists: at least one stays on. */
const AdblockOptions = ({ settings, onChange }: { settings: AdblockSettings; onChange: (changes: Partial<AdblockSettings>) => void }) => (
	<div className="flex flex-col gap-1.5">
		<HolyText as="h3" className="text-sm font-semibold text-(--text-secondary)" text="Filter lists" />
		<div className="flex flex-col gap-1">
			{ADBLOCK_LISTS.map(list => {
				const on = settings.lists.includes(list.id);
				const last = on && settings.lists.length === 1;
				return (
					<label key={list.id} className={`flex w-fit items-center gap-2 text-sm ${last ? "cursor-default" : "cursor-pointer"}`}>
						<input type="checkbox" checked={on} disabled={last} onChange={() => onChange({ lists: on ? settings.lists.filter(id => id !== list.id) : [...settings.lists, list.id] })} className="size-4 accent-(--accent)" />
						<HolyText className="font-semibold" text={list.name} />
						<HolyText className="text-(--text-tertiary)" text={list.about} />
					</label>
				);
			})}
		</div>
		<HolyText as="p" className="text-xs text-(--text-tertiary)" text="Works with the Scramjet and UV engines. Filter lists by EasyList (easylist.to), refreshed daily." />
	</div>
);

/** Turns typed text ("https://www.example.com/page", "example.com") into the site's hostname, or null. */
const toHost = (input: string) => {
	const text = input.trim().toLowerCase();
	if (!text) return null;
	try {
		const host = new URL(text.includes("://") ? text : `https://${text}`).hostname.replace(/^www\./, "");
		return host.includes(".") ? host : null;
	} catch {
		return null;
	}
};

/** The sites an extension is paused on: remove one, type one in, or pick one of the sites you have open. */
const PausedSites = ({ allow, onChange }: { allow: string[]; onChange: (allow: string[]) => void }) => {
	const [text, setText] = useState("");
	const tabs = useTabsStore(state => state.tabs);
	const dark = useSettingsStore(state => state.settings.brightness !== "light");
	const { ref: inputRef, placeholder: inputAttrs } = useHolyAttr({ placeholder: "example.com", "aria-label": "Site to pause on" });
	const { ref: addRef, placeholder: addAttrs } = useHolyAttr({ title: "Pause on this site", "aria-label": "Pause on this site" });
	const { ref: removeRef, placeholder: removeAttrs } = useHolyAttr({ title: "Unpause", "aria-label": "Unpause" });
	// Sites open in tabs that aren't paused yet, for one-tap pausing.
	const openSites = [...new Set(tabs.map(tab => (/^https?:/.test(tab.url) ? toHost(tab.url) : null)).filter((host): host is string => !!host && !allow.includes(host)))].slice(0, 6);
	const add = (host: string | null) => {
		if (!host || allow.includes(host)) return;
		onChange([...allow, host]);
		setText("");
	};
	const chip = `flex items-center gap-1 pl-2.5 pr-1.5 py-1 rounded-full text-sm font-medium ${dark ? "bg-[#ffffff12]" : "bg-[#00000012]"}`;

	return (
		<div className="flex flex-col gap-1.5">
			<HolyText as="h3" className="text-sm font-semibold text-(--text-secondary)" text="Paused on these sites" />
			{allow.length > 0 ? (
				<div className="flex flex-wrap gap-1.5">
					{allow.map(host => (
						<span key={host} className={chip}>
							{/* The site's hostname: a data value. */}
							{host}
							<button ref={removeRef} {...removeAttrs} type="button" className="flex rounded-full p-0.5 text-(--text-secondary) hover:text-(--text-primary) cursor-pointer" onClick={() => onChange(allow.filter(other => other !== host))}>
								<XMarkIcon className="size-3.5" />
							</button>
						</span>
					))}
				</div>
			) : (
				<HolyText as="p" className="text-xs text-(--text-tertiary)" text="None. It runs on every matching site." />
			)}
			<form
				className="flex max-w-sm items-center gap-2"
				onSubmit={e => {
					e.preventDefault();
					add(toHost(text));
				}}
			>
				{/* The site the user types: a form value. */}
				<input
					ref={inputRef}
					{...inputAttrs}
					type="text"
					value={text}
					onChange={e => setText(e.target.value)}
					className={`min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-sm font-medium text-(--text-primary) outline-none inset-shadow-[0_0_0_1.5px_#ffffff20] focus:inset-shadow-[0_0_0_1.5px_var(--accent)] ${dark ? "bg-[#ffffff10]" : "bg-[#00000012]"}`}
				/>
				<button ref={addRef} {...addAttrs} type="submit" disabled={!toHost(text)} className="flex shrink-0 items-center gap-1 px-3 py-1.5 rounded-lg text-sm font-semibold bg-(--accent) text-white cursor-pointer disabled:opacity-40 disabled:cursor-default">
					<PauseIcon className="size-4" />
					<HolyText text="Pause" />
				</button>
			</form>
			{openSites.length > 0 && (
				<div className="flex flex-wrap items-center gap-1.5">
					<HolyText className="text-xs text-(--text-tertiary)" text="Open now:" />
					{openSites.map(host => (
						<button key={host} type="button" className={`${chip} pr-2.5 cursor-pointer text-(--text-secondary) hover:text-(--text-primary)`} onClick={() => add(host)}>
							<PlusIcon className="size-3.5" />
							{/* The site's hostname: a data value. */}
							{host}
						</button>
					))}
				</div>
			)}
		</div>
	);
};

export default Extensions;
