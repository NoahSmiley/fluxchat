//! The backend's own threads: started with COM (multithreaded apartment, which WinRT capture,
//! WASAPI and Media Foundation all accept from any thread) and MMCSS scheduling, plus a small
//! wake-up signal.

use std::sync::mpsc;
use std::sync::{Condvar, Mutex, Once, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

use windows::core::HSTRING;
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::Com::{
    CoIncrementMTAUsage, CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{
    AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, AvSetMmThreadPriority,
    AVRT_PRIORITY_HIGH,
};

use crate::{Result, StreamError};

/// Starts thread `name` (COM, MMCSS `task`), which runs `open` and, once that succeeds, `run`
/// with what it opened. Returns when `open` is done: with its error (the thread has then ended),
/// or the thread and what `open` reported. `what` names the thread in errors.
pub(crate) fn start_thread<T, R: Send + 'static>(
    name: &str,
    what: &str,
    task: &'static str,
    open: impl FnOnce() -> Result<(T, R)> + Send + 'static,
    run: impl FnOnce(T) + Send + 'static,
) -> Result<(JoinHandle<()>, R)> {
    let (ready_tx, ready_rx) = mpsc::channel();
    let thread = std::thread::Builder::new()
        .name(name.into())
        .spawn(move || {
            let _com = Com::init();
            let _mmcss = Mmcss::join(task);
            match open() {
                Ok((opened, report)) => {
                    let _ = ready_tx.send(Ok(report));
                    run(opened);
                }
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                }
            }
        })
        .map_err(|e| StreamError::Platform(format!("{what} thread: {e}")))?;
    let opened = ready_rx.recv().unwrap_or_else(|_| {
        Err(StreamError::Platform(format!(
            "{what} thread exited during setup"
        )))
    });
    match opened {
        Ok(report) => Ok((thread, report)),
        Err(e) => {
            let _ = thread.join();
            Err(e)
        }
    }
}

/// COM initialised on this thread for as long as the guard lives.
pub(crate) struct Com {
    owned: bool,
}

impl Com {
    pub(crate) fn init() -> Self {
        // Keep the process's multithreaded apartment alive from the first use on. Without this,
        // the last backend thread's CoUninitialize tears the MTA down and COM unloads the WinRT
        // capture DLLs, while the windows crate keeps their activation factories cached for the
        // whole process: the next capture then calls into an unloaded DLL (an access violation
        // in `GraphicsCaptureSession::IsSupported` on the second Go Live).
        static PIN_MTA: Once = Once::new();
        PIN_MTA.call_once(|| {
            // SAFETY: takes a process-lifetime reference on the MTA; the cookie is deliberately
            // never passed to CoDecrementMTAUsage.
            let _ = unsafe { CoIncrementMTAUsage() };
        });
        // SAFETY: called once at the top of a thread the backend owns; balanced in Drop.
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        // S_OK and S_FALSE (already initialised as MTA) both need a matching CoUninitialize;
        // RPC_E_CHANGED_MODE (an STA) does not, and COM still works from here.
        Self { owned: hr.is_ok() }
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        if self.owned {
            // SAFETY: balances the successful CoInitializeEx in `init` on this same thread.
            unsafe { CoUninitialize() };
        }
    }
}

/// The thread registered with MMCSS under a task from the registry's
/// `SystemProfile\Tasks` ("Capture", "Games", "Audio"), at high priority within it. Without
/// MMCSS (a service, or the task missing) the thread simply runs at normal priority.
struct Mmcss(Option<HANDLE>);

impl Mmcss {
    fn join(task: &str) -> Self {
        let mut index = 0u32;
        // SAFETY: valid task name and out-pointer; the handle is released in Drop.
        let handle =
            unsafe { AvSetMmThreadCharacteristicsW(&HSTRING::from(task), &mut index) }.ok();
        if let Some(h) = handle {
            // SAFETY: `h` is the live MMCSS handle just returned for this thread.
            let _ = unsafe { AvSetMmThreadPriority(h, AVRT_PRIORITY_HIGH) };
        }
        Self(handle)
    }
}

impl Drop for Mmcss {
    fn drop(&mut self) {
        if let Some(h) = self.0.take() {
            // SAFETY: reverts the registration made in `join` on this same thread.
            let _ = unsafe { AvRevertMmThreadCharacteristics(h) };
        }
    }
}

/// Bits a thread can be woken with; `wait` returns and clears them.
#[derive(Default)]
pub(crate) struct Signal {
    bits: Mutex<u32>,
    cv: Condvar,
}

pub(crate) const WAKE_FRAME: u32 = 1;
pub(crate) const WAKE_CLOSED: u32 = 2;
pub(crate) const WAKE_STOP: u32 = 4;

impl Signal {
    pub(crate) fn raise(&self, bits: u32) {
        *self.bits.lock().unwrap_or_else(PoisonError::into_inner) |= bits;
        self.cv.notify_all();
    }

    /// Waits up to `timeout` for any bit; returns (and clears) what was raised, 0 on timeout.
    pub(crate) fn wait(&self, timeout: Duration) -> u32 {
        let guard = self.bits.lock().unwrap_or_else(PoisonError::into_inner);
        let (mut guard, _) = self
            .cv
            .wait_timeout_while(guard, timeout, |bits| *bits == 0)
            .unwrap_or_else(PoisonError::into_inner);
        std::mem::take(&mut *guard)
    }
}
