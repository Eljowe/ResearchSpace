//! The error contract between Rust commands and the renderer.
//!
//! Every command returns `Result<T, CommandError>`. A `CommandError` serialises
//! as `{ code, message, details? }` and is mirrored by `commandErrorSchema` in
//! `src/services/contracts.ts`. The code list matches `docs/ARCHITECTURE.md`
//! section 11; add a code only together with every consumer.
//!
//! Module-level failures use `thiserror` types and are mapped to `CommandError`
//! at the command edge, so rendering and serialisation stay in one place.

use serde::Serialize;
use serde_json::Value;
use thiserror::Error;

/// Stable, user-facing error codes. Serialised verbatim.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum ErrorCode {
    /// A command argument failed validation.
    #[serde(rename = "E_VALIDATION")]
    Validation,
    /// A read, write, or copy failed.
    #[serde(rename = "E_IO")]
    Io,
    /// A requested id, file, or command does not exist.
    #[serde(rename = "E_NOT_FOUND")]
    NotFound,
    /// Anything unexpected; a bug, logged locally.
    #[serde(rename = "E_INTERNAL")]
    Internal,
    /// A metadata provider failed after retries or returned an unusable body,
    /// or a remote URL download was refused or failed.
    #[serde(rename = "E_METADATA_UPSTREAM")]
    MetadataUpstream,
    /// Downloaded bytes are not a readable PDF, or the PDF is corrupt.
    #[serde(rename = "E_PDF_CORRUPT")]
    PdfCorrupt,
    /// Fewer than 100 characters per page: the PDF has no usable text layer.
    #[serde(rename = "E_PDF_NO_TEXT")]
    PdfNoText,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Validation => "E_VALIDATION",
            Self::Io => "E_IO",
            Self::NotFound => "E_NOT_FOUND",
            Self::Internal => "E_INTERNAL",
            Self::MetadataUpstream => "E_METADATA_UPSTREAM",
            Self::PdfCorrupt => "E_PDF_CORRUPT",
            Self::PdfNoText => "E_PDF_NO_TEXT",
        }
    }
}

/// The serialised error returned by every command.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CommandError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl CommandError {
    pub fn validation(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Validation, message)
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Io, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::NotFound, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Internal, message)
    }

    pub fn metadata_upstream(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::MetadataUpstream, message)
    }

    pub fn pdf_corrupt(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::PdfCorrupt, message)
    }

    pub fn pdf_no_text(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::PdfNoText, message)
    }

    fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        // Internal and I/O failures are the ones a developer needs in the log;
        // validation and not-found are ordinary user input, not diagnostics.
        // The message may name a path or a file, so only the code is written.
        if matches!(code, ErrorCode::Io | ErrorCode::Internal) {
            crate::logging::error("command", code.as_str(), "command failed");
        }
        Self {
            code,
            message: message.into(),
            details: None,
        }
    }

    /// Attaches developer detail. Never attach paper text, quotes, or keys.
    #[must_use]
    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }
}

/// Errors raised by modules below the command layer.
#[derive(Debug, Error)]
pub enum AppError {
    #[error("{0}")]
    Validation(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Internal(String),
}

impl From<AppError> for CommandError {
    fn from(error: AppError) -> Self {
        match error {
            AppError::Validation(message) => CommandError::validation(message),
            AppError::Io(source) => CommandError::io(source.to_string()),
            AppError::NotFound(message) => CommandError::not_found(message),
            AppError::Internal(message) => CommandError::internal(message),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn serialises_code_and_message_without_empty_details() {
        let serialised = serde_json::to_value(CommandError::not_found("No such source"))
            .expect("CommandError should serialise");

        assert_eq!(serialised["code"], "E_NOT_FOUND");
        assert_eq!(serialised["message"], "No such source");
        assert!(serialised.get("details").is_none());
    }

    #[test]
    fn serialises_details_when_present() {
        let error = CommandError::io("Disk is full").with_details(json!({ "path": "sources" }));
        let serialised = serde_json::to_value(error).expect("CommandError should serialise");

        assert_eq!(serialised["code"], "E_IO");
        assert_eq!(serialised["details"]["path"], "sources");
    }

    #[test]
    fn maps_internal_errors_to_the_io_code() {
        let command_error =
            CommandError::from(AppError::Io(std::io::Error::other("permission denied")));

        assert_eq!(command_error.code, ErrorCode::Io);
        assert_eq!(command_error.code.as_str(), "E_IO");
        assert_eq!(command_error.message, "permission denied");
    }
}
