use super::cleanup_scaling_tests::{
    query_plan, seed_store, spread_symbol_ids, symbol_id, trigger_statements, BRANCHES,
    EDGES_PER_SYMBOL,
};
use super::*;
use std::path::PathBuf;
use tempfile::TempDir;
use xxhash_rust::xxh3::Xxh3;

/// The membership tables, indexes and triggers of a store that 0.38.2-gd.19
/// created, from before new stores got the compact layout.
pub(super) fn restore_rowid_layout(conn: &Connection) {
    conn.execute_batch("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON; BEGIN;")
        .unwrap();
    for (table, key) in [
        ("branch_chunks", "chunk_id"),
        ("branch_symbols", "symbol_id"),
        ("branch_call_edges_pending_gc", "edge_id"),
    ] {
        let dependents: Vec<String> = conn
            .prepare("SELECT sql FROM sqlite_master WHERE tbl_name = ?1 AND type <> 'table' AND sql IS NOT NULL ORDER BY rowid")
            .unwrap()
            .query_map(params![table], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        conn.execute_batch(&format!(
            "CREATE TABLE old (branch TEXT NOT NULL, {key} TEXT NOT NULL, PRIMARY KEY (branch, {key}));
             INSERT INTO old SELECT * FROM {table};
             DROP TABLE {table};
             ALTER TABLE old RENAME TO {table};"
        ))
        .unwrap();
        for sql in dependents {
            conn.execute_batch(&sql).unwrap();
        }
    }
    conn.execute_batch(
        "CREATE INDEX idx_branch_chunks_branch ON branch_chunks(branch);
         CREATE INDEX idx_branch_symbols_branch ON branch_symbols(branch);
         DROP INDEX idx_branch_call_edges_target;
         CREATE INDEX idx_branch_call_edges_target ON branch_call_edges(branch, to_symbol_id);
         COMMIT;
         PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;",
    )
    .unwrap();
}

const SYMBOLS: usize = 200;

/// A store in the old layout with rows in every table, unresolved targets,
/// queued rows and the marker that a delete trigger would clear.
pub(super) fn old_store() -> (TempDir, PathBuf) {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("codebase.db");
    seed_store(&path, SYMBOLS);
    let mut conn = init_db(&path).unwrap();
    for branch in BRANCHES {
        let chunks: Vec<String> = (0..SYMBOLS).map(|n| format!("chunk_{n}")).collect();
        add_chunks_to_branch_batch(&mut conn, branch, &chunks).unwrap();
    }
    conn.execute_batch(
        "UPDATE branch_call_edges SET to_symbol_id = NULL, is_resolved = 0
             WHERE edge_id IN (SELECT edge_id FROM branch_call_edges ORDER BY edge_id LIMIT 700);
         INSERT INTO branch_call_edges_pending_gc SELECT branch, edge_id FROM branch_call_edges_stale;
         INSERT INTO metadata (key, value) VALUES ('callGraph.orphansTracked', '1');",
    )
    .unwrap();
    restore_rowid_layout(&conn);
    (dir, path)
}

pub(super) fn compact_all(path: &Path) -> Vec<String> {
    let pending: Vec<String> = inspect_store_layout(path)
        .unwrap()
        .tables
        .into_iter()
        .filter(|table| table.needs_compaction)
        .map(|table| table.name)
        .collect();
    for table in &pending {
        assert!(compact_membership_table(path, table).unwrap().is_some());
    }
    pending
}

/// Every table's rows in logical order.
pub(super) fn content_checksums(conn: &Connection) -> Vec<(String, u64)> {
    let tables: Vec<String> = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    tables
        .into_iter()
        .map(|table| {
            let mut stmt = conn.prepare(&format!("SELECT * FROM {table}")).unwrap();
            let columns = stmt.column_count();
            let mut lines: Vec<String> = stmt
                .query_map([], |row| {
                    (0..columns)
                        .map(|index| Ok(format!("{:?}", row.get_ref(index)?)))
                        .collect::<Result<Vec<_>, _>>()
                        .map(|values| values.join("|"))
                })
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            lines.sort();
            let mut hasher = Xxh3::new();
            for line in &lines {
                hasher.update(line.as_bytes());
                hasher.update(b"\n");
            }
            (table, hasher.digest())
        })
        .collect()
}

/// Every schema object with its text, minus the quotes RENAME puts around a name.
pub(super) fn schema(conn: &Connection) -> Vec<(String, String)> {
    conn.prepare("SELECT type || ':' || name, COALESCE(sql, '') FROM sqlite_master ORDER BY 1")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get::<_, String>(1)?)))
        .unwrap()
        .map(|row| {
            let (name, sql) = row.unwrap();
            let words: Vec<&str> = sql.split_whitespace().collect();
            (name, words.join(" ").replace('"', ""))
        })
        .collect()
}

