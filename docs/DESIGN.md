# Flux design

Flux should look like serious equipment for talking to friends: matte graphite, hairlines, one
typeface set carefully, and color only where it means something. Cyan is Flux's color. It marks what
you can act on, what is active, and who is speaking, and nothing else. No glows, neon, gradients or
decorative animation; every motion reports a change of state.

Voice is the point of the app, so presence carries the visual weight: who is in a room, who is
talking, how good the connection is. The engine measures all of it, and the UI shows it directly.

## Color

The theme API is the 14 variables in `src/lib/themes.ts` (custom themes set them). Everything else
derives from them, so a custom theme re-skins the whole app.

| Token | Liminal value | Use |
|---|---|---|
| `--bg-primary` | `#0f1012` | Chat and main content |
| `--bg-secondary` | `#141518` | Sidebars, rail, settings nav |
| `--bg-tertiary` | `#1a1b1f` | Raised: menus, popovers, modals, cards |
| `--bg-hover` | `#212227` | Hovered rows on raised surfaces |
| `--bg-input` | `#17181c` | Fields, composer |
| `--border` | `#26282d` | Hairlines (1px) |
| `--text-primary` | `#ededef` | Body, names, titles |
| `--text-secondary` | `#a3a6ad` | Descriptions, meta |
| `--text-muted` | `#6e717a` | Placeholders, disabled, timestamps |
| `--accent` | `#22d3ee` | Primary actions, selection, focus, speaking |
| `--accent-hover` | `#67e8f9` | Hover on accent |
| `--danger` | `#f2555a` | Destructive actions, errors, disconnect |
| `--radius` | `10px` | Cards, popovers, menus |
| `--radius-lg` | `14px` | Modals and sheets |

Derived, defined once in `src/styles/base.css`:

- `--accent-soft`: accent at 14% (selected rows, accent chips); `--accent-line`: accent at 45% (focus rings, active borders); `--on-accent`: `#031419` (text on accent fills).
- `--mention`: `#f5b544` and `--mention-soft` (10%): mentions of you, nothing else.
- `--status-online` `#3ecf8e`, `--status-idle` `#f5b544`, `--status-dnd` `#f2555a`, `--status-offline` `var(--text-muted)`.
- `--speaking`: `var(--accent)`.
- `--scrim`: `rgba(5, 6, 8, 0.62)` behind modals.

Rules: no raw color literals in component CSS (use tokens; `color-mix()` on tokens for tints). Separation
comes from tone steps and hairlines, not shadows. Shadows exist only on floating layers.

## Type

Inter (variable, bundled, never fetched). Numbers that update or align use `font-variant-numeric:
tabular-nums` (timestamps, counters, latency, volumes).

| Token | Size / line | Weight | Use |
|---|---|---|---|
| `--font-2xs` | 11 / 16 | 600, uppercase, +0.06em | Section labels only |
| `--font-xs` | 12 / 16 | 400-500 | Timestamps, meta, badges |
| `--font-sm` | 13 / 18 | 400-500 | Sidebar rows, menus, buttons, inputs |
| `--font-md` | 14 / 20 | 400-500 | Settings rows, default UI text |
| `--font-lg` | 15 / 22 | 400 | Message body |
| `--font-xl` | 18 / 24 | 600 | Panel and modal titles |
| `--font-2xl` | 22 / 28 | 600, -0.01em | Page titles |
| `--font-3xl` | 30 / 36 | 600, -0.02em | Display: sign-in, channel start |

Weights 400, 500, 600 only. Sentence case everywhere ("Create room"); uppercase only for 11px section
labels. No emoji in UI copy, no exclamation marks.

## Space, radius, layers

- Spacing on a 4px grid: 4, 8, 12, 16, 20, 24, 32, 40, 48 (`--space-1` ... `--space-12`). 2 and 6 only
  inside dense controls.
