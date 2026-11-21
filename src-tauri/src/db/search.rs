//! Full-text search over papers and notes.
//!
//! `source_fts` and `note_fts` are maintained by triggers in
//! `src-tauri/migrations/0001_init.sql`; extraction fills `source_fts.body`
//! explicitly (`docs/DATA-MODEL.md` section 3). Both tables rank with `bm25`
//! (lower is better) and produce snippets marked with `[` `]`.
//!
//! User input never reaches FTS5 as syntax. `fts_match_query` keeps only
//! alphanumeric tokens, quotes each one, and joins them with `OR`, so an empty,
//! exotic, or operator-shaped query produces an empty result set instead of a
//! syntax error. Soft-deleted rows are joined out on every read.

use std::collections::HashSet;

use rusqlite::{named_params, Connection};
use serde::Serialize;

use super::DbError;

/// Longest snippet window, in tokens, returned to the renderer.
const SNIPPET_TOKENS: i64 = 12;
/// Most tokens quoted from one query; keeps MATCH expressions small.
const MAX_QUERY_TOKENS: usize = 32;
/// Most hits returned by one search, mirroring the `LIMIT 50` in the data model.
pub const MAX_SEARCH_LIMIT: u32 = 50;

/// Which table a hit came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchKind {
    Source,
    Note,
}

/// One merged search hit; mirrors `searchHitSchema` in
/// `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub kind: SearchKind,
    pub id: String,
    pub title: String,
    pub snippet: String,
    /// `bm25` score; lower means more relevant.
    pub score: f64,
}

/// Builds a safe FTS5 expression from arbitrary user input.
///
/// Returns `None` when the input contains no alphanumeric token, which the
/// caller treats as "no results" without touching SQLite.
fn fts_match_query(query: &str) -> Option<String> {
    let mut seen = HashSet::new();
    let mut tokens = Vec::new();

    for token in query
        .split(|character: char| !(character.is_alphanumeric() || character == '_'))
        .filter(|token| !token.is_empty())
    {
        let key = token.to_lowercase();
        if !seen.insert(key) {
            continue;
        }

        let shortened: String = token.chars().take(64).collect();
        tokens.push(format!("\"{shortened}\""));

        if tokens.len() >= MAX_QUERY_TOKENS {
            break;
        }
    }

    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" OR "))
    }
}

fn source_hits(
    connection: &Connection,
    match_query: &str,
    limit: i64,
    project_id: Option<&str>,
) -> Result<Vec<SearchHit>, DbError> {
    let mut statement = connection.prepare(
        "SELECT 'source', source_fts.source_id, s.title,
                snippet(source_fts, -1, '[', ']', '…', :snippet_tokens),
                bm25(source_fts)
           FROM source_fts
           JOIN sources s ON s.id = source_fts.source_id
          WHERE source_fts MATCH :match_query
            AND s.deleted_at IS NULL
            AND (
              :project_id IS NULL OR EXISTS (
                SELECT 1 FROM project_sources ps
                 WHERE ps.project_id = :project_id AND ps.source_id = s.id
              )
            )
          ORDER BY bm25(source_fts), source_fts.source_id
          LIMIT :limit",
    )?;

    let hits = statement
        .query_map(
            named_params! {
                ":match_query": match_query,
                ":snippet_tokens": SNIPPET_TOKENS,
                ":limit": limit,
                ":project_id": project_id,
            },
            |row| {
                Ok(SearchHit {
                    kind: SearchKind::Source,
                    id: row.get(1)?,
                    title: row.get(2)?,
                    snippet: row.get(3)?,
                    score: row.get(4)?,
                })
            },
        )?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(hits)
}

fn note_hits(
    connection: &Connection,
    match_query: &str,
    limit: i64,
    project_id: Option<&str>,
) -> Result<Vec<SearchHit>, DbError> {
    let mut statement = connection.prepare(
        "SELECT 'note', note_fts.note_id, n.title,
                snippet(note_fts, -1, '[', ']', '…', :snippet_tokens),
                bm25(note_fts)
           FROM note_fts
           JOIN notes n ON n.id = note_fts.note_id
          WHERE note_fts MATCH :match_query
            AND n.deleted_at IS NULL
            AND (
              :project_id IS NULL OR n.project_id IS NULL OR n.project_id = :project_id
            )
          ORDER BY bm25(note_fts), note_fts.note_id
          LIMIT :limit",
    )?;

    let hits = statement
        .query_map(
            named_params! {
                ":match_query": match_query,
                ":snippet_tokens": SNIPPET_TOKENS,
                ":limit": limit,
                ":project_id": project_id,
            },
            |row| {
                Ok(SearchHit {
                    kind: SearchKind::Note,
                    id: row.get(1)?,
                    title: row.get(2)?,
                    snippet: row.get(3)?,
                    score: row.get(4)?,
                })
            },
        )?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(hits)
}

