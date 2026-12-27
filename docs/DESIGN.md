# Flux design

Flux should look like serious equipment for talking to friends: matte graphite, hairlines, one
typeface set carefully, and color only where it means something. Cyan is Flux's color. It marks what
you can act on, what is active, and who is speaking, and nothing else. No glows, neon, gradients or
decorative animation; every motion reports a change of state.

Voice is the point of the app, so presence carries the visual weight: who is in a room, who is
talking, how good the connection is. The engine measures all of it, and the UI shows it directly.

## Color

The theme API is the 14 variables in `src/lib/themes.ts` (custom themes set them). Everything else
derives from them, so a custom theme re-skins the whole app. This table is what ships: a test
(`src/lib/__tests__/themes.test.ts`) holds it to the stylesheet.

| Token | Liminal value | Use |
|---|---|---|
| `--bg-primary` | `#090a0b` | Chat and main content |
| `--bg-secondary` | `#0d0e10` | Sidebars, rail, settings nav |
| `--bg-tertiary` | `#121316` | Raised: menus, popovers, modals, cards |
| `--bg-hover` | `#191a1e` | Hovered rows on raised surfaces |
| `--bg-input` | `#0f1013` | Fields, composer |
| `--border` | `#1c1e22` | Hairlines (1px) |
| `--text-primary` | `#ededef` | Body, names, titles |
| `--text-secondary` | `#a3a6ad` | Descriptions, meta |
| `--text-muted` | `#82858e` | Placeholders, disabled, timestamps |
| `--accent` | `#22d3ee` | Primary actions, selection, focus, speaking |
| `--accent-hover` | `#67e8f9` | Hover on accent |
| `--danger` | `#f2555a` | Destructive actions, errors, disconnect |
| `--radius` | `10px` | Cards (room cards, the channel-start tile), popovers, menus |
| `--radius-lg` | `14px` | Modals and sheets |

Derived, defined once in `src/styles/base.css`:

- `--accent-soft`: accent at 14% (selected rows, accent chips); `--accent-line`: accent at 45% (focus rings, active borders); `--on-accent`: `#031419` (text on accent fills); `--on-danger`: `#1d0a0b` (text on danger fills, 5.6:1 where white was 3.4:1).
- `--mention`: `#60a5fa`, a blue apart from the cyan accent, and `--mention-soft` (10%): mentions
  of you, nothing else.
- `--status-online` `#3ecf8e`, `--status-idle` `#f5b544`, `--status-dnd` `#f2555a`, `--status-offline` `var(--text-muted)`.
- `--speaking`: `var(--accent)`.
- `--scrim`: `rgba(5, 6, 8, 0.62)` behind modals.

Rules: no raw color literals in component CSS (use tokens; `color-mix()` on tokens for tints). Separation
comes from tone steps and hairlines, not shadows. Shadows exist only on floating layers.

Contrast: text reads at WCAG AA (4.5:1) on every surface it sits on, muted text included; only
disabled controls go below. Liminal's muted text is 4.7 to 5.4:1 on its five surfaces. A custom theme gets the same floor from
`themeVariables` (`src/lib/themes.ts`): when its muted color falls short, the nearest step from it
toward its body text color that passes is used instead. The hues that aren't theme variables
(`--mention` and the presence colors, made for dark grounds) move toward its text color the same
way until the mention reads as text (also on its own tint) and the dots at 3:1, so a light theme
gets a darker blue and darker dots. The labels on its accent, danger and mention fills are a
near-black tinted with the fill or white, whichever reads better.

## Type

Inter (variable, bundled, never fetched), with its own italic for italics in messages (bundled too,
loaded the first time italic text shows). Numbers that update or align use `font-variant-numeric:
tabular-nums` (timestamps, counters, latency, volumes).

Emoji are Twemoji 15.0.3 images, bundled and never fetched: jdecked's maintained release that matches
the picker's data (Emoji 15.0), one SVG per emoji in `public/emoji`, copied and listed by
`scripts/twemoji.mjs`. The picker's grid and the composer's emoji suggestions draw from sprite sheets
of the same release instead, one per picker category at twice the 22 px they show at
(`public/emoji-sprites`, made by `scripts/emoji-sprites.py`): hundreds of emoji are then a few
pictures rather than a document each. Messages, reactions and the picker's footer keep the SVGs. The
picker offers only listed emoji, and only those become images; an emoji newer than the set stays
text. Settings, Updates credits the graphics (CC-BY 4.0).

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
- Radii derive from the theme's `--radius`: `--radius-xs` = 0.4 x `--radius` (badges, kbd),
  `--radius-sm` = 0.6x (menu items, small buttons), `--radius-md` = 0.8x (buttons, inputs, rows),
  `--radius` (cards, popovers, menus), `--radius-lg` (modals), `999px` (avatars, pills).
- Elevation: `--shadow-popover`: `0 0 0 1px var(--border), 0 8px 24px rgba(0,0,0,.45)`;
  `--shadow-modal`: `0 0 0 1px var(--border), 0 24px 64px rgba(0,0,0,.6)`. No blur, no glow.
- Layers: `--z-sticky` 10, `--z-rail` 20, `--z-dropdown` 100, `--z-popover` 200, `--z-modal` 300,
  `--z-toast` 400, `--z-tooltip` 500. No other z-index values.

## Motion

Content never just fades: what appears slides in from where it comes from, and what goes slides
out the way it leaves, opacity riding along for the first and last few pixels. Only scrims fade.
`docs/MOTION.md` is the language, with every action in the app and what it does; the numbers are
`src/lib/motion.ts` for script (which the iPhone app mirrors) and the tokens in `base.css` for CSS,
kept equal by a test.

- Easing: `--ease-out` `cubic-bezier(0.2, 0.8, 0.2, 1)` for things arriving and moving;
  `--ease-in` `cubic-bezier(0.4, 0, 1, 1)` for things leaving; `--ease-in-out`
  `cubic-bezier(0.65, 0, 0.35, 1)` for indicators that move between places.
- Durations: `--dur-1` 90ms (hover, press), `--dur-2` 150ms (small things: menus, popovers,
  tooltips, toggles, badges, icon swaps, counts), `--dur-3` 200ms (arriving: dialogs, toasts, rows,
  messages, trays, tab content), `--dur-move` 240ms (a large move), `--dur-panel` 260ms (big panels
  from their edge), `--dur-4` 320ms (layout changes). Leaving takes 70% (`--dur-*-exit`).
- Travel: `--travel-sm` 6px (menus, popovers, tooltips, cards: away from their anchor, growing from
  0.97 there, `--pop-scale`), `--travel-md` 12px (messages rise, sidebar rows drop in, composer
  trays rise), `--travel-lg` 14px (dialogs rise, growing from 0.98, `--sheet-scale`), `--travel-tab`
  32px (sibling tabs and pages: the new one from its side, the old one out the other way), and a
  panel's own width (`--travel-panel`: the thread panel, toasts).
- Stateful controls answer physically: a badge pops (0.6 to 1.05 to 1), a count rolls its digits up
  or down, an icon that swaps (mute, deafen, lock) turns in a quarter turn.
- Exits play: what leaves is kept until its exit ends (`Appear`, `usePresence`, `AnimatedList`), or
  a copy of it plays it where it was (`useExitGhost`, `SlideSwap`, `src/lib/leaving.ts`). Only
  changes move: what a view opens with lands as it is.
