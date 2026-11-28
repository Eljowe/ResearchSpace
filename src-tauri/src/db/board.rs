//! Row access for `board_nodes`, `board_edges` and the single `board_view` row.
//!
//! The board is one implicit canvas (`docs/DATA-MODEL.md` omits a `boards`
//! table until multiple boards are a real requirement). Nodes carry their
//! position, size, stacking order, group parent, collapse flag and the display
//! snapshot/body the renderer holds; edges carry one of the five relation kinds.
//! A node delete cascades its edges through the foreign keys and detaches its
//! children through `parent_id ON DELETE SET NULL`.
//!
//! Every write is an upsert of the renderer's full row, so a retry is
//! idempotent. The command layer validates ids, kinds, coordinates and text
//! lengths before this module runs.

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::DbError;

/// Longest accepted node title snapshot; mirrors `BOARD_TITLE_MAX_LENGTH` in
/// `src/services/contracts.ts`.
pub const MAX_BOARD_TITLE_LENGTH: usize = 500;

/// Longest accepted free-text body; mirrors `BOARD_BODY_MAX_LENGTH`.
pub const MAX_BOARD_BODY_LENGTH: usize = 1_000_000;

/// Longest accepted edge label; mirrors `BOARD_LABEL_MAX_LENGTH`.
pub const MAX_BOARD_LABEL_LENGTH: usize = 500;

/// Zoom bounds shared by the renderer and the `board_view` CHECK.
pub const MIN_BOARD_ZOOM: f64 = 0.25;
pub const MAX_BOARD_ZOOM: f64 = 2.0;

/// Default frame size for a node that does not carry one.
pub const DEFAULT_NODE_WIDTH: f64 = 280.0;
pub const DEFAULT_NODE_HEIGHT: f64 = 160.0;

/// Smallest frame the DDL accepts.
pub const MIN_NODE_WIDTH: f64 = 120.0;
pub const MIN_NODE_HEIGHT: f64 = 60.0;

/// One stored board node; mirrors `BoardNode` in `src/lib/db/types.ts` through
/// `boardNodeRecordSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardNodeRow {
    pub id: String,
    pub kind: String,
    /// Source id for `paper`, note id for `note`, null for `text`/`group`.
    pub ref_id: Option<String>,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub z: i64,
    pub collapsed: bool,
    pub parent: Option<String>,
    pub title: Option<String>,
    pub body: Option<String>,
    pub project_id: Option<String>,
}

/// The fields an upsert accepts. Optional values keep an existing frame size
/// when absent; every other column is the renderer's full state.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardNodeInput {
    pub id: String,
    pub kind: String,
    pub ref_id: Option<String>,
    pub x: f64,
    pub y: f64,
    pub w: Option<f64>,
    pub h: Option<f64>,
    pub z: i64,
    pub collapsed: bool,
    pub parent: Option<String>,
    pub title: Option<String>,
    pub body: Option<String>,
    pub project_id: Option<String>,
}

/// One stored board edge; mirrors `BoardEdge` and `boardEdgeRecordSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardEdgeRow {
    pub id: String,
    pub from: String,
    pub to: String,
    pub kind: String,
    pub label: Option<String>,
}

/// One edge to upsert. The id and endpoints are the renderer's row.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardEdgeInput {
    pub id: String,
    pub from: String,
    pub to: String,
    pub kind: String,
    pub label: Option<String>,
}

/// The single board's persisted pan/zoom; mirrors `BoardViewport`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardViewport {
    pub x: f64,
    pub y: f64,
    pub zoom: f64,
}

const NODE_COLUMNS: &str = "id,
    kind,
    CASE kind
        WHEN 'paper' THEN source_id
        WHEN 'note'  THEN note_id
        ELSE NULL
    END AS ref_id,
    x, y, w, h, z, collapsed, parent_id, title, body, project_id";

