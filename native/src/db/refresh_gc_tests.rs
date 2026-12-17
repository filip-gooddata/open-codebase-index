//! What refresh's orphan collection deletes and costs on generated stores.
//!
//! `refresh_gc_report` is ignored by default. Run it with
//! `cargo test --release --lib refresh_gc_report -- --ignored --nocapture`.
//! `REFRESH_GC_SYMBOLS` (comma-separated symbol counts) sets the store sizes
//! and `REFRESH_GC_REMOVED` how many symbols a refresh removes.

use super::cleanup_scaling_tests::{
    query_plan, seed_store, spread_symbol_ids, symbol_id, BRANCHES, EDGES_PER_SYMBOL,
};
use super::*;
use rusqlite::ffi;
use std::cell::Cell;
use std::os::raw::{c_int, c_void};
use std::path::Path;
use std::time::{Duration, Instant};
use tempfile::TempDir;

const REFRESHED_BRANCH: &str = "b1";

thread_local! {
    static VM_STEPS: Cell<u64> = const { Cell::new(0) };
}

extern "C" fn count_vm_step(_: *mut c_void) -> c_int {
    VM_STEPS.with(|steps| steps.set(steps.get() + 1));
    0
}

/// VM instructions SQLite runs for `operation`, over every statement and
/// trigger it executes on `conn`.
fn vm_steps<T>(conn: &Connection, operation: impl FnOnce() -> T) -> (u64, T) {
    VM_STEPS.with(|steps| steps.set(0));
    // SAFETY: the handle is live for the duration of the borrow, and the
    // handler is removed before it ends.
    unsafe {
        ffi::sqlite3_progress_handler(conn.handle(), 1, Some(count_vm_step), std::ptr::null_mut())
    };
    let result = operation();
    unsafe { ffi::sqlite3_progress_handler(conn.handle(), 0, None, std::ptr::null_mut()) };
    (VM_STEPS.with(Cell::get), result)
}

/// Pages this connection read from the file (or the OS cache) since it opened.
fn cache_misses(conn: &Connection) -> i64 {
    let (mut current, mut highwater) = (0, 0);
    // SAFETY: the handle is live and both out-pointers are valid.
    unsafe {
        ffi::sqlite3_db_status(
            conn.handle(),
            ffi::SQLITE_DBSTATUS_CACHE_MISS,
            &mut current,
            &mut highwater,
            0,
        )
    };
    i64::from(current)
}

/// Make each of `ids` a member of `REFRESHED_BRANCH` only, as a symbol a
/// branch added is. The other branches drop their members and overlay rows the
/// way branch writers do.
fn make_exclusive(conn: &Connection, ids: &[String]) {
    for branch in BRANCHES
        .iter()
        .filter(|branch| **branch != REFRESHED_BRANCH)
    {
        delete_branch_symbols_for_branch(conn, branch, ids).unwrap();
    }
}

/// What refresh does to its branch's membership before collecting orphans.
fn refresh_removes(conn: &Connection, ids: &[String]) {
    delete_branch_symbols_for_branch(conn, REFRESHED_BRANCH, ids).unwrap();
}

/// The previous refresh path: both global GCs.
fn global_gc(conn: &Connection) -> usize {
    gc_orphan_symbols(conn).unwrap() + gc_orphan_call_edges(conn).unwrap()
}

fn rows(conn: &Connection, sql: &str) -> Vec<String> {
    let mut stmt = conn.prepare(sql).unwrap();
    let rows = stmt
        .query_map([], |row| {
            let columns = row.as_ref().column_count();
            let mut values = Vec::with_capacity(columns);
            for index in 0..columns {
                values.push(match row.get_ref(index)? {
                    rusqlite::types::ValueRef::Null => String::from("NULL"),
                    rusqlite::types::ValueRef::Integer(value) => value.to_string(),
                    rusqlite::types::ValueRef::Text(value) => {
                        String::from_utf8_lossy(value).into_owned()
                    }
                    other => format!("{other:?}"),
                });
            }
            Ok(values.join("|"))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    rows
}

/// Every call-graph row of the store, in a fixed order.
fn call_graph_dump(conn: &Connection) -> Vec<(String, Vec<String>)> {
    [
        ("symbols", "SELECT * FROM symbols ORDER BY id"),
        ("call_edges", "SELECT * FROM call_edges ORDER BY id"),
        (
            "branch_symbols",
            "SELECT * FROM branch_symbols ORDER BY branch, symbol_id",
        ),
        (
            "branch_call_edges",
            "SELECT * FROM branch_call_edges ORDER BY branch, edge_id",
        ),
        (
            "branch_call_edges_stale",
            "SELECT * FROM branch_call_edges_stale ORDER BY branch, edge_id",
        ),
        (
            "branch_call_edges_pending_gc",
            "SELECT * FROM branch_call_edges_pending_gc ORDER BY branch, edge_id",
        ),
        ("metadata", "SELECT * FROM metadata ORDER BY key"),
    ]
    .into_iter()
    .map(|(table, sql)| (table.to_string(), rows(conn, sql)))
    .collect()
}

fn count(conn: &Connection, table: &str) -> i64 {
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
        row.get(0)
    })
    .unwrap()
}

