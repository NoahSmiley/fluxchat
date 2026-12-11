# Motion

Noah's brief (2026-12-11): "I don't like fade outs I like slide ins and stuff like that, on the
desktop and on the phone; there's a lot of actions I think could be animated." This file is the
language both apps share, and, per platform, every action and what it does.

## The language

1. **Content never just fades.** What appears slides in from where it comes from; what goes slides
   out the way it leaves. Opacity may ride along (it softens the first and last few pixels) but is
   never the whole motion. Scrims and backdrops are not content and may fade.
2. **Direction follows space.**
   - Panels, drawers, sheets come from their own edge: the thread panel from the right.
   - Navigation: forward pushes in from the right, back comes in from the left. Sibling tabs and
     pages come in from their side: one further right (or further down a list) from the right (or
     from below), and the old one leaves the other way.
   - Menus, popovers, tooltips, profile cards: a 6px slide away from their anchor and a scale from
     0.97, growing from the anchor.
   - Lists: new messages rise 12px; new rows in a sidebar drop into place from 12px above while
     the rows below slide down for them; rows leaving slide back up where they were as the rows
     below close over their place (the layout changes at once; the moves are transforms).
   - Toasts slide in from the edge they live on (right) and back out there.
   - Dialogs rise 14px growing from 0.98; their scrim fades.
   - Stateful controls answer physically: badges pop 0.6 to 1.05 to 1, counts roll their digits
     up or down, an icon that swaps (mute, deafen, lock) turns in a quarter turn.
3. **Timing.** Arriving 200ms (small things 150ms, a large move 240ms, big panels 260ms) on
   `cubic-bezier(0.2, 0.8, 0.2, 1)`; leaving 70% of that on `cubic-bezier(0.4, 0, 1, 1)`.
4. **Exits play.** What leaves stays until its exit has finished.
5. **Reduced motion:** nothing travels or scales; what still animates is a one-frame crossfade.
6. **Performance:** transform and opacity only; never the layout of a long list or the whole
   chat. One motion per gesture, no stacked delays, and input never waits on an animation.
7. **Nothing generic:** Flux's own tokens; no overshoot beyond the small badge pop.

### The numbers (for both apps)

Desktop: `src/lib/motion.ts` (script) and the tokens in `src/styles/base.css` (CSS), kept equal by
`src/lib/__tests__/motion.test.ts`. The iPhone mirrors these, distances in points, with springs of
about the same speed.

