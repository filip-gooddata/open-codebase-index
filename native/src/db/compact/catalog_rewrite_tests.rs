use std::path::PathBuf;
use std::sync::Arc;

use tempfile::TempDir;

use super::super::cleanup_scaling_tests::{symbol_id, BRANCHES};
use super::super::compact_tests::{compact_all, content_checksums, old_store, schema};
use super::super::{
    begin_read_snapshot, branch_call_edges_marker_is_current, delete_branch_catalogs,
    gc_orphan_call_edges, gc_orphan_chunks, gc_orphan_symbols, get_metadata, init_db,
    open_db_read_only,
};
use super::*;

const PENDING_KEY: &str = "prune.orphanGcPending";
const CATALOG_TABLES: [&str; 4] = [
    "branch_chunks",
    "branch_symbols",
    "branch_call_edges",
    "branch_call_edges_stale",
];

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| String::from(*value)).collect()
}

fn start(path: &Path, branches: &[&str]) -> DbResult<CatalogRewrite> {
    CatalogRewrite::start(path, &strings(branches), Arc::default())
}

/// `old_store` where branches also differ: each lacks some symbols and chunks,
/// one lives only in the overlay, and every branch has queued rows.
fn store(compacted: bool) -> (TempDir, PathBuf) {
    let (dir, path) = old_store();
    let conn = Connection::open(&path).unwrap();
    for (n, branch) in BRANCHES.iter().enumerate() {
        conn.execute(
            "DELETE FROM branch_symbols WHERE branch = ?1 AND symbol_id = ?2",
            params![branch, symbol_id(n)],
        )
        .unwrap();
        conn.execute(
            "DELETE FROM branch_chunks WHERE branch = ?1 AND chunk_id = ?2",
            params![branch, format!("chunk_{n}")],
        )
        .unwrap();
    }
    conn.execute_batch(
        "INSERT INTO branch_call_edges SELECT 'overlay-only', edge_id, to_symbol_id, is_resolved
             FROM branch_call_edges WHERE branch = 'b0' LIMIT 40;
         INSERT INTO branch_call_edges_stale SELECT 'overlay-only', edge_id
             FROM branch_call_edges_stale WHERE branch = 'b0' LIMIT 3;
         INSERT OR REPLACE INTO metadata (key, value)
             VALUES ('callGraph.orphansTracked', '1'), ('index.x.b1', '1'), ('index.x.b3', '1');",
    )
    .unwrap();
    drop(conn);
    if compacted {
        compact_all(&path);
    }
    (dir, path)
}

fn integrity(conn: &Connection) -> String {
    conn.query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .unwrap()
}

fn collect_orphans(conn: &Connection) -> [usize; 3] {
    [
        gc_orphan_symbols(conn).unwrap(),
        gc_orphan_call_edges(conn).unwrap(),
        gc_orphan_chunks(conn).unwrap(),
    ]
}

#[test]
fn a_rewrite_leaves_what_row_deletes_leave() {
    let cases: [&[&str]; 5] = [
        &["b1", "b3"],
        &["b0", "b1", "b2", "overlay-only"],
        &["overlay-only"],
        &["b0", "b1", "b2", "b3", "overlay-only"],
        &["absent"],
    ];
    let metadata_keys = strings(&["index.x.b1", "index.x.absent"]);
    for compacted in [false, true] {
        for removed in cases {
            let case = format!("{removed:?}, compacted: {compacted}");
            let (_deleted_dir, deleted_path) = store(compacted);
            let deleted = init_db(&deleted_path).unwrap();
            deleted.execute_batch("BEGIN IMMEDIATE;").unwrap();
            let expected =
                delete_branch_catalogs(&deleted, &strings(removed), &metadata_keys).unwrap();
            deleted
                .execute(
                    "INSERT INTO metadata (key, value) VALUES (?1, '1')",
                    params![PENDING_KEY],
                )
                .unwrap();
            deleted.execute_batch("COMMIT;").unwrap();

            let (dir, path) = store(compacted);
            let conn = init_db(&path).unwrap();
            let rewrite = start(&path, removed).unwrap();
            assert_eq!(rewrite.removed(), expected.branches, "{case}");
            assert_eq!(
                rewrite.commit(&metadata_keys, PENDING_KEY).unwrap(),
                expected.metadata,
                "{case}"
            );

            assert_eq!(
                content_checksums(&conn),
                content_checksums(&deleted),
                "{case}"
            );
            assert_eq!(collect_orphans(&conn), collect_orphans(&deleted), "{case}");
            assert_eq!(
                content_checksums(&conn),
                content_checksums(&deleted),
                "{case}"
            );
            assert_eq!(integrity(&conn), "ok");
            assert!(branch_call_edges_marker_is_current(&conn).unwrap());
            let fresh = init_db(&dir.path().join("fresh.db")).unwrap();
            assert_eq!(schema(&conn), schema(&fresh), "{case}");
        }
    }
}

#[test]
fn restored_catalogs_are_as_if_never_named() {
    for compacted in [false, true] {
        let (_expected_dir, expected_path) = store(compacted);
        start(&expected_path, &["b1"])
            .unwrap()
            .commit(&[], PENDING_KEY)
            .unwrap();

        let (_dir, path) = store(compacted);
        let mut rewrite = start(&path, &["b0", "b1", "b2", "overlay-only"]).unwrap();
        rewrite.restore(&strings(&["b2", "unnamed"])).unwrap();
        rewrite.restore(&strings(&["b0", "overlay-only"])).unwrap();
        let left: Vec<_> = rewrite
            .removed()
            .iter()
            .map(|r| r.branch.as_str())
            .collect();
        assert_eq!(left, ["b1"]);
        rewrite.commit(&[], PENDING_KEY).unwrap();

        let conn = Connection::open(&path).unwrap();
        let expected = Connection::open(&expected_path).unwrap();
        assert_eq!(content_checksums(&conn), content_checksums(&expected));
        assert_eq!(schema(&conn), schema(&expected));
        assert_eq!(integrity(&conn), "ok");
    }
}