#[test]
fn compacting_gives_an_old_store_the_new_layout_and_changes_no_row() {
    let (dir, path) = old_store();
    let conn = Connection::open(&path).unwrap();
    let before = content_checksums(&conn);
    let edges: Vec<_> = BRANCHES
        .iter()
        .map(|branch| get_call_edge_fingerprints_for_branch(&conn, branch).unwrap())
        .collect();

    assert_eq!(
        compact_all(&path),
        [
            "branch_chunks",
            "branch_symbols",
            "branch_call_edges",
            "branch_call_edges_pending_gc"
        ]
    );

    // The connection that was open all along reads the new layout.
    assert_eq!(content_checksums(&conn), before);
    let edges_after: Vec<_> = BRANCHES
        .iter()
        .map(|branch| get_call_edge_fingerprints_for_branch(&conn, branch).unwrap())
        .collect();
    assert_eq!(edges_after, edges);
    // No delete trigger ran, and nothing is left for the next open to change.
    assert_eq!(
        get_metadata(&conn, "callGraph.orphansTracked")
            .unwrap()
            .as_deref(),
        Some("1")
    );
    assert!(branch_call_edges_marker_is_current(&conn).unwrap());
    let compacted = schema(&conn);
    drop(conn);
    let conn = init_db(&path).unwrap();
    assert_eq!(schema(&conn), compacted);
    let fresh = init_db(&dir.path().join("fresh.db")).unwrap();
    assert_eq!(compacted, schema(&fresh));

    let integrity: String = conn
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(integrity, "ok");

    assert!(compact_all(&path).is_empty());
    assert_eq!(
        compact_membership_table(&path, "branch_chunks").unwrap(),
        None
    );
}

#[test]
fn opening_an_old_store_does_not_compact_it() {
    let (_dir, path) = old_store();
    let conn = Connection::open(&path).unwrap();
    let before = schema(&conn);
    drop(init_db(&path).unwrap());
    drop(open_db_read_only(&path).unwrap());
    let layout = inspect_store_layout(&path).unwrap();
    assert_eq!(schema(&conn), before);
    for table in &layout.tables {
        assert_eq!(
            table.needs_compaction,
            table.name != "branch_call_edges_stale",
            "{table:?}"
        );
        assert_eq!(table.needs_compaction, table.estimated_bytes < table.bytes);
    }
}

#[test]
fn a_store_with_any_mix_of_compacted_tables_answers_and_cleans_up_the_same() {
    let tables = [
        "branch_chunks",
        "branch_symbols",
        "branch_call_edges",
        "branch_call_edges_pending_gc",
    ];
    let run = |compacted: &[&str]| {
        let (_dir, path) = old_store();
        for table in compacted {
            compact_membership_table(&path, table).unwrap().unwrap();
        }
        let mut conn = init_db(&path).unwrap();
        let ids = spread_symbol_ids(SYMBOLS, 15);
        let mut seen = Vec::new();
        let mut note = |conn: &Connection| seen.push(content_checksums(conn));

        copy_branch_catalog(&mut conn, "b0", "seeded", &[]).unwrap();
        note(&conn);
        // As 0.34.0 removes members: the triggers queue the overlay rows.
        for id in &ids {
            conn.execute(
                "DELETE FROM branch_symbols WHERE branch = 'b1' AND symbol_id = ?1",
                params![id],
            )
            .unwrap();
        }
        note(&conn);
        gc_pending_branch_call_edges(&conn).unwrap();
        note(&conn);
        clear_call_edge_targets_for_symbols(&conn, &ids).unwrap();
        delete_branch_symbols_by_symbol_ids(&conn, &ids).unwrap();
        gc_orphan_symbols_among(&conn, &ids).unwrap();
        note(&conn);
        conn.execute_batch("BEGIN IMMEDIATE;").unwrap();
        delete_branch_catalogs(&conn, &[String::from("b2")], &[]).unwrap();
        conn.execute_batch("COMMIT;").unwrap();
        gc_orphan_symbols(&conn).unwrap();
        gc_orphan_call_edges(&conn).unwrap();
        gc_orphan_chunks(&conn).unwrap();
        note(&conn);
        seen
    };

    let expected = run(&[]);
    for mask in 1..(1 << tables.len()) {
        let compacted: Vec<&str> = (0..tables.len())
            .filter(|bit| mask & (1 << bit) != 0)
            .map(|bit| tables[bit])
            .collect();
        assert_eq!(run(&compacted), expected, "{compacted:?}");
    }
}

