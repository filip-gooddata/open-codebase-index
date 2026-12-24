use crate::db;
use napi::bindgen_prelude::{AsyncTask, Error, Result, ToNapiValue, TypeName};
use napi::{Env, Task};
use napi_derive::napi;
use std::path::PathBuf;

type StoreWork<T> = Box<dyn FnOnce() -> db::DbResult<T> + Send>;

/// Runs work on a store file on a worker thread, with a connection of its own. In a large store
/// every step takes from seconds to minutes, and the event loop has to keep running meanwhile.
pub struct StoreTask<T: Send + 'static>(Option<StoreWork<T>>);

impl<T: Send + 'static> StoreTask<T> {
    pub(super) fn spawn(work: impl FnOnce() -> db::DbResult<T> + Send + 'static) -> AsyncTask<Self>
    where
        T: ToNapiValue + TypeName,
    {
        AsyncTask::new(Self(Some(Box::new(work))))
    }
}

impl<T: ToNapiValue + TypeName + Send + 'static> Task for StoreTask<T> {
    type Output = T;
    type JsValue = T;

    fn compute(&mut self) -> Result<T> {
        let work = self
            .0
            .take()
            .ok_or_else(|| Error::from_reason("Store task already ran"))?;
        work().map_err(|e| Error::from_reason(e.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: T) -> Result<T> {
        Ok(output)
    }
}

#[napi(object)]
pub struct MembershipTableLayout {
    pub name: String,
    pub without_rowid: bool,
    pub needs_compaction: bool,
    pub bytes: i64,
    pub estimated_bytes: i64,
}

#[napi(object)]
pub struct StoreLayout {
    pub page_size: i64,
    pub page_count: i64,
    pub free_pages: i64,
    pub tables: Vec<MembershipTableLayout>,
}

impl From<db::StoreLayout> for StoreLayout {
    fn from(layout: db::StoreLayout) -> Self {
        Self {
            page_size: layout.page_size,
            page_count: layout.page_count,
            free_pages: layout.free_pages,
            tables: layout
                .tables
                .into_iter()
                .map(|table| MembershipTableLayout {
                    name: table.name,
                    without_rowid: table.without_rowid,
                    needs_compaction: table.needs_compaction,
                    bytes: table.bytes,
                    estimated_bytes: table.estimated_bytes,
                })
                .collect(),
        }
    }
}

#[napi(ts_return_type = "Promise<StoreLayout>")]
pub fn inspect_store_layout(db_path: String) -> AsyncTask<StoreTask<StoreLayout>> {
    let path = PathBuf::from(db_path);
    StoreTask::spawn(move || db::inspect_store_layout(&path).map(StoreLayout::from))
}

/// Resolves to the table's row count, or -1 when there was nothing to do.
#[napi(ts_return_type = "Promise<number>")]
pub fn compact_membership_table(db_path: String, table: String) -> AsyncTask<StoreTask<i64>> {
    let path = PathBuf::from(db_path);
    StoreTask::spawn(move || {
        db::compact_membership_table(&path, &table).map(|rows| rows.unwrap_or(-1))
    })
}

#[napi(ts_return_type = "Promise<boolean>")]
pub fn truncate_store_wal(db_path: String) -> AsyncTask<StoreTask<bool>> {
    let path = PathBuf::from(db_path);
    StoreTask::spawn(move || db::truncate_store_wal(&path))
}

#[napi(ts_return_type = "Promise<boolean>")]
pub fn vacuum_store(db_path: String) -> AsyncTask<StoreTask<bool>> {
    let path = PathBuf::from(db_path);
    StoreTask::spawn(move || db::vacuum_store(&path))
}