fn node_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BoardNodeRow> {
    Ok(BoardNodeRow {
        id: row.get(0)?,
        kind: row.get(1)?,
        ref_id: row.get(2)?,
        x: row.get(3)?,
        y: row.get(4)?,
        w: row.get(5)?,
        h: row.get(6)?,
        z: row.get(7)?,
        collapsed: row.get::<_, i64>(8)? != 0,
        parent: row.get(9)?,
        title: row.get(10)?,
        body: row.get(11)?,
        project_id: row.get(12)?,
    })
}

const EDGE_COLUMNS: &str = "id, source_node_id, target_node_id, kind, label";

fn edge_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BoardEdgeRow> {
    Ok(BoardEdgeRow {
        id: row.get(0)?,
        from: row.get(1)?,
        to: row.get(2)?,
        kind: row.get(3)?,
        label: row.get(4)?,
    })
}

fn now(connection: &Connection) -> Result<String, DbError> {
    let timestamp: String =
        connection.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;
    Ok(timestamp)
}

/// Every node in stacking order, with `id` as a stable tiebreak.
pub fn list_board_nodes(connection: &Connection) -> Result<Vec<BoardNodeRow>, DbError> {
    let mut statement = connection.prepare(&format!(
        "SELECT {NODE_COLUMNS} FROM board_nodes ORDER BY z, id"
    ))?;
    let nodes = statement
        .query_map([], node_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(nodes)
}

fn get_board_node(connection: &Connection, id: &str) -> Result<Option<BoardNodeRow>, DbError> {
    let node = connection
        .query_row(
            &format!("SELECT {NODE_COLUMNS} FROM board_nodes WHERE id = :id"),
            named_params! { ":id": id },
            node_from_row,
        )
        .optional()?;
    Ok(node)
}

/// Upserts nodes by id and returns the stored rows in input order.
///
/// `parent_id` is written in a second pass so a batch may contain a group and
/// its children in any order: the first pass inserts every row with a null
/// parent, then the second links each node to a parent that now exists.
pub fn upsert_board_nodes(
    connection: &Connection,
    nodes: &[BoardNodeInput],
) -> Result<Vec<BoardNodeRow>, DbError> {
    if nodes.is_empty() {
        return Ok(Vec::new());
    }

    let transaction = connection.unchecked_transaction()?;
    let timestamp = now(&transaction)?;

    for node in nodes {
        let (source_id, note_id) = match node.kind.as_str() {
            "paper" => (node.ref_id.as_deref(), None),
            "note" => (None, node.ref_id.as_deref()),
            _ => (None, None),
        };

        transaction.execute(
            "INSERT INTO board_nodes (
                 id, kind, source_id, note_id, x, y, w, h, z, collapsed,
                 title, body, project_id, created_at, updated_at
             )
             VALUES (
                 :id, :kind, :source_id, :note_id, :x, :y,
                 COALESCE(:w, :default_w), COALESCE(:h, :default_h), :z, :collapsed,
                 :title, :body, :project_id, :now, :now
             )
             ON CONFLICT(id) DO UPDATE SET
                 kind = excluded.kind,
                 source_id = excluded.source_id,
                 note_id = excluded.note_id,
                 x = excluded.x,
                 y = excluded.y,
                 w = CASE WHEN :w IS NULL THEN board_nodes.w ELSE :w END,
                 h = CASE WHEN :h IS NULL THEN board_nodes.h ELSE :h END,
                 z = excluded.z,
                 collapsed = excluded.collapsed,
                 title = excluded.title,
                 body = excluded.body,
                 project_id = excluded.project_id,
                 updated_at = :now",
            named_params! {
                ":id": node.id,
                ":kind": node.kind,
                ":source_id": source_id,
                ":note_id": note_id,
                ":x": node.x,
                ":y": node.y,
                ":w": node.w,
                ":h": node.h,
                ":default_w": DEFAULT_NODE_WIDTH,
                ":default_h": DEFAULT_NODE_HEIGHT,
                ":z": node.z,
                ":collapsed": if node.collapsed { 1_i64 } else { 0_i64 },
                ":title": node.title,
                ":body": node.body,
                ":project_id": node.project_id,
                ":now": timestamp,
            },
        )?;
    }

    for node in nodes {
        transaction.execute(
            "UPDATE board_nodes SET parent_id = :parent WHERE id = :id",
            named_params! { ":parent": node.parent, ":id": node.id },
        )?;
    }

    let mut stored = Vec::with_capacity(nodes.len());
    for node in nodes {
        let row = get_board_node(&transaction, &node.id)?.ok_or_else(|| {
            DbError::Config(format!(
                "board node {:?} disappeared during its own upsert",
                node.id
            ))
        })?;
        stored.push(row);
    }

    transaction.commit()?;
    Ok(stored)
}