- The sidebar's comings and goings (rooms, the people in them, "Create room", the voice panel)
  move on the compositor only, transform and opacity, through Glide (`src/lib/glide.ts`): the
  layout changes at once and each moved piece slides from where it was, all on the arriving timing,
  so they move as one at the display's rate however busy the app is. Joining, the voice panel
  slides up from the sidebar's bottom edge and your room rides up from behind it, covering "Create
  room"; leaving, both slide back down out of the edge and uncover it. Opening your connected room
  slides the panel away the same way, and looking elsewhere brings it back up. The panel's comings
  and goings are a handoff with the call's controls, so they move on the handoff's timing instead
  (`--dur-handoff` 240ms, `--ease-handoff` `cubic-bezier(0.2, 0, 0, 1)`, HANDOFF in glide.ts): the
  main view changes at once, and a curve that eases in would leave the sidebar a beat behind it, so
  this one moves from the first frame and settles. Opening your room, the call view's control tray
  rises from the main view's foot as the panel sinks, both started in the same frame: the controls
  leave one edge as they arrive at the other, and never show in both places. The toast stack
  follows the view's bottom bar on the same timing, by transform. Elsewhere a new piece drops into
  place from 12px above (or rides in with the stack beneath it) and a leaving one slides back up
  where it was, under the rows closing over its place; a room's faces pop. A room card's surface
  stretches in three pieces and clips its rows at its edge. Never animate height there.
- Rows and grids move the same way, through Glide's flow mode (`src/lib/glideFlow.ts`): channels as
  a category collapses and expands, conversations, the sidebar's threads, people on the rail and
  the music queue drop in and slide back up out; reaction chips and upload chips pop; toasts slide
  in from the right edge and back out there. Only changes move: what loads (the rail's members and
  their first presence, and a channel's reactions) lands as it is. Transform and opacity only;
  nothing there animates layout.
- The call view slides; nothing in it just fades (`src/components/voice/callMotion.tsx`, the same
  after-the-fact FLIP, on the same tokens). Someone joining slides up 12px into their place from
  0.6 of their size while the others slide over; someone leaving slides down and shrinks out where
  they were while the rest close the gap; faces resize smoothly when the headcount changes their
  size. A stream starting or stopping moves nothing on the stage (its sharer's screen mark and Watch
  appear and go with their face). A tab slides in 32px from its side (a tab to the right from the
  right) as the last one slides out the other way, Streams included when Watch opens it; a stream's
  card on Streams drops into place as it starts and slides back up out as it ends or is chosen.
  Arriving 200ms, moving 240ms, leaving 140ms. What a call opens with lands as it is, and under reduced motion
  every change lands at once.
- Speaking is a ring around the face, on the moment someone speaks and off the moment they stop,
  with no fade in or out and never a canned pulse; the voice engine's hold keeps it steady between
  words. The only continuous motion: typing dots, a loading spinner.
- `prefers-reduced-motion`: nothing travels or scales; what's tokenized becomes a one-frame
  crossfade (16ms), and everything else lands at once.

## Components

Shared primitives live in `src/components/ui/` and every screen uses them: Button (primary,
secondary, ghost, danger; 28/32/40px), IconButton with Tooltip, Toggle (accent track when on),
Slider (accent fill), Select, SegmentedControl, Dialog (scrim, header, body, footer with the primary
action on the right, Esc, focus trap), Menu/ContextMenu (16px icons, groups, separators, shortcut
hints, danger group), Popover, Avatar (photo or initials, status dot, speaking ring from a level),
Badge. Icons are lucide at 16px in dense UI, 18px in toolbars, 20px in call controls, stroke
1.75; every icon-only button has a tooltip.

## Screens

- **Splash** (desktop, at launch; docs/ARCHITECTURE.md, "Updates"): a fixed 300 x 340 window, centred,
  borderless and transparent, holding one card inset 24px: `--bg-primary`, `--radius-lg` corners and
  `--shadow-popover` (its hairline and a soft shadow). No title bar, no divider, no resizing. One
  centred column, nothing ever over anything else: the mark at 64px; 32px under it the status in
  15/22 medium, "Checking for updates…", then "Updating" with the percent beside it in muted tabular
  figures (room kept for "100%", so the line holds still), then "Installing…" and "Restarting…"; 16px
  under that a 168 x 4px bar with rounded ends on the progress track's tint (`--bg-modifier-active`),
  filling in the accent as a whole bar slid in from the left (240ms, eased out), and while it can't say
  how far a third of it sweeping across, steadily, over and over (still in the middle under reduced
  motion); 12px under the bar the versions in 12/16 muted tabular figures, "Version 0.8.4" while
  checking and "0.8.3 → 0.8.4" while updating, cut with an ellipsis if ever too long. The card rises
  14px from 0.98 as it appears, as a dialog does. It takes the theme picked in Settings. Up to date it
  shows only while the check and the app's page load, well under a second.
- **Restart to update** (desktop): once an update has downloaded while Flux runs, one titlebar control
  left of the zoom controls, "Restart to update" with a turning-arrow icon in the accent (12px type),
  sliding in 6px from the right; its tooltip names the version. It never shows during a call, and
  Settings, Updates says the same in its version row ("Flux 0.9.0 is ready. It goes in when Flux
  restarts.", with the last check and any error under it). Nothing else announces an update: no
  banner, no toast.
- **Sign in**: the mark, "Sign in to Flux", then the username and password with Sign in (primary), and
  "I have a code" (ghost) under it. That slides in one field for the code ("Enter your code": 40px
  tall, digits in the mono face grouped in fours as they are typed, centered); the twelfth digit
  looks it up by itself, and a code turned down marks the field and says what to do in the line above
  it ("That code has expired. Ask for a new one."). What the code is for slides in next: "Create your
  account" (a username and a password twice) or "Choose a new password" (the username shown, not
  editable), with what a password means in Flux listed above the button.
- **Chat**: messages sit on the composer and grow upward, opening with a channel-start header once
  the server has said there is nothing older: a graphite tile (`--bg-tertiary` with a hairline, the
  channel icon at 20px in `--text-muted`) and "Welcome to" the channel, said once. Until a channel's first page is
  in, the list shows nothing (a 16px spinner after 300ms); if it fails, one line says "Couldn't
  load messages." with Retry. Older messages load above what you are reading without moving it.
  Consecutive messages from one person within 5 minutes form a group: avatar, name and time once,
  follow-ups compact with the time in the gutter on hover. Day dividers. No card per message; hover
  tints the row and shows a floating toolbar (react, reply, a thread in a channel, edit, and More
  with the rest of the right-click menu, when there is any). Admins can delete anyone's message (More, the right-click
  menu, Backspace; not in search results), and the confirmation then names whose it is ("Delete
  maya's message"). A message that is only a link shows its embed in the
  link's place when the embed can stand in for it (media, or a card with a title). Photos sent
  together share one gallery, as link embeds' do: one at its own shape up to 420 x 320 (its box
  kept from the size the server records, before it loads), two side by side, three as one and two,
  four as a square, in a 400 x 300 box; more start another gallery. A sticker stands alone: its
  image 160px on its long side, at its own shape, no card, its name on hover (64px in search
  results); one no longer in the server's set says "Sticker", muted. A GIF is its link, which its
  embed replaces: a looping, muted video with a small GIF mark, the provider not named. In a DM
  someone else's GIF is a quiet tile instead (a hairline card: the GIF mark, its title read from
  the link, and Show), which loads nothing until Show; the GIF you sent shows the animation your
  picker loaded. Mentions of you get a blue bar and tint; your own messages never do, @here and
  @everyone included. Times read "3:41 PM", with "Yesterday" and dates in dividers.
