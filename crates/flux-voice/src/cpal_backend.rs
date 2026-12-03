//! Real devices through cpal (CoreAudio, WASAPI, PipeWire/PulseAudio/ALSA).
//!
//! Streams take the device's preferred format (cpal prefers 48 kHz) and a
//! 10 ms buffer where the device allows it (the output is rendered just
//! ahead of each callback by the playout thread); the pipeline resamples
//! whatever rate the device runs at. Device ids are cpal's stable `DeviceId` strings,
//! which survive restarts, so the UI can persist them.

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{
    BufferSize, Device, ErrorKind, FromSample, SampleFormat, SizedSample, StreamConfig,
    SupportedBufferSize, SupportedStreamConfig, I24, U24,
};

use crate::backend::{
    ActiveStream, AudioBackend, AudioError, DeviceInfo, DeviceList, FaultCallback, InputHandler,
    OpenStream, OutputHandler, StreamFault, StreamFormat,
};

/// Preferred device buffer: 10 ms at 48 kHz.
const PREFERRED_BUFFER_FRAMES: u32 = 480;

#[derive(Default)]
pub struct CpalBackend;

impl CpalBackend {
    pub fn new() -> Self {
        Self
    }
}

fn device_id(d: &Device) -> Option<String> {
    d.id().ok().map(|id| id.to_string())
}

fn device_name(d: &Device) -> String {
    d.description()
        .map(|desc| desc.name().to_string())
        .unwrap_or_else(|_| device_id(d).unwrap_or_else(|| "Unknown device".into()))
}

fn list(devices: impl Iterator<Item = Device>, default: Option<String>) -> Vec<DeviceInfo> {
    let mut out: Vec<DeviceInfo> = devices
        .filter_map(|d| {
            let id = device_id(&d)?;
            Some(DeviceInfo {
                is_default: default.as_deref() == Some(id.as_str()),
                name: device_name(&d),
                id,
            })
        })
        .collect();
    out.dedup_by(|a, b| a.id == b.id);
    out
}

fn find(host: &cpal::Host, id: &str) -> Option<Device> {
    let parsed = id.parse::<cpal::DeviceId>().ok()?;
    host.device_by_id(&parsed)
}

fn backend_err(e: cpal::Error) -> AudioError {
    AudioError::Backend(e.to_string())
}

fn fault(e: &cpal::Error) -> StreamFault {
    match e.kind() {
        ErrorKind::DeviceNotAvailable => StreamFault::DeviceLost,
        ErrorKind::StreamInvalidated => StreamFault::Invalidated,
        ErrorKind::Xrun => StreamFault::Xrun,
        _ => StreamFault::Other(e.to_string()),
    }
}

fn buffer_size(supported: &SupportedStreamConfig) -> BufferSize {
    match supported.buffer_size() {
        SupportedBufferSize::Range { min, max } => {
            let rate_scaled =
                (PREFERRED_BUFFER_FRAMES as u64 * supported.sample_rate() as u64 / 48_000) as u32;
            BufferSize::Fixed(rate_scaled.clamp(*min, *max))
        }
        SupportedBufferSize::Unknown => BufferSize::Default,
    }
}

impl ActiveStream for cpal::Stream {
    fn play(&self) -> Result<(), AudioError> {
        StreamTrait::play(self).map_err(backend_err)
    }
}

fn build_input<T>(
    device: &Device,
    config: StreamConfig,
    mut handler: InputHandler,
    on_fault: FaultCallback,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    device.build_input_stream::<T, _, _>(
        config,
        move |data: &[T], info: &cpal::InputCallbackInfo| {
            let ts = info.timestamp();
            let latency = ts.callback.duration_since(ts.capture).as_micros() as u32;
            handler.push(data, f32::from_sample_, Some(latency));
        },
        move |e| on_fault(fault(&e)),
        None,
    )
}

