import { create } from "zustand";
import { ExternalLink, X } from "lucide-react";
import { Dialog, IconButton } from "@/components/ui/index.js";
import { openExternal } from "@/lib/tauri.js";
import "./styles/image-viewer.css";

export interface ViewedImage {
  src: string;
  /** The address to open in the browser (the original, for embeds). */
  original?: string;
  width?: number;
  height?: number;
  alt: string;
}

const useViewer = create<{ image: ViewedImage | null }>(() => ({ image: null }));

/** Shows an image full size over the chat. */
export function openImage(image: ViewedImage) {
  useViewer.setState({ image });
}

/**
 * The image viewer: an image at up to the window's size over the scrim, with a bar under it: a
 * link to the original on the left, Close on the right. Esc, a click outside or on the image, or
 * Close dismiss it; it rises and sinks with the dialogs, its scrim fading. Mounted once per chat view.
 */
export function ImageViewer() {
  const image = useViewer((s) => s.image);
  const close = () => useViewer.setState({ image: null });
  return (
    <Dialog open={!!image} onClose={close} bare aria-label={image?.alt || "Image"} className="image-viewer">
      {image && (
        <div className="image-viewer-figure">
          <img
            className="image-viewer-image"
            src={image.src}
            width={image.width}
            height={image.height}
            alt={image.alt}
            draggable={false}
            onClick={close}
          />
          <div className="image-viewer-bar">
            {image.original && (
              <a
                className="image-viewer-original"
                href={image.original}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  e.preventDefault();
                  openExternal(image.original!);
                }}
              >
                Open original <ExternalLink aria-hidden="true" />
              </a>
            )}
            <IconButton className="image-viewer-close" size="sm" label="Close" shortcut="Escape" icon={<X />} onClick={close} />
          </div>
        </div>
      )}
    </Dialog>
  );
}