/// An irregular store a refresh of `REFRESHED_BRANCH` is about to collect:
/// it returns the symbols the refresh removed, some of which another branch
/// still holds. Other branches hold queued, stale and legacy-shaped rows.
fn irregular_refresh(dir: &TempDir) -> (std::path::PathBuf, Vec<String>) {
    let symbols = 120;
    let path = dir.path().join("store.db");
    seed_store(&path, symbols);
    let conn = init_db(&path).unwrap();
    let exclusive = spread_symbol_ids(symbols, 12);
    let shared: Vec<String> = (0..12).map(|i| symbol_id(i * 10 + 3)).collect();
    make_exclusive(&conn, &exclusive);
    // A writer without overlay cleanup leaves b0's rows for some shared
    // symbols' edges queued; b3 lost every overlay row; an unresolved edge with
    // a NULL target, and edges that target the removed symbols, stay. b2 keeps
    // a target and a stale mark for a removed symbol's edges that no queue
    // recorded.
    conn.execute_batch(&format!(
        "DELETE FROM branch_symbols WHERE branch = 'b0' AND symbol_id IN ('{}', '{}');
         DELETE FROM branch_call_edges WHERE branch = 'b3';
         DELETE FROM branch_call_edges_stale WHERE branch = 'b3';
         UPDATE call_edges SET to_symbol_id = NULL, is_resolved = 0 WHERE id = '{}:1';
         UPDATE call_edges SET to_symbol_id = '{}' WHERE id = '{}:2';
         INSERT INTO branch_call_edges (branch, edge_id, to_symbol_id, is_resolved) VALUES ('b2', '{}:0', NULL, 0);
         INSERT OR IGNORE INTO branch_call_edges_stale (branch, edge_id) VALUES ('b2', '{}:1');",
        shared[0],
        shared[1],
        exclusive[0],
        exclusive[1],
        symbol_id(50),
        exclusive[2],
        exclusive[2],
    ))
    .unwrap();
    let mut removed = exclusive;
    removed.extend(shared);
    refresh_removes(&conn, &removed);
    (path, removed)
}

#[test]
fn collecting_the_removed_symbols_deletes_what_the_global_gcs_delete() {
    let dir = TempDir::new().unwrap();
    let (path, removed) = irregular_refresh(&dir);
    let copy = dir.path().join("copy.db");
    std::fs::copy(&path, &copy).unwrap();

    let before = {
        let conn = init_db(&path).unwrap();
        (count(&conn, "symbols"), count(&conn, "call_edges"))
    };
    let global = init_db(&path).unwrap();
    global_gc(&global);
    let bounded = init_db(&copy).unwrap();
    let deleted = gc_orphan_symbols_among(&bounded, &removed).unwrap();

    assert_eq!(deleted, 12);
    assert_eq!(count(&bounded, "symbols"), before.0 - 12);
    assert_eq!(
        count(&bounded, "call_edges"),
        before.1 - (12 * EDGES_PER_SYMBOL) as i64
    );
    assert_eq!(count(&bounded, "branch_call_edges_pending_gc"), 0);
    assert_eq!(call_graph_dump(&bounded), call_graph_dump(&global));
    // Nothing the refresh orphaned is left for a global GC.
    assert_eq!(global_gc(&bounded), 0);
}

