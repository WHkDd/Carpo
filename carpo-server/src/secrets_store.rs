use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

use carpo_core::{
    error::{AppError, AppResult},
    secrets::{SecretFuture, SecretKey, SecretProvider},
};
use parking_lot::RwLock;
use uuid::Uuid;

#[derive(Debug)]
pub struct SecretsStore {
    path: PathBuf,
    values: RwLock<HashMap<SecretKey, String>>,
}

impl SecretsStore {
    pub fn open(path: PathBuf) -> AppResult<Self> {
        let values = if path.exists() {
            let raw = fs::read_to_string(&path)
                .map_err(|e| AppError::Config(format!("secrets read {}: {e}", path.display())))?;
            serde_json::from_str(&raw)
                .map_err(|e| AppError::Config(format!("secrets parse {}: {e}", path.display())))?
        } else {
            let mut seeded = HashMap::new();
            for key in [
                SecretKey::PaddleToken,
                SecretKey::OpenaiKey,
                SecretKey::OpenrouterKey,
                SecretKey::OpenaiCompatibleKey,
            ] {
                if let Ok(value) = std::env::var(key.env_var()) {
                    if !value.is_empty() {
                        seeded.insert(key, value);
                    }
                }
            }
            if !seeded.is_empty() {
                write_secret_file(&path, &seeded)?;
            }
            seeded
        };
        Ok(Self {
            path,
            values: RwLock::new(values),
        })
    }

    pub fn status(&self) -> HashMap<SecretKey, bool> {
        let values = self.values.read();
        [
            SecretKey::PaddleToken,
            SecretKey::OpenaiKey,
            SecretKey::OpenrouterKey,
            SecretKey::OpenaiCompatibleKey,
        ]
        .into_iter()
        .map(|key| (key, values.get(&key).is_some_and(|v| !v.is_empty())))
        .collect()
    }

    pub fn set(&self, key: SecretKey, value: String) -> AppResult<()> {
        let mut values = self.values.write();
        let mut next = values.clone();
        next.insert(key, value);
        write_secret_file(&self.path, &next)?;
        *values = next;
        Ok(())
    }

    pub fn delete(&self, key: SecretKey) -> AppResult<()> {
        let mut values = self.values.write();
        let mut next = values.clone();
        next.remove(&key);
        write_secret_file(&self.path, &next)?;
        *values = next;
        Ok(())
    }
}

impl SecretProvider for SecretsStore {
    fn get<'a>(&'a self, key: SecretKey) -> SecretFuture<'a> {
        Box::pin(async move { Ok(self.values.read().get(&key).cloned()) })
    }
}

fn write_secret_file(path: &Path, values: &HashMap<SecretKey, String>) -> AppResult<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|e| AppError::Internal(format!("secrets dir {}: {e}", parent.display())))?;
    let raw = serde_json::to_vec_pretty(values)
        .map_err(|e| AppError::Internal(format!("secrets encode: {e}")))?;
    // Create a sibling temp file with mode 0600 *before* writing plaintext
    // secrets, then rename atomically so keys are never world-readable and a
    // mid-write failure never corrupts secrets.json.
    let tmp = parent.join(format!(".secrets-{}.tmp", Uuid::new_v4().simple()));
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let write_res = opts
        .open(&tmp)
        .and_then(|mut file| {
            file.write_all(&raw)?;
            file.sync_all()
        });
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(AppError::Internal(format!(
            "secrets save {}: {e}",
            path.display()
        )));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)) {
            let _ = fs::remove_file(&tmp);
            return Err(AppError::Internal(format!(
                "secrets chmod 0600 {}: {e}",
                path.display()
            )));
        }
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(AppError::Internal(format!(
            "secrets rename {}: {e}",
            path.display()
        )));
    }
    Ok(())
}
