import { Children, createElement } from "react";
import "../../libs/holy-compat";
import { HolyDynamic, type HolyRichProps } from "@sysce/estrogen/cloak/react";
import { HolyText } from "./HolyText";

export { HolyDynamic, type HolyRichProps };

/** Encrypt static inline text runs, leaving wrapped elements and numbers alone. */
export function HolyRich({ as: Component = "span", className = "", children, ...props }: HolyRichProps) {
	const mapped = Children.map(children, child => {
		if (typeof child !== "string" || child.trim() === "") return child;
		return createElement(HolyText, { as: "span", text: child });
	});
	return createElement(Component, { ...props, className: `holy-rich ${className}`.trim() }, mapped);
}

export default HolyRich;
