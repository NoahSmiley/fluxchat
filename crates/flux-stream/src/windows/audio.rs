//! Stream audio with WASAPI process loopback (Windows 10 2004+): for a display, everything
//! playing except Flux's own process tree (so voice chat never goes out with the stream); for a
//! window, only that window's process tree. Delivered as 48 kHz interleaved stereo f32 with
//! timestamps on the crate's clock. Older Windows falls back to the whole system mix, noted in
//! the capture's stats.

use std::mem::{size_of, ManuallyDrop};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

use windows::core::{implement, Interface, Ref, HRESULT};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Media::Audio::{
    eConsole, eRender, ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
    IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
    IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
    AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMFLAGS_LOOPBACK,
    AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, AUDIOCLIENT_ACTIVATION_PARAMS,
    AUDIOCLIENT_ACTIVATION_PARAMS_0, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
    AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS, PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
    WAVEFORMATEX, WAVEFORMATEXTENSIBLE, WAVEFORMATEXTENSIBLE_0,
};
use windows::Win32::Media::KernelStreaming::{
    KSDATAFORMAT_SUBTYPE_PCM, SPEAKER_FRONT_LEFT, SPEAKER_FRONT_RIGHT, WAVE_FORMAT_EXTENSIBLE,
};
use windows::Win32::Media::Multimedia::KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{CoCreateInstance, BLOB, CLSCTX_ALL};
use windows::Win32::System::Threading::{CreateEventW, GetCurrentProcessId, WaitForSingleObject};
use windows::Win32::System::Variant::VT_BLOB;

use super::clock;
use super::device::Ctx;
use super::thread::{Com, Mmcss};
use crate::{now_us, AudioChunk, AudioSink, CaptureStats, Result, StreamError};

const RATE: u32 = 48_000;
const CHANNELS: u16 = 2;
/// WASAPI buffer: 20 ms (in 100 ns units).
const BUFFER_HNS: i64 = 200_000;

pub(crate) struct AudioCapture {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl AudioCapture {
    pub(crate) fn stop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for AudioCapture {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Starts the audio thread. `window_pid`: capture only that process tree (a window share);
/// `None`: everything except Flux (a display share).
pub(crate) fn start(
    window_pid: Option<u32>,
    sink: AudioSink,
    stats: Arc<Mutex<CaptureStats>>,
) -> Result<AudioCapture> {
    let stop = Arc::new(AtomicBool::new(false));
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<()>>();
    let thread_stop = stop.clone();
    let thread = std::thread::Builder::new()
        .name("flux-capture-audio".into())
        .spawn(move || {
            let _com = Com::init();
            let _mmcss = Mmcss::join("Audio");
            let stream = match Stream::open(window_pid) {
                Ok(s) => s,
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                    return;
                }
            };
            note(&stats, stream.note.clone());
            let _ = ready_tx.send(Ok(()));
            stream.run(sink, &thread_stop, &stats, window_pid);
        })
        .map_err(|e| StreamError::Platform(format!("audio thread: {e}")))?;
    match ready_rx.recv() {
        Ok(Ok(())) => Ok(AudioCapture {
            stop,
            thread: Some(thread),
        }),
        Ok(Err(e)) => {
            let _ = thread.join();
            Err(e)
        }
        Err(_) => Err(StreamError::Platform(
            "audio thread exited during setup".into(),
        )),
    }
}

fn note(stats: &Mutex<CaptureStats>, line: String) {
    let mut s = stats.lock().unwrap_or_else(PoisonError::into_inner);
    if !s.notes.contains(&line) {
        s.notes.push(line);
    }
}

#[derive(Clone, Copy, PartialEq)]
enum SampleFormat {
    F32,
    I16,
}

struct Stream {
    client: IAudioClient,
    capture: IAudioCaptureClient,
    event: HANDLE,
    format: SampleFormat,
    /// System loopback may not signal its event (older Windows): poll as well.
    poll: Duration,
    note: String,
}

impl Stream {
    fn open(window_pid: Option<u32>) -> Result<Self> {
        // SAFETY: GetCurrentProcessId has no preconditions.
        let own = unsafe { GetCurrentProcessId() };
        // A window: only its process tree, else (activation refused) everything but Flux.
        // A display: everything but Flux.
        let mut attempts = Vec::new();
        if let Some(pid) = window_pid {
            attempts.push((pid, true));
        }
        attempts.push((own, false));
        let mut errors = Vec::new();
        for (pid, include) in attempts {
            match Self::with_client(
                || activate_process_loopback(pid, include),
                Duration::from_millis(100),
            ) {
                Ok(mut s) => {
                    s.note = if include {
                        "audio: the shared window's app only (process loopback)".into()
                    } else {
                        "audio: everything playing except Flux (process loopback)".into()
                    };
                    return Ok(s);
                }
                Err(e) => errors.push(format!("process loopback: {e}")),
            }
        }
        // Before Windows 10 2004 there is no process loopback: the system mix, Flux included.
        let mut s = Self::with_client(system_loopback, Duration::from_millis(10)).map_err(|e| {
            errors.push(format!("system loopback: {e}"));
            StreamError::Platform(errors.join("; "))
        })?;
        s.note = "audio: the whole system mix, Flux's own audio included (process loopback needs Windows 10 2004)"
            .into();
        Ok(s)
    }

