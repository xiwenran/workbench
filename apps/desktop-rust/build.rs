#[path = "src/native_command_acl.rs"]
mod native_command_acl;

fn main() {
    let native = tauri_build::AppManifest::new().commands(native_command_acl::COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(native))
        .expect("Tauri project configuration");
}
