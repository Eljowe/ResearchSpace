//! Row access for `sources` and `source_files`.
//!
//! Import writes both rows in one transaction: a source without its file row,
//! or a file row pointing at a source that was rolled back, is never visible.
//! Columns follow `docs/DATA-MODEL.md` section 2, which is normative.

use std::collections::HashSet;

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;
use thiserror::Error;

use super::DbError;

/// One PDF import, ready to become a `sources` row plus its `source_files` row.
pub struct ImportedSource<'a> {
    /// `sources.id`.
    pub id: &'a str,
    /// `source_files.id`; separate from the source id so later files can join.
    pub file_id: &'a str,
    /// Display title, derived from the file name until metadata arrives.
    pub title: &'a str,
    /// Minimal CSL-JSON; `csl_json` is authoritative for bibliographic data.
    pub csl_json: &'a str,
    /// Placeholder cite key; M1-02 replaces it once metadata exists.
    pub cite_key: &'a str,
    /// Lowercase hexadecimal SHA-256 of the PDF bytes.
    pub content_hash: &'a str,
    /// Path relative to the app data dir: `sources/<id>/original.pdf`.
    pub rel_path: &'a str,
    /// Size of the stored file in bytes.
    pub bytes: i64,
}

/// Returns the id of a live import with `content_hash`, if any.
///
/// Soft-deleted sources still count: their file row keeps the unique
/// `source_files.sha256` index, so re-importing the same bytes would fail.
pub fn find_source_id_by_content_hash(
    connection: &Connection,
    content_hash: &str,
) -> Result<Option<String>, DbError> {
    let source_id = connection
        .query_row(
            "SELECT id FROM sources WHERE content_hash = :content_hash ORDER BY added_at LIMIT 1",
            named_params! { ":content_hash": content_hash },
            |row| row.get(0),
        )
        .optional()?;
    Ok(source_id)
}

/// What the extraction cache needs from a `sources` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceContentHash {
    /// No live source has this id.
    Unknown,
    /// The row exists but has no `content_hash`: a metadata-only import has no
    /// file to extract, so it cannot have an extraction cache.
    Absent,
    /// The original PDF's SHA-256.
    Hash(String),
}

/// Reads one live source's `content_hash` for the extraction cache key.
///
/// An empty string counts as absent, matching the import path that only writes
/// a hash when bytes were stored.
pub fn find_live_source_content_hash(
    connection: &Connection,
    source_id: &str,
) -> Result<SourceContentHash, DbError> {
    let stored: Option<Option<String>> = connection
        .query_row(
            "SELECT content_hash FROM sources
              WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": source_id },
            |row| row.get(0),
        )
        .optional()?;

    Ok(match stored {
        None => SourceContentHash::Unknown,
        Some(Some(hash)) if !hash.is_empty() => SourceContentHash::Hash(hash),
        Some(_) => SourceContentHash::Absent,
    })
}

/// Inserts the `sources` and `source_files` rows in one transaction.
///
/// The row starts with no metadata (`metadata_incomplete = 1`,
/// `reading_status = 'unread'`); M1-01/M1-02 fill in CSL and derived columns.
pub fn insert_imported_source(
    connection: &Connection,
    record: &ImportedSource<'_>,
) -> Result<(), DbError> {
    let transaction = connection.unchecked_transaction()?;

    // One timestamp for both rows, in the format SQLite uses everywhere else.
    let timestamp: String =
        transaction.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;

    transaction.execute(
        "INSERT INTO sources (
             id, csl_json, cite_key, title, authors_text, content_hash, page_count,
             metadata_incomplete, reading_status, added_at, updated_at
         ) VALUES (
             :id, :csl_json, :cite_key, :title, '', :content_hash, NULL,
             1, 'unread', :added_at, :updated_at
         )",
        named_params! {
            ":id": record.id,
            ":csl_json": record.csl_json,
            ":cite_key": record.cite_key,
            ":title": record.title,
            ":content_hash": record.content_hash,
            ":added_at": timestamp,
            ":updated_at": timestamp,
        },
    )?;

    transaction.execute(
        "INSERT INTO source_files (
             id, source_id, role, rel_path, sha256, bytes, mime, imported_at
         ) VALUES (
             :file_id, :source_id, 'original', :rel_path, :sha256, :bytes,
             'application/pdf', :imported_at
         )",
        named_params! {
            ":file_id": record.file_id,
            ":source_id": record.id,
            ":rel_path": record.rel_path,
            ":sha256": record.content_hash,
            ":bytes": record.bytes,
            ":imported_at": timestamp,
        },
    )?;

    transaction.commit()?;
    Ok(())
}

