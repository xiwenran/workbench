use std::path::{Path, PathBuf};
use tauri::WebviewWindow;

#[derive(Debug, Clone)]
pub struct PickedFile {
    path: PathBuf,
}

impl PickedFile {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

pub struct WindowFileDialog<'a> {
    window: &'a WebviewWindow,
    title: Option<String>,
    directory: Option<PathBuf>,
    filters: Vec<(String, Vec<String>)>,
}

impl<'a> WindowFileDialog<'a> {
    pub fn new(window: &'a WebviewWindow) -> Self {
        Self {
            window,
            title: None,
            directory: None,
            filters: Vec::new(),
        }
    }

    pub fn set_title(mut self, title: impl Into<String>) -> Self {
        self.title = Some(title.into());
        self
    }

    pub fn set_directory(mut self, directory: impl AsRef<Path>) -> Self {
        self.directory = Some(directory.as_ref().to_path_buf());
        self
    }

    pub fn add_filter(mut self, name: impl Into<String>, extensions: &[&str]) -> Self {
        let cleaned: Vec<String> = extensions
            .iter()
            .map(|ext| ext.trim().trim_start_matches('.').to_string())
            .filter(|ext| !ext.is_empty())
            .collect();
        if !cleaned.is_empty() {
            self.filters.push((name.into(), cleaned));
        }
        self
    }

    pub async fn pick_folder(self) -> Option<PickedFile> {
        self.run_open(false, true, false)
            .await
            .and_then(|mut list| list.drain(..).next())
    }

    pub async fn pick_file(self) -> Option<PickedFile> {
        self.run_open(true, false, false)
            .await
            .and_then(|mut list| list.drain(..).next())
    }

    pub async fn pick_files(self) -> Option<Vec<PickedFile>> {
        self.run_open(true, false, true).await
    }

    #[cfg(not(target_os = "macos"))]
    fn into_rfd(self) -> rfd::AsyncFileDialog {
        let mut dialog = rfd::AsyncFileDialog::new().set_parent(self.window);
        if let Some(title) = &self.title {
            dialog = dialog.set_title(title);
        }
        if let Some(dir) = &self.directory {
            dialog = dialog.set_directory(dir);
        }
        for (name, exts) in &self.filters {
            let refs: Vec<&str> = exts.iter().map(String::as_str).collect();
            dialog = dialog.add_filter(name, &refs);
        }
        dialog
    }

    #[cfg(not(target_os = "macos"))]
    async fn run_open(
        self,
        can_choose_files: bool,
        can_choose_dirs: bool,
        multiple: bool,
    ) -> Option<Vec<PickedFile>> {
        let dialog = self.into_rfd();
        if can_choose_dirs && !can_choose_files {
            if multiple {
                let handles = dialog.pick_folders().await?;
                if handles.is_empty() {
                    None
                } else {
                    Some(
                        handles
                            .into_iter()
                            .map(|h| PickedFile {
                                path: h.path().to_path_buf(),
                            })
                            .collect(),
                    )
                }
            } else {
                let handle = dialog.pick_folder().await?;
                Some(vec![PickedFile {
                    path: handle.path().to_path_buf(),
                }])
            }
        } else if multiple {
            let handles = dialog.pick_files().await?;
            if handles.is_empty() {
                None
            } else {
                Some(
                    handles
                        .into_iter()
                        .map(|h| PickedFile {
                            path: h.path().to_path_buf(),
                        })
                        .collect(),
                )
            }
        } else {
            let handle = dialog.pick_file().await?;
            Some(vec![PickedFile {
                path: handle.path().to_path_buf(),
            }])
        }
    }

    #[cfg(target_os = "macos")]
    async fn run_open(
        self,
        can_choose_files: bool,
        can_choose_dirs: bool,
        multiple: bool,
    ) -> Option<Vec<PickedFile>> {
        macos::present_open_sheet(
            self.window,
            self.title,
            self.directory,
            self.filters,
            can_choose_files,
            can_choose_dirs,
            multiple,
        )
        .await
        .map(|paths| paths.into_iter().map(|path| PickedFile { path }).collect())
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::cell::Cell;
    use std::path::PathBuf;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSModalResponse, NSModalResponseOK, NSOpenPanel, NSSavePanel, NSWindow};
    use objc2_foundation::{NSArray, NSString, NSURL};
    use tauri::WebviewWindow;
    use tokio::sync::oneshot;

    fn configure_save_panel(
        panel: &NSSavePanel,
        title: Option<&str>,
        directory: Option<&PathBuf>,
        filters: &[(String, Vec<String>)],
    ) {
        panel.setCanCreateDirectories(true);
        if let Some(title) = title.filter(|t| !t.is_empty()) {
            let text = NSString::from_str(title);
            panel.setMessage(Some(&text));
            panel.setTitle(Some(&text));
        }
        if let Some(dir) = directory.and_then(|p| p.to_str()) {
            let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(dir), true);
            panel.setDirectoryURL(Some(&url));
        }
        let exts: Vec<String> = filters
            .iter()
            .flat_map(|(_, items)| items.iter().cloned())
            .collect();
        if !exts.is_empty() {
            let ns_exts: Vec<_> = exts.iter().map(|ext| NSString::from_str(ext)).collect();
            let array = NSArray::from_retained_slice(&ns_exts);
            #[allow(deprecated)]
            panel.setAllowedFileTypes(Some(&array));
        }
    }

    pub async fn present_open_sheet(
        window: &WebviewWindow,
        title: Option<String>,
        directory: Option<PathBuf>,
        filters: Vec<(String, Vec<String>)>,
        can_choose_files: bool,
        can_choose_dirs: bool,
        multiple: bool,
    ) -> Option<Vec<PathBuf>> {
        let (tx, rx) = oneshot::channel::<Option<Vec<PathBuf>>>();
        let win = window.clone();
        let dispatch = window.run_on_main_thread(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                let _ = tx.send(None);
                return;
            };
            let Ok(ns_window_ptr) = win.ns_window() else {
                let _ = tx.send(None);
                return;
            };
            if ns_window_ptr.is_null() {
                let _ = tx.send(None);
                return;
            }
            let Some(ns_window) = (unsafe { Retained::retain(ns_window_ptr.cast::<NSWindow>()) })
            else {
                let _ = tx.send(None);
                return;
            };
            let panel = NSOpenPanel::openPanel(mtm);
            panel.setCanChooseFiles(can_choose_files);
            panel.setCanChooseDirectories(can_choose_dirs);
            panel.setAllowsMultipleSelection(multiple);
            configure_save_panel(
                &panel,
                title.as_deref(),
                directory.as_ref(),
                &filters,
            );

            let sender = Cell::new(Some(tx));
            let panel_in_block = panel.clone();
            let block = RcBlock::new(move |response: NSModalResponse| {
                let result = if response == NSModalResponseOK {
                    let urls = panel_in_block.URLs();
                    let mut paths = Vec::new();
                    for url in urls {
                        if let Some(path) = url.path() {
                            paths.push(PathBuf::from(path.to_string()));
                        }
                    }
                    if paths.is_empty() {
                        None
                    } else {
                        Some(paths)
                    }
                } else {
                    None
                };
                if let Some(tx) = sender.take() {
                    let _ = tx.send(result);
                }
            });
            panel.beginSheetModalForWindow_completionHandler(&ns_window, &block);
        });
        if dispatch.is_err() {
            return None;
        }
        rx.await.ok().flatten()
    }
}
