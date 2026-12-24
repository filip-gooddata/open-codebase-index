//! Rewrites the per-branch membership tables of an existing store into the
//! layout new stores are created with.
//!
//! `branch_chunks`, `branch_symbols` and the overlay's GC queue become
//! `WITHOUT ROWID` tables: a rowid table with a composite text key stores every
//! row twice, in the table and in the key's index. The `*_branch` indexes go,
//! because the key already starts with `branch`.
//!
//! `branch_call_edges` and `branch_call_edges_stale` stay rowid tables. Earlier
//! releases that share the store delete from both by `rowid` on every refresh.
//! It costs little: in `branch_call_edges` each of the two secondary indexes
//! would otherwise carry the key columns that the second copy holds. Its target
//! index instead skips the rows without a target, which no query looks up by
//! target.
//!
//! The layout is read from the schema itself. No metadata records it and
//! `schema_version` stays, so every release that opened the store before still
//! does, and a store with only some tables rewritten is an ordinary store.

use rusqlite::{params, Connection, ErrorCode, OpenFlags, Transaction, TransactionBehavior};
use std::path::Path;
use std::time::Duration;

use super::{has_schema_object, DbError, DbResult, SCHEMA_VERSION};

mod catalog_rewrite;
#[cfg(test)]
mod catalog_rewrite_tests;
pub use catalog_rewrite::*;

/// How long a step waits for another process's write to finish.
const BUSY_TIMEOUT: Duration = Duration::from_secs(10);

/// How long emptying the WAL waits for readers. A run tries it after every
/// table, and a pinned read snapshot can outlast any of the waits.
const CHECKPOINT_TIMEOUT: Duration = Duration::from_secs(2);

/// Page cache of the rewriting connection; SQLite sorts index entries within it too.
const CACHE_KIB: i64 = 256 * 1024;

const TARGET_INDEX: &str = "idx_branch_call_edges_target";
const TARGET_INDEX_SQL: &str =
    "CREATE INDEX idx_branch_call_edges_target ON branch_call_edges(branch, to_symbol_id)
                WHERE to_symbol_id IS NOT NULL";

struct RowidTable {
    name: &'static str,
    /// The second column of the `(branch, key)` primary key, and the only other column.
    key: &'static str,
    redundant_index: Option<&'static str>,
}

const ROWID_TABLES: [RowidTable; 3] = [
    RowidTable {
        name: "branch_chunks",
        key: "chunk_id",
        redundant_index: Some("idx_branch_chunks_branch"),
    },
    RowidTable {
        name: "branch_symbols",
        key: "symbol_id",
        redundant_index: Some("idx_branch_symbols_branch"),
    },
    RowidTable {
        name: "branch_call_edges_pending_gc",
        key: "edge_id",
        redundant_index: None,
    },
];