/// The queue drain exactly as 0.38.2-gd.4 to gd.19 run it.
fn gd19_drain_sql(table: &str) -> String {
    format!(
        "DELETE FROM {table} WHERE rowid IN (
                SELECT o.rowid
                FROM branch_call_edges_pending_gc q
                CROSS JOIN {table} o
                WHERE o.branch = q.branch AND o.edge_id = q.edge_id AND NOT EXISTS (
                SELECT 1
                FROM call_edges ce
                INNER JOIN branch_symbols bs
                    ON bs.symbol_id = ce.from_symbol_id AND bs.branch = o.branch
                WHERE ce.id = o.edge_id
            )
            )"
    )
}

#[test]
fn earlier_releases_drain_the_queue_of_a_compacted_store_by_rowid() {
    let (_dir, path) = old_store();
    compact_all(&path);
    let conn = init_db(&path).unwrap();
    conn.execute(
        "DELETE FROM branch_symbols WHERE branch = 'b1' AND symbol_id = ?1",
        params![symbol_id(0)],
    )
    .unwrap();
    assert_eq!(
        conn.execute(&gd19_drain_sql("branch_call_edges"), [])
            .unwrap(),
        EDGES_PER_SYMBOL
    );
    // Edge 0 of symbol 0 carries the stale mark.
    assert_eq!(
        conn.execute(&gd19_drain_sql("branch_call_edges_stale"), [])
            .unwrap(),
        1
    );
}

#[test]
fn a_failed_rewrite_leaves_the_table_and_a_rerun_finishes() {
    let (_dir, path) = old_store();
    let conn = Connection::open(&path).unwrap();
    // The rewrite reaches its last step, then cannot recreate this trigger.
    conn.execute_batch(
        "CREATE TABLE elsewhere (x);
         CREATE TRIGGER doomed AFTER INSERT ON branch_symbols BEGIN SELECT 1; END;
         PRAGMA writable_schema = ON;
         UPDATE sqlite_master SET sql = 'CREATE TRIGGER doomed AFTER INSERT ON branch_symbols BEGIN SELECT 1; END; bogus' WHERE name = 'doomed';
         PRAGMA writable_schema = OFF;
         CREATE TABLE branch_symbols_compact (left_over TEXT);",
    )
    .unwrap();
    let before = content_checksums(&conn);
    let layout = schema(&conn);

    compact_membership_table(&path, "branch_chunks")
        .unwrap()
        .unwrap();
    assert!(compact_membership_table(&path, "branch_symbols").is_err());
    assert_eq!(content_checksums(&conn), before);
    let chunks_only: Vec<_> = schema(&conn)
        .into_iter()
        .filter(|(name, _)| !name.contains("branch_chunks"))
        .collect();
    let layout: Vec<_> = layout
        .into_iter()
        .filter(|(name, _)| !name.contains("branch_chunks"))
        .collect();
    assert_eq!(chunks_only, layout);

    conn.execute_batch("DROP TRIGGER doomed;").unwrap();
    assert_eq!(
        compact_all(&path),
        [
            "branch_symbols",
            "branch_call_edges",
            "branch_call_edges_pending_gc"
        ]
    );
    // The table another run could have left under the working name is gone.
    assert!(!has_schema_object(&conn, "table", "branch_symbols_compact").unwrap());
}