/// Deletes one node. The foreign keys cascade its edges and set its children's
/// `parent_id` to null; `removed` is false when the id was already gone.
pub fn delete_board_node(connection: &Connection, id: &str) -> Result<bool, DbError> {
    let removed = connection.execute(
        "DELETE FROM board_nodes WHERE id = :id",
        named_params! { ":id": id },
    )?;
    Ok(removed > 0)
}

/// Every edge, with `id` as a stable tiebreak.
pub fn list_board_edges(connection: &Connection) -> Result<Vec<BoardEdgeRow>, DbError> {
    let mut statement = connection.prepare(&format!(
        "SELECT {EDGE_COLUMNS} FROM board_edges ORDER BY id"
    ))?;
    let edges = statement
        .query_map([], edge_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(edges)
}

fn get_board_edge(connection: &Connection, id: &str) -> Result<Option<BoardEdgeRow>, DbError> {
    let edge = connection
        .query_row(
            &format!("SELECT {EDGE_COLUMNS} FROM board_edges WHERE id = :id"),
            named_params! { ":id": id },
            edge_from_row,
        )
        .optional()?;
    Ok(edge)
}

/// Upserts edges by id and returns the stored rows in input order.
pub fn upsert_board_edges(
    connection: &Connection,
    edges: &[BoardEdgeInput],
) -> Result<Vec<BoardEdgeRow>, DbError> {
    if edges.is_empty() {
        return Ok(Vec::new());
    }

    let transaction = connection.unchecked_transaction()?;

    for edge in edges {
        transaction.execute(
            "INSERT INTO board_edges (id, source_node_id, target_node_id, kind, label)
             VALUES (:id, :from, :to, :kind, :label)
             ON CONFLICT(id) DO UPDATE SET
                 source_node_id = excluded.source_node_id,
                 target_node_id = excluded.target_node_id,
                 kind = excluded.kind,
                 label = excluded.label",
            named_params! {
                ":id": edge.id,
                ":from": edge.from,
                ":to": edge.to,
                ":kind": edge.kind,
                ":label": edge.label,
            },
        )?;
    }

    let mut stored = Vec::with_capacity(edges.len());
    for edge in edges {
        let row = get_board_edge(&transaction, &edge.id)?.ok_or_else(|| {
            DbError::Config(format!(
                "board edge {:?} disappeared during its own upsert",
                edge.id
            ))
        })?;
        stored.push(row);
    }

    transaction.commit()?;
    Ok(stored)
}

/// Deletes one edge; `removed` is false when the id was already gone.
pub fn delete_board_edge(connection: &Connection, id: &str) -> Result<bool, DbError> {
    let removed = connection.execute(
        "DELETE FROM board_edges WHERE id = :id",
        named_params! { ":id": id },
    )?;
    Ok(removed > 0)
}

/// The stored viewport, or `None` before the first write.
pub fn get_board_viewport(connection: &Connection) -> Result<Option<BoardViewport>, DbError> {
    let viewport = connection
        .query_row(
            "SELECT x, y, zoom FROM board_view WHERE id = 1",
            [],
            |row| {
                Ok(BoardViewport {
                    x: row.get(0)?,
                    y: row.get(1)?,
                    zoom: row.get(2)?,
                })
            },
        )
        .optional()?;
    Ok(viewport)
}

/// Writes the single viewport row and returns it.
pub fn write_board_viewport(
    connection: &Connection,
    viewport: BoardViewport,
) -> Result<BoardViewport, DbError> {
    connection.execute(
        "INSERT INTO board_view (id, x, y, zoom, updated_at)
         VALUES (1, :x, :y, :zoom, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT(id) DO UPDATE SET
             x = excluded.x,
             y = excluded.y,
             zoom = excluded.zoom,
             updated_at = excluded.updated_at",
        named_params! {
            ":x": viewport.x,
            ":y": viewport.y,
            ":zoom": viewport.zoom,
        },
    )?;
    Ok(viewport)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrate::MIGRATIONS;
    use crate::db::{Db, DB_FILE_NAME};
    use crate::testing::TempDir;
    use rusqlite::params;

    fn open(prefix: &str) -> (TempDir, Db) {
        let temp = TempDir::new(prefix);
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
        (temp, db)
    }

    fn insert_source(db: &Db, id: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO sources (id, csl_json, cite_key, title)
                 VALUES (?1, ?2, ?3, ?4)",
                params![id, r#"{"id":"src"}"#, format!("key-{id}"), "A paper"],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    fn insert_note(db: &Db, id: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO notes (id, title, body_md) VALUES (?1, 'Note', 'Body')",
                params![id],
            )?;
            Ok(())
        })
        .expect("the note row should insert");
    }

    fn insert_project(db: &Db, id: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO projects (id, name) VALUES (?1, ?2)",
                params![id, format!("Project {id}")],
            )?;
            Ok(())
        })
        .expect("the project row should insert");
    }

    fn node(id: &str, kind: &str) -> BoardNodeInput {
        BoardNodeInput {
            id: id.to_string(),
            kind: kind.to_string(),
            ref_id: None,
            x: 10.0,
            y: 20.0,
            w: None,
            h: None,
            z: 1,
            collapsed: false,
            parent: None,
            title: None,
            body: None,
            project_id: None,
        }
    }

    fn edge(id: &str, from: &str, to: &str, kind: &str) -> BoardEdgeInput {
        BoardEdgeInput {
            id: id.to_string(),
            from: from.to_string(),
            to: to.to_string(),
            kind: kind.to_string(),
            label: None,
        }
    }

    fn upsert(db: &Db, nodes: &[BoardNodeInput]) -> Vec<BoardNodeRow> {
        db.with_connection(|connection| upsert_board_nodes(connection, nodes))
            .expect("the node upsert should succeed")
    }

    fn upsert_edges(db: &Db, edges: &[BoardEdgeInput]) -> Vec<BoardEdgeRow> {
        db.with_connection(|connection| upsert_board_edges(connection, edges))
            .expect("the edge upsert should succeed")
    }

    #[test]
    fn writes_a_board_that_reopens_with_identical_nodes_edges_and_viewport() {
        let temp = TempDir::new("board-reopen");
        let path = temp.join(DB_FILE_NAME);

        {
            let db = Db::open(&path).expect("the database should open");
            insert_source(&db, "src-1");
            insert_note(&db, "note-1");
            insert_project(&db, "prj-1");

            let mut paper = node("n-paper", "paper");
            paper.ref_id = Some("src-1".to_string());
            paper.x = 64.0;
            paper.y = 96.0;
            paper.w = Some(260.0);
            paper.h = Some(156.0);
            paper.title = Some("Sparse routing".to_string());

            let mut note = node("n-note", "note");
            note.ref_id = Some("note-1".to_string());
            note.z = 2;
            note.project_id = Some("prj-1".to_string());

            let mut group = node("n-group", "group");
            group.z = -1;
            group.w = Some(360.0);
            group.h = Some(260.0);
            group.collapsed = true;
            group.title = Some("Methods".to_string());

            let mut text = node("n-text", "text");
            text.parent = Some("n-group".to_string());
            text.body = Some("A thought".to_string());
            text.z = 3;

            upsert(&db, &[paper, note, group, text]);
            upsert_edges(
                &db,
                &[
                    BoardEdgeInput {
                        label: Some("builds on".to_string()),
                        ..edge("e-1", "n-paper", "n-text", "extends")
                    },
                    edge("e-2", "n-note", "n-paper", "cites"),
                ],
            );
            db.with_connection(|connection| {
                write_board_viewport(
                    connection,
                    BoardViewport {
                        x: 12.5,
                        y: -8.0,
                        zoom: 1.25,
                    },
                )
            })
            .expect("the viewport should write");
        }

        let reopened = Db::open(&path).expect("the second open should succeed");
        let (nodes, edges, viewport) = reopened
            .with_connection(|connection| {
                Ok((
                    list_board_nodes(connection)?,
                    list_board_edges(connection)?,
                    get_board_viewport(connection)?,
                ))
            })
            .expect("the board should be readable");

        assert_eq!(nodes.len(), 4);
        let paper = nodes.iter().find(|row| row.id == "n-paper").expect("paper");
        assert_eq!(paper.kind, "paper");
        assert_eq!(paper.ref_id.as_deref(), Some("src-1"));
        assert_eq!((paper.x, paper.y), (64.0, 96.0));
        assert_eq!((paper.w, paper.h), (260.0, 156.0));
        assert_eq!(paper.title.as_deref(), Some("Sparse routing"));

        let note = nodes.iter().find(|row| row.id == "n-note").expect("note");
        assert_eq!(note.ref_id.as_deref(), Some("note-1"));
        assert_eq!(note.project_id.as_deref(), Some("prj-1"));

        let group = nodes.iter().find(|row| row.id == "n-group").expect("group");
        assert!(group.collapsed);
        assert_eq!(group.title.as_deref(), Some("Methods"));

        let text = nodes.iter().find(|row| row.id == "n-text").expect("text");
        assert_eq!(text.parent.as_deref(), Some("n-group"));
        assert_eq!(text.body.as_deref(), Some("A thought"));

        assert_eq!(edges.len(), 2);
        let extended = edges.iter().find(|row| row.id == "e-1").expect("edge");
        assert_eq!(extended.kind, "extends");
        assert_eq!(extended.label.as_deref(), Some("builds on"));
        assert_eq!(
            viewport,
            Some(BoardViewport {
                x: 12.5,
                y: -8.0,
                zoom: 1.25,
            })
        );
    }

    #[test]
    fn upsert_updates_a_position_and_keeps_an_absent_frame_size() {
        let (_temp, db) = open("board-upsert");

        let first = upsert(&db, &[node("n-1", "text")]);
        assert_eq!(first[0].w, DEFAULT_NODE_WIDTH);
        assert_eq!(first[0].h, DEFAULT_NODE_HEIGHT);

        let mut moved = node("n-1", "text");
        moved.x = 300.0;
        moved.y = 400.0;
        moved.body = Some("Edited".to_string());
        let stored = upsert(&db, &[moved]);

        assert_eq!((stored[0].x, stored[0].y), (300.0, 400.0));
        assert_eq!(stored[0].w, DEFAULT_NODE_WIDTH, "an absent size is kept");
        assert_eq!(stored[0].body.as_deref(), Some("Edited"));
        assert_eq!(
            db.with_connection(list_board_nodes)
                .expect("the list should succeed")
                .len(),
            1,
            "the upsert replaces rather than duplicates"
        );
    }

    #[test]
    fn deleting_a_group_cascades_edges_and_detaches_its_children() {
        let (_temp, db) = open("board-delete");
        upsert(
            &db,
            &[
                node("g", "group"),
                BoardNodeInput {
                    parent: Some("g".to_string()),
                    ..node("p", "text")
                },
                node("q", "text"),
            ],
        );
        upsert_edges(
            &db,
            &[
                edge("e-1", "g", "p", "related"),
                edge("e-2", "p", "q", "cites"),
            ],
        );

        let removed = db
            .with_connection(|connection| delete_board_node(connection, "g"))
            .expect("the delete should succeed");
        assert!(removed);

        let again = db
            .with_connection(|connection| delete_board_node(connection, "g"))
            .expect("the second delete should succeed");
        assert!(!again);

        let (nodes, edges) = db
            .with_connection(|connection| {
                Ok((list_board_nodes(connection)?, list_board_edges(connection)?))
            })
            .expect("the rows should be readable");
        assert_eq!(
            nodes.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            vec!["p", "q"]
        );
        let child = nodes.iter().find(|row| row.id == "p").expect("child");
        assert_eq!(child.parent, None, "the child is detached, not deleted");
        assert_eq!(
            edges.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            vec!["e-2"],
            "only the edge touching the group cascades"
        );
    }

    #[test]
    fn saves_a_paper_node_after_its_source_is_gone_without_a_dangling_reference() {
        let (_temp, db) = open("board-missing-ref");

        // The renderer strips the dead reference before saving; the card keeps
        // its snapshot title and remains a paper node.
        let mut paper = node("n-paper", "paper");
        paper.ref_id = None;
        paper.title = Some("Sparse routing".to_string());

        let stored = upsert(&db, &[paper]);
        assert_eq!(stored[0].ref_id, None, "the dead reference is not stored");
        assert_eq!(stored[0].title.as_deref(), Some("Sparse routing"));

        let reloaded = db
            .with_connection(|connection| {
                Ok(list_board_nodes(connection)?
                    .into_iter()
                    .find(|row| row.id == "n-paper"))
            })
            .expect("the connection should be available")
            .expect("the node should persist");
        assert_eq!(reloaded.kind, "paper");
        assert_eq!(reloaded.ref_id, None);
        assert_eq!(reloaded.title.as_deref(), Some("Sparse routing"));
    }

    #[test]
    fn upgrades_a_v2_database_and_keeps_the_existing_layout() {
        let temp = TempDir::new("board-upgrade");
        let path = temp.join(DB_FILE_NAME);

        {
            let v2 = Db::open_with_migrations(&path, &[MIGRATIONS[0], MIGRATIONS[1]])
                .expect("the v2 database should open");
            v2.with_connection(|connection| {
                connection.execute(
                    "INSERT INTO board_nodes (id, kind, x, y, label)
                     VALUES ('node-1', 'text', 10, 20, 'Old card')",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO board_nodes (id, kind, x, y)
                     VALUES ('node-2', 'text', 30, 40)",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO board_edges
                         (id, source_node_id, target_node_id, kind, label)
                     VALUES ('edge-1', 'node-1', 'node-2', 'custom', 'legacy')",
                    [],
                )?;
                Ok(())
            })
            .expect("the v2 rows should insert");
        }

        let upgraded = Db::open(&path).expect("the v2 database should upgrade");
        assert_eq!(upgraded.schema_version().expect("user_version"), 8);
        upgraded
            .with_connection(|connection| {
                let parent: Option<String> = connection.query_row(
                    "SELECT parent_id FROM board_nodes WHERE id = 'node-1'",
                    [],
                    |row| row.get(0),
                )?;
                let title: Option<String> = connection.query_row(
                    "SELECT title FROM board_nodes WHERE id = 'node-1'",
                    [],
                    |row| row.get(0),
                )?;
                let kind: String = connection.query_row(
                    "SELECT kind FROM board_edges WHERE id = 'edge-1'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(parent, None);
                assert_eq!(title, None, "the old label column is not the new title");
                assert_eq!(kind, "related", "a legacy custom edge becomes related");
                Ok(())
            })
            .expect("the upgraded board should be readable");

        // The new columns and the viewport table accept writes after the upgrade.
        upsert(
            &upgraded,
            &[BoardNodeInput {
                parent: Some("node-2".to_string()),
                title: Some("New title".to_string()),
                ..node("node-1", "text")
            }],
        );
        let viewport = upgraded
            .with_connection(|connection| {
                write_board_viewport(
                    connection,
                    BoardViewport {
                        x: 1.0,
                        y: 2.0,
                        zoom: 1.0,
                    },
                )
            })
            .expect("the viewport should write");
        assert_eq!(viewport.zoom, 1.0);
    }
}
