//! Local (Ollama) LLM commands.
//!
//! Thin adapters over [`crate::local_llm`]: the webview cannot call Ollama
//! directly (its CORS policy rejects the Tauri origin, and the renderer's LLM
//! timeout is too short), so the HTTP work happens in Rust and the renderer
//! only sends the assembled prompt.
//!
//! Both commands first make sure the private runtime is available through
//! [`crate::local_runtime::service`], which reuses a server the user already
//! runs on the default port and otherwise starts the pinned `ollama.exe` on a
//! private loopback port. The endpoint is resolved here, never by the renderer.
//!
//! `local_llm_status` is always `Ok`, with `running: false` when no server is
//! available, so the settings screen can show a plain state instead of an error.
//!
//! `local_llm_complete` takes the flat camelCase payload
//! `{ model, system, user, maxOutputTokens, temperature, numCtx }`, matching
//! `localLlmCompletePayloadSchema` in `src/services/contracts.ts`. It assembles
//! `LocalLlmInput` and hands it to the module, which owns validation and the
//! HTTP call. A missing runtime is a `unavailable/notRunning` outcome with a
//! setup sentence, not a hard error.
//!
//! Payloads and results mirror `src/services/contracts.ts`.

use std::path::PathBuf;

use crate::commands::local_runtime::local_data_dir;
use crate::error::CommandError;
use crate::local_llm::{self, UnavailableReason};
use crate::local_runtime::service::{self, LocalServiceMode, LocalServiceStatus};

pub use crate::local_llm::{LocalLlmInput, LocalLlmOutcome, LocalLlmStatus};

/// Shown when the user has not downloaded the runtime yet.
const NOT_INSTALLED: &str = "Set up the local model in Settings → Providers, then try again.";

/// Starts or finds the server, then resolves its endpoint.
///
/// `ensure_started` waits up to about 30 s for a cold start, so it runs on the
/// blocking pool rather than the async executor.
async fn ensure_service(data_dir: PathBuf) -> Result<LocalServiceStatus, CommandError> {
    tauri::async_runtime::spawn_blocking(move || service::ensure_started(&data_dir))
        .await
        .map_err(|error| {
            CommandError::internal(format!("The local model server task failed: {error}"))
        })?
        .map_err(CommandError::from)
}

/// The no-server status, at the default endpoint so the renderer has a value.
fn not_running() -> LocalLlmStatus {
    LocalLlmStatus {
        running: false,
        models: Vec::new(),
        endpoint: local_llm::DEFAULT_ENDPOINT.to_string(),
    }
}

#[tauri::command]
pub async fn local_llm_status(app: tauri::AppHandle) -> Result<LocalLlmStatus, CommandError> {
    let data_dir = local_data_dir(&app)?;
    let service = match ensure_service(data_dir).await {
        Ok(service) => service,
        // The settings screen shows `running: false` instead of an error; the
        // start path and `local_service_*` commands report the failure.
        Err(_) => return Ok(not_running()),
    };

    if service.mode == LocalServiceMode::NotInstalled || service.endpoint.is_empty() {
        return Ok(not_running());
    }

    Ok(local_llm::status(&service.endpoint).await)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn local_llm_complete(
    app: tauri::AppHandle,
    model: String,
    system: String,
    user: String,
    max_output_tokens: u32,
    temperature: f32,
    num_ctx: Option<u32>,
) -> Result<LocalLlmOutcome, CommandError> {
    let input = LocalLlmInput {
        model,
        system,
        user,
        max_output_tokens,
        temperature,
        num_ctx,
    };

    let data_dir = local_data_dir(&app)?;
    let service = ensure_service(data_dir).await?;

    if service.mode == LocalServiceMode::NotInstalled || service.endpoint.is_empty() {
        return Ok(LocalLlmOutcome::Unavailable {
            reason: UnavailableReason::NotRunning,
            message: NOT_INSTALLED.to_string(),
            model: input.model,
        });
    }

    local_llm::complete(&service.endpoint, input)
        .await
        .map_err(CommandError::from)
}
