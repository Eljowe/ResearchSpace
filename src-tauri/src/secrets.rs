//! OS keychain access for LLM provider API keys.
//!
//! The OS keychain stores one credential per provider: Windows Credential
//! Manager, macOS Keychain, or the freedesktop Secret Service on Linux. The
//! service name is `researchSpace` and the account is the provider id
//! (`opencode`, `anthropic`, `openai`, `google`, `ollama`). Keys never enter
//! SQLite or settings; `key_status` reports only presence and the last four
//! characters so the UI can show `saved - ends 1234`.
//!
//! `read_key` is the one path that returns the secret itself: the renderer's
//! provider HTTP client asks for it at generation time through `llm_key_get`.
//! It is never logged, never attached to an error, and never stored in a
//! renderer setting. A missing credential is a normal state: `key_status` says
//! absent and `read_key` returns [`SecretsError::KeyMissing`], which maps to
//! `E_NOT_FOUND` at the command edge. Platform failures map to `E_IO`.

use keyring::{Entry, Error as KeyringError};
use serde::Serialize;
use thiserror::Error;

/// Keychain service name. The account is the provider id.
pub const SERVICE_NAME: &str = "researchSpace";

/// Providers that may own a keychain credential, matching
/// `KEY_PROVIDER_IDS` in `src/services/contracts.ts`.
pub const PROVIDER_IDS: &[&str] = &["opencode", "anthropic", "openai", "google", "ollama"];

/// Failures below the command layer.
#[derive(Debug, Error)]
pub enum SecretsError {
    #[error(
        "unknown provider \"{0}\"; expected one of opencode, anthropic, openai, google, ollama"
    )]
    UnknownProvider(String),
    /// No credential exists for a valid provider. Carries no key material.
    #[error("no API key is stored for this provider")]
    KeyMissing,
    #[error("the keychain could not be accessed: {0}")]
    Keychain(String),
}

/// Presence of a stored key. Never contains the key itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
    pub present: bool,
    /// Last four characters of the stored key, or `null` when absent.
    pub last_four: Option<String>,
}

impl KeyStatus {
    fn absent() -> Self {
        Self {
            present: false,
            last_four: None,
        }
    }

    fn present(secret: &str) -> Self {
        Self {
            present: true,
            last_four: Some(last_four(secret)),
        }
    }
}

/// Keychain facade with an injectable service name so tests can use an
/// isolated credential namespace (`researchSpace-test/<n>`).
#[derive(Debug, Clone)]
pub struct KeyStore {
    service: String,
}

impl Default for KeyStore {
    fn default() -> Self {
        Self::new()
    }
}

impl KeyStore {
    /// The app's credential namespace.
    pub fn new() -> Self {
        Self::with_service(SERVICE_NAME)
    }

    /// Opens the keychain under another service name; tests only.
    pub fn with_service(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }

    /// Stores (or replaces) the key for `provider`.
    pub fn set_key(&self, provider: &str, key: &str) -> Result<KeyStatus, SecretsError> {
        validate_provider(provider)?;
        if key.is_empty() {
            return Err(SecretsError::Keychain(
                "the API key must not be empty".to_string(),
            ));
        }
        if key.chars().count() > 4096 {
            return Err(SecretsError::Keychain(
                "the API key is longer than 4096 characters".to_string(),
            ));
        }

        self.entry(provider)?
            .set_password(key)
            .map_err(keychain_error)?;
        Ok(KeyStatus::present(key))
    }

    /// Reports whether a key exists and its last four characters.
    pub fn key_status(&self, provider: &str) -> Result<KeyStatus, SecretsError> {
        validate_provider(provider)?;

        match self.entry(provider)?.get_password() {
            Ok(secret) => Ok(KeyStatus::present(&secret)),
            Err(KeyringError::NoEntry) => Ok(KeyStatus::absent()),
            Err(error) => Err(keychain_error(error)),
        }
    }

    /// Reads the stored key for `provider`. The caller must hold it only for
    /// the outgoing request: never log it, persist it, or attach it to an error.
    pub fn read_key(&self, provider: &str) -> Result<String, SecretsError> {
        validate_provider(provider)?;

        match self.entry(provider)?.get_password() {
            Ok(secret) => Ok(secret),
            Err(KeyringError::NoEntry) => Err(SecretsError::KeyMissing),
            Err(error) => Err(keychain_error(error)),
        }
    }

    /// Removes the key for `provider`. Deleting an absent key is a no-op.
    pub fn delete_key(&self, provider: &str) -> Result<KeyStatus, SecretsError> {
        validate_provider(provider)?;

        match self.entry(provider)?.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(KeyStatus::absent()),
            Err(error) => Err(keychain_error(error)),
        }
    }

    fn entry(&self, provider: &str) -> Result<Entry, SecretsError> {
        Entry::new(&self.service, provider).map_err(keychain_error)
    }
}

/// Stores a key in the app keychain.
pub fn set_key(provider: &str, key: &str) -> Result<KeyStatus, SecretsError> {
    KeyStore::new().set_key(provider, key)
}