const MEMBERSHIP_TABLES: [&str; 5] = [
    "branch_chunks",
    "branch_symbols",
    "branch_call_edges",
    "branch_call_edges_stale",
    "branch_call_edges_pending_gc",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MembershipTableLayout {
    pub name: String,
    pub without_rowid: bool,
    /// Whether `compact_membership_table` has something to do.
    pub needs_compaction: bool,
    /// Bytes of the table and all its indexes.
    pub bytes: i64,
    /// About what `bytes` becomes; equal to it when nothing needs compaction.
    pub estimated_bytes: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreLayout {
    pub page_size: i64,
    pub page_count: i64,
    pub free_pages: i64,
    pub tables: Vec<MembershipTableLayout>,
}

fn busy_as_message(error: DbError) -> DbError {
    match &error {
        DbError::Sqlite(rusqlite::Error::SqliteFailure(failure, _))
            if matches!(
                failure.code,
                ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked
            ) =>
        {
            DbError::Compact(String::from(
                "another process is writing to the database. The step was undone; run the command again when it has finished",
            ))
        }
        _ => error,
    }
}

fn open_for_rewrite(db_path: &Path) -> DbResult<Connection> {
    // Neither creates nor migrates: a store no release has published is not compacted.
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(BUSY_TIMEOUT)?;
    // Off, or DROP TABLE would run an implicit DELETE to check references.
    conn.pragma_update(None, "foreign_keys", false)?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "cache_size", -CACHE_KIB)?;
    Ok(conn)
}

fn check_schema_version(conn: &Connection) -> DbResult<()> {
    let version: String = conn.query_row(
        "SELECT value FROM metadata WHERE key = 'schema_version'",
        [],
        |row| row.get(0),
    )?;
    match version.parse::<i32>() {
        Ok(6..=SCHEMA_VERSION) => Ok(()),
        _ => Err(DbError::Compact(format!(
            "schema version {version} is not one this release can rewrite"
        ))),
    }
}

/// Puts this process's temporary files next to the store until `forget_temp_directory`.
/// Neither may run inside a transaction.
fn use_store_temp_directory(conn: &Connection, db_path: &Path) -> DbResult<()> {
    let directory = db_path
        .parent()
        .and_then(Path::to_str)
        .filter(|directory| !directory.is_empty())
        .ok_or_else(|| DbError::Compact(String::from("the store path has no directory")))?;
    conn.pragma_update(None, "temp_store_directory", directory)?;
    Ok(())
}

fn forget_temp_directory(conn: &Connection) {
    // Best effort: a leftover setting only names a directory SQLite falls back from.
    let _ = conn.pragma_update(None, "temp_store_directory", "");
}

/// While it lives, SQLite puts this process's temporary files next to the store.
struct TempFilesBeside<'conn>(&'conn Connection);

impl<'conn> TempFilesBeside<'conn> {
    fn new(conn: &'conn Connection, db_path: &Path) -> DbResult<Self> {
        use_store_temp_directory(conn, db_path)?;
        Ok(Self(conn))
    }
}

impl Drop for TempFilesBeside<'_> {
    fn drop(&mut self) {
        forget_temp_directory(self.0);
    }
}

fn is_without_rowid(conn: &Connection, table: &str) -> DbResult<bool> {
    Ok(conn.query_row(
        "SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = ?1",
        params![table],
        |row| row.get(0),
    )?)
}

fn has_full_target_index(conn: &Connection) -> DbResult<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM pragma_index_list('branch_call_edges') WHERE name = ?1 AND partial = 0)",
        params![TARGET_INDEX],
        |row| row.get(0),
    )?)
}

fn needs_compaction(conn: &Connection, table: &str) -> DbResult<bool> {
    if !has_schema_object(conn, "table", table)? {
        return Ok(false);
    }
    if table == "branch_call_edges" {
        return has_full_target_index(conn);
    }
    let Some(spec) = ROWID_TABLES.iter().find(|spec| spec.name == table) else {
        return Ok(false);
    };
    if !is_without_rowid(conn, table)? {
        return Ok(true);
    }
    match spec.redundant_index {
        Some(index) => has_schema_object(conn, "index", index),
        None => Ok(false),
    }
}

fn btree_bytes(conn: &Connection, name: &str) -> DbResult<i64> {
    Ok(conn.query_row(
        "SELECT COALESCE(SUM(pgsize), 0) FROM dbstat WHERE name = ?1 AND aggregate = TRUE",
        params![name],
        |row| row.get(0),
    )?)
}