- Radii derive from the theme so Minimal stays square: `--radius-xs` = 0.4 x `--radius` (badges, kbd),
  `--radius-sm` = 0.6x (menu items, small buttons), `--radius-md` = 0.8x (buttons, inputs, rows),
  `--radius` (cards, popovers, menus), `--radius-lg` (modals), `999px` (avatars, pills).
- Elevation: `--shadow-popover`: `0 0 0 1px var(--border), 0 8px 24px rgba(0,0,0,.45)`;
  `--shadow-modal`: `0 0 0 1px var(--border), 0 24px 64px rgba(0,0,0,.6)`. No blur, no glow.
- Layers: `--z-sticky` 10, `--z-rail` 20, `--z-dropdown` 100, `--z-popover` 200, `--z-modal` 300,
  `--z-toast` 400, `--z-tooltip` 500. No other z-index values.

## Motion

- Easing: `--ease-out` `cubic-bezier(0.16, 1, 0.3, 1)` for things arriving; `--ease-in`
  `cubic-bezier(0.4, 0, 1, 1)` for things leaving; `--ease-in-out` `cubic-bezier(0.65, 0, 0.35, 1)`
  for things moving.
- Durations: `--dur-1` 90ms (hover, press), `--dur-2` 150ms (menus, popovers, toggles),
  `--dur-3` 220ms (modals, panels), `--dur-4` 320ms (layout changes). Exits run at about 70% of the
  enter duration.
- Menus and popovers: fade plus 4px travel from their anchor. Modals: scrim fade, sheet from 0.98
  scale and 8px down. New messages: 6px rise and fade. Rows joining or leaving a room: height and
  fade.
- Speaking is the only continuous motion: a ring whose opacity and width follow the measured audio
  level, smoothed, never a canned pulse. Also allowed: typing dots, a loading spinner.
- `prefers-reduced-motion`: no transforms; fades of 90ms or less.

## Components

Shared primitives live in `src/components/ui/` and every screen uses them: Button (primary,
secondary, ghost, danger; 28/32/40px), IconButton with Tooltip, Toggle (accent track when on),
Slider (accent fill), Select, SegmentedControl, Dialog (scrim, header, body, footer with the primary
action on the right, Esc, focus trap), Menu/ContextMenu (16px icons, groups, separators, shortcut
hints, danger group), Popover, Avatar (photo or initials, status dot, speaking ring from a level),
Badge, Kbd. Icons are lucide at 16px in dense UI, 18px in toolbars, 20px in call controls, stroke
1.75; every icon-only button has a tooltip.

## Screens

- **Chat**: messages sit on the composer and grow upward, opening with a channel-start header.
  Consecutive messages from one person within 5 minutes form a group: avatar, name and time once,
  follow-ups compact with the time in the gutter on hover. Day dividers. No card per message; hover
  tints the row and shows a floating toolbar (react, reply, edit, more). Mentions of you get an amber
  bar and tint. Times read "3:41 PM", with "Yesterday" and dates in dividers.
- **Composer**: one field with attach on the left and emoji plus send inside on the right; send is an
  icon that enables with text. Enter sends.
- **Sidebar**: rooms live with the channels and show who is in them and who is speaking, not a card
  pinned to the bottom. When connected, the voice panel at the bottom shows the room, connection
  quality (latency in ms), mute, deafen and disconnect.
- **Settings**: a centered sheet (up to 1000 x 760) over the scrim, not a full-window takeover. Left
  nav, page title, 11px section labels, rows with label and description on the left and the control
  on the right, hairlines between rows, no card per group. Small choice sets are segmented controls,
  not big tiles.
- **Voice**: tiles on raised surfaces with the speaking ring, name, and mute and deafen state.
  Connection details are available, in tabular numbers.

## Removed

The animated app border and avatar ring styles (client side; the server still stores the old ring
fields), and every decorative keyframe: glows, neon, border flow, ring spin and wave, vinyl spin,
sidebar glow pulse.
