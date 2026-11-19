use super::super::{
    confirm_github_backup, get, next_request, post, restore_github_backup, transcript::escape,
};
use serde_json::{json, Value};
use std::fmt::Write;

#[derive(Default)]
pub(super) struct Backup {
    pub(super) project: String,
    receipts: Option<Vec<Value>>,
    snapshots: Option<Vec<Value>>,
    preview: Option<Value>,
    receipt_request: Option<u32>,
    snapshot_request: Option<u32>,
    preview_request: Option<u32>,
    confirm_request: Option<u32>,
    reconcile_request: Option<u32>,
    restore_preview_request: Option<u32>,
    restore_request: Option<u32>,
    restore_plan: Option<Value>,
    approved: bool,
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

    pub(super) fn clear_project_results(&mut self) {
        self.snapshots = None;
        self.snapshot_request = None;
        self.preview = None;
        self.preview_request = None;
        self.approved = false;
        self.restore_preview_request = None;
        self.restore_plan = None;
    }

    pub(super) fn select(&mut self, project: &str) {
        self.project = project.into();
        self.clear_project_results();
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
        self.restore_preview_request = None;
        self.restore_plan = None;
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

    pub(super) fn read_preview(&mut self) {
        if self.project.is_empty() || self.preview_request.is_some() {
            return;
        }
        let path = "/api/github/backup/preview";
        let body = json!({"projectId":self.project}).to_string();
        let request = next_request();
        self.preview_request = Some(request);
        self.preview = None;
        self.approved = false;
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

    pub(super) fn approve(&mut self, approved: bool) {
        self.approved = approved
            && self.confirm_request.is_none()
            && self.preview.as_ref().is_some_and(can_confirm);
    }

    pub(super) fn confirm(&mut self) {
        let Some(preview) = self.preview.as_ref().filter(|preview| {
            self.approved && self.confirm_request.is_none() && can_confirm(preview)
        }) else {
            return;
        };
        let Some((id, repository, digest)) = preview["id"]
            .as_str()
            .zip(preview["repository"].as_str())
            .zip(preview["digest"].as_str())
            .map(|((id, repository), digest)| (id, repository, digest))
        else {
            return;
        };
        let body = json!({"id":id,"confirmation":format!("{repository}:{digest}")}).to_string();
        let request = next_request();
        self.confirm_request = Some(request);
        self.preview = None;
        self.approved = false;
        self.error.clear();
        unsafe { confirm_github_backup(body.as_ptr(), body.len(), request) };
    }

    pub(super) fn reconcile(&mut self, id: &str) {
        if self.reconcile_request.is_some()
            || !self
                .receipts
                .as_ref()
                .is_some_and(|rows| rows.iter().any(|row| row["id"] == id && can_reconcile(row)))
        {
            return;
        }
        let path = "/api/github/backup/reconcile";
        let body = json!({"id":id}).to_string();
        let request = next_request();
        self.reconcile_request = Some(request);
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

    pub(super) fn restore_preview(&mut self, snapshot: &str) {
        if self.project.is_empty() || self.restore_preview_request.is_some() {
            return;
        }
        let Some(row) = self
            .snapshots
            .as_ref()
            .and_then(|rows| rows.iter().find(|row| row["id"] == snapshot))
        else {
            return;
        };
        let body = json!({"projectId":self.project,"commit":row["commit"],"prefix":row["prefix"]})
            .to_string();
        let path = "/api/github/backup/restore-preview";
        let request = next_request();
        self.restore_plan = None;
        self.restore_preview_request = Some(request);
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

    pub(super) fn restore_confirm(&mut self) {
        if self.restore_request.is_some() {
            return;
        }
        let Some(id) = self
            .restore_plan
            .as_ref()
            .and_then(|plan| plan["id"].as_str())
        else {
            return;
        };
        let body = json!({"id":id}).to_string();
        let request = next_request();
        self.restore_plan = None;
        self.restore_request = Some(request);
        self.error.clear();
        unsafe { restore_github_backup(body.as_ptr(), body.len(), request) };
    }

    pub(super) fn receive(&mut self, request: u32, status: u32, data: Option<&Value>) -> bool {
        let value = data.filter(|_| status == 200);
        let ready = if self.restore_preview_request == Some(request) {
            self.restore_preview_request = None;
            self.restore_plan = value
                .filter(|row| {
                    row["projectId"] == self.project
                        && row["destination"].is_string()
                        && row["files"].is_array()
                })
                .cloned();
            self.restore_plan.is_some()
        } else if self.restore_request == Some(request) {
            self.restore_request = None;
            self.refresh();
            matches!(status, 202 | 204)
        } else if self.reconcile_request == Some(request) {
            self.reconcile_request = None;
            value
                .and_then(|updated| {
                    self.receipts
                        .as_mut()?
                        .iter_mut()
                        .find(|row| row["id"] == updated["id"])
                        .map(|row| *row = updated.clone())
                })
                .is_some()
        } else if self.confirm_request == Some(request) {
            self.confirm_request = None;
            self.refresh();
            matches!(status, 202 | 204)
        } else if self.receipt_request == Some(request) {
            self.receipt_request = None;
            self.receipts = value.and_then(Value::as_array).cloned();
            self.receipts.is_some()
        } else if self.snapshot_request == Some(request) {
            self.snapshot_request = None;
            self.snapshots = value.and_then(|row| row["snapshots"].as_array()).cloned();
            self.snapshots.is_some()
        } else if self.preview_request == Some(request) {
            self.preview_request = None;
            self.preview = value
                .filter(|row| {
                    row["projectId"] == self.project
                        && row["files"].is_array()
                        && row["blocked"].is_array()
                        && row["excluded"].is_array()
                })
                .cloned();
            self.preview.is_some()
        } else {
            return false;
        };
        if !ready {
            self.error = data
                .and_then(|row| row["error"].as_str())
                .unwrap_or("暂时无法读取备份信息。")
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
        let preview_disabled =
            if !available || self.preview_request.is_some() || self.confirm_request.is_some() {
                " disabled"
            } else {
                ""
            };
        write!(html, "</select></label><div class=\"dialog-actions\"><button type=\"button\" data-github-action=\"backup-preview\"{preview_disabled}>预览备份</button><button type=\"button\" data-github-action=\"backup-snapshots\"{read_disabled}>查看快照</button><button type=\"button\" data-github-action=\"backup-refresh\"{refresh_disabled}>刷新回执</button></div>").unwrap();
        if !self.error.is_empty() {
            write!(
                html,
                "<p class=\"directory-notice\" role=\"alert\">{}</p>",
                escape(&self.error)
            )
            .unwrap();
        }
        if self.preview_request.is_some() {
            html.push_str("<p role=\"status\">正在生成备份预览…</p>");
        } else if let Some(preview) = &self.preview {
            preview_markup(&mut html, preview);
            if available && can_confirm(preview) {
                let checked = if self.approved { " checked" } else { "" };
                let disabled = if self.approved { "" } else { " disabled" };
                let repository = escape(preview["repository"].as_str().unwrap_or_default());
                write!(html, "<label class=\"settings-row\"><span>已审阅完整清单并同意备份至 {repository}</span><input type=\"checkbox\" name=\"backup-approved\"{checked}></label><div class=\"dialog-actions\"><button type=\"button\" class=\"settings-primary\" data-github-action=\"backup-confirm\"{disabled}>确认上传</button></div>").unwrap();
            }
        }
        if self.confirm_request.is_some() {
            html.push_str("<p role=\"status\">正在提交备份确认…</p>");
        }
        if self.reconcile_request.is_some() {
            html.push_str("<p role=\"status\">正在核对远端回执…</p>");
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
                        "<li>{} <button type=\"button\" data-github-action=\"backup-restore-preview\" data-github-value=\"{}\">预览恢复</button></li>",
                        escape(snapshot["id"].as_str().unwrap_or_default()),
                        escape(snapshot["id"].as_str().unwrap_or_default())
                    )
                    .unwrap();
                }
                html.push_str("</ul>");
            }
        }
        if self.restore_preview_request.is_some() {
            html.push_str("<p role=\"status\">正在读取恢复文件清单…</p>");
        }
        if self.restore_request.is_some() {
            html.push_str("<p role=\"status\">正在提交恢复确认…</p>");
        }
        if available {
            if let Some(plan) = &self.restore_plan {
                let files = plan["files"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                write!(html, "<div aria-label=\"恢复预览\"><p>拟恢复到新目录 {}</p><details><summary>{} 个文件 · {} 字节</summary><ul>",
                    escape(plan["destination"].as_str().unwrap_or_default()), files.len(), plan["totalBytes"].as_u64().unwrap_or_default()).unwrap();
                for file in files {
                    write!(
                        html,
                        "<li>{}</li>",
                        escape(file["path"].as_str().unwrap_or_default())
                    )
                    .unwrap();
                }
                html.push_str("</ul></details><div class=\"dialog-actions\"><button type=\"button\" class=\"settings-primary\" data-github-action=\"backup-restore-confirm\">恢复到新目录</button></div></div>");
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
                    if can_reconcile(row) {
                        let disabled = if self.reconcile_request.is_some() {
                            " disabled"
                        } else {
                            ""
                        };
                        write!(html, "<button type=\"button\" data-github-action=\"backup-reconcile\" data-github-value=\"{}\"{disabled}>核对远端结果</button>",
                            escape(row["id"].as_str().unwrap_or_default())).unwrap();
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

fn can_reconcile(receipt: &Value) -> bool {
    receipt["state"] == "unknown" && receipt["commit"].is_string() && receipt["id"].is_string()
}

fn can_confirm(preview: &Value) -> bool {
    preview["blocked"].as_array().is_some_and(Vec::is_empty)
        && preview["files"]
            .as_array()
            .is_some_and(|files| !files.is_empty())
        && preview["id"].is_string()
        && preview["digest"].is_string()
}

fn preview_markup(html: &mut String, preview: &Value) {
    let visibility = match preview["visibility"].as_str() {
        Some("private") => "私有仓库",
        Some("internal") => "组织内部仓库",
        Some("public") => "公开仓库",
        _ => "可见性待核对",
    };
    write!(
        html,
        "<div aria-label=\"备份预览\"><p><strong>{}</strong> · {} · {visibility} · {} 字节</p>",
        escape(preview["repository"].as_str().unwrap_or_default()),
        escape(preview["branch"].as_str().unwrap_or_default()),
        preview["totalBytes"].as_u64().unwrap_or_default()
    )
    .unwrap();
    if preview["visibility"] == "public" {
        html.push_str("<p>备份上传到此仓库后，文件将公开可见。</p>");
    }
    let estimate = &preview["requestEstimate"];
    if let (Some(reused), Some(writes)) = (
        estimate["reusedBlobs"].as_u64(),
        estimate["writes"].as_u64(),
    ) {
        let writes_label = if estimate["exact"] == true {
            "预计写入"
        } else {
            "预计最多写入"
        };
        write!(
            html,
            "<p>可复用 {reused} 个已有文件，{writes_label} {writes} 次。</p>"
        )
        .unwrap();
    }
    for (field, label) in [
        ("blocked", "需处理"),
        ("files", "可备份"),
        ("excluded", "已排除"),
    ] {
        let Some(rows) = preview[field].as_array().filter(|rows| !rows.is_empty()) else {
            continue;
        };
        write!(
            html,
            "<details><summary>{label}（{}）</summary><ul>",
            rows.len()
        )
        .unwrap();
        for row in rows {
            if field == "files" {
                write!(
                    html,
                    "<li>{} · {} 字节 · <code>{}</code></li>",
                    escape(row["path"].as_str().unwrap_or_default()),
                    row["bytes"].as_u64().unwrap_or_default(),
                    escape(row["sha256"].as_str().unwrap_or_default())
                )
                .unwrap();
            } else if let Some(text) = row.as_str() {
                write!(html, "<li>{}</li>", escape(text)).unwrap();
            }
        }
        html.push_str("</ul></details>");
    }
    html.push_str("</div>");
}
