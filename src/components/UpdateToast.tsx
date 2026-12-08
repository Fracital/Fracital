import { ArrowPathIcon, CheckCircleIcon, ChevronDownIcon, ExclamationTriangleIcon, SparklesIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { useEffect, useState } from "react";
import { useHolyAttr } from "../libs/holy-attr";
import { applyPendingUpdates, useUpdaterStore } from "../libs/updater";
import { useSettingsStore } from "../store";
import { HolyText } from "./common/HolyText";

/** Non-blocking floating toast prompting the user before applying non-breaking local FS updates. */
export const UpdateToast = () => {
	const dark = useSettingsStore(s => s.settings.brightness === "dark");
	const pending = useUpdaterStore(s => s.pending);
	const dismissed = useUpdaterStore(s => s.dismissed);
	const applying = useUpdaterStore(s => s.applying);
	const progressText = useUpdaterStore(s => s.progressText);
	const lastResult = useUpdaterStore(s => s.lastResult);
	const dismiss = useUpdaterStore(s => s.dismiss);
	const clearResult = useUpdaterStore(s => s.clearResult);

	const [detailsOpen, setDetailsOpen] = useState(false);

	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ "aria-label": "Dismiss update notice" });

	// Auto-clear success confirmation banner after a brief moment.
	useEffect(() => {
		if (!lastResult?.ok || pending.length > 0) return;
		const timer = window.setTimeout(() => clearResult(), 3500);
		return () => window.clearTimeout(timer);
	}, [lastResult, pending.length, clearResult]);

	const showResultOnly = pending.length === 0 && Boolean(lastResult);
	if (!showResultOnly && (pending.length === 0 || dismissed)) return null;

	return (
		<div
			role="status"
			aria-live="polite"
			className={`fixed bottom-4 right-4 z-[60] w-[calc(100vw-2rem)] max-w-sm rounded-xl border shadow-2xl p-3.5 flex flex-col gap-3 bg-(--secondary) duration-200 ${
				dark ? "border-[#ffffff1e]" : "border-[#00000020]"
			}`}
		>
			{showResultOnly && lastResult ? (
				<div className="flex items-center justify-between gap-2.5">
					<div className="flex items-center gap-2.5 min-w-0">
						{lastResult.ok ? (
							<CheckCircleIcon className="size-5 text-emerald-400 shrink-0" />
						) : (
							<ExclamationTriangleIcon className="size-5 text-red-400 shrink-0" />
						)}
						<HolyText as="span" className="text-xs font-semibold text-(--text-primary)" text={lastResult.message} />
					</div>
					<button
						ref={closeRef}
						{...closeAttrs}
						type="button"
						onClick={clearResult}
						className={`p-1 rounded-lg text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer shrink-0 ${
							dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"
						}`}
					>
						<XMarkIcon className="size-4" />
					</button>
				</div>
			) : (
				<>
					{/* Header */}
					<div className="flex items-start justify-between gap-2.5">
						<div className="flex items-start gap-2.5 min-w-0">
							<div className="flex items-center justify-center size-9 rounded-lg bg-(--accent)/18 text-(--accent) border border-(--accent)/35 shrink-0 mt-0.5">
								{applying ? <ArrowPathIcon className="size-4.5 animate-spin" /> : <SparklesIcon className="size-4.5" />}
							</div>
							<div className="min-w-0">
								<div className="flex items-center gap-1.5">
									<HolyText as="h2" className="text-sm font-bold text-(--text-primary)" text="Local Files Update" />
									<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold tabular-nums ${dark ? "bg-[#ffffff14] text-(--text-secondary)" : "bg-[#00000012] text-(--text-secondary)"}`}>
										{pending.length}
									</span>
								</div>
								<HolyText
									as="p"
									className="mt-0.5 text-xs text-(--text-secondary) leading-snug"
									text={applying ? progressText || "Updating local files..." : "New files and folder updates are ready. Nothing changes until you accept."}
								/>
							</div>
						</div>
						{!applying && (
							<button
								ref={closeRef}
								{...closeAttrs}
								type="button"
								onClick={dismiss}
								className={`p-1 rounded-lg text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer shrink-0 ${
									dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"
								}`}
							>
								<XMarkIcon className="size-4" />
							</button>
						)}
					</div>

					{/* Error message if previous attempt partially failed */}
					{lastResult && !lastResult.ok && !applying && (
						<div className="flex items-center gap-2 px-2.5 py-2 rounded-lg border border-red-500/30 bg-red-500/12 text-xs text-red-400">
							<ExclamationTriangleIcon className="size-4 shrink-0" />
							<HolyText text={lastResult.message} />
						</div>
					)}

					{/* Expandable change details */}
					<div className="flex flex-col gap-2">
						<button
							type="button"
							onClick={() => setDetailsOpen(v => !v)}
							className="inline-flex items-center gap-1 text-xs font-semibold text-(--text-secondary) hover:text-(--text-primary) cursor-pointer self-start"
						>
							<HolyText text={detailsOpen ? "Hide details" : "What's changing"} />
							<ChevronDownIcon className={`size-3.5 stroke-current stroke-[1.5] duration-150 ${detailsOpen ? "rotate-180" : ""}`} />
						</button>

						{detailsOpen && (
							<div
								className={`flex flex-col divide-y rounded-lg border overflow-hidden max-h-44 overflow-y-auto ${
									dark ? "bg-(--primary)/70 border-[#ffffff14] divide-[#ffffff10]" : "bg-(--primary)/70 border-[#00000014] divide-[#00000010]"
								}`}
							>
								{pending.map(item => (
									<div key={item.id} className="px-2.5 py-2 flex flex-col gap-0.5">
										<HolyText as="div" className="text-xs font-bold text-(--text-primary)" text={item.title} />
										<div className="text-[11px] text-(--text-tertiary) leading-snug">{item.summary}</div>
									</div>
								))}
							</div>
						)}
					</div>

					{/* Actions */}
					<div className="flex items-center gap-2">
						<button
							type="button"
							disabled={applying}
							onClick={() => void applyPendingUpdates()}
							className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer disabled:opacity-60 disabled:cursor-wait duration-150"
						>
							{applying && <ArrowPathIcon className="size-3.5 animate-spin" />}
							<HolyText text={applying ? "Updating..." : "Update Now"} />
						</button>
						<button
							type="button"
							disabled={applying}
							onClick={dismiss}
							className={`px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 border disabled:opacity-40 ${
								dark
									? "bg-[#ffffff0c] hover:bg-[#ffffff16] border-[#ffffff18] text-(--text-secondary) hover:text-(--text-primary)"
									: "bg-[#0000000c] hover:bg-[#00000016] border-[#00000018] text-(--text-secondary) hover:text-(--text-primary)"
							}`}
						>
							<HolyText text="Later" />
						</button>
					</div>
				</>
			)}
		</div>
	);
};
