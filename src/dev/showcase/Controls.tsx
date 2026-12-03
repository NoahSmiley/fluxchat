import { useState } from "react";
import {
  ChevronDown, Headphones, HeadphoneOff, Link, Mic, MicOff, MonitorUp, MoreHorizontal, PanelBottom, PanelLeft,
  PanelRight, PanelTop, PhoneOff, Plus, Search, Settings, Trash2, Volume2,
} from "lucide-react";
import { Button, IconButton, Input, SegmentedControl, Select, SelectOptionList, Slider, Toggle, type ButtonVariant } from "@/components/ui/index.js";
import { Item, Row, Section } from "./parts.js";

const VARIANTS: ButtonVariant[] = ["primary", "secondary", "ghost", "danger"];
const STATES: [string, string | undefined, { disabled?: boolean; loading?: boolean }][] = [
  ["Default", undefined, {}],
  ["Hover", "hover", {}],
  ["Pressed", "active", {}],
  ["Focus", "focus", {}],
  ["Disabled", undefined, { disabled: true }],
  ["Loading", undefined, { loading: true }],
];

export function ButtonSection() {
  return (
    <Section id="button" title="Button" note="primary, secondary, ghost, danger; sm 28, md 32, lg 40. Primary action goes last in a row.">
      {VARIANTS.map((variant) => (
        <Row key={variant} label={variant}>
          {STATES.map(([caption, force, props]) => (
            <Item key={caption} caption={caption}>
              <Button variant={variant} data-force={force} {...props}>
                {variant === "danger" ? "Delete room" : "Create room"}
              </Button>
            </Item>
          ))}
        </Row>
      ))}
      <Row label="Sizes">
        <Item caption="sm 28"><Button size="sm" variant="secondary">Cancel</Button></Item>
        <Item caption="md 32"><Button size="md" variant="secondary">Cancel</Button></Item>
        <Item caption="lg 40"><Button size="lg" variant="primary">Join room</Button></Item>
      </Row>
      <Row label="With icons">
        <Item caption="icon"><Button variant="primary" icon={<Plus />}>Create room</Button></Item>
        <Item caption="iconEnd"><Button variant="secondary" iconEnd={<ChevronDown />}>Bitrate</Button></Item>
        <Item caption="ghost"><Button variant="ghost" icon={<Settings />}>Settings</Button></Item>
        <Item caption="danger lg"><Button variant="danger" size="lg" icon={<PhoneOff />}>Disconnect</Button></Item>
        <Item caption="fullWidth"><div style={{ width: 220 }}><Button variant="primary" fullWidth>Sign in</Button></div></Item>
      </Row>
    </Section>
  );
}

export function IconButtonSection() {
  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(true);
  return (
    <Section id="icon-button" title="IconButton" note="Always has a tooltip (the label). sm 28 / 16px icon, md 32 / 18px, lg 40 / 20px.">
      <Row label="ghost">
        {STATES.slice(0, 5).map(([caption, force, props]) => (
          <Item key={caption} caption={caption}>
            <IconButton label="More" icon={<MoreHorizontal />} data-force={force} disabled={props.disabled} />
          </Item>
        ))}
        <Item caption="Pressed toggle"><IconButton label="Share screen" icon={<MonitorUp />} pressed /></Item>
      </Row>
      <Row label="Variants">
        <Item caption="ghost"><IconButton label="Search" icon={<Search />} /></Item>
        <Item caption="secondary"><IconButton label="Settings" icon={<Settings />} variant="secondary" /></Item>
        <Item caption="primary"><IconButton label="Add" icon={<Plus />} variant="primary" /></Item>
        <Item caption="danger"><IconButton label="Delete" icon={<Trash2 />} variant="danger" /></Item>
      </Row>
      <Row label="Sizes">
        <Item caption="sm"><IconButton label="Copy link" icon={<Link />} size="sm" /></Item>
        <Item caption="md"><IconButton label="Copy link" icon={<Link />} size="md" /></Item>
        <Item caption="lg"><IconButton label="Copy link" icon={<Link />} size="lg" variant="secondary" /></Item>
      </Row>
      <Row label="Call controls">
        <Item caption="mute (live)">
          <IconButton
            label={muted ? "Unmute" : "Mute"}
            icon={muted ? <MicOff /> : <Mic />}
            size="lg"
            variant="secondary"
            pressed={muted}
            shortcut="Mod+Shift+M"
            onClick={() => setMuted(!muted)}
          />
        </Item>
        <Item caption="deafen (live)">
          <IconButton
            label={deafened ? "Undeafen" : "Deafen"}
            icon={deafened ? <HeadphoneOff /> : <Headphones />}
            size="lg"
            variant="secondary"
            pressed={deafened}
            shortcut="Mod+Shift+D"
            onClick={() => setDeafened(!deafened)}
          />
        </Item>
        <Item caption="disconnect"><IconButton label="Disconnect" icon={<PhoneOff />} size="lg" variant="danger" /></Item>
      </Row>
    </Section>
  );
}

