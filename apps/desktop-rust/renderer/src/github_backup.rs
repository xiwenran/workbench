use super::super::{get, next_request, post, transcript::escape};
use serde_json::{json, Value};
use std::fmt::Write;

#[derive(Default)]
pub(super) struct Backup {
    pub(super) project: String,
    receipts: Option<Vec<Value>>,
    snapshots: Option<Vec<Value>>,
    receipt_request: Option<u32>,
    snapshot_request: Option<u32>,
    error: String,
}

impl Backup {
    pub(super) fn refresh(&mut self) {
        if self.receipt_request.is_some() {
            return;
        }
        let path = "/api/github/backup/receipts";
        let request = next_request();
        self.receipt_request = Some(request);
        self.error.clear();
        unsafe { get(path.as_ptr(), path.len(), request) };
    }

    pub(super) fn clear_snapshots(&mut self) {
        self.snapshots = None;
        self.snapshot_request = None;
    }

    pub(super) fn select(&mut self, project: &str) {
        self.project = project.into();
        self.clear_snapshots();
        self.error.clear();
    }

    pub(super) fn read_snapshots(&mut self) {
        if self.project.is_empty() || self.snapshot_request.is_some() {
            return;
        }
        let path = "/api/github/backup/snapshots";
        let body = json!({"projectId":self.project}).to_string();
        let request = next_request();
        self.snapshot_request = Some(request);
        self.snapshots = None;
        self.error.clear();
        unsafe {
            post(
                path.as_ptr(),
                path.len(),
                body.as_ptr(),
                body.len(),
                request,
            )
        };
    }

    pub(super) fn receive(&mut self, request: u32, status: u32, data: Option<&Value>) -> bool {
        let value = data.filter(|_| status == 200);
        let ready = if self.receipt_request == Some(request) {
            self.receipt_request = None;
            self.receipts = value.and_then(Value::as_array).cloned();
            self.receipts.is_some()
        } else if self.snapshot_request == Some(request) {
            self.snapshot_request = None;
            self.snapshots = value.and_then(|row| row["snapshots"].as_array()).cloned();
            self.snapshots.is_some()
        } else {
            return false;
        };
        if !ready {
            self.error = data
                .and_then(|row| row["error"].as_str())
                .unwrap_or("备份记录暂不可读取。")
                .into();
        }
        true
    }

    pub(super) fn markup(&self, projects: &[Value], mappings: &[Value]) -> String {
        let mut html = String::from("<section class=\"settings-card\" aria-labelledby=\"github-backup-title\"><h2 id=\"github-backup-title\">项目备份</h2><label class=\"settings-row\"><span>本地项目</span><select name=\"backup-project\"><option value=\"\">选择已关联项目</option>");
        for project in projects {
            let Some(id) = project["id"].as_str() else {
                continue;
            };
            if mappings.iter().any(|row| row["localProjectId"] == id) {
                let selected = if id == self.project { " selected" } else { "" };
                let name = project["name"].as_str().unwrap_or_default();
                write!(
                    html,
                    "<option value=\"{}\"{selected}>{}</option>",
                    escape(id),
                    escape(name)
                )
                .unwrap();
            }
        }
        let available = projects.iter().any(|project| project["id"] == self.project)
            && mappings
                .iter()
                .any(|mapping| mapping["localProjectId"] == self.project);
        let read_disabled = if !available || self.snapshot_request.is_some() {
            " disabled"
        } else {
            ""
        };
        let refresh_disabled = if self.receipt_request.is_some() {
            " disabled"
        } else {
            ""
        };
        write!(html, "</select></label><div class=\"dialog-actions\"><button type=\"button\" data-github-action=\"backup-snapshots\"{read_disabled}>查看快照</button><button type=\"button\" data-github-action=\"backup-refresh\"{refresh_disabled}>刷新回执</button></div>").unwrap();
        if !self.error.is_empty() {
            write!(
                html,
                "<p class=\"directory-notice\" role=\"alert\">{}</p>",
                escape(&self.error)
            )
            .unwrap();
        }
        if self.snapshot_request.is_some() {
            html.push_str("<p role=\"status\">正在读取快照…</p>");
        } else if let Some(snapshots) = &self.snapshots {
            if snapshots.is_empty() {
                html.push_str("<p role=\"status\">当前项目暂无快照。</p>");
            } else {
                html.push_str("<ul aria-label=\"仓库快照\">");
                for snapshot in snapshots {
                    write!(
                        html,
                        "<li>{}</li>",
                        escape(snapshot["id"].as_str().unwrap_or_default())
                    )
                    .unwrap();
                }
                html.push_str("</ul>");
            }
        }
        match self.receipts.as_deref() {
            None if self.receipt_request.is_some() => {
                html.push_str("<p role=\"status\">正在读取本机回执…</p>")
            }
            Some([]) => html.push_str("<p>暂无本机备份回执。</p>"),
            Some(rows) => {
                html.push_str("<ul aria-label=\"本机备份回执\">");
                for row in rows {
                    write!(
                        html,
                        "<li><strong>{}</strong><p>{}</p>",
                        escape(row["repository"].as_str().unwrap_or_default()),
                        escape(row["message"].as_str().unwrap_or_default())
                    )
                    .unwrap();
                    if let Some(path) = row["restoredPath"].as_str() {
                        write!(html, "<p>{}</p>", escape(path)).unwrap();
                    }
                    html.push_str("</li>");
                }
                html.push_str("</ul>");
            }
            None => (),
        }
        html.push_str("</section>");
        html
    }
}