    /// Initialises a client from `make` for 48 kHz stereo: 32-bit float, or 16-bit PCM (on a
    /// fresh client) where float is refused.
    fn with_client(make: impl Fn() -> Result<IAudioClient>, poll: Duration) -> Result<Self> {
        let flags = AUDCLNT_STREAMFLAGS_LOOPBACK
            | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
            | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
            | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        let mut last = None;
        for format in [SampleFormat::F32, SampleFormat::I16] {
            let client = make()?;
            let wave = wave_format(format);
            // SAFETY: the format struct outlives the call; the client is fresh.
            match unsafe {
                client.Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    flags,
                    BUFFER_HNS,
                    0,
                    &wave.Format,
                    None,
                )
            } {
                Ok(()) => {
                    // SAFETY: an auto-reset event owned by the stream and closed in Drop.
                    let event =
                        unsafe { CreateEventW(None, false, false, None) }.ctx("CreateEventW")?;
                    // SAFETY: plain calls on the initialised client; on failure the event is
                    // closed before returning.
                    let capture = unsafe {
                        client
                            .SetEventHandle(event)
                            .and_then(|()| client.GetService::<IAudioCaptureClient>())
                            .inspect_err(|_| {
                                let _ = CloseHandle(event);
                            })
                    }
                    .ctx("IAudioCaptureClient")?;
                    return Ok(Self {
                        client,
                        capture,
                        event,
                        format,
                        poll,
                        note: String::new(),
                    });
                }
                Err(e) => last = Some(e),
            }
        }
        Err(StreamError::Platform(format!(
            "IAudioClient::Initialize: {}",
            last.map_or_else(String::new, |e| e.to_string())
        )))
    }

    fn run(
        self,
        mut sink: AudioSink,
        stop: &AtomicBool,
        stats: &Mutex<CaptureStats>,
        window_pid: Option<u32>,
    ) {
        let mut stream = self;
        // SAFETY: starts the initialised client.
        if let Err(e) = unsafe { stream.client.Start() } {
            note(stats, format!("audio: start failed ({e})"));
            return;
        }
        while !stop.load(Ordering::SeqCst) {
            // Woken by the event, or by the poll interval (system loopback on older Windows may
            // never signal). SAFETY: the event handle is live for the stream's lifetime.
            let _ = unsafe { WaitForSingleObject(stream.event, stream.poll.as_millis() as u32) };
            match stream.drain(&mut sink, stats) {
                Ok(()) => {}
                Err(e) => {
                    // Device change or the audio service restarting: reopen and carry on.
                    note(stats, format!("audio: reopened after an error ({e})"));
                    std::thread::sleep(Duration::from_millis(200));
                    match Stream::open(window_pid) {
                        Ok(s) => {
                            // SAFETY: starts the freshly initialised client.
                            if unsafe { s.client.Start() }.is_ok() {
                                stream = s;
                            }
                        }
                        Err(e) => note(stats, format!("audio: reopen failed ({e})")),
                    }
                }
            }
        }
    }

