//! Board persistence commands.
//!
//! The board is one implicit canvas; these six commands own its rows and its
//! single viewport. Each handler validates ids, kinds, coordinates and text
//! lengths before delegating to `db::board`, so a bad payload is `E_VALIDATION`
//! with the failing field and never reaches SQLite. Payload and result schemas
//! live in `src/services/contracts.ts`; the typed client is
//! `src/services/board.ts`.
//!
//! A missing id on delete is not an error: `removed: false` says the row was
//! already gone, which keeps a retried write idempotent.

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::State;

use crate::db::board::{
    self, BoardEdgeInput, BoardEdgeRow, BoardNodeInput, BoardNodeRow, BoardViewport,
    MAX_BOARD_BODY_LENGTH, MAX_BOARD_LABEL_LENGTH, MAX_BOARD_TITLE_LENGTH, MAX_BOARD_ZOOM,
    MIN_BOARD_ZOOM, MIN_NODE_HEIGHT, MIN_NODE_WIDTH,
};
use crate::db::{Db, DbError};
use crate::error::CommandError;

/// Node kinds accepted from the renderer; mirrors `BOARD_NODE_KINDS` in
/// `src/lib/db/types.ts`.
pub const BOARD_NODE_KINDS: &[&str] = &["paper", "note", "text", "group"];

/// Relation kinds accepted from the renderer; mirrors `BOARD_EDGE_KINDS`.
pub const BOARD_EDGE_KINDS: &[&str] = &["cites", "extends", "supports", "contradicts", "related"];

/// Longest accepted board id; mirrors `BOARD_ID_MAX_LENGTH`.
pub const MAX_BOARD_ID_LENGTH: usize = 128;

/// Most cards one `board_nodes_upsert` may carry; mirrors the zod
/// `.max(5_000)` on `boardNodesUpsertPayloadSchema`.
pub const MAX_BOARD_NODES_PER_CALL: usize = 5_000;

/// Most relations one `board_edges_upsert` may carry; mirrors the zod
/// `.max(20_000)` on `boardEdgesUpsertPayloadSchema`.
pub const MAX_BOARD_EDGES_PER_CALL: usize = 20_000;

/// Total `body` bytes across one node batch. Deliberately larger than any real
/// board (5,000 cards of 1 MiB would be far past this) so a legitimate save is
/// never refused while a runaway payload is still bounded.
pub const MAX_BOARD_REQUEST_BYTES: usize = 32 * 1024 * 1024;

/// `board_state_get` result; mirrors `boardStateGetResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BoardStateResult {
    pub nodes: Vec<BoardNodeRow>,
    pub edges: Vec<BoardEdgeRow>,
    pub viewport: Option<BoardViewport>,
}

/// `board_nodes_upsert` result; mirrors `boardNodesUpsertResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BoardNodesResult {
    pub nodes: Vec<BoardNodeRow>,
}

/// `board_edges_upsert` result; mirrors `boardEdgesUpsertResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BoardEdgesResult {
    pub edges: Vec<BoardEdgeRow>,
}

/// `board_node_delete` / `board_edge_delete` result.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BoardDeleteResult {
    pub id: String,
    pub removed: bool,
}

/// `board_viewport_write` result; mirrors `boardViewportWriteResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BoardViewportResult {
    pub viewport: BoardViewport,
}

/// `board_viewport_write` payload; mirrors `BoardViewport` in the contracts.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardViewportInput {
    pub x: f64,
    pub y: f64,
    pub zoom: f64,
}

fn invalid(field: &str, message: impl Into<String>) -> CommandError {
    CommandError::validation(message).with_details(json!({ "field": field }))
}

