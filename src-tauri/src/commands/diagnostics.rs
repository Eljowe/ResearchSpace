//! Density diagnostics for one source (TASKS M6-01).
//!
//! The renderer extracts text with pdf.js and already knows the page count, how
//! many pages carry text and the total character count. It sends those three
//! numbers here so the verdict is made once, by the backend's threshold, rather
//! than only in the UI. The command never opens the PDF: extraction belongs to
//! the renderer (`src/services/pdf/extract.ts`).
//!
//! The payload is `{ sourceId, pages, textPages, totalChars }` and the result is
//! `PdfDensity` from `src-tauri/src/ingest/diagnostics.rs`, mirrored by
//! `pdfDensitySchema` in `src/services/contracts.ts`.

use rusqlite::{Connection, OptionalExtension};
use tauri::State;

use crate::db::{Db, DbError};
use crate::error::CommandError;
use crate::ingest::diagnostics::{self, PdfDensity};

/// Largest page count accepted from the renderer; a guard on the arithmetic,
/// not a product limit (M6-02 owns hard page caps).
pub const MAX_PAGES: u32 = 100_000;

#[tauri::command]
pub fn pdf_density_check(
    db: State<'_, Db>,
    source_id: String,
    pages: u32,
    text_pages: u32,
    total_chars: u64,
) -> Result<PdfDensity, CommandError> {
    let source_id = source_id.trim();
    validate_density_input(source_id, pages, text_pages)?;

    let exists = db
        .with_connection(|connection| source_exists(connection, source_id))
        .map_err(|error| {
            CommandError::internal("The library database could not check the source.")
                .with_details(serde_json::json!({ "reason": error.to_string() }))
        })?;
    if !exists {
        return Err(CommandError::not_found(format!(
            "No source with id {source_id}."
        )));
    }

    Ok(diagnostics::text_density(pages, text_pages, total_chars))
}

fn validate_density_input(
    source_id: &str,
    pages: u32,
    text_pages: u32,
) -> Result<(), CommandError> {
    if source_id.is_empty() {
        return Err(CommandError::validation("A source id is required.")
            .with_details(serde_json::json!({ "field": "sourceId" })));
    }
    if pages > MAX_PAGES {
        return Err(
            CommandError::validation("That page count is not plausible.")
                .with_details(serde_json::json!({ "field": "pages", "max": MAX_PAGES })),
        );
    }
    if text_pages > pages {
        return Err(
            CommandError::validation("The text-page count cannot exceed the page count.")
                .with_details(serde_json::json!({ "field": "textPages" })),
        );
    }
    Ok(())
}

/// True when a live (not soft-deleted) source row has that id.
fn source_exists(connection: &Connection, source_id: &str) -> Result<bool, DbError> {
    let found: Option<i64> = connection
        .query_row(
            "SELECT 1 FROM sources WHERE id = ?1 AND deleted_at IS NULL",
            [source_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::sources::{insert_imported_source, ImportedSource};
    use crate::db::DB_FILE_NAME;
    use crate::error::ErrorCode;
    use crate::testing::TempDir;

    fn seed_source(db: &Db, id: &str) {
        db.with_connection(|connection| {
            insert_imported_source(
                connection,
                &ImportedSource {
                    id,
                    file_id: "file-1",
                    title: "A paper",
                    csl_json: r#"{"id":"src-1","type":"document","title":"A paper"}"#,
                    cite_key: "import-src1",
                    content_hash: "abc123",
                    rel_path: "sources/src-1/original.pdf",
                    bytes: 10,
                },
            )
        })
        .expect("seeding should work");
    }

    #[test]
    fn accepts_realistic_counts_only() {
        assert!(validate_density_input("src-1", 20, 20).is_ok());
        assert!(validate_density_input("src-1", 1, 0).is_ok());

        let empty_id =
            validate_density_input("  ".trim(), 1, 1).expect_err("a blank id must be rejected");
        assert_eq!(empty_id.code, ErrorCode::Validation);

        let too_many = validate_density_input("src-1", MAX_PAGES + 1, 1)
            .expect_err("an implausible page count must be rejected");
        assert_eq!(too_many.code, ErrorCode::Validation);

        let impossible =
            validate_density_input("src-1", 3, 4).expect_err("text pages cannot exceed pages");
        assert_eq!(impossible.code, ErrorCode::Validation);
    }

    #[test]
    fn only_a_live_source_counts_as_present() {
        let temp = TempDir::new("diagnostics-command");
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
        seed_source(&db, "src-1");

        let present = db
            .with_connection(|connection| source_exists(connection, "src-1"))
            .expect("the lookup should run");
        assert!(present);

        let absent = db
            .with_connection(|connection| source_exists(connection, "src-missing"))
            .expect("the lookup should run");
        assert!(!absent);

        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                 WHERE id = 'src-1'",
                [],
            )?;
            Ok(())
        })
        .expect("soft deleting should work");
        let soft_deleted = db
            .with_connection(|connection| source_exists(connection, "src-1"))
            .expect("the lookup should run");
        assert!(!soft_deleted, "a soft-deleted source is not a target");
    }

    #[test]
    fn a_flagged_verdict_carries_the_documented_code() {
        let density = diagnostics::text_density(20, 20, 400);
        assert!(density.flagged);
        assert_eq!(density.code, Some(ErrorCode::PdfNoText.as_str()));
    }
}