    fn drain(
        &self,
        sink: &mut AudioSink,
        stats: &Mutex<CaptureStats>,
    ) -> windows::core::Result<()> {
        loop {
            // SAFETY: plain query on the started capture client.
            let packet = unsafe { self.capture.GetNextPacketSize()? };
            if packet == 0 {
                return Ok(());
            }
            let mut data = std::ptr::null_mut();
            let mut frames = 0u32;
            let mut flags = 0u32;
            let mut qpc = 0u64;
            // SAFETY: valid out-pointers; the buffer is read before ReleaseBuffer.
            unsafe {
                self.capture
                    .GetBuffer(&mut data, &mut frames, &mut flags, None, Some(&mut qpc))?
            };
            let n = frames as usize * CHANNELS as usize;
            let samples = if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null() {
                vec![0.0f32; n]
            } else {
                match self.format {
                    // SAFETY: WASAPI hands `frames` frames of the negotiated format at `data`,
                    // suitably aligned, valid until ReleaseBuffer.
                    SampleFormat::F32 => {
                        unsafe { std::slice::from_raw_parts(data as *const f32, n) }.to_vec()
                    }
                    SampleFormat::I16 => {
                        unsafe { std::slice::from_raw_parts(data as *const i16, n) }
                            .iter()
                            .map(|&s| f32::from(s) / 32_768.0)
                            .collect()
                    }
                }
            };
            // SAFETY: releases exactly what GetBuffer returned.
            unsafe { self.capture.ReleaseBuffer(frames)? };
            let timestamp_us = if qpc != 0 {
                clock::qpc_100ns_to_us(qpc as i64)
            } else {
                now_us() - i64::from(frames) * 1_000_000 / i64::from(RATE)
            };
            stats
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .audio_chunks += 1;
            sink(AudioChunk {
                timestamp_us,
                samples,
            });
        }
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        // SAFETY: stopping an initialised client is harmless if it never started; the event
        // handle is ours and closed exactly once.
        unsafe {
            let _ = self.client.Stop();
            let _ = CloseHandle(self.event);
        }
    }
}

fn wave_format(format: SampleFormat) -> WAVEFORMATEXTENSIBLE {
    let bits: u16 = if format == SampleFormat::F32 { 32 } else { 16 };
    let block = CHANNELS * bits / 8;
    WAVEFORMATEXTENSIBLE {
        Format: WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_EXTENSIBLE as u16,
            nChannels: CHANNELS,
            nSamplesPerSec: RATE,
            nAvgBytesPerSec: RATE * u32::from(block),
            nBlockAlign: block,
            wBitsPerSample: bits,
            cbSize: (size_of::<WAVEFORMATEXTENSIBLE>() - size_of::<WAVEFORMATEX>()) as u16,
        },
        Samples: WAVEFORMATEXTENSIBLE_0 {
            wValidBitsPerSample: bits,
        },
        dwChannelMask: SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT,
        SubFormat: if format == SampleFormat::F32 {
            KSDATAFORMAT_SUBTYPE_IEEE_FLOAT
        } else {
            KSDATAFORMAT_SUBTYPE_PCM
        },
    }
}

/// Signals when ActivateAudioInterfaceAsync completes. Agile (the `implement` default), as the
/// API requires of its completion handler. It also owns the activation request, so the
/// parameters stay valid for as long as the asynchronous activation holds the handler, even if
/// we stop waiting for it.
#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Activated {
    done: Arc<(Mutex<bool>, Condvar)>,
    _request: Box<ActivationRequest>,
}

