/**
 * Flux's shared UI primitives. Every screen builds from these; see "Using the primitives" in
 * docs/DESIGN.md. Each imports its own CSS, which uses only the tokens in src/styles/base.css.
 */
export { Avatar, type AvatarStatus } from "./Avatar.js";
export { Badge } from "./Badge.js";
export { Button, type ButtonVariant } from "./Button.js";
export { Dialog, DialogPanel } from "./Dialog.js";
export { IconButton } from "./IconButton.js";
export { Input } from "./Input.js";
export { Kbd } from "./Kbd.js";
export { ContextMenu, DropdownMenu, MenuList, type ContextMenuEntry, type MenuEntry } from "./Menu.js";
export { Popover } from "./Popover.js";
export { SegmentedControl, type SegmentOption } from "./SegmentedControl.js";
export { Select, SelectOptionList, type SelectOption } from "./Select.js";
export { Slider } from "./Slider.js";
export { Spinner } from "./Spinner.js";
export { Toggle } from "./Toggle.js";
export { Tooltip, TooltipBubble } from "./Tooltip.js";
export { formatShortcut, isMac } from "./shortcut.js";
export type { Side } from "./internal/position.js";