/// Failures from a source delete. An unknown or already deleted id is
/// `NotFound`, which the command maps to `E_NOT_FOUND`.
#[derive(Debug, Error)]
pub enum SourceDeleteError {
    #[error("no live source with id {0}")]
    NotFound(String),
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<rusqlite::Error> for SourceDeleteError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(DbError::from(error))
    }
}

/// Soft-deletes one live source in a transaction.
///
/// Only `sources.deleted_at` is written. The `sources/<id>/` tree, `source_files`
/// rows, briefs, notes, and annotations stay, so `maintenance.purge` can remove
/// them later (`docs/DATA-MODEL.md`, "Delete paper"). A source that is unknown or
/// already deleted is `NotFound`, so a second delete cannot silently succeed.
pub fn soft_delete_source(
    connection: &Connection,
    source_id: &str,
) -> Result<(), SourceDeleteError> {
    let transaction = connection.unchecked_transaction()?;

    let deleted = transaction.execute(
        "UPDATE sources
            SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = :id AND deleted_at IS NULL",
        named_params! { ":id": source_id },
    )?;

    if deleted == 0 {
        return Err(SourceDeleteError::NotFound(source_id.to_string()));
    }

    transaction.commit()?;
    Ok(())
}

/// One `sources` row after a metadata edit, serialised to the renderer.
///
/// Mirrors `sourceMetadataSchema` in `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceMetadataRow {
    pub id: String,
    /// Parsed `csl_json`, not the stored TEXT.
    pub csl: Value,
    pub cite_key: String,
    pub title: String,
    pub authors: String,
    pub year: Option<i64>,
    pub container: Option<String>,
    pub doi: Option<String>,
    pub url: Option<String>,
    pub metadata_incomplete: bool,
    pub updated_at: String,
}

/// Failures from a metadata edit. Validation carries the failing CSL field so
/// the command can attach it to `CommandError.details`.
#[derive(Debug, Error)]
pub enum SourceMetadataError {
    #[error("{message}")]
    Validation { field: String, message: String },
    #[error("no source with id {0}")]
    NotFound(String),
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<rusqlite::Error> for SourceMetadataError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(DbError::from(error))
    }
}

/// CSL item types this app accepts; mirrors `CSL_ITEM_TYPES` in
/// `src/lib/csl/schema.ts` and the mapping in `docs/EXPORT.md` section 3.
const CSL_ITEM_TYPES: &[&str] = &[
    "article-journal",
    "article",
    "paper-conference",
    "book",
    "chapter",
    "thesis",
    "report",
    "webpage",
    "manuscript",
    "preprint",
    "document",
    "other",
];

/// Words skipped when picking a cite-key keyword, mirroring `citeKey.ts`.
const STOPWORDS: &[&str] = &[
    "a", "an", "the", "on", "of", "in", "for", "and", "to", "with", "is", "are", "at", "by",
    "from", "as",
];

/// The columns written alongside `csl_json`, plus the completeness flag.
struct DerivedMetadata {
    title: String,
    authors: String,
    year: Option<i64>,
    container: Option<String>,
    doi: Option<String>,
    url: Option<String>,
    abstract_text: Option<String>,
    metadata_complete: bool,
}