export function ToggleSection() {
  const [on, setOn] = useState(true);
  return (
    <Section id="toggle" title="Toggle" note="role=switch. Accent track when on; the thumb slides with --ease-in-out.">
      <Row label="md">
        <Item caption="Off"><Toggle checked={false} onChange={() => {}} aria-label="Off" /></Item>
        <Item caption="On"><Toggle checked onChange={() => {}} aria-label="On" /></Item>
        <Item caption="Off hover"><Toggle checked={false} onChange={() => {}} data-force="hover" aria-label="Off hover" /></Item>
        <Item caption="On hover"><Toggle checked onChange={() => {}} data-force="hover" aria-label="On hover" /></Item>
        <Item caption="Focus"><Toggle checked={false} onChange={() => {}} data-force="focus" aria-label="Focus" /></Item>
        <Item caption="Disabled"><Toggle checked={false} onChange={() => {}} disabled aria-label="Disabled off" /></Item>
        <Item caption="Disabled on"><Toggle checked onChange={() => {}} disabled aria-label="Disabled on" /></Item>
        <Item caption="Live"><Toggle checked={on} onChange={setOn} aria-label="Live toggle" /></Item>
      </Row>
      <Row label="sm">
        <Item caption="Off"><Toggle size="sm" checked={false} onChange={() => {}} aria-label="Small off" /></Item>
        <Item caption="On"><Toggle size="sm" checked onChange={() => {}} aria-label="Small on" /></Item>
      </Row>
    </Section>
  );
}

export function SliderSection() {
  const [volume, setVolume] = useState(80);
  return (
    <Section id="slider" title="Slider" note="Native range input: keyboard for free. Accent fill; values in tabular numbers.">
      <Row label="States">
        <Item caption="0"><div className="sc-w-200"><Slider value={0} onChange={() => {}} aria-label="Zero" /></div></Item>
        <Item caption="50"><div className="sc-w-200"><Slider value={50} onChange={() => {}} aria-label="Half" /></div></Item>
        <Item caption="100"><div className="sc-w-200"><Slider value={100} onChange={() => {}} aria-label="Full" /></div></Item>
        <Item caption="Hover"><div className="sc-w-200"><Slider value={35} onChange={() => {}} data-force="hover" aria-label="Hover" /></div></Item>
        <Item caption="Focus"><div className="sc-w-200"><Slider value={65} onChange={() => {}} data-force="focus" aria-label="Focus" /></div></Item>
        <Item caption="Disabled"><div className="sc-w-200"><Slider value={40} onChange={() => {}} disabled aria-label="Disabled" /></div></Item>
      </Row>
      <Row label="With value">
        <Item caption="Live, 0 to 200%">
          <div className="sc-slider-row">
            <Volume2 className="sc-muted-icon" />
            <Slider value={volume} onChange={setVolume} max={200} showValue formatValue={(v) => `${v}%`} aria-label="User volume" className="sc-w-260" />
          </div>
        </Item>
      </Row>
    </Section>
  );
}

export function InputSection() {
  const [text, setText] = useState("general");
  return (
    <Section id="input" title="Input" note="Focus shows on the border (accent line), not a ring. Same heights as buttons.">
      <Row label="States">
        <Item caption="Value"><Input value={text} onChange={(e) => setText(e.target.value)} aria-label="Room name" /></Item>
        <Item caption="Placeholder"><Input placeholder="Room name" aria-label="Empty" /></Item>
        <Item caption="Hover"><Input placeholder="Room name" data-force="hover" aria-label="Hover" /></Item>
        <Item caption="Focus"><Input defaultValue="general" data-force="focus" aria-label="Focus" /></Item>
        <Item caption="Invalid"><Input defaultValue="g" invalid aria-label="Invalid" /></Item>
        <Item caption="Disabled"><Input defaultValue="general" disabled aria-label="Disabled" /></Item>
      </Row>
      <Row label="Variants">
        <Item caption="icon"><Input icon={<Search />} placeholder="Search messages" aria-label="Search" /></Item>
        <Item caption="sm"><Input size="sm" placeholder="Filter" aria-label="Filter" /></Item>
      </Row>
    </Section>
  );
}