#[test]
fn restoring_every_catalog_keeps_the_orphan_tracking() {
    let (_dir, path) = store(false);
    let mut rewrite = start(&path, &["b1"]).unwrap();
    rewrite.restore(&strings(&["b1"])).unwrap();
    rewrite.commit(&[], PENDING_KEY).unwrap();
    let conn = Connection::open(&path).unwrap();
    assert_eq!(
        get_metadata(&conn, "callGraph.orphansTracked")
            .unwrap()
            .as_deref(),
        Some("1")
    );
}

#[test]
fn a_dropped_failed_or_cancelled_rewrite_changes_nothing() {
    let (_dir, path) = store(false);
    let conn = Connection::open(&path).unwrap();
    let before = (content_checksums(&conn), schema(&conn));
    let unchanged = || {
        assert_eq!((content_checksums(&conn), schema(&conn)), before);
        // The write lock is free again.
        conn.execute_batch("BEGIN IMMEDIATE; ROLLBACK;").unwrap();
    };

    drop(start(&path, &["b1"]).unwrap());
    unchanged();

    let mut rewrite = start(&path, &["b0", "b1"]).unwrap();
    rewrite.restore(&strings(&["b0"])).unwrap();
    drop(rewrite);
    unchanged();

    let cancellation = Arc::new(RewriteCancellation::default());
    let mut rewrite =
        CatalogRewrite::start(&path, &strings(&["b1"]), Arc::clone(&cancellation)).unwrap();
    cancellation.cancel();
    assert!(rewrite.restore(&strings(&["b1"])).is_err());
    assert!(rewrite.commit(&[], PENDING_KEY).is_err());
    unchanged();
    assert!(CatalogRewrite::start(&path, &strings(&["b1"]), cancellation).is_err());
    unchanged();

    let writer = Connection::open(&path).unwrap();
    writer
        .execute_batch("ALTER TABLE branch_call_edges_stale ADD COLUMN extra TEXT;")
        .unwrap();
    let error = start(&path, &["b1"]).err().unwrap().to_string();
    assert!(
        error.contains("branch_call_edges_stale has columns"),
        "{error}"
    );
    assert_eq!(content_checksums(&conn)[0], before.0[0]);
    assert!(has_schema_object(&conn, "index", "idx_branch_chunks_branch").unwrap());
}

#[test]
fn readers_keep_their_snapshot_while_a_rewrite_is_open_and_after_it() {
    let (_dir, path) = store(false);
    let mut reader = open_db_read_only(&path).unwrap();
    begin_read_snapshot(&mut reader).unwrap();
    let before = content_checksums(&reader);
    let rewrite = start(&path, &["b1"]).unwrap();
    assert_eq!(content_checksums(&reader), before);
    rewrite.commit(&[], PENDING_KEY).unwrap();
    assert_eq!(content_checksums(&reader), before);
}

#[test]
fn a_store_before_the_overlay_is_rewritten() {
    let (_dir, path) = store(false);
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(
        "DROP TRIGGER branch_call_edges_legacy_write; DROP TRIGGER branch_call_edges_edge_deleted;
         DROP TRIGGER branch_call_edges_member_deleted; DROP TRIGGER branch_symbols_invalidate_orphan_tracking;
         DROP TABLE branch_call_edges_pending_gc; DROP TABLE branch_call_edges_stale; DROP TABLE branch_call_edges;",
    )
    .unwrap();
    let rewrite = start(&path, &["b1"]).unwrap();
    assert_eq!(rewrite.removed()[0].branch_call_edges, 0);
    rewrite.commit(&[], PENDING_KEY).unwrap();
    let branches: i64 = conn
        .query_row(
            "SELECT COUNT(DISTINCT branch) FROM branch_symbols",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(branches, 3);
}

#[test]
fn the_estimate_counts_the_kept_rows_and_bounds_their_size() {
    let (_dir, path) = store(true);
    let removed = strings(&["b1", "overlay-only"]);
    let estimate = estimate_catalog_rewrite(&path, &removed).unwrap();
    start(&path, &["b1", "overlay-only"])
        .unwrap()
        .commit(&[], PENDING_KEY)
        .unwrap();
    let conn = Connection::open(&path).unwrap();
    let rows: i64 = CATALOG_TABLES
        .iter()
        .map(|table| count_rows(&conn, table).unwrap())
        .sum();
    assert_eq!(estimate.kept_rows, rows);
    let bytes: i64 = inspect_store_layout(&path)
        .unwrap()
        .tables
        .iter()
        .filter(|table| CATALOG_TABLES.contains(&table.name.as_str()))
        .map(|table| table.bytes)
        .sum();
    assert!(
        (bytes / 2..bytes * 2).contains(&estimate.bytes),
        "estimated {}, got {bytes}",
        estimate.bytes
    );
}

#[test]
fn reading_ahead_reads_the_whole_file() {
    let (_dir, path) = store(true);
    let size = std::fs::metadata(&path).unwrap().len();
    assert!(size > 0);
    assert_eq!(read_ahead(&path).unwrap() as u64, size);
}
