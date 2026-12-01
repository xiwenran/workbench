use super::echo_rules::{read_scoped, valid_hash};
use crate::backend::Engine;
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
};

const INVALID: &str = "旧会话的 Echo 执行检查包缺失、已变化或与当前引擎不兼容";
const DEPENDENCIES: &str = "原 Echo 执行检查的随包依赖已移动或校验失败，须迁移后再运行";
pub(super) const WORKDIR_RUNNER: &str = include_str!("../../../../packages/core/src/echo-hook-runner.py");
const CROSS_PROJECT_CHECK: &str = "adapted/scripts/shared/pretool-cross-project-check.sh";

pub(super) struct Bundle {
    pub hash: String,
    pub checks: Vec<Registration>,
}

pub(super) struct Registration {
    pub event: &'static str,
    pub group: Value,
}

pub(super) fn load(engine: &Engine, binding: &Value, workdir_adapters: &Value) -> Result<Option<Bundle>, String> {
    if binding.is_null() {
        return Ok(None);
    }
    let hash = binding["sha256"]
        .as_str()
        .filter(|hash| valid_hash(hash))
        .ok_or(INVALID)?;
    let version = binding["adapterVersion"]
        .as_u64()
        .filter(|version| matches!(version, 1..=3))
        .ok_or(INVALID)?;
    if binding["engineVersion"] != engine.runtime.version() {
        return Err(INVALID.into());
    }
    let packages = engine.app_data.join("echo-hook-packages");
    let root = packages.join(hash);
    let manifest = load_manifest(&root, hash, version, engine.runtime.version())?;
    let (root, hash, manifest) = if let Some(adapter) = workdir_adapters.get(hash) {
        let adapter = adapter.as_str().filter(|value| valid_hash(value)).ok_or(INVALID)?;
        if adapter == hash || version != 2 || engine.runtime.version() != "0.169.1" {
            return Err(INVALID.into());
        }
        let serving_root = packages.join(adapter);
        let serving = load_manifest(&serving_root, adapter, version, engine.runtime.version())?;
        verify_workdir_adapter(&root, hash, &manifest, &serving)?;
        (serving_root, adapter, serving)
    } else {
        (root, hash, manifest)
    };
    #[cfg(unix)]
    verify_executable(&root.join("bin/python3"))?;
    let python = verify_runtime(engine, &manifest)?;
    Ok(Some(Bundle {
        hash: hash.into(),
        checks: registrations(&manifest, &root, hash, &python)?,
    }))
}

