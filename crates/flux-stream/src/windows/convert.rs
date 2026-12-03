//! Scaling and colour conversion on the GPU with the D3D11 video processor (fixed-function
//! hardware on every GPU): desktop BGRA (or NV12) in, NV12 (BT.709, limited range) or BGRA out,
//! any size, rotation for Desktop Duplication's rotated monitors, letterboxed when the aspect
//! differs.

use std::mem::ManuallyDrop;
use std::sync::Arc;

use windows::core::Interface;
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Direct3D11::{
    ID3D11Texture2D, ID3D11VideoContext1, ID3D11VideoProcessor, ID3D11VideoProcessorEnumerator,
    ID3D11VideoProcessorInputView, ID3D11VideoProcessorOutputView, D3D11_BIND_RENDER_TARGET,
    D3D11_BIND_SHADER_RESOURCE, D3D11_RESOURCE_MISC_FLAG, D3D11_TEX2D_VPIV, D3D11_TEX2D_VPOV,
    D3D11_VIDEO_COLOR, D3D11_VIDEO_COLOR_0, D3D11_VIDEO_COLOR_RGBA,
    D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE, D3D11_VIDEO_PROCESSOR_COLOR_SPACE,
    D3D11_VIDEO_PROCESSOR_CONTENT_DESC, D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT,
    D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT, D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC,
    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0, D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC,
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0, D3D11_VIDEO_PROCESSOR_ROTATION,
    D3D11_VIDEO_PROCESSOR_ROTATION_180, D3D11_VIDEO_PROCESSOR_ROTATION_270,
    D3D11_VIDEO_PROCESSOR_ROTATION_90, D3D11_VIDEO_PROCESSOR_ROTATION_IDENTITY,
    D3D11_VIDEO_PROCESSOR_STREAM, D3D11_VIDEO_USAGE_OPTIMAL_SPEED, D3D11_VPIV_DIMENSION_TEXTURE2D,
    D3D11_VPOV_DIMENSION_TEXTURE2D,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709, DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
    DXGI_RATIONAL,
};

use super::device::{Ctx, Gpu};
use super::geometry::fit;
use super::texture::{create_texture, texture_desc, SurfaceFormat};
use crate::{Result, StreamError};

/// How the source must be turned to appear upright (Desktop Duplication hands rotated monitors
/// over in their native, unrotated scan-out orientation).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Rotation {
    Identity,
    Cw90,
    Cw180,
    Cw270,
}

impl Rotation {
    fn d3d(self) -> D3D11_VIDEO_PROCESSOR_ROTATION {
        match self {
            Rotation::Identity => D3D11_VIDEO_PROCESSOR_ROTATION_IDENTITY,
            Rotation::Cw90 => D3D11_VIDEO_PROCESSOR_ROTATION_90,
            Rotation::Cw180 => D3D11_VIDEO_PROCESSOR_ROTATION_180,
            Rotation::Cw270 => D3D11_VIDEO_PROCESSOR_ROTATION_270,
        }
    }

    fn swaps_axes(self) -> bool {
        matches!(self, Rotation::Cw90 | Rotation::Cw270)
    }
}

/// Views are cached per texture; capture and frame pools reuse a handful of textures.
const VIEW_CACHE: usize = 8;

pub(crate) struct Converter {
    gpu: Arc<Gpu>,
    enumerator: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    input_size: (u32, u32),
    output_size: (u32, u32),
    inputs: Vec<(ID3D11Texture2D, ID3D11VideoProcessorInputView)>,
    outputs: Vec<(ID3D11Texture2D, ID3D11VideoProcessorOutputView)>,
    /// For sources the video processor won't take directly: a GPU copy that it will.
    staging: Option<(ID3D11Texture2D, ID3D11VideoProcessorInputView)>,
}