| Token | Value | Used for |
| --- | --- | --- |
| `EASE_ENTER` / `--ease-out` | `cubic-bezier(0.2, 0.8, 0.2, 1)` | arriving and moving |
| `EASE_EXIT` / `--ease-in` | `cubic-bezier(0.4, 0, 1, 1)` | leaving |
| `DURATION.small` / `--dur-2` | 150ms | menus, popovers, tooltips, toggles, badges, icon swaps, counts |
| `DURATION.enter` / `--dur-3` | 200ms | dialogs, toasts, rows, messages, trays, tab content |
| `DURATION.move` / `--dur-move` | 240ms | a large move (a face crossing the call's stage) |
| `DURATION.panel` / `--dur-panel` | 260ms | big panels from their edge (the thread panel) |
| `EXIT_RATIO` / `--dur-*-exit` | 0.7 | leaving: 105 / 140 / 182ms |
| `TRAVEL.anchor` / `--travel-sm` | 6px | menus, popovers, tooltips, cards, the hover toolbar |
| `TRAVEL.list` / `--travel-md` | 12px | messages, sidebar rows, composer trays, faces on the stage |
| `TRAVEL.dialog` / `--travel-lg` | 14px | dialogs, the drop-files sheet, the sign-in panel |
| `TRAVEL.tab` / `--travel-tab` | 32px | sibling tabs and pages, deleted messages sliding out |
| `--travel-panel` | 100% of itself | the thread panel; toasts travel their width plus 16px |
| `SCALE.anchor` / `--pop-scale` | 0.97 | menus, popovers, tooltips, cards grow from it |
| `SCALE.sheet` / `--sheet-scale` | 0.98 | dialogs, a loading picture, a stream arriving on the stage |
| `SCALE.pop` / `SCALE.popPeak` | 0.6 / 1.05 | badges, chips, faces: 0.6 to 1.05 (at 65%) to 1 |
| `ICON_TURN` / `--turn` | 90deg | an icon that swaps for another |
| `REDUCED_MS` | 16ms | reduced motion: a one-frame crossfade |

The voice panel's handoff with the call's controls keeps its own measured timing: 240ms on
`cubic-bezier(0.2, 0, 0, 1)` (`HANDOFF`, `--dur-handoff`, `--ease-handoff`), a curve that moves
from the first frame so the sidebar and the main view change together.

## Desktop

How: the CSS keyframes in `base.css` (`ui-in`/`ui-out` travel with opacity riding along,
`ui-slide-in`/`ui-slide-out` for opaque panels, `ui-pop-in`/`ui-pop-out`, `ui-turn-in`,
`ui-roll-up`/`ui-roll-down`); `Appear` (`src/components/ui/Appear.tsx`) keeps a conditionally
rendered element until its exit finishes and marks only what arrives after it mounted;
`SlideSwap` slides sibling tabs and pages over each other (a copy of the old one leaves);
`RollingCount` rolls numbers; `IconButton` turns an icon that swaps; Glide and its flow mode
(`src/lib/glide.ts`, `src/lib/glideFlow.ts`, motions `drop`, `pop`, `edge`) move rows on the
compositor; `src/lib/leaving.ts` slides out what React takes away at once (a deleted message, the
thread panel).

Columns: **Before** is what the action did at 853d5299 (fade, none, or slide); **Now** is what it
does after this pass; **Changed**: `fade→slide` (a fade turned into motion), `new` (nothing
moved before), `tuned` (it slid already; now on the rules' distances and timings), or `kept`.

### Chat: the message list

| Action | Before | Now | Changed |
| --- | --- | --- | --- |
| A message arrives (channel) | slide: rose 6px, 150ms | rises 12px from the composer, 200ms | tuned |
| A message arrives (DM, notes to yourself) | none | rises 12px, once (not again when it scrolls back in) | new |
| A message is deleted | none: gone at once | slides out 32px to the left where it was (140ms, gone by 30%), then the list closes the gap | new |
| Open another channel | none: swapped at once | its messages slide in 32px from its side of the sidebar (a channel below comes up from below) | new |
| Open another DM | none | the same, in the DM list's order (notes first, then by name) | new |
| Hover a message: its toolbar | fade 90ms; gone at once | slides up 6px off the message growing from 0.97 at its foot; slides back down as the pointer moves on (both play at once on two rows) | fade→slide |
| Right-click / More menu | slide 4px | slides 6px growing from 0.97 at the pointer, exit retraces | tuned |
| First page loading spinner | fade after 300ms | rises 12px after 300ms | fade→slide |
| Drag files over the list | fade 90ms; gone at once | the drop sheet rises 14px from 0.98, sinks back when the files leave | fade→slide |
| Jump to present bar appears | slide 4px; gone at once | rises 12px, sinks back when you reach the bottom | tuned |
| Jump bar's "N new messages" | none | the count rolls up | new |
| Chat notice (jump target gone, pin refused) | slide 4px; gone at once | rises 12px, sinks back after its 4s | tuned |
| Emoji tooltip in message text | fade | slides 6px from the emoji, growing from it | fade→slide |
| Jump to a message (flash) | background tint transition | kept: a highlight, not something appearing | kept |
| Day dividers, the "New" divider, channel-start header | none | kept: they load with the list | kept |
| "(edited)", pin mark, thread card under a message | none | kept: they arrive with the message | kept |
| Load older messages | none (scroll held) | kept: the list must not move | kept |

### Chat: reactions, edits, embeds, polls

| Action | Before | Now | Changed |
| --- | --- | --- | --- |
| Someone adds a new reaction | fade in rising 8px, after 60ms | the chip pops in (0.6 to 1.05 to 1); the chips after it slide over | fade→slide |
| A reaction taken away | fade out in place | the chip shrinks away; the rest slide over its place | fade→slide |
| A reaction's count changes | none | the digits roll up or down | new |
| Edit a message | none: swapped | the editor drops into the message's place from 6px above | new |
| Embed picture finishes loading | fade | grows into its frame from 0.98 as it shows | fade→slide |
| Vote in a poll: results appear | none | each bar grows from its left edge to its share | new |
| Results change later | bar transition (scaleX) | kept | kept |
| Image viewer | dialog: scrim fade, sheet slide 8px | dialog: rises 14px from 0.98 | tuned |
| Spoiler reveal | the cover fades | kept: the cover is a scrim over text that doesn't move | kept |

### Chat: composer

| Action | Before | Now | Changed |
| --- | --- | --- | --- |
| Someone starts typing | none: text popped in; gone at once | rises 6px into its line, sinks back when they stop | new |
| Reconnecting | none | rises into the line, sinks back | new |
| Reply bar (threads, DMs) | none; gone at once | rises 12px into the composer, sinks back showing who it was for | new |
| First file attached | none | the upload tray rises into the composer; sinks out with the last file | new |
| Another file attached / one taken off | none | its chip pops in / shrinks away, the others slide over; a chip stays the same one from uploading to uploaded | new |
| Upload progress | width transition | kept | kept |
| Autocomplete (@, :emoji) | popover slide 4px | slides 6px up from the field, growing from the caret | tuned |
| Emoji / GIF picker opens | popover slide | slides 6px from its button, growing from it | tuned |
| Switch picker tab (Emoji, Stickers, GIFs) | none: swapped | the tab slides in 32px from its side as the last slides out the other way | new |
| "+" menu, right-click menu | slide | tuned like every menu | tuned |
| Placeholder text | none | kept: a hint, not content | kept |

### Chat: header, search, threads, pins, forward

| Action | Before | Now | Changed |
| --- | --- | --- | --- |
| Open search results | none: list swapped | results push in from the right (forward); back to the channel comes in from the left | new |
| Results banner ("4 results", Back) | none; gone at once | drops in under the header, slides back up as you go back; its count rolls | new |
| Search suggestions dropdown | popover slide | tuned | tuned |
| A filter tag applied / removed | none | pops into the field / shrinks away | new |
| Clear (X) in the field | none | pops in and out | new |
| Open the thread panel (beside the channel) | none | slides in from the right edge, its whole width, opaque, 260ms | new |
| Open the thread panel (over a narrow channel) | none | pushes in from the right over the channel | new |
| Close the thread panel | none: gone at once | slides back out to the right over the channel, which widens at once (182ms) | new |
| Threads list: Archived and back | none | Archived pushes in from the right, back comes from the left | new |
| Header threads count | none | pops in and rolls | new |
| Pins popover | popover slide | tuned | tuned |
| Forward: the encryption warning step, and Back | none | the warning comes in from the right, Back from the left | new |
| Delete / remove-embeds / end-poll confirmations | dialog slide 8px | rise 14px from 0.98, scrim fades | tuned |
| Copy text / copy link | no feedback | kept: there is no confirmation to animate (a feature, not motion) | kept |

### Sidebar and rail

| Action | Before | Now | Changed |
| --- | --- | --- | --- |
| Collapse a category | rows folded by animating their height (layout) and fading | rows slide back up into it (gone by halfway) as the ones below slide up over their place; transforms only | fade→slide |
| Expand a category | rows unfolded by height and fade | rows drop in from 12px above as the ones below slide down for them | fade→slide |
| Category chevron | rotates 90 degrees | kept | kept |
| A channel gets unread | pill and bold at once | the pill pops out of the column's edge (only for what changes while you watch) | new |
| A mention comes in | badge at once; gone at once | the badge pops in, rolls as more come, shrinks away once read | new |
| A thread under a channel starts / ends | none | drops in / slides back up, the rows below move with it; its badge pops | new |
| Drag a channel to reorder | dnd-kit follows the pointer | kept; the flow only notes positions while dragging | kept |
| Switch between the server and Direct messages (rail) | none: swapped at once | the sidebar's content slides in 32px from the rail item's side (below on a vertical rail, from the right on a bar) as the old slides out the other way; the conversation in the main view slides in from the same side | new |
| A conversation starts (DM list) | none | drops into place, the rest slide down for it | new |
| A room appears / goes, someone joins / leaves a room, "Create room" | fade in rising 8px / fade out in place, 300ms moves | drops in from 12px above (or rides in with the stack) / slides back up under the rows closing over it; moves on 200ms | fade→slide |
| A room collapses to faces | the faces faded in | the faces pop in, and shrink away when it opens | fade→slide |
| Lock / unlock a room | icon swapped | the lock turns in a quarter turn | new |
| Voice panel and the call's control tray (handoff) | slide 240ms, both together | kept exactly (`HANDOFF`) | kept |
| Someone comes online, goes offline (rail) | slide to new place | kept; a status dot that changes pops in | new |
| Someone joins the server (rail) | fade in rising 8px | drops into place | fade→slide |
| Someone leaves the server (rail) | fade out in place | slides back up out of their place | fade→slide |
| Open a profile card | popover slide 4px | slides 6px from the avatar, growing from it; exit retraces | tuned |
| Sidebar resize | follows the pointer | kept | kept |

### Floating layers, dialogs, toasts, settings, sign-in, titlebar, music

| Action | Before | Now | Changed |
| --- | --- | --- | --- |
| Tooltip shows / hides | fade 90ms | slides 6px from its anchor, growing from 0.97 there; the exit retraces | fade→slide |
| Menus, submenus, popovers, selects | slide 4px | slide 6px growing from 0.97 at the anchor (origin set where they're placed) | tuned |
| Dialog opens / closes (create channel, nickname, remove member, crop, settings, Go Live) | scrim fade, sheet slide 8px from 0.98 | scrim fades; the sheet rises 14px from 0.98 and sinks back | tuned |
| A toast comes in (update, knock, invite, noise) | fade in rising 8px, after 60ms | slides in from the right edge, its width plus the margin, opaque | fade→slide |
| A toast is dismissed | fade out in place | slides back out to the right under the others sliding over its place | fade→slide |
| The update toast moves on (available, downloading, ready) | none | its new words rise in; the download percentage rolls | new |
| Switch settings page | none: swapped | the page slides in 32px from its side of the list (one further down comes up from below) as the old one slides away | new |
| Settings: push to talk on, its key row | none | drops in under the switch, slides back up as it turns off | new |
| Toggle a switch | the thumb slides | kept | kept |
| Segmented controls | the indicator slides | kept | kept |
| Sign-in screen opens | none | the panel rises 14px | new |
| Sign-in error / upgrade notice | none; gone at once | drops in under the title, slides back up | new |
| Sign in with a code / with your password | none: swapped | the code form comes in from the right (forward), the password from the left | new |
| Wrong code | the field's border turns | kept | kept |
| Titlebar zoom controls (hover) | fade | slide in 6px from the right, back out as the pointer leaves | fade→slide |
| Zoom level | none | the percentage rolls | new |
| Music: the next track starts | none: swapped | cover and words slide in from the right (forward) | new |
| Music: pause / play | the cover dims at once | the cover dims and lifts on a short transition (a state) | new |
| Music: queue adds / plays / removes | none | rows drop in / slide back up, the rest slide over; the count rolls | new |
| Music: a notice | none | drops in | new |
| DM keys: notices above the composer, the locked card | none | rise 12px into place | new |
| Any icon button whose icon swaps (mute, deafen, Go Live, a room's lock) | swapped | turns in a quarter turn | new |

### In `src/components/voice/` outside the call view (left alone by instruction)

These live in the voice folder, which this pass did not edit apart from pointing `callMotion.tsx`
at the shared tokens (no change in behaviour). What they do now through shared pieces, and what
they should become:

| Action | Now | Should become |
| --- | --- | --- |
| Voice panel and the call's control tray | the handoff, kept | kept |
| Mute / deafen in the panel and the tray | turns in a quarter turn where they use `IconButton` | (done through `IconButton`) |
| Mute, deafen and streaming icons on a person's row in a room | appear at once | pop in and shrink away |
| Knock, invite and noise toasts | slide in from the right through the shared `Toast` | (done) |
| The tray's moderator note | appears at once | rises under the tray |
| Floating stream (picture in picture) appears / closes | at once | rises 14px from 0.98 at its corner, sinks back |
| Floating stream snaps to a corner | jumps (its top/left/right/bottom transition can't animate `auto`) | slides to the corner by transform |
| Music strip under the stage appears / goes | at once | rises from the stage's foot, sinks back |
| The strip's track changes | swapped | slides in from the right like the Music tab |
| Go Live dialog | rises 14px from 0.98 through `Dialog` | (done) |

### The voice tab (handled separately)

The call view's stage was rebuilt at bda85691 and 853d5299 with its own motion
(`src/components/voice/callMotion.tsx`): faces slide and scale in and out at their places while
the others make room, a stream slides down onto the stage, and tabs slide in from their side. Its
actions, as inventoried before that rebuild, and what they should be:

| Action | Before the rebuild | Should be |
| --- | --- | --- |
| Open the voice tab | the tray rises (handoff) | kept |
| Switch tabs (Voice, Streams, Music, Sounds) | content swapped at once | slides in 32px from its side, the old out the other way (done in callMotion) |
| Someone joins | tile faded in rising 8px | slides up 12px into place from 0.6 of their size while the others slide over (done) |
| Someone leaves | tile faded out in place | slides down and shrinks where they were while the rest close the gap (done) |
| Tiles resize as the headcount changes | slide and scale | smooth resize (done) |
| A stream starts / stops | pinned tile at once | slides down onto the stage from 24px above / back up (done) |
| Stream thumbnails come, go, swap on pin | flow "fade" (fade in rising, fade out) | drop in / slide out, like the sidebar's rows |
| Theatre mode | at once | the header slides up out, the stage grows by transform |
| Join prompt, connection error, empty Streams, own-stream bar, stream notice | at once | rise into place, sink back |
| Live badge, mute icons on a face, Streams count | at once | pop in and out; the count rolls (the Streams count now rolls through `Badge`) |
| Hover a face: its volume control; stream hover controls | opacity transition | slide 6px in from their edge |
| Speaking ring | on and off at once, by design | kept |