fn verify_workdir_adapter(root: &Path, original: &str, parent: &Value, adapter: &Value) -> Result<(), String> {
    let mut expected = parent.clone();
    expected["derivedFrom"] = json!(original);
    let runner = WORKDIR_RUNNER.replace(
        r#"binding.get("sha256") != sha"#,
        &format!(r#"binding.get("sha256") not in (sha, "{original}")"#),
    );
    expected["files"]["runner.py"] = json!(digest(runner.as_bytes()));
    let source = read_scoped(root, Path::new(CROSS_PROJECT_CHECK), 1024 * 1024).map_err(|_| INVALID)?;
    if parent["files"][CROSS_PROJECT_CHECK] != digest(&source) {
        return Err(INVALID.into());
    }
    let source = std::str::from_utf8(&source).map_err(|_| INVALID)?;
    let project_root = "project_root = get_project_root(cwd) if cwd is not None else None";
    let wiki_write = "        if is_relative_to(_wt, PERSONALWIKI_ROOT):";
    let relative_write = "        elif not raw.startswith(\"/\"):\n            continue";
    if [project_root, wiki_write, relative_write].iter().any(|line| source.matches(*line).count() != 1) {
        return Err(INVALID.into());
    }
    let source = source
        .replace(project_root, "session_cwd = Path(os.environ[\"ECHO_CONVERSATION_CWD\"]) if \"ECHO_CONVERSATION_CWD\" in os.environ else cwd\nproject_root = get_project_root(session_cwd) if session_cwd is not None else None")
        .replace(wiki_write, &format!("{wiki_write}\n            if \"ECHO_CONVERSATION_CWD\" in os.environ:\n                block(\"切换工作目录时须通过受控入口写入 PersonalWiki。\")"))
        .replace(relative_write, "        elif not raw.startswith(\"/\") and \"ECHO_CONVERSATION_CWD\" not in os.environ:\n            continue");
    expected["files"][CROSS_PROJECT_CHECK] = json!(digest(source.as_bytes()));
    if *adapter != expected {
        return Err(INVALID.into());
    }
    Ok(())
}

pub(super) fn load_manifest(root: &Path, hash: &str, version: u64, engine: &str) -> Result<Value, String> {
    let bytes = read_scoped(root, Path::new("manifest.json"), 256 * 1024).map_err(|_| INVALID)?;
    if digest(&bytes) != hash {
        return Err(INVALID.into());
    }
    let manifest: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    if manifest["adapterVersion"].as_u64() != Some(version)
        || manifest["engineVersion"] != engine
        || manifest["checks"] != checks(version)
        || !known_sources(version, &bytes, &manifest["sources"])
    {
        return Err(INVALID.into());
    }
    let sources = manifest["sources"].as_object().ok_or(INVALID)?;
    let files = manifest["files"].as_object().ok_or(INVALID)?;
    let mut required = BTreeSet::from(["runner.py".to_owned(), "bin/python3".to_owned()]);
    for (source, sha) in sources {
        let original = format!("source/{source}");
        if files.get(&original) != Some(sha) {
            return Err(INVALID.into());
        }
        required.insert(original);
        required.insert(format!("adapted/{source}"));
    }
    if files.keys().ne(required.iter()) {
        return Err(INVALID.into());
    }
    verify_runtime_files(root, &manifest["files"], "manifest.json", false).map_err(|_| INVALID)?;
    Ok(manifest)
}

fn known_sources(version: u64, manifest: &[u8], sources: &Value) -> bool {
    #[derive(Deserialize)]
    struct OrderedSources {
        sources: Box<RawValue>,
    }
    let Ok(raw) = serde_json::from_slice::<OrderedSources>(manifest) else {
        return false;
    };
    if !sources.as_object().is_some_and(|sources| {
        sources.iter().all(|(key, value)| {
            key.split('/').all(|part| {
                !part.is_empty()
                    && part != "."
                    && part != ".."
                    && part
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
            }) && value.as_str().is_some_and(valid_hash)
        })
    }) {
        return false;
    }
    // The retired source identities were computed with JSON.stringify in insertion order.
    let compact = raw
        .sources
        .get()
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect::<Vec<_>>();
    let known: &[&str] = if version == 3 {
        &["ff99484d5b096555fc12d8031202a56513cf7acefac91517625f40ba26216ad8"]
    } else if version == 1 {
        &[
            "47dc9617a0a6250a7f50163bc643e7d9a350ae421a048a9879f7fb0282c1df43",
            "d08f9be9abad3b121cd1999ee6a4b51ef78abbb8b98ab0059f6dfb2e0e970a0c",
            "4d9d2eb3fce33a262f91c0f8e209eacaf0a9b50ee3c86f720601dc642cce2981",
            "0725a185612394d5fc17e8c39b290e17b680f9671db39bc96d711dbc122830ad",
        ]
    } else {
        &[
            "ebd2ea90949fa13995c5a68ba10ba5ac1c77a005f72afdf4db3cf03ee18ede10",
            "dbfd6df927cf529906f5d08d338433e23d9fabd68e57f02a3a96499ec0494348",
            "e458a93b8c9addbb2ce71a0b9d4dd61ef3bd91ae15cfe03efeb063f210486e6a",
            "797543acc96ddde0b7fd09311fc6b2c839aa0a3b6ce7e45ea425fcd4f86a0c3e",
            "9fce3d0ad63b547f5e40bc5f3a14bf188868b0debbca0b7e9e229d3bd7753b1f",
        ]
    };
    known.contains(&digest(&compact).as_str())
}

pub(super) fn checks(version: u64) -> Value {
    if version == 3 {
        return json!([
            {"id":"push","event":"PreToolUse","script":"scripts/codex/pretool-git-push-sanitize.sh","matcher":"Bash"},
            {"id":"roadmap","event":"PreToolUse","script":"scripts/shared/pretool-roadmap-done-evidence.sh","matcher":"Bash"},
            {"id":"cross-project","event":"PreToolUse","script":"scripts/shared/pretool-sensitive-paths.sh","matcher":"Bash|apply_patch"}
        ]);
    }
    let mut checks = vec![
        json!({"id":"push","event":"PreToolUse","script":"scripts/codex/pretool-git-push-sanitize.sh"}),
        json!({"id":"roadmap","event":"PreToolUse","script":"scripts/shared/pretool-roadmap-done-evidence.sh"}),
        json!({"id":"cross-project","event":"PreToolUse","script":"scripts/shared/pretool-cross-project-check.sh"}),
        json!({"id":"skill-entry","event":"PreToolUse","script":"scripts/shared/pretool-skill-entry-check.sh"}),
        json!({"id":"correction","event":"UserPromptSubmit","script":"scripts/shared/correction-counter.sh"}),
        json!({"id":"closeout","event":"Stop","script":"scripts/shared/stop-closeout-check.sh"}),
        json!({"id":"source","event":"Stop","script":"scripts/shared/stop-source-verify.sh"}),
        json!({"id":"language","event":"Stop","script":"scripts/shared/stop-language-drift-check.sh"}),
    ];
    if version == 2 {
        for check in &mut checks[..4] {
            check["matcher"] =
                if matches!(check["id"].as_str(), Some("cross-project" | "skill-entry")) {
                    "Bash|apply_patch|Edit|Write"
                } else {
                    "Bash"
                }
                .into();
        }
        checks.extend([
            json!({"id":"self-claim","event":"PreToolUse","script":"scripts/shared/precheck-self-claim.sh","matcher":"Bash|apply_patch|Edit|Write|spawn_agent|Agent"}),
            json!({"id":"capture","event":"PreToolUse","script":"scripts/shared/precheck-capture-route.sh","matcher":"apply_patch|Edit|Write"}),
            json!({"id":"zhifa","event":"UserPromptSubmit","script":"scripts/codex/precheck-zhifa.sh"}),
        ]);
    }
    json!(checks)
}

fn bundled_python_layout(engine: &Engine) -> Result<(PathBuf, PathBuf, Option<PathBuf>), String> {
    let resources = engine.runtime.resources();
    let (root, path, bash) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => {
            let bundled = resources.join("echo/runtime/darwin-arm64");
            let legacy = resources.join("app/resources/echo/runtime/darwin-arm64");
            let root = if bundled.join("manifest.json").is_file() { bundled } else { legacy };
            let path = root.join("python/bin/python3");
            (root, path, None)
        }
        ("windows", "x86_64") => {
            let root = resources.join("echo/runtime/win32-x64");
            let path = root.join("python/python.exe");
            (root, path, Some(resources.join("git-runtime/win32-x64/usr/bin/bash.exe")))
        }
        _ => return Err(DEPENDENCIES.into()),
    };
    Ok((root, path, bash))
}

