use super::super::{ambient, directory_current, ensure_dir, read_limited, write_new, Backend};
use crate::backend::publishing::{read_saved_qianfan_draft, save_qianfan_draft};
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
};

const ATTEMPT: &str = "保存尝试.json";
const OBSERVED: &str = "草稿编号.json";
const LIMIT: u64 = 2 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Attempt {
    plan_revision: String,
    pictures: Vec<Vec<String>>,
    delivery: Vec<String>,
}

pub(crate) fn delivery_digest(link: &str, note: &str) -> String {
    format!("{:x}", Sha256::digest(json!([link, note]).to_string()))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Saved {
    plan_revision: String,
    draft_id: String,
}

struct Journal {
    dir: Dir,
    path: PathBuf,
}
impl Journal {
    fn open(app: &Path, plan: &Value) -> Result<Self, String> {
        let product = plan["product"]["recordId"]
            .as_str()
            .ok_or("原商品编号缺失")?;
        let seller = plan["template"]["sellerId"]
            .as_str()
            .ok_or("原卖家编号缺失")?;
        // Same source product on the same store remains guarded across plan versions.
        let key = format!("{:x}", Sha256::digest(json!([product, seller]).to_string()));
        let root = ambient(app)?;
        directory_current(app, &root)?;
        let records = ensure_dir(
            &ensure_dir(&root, "product-workspace")?,
            "qianfan-draft-saves",
        )?;
        let dir = ensure_dir(&records, &key)?;
        let path = app
            .join("product-workspace")
            .join("qianfan-draft-saves")
            .join(key);
        directory_current(&path, &dir)?;
        Ok(Self { dir, path })
    }
    fn current(&self) -> Result<(), String> {
        directory_current(&self.path, &self.dir)
    }
    fn get<T: serde::de::DeserializeOwned>(&self, name: &str) -> Result<Option<T>, String> {
        self.current()?;
        match self.dir.symlink_metadata(name) {
            Ok(_) => (),
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("千帆保存记录无法读取".into()),
        }
        serde_json::from_slice(&read_limited(&self.dir, name, LIMIT)?)
            .map(Some)
            .map_err(|_| "千帆保存记录格式无效".into())
    }
    fn write(&self, name: &str, value: &impl Serialize) -> Result<(), String> {
        self.current()?;
        let bytes = serde_json::to_vec(value).map_err(|_| "千帆保存记录无法生成")?;
        if bytes.len() as u64 > LIMIT {
            return Err("千帆保存记录超出可保存范围".into());
        }
        write_new(&self.dir, name, &bytes)
            .map_err(|_| "已有千帆保存记录或记录不可写，请先回查原结果".to_owned())?;
        #[cfg(unix)]
        self.dir
            .try_clone()
            .and_then(|dir| dir.into_std_file().sync_all())
            .map_err(|_| "千帆保存记录未同步")?;
        self.current()
    }
}

pub(super) fn run(
    backend: &Backend,
    binding: &[String; 3],
    plan: &Value,
    write_skus: Option<&[Value]>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    guard()?;
    let journal = Journal::open(&backend.engine.app_data, plan)?;
    let revision = plan["planRevision"].as_str().ok_or("原准备清单版本缺失")?;
    let response = |stage: &str, id: Option<&str>| {
        json!({
            "sourceRevision":plan["sourceRevision"],"planRevision":revision,"stage":stage,"draftId":id,
        })
    };
    let existing = journal.get::<Attempt>(ATTEMPT)?;
    if existing.is_none() {
        let skus = write_skus.ok_or("本次商品没有已记录的千帆保存尝试")?;
        let delivery = skus
            .iter()
            .map(|sku| {
                let link = sku["link"].as_str().ok_or("原规格未核对到发货链接")?;
                let note = sku["note"].as_str().ok_or("原规格未核对到发货说明")?;
                Ok::<_, String>(delivery_digest(link, note))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let marked = std::cell::Cell::new(false);
        let result = save_qianfan_draft(
            backend,
            binding,
            plan,
            skus,
            guard,
            |pictures| {
                guard()?;
                journal.write(
                    ATTEMPT,
                    &Attempt {
                        plan_revision: revision.into(),
                        pictures: pictures.to_vec(),
                        delivery,
                    },
                )?;
                marked.set(true);
                Ok(())
            },
            |draft| {
                guard()?;
                journal.write(
                    OBSERVED,
                    &Saved {
                        plan_revision: revision.into(),
                        draft_id: draft.into(),
                    },
                )
            },
        );
        if let Err(error) = result {
            if !marked.get() {
                return Err(error);
            }
            if journal.get::<Saved>(OBSERVED)?.is_none() {
                let mut receipt = response("unknown", None);
                receipt["reason"] = json!(error);
                return Ok(receipt);
            }
        }
    }
    let attempt = journal
        .get::<Attempt>(ATTEMPT)?
        .ok_or("千帆保存尝试无法读取")?;
    if attempt.plan_revision != revision {
        return Err("本商品已有不同版本的千帆保存记录，请使用原清单回查".into());
    }
    let image_count = plan["images"].as_array().ok_or("原草稿图片清单缺失")?.len();
    let skus = plan["product"]["skus"]
        .as_array()
        .ok_or("原草稿规格清单缺失")?;
    if attempt.pictures.len() != skus.len() + 2
        || attempt.pictures.iter().any(Vec::is_empty)
        || attempt.pictures.iter().map(Vec::len).sum::<usize>() != image_count
        || attempt.delivery.len() != skus.len()
    {
        return Err("原千帆保存记录的图片分组不符".into());
    }
    let Some(saving) = journal.get::<Saved>(OBSERVED)? else {
        return Ok(response("unknown", None));
    };
    if saving.plan_revision != revision
        || saving.draft_id.len() != 24
        || !saving
            .draft_id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("原千帆草稿编号记录无法核对".into());
    }
    guard()?;
    match read_saved_qianfan_draft(
        backend,
        binding,
        plan,
        skus,
        &saving.draft_id,
        &attempt.pictures,
        &attempt.delivery,
        guard,
    ) {
        Ok(()) => Ok(response("verified", Some(&saving.draft_id))),
        Err(reason) => {
            let mut receipt = response("saved_needs_readback", Some(&saving.draft_id));
            receipt["reason"] = json!(reason);
            Ok(receipt)
        }
    }
}

#[cfg(test)]
#[test]
fn qianfan_draft_save_attempt_is_shared_across_projects_and_versions() {
    let temp = tempfile::tempdir().unwrap();
    let app = dunce::canonicalize(temp.path()).unwrap();
    let plan = json!({"projectId":"a","product":{"recordId":"recSource"},"template":{"sellerId":"seller"}});
    let journal = Journal::open(&app, &plan).unwrap();
    assert!(journal.get::<Attempt>(ATTEMPT).unwrap().is_none());
    journal
        .write(
            ATTEMPT,
            &Attempt {
                plan_revision: "original".into(),
                pictures: vec![vec!["asset".into()]],
                delivery: vec![delivery_digest("link", "note")],
            },
        )
        .unwrap();
    let mut next = plan;
    next["projectId"] = "b".into();
    let retry = Journal::open(&app, &next).unwrap();
    let original = retry.get::<Attempt>(ATTEMPT).unwrap().unwrap();
    assert_eq!(original.plan_revision, "original");
    assert!(retry.write(ATTEMPT, &original).is_err());
    assert!(retry.get::<Saved>(OBSERVED).unwrap().is_none());
}
