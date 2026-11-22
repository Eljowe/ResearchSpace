//! Accessors for the `settings` key/value table (see `docs/DATA-MODEL.md`
//! section 2). Only the LLM preferences are stored here; keys live in the OS
//! keychain (`src/secrets.rs`), never in this table.
//!
//! Rows are one JSON value per key, matching the documented schema:
//! `llm.provider`, `llm.model`, `llm.baseUrl`, and `llm.monthlyBudgetUsd`.
//! `llm.promptVersion` is not stored: it is read back from [`PROMPT_VERSION`]
//! so the renderer can show which prompt generated existing briefs.

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use thiserror::Error;

use super::DbError;

/// Mirrors `PROMPT_VERSION` in `src/services/llm/prompts.ts`. Change both in
/// the same commit; brief cache keys depend on this string.
pub const PROMPT_VERSION: &str = "brief@3";

/// Provider ids accepted in settings, mirroring `LLM_PROVIDER_IDS` in
/// `src/services/contracts.ts`.
pub const PROVIDER_IDS: &[&str] = &[
    "mock",
    "opencode",
    "anthropic",
    "openai",
    "google",
    "ollama",
];

/// Provider used until the user chooses another one.
pub const DEFAULT_PROVIDER: &str = "mock";

/// Longest accepted `llm.model` string.
pub const MAX_MODEL_LENGTH: usize = 200;

/// Longest accepted `llm.baseUrl` string; mirrors `LLM_BASE_URL_MAX_LENGTH`.
pub const MAX_BASE_URL_LENGTH: usize = 2048;

pub const KEY_PROVIDER: &str = "llm.provider";
pub const KEY_MODEL: &str = "llm.model";
pub const KEY_BASE_URL: &str = "llm.baseUrl";
pub const KEY_MONTHLY_BUDGET: &str = "llm.monthlyBudgetUsd";

/// The settings document exchanged with the renderer; mirrors
/// `llmSettingsSchema` in `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmSettings {
    pub provider: String,
    /// Empty means "use the provider's default model".
    pub model: String,
    /// OpenAI-compatible chat-completions root; empty means "not configured".
    pub base_url: String,
    pub monthly_budget_usd: f64,
    /// Informational echo; never read from the table.
    pub prompt_version: String,
}

/// A fully validated settings write.
pub struct LlmSettingsUpdate<'a> {
    pub provider: &'a str,
    pub model: &'a str,
    pub base_url: &'a str,
    pub monthly_budget_usd: f64,
}

/// Failures below the command layer.
#[derive(Debug, Error)]
pub enum SettingsError {
    #[error("{message}")]
    Validation { field: String, message: String },
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<rusqlite::Error> for SettingsError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(DbError::from(error))
    }
}

/// Reads the stored LLM preferences, filling absent or unusable rows with the
/// documented defaults. A corrupted single value never hides the rest.
pub fn get_settings(connection: &Connection) -> Result<LlmSettings, SettingsError> {
    let mut settings = LlmSettings {
        provider: DEFAULT_PROVIDER.to_string(),
        model: String::new(),
        base_url: String::new(),
        monthly_budget_usd: 0.0,
        prompt_version: PROMPT_VERSION.to_string(),
    };

    if let Some(value) = read_value(connection, KEY_PROVIDER)? {
        if let Some(provider) = value.as_str().filter(|id| PROVIDER_IDS.contains(id)) {
            settings.provider = provider.to_string();
        }
    }

    if let Some(value) = read_value(connection, KEY_MODEL)? {
        if let Some(model) = value.as_str() {
            settings.model = model.to_string();
        }
    }

    if let Some(value) = read_value(connection, KEY_BASE_URL)? {
        if let Some(base_url) = value.as_str() {
            settings.base_url = base_url.to_string();
        }
    }

    if let Some(value) = read_value(connection, KEY_MONTHLY_BUDGET)? {
        if let Some(budget) = value
            .as_f64()
            .filter(|budget| budget.is_finite() && *budget >= 0.0)
        {
            settings.monthly_budget_usd = budget;
        }
    }

    Ok(settings)
}

/// Validates and writes the four stored preferences in one transaction.
pub fn set_settings(
    connection: &Connection,
    update: &LlmSettingsUpdate<'_>,
) -> Result<LlmSettings, SettingsError> {
    validate(update)?;

    let transaction = connection.unchecked_transaction()?;
    let timestamp: String =
        transaction.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;

    for (key, value) in [
        (KEY_PROVIDER, json!(update.provider)),
        (KEY_MODEL, json!(update.model)),
        (KEY_BASE_URL, json!(update.base_url)),
        (KEY_MONTHLY_BUDGET, json!(update.monthly_budget_usd)),
    ] {
        transaction.execute(
            "INSERT INTO settings (key, value_json, updated_at)
             VALUES (:key, :value, :updated_at)
             ON CONFLICT(key) DO UPDATE
                SET value_json = excluded.value_json,
                    updated_at = excluded.updated_at",
            named_params! {
                ":key": key,
                ":value": value.to_string(),
                ":updated_at": timestamp,
            },
        )?;
    }

    let stored = get_settings(&transaction)?;
    transaction.commit()?;
    Ok(stored)
}