pub(super) fn has_bundled_python(engine: &Engine) -> bool {
    bundled_python_layout(engine).is_ok_and(|(root, _, _)| {
        root.join("manifest.json").symlink_metadata().is_ok()
    })
}

pub(crate) fn bundled_python(engine: &Engine) -> Result<(PathBuf, PathBuf), String> {
    let (root, path, bash) = bundled_python_layout(engine)?;
    let checked = verify_runtime(engine, &json!({"pythonPath":path,"bashPath":bash}))?;
    Ok((root, checked))
}

fn verify_runtime(engine: &Engine, package: &Value) -> Result<PathBuf, String> {
    let (platform, pin, interpreter) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => (
            "darwin-arm64",
            "14eb924f81d98bd97995a82eb86cd3552e2529ba1384c135f842983ee11a6d1c",
            "python/bin/python3",
        ),
        ("windows", "x86_64") => (
            "win32-x64",
            "0414ec2a4940ec3af60067c5e546354e10ecc8f71ec36767b0a75f3b056efa61",
            "python/python.exe",
        ),
        _ => return Err(DEPENDENCIES.into()),
    };
    let bound_python = package["pythonPath"].as_str().map(Path::new).ok_or(DEPENDENCIES)?;
    let resources = engine.runtime.resources();
    let root = resources.join("echo/runtime").join(platform);
    #[cfg(target_os = "macos")]
    let root = {
        // Previously installed Mac packages recorded their real Python path under app/resources.
        let legacy = resources.join("app/resources/echo/runtime").join(platform);
        if bound_python.starts_with(&legacy) { legacy } else { root }
    };
    let python = root.join(interpreter);
    if bound_python != python && dunce::canonicalize(&python).ok().as_deref() != Some(bound_python) {
        return Err(DEPENDENCIES.into());
    }
    let bytes = read_scoped(&root, Path::new("manifest.json"), 4 * 1024 * 1024)
        .map_err(|_| DEPENDENCIES)?;
    if digest(&bytes) != pin {
        return Err(DEPENDENCIES.into());
    }
    let manifest: Value = serde_json::from_slice(&bytes).map_err(|_| DEPENDENCIES)?;
    if manifest["python"] != interpreter || manifest["files"][interpreter].is_null() {
        return Err(DEPENDENCIES.into());
    }
    verify_runtime_files(&root, &manifest["files"], "manifest.json", true)?;
    #[cfg(unix)]
    verify_executable(bound_python)?;
    #[cfg(windows)]
    {
        let git = engine.runtime.resources().join("git-runtime/win32-x64");
        let bash = "usr/bin/bash.exe";
        let pins: Value =
            serde_json::from_str(include_str!("../../../../vendor/windows-git/files.json"))
                .map_err(|_| DEPENDENCIES)?;
        if package["bashPath"].as_str().map(Path::new) != Some(git.join(bash).as_path()) {
            return Err(DEPENDENCIES.into());
        }
        verify_runtime_files(&git, &pins, "runtime-manifest.json", false)?;
    }
    #[cfg(not(windows))]
    if !package["bashPath"].is_null() {
        return Err(DEPENDENCIES.into());
    }
    Ok(bound_python.to_path_buf())
}

