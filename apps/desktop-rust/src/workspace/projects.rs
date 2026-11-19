use super::{exists_as_scoped_file, write_json, Workspace, DATABASE};
use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use serde_json::{json, Value};
use std::error::Error;
use std::fs;
#[cfg(test)]
use std::path::Path;
use std::time::Duration;

const INITIAL_SCHEMA: &str = "
CREATE TABLE project_groups (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, status TEXT NOT NULL,
    primary_language TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_opened_at TEXT NOT NULL,
    group_id TEXT REFERENCES project_groups(id)
);";

pub(super) const PROJECT_DIRECTORIES: &[&str] = &[
    "sources",
    "content",
    "translations",
    "visual",
    "exports",
    "logs",
    "tmp",
];

impl Workspace {
    fn database_for_write(&self) -> Result<Connection, Box<dyn Error>> {
        let state = crate::profile::safe_subdir(&self.app_data, "state")?;
        let path = state.join(DATABASE);
        let already_exists = exists_as_scoped_file(&path)?;
        for suffix in ["-wal", "-shm", "-journal"] {
            exists_as_scoped_file(&state.join(format!("{DATABASE}{suffix}")))?;
        }
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let mut database = Connection::open_with_flags(
            path,
            if already_exists {
                flags
            } else {
                flags | OpenFlags::SQLITE_OPEN_CREATE
            },
        )?;
        database.busy_timeout(Duration::from_secs(4))?;
        database.pragma_update(None, "foreign_keys", true)?;
        if !already_exists {
            database.pragma_update(None, "journal_mode", "WAL")?;
            let transaction = database.transaction()?;
            transaction.execute_batch(INITIAL_SCHEMA)?;
            transaction.commit()?;
        }
        Ok(database)
    }

    pub fn create_project(&self, input: &Value) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "工作台项目暂不可写")?;
        let projects = self.projects_root.clone();
        let settings = self.load_settings()?;
        if let Some(root) = settings["projectRoot"]
            .as_str()
            .filter(|root| !root.is_empty())
        {
            if dunce::canonicalize(root)? != projects {
                return Err("项目保存位置超出候选隔离目录".into());
            }
        }
        let database = self.database_for_write()?;
        let name = input["name"].as_str().unwrap_or("未命名项目");
        let language = input["primaryLanguage"].as_str().unwrap_or("zh");
        let id = uuid::Uuid::new_v4().to_string();
        let now = now()?;
        let project_path = projects.join(format!("{}-{}", slug(name), &id[..8]));
        let path = project_path.to_str().ok_or("项目目录名无法保存")?;
        let project = json!({"id":id,"name":name,"path":path,"status":"draft","primaryLanguage":language,
            "createdAt":now,"updatedAt":now,"lastOpenedAt":now});
        fs::create_dir(&project_path)?;
        let creation = (|| -> Result<(), Box<dyn Error>> {
            for part in PROJECT_DIRECTORIES {
                fs::create_dir(project_path.join(part))?;
            }
            write_json(&project_path.join("project.json"), &project)?;
            database.execute("INSERT INTO projects (id, name, path, status, primary_language, created_at, updated_at, last_opened_at) VALUES (?, ?, ?, 'draft', ?, ?, ?, ?)",
                params![id, name, path, language, now, now, now])?;
            Ok(())
        })();
        if let Err(error) = creation {
            if let Err(cleanup) = fs::remove_dir_all(&project_path) {
                return Err(format!("项目创建失败：{error}。本次新建目录未清理：{cleanup}").into());
            }
            return Err(error);
        }
        Ok(json!({"project":project}))
    }

    pub fn remove_project(&self, id: &str) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "工作台项目暂不可写")?;
        let mut database = self.database_for_write()?;
        let transaction = database.transaction()?;
        let project = transaction.query_row("SELECT id, name, path, status, primary_language, group_id, created_at, updated_at, last_opened_at FROM projects WHERE id=?", [id], |row| {
            Ok(json!({"id":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,"path":row.get::<_,String>(2)?,"status":row.get::<_,String>(3)?,
                "primaryLanguage":row.get::<_,String>(4)?,"groupId":row.get::<_,Option<String>>(5)?,"createdAt":row.get::<_,String>(6)?,
                "updatedAt":row.get::<_,String>(7)?,"lastOpenedAt":row.get::<_,String>(8)?}))
        })?;
        transaction.execute("DELETE FROM projects WHERE id=?", [id])?;
        transaction.commit()?;
        Ok(json!({"ok":true,"removedProject":project}))
    }

    pub fn create_group(&self, name: &str) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "工作台分组暂不可写")?;
        let mut database = self.database_for_write()?;
        let transaction = database.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let index: i64 = transaction.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM project_groups",
            [],
            |row| row.get(0),
        )?;
        let id = uuid::Uuid::new_v4().to_string();
        let now = now()?;
        transaction.execute(
            "INSERT INTO project_groups (id, name, sort_order, created_at) VALUES (?, ?, ?, ?)",
            params![id, name, index, now],
        )?;
        transaction.commit()?;
        Ok(json!({"id":id,"name":name,"sortOrder":index,"createdAt":now}))
    }

    pub fn rename_group(&self, id: &str, name: &str) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "工作台分组暂不可写")?;
        self.database_for_write()?.execute(
            "UPDATE project_groups SET name=? WHERE id=?",
            params![name, id],
        )?;
        Ok(json!({"ok":true}))
    }

    pub fn delete_group(&self, id: &str) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "工作台分组暂不可写")?;
        let mut database = self.database_for_write()?;
        let transaction = database.transaction()?;
        transaction.execute("UPDATE projects SET group_id=NULL WHERE group_id=?", [id])?;
        transaction.execute("DELETE FROM project_groups WHERE id=?", [id])?;
        transaction.commit()?;
        Ok(json!({"ok":true}))
    }

    pub fn move_project_to_group(
        &self,
        id: &str,
        group: Option<&str>,
    ) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "工作台项目暂不可写")?;
        self.database_for_write()?.execute(
            "UPDATE projects SET group_id=? WHERE id=?",
            params![group, id],
        )?;
        Ok(json!({"ok":true}))
    }
}

