//! JS bindings for the webview (scripts/build-e2ee-wasm.sh -> src/lib/e2ee/pkg/). Results are
//! plain JS objects; errors throw an Error whose message is the `Error` text.

use js_sys::{Array, Object, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;

use crate::{hex, Applied, CallMember, DeviceIdentity, Purpose};

#[wasm_bindgen(typescript_custom_section)]
const TS_TYPES: &str = r#"
export type E2eePurpose = "voice" | "screen";
export interface E2eeAdd { userId: string; keyPackage: Uint8Array }
export interface E2eeRejected { userId: string; reason: string }
export interface E2eeCommit { commit: Uint8Array; welcome?: Uint8Array; rejected: E2eeRejected[] }
export type E2eeApplied = { removed: false; epoch: number } | { removed: true };
export interface E2eeMember { userId: string; fingerprint: string }
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "E2eePurpose")]
    pub type PurposeName;
    #[wasm_bindgen(typescript_type = "E2eeAdd[]")]
    pub type AddList;
    #[wasm_bindgen(typescript_type = "E2eeCommit")]
    pub type CommitObject;
    #[wasm_bindgen(typescript_type = "E2eeApplied")]
    pub type AppliedObject;
    #[wasm_bindgen(typescript_type = "E2eeMember[]")]
    pub type MemberList;
}

fn err(e: crate::Error) -> JsError {
    JsError::new(&e.to_string())
}

fn set(obj: &Object, key: &str, value: impl Into<JsValue>) {
    // Setting a data property on a fresh plain object can't fail.
    let _ = Reflect::set(obj, &JsValue::from_str(key), &value.into());
}

fn bytes(v: &[u8]) -> Uint8Array {
    Uint8Array::from(v)
}

/// A new device identity: the 32-byte Ed25519 seed to keep on the device.
#[wasm_bindgen(js_name = generateIdentity)]
pub fn generate_identity() -> Result<Vec<u8>, JsError> {
    Ok(DeviceIdentity::generate().map_err(err)?.to_bytes())
}

#[wasm_bindgen(js_name = identityPublicKey)]
pub fn identity_public_key(identity: &[u8]) -> Result<Vec<u8>, JsError> {
    Ok(DeviceIdentity::from_bytes(identity)
        .map_err(err)?
        .public_key()
        .to_vec())
}

/// First 16 bytes of SHA-256(public key), lowercase hex.
#[wasm_bindgen(js_name = identityFingerprint)]
pub fn identity_fingerprint(identity: &[u8]) -> Result<String, JsError> {
    Ok(hex(&DeviceIdentity::from_bytes(identity)
        .map_err(err)?
        .fingerprint()))
}

#[wasm_bindgen(js_name = CallMember)]
pub struct WasmCallMember {
    inner: CallMember,
}

#[wasm_bindgen(js_class = CallMember)]
impl WasmCallMember {
    #[wasm_bindgen(constructor)]
    pub fn new(identity: &[u8], user_id: String) -> Result<WasmCallMember, JsError> {
        let identity = DeviceIdentity::from_bytes(identity).map_err(err)?;
        Ok(Self {
            inner: CallMember::new(identity, user_id),
        })
    }

    #[wasm_bindgen(getter, js_name = userId)]
    pub fn user_id(&self) -> String {
        self.inner.user_id().to_owned()
    }

    #[wasm_bindgen(getter)]
    pub fn fingerprint(&self) -> String {
        hex(&self.inner.identity().fingerprint())
    }

    #[wasm_bindgen(getter, js_name = inGroup)]
    pub fn in_group(&self) -> bool {
        self.inner.in_group()
    }

    /// A fresh KeyPackage; any earlier one no Welcome used is forgotten.
    #[wasm_bindgen(js_name = keyPackage)]
    pub fn key_package(&mut self) -> Result<Vec<u8>, JsError> {
        self.inner.key_package().map_err(err)
    }

    #[wasm_bindgen(js_name = createGroup)]
    pub fn create_group(&mut self) -> Result<(), JsError> {
        self.inner.create_group().map_err(err)
    }

    /// Returns the epoch joined at.
    pub fn join(&mut self, welcome: &[u8]) -> Result<f64, JsError> {
        Ok(self.inner.join(welcome).map_err(err)? as f64)
    }

    pub fn commit(&mut self, adds: AddList, removes: Vec<String>) -> Result<CommitObject, JsError> {
        let list: JsValue = adds.into();
        if !Array::is_array(&list) {
            return Err(JsError::new("adds must be an array"));
        }
        let mut parsed: Vec<(String, Vec<u8>)> = Vec::new();
        for add in list.unchecked_into::<Array>().iter() {
            let user = Reflect::get(&add, &"userId".into())
                .ok()
                .and_then(|v| v.as_string())
                .unwrap_or_default();
            // Anything that isn't bytes becomes no bytes, which the core rejects as malformed.
            let key_package = Reflect::get(&add, &"keyPackage".into())
                .ok()
                .and_then(|v| v.dyn_into::<Uint8Array>().ok())
                .map(|v| v.to_vec())
                .unwrap_or_default();
            parsed.push((user, key_package));
        }
        let out = self.inner.commit(&parsed, &removes).map_err(err)?;

        let obj = Object::new();
        set(&obj, "commit", bytes(&out.commit));
        if let Some(welcome) = &out.welcome {
            set(&obj, "welcome", bytes(welcome));
        }
        let rejected = Array::new();
        for r in &out.rejected {
            let entry = Object::new();
            set(&entry, "userId", r.user_id.as_str());
            set(&entry, "reason", r.reason.to_string());
            rejected.push(&entry);
        }
        set(&obj, "rejected", rejected);
        Ok(obj.unchecked_into())
    }

    #[wasm_bindgen(js_name = applyCommit)]
    pub fn apply_commit(&mut self, commit: &[u8]) -> Result<AppliedObject, JsError> {
        let obj = Object::new();
        match self.inner.apply_commit(commit).map_err(err)? {
            Applied::Advanced { epoch } => {
                set(&obj, "removed", false);
                set(&obj, "epoch", epoch as f64);
            }
            Applied::Removed => set(&obj, "removed", true),
        }
        Ok(obj.unchecked_into())
    }

    /// Forget the group (before `e2ee_reset`, or when leaving).
    #[wasm_bindgen(js_name = leaveGroup)]
    pub fn leave_group(&mut self) {
        self.inner.leave_group();
    }

    pub fn epoch(&self) -> Option<f64> {
        self.inner.epoch().map(|e| e as f64)
    }

    pub fn members(&self) -> MemberList {
        let list = Array::new();
        for m in self.inner.members() {
            let entry = Object::new();
            set(&entry, "userId", m.user_id);
            set(&entry, "fingerprint", hex(&m.fingerprint));
            list.push(&entry);
        }
        list.unchecked_into()
    }

    /// The 32-byte frame secret for `userId` in the voice or screen room, current epoch.
    #[wasm_bindgen(js_name = frameSecret)]
    pub fn frame_secret(&self, user_id: &str, purpose: PurposeName) -> Result<Vec<u8>, JsError> {
        let purpose: Purpose = JsValue::from(purpose)
            .as_string()
            .unwrap_or_default()
            .parse()
            .map_err(err)?;
        Ok(self.inner.frame_secret(user_id, purpose).map_err(err)?.to_vec())
    }

    #[wasm_bindgen(js_name = callCode)]
    pub fn call_code(&self) -> Result<String, JsError> {
        self.inner.call_code().map_err(err)
    }
}
