import React, { createElement, useEffect, useRef } from "react";
import "../../libs/holy-compat";
import { ELLIPSIS_SHADOW_CSS } from "@sysce/estrogen/cloak";
import type { HolyTextProps as SharedHolyTextProps } from "@sysce/estrogen/cloak/react";
import { cachedDashPlaceholder, cachedResolveHoly, cipherFor } from "../../libs/holy-cache";

export interface HolyTextProps extends SharedHolyTextProps {}

// Fracital has always used native hosts. Keep span as the default and preserve
// every call site's className, shadow content, ellipsis, and data attributes.
// Uses cached AES decryption and reuses the shadow <style>+<span> nodes on ellipsis updates.
export const HolyText = React.memo<HolyTextProps>(function HolyText({ as = "span", text, children, ciphertext, encrypted, ellipsis, revealForBots, className = "", style, ...props }) {
	const content = text ?? (typeof children === "string" ? children : "") ?? "";
	const cipher = cipherFor(content, ciphertext ?? encrypted);
	const hostRef = useRef<HTMLElement | null>(null);
	const shadowRef = useRef<ShadowRoot | null>(null);
	const ellipsisSpanRef = useRef<HTMLSpanElement | null>(null);

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const resolved = cachedResolveHoly(content, cipher, revealForBots ?? false);
		if (resolved.kind === "keep") {
			if (shadowRef.current) {
				if (ellipsisSpanRef.current) ellipsisSpanRef.current.textContent = cachedDashPlaceholder(content);
				else shadowRef.current.textContent = cachedDashPlaceholder(content);
			}
			return;
		}
		if (!shadowRef.current) {
			shadowRef.current = host.attachShadow({ mode: "closed" });
		}
		if (!ellipsis) {
			ellipsisSpanRef.current = null;
			shadowRef.current.textContent = resolved.plaintext;
			return;
		}
		if (ellipsisSpanRef.current && ellipsisSpanRef.current.isConnected) {
			ellipsisSpanRef.current.textContent = resolved.plaintext;
			return;
		}
		const styleEl = document.createElement("style");
		styleEl.textContent = ELLIPSIS_SHADOW_CSS;
		const span = document.createElement("span");
		span.className = "holy-ellipsis";
		span.textContent = resolved.plaintext;
		ellipsisSpanRef.current = span;
		shadowRef.current.replaceChildren(styleEl, span);
	}, [content, cipher, ellipsis, revealForBots]);

	const hostStyle = ellipsis
		? {
				display: "inline-block" as const,
				maxWidth: "100%",
				overflow: "hidden" as const,
				textOverflow: "ellipsis" as const,
				whiteSpace: "nowrap" as const,
				...style,
			}
		: style;

	return createElement(
		as,
		{
			...props,
			ref: hostRef,
			className: `obfuscated-text ${className}`.trim(),
			style: hostStyle,
			"data-ectext": cipher,
		},
		cachedDashPlaceholder(content),
	);
});

export default HolyText;
