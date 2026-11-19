use super::{Dir, ErrorKind, FILE, LIMIT};
use crate::workspace::history::{ingest::move_record, writes::existing};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::OpenOptions;
use sha2::{Digest, Sha256};
use std::{
    error::Error,
    io::{self, Write},
};

const STAGE: &str = ".accounts-update";
const PREVIOUS: &str = "previous";
const NEXT: &str = "next";
const DIGEST: &str = "sha256";

fn directory(parent: &Dir, name: &str) -> io::Result<Option<Dir>> {
    match parent.open_dir_nofollow(name) {
        Ok(dir) => Ok(Some(dir)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn discard_stage(stage: Dir) -> Result<(), Box<dyn Error>> {
    for name in [NEXT, PREVIOUS] {
        if let Some(slot) = directory(&stage, name)? {
            remove_file(&slot, FILE)?;
            slot.remove_open_dir()?;
        }
    }
    remove_file(&stage, DIGEST)?;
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

pub(super) fn read(parent: &Dir) -> Result<Option<Vec<u8>>, Box<dyn Error>> {
    if let Some(current) = existing(parent, FILE, LIMIT)? {
        return Ok(Some(current));
    }
    if let Some(stage) = directory(parent, STAGE)? {
        if let Some(previous) = directory(&stage, PREVIOUS)? {
            if let Some(original) = existing(&previous, FILE, LIMIT)? {
                journal(&stage)?.ok_or("账号库恢复记录缺失")?;
                return Ok(Some(original));
            }
        }
    }
    // The original can move back while a concurrent read checks the staging directory.
    existing(parent, FILE, LIMIT).map_err(Into::into)
}

fn journal(stage: &Dir) -> Result<Option<Vec<u8>>, Box<dyn Error>> {
    let digest = existing(stage, DIGEST, 64)?;
    if digest.as_ref().is_some_and(|bytes| {
        bytes.len() != 64 || !bytes.iter().all(|byte| byte.is_ascii_hexdigit())
    }) {
        return Err("账号库恢复记录无效".into());
    }
    Ok(digest)
}

pub(super) fn recover(parent: &Dir) -> Result<(), Box<dyn Error>> {
    let Some(stage) = directory(parent, STAGE)? else {
        return Ok(());
    };
    if let Some(previous) = directory(&stage, PREVIOUS)? {
        if existing(&previous, FILE, LIMIT)?.is_some() {
            let planned = journal(&stage)?;
            let planned = planned.as_deref().ok_or("账号库恢复记录缺失")?;
            match existing(parent, FILE, LIMIT)? {
                None => move_record(&previous, parent, FILE)?,
                Some(current) => {
                    let next = directory(&stage, NEXT)?.ok_or("账号库暂存目录缺失")?;
                    let installed = planned == fingerprint(&current).as_bytes()
                        && existing(&next, FILE, LIMIT)?.is_none();
                    if !installed {
                        return Err("账号库有并行保存，旧版本已保留在 research/.accounts-update/previous/accounts.json".into());
                    }
                }
            }
        }
    }
    discard_stage(stage)
}

pub(super) fn save(
    parent: &Dir,
    previous: Option<&[u8]>,
    bytes: &[u8],
    check: impl Fn() -> Result<(), Box<dyn Error>>,
) -> Result<(), Box<dyn Error>> {
    check()?;
    parent.create_dir(STAGE)?;
    let stage = parent.open_dir_nofollow(STAGE)?;
    let mut captured = false;
    let mut published = false;
    let operation = (|| -> Result<(), Box<dyn Error>> {
        stage.create_dir(PREVIOUS)?;
        stage.create_dir(NEXT)?;
        let before = stage.open_dir_nofollow(PREVIOUS)?;
        let next = stage.open_dir_nofollow(NEXT)?;
        create(&next, FILE, bytes)?;
        create(&stage, DIGEST, fingerprint(bytes).as_bytes())?;
        check()?;
        if previous.is_some() {
            move_record(parent, &before, FILE)?;
            captured = true;
            if existing(&before, FILE, LIMIT)?.as_deref() != previous {
                return Err("账号库已更新，请刷新后重试".into());
            }
        }
        check()?;
        move_record(&next, parent, FILE)?;
        published = true;
        if existing(parent, FILE, LIMIT)?.as_deref() != Some(bytes) {
            return Err("账号库提交结果已变化，请刷新核对".into());
        }
        check()?;
        Ok(())
    })();
    if let Err(error) = operation {
        let restored = (|| -> Result<(), Box<dyn Error>> {
            if published {
                let next = stage.open_dir_nofollow(NEXT)?;
                if existing(parent, FILE, LIMIT)?.as_deref() != Some(bytes) {
                    return Err("账号库在恢复前已更新".into());
                }
                move_record(parent, &next, FILE)?;
                if existing(&next, FILE, LIMIT)?.as_deref() != Some(bytes) {
                    move_record(&next, parent, FILE)?;
                    return Err("账号库在恢复时已更新".into());
                }
            }
            if captured {
                let before = stage.open_dir_nofollow(PREVIOUS)?;
                move_record(&before, parent, FILE)?;
            }
            discard_stage(stage)
        })();
        return if restored.is_ok() {
            Err(error)
        } else {
            Err(format!("{error}。暂存目录保留在 research/.accounts-update，请核对账号库。").into())
        };
    }
    discard_stage(stage)
}

#[cfg(test)]
#[test]
fn research_account_write_preserves_the_original_on_conflict_or_move() {
    use cap_std::ambient_authority;
    use std::cell::Cell;

    let fixture = tempfile::tempdir().unwrap();
    let root = Dir::open_ambient_dir(fixture.path(), ambient_authority()).unwrap();
    for name in ["conflict", "moved", "interrupted"] {
        root.create_dir(name).unwrap();
    }
    let conflict = root.open_dir_nofollow("conflict").unwrap();
    conflict.write(FILE, b"original").unwrap();
    let calls = Cell::new(0);
    assert!(save(&conflict, Some(b"original"), b"proposal", || {
        calls.set(calls.get() + 1);
        if calls.get() == 3 {
            conflict.write(FILE, b"other write")?;
        }
        Ok(())
    })
    .is_err());
    assert_eq!(conflict.read(FILE).unwrap(), b"other write");
    assert_eq!(
        conflict
            .read(".accounts-update/previous/accounts.json")
            .unwrap(),
        b"original"
    );

    let moved = root.open_dir_nofollow("moved").unwrap();
    moved.write(FILE, b"original").unwrap();
    calls.set(0);
    assert!(save(&moved, Some(b"original"), b"proposal", || {
        calls.set(calls.get() + 1);
        if calls.get() == 4 {
            #[cfg(target_os = "macos")]
            root.rename("moved", &root, "new-location")?;
            return Err("目录已移动".into());
        }
        Ok(())
    })
    .is_err());
    assert_eq!(moved.read(FILE).unwrap(), b"original");
    assert!(moved.symlink_metadata(STAGE).is_err());

    let interrupted = root.open_dir_nofollow("interrupted").unwrap();
    interrupted.create_dir(STAGE).unwrap();
    let stage = interrupted.open_dir_nofollow(STAGE).unwrap();
    stage.create_dir(PREVIOUS).unwrap();
    stage.create_dir(NEXT).unwrap();
    stage
        .write(DIGEST, fingerprint(b"proposal").as_bytes())
        .unwrap();
    stage.write("previous/accounts.json", b"original").unwrap();
    stage.write("next/accounts.json", b"proposal").unwrap();
    drop(stage);
    assert_eq!(read(&interrupted).unwrap().unwrap(), b"original");
    recover(&interrupted).unwrap();
    assert_eq!(interrupted.read(FILE).unwrap(), b"original");
}
