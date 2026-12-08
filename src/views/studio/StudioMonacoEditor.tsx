import { loader, type Monaco } from "@monaco-editor/react";
import type * as MonacoEditor from "monaco-editor";
import { useEffect, useRef, useState } from "react";
import { HolyText } from "../../components/common/HolyText";
import { applyStudioMonacoTheme, registerStudioLanguages, STUDIO_THEME_NAME } from "./monacoTheme";

const viewStates = new Map<string, MonacoEditor.editor.ICodeEditorViewState>();

/** Builds a valid Monaco `inmemory://` URI preserving the filename & extension for language workers. */
const toModelUri = (monaco: Monaco, modelPath: string) => {
	const safe = modelPath
		.replace(/^\/+/, "")
		.split("/")
		.map(seg => encodeURIComponent(seg.replace(/:/g, "_")))
		.join("/");
	return monaco.Uri.parse(`inmemory://studio/${safe}`);
};

/** Disposes a tab's cached Monaco model and view state when the tab is closed. */
export const disposeStudioModel = (modelPath: string): void => {
	viewStates.delete(modelPath);
	const monaco = loader.__getMonacoInstance() as Monaco | null;
	if (!monaco) return;
	const model = monaco.editor.getModel(toModelUri(monaco, modelPath));
	model?.dispose();
};

export interface StudioMonacoEditorProps {
	modelPath: string;
	language: string;
	value: string;
	dark: boolean;
	themeKey?: unknown;
	fontSize: number;
	wordWrap: boolean;
	minimap: boolean;
	jumpTarget?: { token: number; line: number } | null;
	onChange: (value: string) => void;
	onCursorChange?: (pos: { line: number; col: number }) => void;
	onEditorReady?: (editor: MonacoEditor.editor.IStandaloneCodeEditor | null) => void;
}