fn table_layout(conn: &Connection, table: &str) -> DbResult<MembershipTableLayout> {
    let without_rowid = is_without_rowid(conn, table)?;
    let needs_compaction = needs_compaction(conn, table)?;
    let table_bytes = btree_bytes(conn, table)?;
    let indexes = {
        // A `WITHOUT ROWID` table is its own primary key index, which has no b-tree to name.
        let mut stmt = conn.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?1 ORDER BY name",
        )?;
        let names = stmt
            .query_map(params![table], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        names
            .into_iter()
            .map(|name| Ok((btree_bytes(conn, &name)?, name)))
            .collect::<DbResult<Vec<_>>>()?
    };
    let bytes = table_bytes + indexes.iter().map(|(size, _)| size).sum::<i64>();
    let index_bytes = |wanted: &str| {
        indexes
            .iter()
            .find(|(_, name)| name == wanted)
            .map_or(0, |(size, _)| *size)
    };
    let saved = if !needs_compaction {
        0
    } else if table == "branch_call_edges" {
        let (rows, targets): (i64, i64) = conn.query_row(
            "SELECT COUNT(*), COUNT(to_symbol_id) FROM branch_call_edges",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let share = (rows - targets) as f64 / rows.max(1) as f64;
        (index_bytes(TARGET_INDEX) as f64 * share) as i64
    } else if without_rowid {
        ROWID_TABLES
            .iter()
            .find(|spec| spec.name == table)
            .and_then(|spec| spec.redundant_index)
            .map_or(0, index_bytes)
    } else {
        // The key's index becomes the table. The reverse index gains the branch
        // that the redundant index held.
        table_bytes
    };
    Ok(MembershipTableLayout {
        name: String::from(table),
        without_rowid,
        needs_compaction,
        bytes,
        estimated_bytes: bytes - saved,
    })
}

/// Reads the sizes and layout of the store without changing it. The sizes come
/// from every page of the membership tables.
pub fn inspect_store_layout(db_path: &Path) -> DbResult<StoreLayout> {
    let conn = super::open_db_read_only(db_path)?;
    let tx = conn.unchecked_transaction()?;
    let pragma =
        |name: &str| -> DbResult<i64> { Ok(tx.pragma_query_value(None, name, |row| row.get(0))?) };
    let mut tables = Vec::new();
    for table in MEMBERSHIP_TABLES {
        if has_schema_object(&tx, "table", table)? {
            tables.push(table_layout(&tx, table)?);
        }
    }
    Ok(StoreLayout {
        page_size: pragma("page_size")?,
        page_count: pragma("page_count")?,
        free_pages: pragma("freelist_count")?,
        tables,
    })
}

fn count_rows(conn: &Connection, table: &str) -> DbResult<i64> {
    Ok(
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })?,
    )
}

