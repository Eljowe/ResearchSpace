//! LLM keychain and settings commands.
//!
//! `llm_key_set` / `llm_key_status` / `llm_key_get` / `llm_key_delete` are thin
//! adapters over `src/secrets.rs`. Only `llm_key_get` returns the key, and only
//! for the renderer's outgoing provider request; it is never logged or attached
//! to an error or its details. `llm_settings_get` and `llm_settings_set` read
//! and write the four preference rows in `settings`.
//!
//! Payloads and results mirror `src/services/contracts.ts`.

use serde::Serialize;
use tauri::State;

use crate::db::settings::{self, LlmSettings, LlmSettingsUpdate, SettingsError};
use crate::db::Db;
use crate::error::CommandError;
use crate::secrets::{self, KeyStatus, SecretsError};

/// `llm_key_get` result. Serialises as `{ "key": "..." }`; its `Debug` form is
/// redacted so an accidental log line can never contain the secret.
#[derive(Serialize)]
pub struct LlmKeyRead {
    key: String,
}

impl LlmKeyRead {
    fn new(key: String) -> Self {
        Self { key }
    }
}

impl std::fmt::Debug for LlmKeyRead {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("LlmKeyRead { key: <redacted> }")
    }
}

#[tauri::command]
pub fn llm_key_set(provider: String, key: String) -> Result<KeyStatus, CommandError> {
    secrets::set_key(&provider, &key).map_err(CommandError::from)
}

#[tauri::command]
pub fn llm_key_status(provider: String) -> Result<KeyStatus, CommandError> {
    secrets::key_status(&provider).map_err(CommandError::from)
}

#[tauri::command]
pub fn llm_key_get(provider: String) -> Result<LlmKeyRead, CommandError> {
    secrets::read_key(&provider)
        .map(LlmKeyRead::new)
        .map_err(CommandError::from)
}

#[tauri::command]
pub fn llm_key_delete(provider: String) -> Result<KeyStatus, CommandError> {
    secrets::delete_key(&provider).map_err(CommandError::from)
}

#[tauri::command]
pub fn llm_settings_get(db: State<'_, Db>) -> Result<LlmSettings, CommandError> {
    db.with_connection(|connection| Ok(settings::get_settings(connection)))
        .map_err(|error| {
            CommandError::io("The settings could not be read.")
                .with_details(serde_json::json!({ "reason": error.to_string() }))
        })?
        .map_err(CommandError::from)
}

#[tauri::command]
pub fn llm_settings_set(
    db: State<'_, Db>,
    provider: String,
    model: String,
    base_url: String,
    monthly_budget_usd: f64,
) -> Result<LlmSettings, CommandError> {
    let update = LlmSettingsUpdate {
        provider: &provider,
        model: &model,
        base_url: &base_url,
        monthly_budget_usd,
    };

    db.with_connection(|connection| Ok(settings::set_settings(connection, &update)))
        .map_err(|error| {
            CommandError::io("The settings could not be saved.")
                .with_details(serde_json::json!({ "reason": error.to_string() }))
        })?
        .map_err(CommandError::from)
}

impl From<SecretsError> for CommandError {
    fn from(error: SecretsError) -> Self {
        match error {
            SecretsError::UnknownProvider(provider) => {
                CommandError::validation(format!("Unknown provider \"{provider}\"."))
                    .with_details(serde_json::json!({ "field": "provider" }))
            }
            SecretsError::KeyMissing => CommandError::not_found(
                "No API key is stored for this provider. Add one in Settings → Providers.",
            ),
            SecretsError::Keychain(reason) => {
                CommandError::io("The system keychain could not be accessed.")
                    .with_details(serde_json::json!({ "reason": reason }))
            }
        }
    }
}

impl From<SettingsError> for CommandError {
    fn from(error: SettingsError) -> Self {
        match error {
            SettingsError::Validation { field, message } => CommandError::validation(message)
                .with_details(serde_json::json!({ "field": field })),
            SettingsError::Db(source) => CommandError::io("The settings could not be saved.")
                .with_details(serde_json::json!({ "reason": source.to_string() })),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::DbError;
    use crate::error::ErrorCode;

    #[test]
    fn maps_an_unknown_provider_to_validation_with_the_field() {
        let error = CommandError::from(SecretsError::UnknownProvider("huggingface".to_string()));

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(
            error.details,
            Some(serde_json::json!({ "field": "provider" }))
        );
        assert!(!error.message.contains("sk-"));
    }

    #[test]
    fn maps_a_keychain_failure_to_io() {
        let error = CommandError::from(SecretsError::Keychain(
            "the credential store is locked".to_string(),
        ));

        assert_eq!(error.code, ErrorCode::Io);
        assert_eq!(error.message, "The system keychain could not be accessed.");
    }

    #[test]
    fn maps_a_missing_key_to_not_found_with_settings_guidance() {
        let error = CommandError::from(SecretsError::KeyMissing);

        assert_eq!(error.code, ErrorCode::NotFound);
        assert_eq!(
            error.message,
            "No API key is stored for this provider. Add one in Settings → Providers."
        );
        assert!(error.details.is_none());
    }

    #[test]
    fn a_missing_key_error_serialises_without_secret_material() {
        let serialised = serde_json::to_string(&CommandError::from(SecretsError::KeyMissing))
            .expect("CommandError should serialise");

        assert!(!serialised.contains("sk-"));
        assert!(!serialised.contains("secret"));
    }

    #[test]
    fn the_read_result_redacts_the_key_in_debug() {
        let read = LlmKeyRead {
            key: "sk-ant-test-1234".to_string(),
        };

        assert_eq!(format!("{read:?}"), "LlmKeyRead { key: <redacted> }");
        assert_eq!(
            serde_json::to_value(&read).expect("LlmKeyRead should serialise")["key"],
            "sk-ant-test-1234"
        );
    }

    #[test]
    fn maps_settings_validation_to_validation_with_the_field() {
        let error = CommandError::from(SettingsError::Validation {
            field: "monthlyBudgetUsd".to_string(),
            message: "The monthly budget must be a non-negative number.".to_string(),
        });

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(
            error.details,
            Some(serde_json::json!({ "field": "monthlyBudgetUsd" }))
        );
    }

    #[test]
    fn maps_settings_database_failures_to_io() {
        let error = CommandError::from(SettingsError::Db(DbError::Config(
            "disk is full".to_string(),
        )));

        assert_eq!(error.code, ErrorCode::Io);
        assert_eq!(error.message, "The settings could not be saved.");
    }
}