#[test]
fn collecting_the_removed_symbols_leaves_orphans_nobody_named() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store.db");
    seed_store(&path, 40);
    let conn = init_db(&path).unwrap();
    let unnamed = symbol_id(5);
    let named = symbol_id(9);
    delete_branch_symbols_by_symbol_ids(&conn, &[unnamed.clone(), named.clone()]).unwrap();

    assert_eq!(
        gc_orphan_symbols_among(&conn, &[named.clone(), named.clone(), symbol_id(1)]).unwrap(),
        1
    );
    let symbol_ids = rows(&conn, "SELECT id FROM symbols");
    assert!(symbol_ids.contains(&unnamed));
    assert!(!symbol_ids.contains(&named));
    assert!(symbol_ids.contains(&symbol_id(1)));
    // The global GC still finds it.
    assert_eq!(gc_orphan_symbols(&conn).unwrap(), 1);
}

#[test]
fn collecting_no_symbols_still_drains_the_queue() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store.db");
    seed_store(&path, 40);
    let conn = init_db(&path).unwrap();
    conn.execute(
        "DELETE FROM branch_symbols WHERE branch = 'b2' AND symbol_id = ?1",
        params![symbol_id(4)],
    )
    .unwrap();
    assert_eq!(
        count(&conn, "branch_call_edges_pending_gc"),
        EDGES_PER_SYMBOL as i64
    );
    let targets = count(&conn, "branch_call_edges");

    assert_eq!(gc_orphan_symbols_among(&conn, &[]).unwrap(), 0);
    assert_eq!(count(&conn, "branch_call_edges_pending_gc"), 0);
    assert_eq!(
        count(&conn, "branch_call_edges"),
        targets - EDGES_PER_SYMBOL as i64
    );
}

#[test]
fn collecting_on_a_store_without_the_overlay_deletes_edges_and_symbols() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store.db");
    seed_store(&path, 40);
    let conn = init_db(&path).unwrap();
    conn.execute_batch(
        "DROP TRIGGER branch_call_edges_legacy_write;
         DROP TRIGGER branch_call_edges_edge_deleted;
         DROP TRIGGER branch_call_edges_member_deleted;
         DROP TABLE branch_call_edges;
         DROP TABLE branch_call_edges_stale;
         DROP TABLE branch_call_edges_pending_gc;",
    )
    .unwrap();
    let ids = vec![symbol_id(2), symbol_id(3)];
    delete_branch_symbols_by_symbol_ids(&conn, &ids).unwrap();

    assert_eq!(gc_orphan_symbols_among(&conn, &ids).unwrap(), 2);
    assert_eq!(count(&conn, "call_edges"), (38 * EDGES_PER_SYMBOL) as i64);
}

/// VM steps of the previous and the bounded collection after a refresh of a
/// `symbols`-symbol store removes `removed` symbols only it held.
fn collection_steps(symbols: usize, removed: usize) -> (u64, u64) {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store.db");
    seed_store(&path, symbols);
    {
        let conn = init_db(&path).unwrap();
        let ids = spread_symbol_ids(symbols, removed.max(1));
        let ids = &ids[..removed];
        make_exclusive(&conn, ids);
        refresh_removes(&conn, ids);
    }
    let copy = dir.path().join("copy.db");
    std::fs::copy(&path, &copy).unwrap();
    let ids = spread_symbol_ids(symbols, removed.max(1))[..removed].to_vec();
    let global = init_db(&path).unwrap();
    let (global_steps, deleted) = vm_steps(&global, || global_gc(&global));
    let bounded = init_db(&copy).unwrap();
    let (bounded_steps, bounded_deleted) = vm_steps(&bounded, || {
        gc_orphan_symbols_among(&bounded, &ids).unwrap()
    });
    assert_eq!(deleted, removed);
    assert_eq!(bounded_deleted, removed);
    (global_steps, bounded_steps)
}

#[test]
fn collecting_a_refresh_costs_the_same_in_a_store_four_times_the_size() {
    for removed in [0, 20] {
        let (global_small, small) = collection_steps(300, removed);
        let (global_large, large) = collection_steps(1_200, removed);
        assert!(
            large <= small + small / 10 + 50,
            "{removed} removed: {small} steps in the small store, {large} in the large one"
        );
        // The global GCs read every symbol and call edge.
        assert!(
            global_large > global_small * 3,
            "{removed} removed: {global_small} then {global_large}"
        );
        assert!(
            global_small > small * 5,
            "{removed} removed: {global_small} against {small}"
        );
    }
}