- **Message formatting** reads Discord's marks, since that is what people type, and draws them in
  the app's type (`src/components/chat/formatting/formatting.css`). Code, fenced or inline, is never
  formatted. A backslash keeps a mark as typed (`\*`).
  - **Bold** is 600, not 700; *italics* (`*x*`, or `_x_` at word boundaries, so snake_case stays)
    use Inter's italic; underline and strikethrough are 1px lines. They combine (`***x***`,
    `__*x*__`, `~~**x**~~`). An @name is kept whole, so `_@noah_` stays as typed.
  - **Headings** (`#`, `##`, `###` at the start of a line) are three steps above the 15px text:
    22/28, 18/24 and 15/22, all 600, in the text's own color, 8px above and 4px below (none above
    when a message opens with one). `-#` subtext is a 13px line in `--text-muted`.
  - **Lists** (`- `, `* `, `1. `) nest by indentation. Their marks hang inside the text column in
    `--text-secondary` (disc, circle, square by depth; numbers in tabular figures, from the number
    the list starts at), the items 24px in (32px or more for numbers of two or more digits).
  - **Quotes** (`> ` per line, `>>> ` to the end of the message) are the 2px bar at the text column
    with the text in `--text-secondary`; they hold headings, lists and code, but no other quote.
  - **Spoilers** (`||x||`) are a quiet graphite block, `--text-primary` at 16% (22% when pointed
    at), with nothing inside showing or answering the pointer: no emoji's name, no link's address.
    A click, or Enter or Space on one, reveals that one in place: the text fades in over `--dur-2`
    and a faint tint (`--bg-modifier-hover`) stays. It stays revealed for the session, also when
    the row scrolls out of view and back. A link inside one gets no embed.
  - **Masked links** (`[text](https://...)`) look like any link. Pointing at one, or reaching it
    from the keyboard, shows its whole address in a tooltip. A click, Enter, a middle click and the
    menu's Open link all ask first, in the **Open link** dialog (sm): the host as the browser reads
    it (punycode for a look-alike name) set apart above the whole address, both in mono so
    look-alike characters stay apart, wrapped and never cut, on `--bg-input` with a hairline;
    Cancel (ghost) and Open (primary). Copy link copies the real address. Only http and https make
    a link, and link text that could pass for an address (a scheme, `www.`, a domain such as
    paypal.com, an IP address), or that draws nothing, makes none: the source shows as typed, its
    address a plain link to where it really goes. Direction controls are dropped from link text.
  - Reply quotes, the reply bar, previews and notifications are plain text: the marks gone, a
    masked link as its text, each spoiler as "Spoiler".
- **Polls** (channels only) are a hairline card under the author's line, like an embed's and with
  no color on its edge, up to 440px wide: the question (15px semibold, rendered like message text),
  "Select one answer" or "Select one or more answers" in muted text, then the answers as 40px rows
  with a radio or checkbox look (a picked row takes the accent line and a filled accent mark), and
  the line under it: "12 votes · 3 hours left" in muted text, with End poll (ghost, for the
  author and admins, after a confirmation) and Vote (primary, once an answer is picked). Before
  you vote you see how many have voted, never the counts. After you vote, or at the end, each row
  shows its share as a bar behind it, from the left (yours in `--accent-soft` with an accent
  check after the answer, the others in `--bg-modifier-active`), its count (muted) and percentage
  (tabular numbers, of the people who voted, so multiple choice can pass 100% in total), and on
  hover who chose it ("You, tim and maya"); Vote becomes Remove vote. Ended, the line reads
  "Ended · 12 votes" and nothing is left to press. Counts move live; a bar slides to its new
  length. The card closes at its end on its own, keeping its height until the results come, so
  the list never jumps. Notifications say "Poll: " and the question.
- **Search** keeps what you searched for in its field (filters as tags), so the bar over the results
  says only how many there are ("No results" once, when there are none). Results mark the words
  that matched in `--selection` and show photos as 64px thumbnails. "Jump to message" on a result
  leaves the search for the message in its channel, however far back it is. A poll shows as its
  question after a small poll mark (16px, muted), without its card.
