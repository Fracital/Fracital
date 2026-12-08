import { createElement, forwardRef, useCallback } from "react";
import "../../libs/holy-compat";
import type { HolyInputProps } from "@sysce/estrogen/cloak/react";
import { type HolyAttrName, type HolyAttrValues, type UseHolyAttrOptions, type UseHolyAttrResult, useHolyAttr } from "../../libs/holy-attr";

export type { HolyInputProps, HolyAttrName, HolyAttrValues, UseHolyAttrOptions, UseHolyAttrResult };

/** Input and textarea with cloaked placeholder, title, aria-label, aria-description, and alt. */
export const HolyInput = forwardRef<HTMLInputElement | HTMLTextAreaElement, HolyInputProps>(function HolyInput(
	{ as = "input", placeholder, title, "aria-label": ariaLabel, "aria-description": ariaDescription, alt, ...rest },
	forwardedRef,
) {
	const values: HolyAttrValues = {};
	if (typeof placeholder === "string") values.placeholder = placeholder;
	if (typeof title === "string") values.title = title;
	if (typeof ariaLabel === "string") values["aria-label"] = ariaLabel;
	if (typeof ariaDescription === "string") values["aria-description"] = ariaDescription;
	if (typeof alt === "string") values.alt = alt;

	const { ref, placeholder: attrs } = useHolyAttr(values);

	const combined = useCallback(
		(node: HTMLInputElement | HTMLTextAreaElement | null) => {
			const cleanup = ref(node);
			if (typeof forwardedRef === "function") forwardedRef(node);
			else if (forwardedRef) forwardedRef.current = node;
			return cleanup;
		},
		[ref, forwardedRef],
	);

	return createElement(as, { ...attrs, ...rest, ref: combined });
});

export default HolyInput;