/// Updates `csl_json`, the derived columns, `metadata_incomplete`, and an
/// untouched import placeholder cite key in one transaction.
///
/// Validation runs inside the transaction: a bad date or missing title leaves
/// the existing row exactly as it was. A cite key the user renamed is never
/// touched; only `import-<8 hex>` placeholders are regenerated.
pub fn update_source_metadata(
    connection: &Connection,
    source_id: &str,
    csl: &Value,
) -> Result<SourceMetadataRow, SourceMetadataError> {
    let transaction = connection.unchecked_transaction()?;

    let current_key: Option<String> = transaction
        .query_row(
            "SELECT cite_key FROM sources WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": source_id },
            |row| row.get(0),
        )
        .optional()?;
    let Some(current_key) = current_key else {
        return Err(SourceMetadataError::NotFound(source_id.to_string()));
    };

    let derived = validate_csl(csl)?;

    let timestamp: String =
        transaction.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;

    let cite_key = if is_placeholder_cite_key(&current_key) {
        let existing = existing_cite_keys(&transaction, source_id)?;
        generate_cite_key(csl, &derived, &existing)
    } else {
        current_key
    };

    let csl_json = serde_json::to_string(csl).map_err(|error| {
        SourceMetadataError::Db(DbError::Config(format!(
            "the CSL record could not be serialised: {error}"
        )))
    })?;

    transaction.execute(
        "UPDATE sources
            SET csl_json = :csl_json,
                cite_key = :cite_key,
                title = :title,
                authors_text = :authors,
                year = :year,
                container = :container,
                doi = :doi,
                url = :url,
                abstract = :abstract,
                metadata_incomplete = :metadata_incomplete,
                updated_at = :updated_at
          WHERE id = :id",
        named_params! {
            ":csl_json": csl_json,
            ":cite_key": cite_key,
            ":title": derived.title,
            ":authors": derived.authors,
            ":year": derived.year,
            ":container": derived.container,
            ":doi": derived.doi,
            ":url": derived.url,
            ":abstract": derived.abstract_text,
            ":metadata_incomplete": i64::from(!derived.metadata_complete),
            ":updated_at": timestamp,
            ":id": source_id,
        },
    )?;

    let stored = transaction.query_row(
        "SELECT id, csl_json, cite_key, title, authors_text, year, container, doi, url,
                metadata_incomplete, updated_at
           FROM sources WHERE id = :id",
        named_params! { ":id": source_id },
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<i64>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, i64>(9)?,
                row.get::<_, String>(10)?,
            ))
        },
    )?;

    let parsed_csl: Value = serde_json::from_str(&stored.1).map_err(|error| {
        SourceMetadataError::Db(DbError::Config(format!(
            "the stored CSL record could not be parsed: {error}"
        )))
    })?;

    let row = SourceMetadataRow {
        id: stored.0,
        csl: parsed_csl,
        cite_key: stored.2,
        title: stored.3,
        authors: stored.4,
        year: stored.5,
        container: stored.6,
        doi: stored.7,
        url: stored.8,
        metadata_incomplete: stored.9 != 0,
        updated_at: stored.10,
    };

    transaction.commit()?;
    Ok(row)
}

fn invalid(field: impl Into<String>, message: impl Into<String>) -> SourceMetadataError {
    SourceMetadataError::Validation {
        field: field.into(),
        message: message.into(),
    }
}

/// Mirrors `cslItemSchema` in `src/lib/csl/schema.ts`: known type, non-empty
/// title, structured names, string fields, and strict date parts.
fn validate_csl(csl: &Value) -> Result<DerivedMetadata, SourceMetadataError> {
    let object = csl
        .as_object()
        .ok_or_else(|| invalid("csl", "CSL metadata must be a JSON object."))?;

    match object.get("type") {
        Some(Value::String(item_type)) if CSL_ITEM_TYPES.contains(&item_type.as_str()) => {}
        Some(Value::String(_)) => {
            return Err(invalid("type", "The CSL item type is not supported."));
        }
        _ => return Err(invalid("type", "A CSL item type is required.")),
    }

    let title = non_empty_text(object.get("title"))
        .ok_or_else(|| invalid("title", "A title is required."))?
        .to_string();

    if let Some(id) = object.get("id") {
        if !id.is_null() && !id.is_string() {
            return Err(invalid("id", "The CSL id must be a string."));
        }
    }

    for key in [
        "container-title",
        "page",
        "volume",
        "issue",
        "DOI",
        "URL",
        "abstract",
    ] {
        if let Some(value) = object.get(key) {
            if !value.is_null() && !value.is_string() {
                return Err(invalid(
                    key,
                    format!("CSL field \"{key}\" must be a string."),
                ));
            }
        }
    }

    let mut authors = Vec::new();
    let mut has_family_author = false;
    if let Some(author) = object.get("author") {
        if !author.is_null() {
            let names = author
                .as_array()
                .ok_or_else(|| invalid("author", "CSL authors must be an array."))?;
            for name in names {
                let name = name
                    .as_object()
                    .ok_or_else(|| invalid("author", "Each CSL author must be an object."))?;
                for key in ["family", "given", "literal", "suffix"] {
                    if let Some(value) = name.get(key) {
                        if !value.is_null() && !value.is_string() {
                            return Err(invalid(
                                format!("author.{key}"),
                                format!("CSL author.{key} must be a string."),
                            ));
                        }
                    }
                }
                if non_empty_text(name.get("family")).is_some() {
                    has_family_author = true;
                }
                if let Some(formatted) = format_csl_name(name) {
                    authors.push(formatted);
                }
            }
        }
    }

    let year = match object.get("issued") {
        None | Some(Value::Null) => None,
        Some(value) => validate_issued(value)?,
    };

    let container = non_empty_text(object.get("container-title")).map(str::to_string);
    let doi = non_empty_text(object.get("DOI")).map(str::to_string);
    let url = non_empty_text(object.get("URL")).map(str::to_string);
    let abstract_text = non_empty_text(object.get("abstract")).map(str::to_string);

    let metadata_complete = !title.is_empty()
        && has_family_author
        && year.is_some()
        && (container.is_some() || doi.is_some() || url.is_some());

    Ok(DerivedMetadata {
        title,
        authors: authors.join("; "),
        year,
        container,
        doi,
        url,
        abstract_text,
        metadata_complete,
    })
}