#[cfg(unix)]
fn verify_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let metadata = std::fs::metadata(path).map_err(|_| DEPENDENCIES)?;
    if !metadata.is_file() || metadata.permissions().mode() & 0o111 == 0 {
        return Err(DEPENDENCIES.into());
    }
    Ok(())
}

fn verify_runtime_files(
    root: &Path,
    manifest: &Value,
    marker: &str,
    python: bool,
) -> Result<(), String> {
    let files = manifest.as_object().ok_or(DEPENDENCIES)?;
    if files.is_empty() || dunce::canonicalize(root).ok().as_deref() != Some(root) {
        return Err(DEPENDENCIES.into());
    }
    let mut directories = vec![root.to_path_buf()];
    let mut found = BTreeSet::new();
    while let Some(directory) = directories.pop() {
        for entry in std::fs::read_dir(directory).map_err(|_| DEPENDENCIES)? {
            let entry = entry.map_err(|_| DEPENDENCIES)?;
            let path = entry.path();
            let kind = entry.file_type().map_err(|_| DEPENDENCIES)?;
            if kind.is_dir() {
                directories.push(path);
                continue;
            }
            let relative = path
                .strip_prefix(root)
                .ok()
                .and_then(Path::to_str)
                .ok_or(DEPENDENCIES)?
                .replace('\\', "/");
            if relative == marker {
                continue;
            }
            let entry = files.get(&relative).ok_or(DEPENDENCIES)?;
            let expected = if python { &entry["sha256"] } else { entry };
            let target = dunce::canonicalize(&path).map_err(|_| DEPENDENCIES)?;
            if !target.starts_with(root)
                || kind.is_symlink() && (!python || !relative.starts_with("python/"))
            {
                return Err(DEPENDENCIES.into());
            }
            let mut file =
                crate::file_identity::open_read_only(&target).map_err(|_| DEPENDENCIES)?;
            let metadata = file.metadata().map_err(|_| DEPENDENCIES)?;
            if !metadata.is_file() || metadata.len() > 160 * 1024 * 1024 {
                return Err(DEPENDENCIES.into());
            }
            let mut hash = Sha256::new();
            std::io::copy(&mut file, &mut hash).map_err(|_| DEPENDENCIES)?;
            if *expected != format!("{:x}", hash.finalize())
                || dunce::canonicalize(&path).ok().as_ref() != Some(&target)
            {
                return Err(DEPENDENCIES.into());
            }
            found.insert(relative);
        }
    }
    if found.iter().ne(files.keys()) {
        return Err(DEPENDENCIES.into());
    }
    Ok(())
}