- **Threads** (channels only) have a mark of their own wherever one shows (the message toolbar and
  menus, the card under the message one started from, the header's button, the sidebar): lucide's
  Workflow, a message with a line running into a second one, as a thread hangs from its message.
  The speech bubbles stay with direct messages (two), text channels (one with lines) and Message
  (one, empty).
  - **Starting one.** Create thread sits on a channel message's hover toolbar right after Reply, and
    T does the same on a message focused from the keyboard; once the message has a thread both say
    Open thread instead. Either opens the panel on that message with a name field, the start of the
    message as its placeholder; the first message starts the thread. The right-click menu has them
    in the toolbar's order, and on a message with a thread, Follow thread or Unfollow thread right
    after Open thread; More, which leaves out what the toolbar has, offers only that one. While you
    reply to a channel's message, the reply bar offers Reply in thread (a small ghost button with
    the mark, before the mention toggle): what you wrote moves to that message's thread, started
    if it has none, led by "@tim " when the reply would have mentioned its author, and the
    channel's field empties.
  - **A nudge, never a popup.** A channel message that took three replies in the channel within the
    last hour, and has no thread, shows one muted line where its card would hang: the mark (14px)
    and "Continue in a thread", the body color on a tint when pointed at. It starts a thread from
    that message as Create thread does, and goes once the message has one or the replies go quiet.
    A reply counts toward the message its quote points to, found as a click on the quote finds it
    (the quote's author and first words; `threads/nudge.ts`).
  - **The panel** is 400px, to the right of the channel, inside the chat view, the channel
    narrowing beside it. Its 48px header has the thread's name, "in" its channel muted, "Archived"
    once it is, Follow or Unfollow (a ghost button saying what it does), More (Rename for its
    creator and admins, Delete for admins, last) and close. Under it, the message it started from
    as it reads in the channel, without its actions (a muted line once deleted), then its own
    messages in the same rows, and the shared composer. Where the chat view is narrower than 880px
    (the 940px window at the default sidebar) the thread takes the channel's place, its close
    becoming a back arrow before its name; the channel stays laid out under it and comes back as it
    was.
  - **Under a message that started one** hangs a card, so a starter reads as one at a glance: a
    1.5px spine, the reply quote's turned down (`--text-primary` at 18%), runs from under the
    author's avatar (from under the first line of a follow-up) down the gutter and into the card's
    middle. The card is 32px, a hairline box as wide as it needs: the mark (16px, muted), the name
    when someone gave one (a name that is only the start of the message isn't said again under
    it), the last three people who wrote in it (18px faces overlapping by 5px, each cut where the
    next lies over it), the count ("4 messages", "No messages yet") in `--text-secondary`, the time
    of the last message (the clock today, else the day) and "Archived" in muted text. No color at
    rest: once there is something new in it for you (you follow it, or someone mentioned you
    there) the count takes the accent and the name its weight. Hover tints it and firms its edge;
    the open thread's card takes the active tint, as its sidebar row.
  - **Old threads clean themselves up**, so neither list piles up and nothing anyone wrote is lost:
    a thread quiet for a day (two messages or fewer), three days, or a week (twenty or more) is
    archived, leaving the sidebar and the header's list for Archived threads, and following it
    ends, so it leaves no unread mark; its next message brings it back. A thread nobody wrote in is
    deleted after a day; the message it started from stays, without a card. An archived thread's
    card stays under its starter with "Archived" and still opens it. Settings, Overview has it under
    a Threads label: "Clean up old threads automatically", a switch on by default that admins turn
    off (members see it, disabled), with what it does said under it; turning it off or on
    shows in the audit log ("noah turned off automatic thread cleanup").
  - **In the sidebar** a text channel's active threads sit under it, oldest first, in its slot (they
    fold and move with it): 24px rows, the mark at 14px a step in from the channel's name, then 12px
    text, muted at rest, with a channel row's marks (unread bold with the pill on the column's
    edge, mention counts, quieter with the channel's mute); the mark takes a step up with them. The
    open thread takes the active tint; the accent bar on the column's edge stays its channel's, so
    one row has it.
  - **The threads button** in the channel header says how many of its threads are active, after
    the mark in medium tabular numbers (none at 0). It opens a 320px list of them, the most recently
    active first, each its name over its faces (16px), its count and its last message's time, then,
    past a hairline, one quiet row: "Archived threads" with a chevron. That view has a back arrow
    before its name, a search field over the archived threads' names (searched as you stop typing)
    and the list, 25 at a time with Show more; with none, one line ("No archived threads in
    general.", "No archived threads match."). With no active threads the list says how to start
    one. A search result from a thread says the thread's name, and opens it beside its channel.
- **Jumping to a message** (a search result, a pin, a forward's line) opens its channel, loads the
  history back to it (one request, the spinner at the top meanwhile) and brings it into view with
  the flash a reply quote's jump gives. The list stays whole down to the newest message, so "Jump to
  present" is the way back. A thread's message opens its thread beside its channel instead. If the
  message is gone, one line says "That message was deleted." for a few seconds.
- **Pins**: a pin icon button in the channel header, left of search, opens the channel's pinned
  messages in a popover (420px) hanging from it, the latest pin first, hairlines between them, no
  title (the button names it). Each is compact: a 32px avatar, the name, the date ("Dec 6, 2026,
  9:12 AM"), the text as the list renders it at 14px, photos as 64px thumbnails and files as cards.
  A click anywhere on one jumps to it; on hover (or focus) "Jump to message" and, for admins,
  "Unpin" show at its top right. With none, one line: "No pinned messages in general." Admins pin
  and unpin from the message menu (right-click and More, not the toolbar). A pinned message carries
  a 12px muted pin after its text (after "(edited)"), after a poll's status line or beside a
  sticker, "Pinned by noah" on hover; no system message announces it. A channel holds 50 pins; the
  51st is refused in a notice line. A thread's messages aren't pinned: the list is the channel's.
- **Forwarding**: Forward is in the message menu (right-click and More), in channels and DMs. Its
  dialog, "Forward message" (520px): a search field over the destinations, under two 11px labels:
  Channels (the server's text channels in the sidebar's order, each with its category in muted
  text) and Direct messages (people, with their avatars). One is chosen: a ring at the row's end
  fills with the accent and the row takes the accent tint; Enter in the search takes the first
  match. Under them, what goes, framed as it will show (author, date, three lines, thumbnails), and
  a field for a message sent right after it. Cancel, and Forward (primary) once one is chosen. A DM
  takes only text: with a person chosen, a message with files says "Direct messages carry only text,
  so its files aren't forwarded."; one with no text lists no people ("Direct messages carry only
  text."). Out of a DM into a channel, Forward first puts one plain paragraph in the list's place,
  "This message is end-to-end encrypted. If you forward it to clips, the server and everyone in clips
  can read it.", over the preview, with Back and Forward. A forward shows in a list as a quiet
  frame: a 2px hairline down its left, "Forwarded" with its icon (12px, muted), the original's text
  through the normal renderer (mention pills, but it mentions no one), its files and embeds, and a
  muted line, "noah in plans · Dec 5, 2026, 9:30 AM", that jumps to the original (the text takes the
  body color on hover). A forward of a DM is the forwarder's word: its line names the place by what
  they said ("in a direct message", or the channel's name) and ends "according to tim" when tim
  forwarded someone else's message; it goes nowhere. A forward can't be edited. Forwarding somewhere
  you aren't looking says "Forwarded to plans." in a notice.
- **Notices** over the bottom of the messages ("That message was deleted.", a refused pin) are one
  line on a raised pill for four seconds, above "Jump to present" when that shows.
- **Composer**: one field with attach on the left and GIF, emoji and send inside on the right; send
  is an icon that enables with text. Enter sends. The GIF button (a "GIF" mark drawn on lucide's
  grid) opens the picker on GIFs, the emoji button on Emoji; members see the GIF button only while
  GIFs are on, admins also while the server needs a key. The line above it says who is typing;
  while the gateway is down it says "Reconnecting…" instead, and a message sent meanwhile stays in
  the field. No
  formatting toolbar: Mod+B, Mod+I and Mod+U put the selection between `**`, `*` or `__` and keep
  it selected (again takes them out), or put the pair at the caret, which ends up between them. The
  field shows the marks as typed; the webview's own rich-text bold and italics never apply. In a
  channel, attach is a "+" that opens a menu, Upload a file and Create poll, rather than a second
  button in the row: it keeps the field's left edge as it was, and the menu has room for what else
  comes there. Dropping and pasting files still attach at once.
- **Create poll** is a small dialog: Question, Answers (two fields to start; Add answer, a ghost
  button, adds up to ten, and each from the third has a remove button, the fields keeping one
  width), then Allow multiple answers (a toggle) and Duration (1 hour to 1 week, 24 hours chosen)
  as rows between hairlines, and Cancel (ghost) and Post (primary). Post enables once the poll is
  one the server takes; empty answer fields are left out. An answer given twice (any case) marks
  its field in `--danger` and says "Each answer can be given only once."
- **The composer's picker** has tabs along its top, a small segmented control: Emoji, Stickers and
  GIFs (the reaction picker stays emoji only). Each tab's search field takes focus as it opens. Stickers
  shows the server's set as a grid of 80px tiles, the ones you sent lately first (kept on this
  computer), with the hovered one's name in the footer; picking one sends it at once, on its own,
  with the reply quote when replying, and the draft stays in the field. An empty set says "No
  stickers yet." (admins are told where to add them), a search with no match "No stickers match".
  GIFs: "Search KLIPY" (the provider's name, which KLIPY requires), and below it your favorites then
  trending, or a search's results (searched as you stop typing), as two columns of 156px, each
  GIF at its own shape and in the shorter column, its size known before it loads, more as you
  scroll. A star on a GIF's corner, on hover, keeps it as a favorite (the accent while kept).
  Picking one sends it at once, as a sticker goes. A search with no match says "No GIFs match"; a
  failure says so in one line with Retry. While GIFs are off, admins' tab says, in two lines, that
  the server needs a KLIPY key and where it goes.
- **Sidebar**: rooms live with the channels and show who is in them and who is speaking, not a card
  pinned to the bottom. When connected, the voice panel at the bottom shows the room, the
  connection's grade (the figures on hover), mute, deafen and disconnect. It is a box the
  message bar's height (`--composer-height`) with its hairline and corners, on the same rows: the
  same top and bottom, its contents and the rail's settings on the bar's centre line. While your connected
  room is on screen the panel slides away, since the call's header and controls say the same.
  The rail rings people in your room only in the DM view, where no room card shows them. It lists
  you first, then who is online, with the offline people together at its far end: the bottom of a
  column, the right end of a bar (they follow straight on once the list fills and scrolls).
- **Profile card**: anyone's face, wherever it shows (the rail, a message's avatar and name, a mention,
  Members in settings, a DM's header), opens their card: pointing at it for 450ms, or a click, which
  pins it (a second click closes it). In a room (the call's stage and the people in the sidebar's
  room cards) pointing at someone never opens their card: it opens their volume (Voice, below), and
  the card opens only from a click on their name, or from a right-click menu that offers it.
  Pointing never moves focus; the
  pointer has 200ms to cross into the card, and pointing at the next face while one is open
  switches at once. It doesn't open over a menu or picker, scrolling closes one opened by pointing,
  and pressing in it or opening its menu pins it. One card at a time, 340px, on the popover
  surface: their header across the top at 3:1 (a 64px `--bg-hover` band without one), an 80px face
  over its lower edge cut out of the card with its presence dot, the name the server calls them
  (18/24 semibold, wrapping to two lines) with their role as a badge, the username under it in
  `--text-secondary` only when that is a nickname, their status (yours a status Select), then on
  hairlines what they're doing (the room they're in, Live while they stream, a game or a song)
  and "Member since" over the date, and last Message (on yours Edit profile, under Message
  yourself, your notes, on a row of its own) beside More: Change nickname, and for admins by the
  server's rules Make admin or Remove admin, Server mute and Server deafen while they're in a
  call, and Remove from server in the danger color. In direct messages the card is the account's:
  the username, no role, date or More. Settings, Profile shows your own as others see it, under it
  Server profile with your nickname.
- **Nicknames** are Discord's: what a server calls someone, wherever it shows them (messages and
  their reply quotes, mentions, the rail and its order, rooms, call faces and streams, typing,
  thread faces, pins, room music and soundboard credits, notifications, Members). A mention still
  writes `@username` and shows `@nickname`; the mention suggestions match either and show the
  username after the nickname, a step quieter, as Members does. Change nickname is a small dialog:
  the field (placeholder the username), "Up to 32 characters. Leave it empty to go by the
  username.", Reset nickname (ghost, on the left, when there is one), Cancel and Save.
- **Notes to yourself**: the DM list starts with them, always there: your avatar (no status dot),
  your name and a quiet "You" right after it (12px, muted); opening it the first time makes the
  conversation. The conversations with people follow, by name. Its header says "Notes to yourself"
  where a person's status goes, with no Verify (there's nobody to compare a code with); its start
  says only your computers can read them, with the end-to-end lock; the composer says "Note to
  yourself". Your own profile card, wherever it opens, offers Message yourself on a row of its own
  above Edit profile and More (beside them the label would need 155px of the 132 the row leaves),
  and the Forward dialog marks your notes "You" as it marks a channel's category. Direct messages
  keep account names, so your notes show your username, never a server's nickname.
- **Settings**: a centered sheet (up to 1000 x 760) over the scrim, not a full-window takeover. Left
  nav, page title, 11px section labels, rows with label and description on the left and the control
  on the right, hairlines between rows, no card per group. Small choice sets are segmented controls,
  not big tiles. The server's Stickers page is built as Emojis is: admins get an upload row (a 96px
  preview, the name, taken from the file's name when it makes one, and Upload; a wrong file is
  refused in one line before anything uploads), and everyone sees the set as a grid of 96px tiles
  with the name and who uploaded it. Admins get Rename and Delete over a tile's corner on hover;
  Rename edits the name in place (Enter or leaving the field saves, Escape cancels), Delete asks
  first. Members shows what you may do to someone (Promote or Demote; Remove, in the danger color,
  last) only on the row you point at or tab to, and only to those who may do it; Remove asks first
  and says there is no way back, as Leave server does. Audit log, listed for admins only, is rows
  on hairlines, newest first: the actor's 24px avatar, one plain sentence ("noah made tim an
  admin", "noah deleted a message by tim in general") with the names in the body color and the
  words between them a step quieter, and when it happened, today's time or else the date, in
  tabular numbers, the full date on hover. Two Selects above narrow it (a kind of action, who
  acted); Load more ends the list; when there is nothing, one line says so and whether the
  filters are why; a footnote says how long entries are kept (90 days).
