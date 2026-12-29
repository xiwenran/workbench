use super::{scoped_fs::current_directory, Workspace};
use crate::{
    conversations::is_thread_id,
    file_identity::{identify, Identity},
};
use cap_std::{ambient_authority, fs::Dir};
use serde_json::Value;
use std::{error::Error, io::ErrorKind, path::PathBuf};

#[path = "research_feedback.rs"]
pub(crate) mod feedback;

struct Anchor {
    key: &'static str,
    registration: (Value, (u64, u64)),
    dir: Dir,
    path: PathBuf,
    identity: Identity,
}

impl Anchor {
    fn for_business(
        workspace: &Workspace,
        key: &'static str,
        project: &str,
    ) -> Result<Self, Box<dyn Error>> {
        let registration = workspace
            .registered_business_with_identity(key, project)?
            .ok_or("业务资料保存位置未登记")?;
        let path = dunce::canonicalize(
            registration.0["path"]
                .as_str()
                .ok_or("业务资料保存位置无效")?,
        )?;
        let dir = Dir::open_ambient_dir(&path, ambient_authority())?;
        let identity = identify(&dir.try_clone()?.into_std_file())?;
        if (identity.device, identity.inode) != registration.1 {
            return Err("业务资料保存位置已变化，请刷新后重试".into());
        }
        Ok(Self {
            key,
            registration,
            dir,
            path,
            identity,
        })
    }

    fn check(&self, workspace: &Workspace, project: &str) -> Result<(), Box<dyn Error>> {
        if workspace
            .registered_business_with_identity(self.key, project)?
            .as_ref()
            != Some(&self.registration)
            || !current_directory(&self.path, &self.identity)
        {
            return Err("业务资料保存位置已变化，请刷新后重试".into());
        }
        Ok(())
    }
}

mod record_write {
    use super::{Dir, ErrorKind};
    use crate::workspace::{read_scoped_bytes as existing, scoped_fs::move_record};
    use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
    use cap_std::fs::OpenOptions;
    use sha2::{Digest, Sha256};
    use std::{
        error::Error,
        io::{self, Write},
    };

    const PREVIOUS: &str = "previous";
    const NEXT: &str = "next";
    const DIGEST: &str = "sha256";
    const BEFORE_DIGEST: &str = "previous-sha256";

