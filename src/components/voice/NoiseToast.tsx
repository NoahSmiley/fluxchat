import { AudioLines } from "lucide-react";
import { useNativeVoiceStore, type NoiseOffReason } from "@/stores/voice/native.js";
import { Button } from "@/components/ui/index.js";
import { AnimatedList } from "@/components/AnimatedList.js";
import { Toast, ToastPortal, TOAST_EXIT_MS } from "@/layouts/Toasts.js";

const WHY: Record<NoiseOffReason, string> = {
  unavailable: "Its model couldn't load, so calls go on without it.",
  tooSlow: "This computer couldn't keep up with it, so calls go on without it.",
};

const dismiss = () => useNativeVoiceStore.setState({ noiseNotice: null });

/**
 * Says once a run, the first time a call or the mic test goes on without noise suppression
 * although it is on, that it is off and why. Settings, Voice keeps saying so under the switch.
 */
export function NoiseToast() {
  const notice = useNativeVoiceStore((s) => s.noiseNotice);
  const shown = notice ? [{ key: "noise-off", reason: notice }] : [];
  return (
    <ToastPortal>
      <AnimatedList
        items={shown}
        duration={TOAST_EXIT_MS}
        renderItem={(item, state) => (
          <Toast
            key={item.key}
            state={state}
            icon={<AudioLines />}
            title="Noise suppression is off"
            description={WHY[item.reason]}
            actions={<Button size="sm" variant="ghost" onClick={dismiss}>Dismiss</Button>}
          />
        )}
      />
    </ToastPortal>
  );
}