/// The process loopback parameters and the VT_BLOB PROPVARIANT pointing at them, together on
/// the heap (the blob points into the same allocation, which never moves).
struct ActivationRequest {
    params: AUDIOCLIENT_ACTIVATION_PARAMS,
    /// Never dropped: the windows crate's PROPVARIANT clears itself on drop, and clearing a
    /// VT_BLOB frees `pBlobData` with CoTaskMemFree. Ours points into this Box, so that was a
    /// heap corruption (0xC0000374) when the handler was released.
    prop: ManuallyDrop<PROPVARIANT>,
}

impl IActivateAudioInterfaceCompletionHandler_Impl for Activated_Impl {
    fn ActivateCompleted(
        &self,
        _op: Ref<IActivateAudioInterfaceAsyncOperation>,
    ) -> windows::core::Result<()> {
        let (done, cv) = &*self.done;
        *done.lock().unwrap_or_else(PoisonError::into_inner) = true;
        cv.notify_all();
        Ok(())
    }
}

fn activate_process_loopback(pid: u32, include: bool) -> Result<IAudioClient> {
    let mut request = Box::new(ActivationRequest {
        params: AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: pid,
                    ProcessLoopbackMode: if include {
                        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
                    } else {
                        PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
                    },
                },
            },
        },
        prop: ManuallyDrop::new(PROPVARIANT::default()),
    });
    let params_ptr = &mut request.params as *mut AUDIOCLIENT_ACTIVATION_PARAMS as *mut u8;
    // SAFETY: fills the VT_BLOB arm of a zeroed PROPVARIANT. The blob points at `params` in the
    // same heap allocation, owned by the handler below for as long as the activation can read
    // it. The PROPVARIANT is never dropped, so nothing tries to free the borrowed blob.
    unsafe {
        let inner = &mut *request.prop.Anonymous.Anonymous;
        inner.vt = VT_BLOB;
        inner.Anonymous.blob = BLOB {
            cbSize: size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
            pBlobData: params_ptr,
        };
    }
    let prop_ptr: *const PROPVARIANT = &*request.prop;
    let state = Arc::new((Mutex::new(false), Condvar::new()));
    let handler: IActivateAudioInterfaceCompletionHandler = Activated {
        done: state.clone(),
        _request: request,
    }
    .into();
    // SAFETY: valid device path, IID and handler; `prop_ptr` points into the boxed request now
    // owned by the handler (moving the Box didn't move its contents), which the activation keeps
    // alive until it completes.
    let op = unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(prop_ptr),
            &handler,
        )
    }
    .ctx("ActivateAudioInterfaceAsync (process loopback)")?;
    {
        let (done, cv) = &*state;
        let guard = done.lock().unwrap_or_else(PoisonError::into_inner);
        let (guard, timeout) = cv
            .wait_timeout_while(guard, Duration::from_secs(5), |d| !*d)
            .unwrap_or_else(PoisonError::into_inner);
        if timeout.timed_out() && !*guard {
            return Err(StreamError::Platform(
                "process loopback activation timed out".into(),
            ));
        }
    }
    let mut hr = HRESULT(0);
    let mut unknown = None;
    // SAFETY: valid out-pointers; the operation has completed.
    unsafe { op.GetActivateResult(&mut hr, &mut unknown) }.ctx("GetActivateResult")?;
    hr.ok().ctx("process loopback activation")?;
    unknown
        .ok_or_else(|| StreamError::Platform("process loopback returned no client".into()))?
        .cast::<IAudioClient>()
        .ctx("IAudioClient")
}

fn system_loopback() -> Result<IAudioClient> {
    // SAFETY: standard COM creation and activation with valid arguments.
    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ctx("MMDeviceEnumerator")?;
        let device = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .ctx("default render device")?;
        device
            .Activate::<IAudioClient>(CLSCTX_ALL, None)
            .ctx("IMMDevice::Activate")
    }
}