fn validate_id(value: &str, field: &str) -> Result<(), CommandError> {
    if value.is_empty() {
        return Err(invalid(field, "An id is required."));
    }
    if value.len() > MAX_BOARD_ID_LENGTH {
        return Err(invalid(
            field,
            format!("An id is limited to {MAX_BOARD_ID_LENGTH} characters."),
        ));
    }
    let allowed = value
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '-' || character == '_');
    if !allowed {
        return Err(invalid(
            field,
            "An id must contain only letters, digits, \"-\" or \"_\".",
        ));
    }
    Ok(())
}

fn validate_finite(value: f64, field: &str) -> Result<(), CommandError> {
    if !value.is_finite() {
        return Err(invalid(
            field,
            "A board coordinate must be a finite number.",
        ));
    }
    Ok(())
}

fn validate_optional_text(
    value: Option<&str>,
    max: usize,
    field: &str,
) -> Result<(), CommandError> {
    if let Some(text) = value {
        if text.chars().count() > max {
            return Err(invalid(
                field,
                format!("This field is limited to {max} characters."),
            ));
        }
    }
    Ok(())
}

fn validate_node(node: &BoardNodeInput) -> Result<(), CommandError> {
    validate_id(&node.id, "id")?;
    if !BOARD_NODE_KINDS.contains(&node.kind.as_str()) {
        return Err(invalid(
            "kind",
            format!("Unknown board node kind {:?}.", node.kind),
        ));
    }

    match node.kind.as_str() {
        "paper" | "note" => {
            // A reference is optional: a card whose library row was purged keeps
            // its snapshot title and is written without a dangling foreign key.
            if let Some(ref_id) = node.ref_id.as_deref() {
                validate_id(ref_id, "refId")?;
            }
        }
        _ => {
            if node.ref_id.is_some() {
                return Err(invalid(
                    "refId",
                    "A text or group node cannot reference a library row.",
                ));
            }
        }
    }

    validate_finite(node.x, "x")?;
    validate_finite(node.y, "y")?;

    if let Some(width) = node.w {
        validate_finite(width, "w")?;
        if width < MIN_NODE_WIDTH {
            return Err(invalid(
                "w",
                format!("A node frame is at least {MIN_NODE_WIDTH} wide."),
            ));
        }
    }
    if let Some(height) = node.h {
        validate_finite(height, "h")?;
        if height < MIN_NODE_HEIGHT {
            return Err(invalid(
                "h",
                format!("A node frame is at least {MIN_NODE_HEIGHT} high."),
            ));
        }
    }

    if let Some(parent) = node.parent.as_deref() {
        validate_id(parent, "parent")?;
        if parent == node.id {
            return Err(invalid("parent", "A board node cannot be its own parent."));
        }
    }

    validate_optional_text(node.title.as_deref(), MAX_BOARD_TITLE_LENGTH, "title")?;
    validate_optional_text(node.body.as_deref(), MAX_BOARD_BODY_LENGTH, "body")?;

    if let Some(project_id) = node.project_id.as_deref() {
        validate_id(project_id, "projectId")?;
    }

    Ok(())
}

fn validate_edge(edge: &BoardEdgeInput) -> Result<(), CommandError> {
    validate_id(&edge.id, "id")?;
    validate_id(&edge.from, "from")?;
    validate_id(&edge.to, "to")?;
    if edge.from == edge.to {
        return Err(invalid("to", "A relation must join two different cards."));
    }
    if !BOARD_EDGE_KINDS.contains(&edge.kind.as_str()) {
        return Err(invalid(
            "kind",
            format!("Unknown board relation kind {:?}.", edge.kind),
        ));
    }
    validate_optional_text(edge.label.as_deref(), MAX_BOARD_LABEL_LENGTH, "label")?;
    Ok(())
}

fn validate_node_batch(nodes: &[BoardNodeInput]) -> Result<(), CommandError> {
    if nodes.len() > MAX_BOARD_NODES_PER_CALL {
        return Err(invalid(
            "nodes",
            format!("A board save is limited to {MAX_BOARD_NODES_PER_CALL} cards at a time."),
        ));
    }
    let body_bytes: usize = nodes
        .iter()
        .filter_map(|node| node.body.as_deref())
        .map(str::len)
        .sum();
    if body_bytes > MAX_BOARD_REQUEST_BYTES {
        return Err(invalid(
            "body",
            "This board save carries too much text; save fewer cards at a time.",
        ));
    }
    Ok(())
}

