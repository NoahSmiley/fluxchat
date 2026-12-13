//! A thin owned layer over the CoreFoundation objects the backend builds: dictionaries of
//! session properties, numbers, booleans.

use std::ffi::{c_char, c_void};

use super::ffi::*;

/// An owned (+1) CoreFoundation reference, released on drop.
pub struct Cf(CFTypeRef);

// SAFETY: CoreFoundation's retain/release are thread-safe, and the immutable objects held
// here (numbers, strings, dictionaries once built) are safe to read from any thread.
unsafe impl Send for Cf {}
unsafe impl Sync for Cf {}

impl Cf {
    /// Takes ownership of a +1 reference (from a Create or Copy function). `None` for null.
    ///
    /// # Safety
    /// `r` must be a CoreFoundation object the caller owns, or null.
    pub unsafe fn from_create(r: CFTypeRef) -> Option<Cf> {
        (!r.is_null()).then_some(Cf(r))
    }

    pub fn as_ptr(&self) -> CFTypeRef {
        self.0
    }
}

impl Clone for Cf {
    fn clone(&self) -> Self {
        // SAFETY: self.0 is a live object we hold a reference to.
        Cf(unsafe { CFRetain(self.0) })
    }
}

impl Drop for Cf {
    fn drop(&mut self) {
        // SAFETY: we own one reference.
        unsafe { CFRelease(self.0) }
    }
}

pub fn number_i64(v: i64) -> Cf {
    // SAFETY: CFNumberCreate copies the value; the result is a new +1 object.
    unsafe {
        Cf::from_create(CFNumberCreate(
            kCFAllocatorDefault,
            kCFNumberSInt64Type,
            &v as *const i64 as *const c_void,
        ))
        .expect("CFNumberCreate")
    }
}

pub fn number_f64(v: f64) -> Cf {
    // SAFETY: as above.
    unsafe {
        Cf::from_create(CFNumberCreate(
            kCFAllocatorDefault,
            kCFNumberFloat64Type,
            &v as *const f64 as *const c_void,
        ))
        .expect("CFNumberCreate")
    }
}

/// A CFString with this text.
pub fn string(s: &str) -> Cf {
    // SAFETY: the bytes are copied; the result is a new +1 object.
    unsafe {
        Cf::from_create(CFStringCreateWithBytes(
            kCFAllocatorDefault,
            s.as_ptr(),
            s.len() as CFIndex,
            kCFStringEncodingUTF8,
            0,
        ))
        .expect("CFStringCreateWithBytes")
    }
}

pub fn boolean(v: bool) -> CFTypeRef {
    // SAFETY: the boolean constants are immortal statics.
    unsafe {
        if v {
            kCFBooleanTrue
        } else {
            kCFBooleanFalse
        }
    }
}

/// A CFArray of the given objects (retained by the array).
pub fn array(values: &[CFTypeRef]) -> Cf {
    // SAFETY: the values are live CF objects; the array retains them.
    unsafe {
        Cf::from_create(CFArrayCreate(
            kCFAllocatorDefault,
            values.as_ptr(),
            values.len() as CFIndex,
            &kCFTypeArrayCallBacks,
        ))
        .expect("CFArrayCreate")
    }
}

/// A mutable CFDictionary with CF-typed keys and values.
pub struct Dict(Cf);

impl Dict {
    pub fn new() -> Dict {
        // SAFETY: creates a new empty dictionary we own.
        let d = unsafe {
            CFDictionaryCreateMutable(
                kCFAllocatorDefault,
                0,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks,
            )
        };
        Dict(unsafe { Cf::from_create(d as CFTypeRef) }.expect("CFDictionaryCreateMutable"))
    }

    /// Sets `key` (a CFString constant) to `value` (retained by the dictionary).
    pub fn set(&mut self, key: CFStringRef, value: CFTypeRef) -> &mut Self {
        // SAFETY: the dictionary is mutable and ours; key and value are live CF objects.
        unsafe { CFDictionarySetValue(self.0.as_ptr() as CFMutableDictionaryRef, key, value) };
        self
    }

    pub fn set_i64(&mut self, key: CFStringRef, v: i64) -> &mut Self {
        let n = number_i64(v);
        self.set(key, n.as_ptr())
    }

    pub fn set_bool(&mut self, key: CFStringRef, v: bool) -> &mut Self {
        self.set(key, boolean(v))
    }

    pub fn as_ptr(&self) -> CFDictionaryRef {
        self.0.as_ptr()
    }
}

/// Reads a CFNumber as i64 (`None` for anything else).
///
/// # Safety
/// `v` must be a live CF object or null.
pub unsafe fn get_i64(v: CFTypeRef) -> Option<i64> {
    if v.is_null() || CFGetTypeID(v) != CFNumberGetTypeID() {
        return None;
    }
    let mut out = 0i64;
    (CFNumberGetValue(v, kCFNumberSInt64Type, &mut out as *mut i64 as *mut c_void) != 0)
        .then_some(out)
}

/// Reads a CFNumber as a double (`None` for anything else).
///
/// # Safety
/// `v` must be a live CF object or null.
pub unsafe fn get_f64(v: CFTypeRef) -> Option<f64> {
    if v.is_null() || CFGetTypeID(v) != CFNumberGetTypeID() {
        return None;
    }
    let mut out = 0f64;
    (CFNumberGetValue(v, kCFNumberFloat64Type, &mut out as *mut f64 as *mut c_void) != 0)
        .then_some(out)
}

/// Reads a CFBoolean (`None` for anything else).
///
/// # Safety
/// `v` must be a live CF object or null.
pub unsafe fn get_bool(v: CFTypeRef) -> Option<bool> {
    if v.is_null() || CFGetTypeID(v) != CFBooleanGetTypeID() {
        return None;
    }
    Some(CFBooleanGetValue(v) != 0)
}

/// Reads a CFString as UTF-8 (`None` for anything else).
///
/// # Safety
/// `v` must be a live CF object or null.
pub unsafe fn get_string(v: CFTypeRef) -> Option<String> {
    if v.is_null() || CFGetTypeID(v) != CFStringGetTypeID() {
        return None;
    }
    let mut buf = [0 as c_char; 512];
    if CFStringGetCString(
        v,
        buf.as_mut_ptr(),
        buf.len() as CFIndex,
        kCFStringEncodingUTF8,
    ) == 0
    {
        return None;
    }
    Some(
        std::ffi::CStr::from_ptr(buf.as_ptr())
            .to_string_lossy()
            .into_owned(),
    )
}