#[test]
fn collection_reads_the_removed_symbols_rows_by_index() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store.db");
    seed_store(&path, 40);
    let conn = init_db(&path).unwrap();
    conn.execute_batch("ANALYZE;").unwrap();
    let plans: Vec<Vec<String>> = [
        String::from("SELECT EXISTS (SELECT 1 FROM branch_symbols WHERE symbol_id = 'x')"),
        String::from("SELECT id FROM call_edges WHERE from_symbol_id = 'x' AND id IS NOT NULL"),
        String::from("DELETE FROM branch_call_edges WHERE edge_id = 'x'"),
        String::from("DELETE FROM branch_call_edges_stale WHERE edge_id = 'x'"),
        String::from("DELETE FROM call_edges WHERE from_symbol_id = 'x'"),
        String::from("DELETE FROM symbols WHERE id = 'x'"),
    ]
    .iter()
    .map(|sql| query_plan(&conn, sql))
    .collect();
    for plan in &plans {
        assert!(
            plan.iter()
                .all(|line| !line.starts_with("SCAN") || line == "SCAN CONSTANT ROW"),
            "{plans:#?}"
        );
    }
}

#[test]
fn collecting_a_removed_caller_handles_a_null_legacy_edge_id() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store.db");
    seed_store(&path, 4);
    let conn = init_db(&path).unwrap();
    let ids = [symbol_id(0)];
    conn.execute(
        "INSERT INTO call_edges (id, from_symbol_id, target_name, call_type, line, col)
         VALUES (NULL, ?1, 'legacy', 'Call', 1, 0)",
        params![ids[0]],
    )
    .unwrap();
    make_exclusive(&conn, &ids);
    refresh_removes(&conn, &ids);
    assert_eq!(gc_orphan_symbols_among(&conn, &ids).unwrap(), 1);
    assert_eq!(count(&conn, "call_edges"), (3 * EDGES_PER_SYMBOL) as i64);
}

#[test]
fn clearing_targets_seeks_each_overlay_even_without_a_branch_member() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store.db");
    seed_store(&path, 1_000);
    let conn = init_db(&path).unwrap();
    let target = symbol_id(3);
    let other = symbol_id(4);
    for analyzed in [false, true] {
        if analyzed {
            conn.execute_batch("ANALYZE").unwrap();
        }
        conn.execute_batch("SAVEPOINT clear_targets").unwrap();
        // An older writer can leave targets behind after removing membership.
        conn.execute(
            "INSERT INTO branch_call_edges (branch, edge_id, to_symbol_id, is_resolved)
             VALUES ('overlay only', ?1, ?2, 1), ('overlay only', ?3, ?4, 1)",
            params![
                format!("{}:0", symbol_id(0)),
                target,
                format!("{}:1", symbol_id(0)),
                other
            ],
        )
        .unwrap();
        let (steps, cleared) = vm_steps(&conn, || {
            clear_call_edge_targets_for_symbols(&conn, &[target.clone(), "absent".into()]).unwrap()
        });
        assert_eq!(cleared, EDGES_PER_SYMBOL);
        let resolved = |sql: &str| {
            conn.query_row(sql, [], |row| row.get::<_, usize>(0))
                .unwrap()
        };
        assert_eq!(
            resolved("SELECT COUNT(*) FROM branch_call_edges WHERE to_symbol_id IS NULL AND is_resolved = 0"),
            EDGES_PER_SYMBOL * BRANCHES.len() + 1
        );
        assert_eq!(
            resolved("SELECT COUNT(*) FROM branch_call_edges WHERE branch = 'overlay only' AND is_resolved = 1"),
            1
        );
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM branch_call_edges WHERE to_symbol_id = ?1",
                params![target],
                |row| row.get::<_, usize>(0),
            )
            .unwrap(),
            0
        );
        // Even a single step per unrelated overlay would exceed this bound.
        assert!(steps < 10_000, "{steps} steps, analyzed = {analyzed}");
        conn.execute_batch("ROLLBACK TO clear_targets; RELEASE clear_targets")
            .unwrap();
    }
}

