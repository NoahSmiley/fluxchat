import { useEffect, useRef, useState } from "react";

interface CropShape {
  title: string;
  /** Modifier class on the modal: "avatar" or "banner". */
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
  title: "Crop Avatar",
  variant: "avatar",
  canvas: { width: 300, height: 300 },
  output: { width: 256, height: 256 },
  round: true,
  minZoom: "contain",
  mimeType: "image/png",
};

export const BANNER_CROP: CropShape = {
  title: "Crop Header",
  variant: "banner",
  canvas: { width: 400, height: 133 },
  output: { width: 900, height: 300 },
  round: false,
  minZoom: "cover",
  mimeType: "image/jpeg",
  quality: 0.85,
};

const BACKDROP = "#1a1a2e";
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
    const ctx = canvasRef.current?.getContext("2d");
    if (!image || !ctx) return;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = BACKDROP;
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, offset.x, offset.y, image.width * zoom, image.height * zoom);
    if (!shape.round) return;
    ctx.save();
    ctx.globalCompositeOperation = "destination-in";
    circle(ctx, width);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = "rgba(255,255,255,0.3)";
    ctx.lineWidth = 2;
    circle(ctx, width, 1);
    ctx.stroke();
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
    <div className="modal-overlay" onClick={onCancel}>
      <div className={`modal crop-modal ${shape.variant}`} onClick={(e) => e.stopPropagation()}>
        <h3>{shape.title}</h3>
        <div className="crop-canvas-container">
          <canvas
            ref={canvasRef}
            width={width}
            height={height}
            onMouseDown={(e) => setDrag({ x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y })}
            onMouseMove={(e) => {
              if (drag) setOffset({ x: drag.ox + e.clientX - drag.x, y: drag.oy + e.clientY - drag.y });
            }}
            onMouseUp={endDrag}
            onMouseLeave={endDrag}
            style={{ cursor: drag ? "grabbing" : "grab" }}
          />
        </div>
        <div className="crop-zoom-row">
          <span>Zoom</span>
          <input
            type="range"
            min="0"
            max="100"
            step="1"
            value={sliderValue}
            onChange={(e) => {
              if (image) setZoom(minZoom + (maxZoom - minZoom) * (parseFloat(e.target.value) / 100));
            }}
            className="settings-slider"
          />
        </div>
        <div className="modal-actions">
          <button className="btn-small" onClick={onCancel}>Cancel</button>
          <button className="btn-primary btn-small" onClick={confirm}>Save</button>
        </div>
      </div>
    </div>
  );
}