fn build_output<T>(
    device: &Device,
    config: StreamConfig,
    mut handler: OutputHandler,
    on_fault: FaultCallback,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample + FromSample<f32>,
{
    device.build_output_stream::<T, _, _>(
        config,
        move |data: &mut [T], info: &cpal::OutputCallbackInfo| {
            let ts = info.timestamp();
            let latency = ts.playback.duration_since(ts.callback).as_micros() as u32;
            handler.render(data, T::from_sample_, Some(latency));
        },
        move |e| on_fault(fault(&e)),
        None,
    )
}

macro_rules! dispatch {
    ($format:expr, $build:ident, $($args:expr),*) => {
        match $format {
            SampleFormat::F32 => $build::<f32>($($args),*),
            SampleFormat::F64 => $build::<f64>($($args),*),
            SampleFormat::I16 => $build::<i16>($($args),*),
            SampleFormat::I24 => $build::<I24>($($args),*),
            SampleFormat::I32 => $build::<i32>($($args),*),
            SampleFormat::U8 => $build::<u8>($($args),*),
            SampleFormat::U16 => $build::<u16>($($args),*),
            SampleFormat::U24 => $build::<U24>($($args),*),
            SampleFormat::U32 => $build::<u32>($($args),*),
            other => {
                log::warn!("unsupported device sample format {other}");
                Err(cpal::Error::from(ErrorKind::UnsupportedConfig))
            }
        }
    };
}

impl AudioBackend for CpalBackend {
    fn name(&self) -> &'static str {
        "cpal"
    }

    fn devices(&self) -> DeviceList {
        let host = cpal::default_host();
        let default_in = host.default_input_device().as_ref().and_then(device_id);
        let default_out = host.default_output_device().as_ref().and_then(device_id);
        DeviceList {
            inputs: host
                .input_devices()
                .map(|it| list(it, default_in))
                .unwrap_or_default(),
            outputs: host
                .output_devices()
                .map(|it| list(it, default_out))
                .unwrap_or_default(),
        }
    }

    fn open_input(
        &self,
        device: Option<&str>,
        make: &mut dyn FnMut(&StreamFormat) -> InputHandler,
        on_fault: FaultCallback,
    ) -> Result<OpenStream, AudioError> {
        let host = cpal::default_host();
        let dev = match device {
            Some(id) => find(&host, id).ok_or(AudioError::NoDevice("input"))?,
            None => host
                .default_input_device()
                .ok_or(AudioError::NoDevice("input"))?,
        };
        let supported = dev.default_input_config().map_err(backend_err)?;
        let buffer = buffer_size(&supported);
        let format = StreamFormat {
            device_id: device_id(&dev).unwrap_or_default(),
            device_name: device_name(&dev),
            sample_rate: supported.sample_rate(),
            channels: supported.channels(),
            buffer_frames: match buffer {
                BufferSize::Fixed(n) => Some(n),
                BufferSize::Default => None,
            },
        };
        let mut format = format;
        let mut config = StreamConfig {
            channels: supported.channels(),
            sample_rate: supported.sample_rate(),
            buffer_size: buffer,
        };
        // Some drivers refuse a fixed buffer they advertised; fall back to
        // the device's own size rather than failing.
        let mut attempt = |config: StreamConfig, format: &StreamFormat| {
            let handler = make(format);
            let on_fault = on_fault.clone();
            dispatch!(
                supported.sample_format(),
                build_input,
                &dev,
                config,
                handler,
                on_fault
            )
            .map_err(|e| (e.kind(), backend_err(e)))
        };
        let stream = match attempt(config, &format) {
            Ok(s) => s,
            Err((ErrorKind::UnsupportedConfig | ErrorKind::InvalidInput, _))
                if config.buffer_size != BufferSize::Default =>
            {
                config.buffer_size = BufferSize::Default;
                format.buffer_frames = None;
                attempt(config, &format).map_err(|(_, e)| e)?
            }
            Err((_, e)) => return Err(e),
        };
        Ok(OpenStream {
            format,
            stream: Box::new(stream),
            keep_alive: None,
        })
    }

    fn open_output(
        &self,
        device: Option<&str>,
        make: &mut dyn FnMut(&StreamFormat) -> OutputHandler,
        on_fault: FaultCallback,
    ) -> Result<OpenStream, AudioError> {
        let host = cpal::default_host();
        let dev = match device {
            Some(id) => find(&host, id).ok_or(AudioError::NoDevice("output"))?,
            None => host
                .default_output_device()
                .ok_or(AudioError::NoDevice("output"))?,
        };
        let supported = dev.default_output_config().map_err(backend_err)?;
        let buffer = buffer_size(&supported);
        let format = StreamFormat {
            device_id: device_id(&dev).unwrap_or_default(),
            device_name: device_name(&dev),
            sample_rate: supported.sample_rate(),
            channels: supported.channels(),
            buffer_frames: match buffer {
                BufferSize::Fixed(n) => Some(n),
                BufferSize::Default => None,
            },
        };
        let mut format = format;
        let mut config = StreamConfig {
            channels: supported.channels(),
            sample_rate: supported.sample_rate(),
            buffer_size: buffer,
        };
        // Some drivers refuse a fixed buffer they advertised; fall back to
        // the device's own size rather than failing.
        let mut attempt = |config: StreamConfig, format: &StreamFormat| {
            let handler = make(format);
            let on_fault = on_fault.clone();
            dispatch!(
                supported.sample_format(),
                build_output,
                &dev,
                config,
                handler,
                on_fault
            )
            .map_err(|e| (e.kind(), backend_err(e)))
        };
        let stream = match attempt(config, &format) {
            Ok(s) => s,
            Err((ErrorKind::UnsupportedConfig | ErrorKind::InvalidInput, _))
                if config.buffer_size != BufferSize::Default =>
            {
                config.buffer_size = BufferSize::Default;
                format.buffer_frames = None;
                attempt(config, &format).map_err(|(_, e)| e)?
            }
            Err((_, e)) => return Err(e),
        };
        Ok(OpenStream {
            format,
            stream: Box::new(stream),
            keep_alive: None,
        })
    }
}