#[test]
fn embedding_collection_skips_the_payload_pages_of_referenced_vectors() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store.db");
    {
        let conn = init_db(&path).unwrap();
        conn.execute_batch(
            "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 256)
             INSERT INTO embeddings (content_hash, embedding, chunk_text, model, created_at)
             SELECT printf('hash-%04d', n), zeroblob(3500), 'text', 'model', 0 FROM seq;
             INSERT INTO chunks (chunk_id, content_hash, file_path, start_line, end_line, language)
             SELECT content_hash, content_hash, 'path', 1, 1, 'typescript' FROM embeddings;",
        )
        .unwrap();
    }
    // Measure cold SQLite page reads on a fresh connection, independent of OS caching.
    let conn = init_db(&path).unwrap();
    conn.execute_batch("PRAGMA mmap_size=0").unwrap();
    let before = cache_misses(&conn);
    assert_eq!(gc_orphan_embeddings(&conn).unwrap(), 0);
    let reads = cache_misses(&conn) - before;
    assert!(reads < 64, "{reads} page reads for 256 retained vectors");
}

fn env_list(name: &str, default: &[usize]) -> Vec<usize> {
    match std::env::var(name) {
        Ok(value) => value
            .split(',')
            .map(|part| part.trim().parse().unwrap())
            .collect(),
        Err(_) => default.to_vec(),
    }
}

struct Measured {
    elapsed: Duration,
    steps: u64,
    pages: i64,
    deleted: usize,
}

/// Run `operation` in a write transaction on a fresh connection to `path`,
/// with SQLite's own page cache empty. The OS file cache stays warm: this
/// measures pages SQLite reads, not disk latency.
fn measure(path: &Path, operation: impl FnOnce(&Connection) -> usize) -> Measured {
    let conn = init_db(path).unwrap();
    let opened = cache_misses(&conn);
    conn.execute_batch("BEGIN IMMEDIATE;").unwrap();
    let start = Instant::now();
    let (steps, deleted) = vm_steps(&conn, || operation(&conn));
    conn.execute_batch("COMMIT;").unwrap();
    Measured {
        elapsed: start.elapsed(),
        steps,
        pages: cache_misses(&conn) - opened,
        deleted,
    }
}

#[test]
#[ignore = "refresh GC report; run with --ignored --nocapture"]
fn refresh_gc_report() {
    let sizes = env_list("REFRESH_GC_SYMBOLS", &[20_000, 80_000, 320_000]);
    let removed_count = env_list("REFRESH_GC_REMOVED", &[25])[0];
    println!(
        "SQLite {} (bundled), {} branches, {EDGES_PER_SYMBOL} edges per symbol, every symbol in every branch",
        rusqlite::version(),
        BRANCHES.len()
    );
    for symbols in sizes {
        let dir = TempDir::new().unwrap();
        let seed = dir.path().join("seed.db");
        seed_store(&seed, symbols);
        let ids = spread_symbol_ids(symbols, removed_count);
        {
            let conn = init_db(&seed).unwrap();
            make_exclusive(&conn, &ids);
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                .unwrap();
            println!(
                "\n== {symbols} symbols, {} call_edges, {} branch_symbols, {} branch_call_edges, {} pages",
                count(&conn, "call_edges"),
                count(&conn, "branch_symbols"),
                count(&conn, "branch_call_edges"),
                conn.query_row("PRAGMA page_count", [], |row| row.get::<_, i64>(0)).unwrap(),
            );
        }
        for (case, removed) in [("no-op refresh", &[][..]), ("small delta", &ids[..])] {
            for (label, bounded) in [
                ("global gc_orphan_symbols + gc_orphan_call_edges", false),
                ("gc_orphan_symbols_among", true),
            ] {
                let path = dir.path().join(format!("{case}-{bounded}.db"));
                std::fs::copy(&seed, &path).unwrap();
                {
                    let conn = init_db(&path).unwrap();
                    refresh_removes(&conn, removed);
                }
                let measured = measure(&path, |conn| {
                    if bounded {
                        gc_orphan_symbols_among(conn, removed).unwrap()
                    } else {
                        global_gc(conn)
                    }
                });
                println!(
                    "{symbols:>7} symbols  {case:<13}  {label:<48} {:>10.3?}  {:>11} VM steps  {:>7} pages read  deleted {}",
                    measured.elapsed, measured.steps, measured.pages, measured.deleted
                );
            }
        }
    }
}
