use std::{collections::HashMap, path::PathBuf, sync::Arc};

use carpo_core::{jobs::grouped::FileKind, state::AppState as CoreState};
use parking_lot::Mutex;
use uuid::Uuid;

use crate::secrets_store::SecretsStore;

#[derive(Debug, Clone)]
pub struct FileRecord {
    pub dir: PathBuf,
    pub path: PathBuf,
    pub kind: FileKind,
}

#[derive(Clone)]
pub struct ServerState {
    pub core: Arc<CoreState>,
    pub data_dir: PathBuf,
    pub secrets: Arc<SecretsStore>,
    files: Arc<Mutex<HashMap<Uuid, FileRecord>>>,
}

impl ServerState {
    pub fn new(core: Arc<CoreState>, data_dir: PathBuf, secrets: Arc<SecretsStore>) -> Self {
        // Everything this process does on behalf of a caller was asked for
        // over a socket, so provider endpoints coming out of settings are
        // screened as untrusted input. Declared here rather than in `main` so
        // the route tests run under the same policy as the shipped binary.
        carpo_core::ocr::base_url::set_policy(
            carpo_core::ocr::base_url::BaseUrlPolicy::NetworkFacing,
        );
        Self {
            core,
            data_dir,
            secrets,
            files: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn insert_file(&self, id: Uuid, record: FileRecord) {
        self.files.lock().insert(id, record);
    }

    /// Atomically updates an existing file record. Returns `false` if the
    /// entry was concurrently removed (so a racing rotation never resurrects a
    /// deleted upload).
    pub fn update_file<F>(&self, id: Uuid, f: F) -> bool
    where
        F: FnOnce(&mut FileRecord),
    {
        let mut guard = self.files.lock();
        if let Some(record) = guard.get_mut(&id) {
            f(record);
            true
        } else {
            false
        }
    }

    pub fn file(&self, id: Uuid) -> Option<FileRecord> {
        self.files.lock().get(&id).cloned()
    }

    pub fn remove_file(&self, id: Uuid) -> Option<FileRecord> {
        self.files.lock().remove(&id)
    }
}