impl Converter {
    /// A converter from `in_format` textures of `input` size into `output`-sized textures of
    /// `out_format`.
    pub(crate) fn new(
        gpu: &Arc<Gpu>,
        input: (u32, u32),
        in_format: SurfaceFormat,
        output: (u32, u32),
        out_format: SurfaceFormat,
        fps: u32,
    ) -> Result<Self> {
        let rate = DXGI_RATIONAL {
            Numerator: fps.max(1),
            Denominator: 1,
        };
        let desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
            InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            InputFrameRate: rate,
            InputWidth: input.0,
            InputHeight: input.1,
            OutputFrameRate: rate,
            OutputWidth: output.0,
            OutputHeight: output.1,
            Usage: D3D11_VIDEO_USAGE_OPTIMAL_SPEED,
        };
        // SAFETY: valid descriptor; the returned interfaces are owned smart pointers.
        let (enumerator, processor) = unsafe {
            let enumerator = gpu
                .video_device
                .CreateVideoProcessorEnumerator(&desc)
                .ctx("CreateVideoProcessorEnumerator")?;
            let input_ok = enumerator
                .CheckVideoProcessorFormat(in_format.dxgi())
                .unwrap_or(0)
                & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT.0 as u32
                != 0;
            let output_ok = enumerator
                .CheckVideoProcessorFormat(out_format.dxgi())
                .unwrap_or(0)
                & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT.0 as u32
                != 0;
            if !input_ok || !output_ok {
                return Err(StreamError::Platform(format!(
                    "the GPU's video processor can't convert {in_format:?} to {out_format:?}"
                )));
            }
            let processor = gpu
                .video_device
                .CreateVideoProcessor(&enumerator, 0)
                .ctx("CreateVideoProcessor")?;
            (enumerator, processor)
        };

        let vctx = &gpu.video_context;
        // The video context is shared with other threads' converters: hold the device lock.
        let _lock = gpu.lock();
        // SAFETY: state setters on the processor we just created; arguments are valid locals.
        unsafe {
            vctx.VideoProcessorSetStreamFrameFormat(
                &processor,
                0,
                D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            );
            // No driver "enhancements" (denoise, edge enhancement): pixels as captured.
            vctx.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
            let black = D3D11_VIDEO_COLOR {
                Anonymous: D3D11_VIDEO_COLOR_0 {
                    RGBA: D3D11_VIDEO_COLOR_RGBA {
                        R: 0.0,
                        G: 0.0,
                        B: 0.0,
                        A: 1.0,
                    },
                },
            };
            vctx.VideoProcessorSetOutputBackgroundColor(&processor, false, &black);
            let space = |f: SurfaceFormat| {
                if f == SurfaceFormat::Nv12 {
                    DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709
                } else {
                    DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709
                }
            };
            if let Ok(vctx1) = vctx.cast::<ID3D11VideoContext1>() {
                vctx1.VideoProcessorSetStreamColorSpace1(&processor, 0, space(in_format));
                vctx1.VideoProcessorSetOutputColorSpace1(&processor, space(out_format));
            } else {
                // Pre-Windows 10 runtime: the legacy bitfield. Bits: Usage(0) RGB_Range(1, 0 =
                // full) YCbCr_Matrix(2, 1 = BT.709) YCbCr_xvYCC(3) Nominal_Range(4-5, 1 = 16-235).
                let legacy = |f: SurfaceFormat| D3D11_VIDEO_PROCESSOR_COLOR_SPACE {
                    _bitfield: if f == SurfaceFormat::Nv12 {
                        0b01_0100
                    } else {
                        0b00_0100
                    },
                };
                let input = legacy(in_format);
                let output = legacy(out_format);
                vctx.VideoProcessorSetStreamColorSpace(&processor, 0, &input);
                vctx.VideoProcessorSetOutputColorSpace(&processor, &output);
            }
        }