    pub(super) fn directory(parent: &Dir, name: &str) -> io::Result<Option<Dir>> {
        match parent.open_dir_nofollow(name) {
            Ok(dir) => Ok(Some(dir)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn discard_stage(
        record: Record,
        stage: Dir,
        previous: Option<&str>,
        next: Option<&str>,
    ) -> Result<(), Box<dyn Error>> {
        for (name, expected) in [(NEXT, next), (PREVIOUS, previous)] {
            if let Some(slot) = directory(&stage, name)? {
                if let Some(bytes) = existing(&slot, record.file, record.limit)? {
                    if Some(fingerprint(&bytes).as_str()) != expected {
                        return Err(format!(
                            "暂存槽 {name} 有未登记文件，已保留 {} 中的记录",
                            record.stage
                        )
                        .into());
                    }
                    let disposal = uuid::Uuid::new_v4().to_string();
                    stage.create_dir(&disposal)?;
                    let disposal = stage.open_dir_nofollow(&disposal)?;
                    move_record(&slot, &disposal, record.file)?;
                    let captured = existing(&disposal, record.file, record.limit)?;
                    if captured.as_deref().map(fingerprint).as_deref() != expected {
                        move_record(&disposal, &slot, record.file)?;
                        return Err("暂存文件在清理时已变化，已归还".into());
                    }
                    remove_file(&disposal, record.file)?;
                    disposal.remove_open_dir()?;
                }
                slot.remove_open_dir()?;
            }
        }
        for name in [DIGEST, BEFORE_DIGEST] {
            if journal(&stage, name)?.is_some() {
                remove_file(&stage, name)?;
            }
        }
        stage.remove_open_dir()?;
        Ok(())
    }

    fn remove_file(parent: &Dir, name: &str) -> io::Result<()> {
        match parent.remove_file(name) {
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }

    fn fingerprint(bytes: &[u8]) -> String {
        format!("{:x}", Sha256::digest(bytes))
    }

    fn create(parent: &Dir, name: &str, bytes: &[u8]) -> io::Result<()> {
        let mut options = OpenOptions::new();
        options
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = parent.open_with(name, &options)?;
        file.write_all(bytes)?;
        file.sync_all()
    }

    fn journal(stage: &Dir, name: &str) -> Result<Option<String>, Box<dyn Error>> {
        let Some(bytes) = existing(stage, name, 64)? else {
            return Ok(None);
        };
        if !(bytes.len() == 64 && bytes.iter().all(u8::is_ascii_hexdigit)
            || name == BEFORE_DIGEST && bytes == b"absent")
        {
            return Err("记录恢复凭据无效".into());
        }
        Ok(Some(String::from_utf8(bytes)?))
    }

    #[derive(Clone, Copy)]
    pub(super) struct Record {
        pub(super) file: &'static str,
        pub(super) stage: &'static str,
        pub(super) limit: u64,
    }

    impl Record {
        pub(super) fn read(self, parent: &Dir) -> Result<Option<Vec<u8>>, Box<dyn Error>> {
            if let Some(current) = existing(parent, self.file, self.limit)? {
                return Ok(Some(current));
            }
            if let Some(stage) = directory(parent, self.stage)? {
                if let Some(previous) = directory(&stage, PREVIOUS)? {
                    if let Some(original) = existing(&previous, self.file, self.limit)? {
                        journal(&stage, DIGEST)?.ok_or("记录恢复凭据缺失")?;
                        if journal(&stage, BEFORE_DIGEST)?
                            .is_some_and(|sha| sha != fingerprint(&original))
                        {
                            return Err("暂存旧记录与恢复凭据不相符".into());
                        }
                        return Ok(Some(original));
                    }
                }
            }
            existing(parent, self.file, self.limit).map_err(Into::into)
        }

        pub(super) fn recover(self, parent: &Dir) -> Result<(), Box<dyn Error>> {
            let Some(stage) = directory(parent, self.stage)? else {
                return Ok(());
            };
            let planned = journal(&stage, DIGEST)?;
            let before = journal(&stage, BEFORE_DIGEST)?;
            if let Some(previous) = directory(&stage, PREVIOUS)? {
                if let Some(original) = existing(&previous, self.file, self.limit)? {
                    if before
                        .as_ref()
                        .is_some_and(|sha| *sha != fingerprint(&original))
                    {
                        return Err("暂存旧记录与恢复凭据不相符，已保留".into());
                    }
                    let planned = planned.as_deref().ok_or("记录恢复凭据缺失")?;
                    match existing(parent, self.file, self.limit)? {
                        None => move_record(&previous, parent, self.file)?,
                        Some(current) => {
                            let next = directory(&stage, NEXT)?.ok_or("记录暂存目录缺失")?;
                            let installed = planned == fingerprint(&current)
                                && existing(&next, self.file, self.limit)?.is_none();
                            if !installed {
                                return Err(format!(
                                    "发现并行保存，旧版保留在 {}/previous/{}",
                                    self.stage, self.file
                                )
                                .into());
                            }
                        }
                    }
                }
            }
            discard_stage(self, stage, before.as_deref(), planned.as_deref())
        }

        pub(super) fn save(
            self,
            parent: &Dir,
            previous: Option<&[u8]>,
            bytes: &[u8],
            check: impl Fn() -> Result<(), Box<dyn Error>>,
        ) -> Result<(), Box<dyn Error>> {
            check()?;
            parent.create_dir(self.stage)?;
            let stage = parent.open_dir_nofollow(self.stage)?;
            let mut captured = false;
            let mut published = false;
            let before_digest = previous.map(fingerprint);
            let next_digest = fingerprint(bytes);
            let operation = (|| -> Result<(), Box<dyn Error>> {
                stage.create_dir(PREVIOUS)?;
                stage.create_dir(NEXT)?;
                let before = stage.open_dir_nofollow(PREVIOUS)?;
                let next = stage.open_dir_nofollow(NEXT)?;
                create(
                    &stage,
                    BEFORE_DIGEST,
                    before_digest.as_deref().unwrap_or("absent").as_bytes(),
                )?;
                create(&stage, DIGEST, next_digest.as_bytes())?;
                create(&next, self.file, bytes)?;
                check()?;
                if previous.is_some() {
                    move_record(parent, &before, self.file)?;
                    captured = true;
                    if existing(&before, self.file, self.limit)?.as_deref() != previous {
                        return Err("记录已更新，请刷新后重试".into());
                    }
                }
                check()?;
                move_record(&next, parent, self.file)?;
                published = true;
                if existing(parent, self.file, self.limit)?.as_deref() != Some(bytes) {
                    return Err("记录提交结果已变化，请刷新核对".into());
                }
                check()?;
                Ok(())
            })();
            if let Err(error) = operation {
                let restored = (|| -> Result<(), Box<dyn Error>> {
                    if published {
                        let next = stage.open_dir_nofollow(NEXT)?;
                        if existing(parent, self.file, self.limit)?.as_deref() != Some(bytes) {
                            return Err("记录在恢复前已更新".into());
                        }
                        move_record(parent, &next, self.file)?;
                        if existing(&next, self.file, self.limit)?.as_deref() != Some(bytes) {
                            move_record(&next, parent, self.file)?;
                            return Err("记录在恢复时已更新".into());
                        }
                    }
                    if captured {
                        let before = stage.open_dir_nofollow(PREVIOUS)?;
                        move_record(&before, parent, self.file)?;
                    }
                    discard_stage(self, stage, before_digest.as_deref(), Some(&next_digest))
                })();
                return if restored.is_ok() {
                    Err(error)
                } else {
                    Err(format!("{error}。暂存目录保留在 {}，请核对原记录。", self.stage).into())
                };
            }
            discard_stage(self, stage, before_digest.as_deref(), Some(&next_digest))
        }
    }
}