pub(super) fn registrations(
    manifest: &Value,
    root: &Path,
    hash: &str,
    python: &Path,
) -> Result<Vec<Registration>, String> {
    let runner = root.join("runner.py");
    let arguments = [
        python.to_str().ok_or(INVALID)?,
        "-I",
        "-S",
        "-B",
        runner.to_str().ok_or(INVALID)?,
        root.to_str().ok_or(INVALID)?,
        hash,
    ];
    let checks = manifest["checks"].as_array().ok_or(INVALID)?;
    checks.iter().map(|check| {
        let event = match check["event"].as_str() { Some("PreToolUse") => "PreToolUse", Some("UserPromptSubmit") => "UserPromptSubmit", Some("Stop") => "Stop", _ => return Err(INVALID.into()) };
        let id = check["id"].as_str().ok_or(INVALID)?;
        #[cfg(unix)]
        let command = {
            let quote = |arg: &str| format!("'{}'", arg.replace('\'', "'\\''"));
            let invocation = format!("{} -I -S -B {} {} {} {}", quote(arguments[0]), quote(arguments[4]), quote(arguments[5]), quote(arguments[6]), quote(id));
            if event == "Stop" { format!("( {invocation} ) >/dev/null; printf '%s\\n' '{{\"continue\":true}}'; exit 0") }
            else { format!("{invocation}; echo_hook_code=$?; if [ \"$echo_hook_code\" -ne 0 ]; then printf '%s\\n' 'Echo check unavailable or rejected' >&2; exit 2; fi") }
        };
        #[cfg(windows)]
        let command = {
            let args = arguments.into_iter().chain([id]).collect::<Vec<_>>();
            if args.iter().any(|arg| arg.contains(['\0','\r','\n','"','%','!','^','&','|','<','>'])) { return Err(INVALID.into()); }
            let invocation = args.iter().map(|arg| format!("\"{arg}\"")).collect::<Vec<_>>().join(" ");
            if event == "Stop" { format!("{invocation} >nul & echo {{\"continue\":true}} & exit /b 0") } else { invocation }
        };
        let mut group = json!({"hooks":[{"type":"command","command":command,"timeout":30}]});
        if event == "PreToolUse" { group["matcher"] = check["matcher"].as_str().unwrap_or("Bash").into(); }
        Ok(Registration {event,group})
    }).collect()
}

pub(super) fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