        Ok(Self {
            gpu: gpu.clone(),
            enumerator,
            processor,
            input_size: input,
            output_size: output,
            inputs: Vec::new(),
            outputs: Vec::new(),
            staging: None,
        })
    }

    pub(crate) fn input_size(&self) -> (u32, u32) {
        self.input_size
    }

    /// Draws `content` (a rectangle of `src`) into `dst`, rotated upright, fitted with black
    /// bars, converted to `dst`'s format. Queued on the GPU; returns without waiting.
    pub(crate) fn run(
        &mut self,
        src: &ID3D11Texture2D,
        content: RECT,
        rotation: Rotation,
        dst: &ID3D11Texture2D,
    ) -> Result<()> {
        let input = self.input_view(src)?;
        let output = self.output_view(dst)?;
        let (cw, ch) = (
            (content.right - content.left).max(1) as u32,
            (content.bottom - content.top).max(1) as u32,
        );
        let upright = if rotation.swaps_axes() {
            (ch, cw)
        } else {
            (cw, ch)
        };
        let (l, t, r, b) = fit(upright, self.output_size);
        let dest = RECT {
            left: l as i32,
            top: t as i32,
            right: r as i32,
            bottom: b as i32,
        };
        let full = RECT {
            left: 0,
            top: 0,
            right: self.output_size.0 as i32,
            bottom: self.output_size.1 as i32,
        };

        let vctx = &self.gpu.video_context;
        let _lock = self.gpu.lock();
        // SAFETY: the processor and views are live and belong to the shared device; the stream
        // struct's extra view reference is released right after the call.
        unsafe {
            vctx.VideoProcessorSetStreamSourceRect(&self.processor, 0, true, Some(&content));
            vctx.VideoProcessorSetStreamDestRect(&self.processor, 0, true, Some(&dest));
            vctx.VideoProcessorSetOutputTargetRect(&self.processor, true, Some(&full));
            vctx.VideoProcessorSetStreamRotation(
                &self.processor,
                0,
                rotation != Rotation::Identity,
                rotation.d3d(),
            );
            let stream = D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: true.into(),
                pInputSurface: ManuallyDrop::new(Some(input)),
                ..Default::default()
            };
            let result =
                vctx.VideoProcessorBlt(&self.processor, &output, 0, std::slice::from_ref(&stream));
            drop(ManuallyDrop::into_inner(stream.pInputSurface));
            result.ctx("VideoProcessorBlt")
        }
    }

    fn input_view(&mut self, src: &ID3D11Texture2D) -> Result<ID3D11VideoProcessorInputView> {
        if let Some((_, view)) = self.inputs.iter().find(|(t, _)| t.as_raw() == src.as_raw()) {
            return Ok(view.clone());
        }
        let desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
            FourCC: 0,
            ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
            Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                Texture2D: D3D11_TEX2D_VPIV {
                    MipSlice: 0,
                    ArraySlice: 0,
                },
            },
        };
        let mut view = None;
        // SAFETY: valid texture, enumerator, descriptor and out-pointer.
        let made = unsafe {
            self.gpu.video_device.CreateVideoProcessorInputView(
                src,
                &self.enumerator,
                &desc,
                Some(&mut view),
            )
        };
        match (made, view) {
            (Ok(()), Some(view)) => {
                if self.inputs.len() >= VIEW_CACHE {
                    self.inputs.remove(0);
                }
                self.inputs.push((src.clone(), view.clone()));
                Ok(view)
            }
            // Some drivers refuse views on textures they didn't create with the right bind
            // flags. Copy (GPU to GPU) into one that is accepted.
            _ => self.staged_view(src),
        }
    }

    fn staged_view(&mut self, src: &ID3D11Texture2D) -> Result<ID3D11VideoProcessorInputView> {
        let sdesc = texture_desc(src);
        let fits = self.staging.as_ref().is_some_and(|(t, _)| {
            let d = texture_desc(t);
            d.Width == sdesc.Width && d.Height == sdesc.Height && d.Format == sdesc.Format
        });
        if !fits {
            let texture = create_texture(
                &self.gpu,
                (sdesc.Width, sdesc.Height),
                sdesc.Format,
                D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE,
                D3D11_RESOURCE_MISC_FLAG(0),
            )?;
            let desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                FourCC: 0,
                ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                    Texture2D: D3D11_TEX2D_VPIV {
                        MipSlice: 0,
                        ArraySlice: 0,
                    },
                },
            };
            let mut view = None;
            // SAFETY: valid texture, enumerator, descriptor and out-pointer.
            unsafe {
                self.gpu.video_device.CreateVideoProcessorInputView(
                    &texture,
                    &self.enumerator,
                    &desc,
                    Some(&mut view),
                )
            }
            .ctx("CreateVideoProcessorInputView")?;
            let view =
                view.ok_or_else(|| StreamError::Platform("no video processor input view".into()))?;
            self.staging = Some((texture, view));
        }
        let (texture, view) = self.staging.as_ref().expect("staging set above");
        // SAFETY: same size and format, both on the shared device.
        unsafe { self.gpu.context.CopyResource(texture, src) };
        Ok(view.clone())
    }

    fn output_view(&mut self, dst: &ID3D11Texture2D) -> Result<ID3D11VideoProcessorOutputView> {
        if let Some((_, view)) = self
            .outputs
            .iter()
            .find(|(t, _)| t.as_raw() == dst.as_raw())
        {
            return Ok(view.clone());
        }
        let desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
            ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
            Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 },
            },
        };
        let mut view = None;
        // SAFETY: valid texture (render-target bound), enumerator, descriptor and out-pointer.
        unsafe {
            self.gpu.video_device.CreateVideoProcessorOutputView(
                dst,
                &self.enumerator,
                &desc,
                Some(&mut view),
            )
        }
        .ctx("CreateVideoProcessorOutputView")?;
        let view =
            view.ok_or_else(|| StreamError::Platform("no video processor output view".into()))?;
        if self.outputs.len() >= VIEW_CACHE {
            self.outputs.remove(0);
        }
        self.outputs.push((dst.clone(), view.clone()));
        Ok(view)
    }
}
