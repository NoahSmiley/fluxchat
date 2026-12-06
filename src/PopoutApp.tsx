import { getPopoutType } from "./lib/broadcast.js";
import { PopoutScreenShareView } from "./components/popout/PopoutScreenShareView.js";

/** A pop-out window: the system draws its title bar, so the view starts right under it. */
export function PopoutApp() {
  const type = getPopoutType();

  return (
    <div className="popout-container">
      {type === "screenshare" && <PopoutScreenShareView />}
    </div>
  );
}
