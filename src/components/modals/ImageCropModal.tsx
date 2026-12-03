import { useEffect, useRef, useState } from "react";
import { ZoomIn, ZoomOut } from "lucide-react";
import { Button, Dialog, Slider } from "@/components/ui/index.js";

interface CropShape {
  title: string;
  /** Modifier for the frame: "avatar" or "banner". */
  variant: string;
  canvas: { width: number; height: number };
  output: { width: number; height: number };
  /** Crop to a circle. */
  round: boolean;
  /** How far the slider zooms out: until the whole image shows, or while it still fills the frame. */
  minZoom: "contain" | "cover";
  mimeType: string;
  quality?: number;
}

export const AVATAR_CROP: CropShape = {
  title: "Crop avatar",
  variant: "avatar",
  canvas: { width: 300, height: 300 },
  output: { width: 256, height: 256 },
  round: true,
  minZoom: "contain",
  mimeType: "image/png",
};

export const BANNER_CROP: CropShape = {
  title: "Crop header",
  variant: "banner",
  canvas: { width: 400, height: 133 },
  output: { width: 900, height: 300 },
  round: false,
  minZoom: "cover",
  mimeType: "image/jpeg",
  quality: 0.85,
};

const WHEEL_STEP = 0.05;
const MIN_WHEEL_ZOOM = 0.01;
/** The slider spans from the minimum zoom to this many times it. */
const SLIDER_RANGE = 5;

function circle(ctx: CanvasRenderingContext2D, size: number, inset = 0) {
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size / 2 - inset, 0, Math.PI * 2);
}

/** Pan (drag) and zoom (wheel or slider) an image inside a frame, then export the framed part. */
export function ImageCropModal({ shape, imageUrl, onConfirm, onCancel }: {
  shape: CropShape;
  imageUrl: string;
  onConfirm: (croppedDataUrl: string) => void;
  onCancel: () => void;
}) {
  const { width, height } = shape.canvas;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [drag, setDrag] = useState<{ x: number; y: number; ox: number; oy: number } | null>(null);

  // Start zoomed so the image just covers the frame, centered.
  useEffect(() => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.max(width / img.width, height / img.height);
      setZoom(scale);
      setOffset({ x: (width - img.width * scale) / 2, y: (height - img.height * scale) / 2 });
      setImage(img);
    };
    img.src = imageUrl;
  }, [imageUrl, width, height]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!image || !canvas || !ctx) return;
    ctx.clearRect(0, 0, width, height);
    // The frame's ground, where a zoomed-out image leaves space: the theme's field color.
    ctx.fillStyle = getComputedStyle(canvas).getPropertyValue("--bg-input").trim() || "transparent";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, offset.x, offset.y, image.width * zoom, image.height * zoom);
    if (!shape.round) return;
    ctx.save();
    ctx.globalCompositeOperation = "destination-in";
    circle(ctx, width);
    ctx.fill();
    ctx.restore();
  }, [image, offset, zoom, width, height, shape.round]);

  // React's wheel listeners are passive, so preventDefault (keeping the page behind
  // from scrolling) needs a native listener.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setZoom((z) => Math.max(MIN_WHEEL_ZOOM, z * (1 + (e.deltaY > 0 ? -WHEEL_STEP : WHEEL_STEP))));
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, []);

  const fit = shape.minZoom === "contain" ? Math.min : Math.max;
  const minZoom = image ? fit(width / image.width, height / image.height) : 0;
  const maxZoom = minZoom * SLIDER_RANGE;
  const sliderValue = image ? ((zoom - minZoom) / (maxZoom - minZoom)) * 100 : 50;

  function confirm() {
    if (!image) return;
    const out = document.createElement("canvas");
    out.width = shape.output.width;
    out.height = shape.output.height;
    const ctx = out.getContext("2d");
    if (!ctx) return;
    const scale = shape.output.width / width;
    if (shape.round) {
      circle(ctx, out.width);
      ctx.clip();
    }
    ctx.drawImage(image, offset.x * scale, offset.y * scale, image.width * zoom * scale, image.height * zoom * scale);
    onConfirm(out.toDataURL(shape.mimeType, shape.quality));
  }

  const endDrag = () => setDrag(null);

  return (
    <Dialog
      open
      onClose={onCancel}
      size={shape.round ? "sm" : "md"}
      title={shape.title}
      description="Drag to move the image. Scroll or use the slider to zoom."
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button variant="primary" onClick={confirm} disabled={!image}>Save</Button>
        </>
      }
    >
      <div className="crop-stage">
        <canvas
          ref={canvasRef}
          className="crop-canvas"
          data-shape={shape.variant}
          width={width}
          height={height}
          data-dragging={drag ? true : undefined}
          onMouseDown={(e) => setDrag({ x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y })}
          onMouseMove={(e) => {
            if (drag) setOffset({ x: drag.ox + e.clientX - drag.x, y: drag.oy + e.clientY - drag.y });
          }}
          onMouseUp={endDrag}
          onMouseLeave={endDrag}
        />
      </div>
      <div className="crop-zoom">
        <ZoomOut aria-hidden="true" />
        <Slider
          className="crop-zoom-slider"
          aria-label="Zoom"
          min={0}
          max={100}
          value={sliderValue}
          onChange={(v) => {
            if (image) setZoom(minZoom + (maxZoom - minZoom) * (v / 100));
          }}
          formatValue={(v) => `${Math.round(v)}%`}
        />
        <ZoomIn aria-hidden="true" />
      </div>
    </Dialog>
  );
}
