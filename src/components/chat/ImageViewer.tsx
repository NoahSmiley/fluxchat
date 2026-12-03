import { create } from "zustand";
import { ExternalLink } from "lucide-react";
import { Dialog } from "@/components/ui/index.js";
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
 * The image viewer: an image at up to the window's size over the scrim, with a link to the
 * original. Esc, a click outside, or the close button dismiss it. Mounted once per chat view.
 */
export function ImageViewer() {
  const image = useViewer((s) => s.image);
  const close = () => useViewer.setState({ image: null });
  return (
    <Dialog open={!!image} onClose={close} bare aria-label={image?.alt || "Image"} className="image-viewer">
      {image && (
        <figure className="image-viewer-figure">
          <img
            className="image-viewer-image"
            src={image.src}
            width={image.width}
            height={image.height}
            alt={image.alt}
            draggable={false}
            onClick={close}
          />
          {image.original && (
            <figcaption className="image-viewer-caption">
              <a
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
            </figcaption>
          )}
        </figure>
      )}
    </Dialog>
  );
}
