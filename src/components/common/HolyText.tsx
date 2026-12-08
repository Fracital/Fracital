import React from "react";
import "../../libs/holy-compat";
import { HolyDomText, type HolyTextProps as SharedHolyTextProps } from "@sysce/estrogen/cloak/react";

export interface HolyTextProps extends SharedHolyTextProps {}

/** Native HTML elements permitted by the DOM spec to host a ShadowRoot via attachShadow(). */
const SHADOW_HOST_TAGS = new Set(["article", "aside", "blockquote", "body", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "main", "nav", "p", "section", "span"]);

// Fracital has always used native hosts (default `span`, preserving className,
// shadow content, ellipsis, and data attributes). Caching, adoptedStyleSheets
// reuse, and memoization live upstream in @sysce/estrogen/cloak/react.
export const HolyText = React.memo<HolyTextProps>(function HolyText({ as = "span", children, text, ciphertext, encrypted, ellipsis, revealForBots, ...props }) {
	const textChild = typeof children === "string" ? children : undefined;
	if (typeof as === "string" && !SHADOW_HOST_TAGS.has(as) && !as.includes("-")) {
		// Wrap non-shadow-hostable elements (e.g. label, li, strong) around a span host so attachShadow never throws.
		return React.createElement(
			as,
			props,
			<HolyDomText as="span" text={text} ciphertext={ciphertext} encrypted={encrypted} ellipsis={ellipsis} revealForBots={revealForBots}>
				{textChild}
			</HolyDomText>,
		);
	}
	return (
		<HolyDomText as={as} text={text} ciphertext={ciphertext} encrypted={encrypted} ellipsis={ellipsis} revealForBots={revealForBots} {...props}>
			{textChild}
		</HolyDomText>
	);
});

export default HolyText;
