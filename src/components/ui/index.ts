/**
 * Flux's shared UI primitives. Every screen builds from these; see "Using the primitives" in
 * docs/DESIGN.md. Each imports its own CSS, which uses only the tokens in src/styles/base.css.
 */
export { Avatar, type AvatarStatus } from "./Avatar.js";
export { Appear } from "./Appear.js";
export { Badge } from "./Badge.js";
export { Button } from "./Button.js";
export { Dialog } from "./Dialog.js";
export { IconButton } from "./IconButton.js";
export { Input } from "./Input.js";
export { ContextMenu, DropdownMenu, MenuList, type MenuEntry } from "./Menu.js";
export { Popover } from "./Popover.js";
export { RollingCount } from "./RollingCount.js";
export { SegmentedControl, type SegmentOption } from "./SegmentedControl.js";
export { Select, type SelectOption } from "./Select.js";
export { Slider } from "./Slider.js";
export { SlideSwap, sideInOrder, slideIn } from "./SlideSwap.js";
export { Spinner } from "./Spinner.js";
export { Toggle } from "./Toggle.js";
export { Tooltip, TooltipBubble } from "./Tooltip.js";
export { isMac, platform } from "./shortcut.js";
export type { Align, Rect, Side } from "./internal/position.js";