type Codec = "opus" | "opus-dtx" | "pcm" | "red";
const CODECS = [
  { value: "opus" as const, label: "Opus", description: "48 kHz, the default" },
  { value: "opus-dtx" as const, label: "Opus with DTX", description: "Silence costs nothing" },
  { value: "pcm" as const, label: "PCM", description: "Uncompressed", disabled: true },
  { value: "red" as const, label: "RED", description: "Redundant packets" },
];
const DEVICES = [
  { value: "default", label: "System default" },
  { value: "usb", label: "Shure MV7+ (USB)" },
  { value: "mac", label: "MacBook Pro microphone" },
];

export function SelectSection() {
  const [codec, setCodec] = useState<Codec>("opus");
  const [device, setDevice] = useState<string | null>(null);
  return (
    <Section id="select" title="Select" note="A select-only combobox: arrows, Enter, Escape, typeahead; focus stays on the trigger.">
      <Row label="States">
        <Item caption="Value"><Select value={codec} onChange={setCodec} options={CODECS} width={220} aria-label="Codec" /></Item>
        <Item caption="Placeholder"><Select value={device} onChange={setDevice} options={DEVICES} placeholder="Choose a microphone" width={220} aria-label="Microphone" /></Item>
        <Item caption="Hover"><Select value="opus" onChange={() => {}} options={CODECS} width={220} data-force="hover" aria-label="Hover" /></Item>
        <Item caption="Focus"><Select value="opus" onChange={() => {}} options={CODECS} width={220} data-force="focus" aria-label="Focus" /></Item>
        <Item caption="Disabled"><Select value="opus" onChange={() => {}} options={CODECS} width={220} disabled aria-label="Disabled" /></Item>
        <Item caption="sm"><Select value="usb" onChange={() => {}} options={DEVICES} size="sm" width={200} aria-label="Small" /></Item>
      </Row>
      <Row label="Open">
        <Item caption="Listbox, RED highlighted">
          <div className="sc-open-slot">
            <Select value="opus" onChange={() => {}} options={CODECS} width={220} aria-label="Open" />
            <div role="listbox" aria-label="Codec options" className="ui-select-list sc-static-float sc-w-220">
              <SelectOptionList id="sc-static-codec" options={CODECS} selectedIndex={0} active={3} />
            </div>
          </div>
        </Item>
      </Row>
    </Section>
  );
}

type Position = "left" | "top" | "right" | "bottom";

export function SegmentedSection() {
  const [position, setPosition] = useState<Position>("left");
  const [quality, setQuality] = useState("auto");
  return (
    <Section id="segmented" title="SegmentedControl" note="For 2 to 5 choices, all visible. A radio group; arrows move the choice and the key slides.">
      <Row label="md">
        <Item caption="Icons and labels">
          <SegmentedControl
            aria-label="Sidebar position"
            value={position}
            onChange={setPosition}
            options={[
              { value: "left", label: "Left", icon: <PanelLeft /> },
              { value: "top", label: "Top", icon: <PanelTop /> },
              { value: "right", label: "Right", icon: <PanelRight /> },
              { value: "bottom", label: "Bottom", icon: <PanelBottom /> },
            ]}
          />
        </Item>
        <Item caption="Text, one disabled">
          <SegmentedControl
            aria-label="Stream quality"
            value={quality}
            onChange={setQuality}
            options={[
              { value: "auto", label: "Auto" },
              { value: "720", label: "720p" },
              { value: "1080", label: "1080p" },
              { value: "1440", label: "1440p", disabled: true },
            ]}
          />
        </Item>
      </Row>
      <Row label="sm">
        <Item caption="Icons only">
          <SegmentedControl
            aria-label="Sidebar position (small)"
            size="sm"
            value={position}
            onChange={setPosition}
            options={[
              { value: "left", label: "", icon: <PanelLeft />, "aria-label": "Left" },
              { value: "top", label: "", icon: <PanelTop />, "aria-label": "Top" },
              { value: "right", label: "", icon: <PanelRight />, "aria-label": "Right" },
              { value: "bottom", label: "", icon: <PanelBottom />, "aria-label": "Bottom" },
            ]}
          />
        </Item>
        <Item caption="Disabled">
          <SegmentedControl aria-label="Disabled" size="sm" disabled value="a" onChange={() => {}} options={[{ value: "a", label: "On" }, { value: "b", label: "Off" }]} />
        </Item>
        <Item caption="fullWidth">
          <div className="sc-w-320">
            <SegmentedControl aria-label="Full width" fullWidth value={quality} onChange={setQuality} options={[{ value: "auto", label: "Auto" }, { value: "720", label: "720p" }, { value: "1080", label: "1080p" }]} />
          </div>
        </Item>
      </Row>
    </Section>
  );
}