pub(crate) fn now() -> Result<String, time::error::Format> {
    time::OffsetDateTime::now_utc().format(time::macros::format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
    ))
}

pub(super) fn slug(source: &str) -> String {
    let mut slug = String::new();
    for character in source.to_lowercase().chars() {
        if character.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fa5}').contains(&character) {
            slug.push(character);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        "project".into()
    } else {
        slug.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_and_groups_keep_the_existing_sqlite_and_folder_shapes() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().canonicalize().unwrap();
        let data = crate::profile::safe_subdir(&root, "appData").unwrap();
        let projects = crate::profile::safe_subdir(&root, "projects").unwrap();
        let workspace = Workspace::new(data, projects);
        let created = workspace
            .create_project(&json!({"name":"语文测试","primaryLanguage":"zh"}))
            .unwrap();
        let project = &created["project"];
        let id = project["id"].as_str().unwrap();
        let path = Path::new(project["path"].as_str().unwrap());
        assert!(path.join("sources").is_dir());
        let record: Value =
            serde_json::from_reader(fs::File::open(path.join("project.json")).unwrap()).unwrap();
        assert_eq!(&record, project);
        let group = workspace.create_group("课件").unwrap();
        let group_id = group["id"].as_str().unwrap();
        workspace.move_project_to_group(id, Some(group_id)).unwrap();
        assert_eq!(
            workspace.bootstrap().unwrap()["projects"][0]["groupId"],
            group_id
        );
        workspace.rename_group(group_id, "课堂").unwrap();
        assert_eq!(workspace.groups().unwrap()[0]["name"], "课堂");
        workspace.delete_group(group_id).unwrap();
        assert!(workspace.bootstrap().unwrap()["projects"][0]["groupId"].is_null());
        assert_eq!(
            workspace.remove_project(id).unwrap()["removedProject"]["id"],
            id
        );
        assert!(path.join("project.json").is_file());
    }
}
