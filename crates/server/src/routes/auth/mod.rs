mod provision;
mod session;
mod sso;
mod test_signup;

pub use session::{get_session, sign_out};
pub use sso::{sso_initiate, sso_poll};
pub use test_signup::test_signup;

use serde::Serialize;

/// The response to a successful sign-in.
#[derive(Serialize)]
pub struct SessionResponse {
    user: SessionUser,
    token: String,
}

#[derive(Serialize)]
pub struct SessionUser {
    id: String,
    email: String,
    username: String,
    image: Option<String>,
}
