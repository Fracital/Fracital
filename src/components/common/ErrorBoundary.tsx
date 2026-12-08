import { ArrowPathIcon, CheckIcon, ClipboardDocumentIcon, ExclamationTriangleIcon, HomeIcon } from "@heroicons/react/24/solid";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { HolyText } from "./HolyText";

interface ErrorBoundaryProps {
	children: ReactNode;
	/** Changing this value resets a caught error automatically (e.g. navigating a tab to a new URL). */
	resetKey?: string;
	/** "view" renders an inline recovery card inside a tab; "app" fills the viewport as a last-resort guard. */
	scope?: "view" | "app";
	/** Optional context label (e.g. the tab's URL) shown in the crash report. */
	context?: string;
	onGoHome?: () => void;
}

interface ErrorBoundaryState {
	error: Error | null;
	componentStack: string;
	copied: boolean;
}

function formatErrorReport(error: Error, componentStack: string, context?: string): string {
	const lines: string[] = [];
	const name = error.name || "Error";
	const header = error.message ? `Uncaught ${name}: ${error.message}` : `Uncaught ${name}`;
	lines.push(header);
	if (context) lines.push(`URL: ${context}`);
	if (error.stack) {
		const trimmedStack = error.stack.trim();
		const firstLine = trimmedStack.split("\n")[0]?.trim();
		const stackBody = firstLine === `${name}: ${error.message}` || firstLine === name ? trimmedStack.split("\n").slice(1).join("\n") : trimmedStack;
		if (stackBody.trim()) {
			lines.push("");
			lines.push(stackBody);
		}
	}
	const cause = (error as Error & { cause?: unknown }).cause;
	if (cause) {
		lines.push("");
		lines.push(`Caused by: ${cause instanceof Error ? cause.stack || cause.message : String(cause)}`);
	}
	if (componentStack.trim()) {
		lines.push("");
		lines.push("Component Stack:");
		lines.push(componentStack.replace(/^\n+/, ""));
	}
	return lines.join("\n");
}

/** Catches render/lifecycle errors (including update-depth errors) so a broken view never wipes out the whole app. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
	state: ErrorBoundaryState = { error: null, componentStack: "", copied: false };
	private copyTimer: number | null = null;

	static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
		return { error };
	}

	componentDidCatch(error: Error, info: ErrorInfo) {
		const componentStack = info.componentStack ?? "";
		this.setState({ componentStack });
		console.error(`[ErrorBoundary:${this.props.scope ?? "view"}]`, error, componentStack);
	}

	componentDidUpdate(prevProps: ErrorBoundaryProps) {
		if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
			this.setState({ error: null, componentStack: "", copied: false });
		}
	}

	componentWillUnmount() {
		if (this.copyTimer !== null) window.clearTimeout(this.copyTimer);
	}

	private retry = () => {
		this.setState({ error: null, componentStack: "", copied: false });
	};

	private copyReport = (report: string) => {
		void navigator.clipboard?.writeText(report).then(() => {
			this.setState({ copied: true });
			if (this.copyTimer !== null) window.clearTimeout(this.copyTimer);
			this.copyTimer = window.setTimeout(() => this.setState({ copied: false }), 2000);
		});
	};

	render() {
		const { error, componentStack, copied } = this.state;
		if (!error) return this.props.children;
		const isApp = this.props.scope === "app";
		const report = formatErrorReport(error, componentStack, this.props.context);
		const errorTitle = error.message ? `Uncaught ${error.name || "Error"}: ${error.message}` : `Uncaught ${error.name || "Error"}`;

		return (
			<div className={`flex size-full items-center justify-center overflow-y-auto p-4 sm:p-6 ${isApp ? "min-h-screen bg-(--primary) text-(--text-primary)" : "bg-(--primary)/95 text-(--text-primary)"}`}>
				<div className="flex max-w-3xl w-full flex-col gap-4 rounded-2xl border border-[#ffffff18] bg-(--secondary) p-5 sm:p-6 shadow-xl">
					<div className="flex flex-wrap items-start justify-between gap-3">
						<div className="flex items-start gap-3 min-w-0">
							<div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-red-500/15 text-red-400">
								<ExclamationTriangleIcon className="size-5" />
							</div>
							<div className="min-w-0">
								<HolyText as="h2" className="text-base sm:text-lg font-extrabold leading-snug" text={isApp ? "Fracital crashed" : "This tab crashed"} />
								<HolyText
									as="p"
									className="text-xs sm:text-sm text-(--text-secondary) mt-0.5"
									text={isApp ? "An uncaught error stopped the app from rendering. Copy the stack trace below or reload." : "An uncaught error occurred in this tab. Your other tabs and music are unaffected."}
								/>
							</div>
						</div>
						<div className="flex flex-wrap items-center gap-2 shrink-0">
							<button
								type="button"
								onClick={() => this.copyReport(report)}
								className="inline-flex items-center gap-1.5 rounded-xl bg-(--tertiary) px-3 py-1.5 text-xs font-semibold text-(--text-primary) hover:brightness-110 cursor-pointer duration-150"
							>
								{copied ? <CheckIcon className="size-3.5 text-emerald-400" /> : <ClipboardDocumentIcon className="size-3.5" />}
								<HolyText text={copied ? "Copied" : "Copy error"} />
							</button>
							<button
								type="button"
								onClick={isApp ? () => window.location.reload() : this.retry}
								className="inline-flex items-center gap-1.5 rounded-xl bg-(--accent) px-3.5 py-1.5 text-xs font-bold text-white hover:brightness-110 cursor-pointer duration-150"
							>
								<ArrowPathIcon className="size-3.5" />
								<HolyText text={isApp ? "Reload Fracital" : "Try again"} />
							</button>
							{!isApp && this.props.onGoHome && (
								<button
									type="button"
									onClick={() => {
										this.setState({ error: null, componentStack: "", copied: false });
										this.props.onGoHome?.();
									}}
									className="inline-flex items-center gap-1.5 rounded-xl bg-(--tertiary) px-3 py-1.5 text-xs font-semibold text-(--text-primary) hover:brightness-110 cursor-pointer duration-150"
								>
									<HomeIcon className="size-3.5" />
									<HolyText text="Go Home" />
								</button>
							)}
						</div>
					</div>

					{/* Console-style full error & stack trace output (selectable diagnostic data). */}
					<div className="flex flex-col overflow-hidden rounded-xl border border-red-500/30 bg-[#120d10] text-left font-mono text-xs">
						<div className="flex items-center justify-between gap-2 border-b border-red-500/20 bg-red-500/12 px-3 py-2 text-red-300">
							<span className="font-bold break-all select-text">{errorTitle}</span>
							{this.props.context && <span className="shrink-0 rounded bg-black/35 px-1.5 py-0.5 text-[11px] text-red-200/80 select-text">{this.props.context}</span>}
						</div>
						<pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words p-3 leading-relaxed text-red-200/90 select-text">{report}</pre>
					</div>
				</div>
			</div>
		);
	}
}