/// Searches both FTS tables and returns one merged, bm25-ranked list.
///
/// An empty or tokenless query returns an empty list. `limit` is clamped to
/// `1..=MAX_SEARCH_LIMIT`; each table is read up to that limit and the merged
/// list is truncated, so a query that matches many papers cannot starve notes.
///
/// `project_id` scopes the hits the way the library list is scoped: paper hits
/// must be members of the project (`project_sources`), and a note hit must be
/// either unfiled (`project_id IS NULL`) or filed under the same project. An id
/// no project owns matches nothing; `None` is the pre-projects behaviour.
pub fn search_all(
    connection: &Connection,
    query: &str,
    limit: u32,
    project_id: Option<&str>,
) -> Result<Vec<SearchHit>, DbError> {
    let Some(match_query) = fts_match_query(query) else {
        return Ok(Vec::new());
    };

    let limit = limit.clamp(1, MAX_SEARCH_LIMIT);
    let fetch = i64::from(limit);

    let mut hits = source_hits(connection, &match_query, fetch, project_id)?;
    hits.extend(note_hits(connection, &match_query, fetch, project_id)?);

    hits.sort_by(|left, right| {
        left.score
            .total_cmp(&right.score)
            .then_with(|| kind_order(left.kind).cmp(&kind_order(right.kind)))
            .then_with(|| left.id.cmp(&right.id))
    });
    hits.truncate(limit as usize);
    Ok(hits)
}

