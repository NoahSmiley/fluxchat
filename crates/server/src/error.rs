use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

pub type AppResult<T> = Result<T, AppError>;

/// The error type for request handlers.
///
/// Expected failures (bad input, missing permission, unknown resource) carry a
/// message the client sees as `{"error": "..."}`, and some also a fixed word the
/// app acts on, `{"error": "...", "reason": "..."}`; a few endpoints answer with a
/// bare status code instead. Anything unexpected (database, I/O) is logged and
/// reported as a generic 500, so internals never reach the client. `?` converts
/// any standard error into the internal variant.
#[derive(Debug)]
pub enum AppError {
    Client(StatusCode, String),
    /// A client error with its reason, one of a fixed set the apps know (`"busy"`, `"invalid"`...).
    Refused(StatusCode, &'static str, String),
    Status(StatusCode),
    Internal(Box<dyn std::error::Error + Send + Sync>),
}

impl AppError {
    pub fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self::Client(status, message.into())
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, message)
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, message)
    }

    /// A refusal the app tells apart by `reason`, not by its words.
    pub fn refused(status: StatusCode, reason: &'static str, message: impl Into<String>) -> Self {
        Self::Refused(status, reason, message.into())
    }
}

impl<E> From<E> for AppError
where
    E: std::error::Error + Send + Sync + 'static,
{
    fn from(err: E) -> Self {
        Self::Internal(Box::new(err))
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        match self {
            Self::Client(status, message) => {
                (status, Json(json!({ "error": message }))).into_response()
            }
            Self::Refused(status, reason, message) => {
                (status, Json(json!({ "error": message, "reason": reason }))).into_response()
            }
            Self::Status(status) => status.into_response(),
            Self::Internal(err) => {
                tracing::error!("request failed: {err}");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "Internal server error" })),
                )
                    .into_response()
            }
        }
    }
}
