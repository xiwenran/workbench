use super::{directory_identity, edit, file, read_bounded, registry, Reader, MAX_TEXT};
use crate::{
    file_identity::{identify, matches_directory, open_read_only, Identity},
    workspace::{
        history::{tools::write_scoped_new, writes::ensure_dir},
        read_scoped_bytes, write_record_checked_with_limit, Workspace,
    },
};
use cap_fs_ext::DirExt;
use cap_std::fs::Dir;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io,
    path::{Path, PathBuf},
};

const MAX_RECORD: u64 = 2 * 1024 * 1024;

pub(crate) fn digest(text: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(text.as_ref()))
}

pub(crate) struct Library(Reader);

impl Library {
    pub(crate) fn active(app: &Path) -> Result<Self, String> {
        let reg = registry(app)?;
        let item = reg
            .libraries
            .iter()
            .find(|row| Some(row.id.as_str()) == reg.active.as_deref())
            .ok_or("需要已启用且有效的只读知识库")?;
        Reader::open(app, &item.id, &item.scope).map(Self)
    }

    pub(crate) fn binding(&self) -> Value {
        let item = &self.0.library;
        json!({"id":item.id,"root":item.root,"enabled":true,"readonly":true,
            "allowedDirectories":item.allowed,"authorizationRevision":item.revision,
            "activationNonce":item.activation_nonce,"rootIdentity":legacy_id(&self.0.identity)})
    }

    pub(crate) fn scope(&self) -> &str {
        &self.0.library.scope
    }

    pub(crate) fn matches_connection(&self, expected: &Value) -> bool {
        let current = self.binding();
        [
            "id",
            "allowedDirectories",
            "authorizationRevision",
            "activationNonce",
            "enabled",
            "readonly",
        ]
        .iter()
        .all(|key| current[*key] == expected[*key])
            && expected["root"]
                .as_str()
                .is_some_and(|root| Path::new(root) == self.0.library.root)
            && (same_storage_id(&current["rootIdentity"], &expected["rootIdentity"])
                || (expected["rootIdentity"].is_null()
                    && expected["authorizationRevision"] == "legacy"))
    }

    pub(crate) fn check_active(&self, app: &Path) -> Result<(), String> {
        if Library::active(app)?.binding() != self.binding() {
            return Err("当前知识库或授权目录已变化，请重新选择".into());
        }
        self.0.unchanged(app)
    }

    pub(crate) fn capture(&self, path: &str, create: bool) -> Result<Target, String> {
        let (folder, name) = path.rsplit_once('/').unwrap_or((".", path));
        self.0.check_path(path)?;
        let lower = name.to_ascii_lowercase();
        if !lower.ends_with(".md")
            || matches!(lower.as_str(), "agents.md" | "claude.md" | "skill.md")
        {
            return Err("请选择授权目录内的 Markdown 正文".into());
        }
        if create
            && path.split('/').any(|part| {
                let stem = part
                    .split('.')
                    .next()
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                part.chars()
                    .any(|ch| ch.is_control() || "<>\"|?*".contains(ch))
                    || part.trim() != part
                    || part.ends_with('.')
                    || matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
                    || ["com", "lpt"].iter().any(|prefix| {
                        stem.strip_prefix(prefix)
                            .is_some_and(|suffix| matches!(suffix.as_bytes(), [b'1'..=b'9']))
                    })
            })
        {
            return Err("新知识页的文件名不适合保存".into());
        }
        let (identity, contents, parent) = if create {
            // The target supplies the allowed anchor, including when the parent is the root.
            let (anchor, suffix) = self.0.location(path).map_err(|error| error.to_string())?;
            let relative_parent = suffix.rsplit_once('/').map_or(".", |(parent, _)| parent);
            let directory =
                super::directory(anchor, relative_parent).map_err(|_| "新页的目录不存在")?;
            if !directory
                .symlink_metadata(name)
                .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
            {
                return Err("新页目标已存在或不可核对".into());
            }
            (
                None,
                String::new(),
                directory_identity(&directory).map_err(|_| "无法确认新页的目录身份")?,
            )
        } else {
            let page = edit::page(&self.0, path)?;
            (Some(page.identity), page.text, page.parent_identity)
        };
        Ok(Target {
            path: path.into(),
            absolute: self.0.library.root.join(path),
            root: self.0.identity.clone(),
            parent,
            identity,
            contents,
            folder: folder.into(),
            name: name.into(),
        })
    }

