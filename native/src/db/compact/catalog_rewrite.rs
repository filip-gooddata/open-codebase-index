//! Removes branch catalogs by copying the ones that stay.
//!
//! Deleting a catalog's rows touches a random page of the reverse indexes for
//! almost every row. When most of the rows go, it is much cheaper to copy the
//! rest into new tables in key order, sort their indexes once, and drop the old
//! tables. The new tables get the compact layout on the way.
//!
//! Everything happens in one transaction, so no catalog ever loses one table's
//! rows without the others'. The old tables are dropped behind a savepoint: a
//! catalog that turns out to be in use before the commit gets its rows back
//! from them, without another copy of everything else.

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use rusqlite::{ffi, params, params_from_iter, Connection, InterruptHandle};

use super::super::branch_prune::{count_branch_catalog_rows, distinct_branches, BranchCatalogRows};
use super::{
    busy_as_message, check_columns, check_schema_version, create_without_rowid,
    forget_temp_directory, has_schema_object, is_without_rowid, open_for_rewrite, read_dependents,
    restore_dependents, rewrite_without_rowid, use_store_temp_directory, DbError, DbResult,
    ROWID_TABLES, TARGET_INDEX, TARGET_INDEX_SQL,
};

/// The tables that hold a catalog's rows. The overlay's GC queue is not one:
/// deleting a catalog leaves its queued rows to the next drain.
const CATALOG_TABLES: [CatalogTable; 4] = [
    CatalogTable {
        name: "branch_chunks",
        columns: &["branch", "chunk_id"],
    },
    CatalogTable {
        name: "branch_symbols",
        columns: &["branch", "symbol_id"],
    },
    CatalogTable {
        name: "branch_call_edges",
        columns: &["branch", "edge_id", "to_symbol_id", "is_resolved"],
    },
    CatalogTable {
        name: "branch_call_edges_stale",
        columns: &["branch", "edge_id"],
    },
];

const PENDING_GC_TABLE: &str = "branch_call_edges_pending_gc";

/// `branch_symbols_invalidate_orphan_tracking` deletes it with every membership
/// row, and DROP TABLE fires no trigger.
const ORPHANS_TRACKED_KEY: &str = "callGraph.orphansTracked";

struct CatalogTable {
    name: &'static str,
    /// Starts with the primary key.
    columns: &'static [&'static str],
}

impl CatalogTable {
    fn key(&self) -> &'static str {
        self.columns[1]
    }

    fn create_compact(&self, conn: &Connection) -> DbResult<()> {
        let name = self.name;
        if let Some(spec) = ROWID_TABLES.iter().find(|spec| spec.name == name) {
            return create_without_rowid(conn, spec);
        }
        // Earlier releases that share the store delete from both by rowid.
        let extra = if self.columns.len() > 2 {
            "to_symbol_id TEXT,
                is_resolved INTEGER NOT NULL DEFAULT 0,"
        } else {
            ""
        };
        conn.execute_batch(&format!(
            "DROP TABLE IF EXISTS {name}_compact;
             CREATE TABLE {name}_compact (
                branch TEXT NOT NULL,
                edge_id TEXT NOT NULL,
                {extra}
                PRIMARY KEY (branch, edge_id)
            );"
        ))?;
        Ok(())
    }

    fn copy_catalog(&self, conn: &Connection, from: &str, to: &str, branch: &str) -> DbResult<()> {
        let columns = self.columns.join(", ");
        conn.prepare_cached(&format!(
            "INSERT INTO {to} ({columns})
             SELECT {columns} FROM {from} WHERE branch = ?1 ORDER BY {}",
            self.key()
        ))?
        .execute(params![branch])?;
        Ok(())
    }
}

fn existing_catalog_tables(conn: &Connection) -> DbResult<Vec<&'static CatalogTable>> {
    let mut tables = Vec::new();
    for table in &CATALOG_TABLES {
        if has_schema_object(conn, "table", table.name)? {
            tables.push(table);
        }
    }
    Ok(tables)
}

/// Stops a rewrite from another thread.
#[derive(Default)]
pub struct RewriteCancellation {
    cancelled: AtomicBool,
    running: Mutex<Option<InterruptHandle>>,
}