fn kind_order(kind: SearchKind) -> u8 {
    match kind {
        SearchKind::Source => 0,
        SearchKind::Note => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Db, DB_FILE_NAME};
    use crate::testing::TempDir;
    use rusqlite::params;

    fn open(prefix: &str) -> (TempDir, Db) {
        let temp = TempDir::new(prefix);
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
        (temp, db)
    }

    fn insert_source(db: &Db, id: &str, title: &str, authors: &str, body: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO sources (id, csl_json, cite_key, title, authors_text, abstract)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![id, r#"{"id":"x"}"#, format!("key-{id}"), title, authors, ""],
            )?;
            connection.execute(
                "UPDATE source_fts SET body = ?1 WHERE source_id = ?2",
                params![body, id],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    fn insert_note(db: &Db, id: &str, title: &str, body: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO notes (id, title, body_md) VALUES (?1, ?2, ?3)",
                params![id, title, body],
            )?;
            Ok(())
        })
        .expect("the note row should insert");
    }

    fn search(db: &Db, query: &str, limit: u32) -> Vec<SearchHit> {
        search_scoped(db, query, limit, None)
    }

    fn search_scoped(db: &Db, query: &str, limit: u32, project: Option<&str>) -> Vec<SearchHit> {
        db.with_connection(|connection| search_all(connection, query, limit, project))
            .expect("the search should run")
    }

    #[test]
    fn seeds_fifty_sources_and_ten_notes_and_searches_both_tables() {
        let (_temp, db) = open("search-seed");
        for index in 0..50 {
            insert_source(
                &db,
                &format!("src-{index:02}"),
                &format!("Paper {index} about attention"),
                "Doe, Jane",
                "attention mechanisms and routing",
            );
        }
        for index in 0..10 {
            insert_note(
                &db,
                &format!("note-{index:02}"),
                &format!("Note {index}"),
                "attention notes with a retrieval aside",
            );
        }

        let papers = search(&db, "attention", 50);
        assert!(!papers.is_empty());
        assert!(papers.len() <= 50);
        assert!(papers.iter().any(|hit| hit.kind == SearchKind::Source));

        let notes = search(&db, "retrieval", 50);
        assert_eq!(notes.len(), 10);
        assert!(notes.iter().all(|hit| hit.kind == SearchKind::Note));
    }

    #[test]
    fn ranks_hits_by_bm25_ascending() {
        let (_temp, db) = open("search-rank");
        insert_source(
            &db,
            "src-rare",
            "An unrelated title",
            "Doe, Jane",
            "attention appears once here",
        );
        insert_source(
            &db,
            "src-frequent",
            "Attention everywhere",
            "Doe, Jane",
            "attention attention attention attention attention",
        );
        insert_source(
            &db,
            "src-none",
            "No match at all",
            "Doe, Jane",
            "nothing to see",
        );

        let hits = search(&db, "attention", 10);

        assert_eq!(hits.len(), 2);
        assert!(hits.windows(2).all(|pair| pair[0].score <= pair[1].score));
        assert_eq!(hits[0].id, "src-frequent");
    }

    #[test]
    fn snippet_marks_the_matched_term_in_brackets() {
        let (_temp, db) = open("search-snippet");
        insert_source(
            &db,
            "src-1",
            "Attention Is All You Need",
            "Vaswani, Ashish",
            "The paper replaces recurrence with attention.",
        );

        let hits = search(&db, "attention", 10);

        assert_eq!(hits.len(), 1);
        assert!(
            hits[0].snippet.to_lowercase().contains("[attention]"),
            "snippet should mark the term: {:?}",
            hits[0].snippet
        );
        assert!(hits[0].snippet.contains('[') && hits[0].snippet.contains(']'));
    }

    #[test]
    fn empty_and_exotic_queries_do_not_error() {
        let (_temp, db) = open("search-exotic");
        insert_source(
            &db,
            "src-1",
            "Attention Is All You Need",
            "Vaswani, Ashish",
            "attention mechanisms",
        );

        let queries = [
            "",
            "   ",
            "\"",
            "\"unterminated",
            "AND",
            "OR",
            "NOT",
            "(",
            ")",
            "*",
            "-",
            "a*",
            "foo:bar",
            "attention AND",
            "NEAR(",
            "../../etc/passwd",
            "🚀",
        ];

        for query in queries {
            let result = db.with_connection(|connection| search_all(connection, query, 50, None));
            assert!(result.is_ok(), "query {query:?} must not error: {result:?}");
        }

        assert!(search(&db, "", 50).is_empty());
        assert!(search(&db, "   ", 50).is_empty());
        assert_eq!(search(&db, "attention AND", 50).len(), 1);
    }

    #[test]
    fn soft_deleted_sources_and_notes_are_excluded() {
        let (_temp, db) = open("search-soft-delete");
        insert_source(
            &db,
            "src-1",
            "Attention Is All You Need",
            "Vaswani, Ashish",
            "attention",
        );
        insert_note(&db, "note-1", "Attention notes", "attention in a note");

        assert_eq!(search(&db, "attention", 50).len(), 2);

        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET deleted_at = '2026-11-21T10:00:00.000Z' WHERE id = 'src-1'",
                [],
            )?;
            connection.execute(
                "UPDATE notes SET deleted_at = '2026-11-21T10:00:00.000Z' WHERE id = 'note-1'",
                [],
            )?;
            Ok(())
        })
        .expect("the soft deletes should succeed");

        assert!(search(&db, "attention", 50).is_empty());
    }

    #[test]
    fn limit_is_clamped_and_never_zero() {
        let (_temp, db) = open("search-limit");
        for index in 0..5 {
            insert_source(
                &db,
                &format!("src-{index}"),
                "attention paper",
                "Doe, Jane",
                "",
            );
        }

        assert_eq!(search(&db, "attention", 0).len(), 1);
        assert_eq!(search(&db, "attention", 2).len(), 2);
        assert!(search(&db, "attention", 10_000).len() <= MAX_SEARCH_LIMIT as usize);
    }

    #[test]
    fn scopes_paper_hits_to_members_and_keeps_unfiled_notes_visible() {
        let (_temp, db) = open("search-project");
        insert_source(
            &db,
            "src-1",
            "Attention in thesis",
            "Doe, Jane",
            "attention",
        );
        insert_source(&db, "src-2", "Attention in grant", "Doe, Jane", "attention");
        insert_note(&db, "note-shared", "Attention log", "attention notes");
        insert_note(
            &db,
            "note-grant",
            "Grant attention",
            "attention in the grant",
        );

        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO projects (id, name) VALUES ('prj-1', 'Thesis')",
                [],
            )?;
            connection.execute(
                "INSERT INTO projects (id, name) VALUES ('prj-2', 'Grant')",
                [],
            )?;
            connection.execute(
                "INSERT INTO project_sources (project_id, source_id) VALUES ('prj-1', 'src-1')",
                [],
            )?;
            connection.execute(
                "INSERT INTO project_sources (project_id, source_id) VALUES ('prj-2', 'src-2')",
                [],
            )?;
            connection.execute(
                "UPDATE notes SET project_id = 'prj-2' WHERE id = 'note-grant'",
                [],
            )?;
            Ok(())
        })
        .expect("the project rows should insert");

        // Absent id keeps the pre-projects behaviour: everything matches.
        assert_eq!(search(&db, "attention", 50).len(), 4);

        let thesis = search_scoped(&db, "attention", 50, Some("prj-1"));
        let thesis_ids = thesis.iter().map(|hit| hit.id.as_str()).collect::<Vec<_>>();
        assert_eq!(
            thesis_ids.len(),
            2,
            "one member paper plus the unfiled note"
        );
        assert!(thesis_ids.contains(&"src-1"));
        assert!(thesis_ids.contains(&"note-shared"));
        assert!(!thesis_ids.contains(&"src-2"), "non-members are excluded");
        assert!(
            !thesis_ids.contains(&"note-grant"),
            "another project's note is excluded"
        );

        let grant = search_scoped(&db, "attention", 50, Some("prj-2"));
        let grant_ids = grant.iter().map(|hit| hit.id.as_str()).collect::<Vec<_>>();
        assert!(grant_ids.contains(&"src-2"));
        assert!(grant_ids.contains(&"note-grant"));
        assert!(grant_ids.contains(&"note-shared"));
        assert!(!grant_ids.contains(&"src-1"));

        let unknown = search_scoped(&db, "attention", 50, Some("missing"));
        assert_eq!(
            unknown.len(),
            1,
            "an unknown project id keeps unfiled notes only"
        );
        assert_eq!(unknown[0].id, "note-shared");
    }
}
