#[cfg(feature = "desktop")]
#[path = "src/native_command_acl.rs"]
mod native_command_acl;

fn emit_build_metadata() {
    println!("cargo:rerun-if-env-changed=WORKBENCH_GIT_SHA");
    println!("cargo:rerun-if-env-changed=WORKBENCH_BUILD_TIME");
    let git_sha = std::env::var("WORKBENCH_GIT_SHA")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::process::Command::new("git")
                .args(["rev-parse", "--short", "HEAD"])
                .output()
                .ok()
                .filter(|out| out.status.success())
                .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "unknown".into());
    let build_time = std::env::var("WORKBENCH_BUILD_TIME")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs().to_string())
                .unwrap_or_else(|_| "0".into())
        });
    println!("cargo:rustc-env=WORKBENCH_GIT_SHA={git_sha}");
    println!("cargo:rustc-env=WORKBENCH_BUILD_TIME={build_time}");
}

fn main() {
    emit_build_metadata();
    #[cfg(not(feature = "desktop"))]
    {
        return;
    }
    #[cfg(feature = "desktop")]
    {
        for path in [
            "prepare-echo-hook-inputs.mjs",
            "../../packages/core/src/echo-hook-package.ts",
            "../../packages/core/src/echo-hook-runner.py",
            "../../packages/core/src/codex-engine-version.ts",
            "../../resources/echo-hook-sources",
        ] {
            println!("cargo:rerun-if-changed={path}");
        }
        let output =
            std::path::PathBuf::from(std::env::var_os("OUT_DIR").expect("Cargo output directory"));
        let generated = std::process::Command::new("node")
            .arg("--experimental-transform-types")
            .arg("prepare-echo-hook-inputs.mjs")
            .arg(output.join("echo-hook-inputs.json"))
            .status()
            .expect("Node.js 24 is required to prepare the fixed Echo resources");
        assert!(
            generated.success(),
            "Echo fixed resource verification failed"
        );
        let native = tauri_build::AppManifest::new().commands(native_command_acl::COMMANDS);
        tauri_build::try_build(tauri_build::Attributes::new().app_manifest(native))
            .expect("Tauri project configuration");
    }
}