impl RewriteCancellation {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        let running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(handle) = running.as_ref() {
            handle.interrupt();
        }
    }

    fn watch(&self, conn: &Connection) {
        *self.running.lock().unwrap_or_else(PoisonError::into_inner) =
            Some(conn.get_interrupt_handle());
    }

    fn check(&self) -> DbResult<()> {
        if self.cancelled.load(Ordering::SeqCst) {
            return Err(DbError::Compact(String::from(
                "the rewrite was cancelled; nothing was changed",
            )));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CatalogRewriteEstimate {
    pub kept_rows: i64,
    /// About the size of the new tables with their indexes.
    pub bytes: i64,
}

/// Counts what a rewrite without `removed` would copy.
pub fn estimate_catalog_rewrite(
    db_path: &Path,
    removed: &[String],
) -> DbResult<CatalogRewriteEstimate> {
    /// Record header, cell pointer, and pages that are not quite full.
    const ENTRY_OVERHEAD: i64 = 12;
    let conn = super::super::open_db_read_only(db_path)?;
    let tx = conn.unchecked_transaction()?;
    let removed: BTreeSet<&str> = removed.iter().map(String::as_str).collect();
    let mut estimate = CatalogRewriteEstimate {
        kept_rows: 0,
        bytes: 0,
    };
    for table in existing_catalog_tables(&tx)? {
        let CatalogTable { name, .. } = table;
        let mut branches = Vec::new();
        distinct_branches(&tx, name, &mut branches)?;
        for branch in branches.iter().filter(|b| !removed.contains(b.as_str())) {
            let rows: i64 = tx
                .prepare_cached(&format!("SELECT COUNT(*) FROM {name} WHERE branch = ?1"))?
                .query_row(params![branch], |row| row.get(0))?;
            let key_bytes: i64 = tx
                .prepare_cached(&format!(
                    "SELECT COALESCE(MAX(LENGTH({key})), 0)
                     FROM (SELECT {key} FROM {name} WHERE branch = ?1 LIMIT 100)",
                    key = table.key()
                ))?
                .query_row(params![branch], |row| row.get(0))?;
            let pair = branch.len() as i64 + key_bytes + ENTRY_OVERHEAD;
            let entry = match *name {
                // Table and target index hold a target; the key and edge indexes do not.
                "branch_call_edges" => 4 * pair + key_bytes,
                "branch_call_edges_stale" => 3 * pair,
                _ => 2 * pair,
            };
            estimate.kept_rows += rows;
            estimate.bytes += rows * entry;
        }
    }
    Ok(estimate)
}

/// Reads the whole database file in order, so that the random page reads that
/// follow find it in the OS cache. Returns its size.
///
/// It reads through SQLite's own file handle. Opening the file separately would,
/// on closing it, drop the POSIX locks of every connection in this process.
pub fn read_ahead(db_path: &Path) -> DbResult<i64> {
    const BUFFER_BYTES: usize = 8 * 1024 * 1024;
    let conn = super::super::open_db_read_only(db_path)?;
    let check = |code: std::ffi::c_int| match code {
        ffi::SQLITE_OK => Ok(()),
        _ => Err(rusqlite::Error::SqliteFailure(
            ffi::Error::new(code),
            Some(String::from("reading the database file ahead")),
        )),
    };
    let mut file: *mut ffi::sqlite3_file = std::ptr::null_mut();
    let mut size: ffi::sqlite3_int64 = 0;
    // SAFETY: the open connection owns `file` for longer than this function uses it, and its
    // methods stay valid as long. `buffer` holds at least the `amount` bytes each read writes.
    unsafe {
        check(ffi::sqlite3_file_control(
            conn.handle(),
            c"main".as_ptr(),
            ffi::SQLITE_FCNTL_FILE_POINTER,
            std::ptr::addr_of_mut!(file).cast(),
        ))?;
        let methods = file.as_ref().and_then(|file| file.pMethods.as_ref());
        let Some((read, file_size)) = methods.and_then(|m| m.xRead.zip(m.xFileSize)) else {
            return Ok(0);
        };
        check(file_size(file, &mut size))?;
        let mut buffer = vec![0u8; BUFFER_BYTES];
        let mut offset = 0;
        while offset < size {
            let amount = (size - offset).min(BUFFER_BYTES as i64);
            check(read(
                file,
                buffer.as_mut_ptr().cast(),
                amount as std::ffi::c_int,
                offset,
            ))?;
            offset += amount;
        }
    }
    Ok(size)
}

/// An open write transaction in which the given catalogs are gone. Dropping it
/// without `commit` rolls everything back.
pub struct CatalogRewrite {
    conn: Connection,
    tables: Vec<&'static CatalogTable>,
    removed: Vec<BranchCatalogRows>,
    cancellation: Arc<RewriteCancellation>,
}

impl Drop for CatalogRewrite {
    fn drop(&mut self) {
        if !self.conn.is_autocommit() {
            // Closing the connection would roll back as well, but the pragma has to come after it.
            let _ = self.conn.execute_batch("ROLLBACK;");
        }
        forget_temp_directory(&self.conn);
    }
}

impl CatalogRewrite {
    /// Rewrites the tables without `branches`. Holds the store's write lock from
    /// here to the end; readers keep their snapshots.
    pub fn start(
        db_path: &Path,
        branches: &[String],
        cancellation: Arc<RewriteCancellation>,
    ) -> DbResult<Self> {
        let run = || -> DbResult<Self> {
            let conn = open_for_rewrite(db_path)?;
            check_schema_version(&conn)?;
            // Triggers of other tables name the ones that are renamed, and keep their text.
            conn.pragma_update(None, "legacy_alter_table", true)?;
            // The caller empties the WAL. Checkpointing gigabytes inside COMMIT would hide
            // for that long that the rewrite is already final.
            conn.pragma_update(None, "wal_autocheckpoint", 0)?;
            use_store_temp_directory(&conn, db_path)?;
            cancellation.watch(&conn);
            // From here on, an error drops it and with it the transaction.
            let mut rewrite = Self {
                conn,
                tables: Vec::new(),
                removed: Vec::new(),
                cancellation,
            };
            rewrite.conn.execute_batch("BEGIN IMMEDIATE;")?;
            rewrite.tables = existing_catalog_tables(&rewrite.conn)?;
            rewrite.removed = count_branch_catalog_rows(&rewrite.conn, branches)?;
            for table in &rewrite.tables {
                rewrite.replace_table(table)?;
            }
            let conn = &rewrite.conn;
            if has_schema_object(conn, "table", PENDING_GC_TABLE)?
                && !is_without_rowid(conn, PENDING_GC_TABLE)?
            {
                for spec in ROWID_TABLES.iter().filter(|s| s.name == PENDING_GC_TABLE) {
                    rewrite_without_rowid(conn, spec)?;
                }
            }
            rewrite.drop_old_tables()?;
            Ok(rewrite)
        };
        run().map_err(busy_as_message)
    }

    /// Rows of each removed catalog, in the order the caller named them.
    pub fn removed(&self) -> &[BranchCatalogRows] {
        &self.removed
    }

    /// Leaves the old rows in `{name}_pruned`, which has no secondary index or trigger.
    fn replace_table(&self, table: &CatalogTable) -> DbResult<()> {
        let conn = &self.conn;
        let CatalogTable { name, columns } = table;
        check_columns(conn, name, columns)?;
        let mut dependents = read_dependents(conn, name)?;
        for dependent in &dependents {
            conn.execute_batch(&format!("DROP {} {};", dependent.kind, dependent.name))?;
        }
        table.create_compact(conn)?;

        let removed: BTreeSet<&str> = self.removed.iter().map(|r| r.branch.as_str()).collect();
        let mut branches = Vec::new();
        distinct_branches(conn, name, &mut branches)?;
        let new_name = format!("{name}_compact");
        // In key order, so every page is filled once and never revisited.
        for branch in branches.iter().filter(|b| !removed.contains(b.as_str())) {
            self.cancellation.check()?;
            table.copy_catalog(conn, name, &new_name, branch)?;
        }
        conn.execute_batch(&format!(
            "DROP TABLE IF EXISTS {name}_pruned;
             ALTER TABLE {name} RENAME TO {name}_pruned;
             ALTER TABLE {new_name} RENAME TO {name};"
        ))?;

        let redundant = ROWID_TABLES
            .iter()
            .find(|spec| spec.name == *name)
            .and_then(|spec| spec.redundant_index);
        dependents.retain(|dependent| Some(dependent.name.as_str()) != redundant);
        for dependent in &mut dependents {
            if dependent.name == TARGET_INDEX {
                dependent.sql = String::from(TARGET_INDEX_SQL);
            }
        }
        self.cancellation.check()?;
        restore_dependents(conn, &dependents)
    }

    fn drop_old_tables(&self) -> DbResult<()> {
        self.conn.execute_batch("SAVEPOINT old_tables;")?;
        for table in &self.tables {
            self.cancellation.check()?;
            self.conn
                .execute_batch(&format!("DROP TABLE {}_pruned;", table.name))?;
        }
        Ok(())
    }

    /// Puts catalogs back. The caller must drop the rewrite after an error.
    pub fn restore(&mut self, branches: &[String]) -> DbResult<()> {
        self.conn
            .execute_batch("ROLLBACK TO old_tables; RELEASE old_tables;")?;
        for branch in branches {
            if !self.removed.iter().any(|rows| rows.branch == *branch) {
                continue;
            }
            for table in &self.tables {
                self.cancellation.check()?;
                let old_name = format!("{}_pruned", table.name);
                table.copy_catalog(&self.conn, &old_name, table.name, branch)?;
            }
            self.removed.retain(|rows| rows.branch != *branch);
        }
        self.drop_old_tables()
    }

    /// Commits with the metadata a row delete of the same catalogs leaves:
    /// `metadata_keys` and the orphan tracking gone, `pending_key` set. Returns
    /// how many of the keys existed.
    pub fn commit(self, metadata_keys: &[String], pending_key: &str) -> DbResult<usize> {
        self.cancellation.check()?;
        let conn = &self.conn;
        let mut metadata = 0;
        for keys in metadata_keys.chunks(500) {
            let placeholders = vec!["?"; keys.len()].join(", ");
            metadata += conn.execute(
                &format!("DELETE FROM metadata WHERE key IN ({placeholders})"),
                params_from_iter(keys),
            )?;
        }
        if self.removed.iter().any(|rows| rows.branch_symbols > 0) {
            conn.execute(
                "DELETE FROM metadata WHERE key = ?1",
                params![ORPHANS_TRACKED_KEY],
            )?;
        }
        conn.execute(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES (?1, '1')",
            params![pending_key],
        )?;
        conn.execute_batch("COMMIT;")?;
        Ok(metadata)
    }
}
