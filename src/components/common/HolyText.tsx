import React from "react";
import "../../libs/holy-compat";
import { HolyDomText, type HolyTextProps as SharedHolyTextProps } from "@sysce/estrogen/cloak/react";

export interface HolyTextProps extends SharedHolyTextProps {}

// Fracital has always used native hosts (default `span`, preserving className,
// shadow content, ellipsis, and data attributes). Caching, adoptedStyleSheets
// reuse, and memoization live upstream in @sysce/estrogen/cloak/react.
export const HolyText = React.memo<HolyTextProps>(function HolyText({ as = "span", children, ...props }) {
	return (
		<HolyDomText as={as} {...props}>
			{typeof children === "string" ? children : undefined}
		</HolyDomText>
	);
});

export default HolyText;