fn validate_edge_batch(edges: &[BoardEdgeInput]) -> Result<(), CommandError> {
    if edges.len() > MAX_BOARD_EDGES_PER_CALL {
        return Err(invalid(
            "edges",
            format!("A board save is limited to {MAX_BOARD_EDGES_PER_CALL} relations at a time."),
        ));
    }
    Ok(())
}

fn validate_viewport(viewport: &BoardViewportInput) -> Result<(), CommandError> {
    validate_finite(viewport.x, "x")?;
    validate_finite(viewport.y, "y")?;
    validate_finite(viewport.zoom, "zoom")?;
    if !(MIN_BOARD_ZOOM..=MAX_BOARD_ZOOM).contains(&viewport.zoom) {
        return Err(invalid(
            "zoom",
            format!("The board zoom must be between {MIN_BOARD_ZOOM} and {MAX_BOARD_ZOOM}."),
        ));
    }
    Ok(())
}

fn database_error(error: DbError) -> CommandError {
    CommandError::internal("The board database could not complete the request.")
        .with_details(json!({ "reason": error.to_string() }))
}

/// Reads the whole board: nodes, edges and the optional stored viewport.
#[tauri::command]
pub fn board_state_get(db: State<'_, Db>) -> Result<BoardStateResult, CommandError> {
    let (nodes, edges, viewport) = db
        .with_connection(|connection| {
            Ok((
                board::list_board_nodes(connection)?,
                board::list_board_edges(connection)?,
                board::get_board_viewport(connection)?,
            ))
        })
        .map_err(database_error)?;

    Ok(BoardStateResult {
        nodes,
        edges,
        viewport,
    })
}

/// Upserts one or more nodes and returns the stored rows.
#[tauri::command]
pub fn board_nodes_upsert(
    db: State<'_, Db>,
    nodes: Vec<BoardNodeInput>,
) -> Result<BoardNodesResult, CommandError> {
    validate_node_batch(&nodes)?;
    for node in &nodes {
        validate_node(node)?;
    }

    let nodes = db
        .with_connection(|connection| board::upsert_board_nodes(connection, &nodes))
        .map_err(database_error)?;

    Ok(BoardNodesResult { nodes })
}

/// Deletes one node; its edges cascade and its children are detached.
#[tauri::command]
pub fn board_node_delete(db: State<'_, Db>, id: String) -> Result<BoardDeleteResult, CommandError> {
    validate_id(&id, "id")?;

    let removed = db
        .with_connection(|connection| board::delete_board_node(connection, &id))
        .map_err(database_error)?;

    Ok(BoardDeleteResult { id, removed })
}

/// Upserts one or more edges and returns the stored rows.
#[tauri::command]
pub fn board_edges_upsert(
    db: State<'_, Db>,
    edges: Vec<BoardEdgeInput>,
) -> Result<BoardEdgesResult, CommandError> {
    validate_edge_batch(&edges)?;
    for edge in &edges {
        validate_edge(edge)?;
    }

    let edges = db
        .with_connection(|connection| board::upsert_board_edges(connection, &edges))
        .map_err(database_error)?;

    Ok(BoardEdgesResult { edges })
}

/// Deletes one edge; `removed` is false when it was already gone.
#[tauri::command]
pub fn board_edge_delete(db: State<'_, Db>, id: String) -> Result<BoardDeleteResult, CommandError> {
    validate_id(&id, "id")?;

    let removed = db
        .with_connection(|connection| board::delete_board_edge(connection, &id))
        .map_err(database_error)?;

    Ok(BoardDeleteResult { id, removed })
}