fn validate_issued(value: &Value) -> Result<Option<i64>, SourceMetadataError> {
    let object = value
        .as_object()
        .ok_or_else(|| invalid("issued", "CSL issued must be an object."))?;

    let mut year = match object.get("year") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_i64()
                .ok_or_else(|| invalid("issued.year", "The issued year must be an integer."))?,
        ),
    };

    match object.get("date-parts") {
        None | Some(Value::Null) => {}
        Some(value) => {
            let dates = value
                .as_array()
                .ok_or_else(|| invalid("issued.date-parts", "CSL date-parts must be an array."))?;
            if dates.is_empty() {
                return Err(invalid(
                    "issued.date-parts",
                    "CSL date-parts must contain at least one date.",
                ));
            }

            for date in dates {
                let parts = date.as_array().ok_or_else(|| {
                    invalid(
                        "issued.date-parts",
                        "Each CSL date must be an array of numbers.",
                    )
                })?;
                if parts.is_empty() || parts.len() > 4 {
                    return Err(invalid(
                        "issued.date-parts",
                        "Each CSL date must have 1-4 numbers.",
                    ));
                }

                let mut numbers = Vec::with_capacity(parts.len());
                for part in parts {
                    let number = part.as_i64().ok_or_else(|| {
                        invalid(
                            "issued.date-parts",
                            "Each CSL date part must be an integer.",
                        )
                    })?;
                    if number < 1 {
                        return Err(invalid(
                            "issued.date-parts",
                            "CSL date parts must be positive integers.",
                        ));
                    }
                    numbers.push(number);
                }

                if let Some(month) = numbers.get(1) {
                    if !(1..=12).contains(month) {
                        return Err(invalid(
                            "issued.date-parts",
                            "The month must be between 1 and 12.",
                        ));
                    }
                }
                if let Some(day) = numbers.get(2) {
                    if !(1..=31).contains(day) {
                        return Err(invalid(
                            "issued.date-parts",
                            "The day must be between 1 and 31.",
                        ));
                    }
                }
            }

            if let Some(first) = dates
                .first()
                .and_then(Value::as_array)
                .and_then(|parts| parts.first())
                .and_then(Value::as_i64)
            {
                year = Some(first);
            }
        }
    }

    Ok(year)
}

