#[cfg(feature = "desktop")]
#[path = "src/native_command_acl.rs"]
mod native_command_acl;

fn main() {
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