    pub(crate) fn create(
        &self,
        app: &Path,
        target: &Target,
        content: &str,
        guard: &dyn Fn() -> Result<(), String>,
    ) -> Result<Target, String> {
        let (anchor, suffix) = self
            .0
            .location(&target.path)
            .map_err(|error| error.to_string())?;
        let relative_parent = suffix.rsplit_once('/').map_or(".", |(parent, _)| parent);
        let directory = super::directory(anchor, relative_parent).map_err(|_| "新页目录已变化")?;
        let parent = self.0.library.root.join(&target.folder);
        let verify = || -> io::Result<()> {
            self.check_active(app).map_err(io::Error::other)?;
            if !matches_directory(&parent, &target.parent) {
                return Err(io::Error::other("新页目录已变化"));
            }
            Ok(())
        };
        write_scoped_new(
            &directory,
            &parent,
            &target.name,
            content.as_bytes(),
            verify,
            || {
                guard().map_err(io::Error::other)?;
                verify()
            },
        )
        .map_err(|error| format!("新页保存待核对：{error}"))?;
        self.check_active(app)?;
        self.capture(&target.path, false)
    }

    pub(crate) fn edit(&self, app: &Path, target: &Target, content: &str) -> Result<Edit, String> {
        self.prepare_edit(app, target, content, None)
    }

    pub(crate) fn edit_current(
        &self,
        app: &Path,
        target: &Target,
        content: &str,
    ) -> Result<Edit, String> {
        self.edit_zone(app, target, content, "current")
    }

    pub(crate) fn edit_zone(
        &self,
        app: &Path,
        target: &Target,
        content: &str,
        zone: &str,
    ) -> Result<Edit, String> {
        self.prepare_edit(app, target, content, Some(zone))
    }

    fn prepare_edit(
        &self,
        app: &Path,
        target: &Target,
        content: &str,
        zone: Option<&str>,
    ) -> Result<Edit, String> {
        let Some(identity) = &target.identity else {
            return Err("目标正文不存在".into());
        };
        let mut editor = edit::Editor::default();
        let request = json!({"libraryId":self.0.library.id,"scope":self.scope(),
            "path":target.path,"expectedSourceSha256":target.sha(),"content":content});
        let preview = if let Some(zone) = zone {
            editor.preview_zone(app, &request, zone)?
        } else {
            editor.preview_exact(app, &request)?
        };
        if !editor.matches_target(identity, &target.parent) || preview["content"] != content {
            return Err("知识页在生成预览期间变化".into());
        }
        Ok(Edit { editor, preview })
    }
}

fn legacy_id(identity: &Identity) -> Value {
    let mut id = json!({"dev":identity.device,"ino":identity.inode});
    if cfg!(windows) {
        id["win32"] = json!([identity.device.to_string(), identity.inode.to_string()]);
    }
    id
}

fn same_storage_id(current: &Value, expected: &Value) -> bool {
    if cfg!(windows) {
        return current["win32"]
            .as_array()
            .is_some_and(|pair| pair.len() == 2)
            && current["win32"] == expected["win32"];
    }
    current["dev"].is_u64()
        && current["ino"].is_u64()
        && current["dev"] == expected["dev"]
        && current["ino"] == expected["ino"]
}

#[derive(Clone)]
pub(crate) struct Target {
    pub(crate) path: String,
    pub(crate) absolute: PathBuf,
    root: Identity,
    parent: Identity,
    identity: Option<Identity>,
    pub(crate) contents: String,
    folder: String,
    name: String,
}

impl Target {
    pub(crate) fn zone(&self, name: &str) -> Result<&str, String> {
        let range = edit::zone_bounds(&self.contents, name)?;
        Ok(&self.contents[range])
    }

    pub(crate) fn stamp(&self) -> Value {
        let mut value = self.identity.as_ref().map_or(json!({}), legacy_id);
        value["parent"] = legacy_id(&self.parent);
        value["root"] = legacy_id(&self.root);
        value
    }

    pub(crate) fn sha(&self) -> String {
        digest(&self.contents)
    }

    pub(crate) fn matches_stamp(&self, expected: &Value) -> bool {
        let current = self.stamp();
        same_storage_id(&current, expected)
            && same_storage_id(&current["parent"], &expected["parent"])
            && same_storage_id(&current["root"], &expected["root"])
    }

    pub(crate) fn same_file(&self, other: &Self) -> bool {
        self.identity.is_some() && self.identity == other.identity
    }

    pub(crate) fn same_location(&self, other: &Self) -> bool {
        self.path == other.path
            && legacy_id(&self.root) == legacy_id(&other.root)
            && legacy_id(&self.parent) == legacy_id(&other.parent)
    }

