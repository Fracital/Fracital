import React from "react";
import "../../libs/holy-compat";
import { HolyText as SharedHolyText, type HolyTextProps as SharedHolyTextProps } from "@sysce/estrogen/cloak/react";

export interface HolyTextProps extends SharedHolyTextProps {}

// Fracital has always used native hosts. Keep span as the default and preserve
// every call site's className, shadow content, ellipsis, and data attributes.
export const HolyText: React.FC<HolyTextProps> = ({ as = "span", ...props }) => <SharedHolyText as={as} {...props} />;

export default HolyText;