export const StudioMonacoEditor = ({
	modelPath,
	language,
	value,
	dark,
	themeKey,
	fontSize,
	wordWrap,
	minimap,
	jumpTarget,
	onChange,
	onCursorChange,
	onEditorReady,
}: StudioMonacoEditorProps) => {
	const containerRef = useRef<HTMLDivElement>(null);
	const monacoRef = useRef<Monaco | null>(null);
	const editorRef = useRef<MonacoEditor.editor.IStandaloneCodeEditor | null>(null);
	const activePathRef = useRef<string>(modelPath);
	const applyingRef = useRef(false);

	const latestPropsRef = useRef({ modelPath, language, value, dark, fontSize, wordWrap, minimap, onChange, onCursorChange, onEditorReady });
	latestPropsRef.current = { modelPath, language, value, dark, fontSize, wordWrap, minimap, onChange, onCursorChange, onEditorReady };

	const [ready, setReady] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);

	const getOrCreateModel = (monaco: Monaco, path: string, lang: string, text: string) => {
		const uri = toModelUri(monaco, path);
		const existing = monaco.editor.getModel(uri);
		if (existing && !existing.isDisposed()) {
			if (existing.getLanguageId() !== lang) monaco.editor.setModelLanguage(existing, lang);
			if (existing.getValue() !== text) {
				applyingRef.current = true;
				existing.setValue(text);
				applyingRef.current = false;
			}
			return existing;
		}
		return monaco.editor.createModel(text, lang, uri);
	};

	// StrictMode-safe mount/unmount lifecycle: always nulls editorRef on dispose so no effect ever touches a disposed instance.
	useEffect(() => {
		let cancelled = false;
		let editor: MonacoEditor.editor.IStandaloneCodeEditor | null = null;
		const disposables: MonacoEditor.IDisposable[] = [];

		loader
			.init()
			.then(monaco => {
				if (cancelled || !containerRef.current) return;
				monacoRef.current = monaco;
				registerStudioLanguages(monaco);
				const p = latestPropsRef.current;
				applyStudioMonacoTheme(monaco, p.dark);

				const model = getOrCreateModel(monaco, p.modelPath, p.language, p.value);
				activePathRef.current = p.modelPath;

				const created = monaco.editor.create(containerRef.current, {
					model,
					theme: STUDIO_THEME_NAME,
					automaticLayout: true,
					fontSize: p.fontSize,
					fontLigatures: true,
					minimap: { enabled: p.minimap },
					wordWrap: p.wordWrap ? "on" : "off",
					scrollBeyondLastLine: false,
					smoothScrolling: true,
					padding: { top: 12, bottom: 12 },
					tabSize: 2,
					renderLineHighlight: "line",
					bracketPairColorization: { enabled: true },
				});
				editor = created;
				editorRef.current = created;

				const saved = viewStates.get(p.modelPath);
				if (saved) created.restoreViewState(saved);

				disposables.push(
					created.onDidChangeModelContent(() => {
						if (applyingRef.current) return;
						latestPropsRef.current.onChange(created.getValue());
					}),
					created.onDidChangeCursorPosition((e: MonacoEditor.editor.ICursorPositionChangedEvent) => {
						latestPropsRef.current.onCursorChange?.({ line: e.position.lineNumber, col: e.position.column });
					}),
				);

				latestPropsRef.current.onEditorReady?.(created);
				setReady(true);
				setLoadError(null);
			})
			.catch(err => {
				if (cancelled || err?.type === "cancelation") return;
				console.error("Monaco init failed:", err);
				setLoadError(err instanceof Error ? err.message : "Could not load code editor.");
			});

		return () => {
			cancelled = true;
			for (const d of disposables) d.dispose();
			if (editor) {
				try {
					const vs = editor.saveViewState();
					if (vs) viewStates.set(activePathRef.current, vs);
					// Detach model before disposing so open tab models keep their undo history cleanly.
					editor.setModel(null);
					editor.dispose();
				} catch {
					// Already disposed.
				}
			}
			editorRef.current = null;
			latestPropsRef.current.onEditorReady?.(null);
			setReady(false);
		};
	}, []);

	// Switch active model when `modelPath` or `language` changes.
	useEffect(() => {
		const editor = editorRef.current;
		const monaco = monacoRef.current;
		if (!editor || !monaco) return;

		if (activePathRef.current !== modelPath) {
			const prevView = editor.saveViewState();
			if (prevView) viewStates.set(activePathRef.current, prevView);
		}

		const nextModel = getOrCreateModel(monaco, modelPath, language, value);
		if (editor.getModel() !== nextModel) {
			applyingRef.current = true;
			editor.setModel(nextModel);
			const restored = viewStates.get(modelPath);
			if (restored) editor.restoreViewState(restored);
			applyingRef.current = false;
		}
		activePathRef.current = modelPath;
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [modelPath, language, ready]);

	// Sync programmatic value updates (e.g. revert, insert template, inspector editing manifest).
	useEffect(() => {
		const editor = editorRef.current;
		if (!editor) return;
		const model = editor.getModel();
		if (!model || model.isDisposed() || model.getValue() === value) return;
		applyingRef.current = true;
		model.pushEditOperations([], [{ range: model.getFullModelRange(), text: value }], () => null);
		applyingRef.current = false;
	}, [value, modelPath, ready]);

	// Sync editor options live.
	useEffect(() => {
		editorRef.current?.updateOptions({
			fontSize,
			wordWrap: wordWrap ? "on" : "off",
			minimap: { enabled: minimap },
		});
	}, [fontSize, wordWrap, minimap, ready]);

	// Re-apply Fracital theme live on theme/brightness change.
	useEffect(() => {
		const monaco = monacoRef.current;
		if (!monaco) return;
		const raf = requestAnimationFrame(() => applyStudioMonacoTheme(monaco, dark));
		return () => cancelAnimationFrame(raf);
	}, [dark, themeKey, ready]);

	// Jump to line when requested from Search panel.
	useEffect(() => {
		const editor = editorRef.current;
		if (!editor || !jumpTarget) return;
		editor.revealLineInCenter(jumpTarget.line);
		editor.setPosition({ lineNumber: jumpTarget.line, column: 1 });
		editor.focus();
	}, [jumpTarget, ready]);

	if (loadError) {
		return (
			<div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
				<HolyText as="div" text="Editor could not load" className="text-sm font-bold text-red-400" />
				<p className="text-xs font-mono text-(--text-secondary)">{loadError}</p>
			</div>
		);
	}

	return (
		<div className="relative size-full overflow-hidden">
			{!ready && (
				<div className="absolute inset-0 z-10 flex items-center justify-center bg-(--primary) text-xs font-semibold text-(--text-secondary) animate-pulse">
					<HolyText text="Starting editor…" />
				</div>
			)}
			<div ref={containerRef} className="size-full" />
		</div>
	);
};