- **Voice**: the Voice tab is always a stage: faces on the page ground with no card, the name under
  each (13px medium, cut at the face's column, 88px at least), and the speaking ring the strongest
  signal on screen. Faces take their size from the headcount, 112px alone, 96 up to four, 80 for
  six, 72 for nine, 64 for a dozen, stepping down to 48 while their rows don't fit (rows kept even:
  seven is four over three), so 1 to 12 people fit the smallest window; past that it scrolls. Mute
  and deafen are a small disc on the face's lower right, cut out of the ground: other people's
  marks `--text-muted`, your own muted mic the one in danger. Someone still connecting is a dimmed
  face with "Connecting" under the name. A stream never takes the stage over, and nothing switches
  tabs when a stream starts or stops: the faces stay where and as large as they are.
  - **Someone's volume.** Pointing at someone (their face or their name) shows only how loud you
    hear them, never their card: the volume (the slider, "Volume for maya", 0 to 200%) opens under
    their name after 150ms, stays while the pointer travels from them into it, and closes 200ms
    after the pointer has left both (pressed in, it stays until Escape or a press elsewhere). A click
    on the face opens the same volume to stay (a second click closes it), so touch and trackpads
    reach it, and so does the keyboard: the face is a button, and Enter or Space on it opens the
    volume with focus on the slider. A right-click on the face opens it at the pointer. Your own face
    and someone still connecting show nothing when pointed at. The name always shows plain: no
    percentage beside it, whatever the volume. A click on the name opens their profile card beside
    the face.
  - **A live stream is announced, not played.** The sharer's face carries the sidebar's screen mark
    in the accent (a disc on its lower left), and under their name, where "Connecting" would be, a
    Watch in the accent (12px medium; "Watch maya's screen" to a screen reader), in the gap below
    the name so no row moves. Your own face has the mark and no Watch; the stream you watch has no
    Watch either. The stream-start sound plays as before. Watch opens Streams with that stream
    playing (below).
