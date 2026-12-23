use super::{LinkRun, Workspace};
use crate::{
    file_identity::{identify, Identity},
    workspace::{
        history::{ingest::move_record_as, open_file},
        research::downloads::{MediaProof, IMAGE_LIMIT, VIDEO_LIMIT},
    },
};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use serde_json::{json, Value};
use std::{error::Error, io::Write, path::Path};

#[allow(dead_code)]
impl LinkRun {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    pub(crate) fn save_youtube_download<T>(
        &self,
        workspace: &Workspace,
        id: &str,
        reserved: u64,
        remaining: u64,
        stopping: impl Fn() -> bool,
        collect: impl FnOnce(&Path) -> Result<(T, Vec<String>), Box<dyn Error>>,
    ) -> Result<(T, Vec<Value>, u64), Box<dyn Error>> {
        use crate::workspace::research::downloads::{signature_matches, works_id, youtube_type};
        use sha2::{Digest, Sha256};
        use std::io::Read;

        if !works_id("youtube", id) {
            return Err("YouTube 作品编号无效".into());
        }
        self.check(workspace)?;
        if self.available_space()? < reserved {
            return Err("磁盘空间不足，无法准备 YouTube 下载".into());
        }
        use cap_std::fs::{DirBuilder, DirBuilderExt};
        let name = format!(".youtube-{}", uuid::Uuid::new_v4());
        let mut builder = DirBuilder::new();
        builder.mode(0o700);
        self.dir.create_dir_with(&name, &builder)?;
        let stage = self.dir.open_dir_nofollow(&name)?;
        let temp = self.path.join(name);
        let identity = identify(&stage.try_clone()?.into_std_file())?;
        let check = || -> Result<(), Box<dyn Error>> {
            self.check(workspace)?;
            if !crate::file_identity::matches_directory(&temp, &identity) {
                return Err("YouTube 暂存目录已发生变化".into());
            }
            if stopping() {
                return Err("下载已停止".into());
            }
            Ok(())
        };
        let result = (|| {
            check()?;
            let (article, files) = collect(&temp)?;
            if !(3..=7).contains(&files.len()) {
                return Err("YouTube 素材列表不完整".into());
            }
            let mut observed = Vec::new();
            let mut total = 0u64;
            for name in files {
                check()?;
                let mime = youtube_type(id, &name).ok_or("YouTube 素材名与作品不符")?;
                let mut file = open_file(&stage, Path::new(&name))?;
                let identity = identify(&file)?;
                let limit = if mime == "text/vtt" {
                    8 * 1024 * 1024
                } else if mime == "application/json" {
                    128 * 1024
                } else {
                    VIDEO_LIMIT
                };
                let bytes = file.metadata()?.len();
                if identity.links != 1 || !(12..=limit).contains(&bytes) {
                    return Err("YouTube 暂存素材超限或身份不符".into());
                }
                total = total
                    .checked_add(bytes)
                    .filter(|total| *total <= remaining)
                    .ok_or("本批达到 2 GiB 容量上限")?;
                let mut prefix = [0; 16];
                let prefix = &mut prefix[..bytes.min(16) as usize];
                file.read_exact(prefix)?;
                if !signature_matches(prefix, mime) {
                    return Err("YouTube 素材格式与登记类型不符".into());
                }
                let mut hash = Sha256::new();
                hash.update(&*prefix);
                if std::io::copy(&mut file.take(bytes - prefix.len() as u64 + 1), &mut hash)?
                    != bytes - prefix.len() as u64
                {
                    return Err("YouTube 素材在校验期间发生变化".into());
                }
                let proof = json!({"name":name,"mime":mime,"bytes":bytes,"sha256":format!("{:x}", hash.finalize())});
                observed.push((name, identity, proof));
            }
            let mut moved = 0;
            let publish = (|| -> Result<(), Box<dyn Error>> {
                for (name, identity, _) in &observed {
                    check()?;
                    move_owned(&stage, name, &self.dir, name, identity)?;
                    moved += 1;
                }
                check()
            })();
            if let Err(error) = publish {
                for (name, identity, _) in observed[..moved].iter().rev() {
                    move_owned(&self.dir, name, &stage, name, identity)?;
                }
                return Err(error);
            }
            Ok((
                article,
                observed.into_iter().map(|(_, _, proof)| proof).collect(),
                total,
            ))
        })();
        if !crate::file_identity::matches_directory(&temp, &identity) {
            return Err("YouTube 暂存目录已发生变化，已保留现场".into());
        }
        if stage.remove_open_dir_all().is_err() {
            eprintln!("YouTube 任务暂存目录清理未确认");
        }
        result
    }

