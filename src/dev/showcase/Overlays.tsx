import { useState } from "react";
import {
  AtSign, Bell, BellOff, Copy, Edit3, Hash, Link, MessageSquare, MoreHorizontal, Pin, Reply, SmilePlus, Trash2,
} from "lucide-react";
import {
  Avatar, Badge, Button, ContextMenu, Dialog, DialogPanel, DropdownMenu, formatShortcut, IconButton, Input, MenuList,
  Popover, Select, type MenuEntry,
} from "@/components/ui/index.js";
import { Item, Row, SAMPLE_PHOTO, Section } from "./parts.js";

/** A tooltip bubble drawn in place, with the same classes Tooltip uses. */
function StaticTooltip({ children, shortcut }: { children: string; shortcut?: string }) {
  return (
    <div className="ui-tooltip sc-static-float">
      <span className="ui-tooltip-text">{children}</span>
      {shortcut && <span className="ui-tooltip-shortcut">{formatShortcut(shortcut)}</span>}
    </div>
  );
}

export function TooltipSection() {
  return (
    <Section id="tooltip" title="Tooltip" note="After 500ms of hover, or at once on keyboard focus and when moving between controls. Fade only.">
      <Row label="Static">
        <Item caption="label"><StaticTooltip>Reply</StaticTooltip></Item>
        <Item caption="with shortcut"><StaticTooltip shortcut="Mod+K">Search</StaticTooltip></Item>
        <Item caption="long"><StaticTooltip>Only people in this room can hear you</StaticTooltip></Item>
      </Row>
      <Row label="Live">
        <Item caption="hover or Tab to these">
          <div className="sc-toolbar">
            <IconButton label="Add reaction" icon={<SmilePlus />} size="sm" />
            <IconButton label="Reply" icon={<Reply />} size="sm" shortcut="R" />
            <IconButton label="Edit" icon={<Edit3 />} size="sm" shortcut="E" />
            <IconButton label="More" icon={<MoreHorizontal />} size="sm" />
          </div>
        </Item>
      </Row>
    </Section>
  );
}

const MESSAGE_MENU: MenuEntry[] = [
  { label: "Add reaction", icon: <SmilePlus />, submenu: [{ label: "Thumbs up" }, { label: "Heart" }] },
  { label: "Reply", icon: <Reply />, shortcut: "R" },
  { label: "Edit message", icon: <Edit3 />, shortcut: "E" },
  { label: "Copy text", icon: <Copy />, shortcut: "Mod+C" },
  { label: "Pin message", icon: <Pin />, disabled: true },
  { type: "separator" },
  { type: "label", label: "Notifications" },
  { label: "All messages", checked: true },
  { label: "Only @mentions", checked: false },
  { type: "separator" },
  { label: "Delete message", icon: <Trash2 />, danger: true, shortcut: "Delete" },
];

const CHANNEL_MENU: MenuEntry[] = [
  { label: "Mark as read" },
  { type: "separator" },
  {
    label: "Notification settings",
    icon: <Bell />,
    submenu: [
      { label: "All messages", checked: true },
      { label: "Only @mentions", checked: false },
      { label: "Nothing", checked: false },
    ],
  },
  {
    label: "Mute channel",
    icon: <BellOff />,
    submenu: [{ label: "15 minutes" }, { label: "1 hour" }, { label: "8 hours" }, { label: "Until I turn it back on" }],
  },
  { type: "separator" },
  { label: "Edit channel", icon: <Edit3 /> },
  { label: "Delete channel", icon: <Trash2 />, danger: true },
];

export function MenuSection() {
  const [context, setContext] = useState<{ x: number; y: number } | null>(null);
  return (
    <Section id="menu" title="Menu" note="16px icons, group labels, separators, shortcut hints, danger last. Arrows, Home/End, typing, Enter, ArrowRight/Left for submenus.">
      <Row label="States">
        <Item caption="Highlighted item (keyboard or hover)">
          <MenuList className="sc-static-menu" entries={MESSAGE_MENU} onClose={() => {}} autoFocus="none" forceActive={2} />
        </Item>
        <Item caption="Danger highlighted, no icons">
          <MenuList
            className="sc-static-menu"
            entries={[{ label: "Rename room" }, { label: "Lock room" }, { type: "separator" }, { label: "Delete room", danger: true }]}
            onClose={() => {}}
            autoFocus="none"
            forceActive={3}
          />
        </Item>
      </Row>
      <Row label="Live">
        <Item caption="DropdownMenu">
          <DropdownMenu trigger={<IconButton label="More" icon={<MoreHorizontal />} variant="secondary" />} items={CHANNEL_MENU} />
        </Item>
        <Item caption="ContextMenu: right-click">
          <div
            className="sc-context-area"
            onContextMenu={(e) => {
              e.preventDefault();
              setContext({ x: e.clientX, y: e.clientY });
            }}
          >
            Right-click here
          </div>
          {context && <ContextMenu x={context.x} y={context.y} items={CHANNEL_MENU} onClose={() => setContext(null)} />}
        </Item>
      </Row>
    </Section>
  );
}