/// Reports the key state for `provider`.
pub fn key_status(provider: &str) -> Result<KeyStatus, SecretsError> {
    KeyStore::new().key_status(provider)
}

/// Reads the key for `provider`; the secret is returned to the caller only.
pub fn read_key(provider: &str) -> Result<String, SecretsError> {
    KeyStore::new().read_key(provider)
}

/// Deletes the key for `provider`.
pub fn delete_key(provider: &str) -> Result<KeyStatus, SecretsError> {
    KeyStore::new().delete_key(provider)
}

fn validate_provider(provider: &str) -> Result<(), SecretsError> {
    if PROVIDER_IDS.contains(&provider) {
        Ok(())
    } else {
        Err(SecretsError::UnknownProvider(provider.to_string()))
    }
}

fn keychain_error(error: KeyringError) -> SecretsError {
    SecretsError::Keychain(error.to_string())
}

/// The final four characters; a shorter key is returned whole.
fn last_four(secret: &str) -> String {
    let characters: Vec<char> = secret.chars().collect();
    characters[characters.len().saturating_sub(4)..]
        .iter()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    /// Isolated credential namespace; never touches a real provider key.
    fn test_store() -> KeyStore {
        let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
        KeyStore::with_service(format!(
            "researchSpace-test/{}-{}",
            std::process::id(),
            unique
        ))
    }

    /// Deletes the test credential even when an assertion fails first.
    struct Cleanup {
        store: KeyStore,
        provider: &'static str,
    }

    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = self.store.delete_key(self.provider);
        }
    }

    #[test]
    fn last_four_keeps_only_the_tail() {
        assert_eq!(last_four("sk-ant-api03-abcd"), "abcd");
        assert_eq!(last_four("abc"), "abc");
        assert_eq!(last_four(""), "");
        assert_eq!(last_four("emoji-🔑🔑🔑🔑"), "🔑🔑🔑🔑");
    }

    #[test]
    fn rejects_unknown_providers_and_empty_keys() {
        let store = test_store();

        let unknown = store
            .key_status("huggingface")
            .expect_err("an unknown provider must be rejected");
        assert!(matches!(unknown, SecretsError::UnknownProvider(ref id) if id == "huggingface"));

        let empty = store
            .set_key("anthropic", "")
            .expect_err("an empty key must be rejected");
        assert!(matches!(empty, SecretsError::Keychain(_)));
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn status_of_a_never_set_provider_is_absent() {
        let store = test_store();

        let status = store
            .key_status("openai")
            .expect("a missing credential is not an error");

        assert!(!status.present);
        assert_eq!(status.last_four, None);
    }

    #[test]
    fn reading_a_key_rejects_unknown_providers() {
        let store = test_store();

        let unknown = store
            .read_key("huggingface")
            .expect_err("an unknown provider must be rejected");
        assert!(matches!(unknown, SecretsError::UnknownProvider(ref id) if id == "huggingface"));
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn reads_a_stored_key_verbatim() {
        let store = test_store();
        let _cleanup = Cleanup {
            store: store.clone(),
            provider: "anthropic",
        };

        store
            .set_key("anthropic", "sk-ant-test-read-1234")
            .expect("the key should be stored");

        assert_eq!(
            store.read_key("anthropic").expect("the key should be read"),
            "sk-ant-test-read-1234"
        );
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn reading_an_absent_key_is_a_typed_missing_error() {
        let store = test_store();

        let missing = store
            .read_key("google")
            .expect_err("a missing credential must not read as a key");

        assert!(matches!(missing, SecretsError::KeyMissing));
        assert!(!missing.to_string().contains("sk-"));
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn saves_reports_and_deletes_a_key() {
        let store = test_store();
        let _cleanup = Cleanup {
            store: store.clone(),
            provider: "anthropic",
        };

        let saved = store
            .set_key("anthropic", "sk-ant-test-1234")
            .expect("the key should be stored");
        assert!(saved.present);
        assert_eq!(saved.last_four.as_deref(), Some("1234"));

        let status = store
            .key_status("anthropic")
            .expect("the key should be read");
        assert!(status.present);
        assert_eq!(status.last_four.as_deref(), Some("1234"));

        let deleted = store
            .delete_key("anthropic")
            .expect("the key should be deleted");
        assert!(!deleted.present);
        assert_eq!(deleted.last_four, None);

        let after = store
            .key_status("anthropic")
            .expect("a deleted credential reads absent");
        assert!(!after.present);
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn overwriting_a_key_reports_the_new_tail() {
        let store = test_store();
        let _cleanup = Cleanup {
            store: store.clone(),
            provider: "google",
        };

        store
            .set_key("google", "old-key-aaaa")
            .expect("the first key should store");
        let replaced = store
            .set_key("google", "new-key-bbbb")
            .expect("the second key should replace the first");

        assert_eq!(replaced.last_four.as_deref(), Some("bbbb"));
        assert_eq!(
            store
                .key_status("google")
                .expect("status should read")
                .last_four
                .as_deref(),
            Some("bbbb")
        );
    }
}
