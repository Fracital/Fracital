import { useEffect, useRef, useState } from "react";
import { AudioVisualizer } from "audvis";

interface AudvisVisualizerProps {
	analyser: AnalyserNode | null;
	isPlaying: boolean;
	width?: number;
	height?: number;
	color?: string;
	opacity?: number;
	scale?: number;
	className?: string;
}

export const AudvisVisualizer = ({ analyser, isPlaying, width = 300, height = 100, color = "#ffffff", opacity = 1, scale = 1, className = "" }: AudvisVisualizerProps) => {
	const hostRef = useRef<HTMLDivElement>(null);
	const [inView, setInView] = useState(true);
	const [docVisible, setDocVisible] = useState(() => (typeof document === "undefined" ? true : !document.hidden));

	useEffect(() => {
		const onVis = () => setDocVisible(!document.hidden);
		document.addEventListener("visibilitychange", onVis);
		return () => document.removeEventListener("visibilitychange", onVis);
	}, []);

	useEffect(() => {
		const el = hostRef.current;
		if (!el || typeof IntersectionObserver === "undefined") return;
		const io = new IntersectionObserver(
			entries => {
				const entry = entries[0];
				if (entry) setInView(entry.isIntersecting);
			},
			{ threshold: 0.01 },
		);
		io.observe(el);
		return () => io.disconnect();
	}, [analyser]);

	if (!analyser) return null;

	// Pause the 60fps canvas + FFT loop whenever the tab/window is backgrounded or this visualizer is offscreen.
	const active = isPlaying && docVisible && inView && opacity > 0;

	return (
		<div
			ref={hostRef}
			className={className}
			style={{
				width: `${width}px`,
				height: `${height}px`,
				opacity,
				transform: `scale(${scale})`,
				transition: "opacity 0.3s ease, transform 0.3s ease",
			}}
		>
			<AudioVisualizer analyser={analyser} isActive={active} width={width} height={height} color={color} />
		</div>
	);
};