export function DialogSection() {
  const [open, setOpen] = useState<null | "create" | "delete">(null);
  const [name, setName] = useState("");
  const close = () => setOpen(null);
  return (
    <Section id="dialog" title="Dialog" note="Scrim, header, body, footer with the primary action on the right. Esc, focus trap, focus handed back. Sheet rises from 0.98 and 8px down; exits at 70%.">
      <Row label="Static">
        <Item caption="md, with description and form">
          <div className="sc-dialog-frame">
            <DialogPanel
              title="Create room"
              description="Rooms are voice channels anyone in the server can join."
              onClose={() => {}}
              footer={<><Button variant="secondary">Cancel</Button><Button variant="primary">Create room</Button></>}
            >
              <div className="sc-form">
                <label className="sc-label type-2xs" htmlFor="sc-room">Name</label>
                <Input id="sc-room" defaultValue="Late night" />
                <label className="sc-label type-2xs" id="sc-bitrate">Bitrate</label>
                <Select aria-labelledby="sc-bitrate" value="256" onChange={() => {}} options={[{ value: "128", label: "128 kbps" }, { value: "256", label: "256 kbps" }]} />
              </div>
            </DialogPanel>
          </div>
        </Item>
        <Item caption="sm, destructive confirm">
          <div className="sc-dialog-frame">
            <DialogPanel
              size="sm"
              title="Delete channel"
              onClose={() => {}}
              footer={<><Button variant="secondary">Cancel</Button><Button variant="danger">Delete channel</Button></>}
            >
              #general and its 1,204 messages will be deleted. This can't be undone.
            </DialogPanel>
          </div>
        </Item>
      </Row>
      <Row label="Live">
        <Item caption="open, then Esc, the scrim, or Tab around">
          <div className="sc-toolbar">
            <Button variant="primary" onClick={() => setOpen("create")}>Create room</Button>
            <Button variant="danger" onClick={() => setOpen("delete")}>Delete channel</Button>
          </div>
        </Item>
      </Row>
      <Dialog
        open={open === "create"}
        onClose={close}
        title="Create room"
        description="Rooms are voice channels anyone in the server can join."
        footer={<><Button variant="secondary" onClick={close}>Cancel</Button><Button variant="primary" disabled={!name.trim()} onClick={close}>Create room</Button></>}
      >
        <div className="sc-form">
          <label className="sc-label type-2xs" htmlFor="sc-live-room">Name</label>
          <Input id="sc-live-room" value={name} onChange={(e) => setName(e.target.value)} placeholder="Room name" />
          <label className="sc-label type-2xs" id="sc-live-bitrate">Bitrate</label>
          <Select aria-labelledby="sc-live-bitrate" value="256" onChange={() => {}} options={[{ value: "128", label: "128 kbps" }, { value: "256", label: "256 kbps" }, { value: "384", label: "384 kbps" }]} />
        </div>
      </Dialog>
      <Dialog
        open={open === "delete"}
        onClose={close}
        size="sm"
        title="Delete channel"
        footer={<><Button variant="secondary" onClick={close}>Cancel</Button><Button variant="danger" onClick={close}>Delete channel</Button></>}
      >
        #general and its 1,204 messages will be deleted. This can&apos;t be undone.
      </Dialog>
    </Section>
  );
}

function ProfileCard() {
  return (
    <div className="sc-profile">
      <div className="sc-profile-head">
        <Avatar name="noah" src={SAMPLE_PHOTO} size={40} status="online" decorative />
        <div>
          <div className="sc-profile-name">noah <Badge>Owner</Badge></div>
          <div className="sc-profile-meta">Online · Joined Mar 2025</div>
        </div>
      </div>
      <div className="sc-profile-actions">
        <Button size="sm" variant="secondary" icon={<MessageSquare />}>Message</Button>
        <Button size="sm" variant="ghost" icon={<AtSign />}>Mention</Button>
      </div>
    </div>
  );
}

export function PopoverSection() {
  return (
    <Section id="popover" title="Popover" note="Anchored panel on --bg-tertiary with --shadow-popover. Esc or an outside press closes it; it follows its anchor.">
      <Row label="Static">
        <Item caption="Profile card">
          <div className="ui-popover sc-static-popover"><ProfileCard /></div>
        </Item>
      </Row>
      <Row label="Live">
        <Item caption="trigger">
          <Popover trigger={<Button variant="secondary" icon={<Hash />}>Channel info</Button>} aria-label="Channel info">
            <div className="sc-popover-body">
              <div className="type-sm" style={{ fontWeight: 600 }}>#general</div>
              <p className="type-xs sc-muted">Created Jan 3, 2026 · 1,204 messages</p>
              <Button size="sm" variant="secondary" icon={<Link />}>Copy link</Button>
            </div>
          </Popover>
        </Item>
        <Item caption="profile">
          <Popover trigger={<button className="sc-avatar-button" aria-label="noah"><Avatar name="noah" src={SAMPLE_PHOTO} size={32} status="online" decorative /></button>} side="right" aria-label="noah">
            <ProfileCard />
          </Popover>
        </Item>
      </Row>
    </Section>
  );
}