    pub(crate) fn save_download(
        &self,
        workspace: &Workspace,
        platform: &str,
        work: &str,
        index: usize,
        video: bool,
        stream: impl FnOnce(&mut dyn Write) -> Result<MediaProof, String>,
    ) -> Result<Value, Box<dyn Error>> {
        const PAYLOAD: &str = "payload.part";
        if !matches!(platform, "xhs" | "douyin")
            || !crate::workspace::research::downloads::works_id(platform, work)
            || !(1..=50).contains(&index)
        {
            return Err("素材作品编号无效".into());
        }
        self.check(workspace)?;
        let limit = if video { VIDEO_LIMIT } else { IMAGE_LIMIT };
        let required = limit + 128 * 1024 * 1024;
        if self.available_space()? < required {
            return Err(format!("磁盘空间不足，请保留至少 {} MiB", required / 1024 / 1024).into());
        }
        let staging = format!(".media-{}", uuid::Uuid::new_v4());
        self.dir.create_dir(&staging)?;
        let stage = self.dir.open_dir_nofollow(&staging)?;
        let mut staged_name = PAYLOAD.to_owned();
        let mut owned = None;
        let result = (|| -> Result<Value, Box<dyn Error>> {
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
            let mut file = stage.open_with(PAYLOAD, &options)?;
            owned = Some(identify(&file.try_clone()?.into_std())?);
            let proof = stream(&mut file)?;
            file.sync_all()?;
            if file.metadata()?.len() != proof.bytes
                || !(12..=limit).contains(&proof.bytes)
                || !matches!(
                    (video, proof.extension, proof.mime),
                    (true, "mp4", "video/mp4")
                        | (false, "jpg", "image/jpeg")
                        | (false, "png", "image/png")
                        | (false, "webp", "image/webp")
                        | (false, "avif", "image/avif")
                )
            {
                return Err("暂存媒体与下载结果不一致".into());
            }
            let identity = owned.as_ref().ok_or("暂存文件身份未知")?;
            drop(file);
            let filename = format!("{platform}-{work}-{index}.{}", proof.extension);
            self.check(workspace)?;
            move_owned(&stage, PAYLOAD, &stage, &filename, identity)?;
            staged_name = filename;
            move_owned(&stage, &staged_name, &self.dir, &staged_name, identity)?;
            if let Err(error) = self.check(workspace) {
                move_owned(&self.dir, &staged_name, &stage, &staged_name, identity)?;
                return Err(error);
            }
            Ok(
                json!({"name":staged_name,"mime":proof.mime,"bytes":proof.bytes,"sha256":proof.sha256}),
            )
        })();
        cleanup(stage, &staged_name, owned.as_ref())
            .map_err(|error| format!("{error}。本批暂存目录 {staging} 已保留"))?;
        result
    }

    #[cfg(unix)]
    fn available_space(&self) -> std::io::Result<u64> {
        use std::os::fd::AsRawFd;
        let mut info = std::mem::MaybeUninit::<libc::statvfs>::uninit();
        if unsafe { libc::fstatvfs(self.dir.as_raw_fd(), info.as_mut_ptr()) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        let info = unsafe { info.assume_init() };
        Ok((info.f_bavail as u64).saturating_mul(info.f_frsize as u64))
    }

    #[cfg(windows)]
    fn available_space(&self) -> std::io::Result<u64> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        let path: Vec<u16> = self
            .path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut free = 0u64;
        let ok = unsafe {
            GetDiskFreeSpaceExW(
                path.as_ptr(),
                &mut free,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(free)
        }
    }
}

fn file_id(dir: &Dir, name: &str) -> std::io::Result<Identity> {
    identify(&open_file(dir, Path::new(name))?)
}

fn move_owned(
    from: &Dir,
    name: &str,
    to: &Dir,
    target: &str,
    expected: &Identity,
) -> Result<(), Box<dyn Error>> {
    if file_id(from, name)? != *expected {
        return Err("媒体暂存位置已出现其他文件".into());
    }
    move_record_as(from, to, name, target)?;
    if !file_id(to, target).is_ok_and(|actual| actual == *expected) {
        move_record_as(to, from, target, name)?;
        return Err("媒体转移时文件发生变化".into());
    }
    Ok(())
}

fn cleanup(stage: Dir, name: &str, expected: Option<&Identity>) -> Result<(), Box<dyn Error>> {
    match file_id(&stage, name) {
        Ok(actual) if Some(&actual) == expected => {
            let expected = expected.ok_or("暂存文件没有登记")?;
            let disposal = uuid::Uuid::new_v4().to_string();
            stage.create_dir(&disposal)?;
            let disposal = stage.open_dir_nofollow(&disposal)?;
            move_owned(&stage, name, &disposal, name, expected)?;
            disposal.remove_file(name)?;
            disposal.remove_open_dir()?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        _ => return Err("暂存位置包含未登记文件".into()),
    }
    stage.remove_open_dir()?;
    Ok(())
}