    pub(crate) fn verify(&self, library: &Library) -> Result<(), String> {
        let current = library.capture(&self.path, self.identity.is_none())?;
        if self.stamp() != current.stamp() || self.contents != current.contents {
            return Err("目标或其目录已变化，请重新预览".into());
        }
        Ok(())
    }
}

pub(crate) struct Edit {
    editor: edit::Editor,
    preview: Value,
}

impl Edit {
    pub(crate) fn backup(&self, app: &Path) -> PathBuf {
        let id = self.preview["previewId"]
            .as_str()
            .expect("editor preview id");
        app.join("knowledge-edits").join(format!("{id}.before.md"))
    }

    pub(crate) fn confirm(
        &mut self,
        app: &Path,
        library: &Library,
        target: &Target,
        guard: &dyn Fn() -> Result<(), String>,
        after_swap: &dyn Fn() -> Result<(), String>,
    ) -> Result<(Target, PathBuf), String> {
        let result = self.editor.confirm_transition(
            app,
            &json!({"previewId":self.preview["previewId"],
            "expectedPreviewHash":self.preview["previewHash"],"confirmed":true}),
            guard,
            after_swap,
        )?;
        let checked = library.capture(&target.path, false)?;
        if checked.sha() != result["sha256"].as_str().unwrap_or_default() {
            return Err("写后知识页再次发生变化".into());
        }
        let backup = self.backup(app);
        #[cfg(target_os = "macos")]
        let backup = {
            let original = crate::file_identity::open_read_only(&backup)
                .and_then(|file| read_bounded(file, MAX_TEXT));
            if !original.is_ok_and(|bytes| bytes == target.contents.as_bytes()) {
                let id = self.preview["previewId"]
                    .as_str()
                    .expect("editor preview id");
                target
                    .absolute
                    .with_file_name(format!(".reader-{id}.before.md"))
            } else {
                backup
            }
        };
        let original = crate::file_identity::open_read_only(&backup)
            .and_then(|file| read_bounded(file, MAX_TEXT));
        if !original.is_ok_and(|bytes| bytes == target.contents.as_bytes()) {
            return Err("写入后恢复副本未核实，请核对编辑回执".into());
        }
        Ok((checked, backup))
    }
}

pub(crate) struct Store {
    pub(crate) path: PathBuf,
    pub(crate) project: String,
    identity: Identity,
    root: Dir,
}

impl Store {
    pub(crate) fn open(workspace: &Workspace, project: &str) -> Result<Self, String> {
        let selected = workspace
            .registered_business("knowledge", project)
            .map_err(|error| error.to_string())?
            .or(workspace
                .projects()
                .map_err(|error| error.to_string())?
                .into_iter()
                .find(|row| row["id"] == project && row["status"] != "missing"));
        let value = selected.ok_or("沉淀记录项目不存在或已不可用")?;
        let path = value["path"]
            .as_str()
            .map(PathBuf::from)
            .ok_or("项目目录无效")?;
        if dunce::canonicalize(&path).ok().as_ref() != Some(&path) {
            return Err("项目登记路径已变化或包含符号链接".into());
        }
        let handle = open_read_only(&path).map_err(|_| "项目目录不可读取")?;
        let metadata = handle.metadata().map_err(|_| "项目目录不可读取")?;
        if !metadata.is_dir() {
            return Err("项目目录类型无效".into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return Err("项目目录包含重解析点".into());
            }
        }
        let identity = identify(&handle).map_err(|_| "项目目录身份不可读取")?;
        let root = Dir::from_std_file(handle);
        let manifest: Value = serde_json::from_slice(
            &read_bounded(
                file(&root, "project.json").map_err(|_| "项目登记不可读取")?,
                512 * 1024,
            )
            .map_err(|_| "项目登记不可读取")?,
        )
        .map_err(|_| "项目登记格式无效")?;
        if manifest["id"] != project
            || manifest["path"]
                .as_str()
                .is_some_and(|saved| Path::new(saved) != path)
        {
            return Err("项目登记与目录不匹配".into());
        }
        Ok(Self {
            path,
            project: project.into(),
            identity,
            root,
        })
    }

    pub(crate) fn identity(&self) -> Value {
        legacy_id(&self.identity)
    }

    fn items(&self, create: bool) -> io::Result<Dir> {
        if !matches_directory(&self.path, &self.identity) {
            return Err(io::Error::other("项目目录已变化"));
        }
        if create {
            ensure_dir(&ensure_dir(&self.root, "content")?, "items")
        } else {
            self.root
                .open_dir_nofollow("content")?
                .open_dir_nofollow("items")
        }
    }