- **Streams** (the call's Streams tab, "Streams" with the live count as a badge) is where watching
  happens.
  - The stream you watch plays at the top, as large as the tab allows, on the graphite with a
    hairline: Live and whose (top left), and on hover its figures (size, frame rate, codec; how it
    arrives in their title), Theatre mode, Pop out (someone else's stream) and Stop watching (an X),
    one click. A double click is theatre mode.
  - Every other live stream is a card: 320px, `--bg-tertiary` with a hairline and `--radius`, the
    sharer's 40px face with the screen mark on its lower left, their name (13px medium, "You" for
    your own), under it what they share when their app says ("Zed", "Built-in Display"; a window's
    application, never its title) and who watches ("No one watching", "2 watching") in 12px muted
    tabular figures, what they share giving way first, and Watch (primary, small). No picture: nothing of a stream is received until it
    is watched (STREAMING.md, "Watching"). With none watched the cards are all there is, centered and
    wrapping; while one plays they are a row under it, sliding sideways past what fits.
  - Watching your own stream shows a picture of what you share, retaken every 2 seconds from this
    computer ("Preview, every 2 seconds. Viewers see you live."), never the stream itself.
  - While the watched stream is in its own window, its place says "maya's screen is in its own
    window." with Bring back (secondary) and Stop watching (ghost).
  - Your own stream's bar sits at the foot while you stream: Live, "Streaming Built-in Display",
    what it sends, its details and Stop streaming. With nobody streaming the tab says "No one is
    sharing" with Share your screen.
  - Theatre mode (from the watched stream, Escape to leave) fills the call view with it alone, the
    header and cards gone; leaving Streams leaves theatre mode, never watching.
- **Watching** is a choice, and one stream at a time. Exactly:
  - **Starts:** the user chooses Watch (from Voice, the toast, the sidebar mark or Streams).
  - **Continues while the stream is on screen anywhere in Flux:** the Streams tab, the floating player, theatre mode, a pop-out window. It also continues with Flux minimised or behind other windows. Switching tabs, channels, DMs or settings never ends it; if the stream would otherwise vanish from view, it moves to the floating player instead.
  - **Ends only on:** Stop watching, closing the floating player or pop-out with its close button, watching a different stream (switching ends the first), leaving the call, or the stream ending.

  The streamer hears "someone started watching" and "someone stopped watching" sounds only on those start and end transitions, once each, and never on tab switches, theatre toggles, pop-out moves or reconnects. Debounce the end sound across a quick reconnect (about 3 s) so a network blip doesn't play leave then join.

  As built: the store holds the choice (`watchedScreenShare`), and only it changes what this window
  tells the room (`flux.watching`), what it receives and the sounds (`stores/voice/watching.ts`).
  Where the stream shows (the Streams tab, the floating player, theatre mode, the pop-out) is read
  from that choice and never feeds it, so moving between them can't start or end watching. A viewer
  who leaves the room (a dropped connection, a reconnect, theirs or the streamer's) has 3 s
  (`RECONNECT_GRACE_MS`) to be back still watching before the streamer hears them stop; back in
  time, nothing plays. A viewer who stops while still in the room (Stop watching, closing the
  floating player or the pop-out, watching another stream) is heard at once. When the stream itself
  ends the streamer hears its end sound and no viewer sounds, and the viewer no stop sound of their
  own. Your own sounds as you start and stop are the watch cues, on the same transitions.
  - Watch from anywhere (the stage, the toast, the sidebar mark, a card) opens the call's Streams
    tab with the stream playing, from a channel or direct messages too. Watching another stream ends
    the first.
  - The floating player shows the watched stream wherever you look in the window but the Streams
    tab: over the call's Voice, Music and Sounds tabs, a channel, direct messages, settings. Its
    controls on hover: Open in call (back to Streams; a double click too) and Stop watching (an X).
    It never shows a stream you haven't chosen.
  - Pop out moves the stream to its own window ("maya's screen"); this window then shows it nowhere
    but keeps its sound. Closing that window with its close button stops watching; Bring back
    returns it, still watched.
- **Stream toasts**: someone in your call starting a stream, while the call's Voice and Streams tabs
  aren't on screen (they say it themselves), is a toast: the screen mark, "**maya** is streaming",
  what they share under it, Dismiss and Watch. It slides in from the right edge like every toast,
  goes after 10 seconds, on Dismiss or Watch, when the stream ends, or once Voice or Streams shows
  it; never for your own stream or one already live when you join (as the start sound).
- **The sidebar's people in a room** follow the stage: in the room you're in, pointing at someone
  else opens their volume beside the row (after 150ms, staying while the pointer moves into it,
  closing 200ms after it leaves both), a click on their face opens it too, and Enter or Space on the
  face from the keyboard; the name opens their card on a click, never on hover; no percentage
  beside a name. Yourself, someone still connecting and people in other rooms show nothing when
  pointed at. A sharer's screen mark there is Watch.
- Leaving is one control everywhere: a red icon on the danger tint when pointed at, in the tray and
  the voice panel alike, never a slab.
- **Connection**: one grade, the worse of the round trip to the voice server and how deep jitter
  pushes the engine's playout buffer, in one vocabulary (Good, Fair, Poor, Measuring,
  Reconnecting) and one set of three bars, in the call header and the voice panel alike. The
  figures are in the details, in tabular numbers. Below about 1040px of window width the
  header's readouts keep their icons and drop their words (a problem keeps its words).
- **Toasts and the floating player** stay above the open view's bottom bar (the composer, or the
  call's controls), which MainLayout reports as `--main-floor`, so they never cover Send or
  Disconnect.
- **Music** (a room's Music tab): what plays for everyone beside one search and Up next. The search
  lists the library's tracks first, under "In the library", with a neutral Lossless badge on lossless
  files and "Not in the library" when it has none ("Loading the library…" with the small spinner,
  quietly, while the server reads it for the first time; "The library isn't answering" in
  `--danger` when it can't), then "YouTube" below. Under the track playing, in
  a word, what plays: "Opus 256", "Lossless", a lossy original's "MP3 320", or the YouTube mark; the
  file's own figures ("FLAC · 24-bit · 96 kHz") are the line's title. When lossless was chosen and
  Opus comes, a few words say why ("upload full", "screen share on", "your connection" with Try
  lossless in the accent). The Lossless switch sits quietly between the buttons and the volume, its
  track the accent only when on, and the same choice is in Settings, Voice & Audio, "Room music". A
  queued row says where it plays from (the badge or the mark) and who added it. Under the artist,
  one line says who is behind the track: who queued it ("Added by maya", or "Played by maya" when
  she also started it), whoever else started it (a skip), and its last pause or resume ("paused by
  tim"); you are "you". Paused, the cover dims. What went wrong lately ("Skipped ...") is one line in
  `--danger` under the title.
- **The call's music strip** (under the Voice tab's faces) is a small player: the cover, which
  holds a solid pause mark while the room's track is paused (a spinner while the server gets it
  ready), the title and artist, then two short lines of credits set right (who queued or played
  it over its latest start, pause or resume; the whole story in their title), Play or Pause, Skip
  (its tooltip names what comes next), and the music volume. The cover and title open the Music tab;
  only the buttons play, pause or skip.
- **Go live** in a short window (740px or less) puts the targets, smaller and two across, beside
  the choices, so every choice shows without scrolling.
- **The pop-out viewer** shows the watched stream, moved out of the main window, titled after whose
  screen it shows ("maya's screen") in the system's title bar, with no strip of its own under it. Its bar (Live, the figures, full screen) shows
  only while there is a stream, and a failed or dropped connection offers Retry.
- **Lists that scroll with a hidden scrollbar** (the call's stage, the rail, Go Live's targets) fade
  their end edge while more lies past it: a mask on the content, not a painted gradient.

## iPhone

The phone app (`ios/`) uses these tokens, type steps, icons and copy as they are, in Liminal, dark
only and portrait (a stream full screen alone turns). It differs only where touch needs it:

- Rows you tap are at least 44pt tall (channels, sheet actions). Reaction chips are 30pt rather than
  26.
- In a call, the call bar carries the room's line: a stream someone shares (the solid Live badge,
  "maya's screen", Watch; with two or more, "Streams, 2 live"), the room's track as the desktop's
  music strip shows it (the cover with its pause mark or spinner, title, artist, the credits'
  first and last part, Play or Pause, Skip), and Streams, Music and Sounds, which open a sheet with
  the desktop's call tabs of those names and their words. The strip's volume is in the Music tab.
- The call's faces in the call bar open the room's sheet on Voice, the first of the desktop's call
  tabs (Voice, Streams, Music, Sounds), under the room's name and "3 people", on the page's ground as
  the desktop's call view is. Voice is the desktop's stage: faces and names, no cards, the speaking
  ring, mute and deafen as the disc on the lower right (gray for others, red for your own, "by a
  moderator" when it was), someone connecting dimmed with "Connecting" under the name, a sharer's
  screen mark. Faces take the desktop's sizes by headcount (112 alone, 96 up to four, 80 for six, 72
  for nine, 64 for a dozen, down to 48 where space needs it) inside a 16pt edge, three to a row,
  so 1 to 12 fit the smallest iPhone (375 x 667) without scrolling: a dozen are 64 there, or 56 with
  the room's track under the stage. (The desktop no longer does what follows about a stream on the
  stage, a stream bringing the sheet to Voice, or receiving every stream: its stage keeps its faces
  and watching is chosen, "Watching" above; the phone is to follow.) While someone streams, the stream takes the stage at its own
  shape, in the middle of its space (the phone is upright), and the faces are the strip of 40 under
  it, its columns narrowing from 72 to 56 to keep five in sight and then sliding sideways with its
  end faded. A tap on someone's face opens their volume under their name (the desktop's slider, 44
  points to touch; anything but 100% stays beside the name); a tap on a name, on your own face or on
  someone connecting opens their card; a long press, their menu with their card over it, as
  everywhere on the phone (the desktop's right-click on a face is the volume, which the tap is). A
  sharer's mark (44 points to touch) puts their stream on the stage; a tap on the stream shows it
  full screen over the sheet, and closing that comes back to the stage. A stream starting brings
  the sheet to Voice unless Streams is open. A room's sheet from Home shows its people on the same
  stage, their volume only for the room you're in.
- Beside the stage, a stream is watched full screen (Watch, the Streams tab, a tap on the stage's
  stream) rather than pinned in a grid or theatre mode: Live and whose, the desktop's
  figures (a tap shows how it arrives), Close, picture in picture, its volume and full screen,
  fading after four seconds and back on a tap. It is the one screen that turns with the phone. The
  pop-out's words say where it stands ("Waiting for a screen share", "Screen share ended"), and the
  call security panel's that it can't be decrypted. Controls arrive and leave on the menu step
  (`--dur-2`), a double tap zooms on the layout step (`--dur-4`), with the desktop's easings.
- A long press on a message opens a sheet: quick reactions (your favorites first), then Reply, Edit
  message and Delete message (your own; Delete in red, asked first in the desktop's words), and Copy
  text. That is where the desktop has the hover toolbar and the right-click menu. A reaction that is
  already yours shows the accent edge in the sheet as on its chip, and a tap takes it back.
- Replying and editing put a bar over the field ("Replying to maya" with the mention toggle, or
  "Editing message"), as the desktop's composer does. Editing a reply changes its own text; the
  quote stays.
- A spoiler is a block of the hover color until a tap on it shows it; each opens on its own, as on
  the desktop.
- Navigation is a stack: the community's channels, then a channel. The bar is the page's graphite with
  a hairline under it, titled in 15pt semibold. Categories are quiet folder rows above their channels.
  Search and Members are icons in the bar; the account avatar holds status, the default for
  notifications and Sign out.
- A channel with something new is brighter, with a 4pt mark at the left edge, and mentions waiting
  are a red count on the right; a muted channel is quieter. A long press on a channel marks it read,
  mutes it, or picks what it notifies about.
- Attach is a paperclip at the left of the field (Photos, Camera, Files). Picked files wait in a tray
  above the text with their progress, and Send lights up once they are up.
- Typing @ or :name lists what it could be above the field, people with their presence and a status
  hint, as the desktop's suggestions do.
- Photos, galleries, file cards, embeds and polls take the desktop's boxes, no wider than the text
  column. A photo opens full screen (pinch, double-tap, swipe down to close, share); a video opens in
  the system player; a file in Quick Look. YouTube and Vimeo play in the message after a tap.
- Emoji in messages and reactions are the system's for now; Twemoji comes with the emoji picker.
- A notification is a message from someone, as the system draws messages: their picture, or their
  initials as the app's avatar draws them (Inter semibold on the avatar face); their name; under it
  the channel's name, or "Mentioned you – general" when it mentions you (the system's words); then
  what they wrote, as the desktop's notifications put it. If the message can't be had in time it
  says "New message in general". A DM says who wrote and "New direct message" until the phone has DM
  keys. A long press offers Reply and Mark as read (a DM only Mark as read); a tap opens the channel.
- The app badge counts what the desktop's badges count: mentions where mentions aren't muted, and
  unread DM messages. Reading on any device lowers it, and takes the notifications it covers off the
  lock screen.

## Installers

The Mac disk image and the Windows installer are Athion's, not the toolkits' stock ones: black, the
Athion mark, plain words. The art is made for each window and never reused; it is in
`scripts/installer-art/draw.mjs`, and how it is built and shipped is in docs/ARCHITECTURE.md, "The
installers' look".

- **Mac disk image** ("Figure"). A 660 x 400 window with Flux at 170, 176 and Applications at 490,
  176 (Tauri draws the icons at 128 pt). The background is a patent drawing in athion.me's line (white
  hairlines, mono reference numerals, a spaced "FIG." label): FIG. 1, the install itself, the two icons
  as parts 10 and 12, the path Flux takes between them (14) ending in the right-angled head of Flux's
  own arrows, and one line, "To install, drag Flux into Applications." Finder writes the icons' names in
  black over any background picture, in dark mode too, so on black they vanish: that line names both,
  and nothing is drawn where the names sit (the hidden black text would cut it). The title bar takes
  the window's top 32 pt, so the art is laid out for the 660 x 368 that shows. The background is one
  TIFF holding the 1x and 2x pictures. The disk's own icon is the app's: Tauri has no separate one.