/// Writes the single board viewport and returns it.
#[tauri::command]
pub fn board_viewport_write(
    db: State<'_, Db>,
    viewport: BoardViewportInput,
) -> Result<BoardViewportResult, CommandError> {
    validate_viewport(&viewport)?;

    let stored = db
        .with_connection(|connection| {
            board::write_board_viewport(
                connection,
                BoardViewport {
                    x: viewport.x,
                    y: viewport.y,
                    zoom: viewport.zoom,
                },
            )
        })
        .map_err(database_error)?;

    Ok(BoardViewportResult { viewport: stored })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;

    fn node(id: &str, kind: &str) -> BoardNodeInput {
        BoardNodeInput {
            id: id.to_string(),
            kind: kind.to_string(),
            ref_id: None,
            x: 0.0,
            y: 0.0,
            w: None,
            h: None,
            z: 0,
            collapsed: false,
            parent: None,
            title: None,
            body: None,
            project_id: None,
        }
    }

    fn edge(id: &str, from: &str, to: &str) -> BoardEdgeInput {
        BoardEdgeInput {
            id: id.to_string(),
            from: from.to_string(),
            to: to.to_string(),
            kind: "related".to_string(),
            label: None,
        }
    }

    #[test]
    fn accepts_every_node_kind_and_relation_kind() {
        for kind in BOARD_NODE_KINDS {
            let mut candidate = node("n-1", kind);
            if *kind == "paper" || *kind == "note" {
                candidate.ref_id = Some("ref-1".to_string());
            }
            assert!(
                validate_node(&candidate).is_ok(),
                "rejected node kind {kind}"
            );
        }
        for kind in BOARD_EDGE_KINDS {
            let candidate = BoardEdgeInput {
                kind: (*kind).to_string(),
                ..edge("e-1", "a", "b")
            };
            assert!(
                validate_edge(&candidate).is_ok(),
                "rejected edge kind {kind}"
            );
        }
    }

    #[test]
    fn rejects_unknown_kinds_ids_and_a_self_parent() {
        let unknown_kind = BoardNodeInput {
            kind: "sticky".to_string(),
            ..node("n-1", "text")
        };
        let error = validate_node(&unknown_kind).expect_err("an unknown kind must fail");
        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(error.details, Some(json!({ "field": "kind" })));

        let bad_id = node("has space", "text");
        let error = validate_node(&bad_id).expect_err("a spaced id must fail");
        assert_eq!(error.details, Some(json!({ "field": "id" })));

        let self_parent = BoardNodeInput {
            parent: Some("n-1".to_string()),
            ..node("n-1", "text")
        };
        let error = validate_node(&self_parent).expect_err("a self parent must fail");
        assert_eq!(error.details, Some(json!({ "field": "parent" })));

        let unknown_edge = BoardEdgeInput {
            kind: "mentions".to_string(),
            ..edge("e-1", "a", "b")
        };
        let error = validate_edge(&unknown_edge).expect_err("an unknown relation must fail");
        assert_eq!(error.details, Some(json!({ "field": "kind" })));
    }

    #[test]
    fn accepts_a_paper_or_note_node_without_a_reference() {
        // A purged library row leaves a readable snapshot card; the save must
        // not fail or carry a dangling id.
        let paper = node("n-1", "paper");
        assert!(validate_node(&paper).is_ok());

        let note = node("n-2", "note");
        assert!(validate_node(&note).is_ok());
    }

    #[test]
    fn rejects_an_unexpected_reference_on_text_and_group_nodes() {
        let unexpected = BoardNodeInput {
            ref_id: Some("src-1".to_string()),
            ..node("n-2", "text")
        };
        let error = validate_node(&unexpected).expect_err("a text ref must fail");
        assert_eq!(error.details, Some(json!({ "field": "refId" })));
    }

    #[test]
    fn rejects_non_finite_coordinates_and_too_small_frames() {
        let broken = BoardNodeInput {
            x: f64::NAN,
            ..node("n-1", "text")
        };
        assert_eq!(
            validate_node(&broken).expect_err("NaN must fail").details,
            Some(json!({ "field": "x" }))
        );

        let small = BoardNodeInput {
            w: Some(10.0),
            ..node("n-1", "group")
        };
        assert_eq!(
            validate_node(&small)
                .expect_err("a too-small frame must fail")
                .details,
            Some(json!({ "field": "w" }))
        );
    }

    #[test]
    fn rejects_a_self_edge_and_out_of_range_viewport() {
        let error = validate_edge(&edge("e-1", "a", "a")).expect_err("a self edge must fail");
        assert_eq!(error.details, Some(json!({ "field": "to" })));

        for zoom in [0.1, 3.0, f64::INFINITY] {
            let viewport = BoardViewportInput {
                x: 0.0,
                y: 0.0,
                zoom,
            };
            assert!(
                validate_viewport(&viewport).is_err(),
                "accepted zoom {zoom}"
            );
        }
        assert!(validate_viewport(&BoardViewportInput {
            x: 0.0,
            y: 0.0,
            zoom: 1.0
        })
        .is_ok());
    }

    #[test]
    fn caps_the_cards_and_relations_in_one_batch() {
        let nodes: Vec<BoardNodeInput> = (0..=MAX_BOARD_NODES_PER_CALL)
            .map(|index| node(&format!("n-{index}"), "text"))
            .collect();
        assert_eq!(
            validate_node_batch(&nodes)
                .expect_err("one card over the batch cap must fail")
                .details,
            Some(json!({ "field": "nodes" }))
        );

        let edges: Vec<BoardEdgeInput> = (0..=MAX_BOARD_EDGES_PER_CALL)
            .map(|index| edge(&format!("e-{index}"), "a", "b"))
            .collect();
        assert_eq!(
            validate_edge_batch(&edges)
                .expect_err("one relation over the batch cap must fail")
                .details,
            Some(json!({ "field": "edges" }))
        );

        assert!(validate_node_batch(&nodes[..MAX_BOARD_NODES_PER_CALL]).is_ok());
        assert!(validate_edge_batch(&edges[..MAX_BOARD_EDGES_PER_CALL]).is_ok());
    }

    #[test]
    fn caps_the_total_body_bytes_in_one_batch() {
        let over = BoardNodeInput {
            body: Some("b".repeat(MAX_BOARD_REQUEST_BYTES + 1)),
            ..node("n-1", "text")
        };
        assert_eq!(
            validate_node_batch(&[over])
                .expect_err("too much body text must fail")
                .details,
            Some(json!({ "field": "body" }))
        );

        let at_limit = BoardNodeInput {
            body: Some("b".repeat(MAX_BOARD_REQUEST_BYTES)),
            ..node("n-1", "text")
        };
        assert!(validate_node_batch(&[at_limit]).is_ok());
    }

    #[test]
    fn rejects_over_long_titles_bodies_and_labels() {
        let title = BoardNodeInput {
            title: Some("t".repeat(MAX_BOARD_TITLE_LENGTH + 1)),
            ..node("n-1", "text")
        };
        assert_eq!(
            validate_node(&title)
                .expect_err("a long title must fail")
                .details,
            Some(json!({ "field": "title" }))
        );

        let body = BoardNodeInput {
            body: Some("b".repeat(MAX_BOARD_BODY_LENGTH + 1)),
            ..node("n-2", "text")
        };
        assert_eq!(
            validate_node(&body)
                .expect_err("a long body must fail")
                .details,
            Some(json!({ "field": "body" }))
        );

        let label = BoardEdgeInput {
            label: Some("l".repeat(MAX_BOARD_LABEL_LENGTH + 1)),
            ..edge("e-1", "a", "b")
        };
        assert_eq!(
            validate_edge(&label)
                .expect_err("a long label must fail")
                .details,
            Some(json!({ "field": "label" }))
        );
    }
}