fn read_value(connection: &Connection, key: &str) -> Result<Option<Value>, SettingsError> {
    let raw: Option<String> = connection
        .query_row(
            "SELECT value_json FROM settings WHERE key = :key",
            named_params! { ":key": key },
            |row| row.get(0),
        )
        .optional()?;

    match raw {
        None => Ok(None),
        Some(raw) => serde_json::from_str(&raw).map(Some).map_err(|error| {
            SettingsError::Db(DbError::Config(format!(
                "the stored setting \"{key}\" is not valid JSON: {error}"
            )))
        }),
    }
}

fn validate(update: &LlmSettingsUpdate<'_>) -> Result<(), SettingsError> {
    if !PROVIDER_IDS.contains(&update.provider) {
        return Err(invalid(
            "provider",
            "Choose one of mock, opencode, anthropic, openai, google, or ollama.",
        ));
    }

    if update.model.chars().count() > MAX_MODEL_LENGTH {
        return Err(invalid(
            "model",
            format!("The model id must be at most {MAX_MODEL_LENGTH} characters."),
        ));
    }

    if update.base_url.chars().count() > MAX_BASE_URL_LENGTH {
        return Err(invalid(
            "baseUrl",
            format!("The API base URL must be at most {MAX_BASE_URL_LENGTH} characters."),
        ));
    }

    if !update.base_url.trim().is_empty() && !is_https_url(update.base_url) {
        return Err(invalid(
            "baseUrl",
            "The API base URL must be an https:// URL (or empty).",
        ));
    }

    if !update.monthly_budget_usd.is_finite() || update.monthly_budget_usd < 0.0 {
        return Err(invalid(
            "monthlyBudgetUsd",
            "The monthly budget must be a non-negative number.",
        ));
    }

    Ok(())
}

/// Mirrors `isHttpsUrl` in `src/services/llm/openai-compatible.ts`: an
/// `https://` scheme and a non-empty host.
fn is_https_url(value: &str) -> bool {
    let Some(rest) = value.trim().strip_prefix("https://") else {
        return false;
    };
    let host = rest
        .split(['/', '?', '#'])
        .next()
        .filter(|host| !host.is_empty());
    host.is_some()
}