- **Windows installer** ("Level line"). Black throughout, the title bar too (on Windows 11; Windows 10
  keeps its dark grey). Each page opens with athion.me's two-tone headline (Inter Medium 26/31, -0.028em,
  the first line white and the rest at half), and the Athion mark sits at the start of one level line
  across the window, 270 px down. The line is the mark's own: its foot runs on into it on the same rows
  at the same weight. At rest it is a dim track (#383838); while Flux installs, updates or uninstalls it
  is the progress bar, filling white (#F2F2F2, the mark's grey) from the mark rightward; on the finished
  page it is white end to end. The pages:
  - **Welcome:** "Flux" over "Group chat with voice rooms, screen sharing and music you listen to
    together.", then "Installs to" and the folder (Change… picks another; Flux goes in its own folder
    inside it), the line at rest, Cancel and Install. There is no separate folder page. When Flux is
    already installed, Install says Next and Tauri's choices follow on their own page, in the same look.
  - **Installing:** "Installing Flux" over "This takes a few seconds." and the line filling. No
    buttons, no status line and no file list; it moves on by itself. If something fails, Esc, Enter or
    the window's close button closes it.
  - **Updating:** the same page, "Updating Flux" over "Flux opens again when it's done." It is the only
    window an update shows, and it closes itself.
  - **Finished:** "Flux is installed", Open Flux and Add Flux to the desktop (both ticked), the line
    white, and Done.
  - **Uninstaller:** "Uninstall Flux" over what goes and what stays ("Removes the app from this PC.
    Your account and messages stay on the server."), "Also delete its settings and data" (unticked),
    the line at rest, Cancel and Uninstall; then "Uninstalling Flux" with the line filling, and the
    window closes itself when it's done.
- **Layout.** In 100% pixels, the art's own: a 497 x 361 client, the headline at the top of a 449 px
  column, the line from 58 (where the mark's tail ends) to 473, and 88 x 28 buttons in the strip below,
  the primary one at the right edge. The window takes that size at the nearest of 100, 125, 150 and
  200% (175% and above use 200%), with bitmaps of the mark and the headlines for each, so nothing is
  stretched. The line's weight is a whole number of pixels at each scale (2, 2, 3, 4), so its edges
  fall on pixel rows and the mark's tail, the bar and the track are the very same rows.
- **The bar.** Windows' own progress control, which NSIS drives: its visual style is taken off so it
  takes our two greys, and a window region clips it to exactly the line's rows, from the column where
  the mark's bitmap ends. Whatever frame Windows draws inside a plain progress control falls outside
  the region, so the joint holds either way. A test checks the mark's bitmaps end on those pixels in
  that grey at every scale.
- **What Windows draws.** The buttons, check boxes and radio buttons, in its own dark style (their
  shape, hover, focus ring and the tick's colour are Windows'), the title bar, and the folder picker; we
  set their words, sizes and places. Before Windows 10 1809 those controls come out light on the black
  page. A check box's words are ours beside it, since a themed check box won't take a text colour, and
  clicking them ticks it too. The headlines are bitmaps; the other words are live, in Inter carried in
  the installer for this process only (Segoe UI if it can't be loaded), except the folder, which is not
  our words and is in Segoe UI on Inter's baseline.
- **Icons.** The installer and the uninstaller both wear Flux's icon.

## Removed

The animated app border and avatar ring styles (the server no longer stores the ring fields either),
and every decorative keyframe: glows, neon, border flow, ring spin and wave, vinyl spin, sidebar
glow pulse. The Minimal theme, whose blanket overrides hid the speaking ring and slider halos;
settings that had it open on Liminal.

## Using the primitives

Import from `@/components/ui/index.js`. Each primitive brings its own CSS; screens never restyle a
primitive's internals, they place it.

- **Tokens.** Everything is in `src/styles/base.css`. A type step is a size token plus its line height:
  `font-size: var(--font-sm); line-height: var(--leading-sm)` (11px labels and 22/30px titles also take
  `--tracking-2xs/2xl/3xl`). The 11px labels and 30px display text also have `.type-2xs` and `.type-3xl`
  classes, and numbers `.tabular-nums`.
  Rows on base surfaces hover with `--bg-modifier-hover`, rows on raised surfaces (menus) with
  `--bg-hover`. Motion uses `--dur-*` with `--ease-out` in and `--dur-*-exit` with `--ease-in` out;
  travel distances are `--travel-sm/md/lg`, already zero under reduced motion.
- **Button** `variant` primary | secondary | ghost | danger, `size` sm | md | lg (28/32/40), `icon`,
  `iconEnd`, `loading`, `fullWidth`. **IconButton** needs `label` (accessible name and tooltip) and
  `icon`; `pressed` for toggles (mute, deafen), `shortcut="Mod+Shift+M"` adds the hint to the
  tooltip, `count` puts a number after the icon (it widens to hold it; none at 0). Sizes set the
  icon size (16/18/20), so pass lucide icons without `size`.
- **Tooltip** wraps one element that takes a ref. A `shortcut` reads `"Mod+K"` (Mod is ⌘ on macOS,
  Ctrl elsewhere). A keycap in text is a plain `<kbd>`.
- **Toggle**, **Slider** (`showValue`, `formatValue`, `onCommit`), **Input** (`icon`, `invalid`),
  **Select** (`options` with `label`, `description`, `icon`, `disabled`), **SegmentedControl**
  (needs `aria-label`). All are controlled: `value` plus `onChange`.
- **Menus.** `ContextMenu` takes `x`, `y`, `items`, `onClose` and is rendered conditionally.
  `DropdownMenu` takes a `trigger` element and `items`. Items are `{ label, icon, shortcut, checked,
  danger, disabled, onClick, submenu, keepOpen }`, plus `{ type: "separator" }` and
  `{ type: "label", label }` for group headings. Running an item closes the menu unless `keepOpen`.
  Put danger items last, after a separator.
- **Dialog** stays mounted and takes `open`, so its exit can play: `<Dialog open={!!target}
  onClose={...} title="Delete channel" footer={<>...</>}>`. Content is frozen while it exits, so it
  may read data you clear on close. `size` sm | md | lg | sheet (settings, up to 1000x760); `bare`
  drops the header, body and footer for custom layouts. It handles Esc, the scrim, the focus trap and
  handing focus back.
- **Popover** takes a `trigger` (it manages itself) or `open`, `onOpenChange` and an `anchor`
  (an element or a rect). `flush` removes the padding.
- **Avatar** takes `name`, `src`, `size`, `status`, and `level` for the speaking ring. For live voice,
  pass `level={speakingLevelOf(userId)}` (`src/components/voice/speakingLevel.ts`): it is polled each
  frame, so speech never re-renders React. Set `--avatar-cutout` to the surface behind the avatar so
  the status dot reads as cut out. Leave up to 8px around a speaking avatar for the ring. Use
  `decorative` when the name is printed beside it.
- **Badge** (a label or a `count`; `tone` neutral | accent | danger | mention), **Spinner**.

Rules for screens:

- **Floating UI goes through the primitives.** Each one renders into its own layer container at its
  `--z-*` layer, and anything opened inside a layer (a Select in a Dialog, a submenu) renders inside
  that layer's container, so it always stacks above its parent. Escape and outside presses go to the
  topmost layer only. Hand-rolled `position: fixed` panels get none of this.
- **z-index takes only the seven layer tokens.** For stacking inside a component, use DOM order and
  `isolation: isolate`.

## Decisions made while building the foundation

- **Type tokens.** Each step in the type table is `--font-*` for the size plus `--leading-*` for the
  line height. A `font` shorthand would reset `font-variant-numeric` and `font-feature-settings`.
- **Inter** is the fontsource `opsz` build (weight and optical-size axes), so 22 and 30px titles get
  the display cut. That subset has no stylistic sets (`cv*`, `ss*`, `zero`), so the defaults stand;
  `tnum` works.
- **Modifiers are neutral.** `--bg-modifier-hover/active` mix `--text-primary` (5% and 8%), not the
  accent, so hovers are grey on dark themes and still visible on a light custom theme. `applyTheme`
  no longer sets them.
- **Initials avatars are graphite**, not a color per person: cyan is the only color, and identity is
  not one of its jobs. Profile headers are uploaded images only (`bannerBackground` in `src/lib/banner.ts`).
- **Brand colors stay out.** Link embeds are a hairline card like any other: no site's color on
  their edge.
- **Speaking rings.** The native engine reports who is speaking but not how loud, so a ring sits at
  a steady 0.5 while someone speaks, until the engine sends levels. Under reduced motion the ring
  is simply on or off. It is drawn around the avatar, outside its circle with a gap, so the face
  keeps its full size, and it switches on and off at once: no fade.
- **Tokens added beyond the table:** `--danger-soft`, `--danger-line`, `--on-danger`,
  `--on-mention`, `--selection`, `--bg-modifier-hover/active`, `--scrollbar-thumb(-hover)`,
  `--space-0-5` and `--space-1-5` (the 2 and 6px steps), `--dur-*-exit`, `--travel-*`,
  `--sheet-scale`, `--motion`, `--icon-dense/toolbar/call`, `--font-sans`, `--font-mono`, and the
  weights.
- **Input and Spinner** were added as primitives: every screen needs a text field and the spec
  allows a loading spinner.
- **Modals leave the titlebar uncovered**, so the window can still be dragged and closed while a
  dialog is open. Menus, popovers, pickers and tooltips stay below it too (`placeFloating` in
  `src/components/ui/internal/position.ts`), and a Select's list stays inside the dialog it opens
  in: no wider than the room there, and aligned to the control's end when its start would run past
  the sheet.
- **Platform chrome is one switch:** `<html data-platform>` (`mac`, `windows` or `linux`, set in
  `src/main.tsx`). macOS keeps its native overlay scrollbars, which take no room (in WebKit a styled
  scrollbar takes 8px from every list); Windows gets hairline thumbs that show while a list is
  hovered.
- **The floating player** (the watched stream, picture in picture) floats inside the main view, in its corners inset by
  `--space-4`, below the 48px header and above the bottom bar, so it never covers the rail or the
  sidebar. It sits on `--z-rail`, under menus, popovers and dialogs. **The emoji picker** sits on
  `--z-dropdown`, so the menu it opens on right-click stays above it.
- **Reduced motion** sets `--motion: 0` and clamps durations to 90ms. Animations not built on the
  tokens finish at once (primitives opt out with `.ui-motion`).
- **lucide icons** are drawn at stroke 1.75 everywhere by one rule in base.css (`svg.lucide`).