fn non_empty_text(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn format_csl_name(name: &serde_json::Map<String, Value>) -> Option<String> {
    let family = non_empty_text(name.get("family"));
    let given = non_empty_text(name.get("given"));
    match (family, given) {
        (Some(family), Some(given)) => Some(format!("{family}, {given}")),
        (Some(family), None) => Some(family.to_string()),
        (None, _) => non_empty_text(name.get("literal")).map(str::to_string),
    }
}

fn is_placeholder_cite_key(key: &str) -> bool {
    let Some(short) = key.strip_prefix("import-") else {
        return false;
    };
    short.len() == 8 && short.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn existing_cite_keys(
    connection: &Connection,
    source_id: &str,
) -> Result<HashSet<String>, DbError> {
    let mut statement = connection
        .prepare("SELECT cite_key FROM sources WHERE deleted_at IS NULL AND id <> :id")?;
    let keys = statement
        .query_map(named_params! { ":id": source_id }, |row| row.get(0))?
        .collect::<Result<HashSet<String>, _>>()?;
    Ok(keys)
}

/// `firstAuthorFamily + year + firstSignificantTitleWord`, with `a`/`b`
/// suffixes inserted after the year on collision (see `docs/EXPORT.md` §5).
fn generate_cite_key(csl: &Value, derived: &DerivedMetadata, existing: &HashSet<String>) -> String {
    let (family, year, keyword) = cite_key_parts(csl, derived);
    let base = format!("{family}{year}{keyword}");
    if !existing.contains(&base) {
        return base;
    }

    let mut index = 0usize;
    loop {
        let candidate = format!("{family}{year}{}{keyword}", suffix_letters(index));
        if !existing.contains(&candidate) {
            return candidate;
        }
        index += 1;
    }
}

fn cite_key_parts(csl: &Value, derived: &DerivedMetadata) -> (String, String, String) {
    let first_author = csl
        .get("author")
        .and_then(Value::as_array)
        .and_then(|names| names.first());

    let family_raw = first_author
        .and_then(Value::as_object)
        .and_then(|name| {
            non_empty_text(name.get("literal")).or_else(|| non_empty_text(name.get("family")))
        })
        .unwrap_or("");
    let family = {
        let word = ascii_word(family_raw);
        if word.is_empty() {
            "anon".to_string()
        } else {
            word
        }
    };

    let year = derived
        .year
        .map_or_else(|| "nd".to_string(), |year| year.to_string());
    let keyword = title_keyword(non_empty_text(csl.get("title")).unwrap_or(""));

    (family, year, keyword)
}

fn title_keyword(title: &str) -> String {
    for word in title.split_whitespace() {
        let cleaned = ascii_word(word);
        if cleaned.is_empty() {
            continue;
        }
        if STOPWORDS.contains(&word.to_lowercase().as_str()) {
            continue;
        }
        return cleaned;
    }
    "untitled".to_string()
}

/// Lowercases, folds common Latin diacritics, and drops everything that is not
/// an ASCII letter or digit. Mirrors `asciiWord` in `src/lib/csl/citeKey.ts`.
fn ascii_word(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    for character in value.chars() {
        let lowered = character.to_lowercase().next().unwrap_or(character);
        let folded = match lowered {
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => 'a',
            'ç' | 'ć' | 'č' => 'c',
            'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ė' | 'ę' => 'e',
            'ì' | 'í' | 'î' | 'ï' | 'ī' => 'i',
            'ñ' | 'ń' => 'n',
            'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' => 'o',
            'ù' | 'ú' | 'û' | 'ü' | 'ū' => 'u',
            'ý' | 'ÿ' => 'y',
            other => other,
        };
        if folded.is_ascii_alphanumeric() {
            output.push(folded);
        }
    }
    output
}

/// 0 -> `a`, 25 -> `z`, 26 -> `aa`, 27 -> `ab`.
fn suffix_letters(index: usize) -> String {
    let mut remaining = index;
    let mut letters = String::new();
    loop {
        letters.push((b'a' + (remaining % 26) as u8) as char);
        if remaining < 26 {
            break;
        }
        remaining = remaining / 26 - 1;
    }
    letters.chars().rev().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Db, DB_FILE_NAME};
    use crate::testing::TempDir;
    use rusqlite::params;
    use serde_json::json;

    fn open(prefix: &str) -> (TempDir, Db) {
        let temp = TempDir::new(prefix);
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
        (temp, db)
    }

    fn insert_source(db: &Db, id: &str, cite_key: &str, csl: &Value) {
        let csl_json = csl.to_string();
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO sources (id, csl_json, cite_key, title, metadata_incomplete)
                 VALUES (?1, ?2, ?3, ?4, 1)",
                params![id, csl_json, cite_key, "Placeholder"],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    #[derive(Debug, PartialEq)]
    struct Stored {
        csl_json: String,
        cite_key: String,
        title: String,
        authors_text: String,
        year: Option<i64>,
        container: Option<String>,
        metadata_incomplete: i64,
    }

    fn stored(db: &Db, id: &str) -> Stored {
        db.with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT csl_json, cite_key, title, authors_text, year, container,
                        metadata_incomplete
                   FROM sources WHERE id = ?1",
                params![id],
                |row| {
                    Ok(Stored {
                        csl_json: row.get(0)?,
                        cite_key: row.get(1)?,
                        title: row.get(2)?,
                        authors_text: row.get(3)?,
                        year: row.get(4)?,
                        container: row.get(5)?,
                        metadata_incomplete: row.get(6)?,
                    })
                },
            )?)
        })
        .expect("the source row should be readable")
    }

    fn full_csl() -> Value {
        json!({
            "id": "src-1",
            "type": "article-journal",
            "title": "Attention Is All You Need",
            "author": [
                { "family": "Vaswani", "given": "Ashish" },
                { "family": "Shazeer", "given": "Noam" }
            ],
            "issued": { "date-parts": [[2017]] },
            "container-title": "NeurIPS",
            "DOI": "10.5555/3295222"
        })
    }

    fn update(db: &Db, id: &str, csl: &Value) -> Result<SourceMetadataRow, SourceMetadataError> {
        db.with_connection(|connection| Ok(update_source_metadata(connection, id, csl)))
            .expect("the connection should be available")
    }

    #[test]
    fn writes_csl_derived_columns_and_clears_incomplete_in_one_transaction() {
        let (_temp, db) = open("sources-update");
        insert_source(
            &db,
            "src-1",
            "import-0123abcd",
            &json!({ "id": "src-1", "type": "document", "title": "Placeholder" }),
        );

        let row = update(&db, "src-1", &full_csl()).expect("the update should succeed");

        assert_eq!(row.id, "src-1");
        assert_eq!(row.title, "Attention Is All You Need");
        assert_eq!(row.authors, "Vaswani, Ashish; Shazeer, Noam");
        assert_eq!(row.year, Some(2017));
        assert_eq!(row.container.as_deref(), Some("NeurIPS"));
        assert_eq!(row.doi.as_deref(), Some("10.5555/3295222"));
        assert!(!row.metadata_incomplete);
        assert_eq!(row.cite_key, "vaswani2017attention");

        let stored = stored(&db, "src-1");
        assert_eq!(stored.title, "Attention Is All You Need");
        assert_eq!(stored.authors_text, "Vaswani, Ashish; Shazeer, Noam");
        assert_eq!(stored.year, Some(2017));
        assert_eq!(stored.container.as_deref(), Some("NeurIPS"));
        assert_eq!(stored.metadata_incomplete, 0);
        assert_eq!(stored.cite_key, "vaswani2017attention");
        assert_eq!(
            serde_json::from_str::<Value>(&stored.csl_json).expect("stored CSL should parse"),
            full_csl()
        );
    }

    #[test]
    fn leaves_the_row_untouched_when_the_csl_is_invalid() {
        let (_temp, db) = open("sources-rollback");
        insert_source(
            &db,
            "src-1",
            "import-0123abcd",
            &json!({ "id": "src-1", "type": "document", "title": "Placeholder" }),
        );
        let before = stored(&db, "src-1");

        let invalid = json!({
            "id": "src-1",
            "type": "article-journal",
            "title": "Attention Is All You Need",
            "author": [{ "family": "Vaswani", "given": "Ashish" }],
            "issued": { "date-parts": [[2017, 13]] },
            "container-title": "NeurIPS"
        });
        let error = update(&db, "src-1", &invalid).expect_err("a bad month must be rejected");

        assert!(
            matches!(error, SourceMetadataError::Validation { ref field, .. } if field == "issued.date-parts")
        );
        assert_eq!(stored(&db, "src-1"), before, "nothing may be written");
    }

    #[test]
    fn rejects_invalid_date_parts() {
        let (_temp, db) = open("sources-dates");
        insert_source(
            &db,
            "src-1",
            "import-0123abcd",
            &json!({ "id": "src-1", "type": "document", "title": "Placeholder" }),
        );

        let cases = [
            json!({ "date-parts": [[2020, 13]] }),
            json!({ "date-parts": [[2020, 1, 32]] }),
            json!({ "date-parts": [[2020, 1, 1, 1, 1]] }),
            json!({ "date-parts": [] }),
            json!({ "date-parts": [2020] }),
            json!({ "date-parts": [[2020, 0]] }),
            json!({ "year": "2020" }),
        ];

        for issued in cases {
            let mut csl = full_csl();
            csl["issued"] = issued.clone();
            let error =
                update(&db, "src-1", &csl).expect_err("an invalid issued date must be rejected");
            assert!(
                matches!(error, SourceMetadataError::Validation { ref field, .. } if field.starts_with("issued")),
                "unexpected error for {issued}: {error:?}"
            );
        }
    }

    #[test]
    fn rejects_an_empty_title_and_an_unknown_type() {
        let (_temp, db) = open("sources-fields");
        insert_source(
            &db,
            "src-1",
            "import-0123abcd",
            &json!({ "id": "src-1", "type": "document", "title": "Placeholder" }),
        );

        let mut empty_title = full_csl();
        empty_title["title"] = json!("   ");
        let error = update(&db, "src-1", &empty_title).expect_err("an empty title is invalid");
        assert!(
            matches!(error, SourceMetadataError::Validation { ref field, .. } if field == "title")
        );

        let mut unknown_type = full_csl();
        unknown_type["type"] = json!("hologram");
        let error = update(&db, "src-1", &unknown_type).expect_err("an unknown type is invalid");
        assert!(
            matches!(error, SourceMetadataError::Validation { ref field, .. } if field == "type")
        );
    }

    #[test]
    fn keeps_a_cite_key_the_user_renamed() {
        let (_temp, db) = open("sources-renamed");
        insert_source(
            &db,
            "src-1",
            "my-own-key",
            &json!({ "id": "src-1", "type": "document", "title": "Placeholder" }),
        );

        let row = update(&db, "src-1", &full_csl()).expect("the update should succeed");

        assert_eq!(row.cite_key, "my-own-key");
        assert_eq!(stored(&db, "src-1").cite_key, "my-own-key");
    }

    #[test]
    fn suffixes_a_regenerated_key_on_collision() {
        let (_temp, db) = open("sources-collision");
        insert_source(
            &db,
            "src-existing",
            "vaswani2017attention",
            &json!({ "id": "src-existing", "type": "document", "title": "Existing" }),
        );
        insert_source(
            &db,
            "src-2",
            "import-00000002",
            &json!({ "id": "src-2", "type": "document", "title": "Second" }),
        );
        insert_source(
            &db,
            "src-3",
            "import-00000003",
            &json!({ "id": "src-3", "type": "document", "title": "Third" }),
        );

        let second = update(&db, "src-2", &full_csl()).expect("the second update should succeed");
        assert_eq!(second.cite_key, "vaswani2017aattention");

        // The unique DOI index would reject a second identical record; the
        // cite-key collision is what this test exercises.
        let mut third_csl = full_csl();
        third_csl
            .as_object_mut()
            .expect("CSL is an object")
            .remove("DOI");
        let third = update(&db, "src-3", &third_csl).expect("the third update should succeed");
        assert_eq!(third.cite_key, "vaswani2017battention");
    }

    #[test]
    fn reports_an_unknown_source() {
        let (_temp, db) = open("sources-missing");

        let error = update(&db, "missing", &full_csl()).expect_err("a missing id must fail");

        assert!(matches!(error, SourceMetadataError::NotFound(ref id) if id == "missing"));
    }

    #[test]
    fn soft_deletes_a_live_source_once() {
        let (_temp, db) = open("sources-soft-delete");
        insert_source(
            &db,
            "src-1",
            "import-0123abcd",
            &json!({ "id": "src-1", "type": "document", "title": "Placeholder" }),
        );

        db.with_connection(|connection| Ok(soft_delete_source(connection, "src-1")))
            .expect("the connection should be available")
            .expect("the first delete should succeed");

        let deleted_at: Option<String> = db
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT deleted_at FROM sources WHERE id = 'src-1'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("the row should be readable");
        assert!(deleted_at.is_some(), "the row must keep its tombstone");

        let again = db
            .with_connection(|connection| Ok(soft_delete_source(connection, "src-1")))
            .expect("the connection should be available");
        assert!(matches!(again, Err(SourceDeleteError::NotFound(ref id)) if id == "src-1"));

        let missing = db
            .with_connection(|connection| Ok(soft_delete_source(connection, "missing")))
            .expect("the connection should be available");
        assert!(matches!(missing, Err(SourceDeleteError::NotFound(ref id)) if id == "missing"));
    }

    #[test]
    fn regenerates_only_the_import_placeholder_shape() {
        for key in ["import-0123abcd", "import-ABCDEF12"] {
            assert!(
                is_placeholder_cite_key(key),
                "{key} should be a placeholder"
            );
        }
        for key in [
            "import-0123abc",
            "import-0123abcde",
            "import-zzzzzzzz",
            "vaswani2017attention",
            "import-",
        ] {
            assert!(!is_placeholder_cite_key(key), "{key} is not a placeholder");
        }
    }
}