fn check_columns(conn: &Connection, table: &str, expected: &[&str]) -> DbResult<()> {
    let mut stmt = conn.prepare("SELECT name FROM pragma_table_info(?1) ORDER BY cid")?;
    let columns = stmt
        .query_map(params![table], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    if columns == expected {
        return Ok(());
    }
    Err(DbError::Compact(format!(
        "{table} has columns this release does not know: {}",
        columns.join(", ")
    )))
}

/// An index or trigger that DROP TABLE takes along with its table.
struct Dependent {
    kind: String,
    name: String,
    sql: String,
}

/// The table's own indexes and triggers with their exact text, which
/// `branch_call_edges_marker_is_current` compares for one of them.
fn read_dependents(conn: &Connection, table: &str) -> DbResult<Vec<Dependent>> {
    let mut stmt = conn.prepare(
        "SELECT type, name, sql FROM sqlite_master
         WHERE tbl_name = ?1 AND type IN ('index', 'trigger') AND sql IS NOT NULL
         ORDER BY rowid",
    )?;
    let dependents = stmt
        .query_map(params![table], |row| {
            Ok(Dependent {
                kind: row.get(0)?,
                name: row.get(1)?,
                sql: row.get(2)?,
            })
        })?
        .collect::<Result<_, _>>()?;
    Ok(dependents)
}

fn restore_dependents(conn: &Connection, dependents: &[Dependent]) -> DbResult<()> {
    for dependent in dependents {
        conn.execute_batch(&dependent.sql)?;
    }
    for Dependent { kind, name, .. } in dependents {
        if !has_schema_object(conn, kind, name)? {
            return Err(DbError::Compact(format!(
                "{kind} {name} was not recreated; nothing was changed"
            )));
        }
    }
    Ok(())
}

/// Creates the empty `{name}_compact`.
fn create_without_rowid(conn: &Connection, spec: &RowidTable) -> DbResult<()> {
    let RowidTable { name, key, .. } = spec;
    // The rename commits with the copy, so only another program could leave this name.
    conn.execute_batch(&format!(
        "DROP TABLE IF EXISTS {name}_compact;
         CREATE TABLE {name}_compact (
                branch TEXT NOT NULL,
                {key} TEXT NOT NULL,
                PRIMARY KEY (branch, {key})
            ) WITHOUT ROWID;"
    ))?;
    Ok(())
}

fn rewrite_without_rowid(conn: &Connection, spec: &RowidTable) -> DbResult<i64> {
    let RowidTable { name, key, .. } = spec;
    check_columns(conn, name, &["branch", key])?;
    let mut dependents = read_dependents(conn, name)?;
    dependents.retain(|dependent| Some(dependent.name.as_str()) != spec.redundant_index);

    let rows = count_rows(conn, name)?;
    create_without_rowid(conn, spec)?;
    conn.execute(
        &format!(
            "INSERT INTO {name}_compact (branch, {key}) SELECT branch, {key} FROM {name} ORDER BY branch, {key}"
        ),
        [],
    )?;
    let copied = count_rows(conn, &format!("{name}_compact"))?;
    if copied != rows {
        return Err(DbError::Compact(format!(
            "{name} has {rows} rows but {copied} were copied; nothing was changed"
        )));
    }
    // DROP TABLE fires no delete trigger.
    conn.execute_batch(&format!(
        "DROP TABLE {name}; ALTER TABLE {name}_compact RENAME TO {name};"
    ))?;
    restore_dependents(conn, &dependents)?;
    Ok(rows)
}

/// Rewrites one membership table in one transaction and returns its row count,
/// or `None` when the table is absent or already compact. A process killed
/// anywhere in it leaves the table as it was.
pub fn compact_membership_table(db_path: &Path, table: &str) -> DbResult<Option<i64>> {
    let run = || -> DbResult<Option<i64>> {
        let conn = open_for_rewrite(db_path)?;
        check_schema_version(&conn)?;
        // Otherwise RENAME rejects the schema: triggers of other tables name the
        // table that was just dropped. Their text must stay as it is.
        conn.pragma_update(None, "legacy_alter_table", true)?;
        // Declared first, so it outlives the transaction.
        let _temp_files = TempFilesBeside::new(&conn, db_path)?;
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate)?;
        if !needs_compaction(&tx, table)? {
            return Ok(None);
        }
        let rows = match ROWID_TABLES.iter().find(|spec| spec.name == table) {
            Some(spec) if !is_without_rowid(&tx, table)? => rewrite_without_rowid(&tx, spec)?,
            Some(spec) => {
                if let Some(index) = spec.redundant_index {
                    tx.execute_batch(&format!("DROP INDEX {index};"))?;
                }
                count_rows(&tx, table)?
            }
            None => {
                tx.execute_batch(&format!("DROP INDEX {TARGET_INDEX}; {TARGET_INDEX_SQL};"))?;
                count_rows(&tx, table)?
            }
        };
        tx.commit()?;
        Ok(Some(rows))
    };
    run().map_err(busy_as_message)
}

fn truncate_wal(conn: &Connection) -> DbResult<bool> {
    conn.busy_timeout(CHECKPOINT_TIMEOUT)?;
    let busy: i64 = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
    conn.busy_timeout(BUSY_TIMEOUT)?;
    Ok(busy == 0)
}

/// Moves the WAL into the database file and empties it. Returns false when
/// another process's read snapshot or write keeps it in use.
pub fn truncate_store_wal(db_path: &Path) -> DbResult<bool> {
    truncate_wal(&open_for_rewrite(db_path)?)
}

/// Rebuilds the database file without free pages. Returns whether the WAL,
/// which receives the whole new file first, could be truncated afterwards.
pub fn vacuum_store(db_path: &Path) -> DbResult<bool> {
    let run = || -> DbResult<bool> {
        let conn = open_for_rewrite(db_path)?;
        check_schema_version(&conn)?;
        if !truncate_wal(&conn)? {
            return Err(DbError::Compact(String::from(
                "another process holds a read snapshot or a write lock, so the WAL cannot be truncated before VACUUM. VACUUM did not start",
            )));
        }
        {
            let _temp_files = TempFilesBeside::new(&conn, db_path)?;
            conn.execute_batch("VACUUM;")?;
        }
        truncate_wal(&conn)
    };
    run().map_err(busy_as_message)
}