    pub(crate) fn names(&self) -> Result<Vec<String>, String> {
        let dir = match self.items(false) {
            Ok(dir) => dir,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
            Err(error) => return Err(error.to_string()),
        };
        let mut names = Vec::new();
        for entry in dir.entries().map_err(|_| "项目结果目录不可读")? {
            let name = entry.map_err(|_| "项目结果目录不可读")?.file_name();
            if let Some(id) = name
                .to_str()
                .and_then(|name| name.strip_suffix(".json"))
                .filter(|id| crate::conversations::is_thread_id(id))
            {
                names.push(id.to_owned());
            }
        }
        Ok(names)
    }

    pub(crate) fn item(&self, id: &str) -> Result<Option<(Vec<u8>, Value)>, String> {
        if !crate::conversations::is_thread_id(id) {
            return Err("沉淀记录编号无效".into());
        }
        let dir = match self.items(false) {
            Ok(dir) => dir,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.to_string()),
        };
        let Some(bytes) = read_scoped_bytes(&dir, &format!("{id}.json"), MAX_RECORD)
            .map_err(|_| "项目结果记录不可读")?
        else {
            return Ok(None);
        };
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| "项目结果记录损坏")?;
        if value["id"] != id {
            return Err("项目结果记录编号不匹配".into());
        }
        Ok(Some((bytes, value)))
    }

    pub(crate) fn draft_snapshot(&self, id: &str) -> Result<(Value, String, Value), String> {
        let (metadata, item) = self.item(id)?.ok_or("项目草稿不存在")?;
        let dir = self.items(false).map_err(|_| "草稿目录不可读取")?;
        let folder = directory_identity(&dir).map_err(|_| "草稿目录不可核对")?;
        let name = format!("{id}.md");
        let opened = file(&dir, &name).map_err(|_| "草稿正文不可读取")?;
        let identity = crate::file_identity::identify(&opened).map_err(|_| "草稿正文不可核对")?;
        let body = read_bounded(opened, MAX_TEXT).map_err(|_| "草稿正文过大或在读取期间变化")?;
        let current = file(&dir, &name)
            .and_then(|file| crate::file_identity::identify(&file))
            .map_err(|_| "草稿正文在读取期间变化")?;
        if identity != current
            || !matches_directory(&self.path.join("content/items"), &folder)
            || self.item(id)?.is_none_or(|(next, _)| metadata != next)
        {
            return Err("草稿在读取期间变化".into());
        }
        let body = String::from_utf8(body).map_err(|_| "草稿正文必须为 UTF-8")?;
        if body.trim().is_empty() || item["title"].as_str().is_none() {
            return Err("草稿标题或正文无效".into());
        }
        let stamp = json!({"project":self.identity(),"items":legacy_id(&folder),
            "file":legacy_id(&identity),"metadata":digest(metadata),"content":digest(&body)});
        Ok((item, body, stamp))
    }

    pub(crate) fn checked_size(value: &Value) -> Result<Vec<u8>, String> {
        let bytes = serde_json::to_vec_pretty(value).map_err(|_| "沉淀记录无法编码")?;
        if bytes.len() as u64 > MAX_RECORD {
            return Err("沉淀结果记录超过 2 MiB 上限".into());
        }
        Ok(bytes)
    }

    pub(crate) fn write(
        &self,
        id: &str,
        value: &Value,
        existing: Option<&[u8]>,
        text: Option<&str>,
    ) -> Result<Vec<u8>, String> {
        if !crate::conversations::is_thread_id(id) || value["id"] != id {
            return Err("项目结果归属不匹配".into());
        }
        let bytes = Self::checked_size(value)?;
        let dir = self
            .items(existing.is_none())
            .map_err(|error| error.to_string())?;
        let identity = directory_identity(&dir).map_err(|_| "项目内容目录身份不可读")?;
        let verify = || -> io::Result<()> {
            if !matches_directory(&self.path, &self.identity)
                || !matches_directory(&self.path.join("content/items"), &identity)
            {
                return Err(io::Error::other("项目内容目录已变化"));
            }
            Ok(())
        };
        if let Some(text) = text {
            write_record_checked_with_limit(
                &dir,
                &format!("{id}.md"),
                text.as_bytes(),
                None,
                MAX_RECORD,
                verify,
            )
            .map_err(|error| error.to_string())?;
        }
        write_record_checked_with_limit(
            &dir,
            &format!("{id}.json"),
            &bytes,
            existing,
            MAX_RECORD,
            verify,
        )
        .map_err(|error| error.to_string())?;
        Ok(bytes)
    }
}
