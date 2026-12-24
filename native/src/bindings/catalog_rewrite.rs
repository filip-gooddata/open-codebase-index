use super::compact::StoreTask;
use super::database::BranchCatalogRows;
use crate::db;
use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};

#[napi(object)]
pub struct CatalogRewriteEstimate {
    pub kept_rows: i64,
    pub bytes: i64,
}

#[napi(ts_return_type = "Promise<CatalogRewriteEstimate>")]
pub fn estimate_catalog_rewrite(
    db_path: String,
    branches: Vec<String>,
) -> AsyncTask<StoreTask<CatalogRewriteEstimate>> {
    let path = PathBuf::from(db_path);
    StoreTask::spawn(move || {
        db::estimate_catalog_rewrite(&path, &branches).map(|estimate| CatalogRewriteEstimate {
            kept_rows: estimate.kept_rows,
            bytes: estimate.bytes,
        })
    })
}

/// Resolves to the size of the database file.
#[napi(ts_return_type = "Promise<number>")]
pub fn read_store_ahead(db_path: String) -> AsyncTask<StoreTask<i64>> {
    let path = PathBuf::from(db_path);
    StoreTask::spawn(move || db::read_ahead(&path))
}

type OpenRewrite = Arc<Mutex<Option<db::CatalogRewrite>>>;

fn not_open() -> db::DbError {
    db::DbError::TransactionState(String::from("The catalog rewrite is not open"))
}

/// A catalog rewrite whose transaction stays open between calls. Every step runs
/// on a worker thread and takes the transaction out of the handle first, so a
/// step that fails, and a handle that is collected, roll it back.
#[napi]
pub struct CatalogRewrite {
    path: PathBuf,
    open: OpenRewrite,
    cancellation: Arc<db::RewriteCancellation>,
}

#[napi]
impl CatalogRewrite {
    #[napi(constructor)]
    pub fn new(db_path: String) -> Self {
        Self {
            path: PathBuf::from(db_path),
            open: OpenRewrite::default(),
            cancellation: Arc::default(),
        }
    }

    #[napi(ts_return_type = "Promise<BranchCatalogRows[]>")]
    pub fn start(&self, branches: Vec<String>) -> AsyncTask<StoreTask<Vec<BranchCatalogRows>>> {
        let (path, open) = (self.path.clone(), Arc::clone(&self.open));
        let cancellation = Arc::clone(&self.cancellation);
        StoreTask::spawn(move || {
            let mut open = open.lock().unwrap_or_else(PoisonError::into_inner);
            if open.is_some() {
                return Err(db::DbError::TransactionState(String::from(
                    "The catalog rewrite is already open",
                )));
            }
            let rewrite = db::CatalogRewrite::start(&path, &branches, cancellation)?;
            let removed = rewrite.removed().iter().cloned().map(Into::into).collect();
            *open = Some(rewrite);
            Ok(removed)
        })
    }

    /// Puts catalogs back, before the commit.
    #[napi(ts_return_type = "Promise<boolean>")]
    pub fn restore(&self, branches: Vec<String>) -> AsyncTask<StoreTask<bool>> {
        let open = Arc::clone(&self.open);
        StoreTask::spawn(move || {
            let mut open = open.lock().unwrap_or_else(PoisonError::into_inner);
            let mut rewrite = open.take().ok_or_else(not_open)?;
            rewrite.restore(&branches)?;
            *open = Some(rewrite);
            Ok(true)
        })
    }

    /// Resolves to the number of `metadata_keys` that existed.
    #[napi(ts_return_type = "Promise<number>")]
    pub fn commit(
        &self,
        metadata_keys: Vec<String>,
        pending_key: String,
    ) -> AsyncTask<StoreTask<i64>> {
        let open = Arc::clone(&self.open);
        StoreTask::spawn(move || {
            let mut open = open.lock().unwrap_or_else(PoisonError::into_inner);
            let rewrite = open.take().ok_or_else(not_open)?;
            let metadata = rewrite.commit(&metadata_keys, &pending_key)?;
            Ok(metadata as i64)
        })
    }

    /// Rolls back unless it is committed. Waits for a running step.
    #[napi(ts_return_type = "Promise<boolean>")]
    pub fn rollback(&self) -> AsyncTask<StoreTask<bool>> {
        let open = Arc::clone(&self.open);
        StoreTask::spawn(move || {
            let mut open = open.lock().unwrap_or_else(PoisonError::into_inner);
            Ok(open.take().is_some())
        })
    }

    /// Makes the running step fail soon, and every later one at once.
    #[napi]
    pub fn cancel(&self) {
        self.cancellation.cancel();
    }
}
