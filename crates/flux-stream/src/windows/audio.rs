//! Stream audio with WASAPI process loopback (Windows 10 2004+): for a display, everything
//! playing except Flux's own process tree (so voice chat never goes out with the stream); for a
//! window, only that window's process tree. Delivered as 48 kHz interleaved stereo f32 with
//! timestamps on the crate's clock.

use std::mem::{size_of, ManuallyDrop};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

use windows::core::{implement, Interface, Ref, HRESULT};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Media::Audio::{
    ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
    IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
    IAudioCaptureClient, IAudioClient, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
    AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
    AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0,
    AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
    WAVEFORMATEX, WAVEFORMATEXTENSIBLE, WAVEFORMATEXTENSIBLE_0,
};
use windows::Win32::Media::KernelStreaming::{
    SPEAKER_FRONT_LEFT, SPEAKER_FRONT_RIGHT, WAVE_FORMAT_EXTENSIBLE,
};
use windows::Win32::Media::Multimedia::KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::BLOB;
use windows::Win32::System::Threading::{CreateEventW, GetCurrentProcessId, WaitForSingleObject};
use windows::Win32::System::Variant::VT_BLOB;

use super::device::Ctx;
use super::thread::start_thread;
use crate::{clock, now_us, AudioChunk, AudioSink, Result, StreamError};

const RATE: u32 = 48_000;
const CHANNELS: u16 = 2;
/// WASAPI buffer: 20 ms (in 100 ns units).
const BUFFER_HNS: i64 = 200_000;
/// The audio thread wakes at least this often (ms) to see whether it should stop.
const WAIT_MS: u32 = 100;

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
pub(crate) fn start(window_pid: Option<u32>, sink: AudioSink) -> Result<AudioCapture> {
    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = stop.clone();
    let (thread, ()) = start_thread(
        "flux-capture-audio",
        "audio",
        "Audio",
        move || Ok((Stream::open(window_pid)?, ())),
        move |stream: Stream| stream.run(sink, &thread_stop, window_pid),
    )?;
    Ok(AudioCapture {
        stop,
        thread: Some(thread),
    })
}

struct Stream {
    client: IAudioClient,
    capture: IAudioCaptureClient,
    event: HANDLE,
}

impl Stream {
    fn open(window_pid: Option<u32>) -> Result<Self> {
        // SAFETY: GetCurrentProcessId has no preconditions.
        let own = unsafe { GetCurrentProcessId() };
        // A window: only its process tree, else (activation refused) everything but Flux.
        // A display: everything but Flux.
        let attempts = window_pid.map(|pid| (pid, true)).into_iter();
        let mut errors = Vec::new();
        for (pid, include) in attempts.chain([(own, false)]) {
            match activate_process_loopback(pid, include).and_then(Self::with_client) {
                Ok(s) => return Ok(s),
                Err(e) => errors.push(format!("process loopback: {e}")),
            }
        }
        Err(StreamError::Platform(errors.join("; ")))
    }

    /// Initialises the client for 48 kHz stereo 32-bit float.
    fn with_client(client: IAudioClient) -> Result<Self> {
        let flags = AUDCLNT_STREAMFLAGS_LOOPBACK
            | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
            | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
            | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        let wave = wave_format();
        // SAFETY: the format struct outlives the call; the client is fresh.
        unsafe {
            client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                flags,
                BUFFER_HNS,
                0,
                &wave.Format,
                None,
            )
        }
        .ctx("IAudioClient::Initialize")?;
        // SAFETY: an auto-reset event owned by the stream and closed in Drop.
        let event = unsafe { CreateEventW(None, false, false, None) }.ctx("CreateEventW")?;
        // SAFETY: plain calls on the initialised client; on failure the event is closed before
        // returning.
        let capture = unsafe {
            client
                .SetEventHandle(event)
                .and_then(|()| client.GetService::<IAudioCaptureClient>())
                .inspect_err(|_| {
                    let _ = CloseHandle(event);
                })
        }
        .ctx("IAudioCaptureClient")?;
        Ok(Self {
            client,
            capture,
            event,
        })
    }

    fn run(self, mut sink: AudioSink, stop: &AtomicBool, window_pid: Option<u32>) {
        let mut stream = self;
        // SAFETY: starts the initialised client.
        if let Err(e) = unsafe { stream.client.Start() } {
            log::warn!("stream audio: start failed ({e})");
            return;
        }
        while !stop.load(Ordering::SeqCst) {
            // Woken by the event, or after WAIT_MS. SAFETY: the event handle is live for the
            // stream's lifetime.
            let _ = unsafe { WaitForSingleObject(stream.event, WAIT_MS) };
            match stream.drain(&mut sink) {
                Ok(()) => {}
                Err(e) => {
                    // Device change or the audio service restarting: reopen and carry on.
                    log::warn!("stream audio: reopening after an error ({e})");
                    std::thread::sleep(Duration::from_millis(200));
                    match Stream::open(window_pid) {
                        Ok(s) => {
                            // SAFETY: starts the freshly initialised client.
                            if unsafe { s.client.Start() }.is_ok() {
                                stream = s;
                            }
                        }
                        Err(e) => log::warn!("stream audio: reopening failed ({e})"),
                    }
                }
            }
        }
    }

    fn drain(&self, sink: &mut AudioSink) -> windows::core::Result<()> {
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
                // SAFETY: WASAPI hands `frames` frames of the negotiated format (f32 stereo) at
                // `data`, suitably aligned, valid until ReleaseBuffer.
                unsafe { std::slice::from_raw_parts(data as *const f32, n) }.to_vec()
            };
            // SAFETY: releases exactly what GetBuffer returned.
            unsafe { self.capture.ReleaseBuffer(frames)? };
            let timestamp_us = if qpc != 0 {
                clock::qpc_100ns_to_us(qpc as i64)
            } else {
                now_us() - i64::from(frames) * 1_000_000 / i64::from(RATE)
            };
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

fn wave_format() -> WAVEFORMATEXTENSIBLE {
    let bits: u16 = 32;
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
        SubFormat: KSDATAFORMAT_SUBTYPE_IEEE_FLOAT,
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