fn invalid(field: impl Into<String>, message: impl Into<String>) -> SettingsError {
    SettingsError::Validation {
        field: field.into(),
        message: message.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Db, DB_FILE_NAME};
    use crate::testing::TempDir;

    fn open(prefix: &str) -> (TempDir, Db) {
        let temp = TempDir::new(prefix);
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
        (temp, db)
    }

    fn get(db: &Db) -> LlmSettings {
        db.with_connection(|connection| Ok(get_settings(connection)))
            .expect("the connection should be available")
            .expect("settings should read")
    }

    fn set(db: &Db, update: LlmSettingsUpdate<'_>) -> Result<LlmSettings, SettingsError> {
        db.with_connection(|connection| Ok(set_settings(connection, &update)))
            .expect("the connection should be available")
    }

    fn count_rows(db: &Db) -> i64 {
        db.with_connection(|connection| {
            Ok(connection.query_row("SELECT COUNT(*) FROM settings", [], |row| row.get(0))?)
        })
        .expect("settings should be countable")
    }

    #[test]
    fn defaults_when_nothing_is_stored() {
        let (_temp, db) = open("settings-defaults");

        let settings = get(&db);
        assert_eq!(settings.provider, "mock");
        assert_eq!(settings.model, "");
        assert_eq!(settings.base_url, "");
        assert_eq!(settings.monthly_budget_usd, 0.0);
        assert_eq!(settings.prompt_version, "brief@3");
        assert_eq!(count_rows(&db), 0);
    }

    #[test]
    fn writes_and_reads_all_four_preferences() {
        let (_temp, db) = open("settings-round-trip");

        let written = set(
            &db,
            LlmSettingsUpdate {
                provider: "opencode",
                model: "glm-5.3",
                base_url: "https://gateway.example/v1",
                monthly_budget_usd: 25.5,
            },
        )
        .expect("the write should succeed");

        assert_eq!(written.provider, "opencode");
        assert_eq!(written.model, "glm-5.3");
        assert_eq!(written.base_url, "https://gateway.example/v1");
        assert_eq!(written.monthly_budget_usd, 25.5);
        assert_eq!(written.prompt_version, "brief@3");
        assert_eq!(count_rows(&db), 4);

        let read = get(&db);
        assert_eq!(read, written);

        let json = serde_json::to_value(&read).expect("the settings should serialise");
        assert_eq!(json["baseUrl"], "https://gateway.example/v1");
    }

    #[test]
    fn a_second_write_updates_in_place() {
        let (_temp, db) = open("settings-upsert");

        set(
            &db,
            LlmSettingsUpdate {
                provider: "openai",
                model: "gpt-5",
                base_url: "",
                monthly_budget_usd: 10.0,
            },
        )
        .expect("the first write should succeed");
        set(
            &db,
            LlmSettingsUpdate {
                provider: "google",
                model: "gemini-2.5-pro",
                base_url: "",
                monthly_budget_usd: 0.0,
            },
        )
        .expect("the second write should succeed");

        assert_eq!(count_rows(&db), 4);
        let settings = get(&db);
        assert_eq!(settings.provider, "google");
        assert_eq!(settings.model, "gemini-2.5-pro");
        assert_eq!(settings.monthly_budget_usd, 0.0);
    }

    #[test]
    fn an_unknown_stored_provider_falls_back_to_mock() {
        let (_temp, db) = open("settings-stored-provider");
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO settings (key, value_json) VALUES (?1, ?2)",
                rusqlite::params![KEY_PROVIDER, json!("huggingface").to_string()],
            )?;
            Ok(())
        })
        .expect("the row should insert");

        assert_eq!(get(&db).provider, "mock");
    }

    #[test]
    fn rejects_an_unknown_provider() {
        let (_temp, db) = open("settings-bad-provider");

        let error = set(
            &db,
            LlmSettingsUpdate {
                provider: "huggingface",
                model: "",
                base_url: "",
                monthly_budget_usd: 0.0,
            },
        )
        .expect_err("an unknown provider must be rejected");

        assert!(
            matches!(error, SettingsError::Validation { ref field, .. } if field == "provider")
        );
        assert_eq!(count_rows(&db), 0, "nothing may be written");
    }

    #[test]
    fn rejects_an_overlong_model_id() {
        let (_temp, db) = open("settings-bad-model");
        let model = "m".repeat(MAX_MODEL_LENGTH + 1);

        let error = set(
            &db,
            LlmSettingsUpdate {
                provider: "mock",
                model: &model,
                base_url: "",
                monthly_budget_usd: 0.0,
            },
        )
        .expect_err("an overlong model id must be rejected");

        assert!(matches!(error, SettingsError::Validation { ref field, .. } if field == "model"));

        let boundary = "m".repeat(MAX_MODEL_LENGTH);
        set(
            &db,
            LlmSettingsUpdate {
                provider: "mock",
                model: &boundary,
                base_url: "",
                monthly_budget_usd: 0.0,
            },
        )
        .expect("the maximum length should be accepted");
    }

    #[test]
    fn rejects_a_negative_or_non_finite_budget() {
        let (_temp, db) = open("settings-bad-budget");

        for budget in [-0.01, f64::NAN, f64::INFINITY] {
            let error = set(
                &db,
                LlmSettingsUpdate {
                    provider: "mock",
                    model: "",
                    base_url: "",
                    monthly_budget_usd: budget,
                },
            )
            .expect_err("an invalid budget must be rejected");
            assert!(
                matches!(error, SettingsError::Validation { ref field, .. } if field == "monthlyBudgetUsd"),
                "unexpected error for {budget}: {error:?}"
            );
        }

        assert_eq!(count_rows(&db), 0, "nothing may be written");
    }

    #[test]
    fn accepts_an_empty_base_url() {
        let (_temp, db) = open("settings-empty-base-url");

        set(
            &db,
            LlmSettingsUpdate {
                provider: "opencode",
                model: "",
                base_url: "",
                monthly_budget_usd: 0.0,
            },
        )
        .expect("an empty base URL is the unconfigured state");

        assert_eq!(get(&db).base_url, "");
    }

    #[test]
    fn rejects_a_base_url_that_is_not_https() {
        let (_temp, db) = open("settings-bad-base-url");

        for base_url in [
            "http://gateway.example/v1",
            "gateway.example/v1",
            "https://",
            "ftp://gateway.example",
        ] {
            let error = set(
                &db,
                LlmSettingsUpdate {
                    provider: "opencode",
                    model: "",
                    base_url,
                    monthly_budget_usd: 0.0,
                },
            )
            .expect_err("a non-https base URL must be rejected");
            assert!(
                matches!(error, SettingsError::Validation { ref field, .. } if field == "baseUrl"),
                "unexpected error for {base_url}: {error:?}"
            );
        }

        assert_eq!(count_rows(&db), 0, "nothing may be written");
    }

    #[test]
    fn rejects_an_overlong_base_url() {
        let (_temp, db) = open("settings-long-base-url");
        let base_url = format!(
            "https://gateway.example/{}",
            "p".repeat(MAX_BASE_URL_LENGTH)
        );

        let error = set(
            &db,
            LlmSettingsUpdate {
                provider: "opencode",
                model: "",
                base_url: &base_url,
                monthly_budget_usd: 0.0,
            },
        )
        .expect_err("an overlong base URL must be rejected");

        assert!(matches!(error, SettingsError::Validation { ref field, .. } if field == "baseUrl"));
    }
}
