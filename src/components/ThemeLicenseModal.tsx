import { CheckIcon, ClipboardDocumentIcon, ScaleIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { portalTarget } from "../libs/cloak";
import { useHolyAttr } from "../libs/holy-attr";
import type { ThemeRecord } from "../libs/theme";
import { HolyDynamic, HolyRich } from "./common/HolyRich";
import { HolyText } from "./common/HolyText";

interface ThemeLicenseModalProps {
	theme: ThemeRecord;
	licenseTitle: string;
	licenseRaw: string;
	licenseUrl: string;
	appDark: boolean;
	onClose: () => void;
}

const isApacheLicense = (title: string, raw: string, url: string) => /apache/i.test(title) || /apache/i.test(raw) || /apache\.org\/licenses\/license-2\.0/i.test(url);

let apacheTextPromise: Promise<string> | null = null;
const loadApacheLicense = (): Promise<string> => {
	if (!apacheTextPromise) {
		apacheTextPromise = import("../../LICENSE?raw")
			.then(mod => mod.default.trim())
			.catch(() => "");
	}
	return apacheTextPromise;
};

export const ThemeLicenseModal = ({ theme, licenseTitle, licenseRaw, licenseUrl, appDark, onClose }: ThemeLicenseModalProps) => {
	const apache = isApacheLicense(licenseTitle, licenseRaw, licenseUrl);
	const [licenseText, setLicenseText] = useState<string | null>(apache ? null : licenseRaw);
	const [copied, setCopied] = useState(false);

	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close", "aria-label": "Close" });

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.stopPropagation();
				onClose();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	useEffect(() => {
		if (!apache) {
			setLicenseText(licenseRaw);
			return;
		}
		let cancelled = false;
		void loadApacheLicense().then(text => {
			if (!cancelled) setLicenseText(text || licenseRaw);
		});
		return () => {
			cancelled = true;
		};
	}, [apache, licenseRaw]);

	const handleCopy = () => {
		const content = licenseText || licenseUrl || licenseRaw;
		if (!content) return;
		navigator.clipboard?.writeText(content).then(
			() => {
				setCopied(true);
				window.setTimeout(() => setCopied(false), 1800);
			},
			() => undefined,
		);
	};

	const borderCls = appDark ? "border-[#ffffff18]" : "border-[#00000018]";
	const bodyBgCls = appDark ? "bg-[#00000028] border-[#ffffff12]" : "bg-[#00000008] border-[#00000014]";

	return createPortal(
		<div
			role="dialog"
			aria-modal="true"
			onClick={e => {
				e.stopPropagation();
				if (e.target === e.currentTarget) onClose();
			}}
			onKeyDown={e => e.stopPropagation()}
			className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/55 backdrop-blur-sm"
		>
			<div className={`flex flex-col w-full max-w-2xl max-h-[82vh] rounded-2xl bg-(--secondary) border ${borderCls} shadow-2xl overflow-hidden text-(--text-primary)`}>
				{/* Header */}
				<div className={`flex items-center justify-between gap-3 px-4 py-3.5 border-b ${borderCls}`}>
					<div className="flex items-center gap-3 min-w-0">
						<div className="flex items-center justify-center size-9 rounded-xl bg-(--accent)/18 text-(--accent) shrink-0">
							<ScaleIcon className="size-5" />
						</div>
						<div className="min-w-0">
							<div className="flex items-center gap-2 min-w-0">
								{/* Theme name & license title are data values */}
								<h2 className="text-base font-bold text-(--text-primary) truncate">{theme.name}</h2>
								<span className="shrink-0 px-2 py-0.5 rounded-md text-[11px] font-bold bg-(--accent)/18 text-(--accent)">{licenseTitle}</span>
							</div>
							<HolyRich as="p" className="text-xs text-(--text-tertiary) truncate">
								by <HolyDynamic>{theme.author}</HolyDynamic>
								{theme.version ? (
									<>
										{" "}
										· v<HolyDynamic>{theme.version}</HolyDynamic>
									</>
								) : null}
							</HolyRich>
						</div>
					</div>
					<button
						type="button"
						ref={closeRef}
						{...closeAttrs}
						onClick={onClose}
						className="flex items-center justify-center size-8 rounded-lg text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/10 cursor-pointer duration-150 shrink-0"
					>
						<XMarkIcon className="size-5" />
					</button>
				</div>

				{/* License body */}
				<div className="flex-1 min-h-0 overflow-y-auto p-4">
					{licenseText === null ? (
						<div className="flex items-center justify-center py-12">
							<HolyText className="text-sm text-(--text-tertiary)" text="Loading license…" />
						</div>
					) : apache ? (
						<pre className={`p-4 rounded-xl border ${bodyBgCls} text-xs leading-relaxed font-mono text-(--text-secondary) whitespace-pre-wrap break-words select-text`}>
							{licenseText}
						</pre>
					) : (
						<div className={`flex flex-col gap-2.5 p-4 rounded-xl border ${bodyBgCls} select-text`}>
							<p className="text-sm font-semibold text-(--text-primary)">{licenseTitle}</p>
							{licenseUrl ? (
								<p className="text-xs font-mono text-(--text-secondary) break-all">{licenseUrl}</p>
							) : (
								<p className="text-xs leading-relaxed text-(--text-secondary) whitespace-pre-wrap break-words">{licenseText}</p>
							)}
						</div>
					)}
				</div>

				{/* Footer */}
				<div className={`flex items-center justify-between gap-2 px-4 py-3 border-t ${borderCls}`}>
					<button
						type="button"
						onClick={handleCopy}
						className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-(--text-secondary) hover:text-(--text-primary) bg-(--text-primary)/8 hover:bg-(--text-primary)/15 cursor-pointer duration-150"
					>
						{copied ? <CheckIcon className="size-4 text-emerald-500" /> : <ClipboardDocumentIcon className="size-4" />}
						<HolyText text={copied ? "Copied" : "Copy license"} />
					</button>
					<button
						type="button"
						onClick={onClose}
						className="px-4 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
					>
						<HolyText text="Close" />
					</button>
				</div>
			</div>
		</div>,
		portalTarget(),
	);
};