#[test]
fn a_store_in_use_is_left_intact() {
    let (_dir, path) = old_store();
    let mut reader = open_db_read_only(&path).unwrap();
    begin_read_snapshot(&mut reader).unwrap();
    let before = content_checksums(&reader);

    // A pinned snapshot does not stop the rewrite, and keeps reading its own rows.
    compact_all(&path);
    assert_eq!(content_checksums(&reader), before);
    assert!(!truncate_store_wal(&path).unwrap());
    let refusal = vacuum_store(&path).unwrap_err().to_string();
    assert!(refusal.contains("read snapshot"), "{refusal}");
    drop(reader);

    let writer = Connection::open(&path).unwrap();
    writer.execute_batch("BEGIN IMMEDIATE;").unwrap();
    assert!(vacuum_store(&path).is_err());
    writer.execute_batch("ROLLBACK;").unwrap();
    assert!(vacuum_store(&path).unwrap());
    assert_eq!(content_checksums(&writer), before);
    assert_eq!(inspect_store_layout(&path).unwrap().free_pages, 0);
}

#[test]
fn a_store_before_the_overlay_is_compacted_without_migrating_it() {
    let (_dir, path) = old_store();
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(
        "DROP TRIGGER branch_call_edges_legacy_write; DROP TRIGGER branch_call_edges_edge_deleted;
         DROP TRIGGER branch_call_edges_member_deleted; DROP TRIGGER branch_symbols_invalidate_orphan_tracking;
         DROP TABLE branch_call_edges_pending_gc; DROP TABLE branch_call_edges_stale; DROP TABLE branch_call_edges;
         DELETE FROM metadata WHERE key = 'branch_call_edges_version';
         UPDATE metadata SET value = '7' WHERE key = 'schema_version';",
    )
    .unwrap();
    assert_eq!(compact_all(&path), ["branch_chunks", "branch_symbols"]);
    assert_eq!(
        get_metadata(&conn, "schema_version").unwrap().as_deref(),
        Some("7")
    );
    conn.execute(
        "UPDATE metadata SET value = '9' WHERE key = 'schema_version'",
        [],
    )
    .unwrap();
    assert!(compact_membership_table(&path, "branch_chunks").is_err());
}

#[test]
fn hot_queries_seek_in_both_layouts() {
    let (_dir, path) = old_store();
    let check = |layout: &str| {
        let conn = init_db(&path).unwrap();
        let mut statements: Vec<String> = [
            "SELECT chunk_id FROM branch_chunks WHERE branch = 'b1'",
            "SELECT COUNT(*) FROM branch_chunks WHERE branch = 'b1' AND chunk_id = 'x'",
            "SELECT DISTINCT chunk_id FROM branch_chunks WHERE chunk_id IN ('x', 'y')",
            "DELETE FROM branch_chunks WHERE chunk_id IN ('x', 'y')",
            "DELETE FROM branch_chunks WHERE branch = 'b1'",
            "INSERT OR IGNORE INTO branch_chunks (branch, chunk_id) SELECT 'b9', chunk_id FROM branch_chunks WHERE branch = 'b1'",
            "SELECT symbol_id FROM branch_symbols WHERE branch = 'b1'",
            "SELECT EXISTS (SELECT 1 FROM branch_symbols WHERE symbol_id = 'x')",
            "DELETE FROM branch_symbols WHERE branch = 'b1' AND symbol_id IN ('x', 'y')",
            "INSERT OR IGNORE INTO branch_symbols (branch, symbol_id) SELECT 'b9', symbol_id FROM branch_symbols WHERE branch = 'b1'",
            "DELETE FROM branch_call_edges WHERE branch = 'b1'",
            "DELETE FROM branch_call_edges WHERE edge_id = 'x'",
            "DELETE FROM branch_call_edges_stale WHERE branch = 'b1'",
        ]
        .map(String::from)
        .to_vec();
        for trigger in [
            "branch_call_edges_member_deleted",
            "branch_call_edges_edge_deleted",
            "branch_call_edges_legacy_write",
        ] {
            statements.extend(trigger_statements(&conn, trigger));
        }
        for statement in &statements {
            for step in query_plan(&conn, statement) {
                assert!(
                    !step.starts_with("SCAN") || step.contains("CONSTANT ROW"),
                    "{layout}: {statement}: {step}"
                );
            }
        }
        let clear = query_plan(
            &conn,
            "UPDATE branch_call_edges SET to_symbol_id = NULL, is_resolved = 0
             WHERE branch IN (SELECT 'b1') AND to_symbol_id IN ('x', 'y')",
        );
        assert!(
            clear.iter().any(|step| step
                .contains("INDEX idx_branch_call_edges_target (branch=? AND to_symbol_id=?)")),
            "{layout}: {clear:?}"
        );
    };
    check("rowid");
    compact_all(&path);
    check("compact");
}
