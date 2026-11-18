use super::{
    super::{
        child, directory_current, ensure_dir, qianfan, read_limited, settings, write_new, Backend,
    },
    images, save, DraftOperation,
};
use cap_std::fs::Dir;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;
use uuid::Uuid;

const PLAN_FILE: &str = "草稿准备.json";
const EDITOR_ATTEMPT: &str = "编辑页尝试.json";
const IMAGE_ATTEMPT: &str = "图片上传尝试.json";
const PLAN_LIMIT: u64 = 2 * 1024 * 1024;
const CODE_FIELD: &str = "{extraction_code}";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::backend::products) struct Request {
    pub(super) delivery_revision: String,
    pub(super) share_table_id: String,
    template_product_id: String,
    seller_id: String,
    pub(super) note_template: String,
}

pub(super) fn prepare(
    backend: &Backend,
    project_id: &str,
    project: &Path,
    root: &Dir,
    source: &Value,
    request: &Request,
    delivery: &[Value],
    editor_revision: Option<&str>,
    operation: DraftOperation,
    current: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let product = draft_fields(source, &request.note_template)?;
    let app = &backend.engine.app_data;
    let binding = settings::qianfan_binding(app)?;
    let guard = || {
        current()?;
        if settings::qianfan_binding(app)? != binding {
            return Err("千帆店铺或比特窗口已变化，请重新核对".into());
        }
        Ok(())
    };
    guard()?;
    if request.seller_id.is_empty() {
        return Err("请先核对新草稿模板的卖家编号".into());
    }
    let template = qianfan::read(
        backend,
        qianfan::Input {
            project_id: project_id.into(),
            product_id: request.template_product_id.clone(),
            draft: Some(false),
            expected_seller_id: Some(request.seller_id.clone()),
        },
        &guard,
    )?;
    if template["productId"] != request.template_product_id
        || template["sellerId"] != request.seller_id
        || template["draft"] != false
        || template["shopName"] != binding[2]
    {
        return Err("千帆返回的模板不属于原店铺和指定卖家".into());
    }
    let images = images::verified(project, root, source, &guard)?;
    let content = json!({
        "version":1, "status":"prepared", "projectId":project_id,
        "sourceRevision":source["sourceRevision"],"deliveryRevision":request.delivery_revision,
        "shareTableId":request.share_table_id,
        "template":{
            "productId":request.template_product_id,
            "sellerId":request.seller_id,"shopName":binding[2],"windowId":binding[1],
            "title":template["title"],
            "scopeSha256":fingerprint(&json!([binding,template])),
        },
        "product":product,
        "assetRoot":format!("商品/飞书资料/{}",source["sourceRevision"].as_str().ok_or("商品资料版本缺失")?),
        "images":images.files,
        "deliveryNoteTemplate":request.note_template,
    });
    let key = fingerprint(&content);
    let mut plan = content;
    plan["planRevision"] = json!(key);
    if let Some(expected) = editor_revision {
        if expected != key {
            return Err("千帆模板、图片或发货说明已变化，请重新生成准备清单".into());
        }
        verify_stored(project, root, &key, &plan, &guard)?;
        let skus = browser_skus(&plan["product"]["skus"], delivery)?;
        let mut editor = match operation {
            DraftOperation::Save => {
                return save::run(backend, &binding, &plan, Some(&skus), &guard)
            }
            DraftOperation::Images => crate::backend::publishing::upload_qianfan_draft_images(
                backend,
                &binding,
                &plan,
                &skus,
                &guard,
                || images::stage_upload(project, root, source, &images, app, &guard),
                || mark_attempt(project, root, &key, &plan, IMAGE_ATTEMPT, &guard),
            )?,
            DraftOperation::Editor => crate::backend::publishing::open_qianfan_draft_editor(
                backend,
                &binding,
                &plan,
                &skus,
                &guard,
                || mark_attempt(project, root, &key, &plan, EDITOR_ATTEMPT, &guard),
                || verify_stored(project, root, &key, &plan, &guard),
            )?,
            DraftOperation::Prepare => return Err("千帆准备请求不应提供编辑清单版本".into()),
        };
        editor["sourceRevision"] = source["sourceRevision"].clone();
        return Ok(editor);
    }
    let path = store(project, root, &key, &plan, &guard)?;
    Ok(json!({"sourceRevision":source["sourceRevision"],"plan":plan,"path":path}))
}

pub(in crate::backend::products) fn readback(
    backend: &Backend,
    project_id: &str,
    revision: &str,
) -> Result<Value, String> {
    if revision.len() != 64
        || !revision
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("原千帆准备清单版本无效".into());
    }
    let (project, root) = super::super::project_directory(backend, project_id)?;
    let missing = "本商品工作区找不到原千帆准备清单";
    let goods = child(&root, "商品")?.ok_or(missing)?;
    let drafts = child(&goods, "千帆草稿")?.ok_or(missing)?;
    let dir = child(&drafts, revision)?.ok_or(missing)?;
    let bytes = read_limited(&dir, PLAN_FILE, PLAN_LIMIT)?;
    let saved: Value = serde_json::from_slice(&bytes).map_err(|_| "原千帆准备清单无法读取")?;
    let mut content = saved.clone();
    content
        .as_object_mut()
        .ok_or("原千帆准备清单结构无效")?
        .remove("planRevision");
    if saved["planRevision"] != revision
        || saved["projectId"] != project_id
        || saved["status"] != "prepared"
        || saved["version"] != 1
        || fingerprint(&content) != revision
    {
        return Err("原千帆准备清单已变化".into());
    }
    let app = &backend.engine.app_data;
    let binding = settings::qianfan_binding(app)?;
    if saved["template"]["windowId"] != binding[1] || saved["template"]["shopName"] != binding[2] {
        return Err("请用原千帆店铺和比特窗口回查这份草稿".into());
    }
    let guard = || {
        if backend.closing.load(std::sync::atomic::Ordering::Acquire) {
            return Err("工作台正在关闭".into());
        }
        super::super::product_scope(backend, project_id, &project, &root)?;
        directory_current(&project.join("商品").join("千帆草稿").join(revision), &dir)?;
        if settings::qianfan_binding(app)? != binding {
            return Err("原千帆店铺或比特窗口已变化".into());
        }
        Ok(())
    };
    save::run(backend, &binding, &saved, None, &guard)
}

fn browser_skus(skus: &Value, delivery: &[Value]) -> Result<Vec<Value>, String> {
    let skus = skus
        .as_array()
        .filter(|skus| !skus.is_empty() && skus.len() == delivery.len())
        .ok_or("飞书规格与发货核对结果不一致")?;
    skus.iter().zip(delivery).map(|(sku, delivery)| {
        if sku["recordId"] != delivery["recordId"] {
            return Err("发货资料与原规格不一致".into());
        }
        let name = sku["name"].as_str().filter(|name| !name.trim().is_empty() && name.trim()==*name
            && name.len()<=4096 && !name.chars().any(char::is_control)).ok_or("规格名称无效")?;
        let price = sku["priceFen"].as_u64().filter(|price| *price>0).ok_or("规格价格无法核对")?;
        let stock = sku["stock"].as_u64().ok_or("规格库存无法核对")?;
        let link = delivery["link"].as_str().ok_or("规格缺少已核对发货链接")?;
        let note = delivery["note"].as_str().ok_or("规格缺少已核对发货说明")?;
        Ok(json!({"name":name,"priceFen":price.to_string(),"price":format!("{}.{:02}",price/100,price%100),
            "stock":stock.to_string(),"link":link,"note":note}))
    }).collect()
}

fn draft_fields(source: &Value, note: &str) -> Result<Value, String> {
    let remainder = note.replacen(CODE_FIELD, "", 1);
    if note.len() > 8192
        || note.trim() != note
        || remainder == note
        || remainder.contains(['{', '}'])
        || note
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t'))
    {
        return Err("请核对发货说明，保留且只填写一次 {extraction_code} 作为提取码位置".into());
    }
    let have_images = |group: &str| {
        source[group]
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
    };
    if !have_images("mainImages") || !have_images("detailImages") {
        return Err("准备千帆草稿需要至少一张主图和一张详情图".into());
    }
    let items = source["skus"]
        .as_array()
        .filter(|rows| !rows.is_empty())
        .ok_or("本次商品没有可用规格")?;
    let mut pages = Vec::with_capacity(items.len());
    let mut skus = Vec::with_capacity(items.len());
    for item in items {
        let count = item["pages"]
            .as_u64()
            .filter(|count| *count > 0)
            .ok_or("请先补齐各规格的页数")?;
        if !item["images"]
            .as_array()
            .is_some_and(|rows| rows.len() == 1)
        {
            return Err("请为每个规格准备唯一的规格图".into());
        }
        pages.push(count);
        skus.push(json!({"recordId":item["recordId"],"name":item["name"],"pages":count,
            "priceFen":item["priceFen"],"stock":item["stock"],"deliveryShareRecordId":item["deliveryShareRecordId"]}));
    }
    let first = pages.iter().min().ok_or("商品页数缺失")?;
    let last = pages.iter().max().ok_or("商品页数缺失")?;
    Ok(
        json!({"recordId":source["productRecordId"],"sourceShop":source["sourceShop"],
        "title":source["title"],"description":source["description"],
        "pageRange":format!("{first}-{last}页"),"skus":skus,
        "settings":{"skusEnabled":true,"manualListing":true,"sevenDayReturns":false}}),
    )
}

fn fingerprint(value: &Value) -> String {
    let mut value = value.clone();
    value.sort_all_objects();
    format!("{:x}", Sha256::digest(value.to_string()))
}

fn verify_stored(
    project: &Path,
    root: &Dir,
    id: &str,
    plan: &Value,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let missing = "千帆草稿准备清单已不可读，请重新准备";
    let products = child(root, "商品")?.ok_or(missing)?;
    let library = child(&products, "千帆草稿")?.ok_or(missing)?;
    let folder = child(&library, id)?.ok_or(missing)?;
    let path = project.join("商品").join("千帆草稿").join(id);
    directory_current(&path, &folder)?;
    let bytes = serde_json::to_vec_pretty(plan).map_err(|_| missing)?;
    if read_limited(&folder, PLAN_FILE, PLAN_LIMIT)? != bytes {
        return Err("原千帆草稿准备清单已变化".into());
    }
    guard()?;
    directory_current(&path, &folder)
}

fn mark_attempt(
    project: &Path,
    root: &Dir,
    id: &str,
    plan: &Value,
    attempt: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    verify_stored(project, root, id, plan, guard)?;
    let missing = "本次草稿准备目录已变化";
    let products = child(root, "商品")?.ok_or(missing)?;
    let library = child(&products, "千帆草稿")?.ok_or(missing)?;
    let folder = child(&library, id)?.ok_or(missing)?;
    let path = project.join("商品").join("千帆草稿").join(id);
    directory_current(&path, &folder)?;
    guard()?;
    let marker = serde_json::to_vec(&json!({"planRevision":id,"stage":"started"}))
        .map_err(|_| "编辑页尝试记录无法生成")?;
    write_new(&folder, attempt, &marker)
        .map_err(|_| "本清单已有同项尝试或当前目录不可写，请先核对原编辑页".to_owned())?;
    directory_current(&path, &folder)
}

fn store(
    project: &Path,
    root: &Dir,
    id: &str,
    plan: &Value,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<String, String> {
    let bytes = serde_json::to_vec_pretty(plan).map_err(|_| "商品草稿准备清单无法写入")?;
    if bytes.len() as u64 > PLAN_LIMIT {
        return Err("商品草稿准备清单过大".into());
    }
    let basepath = project.join("商品").join("千帆草稿");
    let final_dir = basepath.join(id);
    let result = final_dir.join(PLAN_FILE);
    let result = result.to_str().ok_or("草稿准备路径无法显示")?;
    guard()?;
    let base = ensure_dir(&ensure_dir(root, "商品")?, "千帆草稿")?;
    let current = || {
        guard()?;
        directory_current(&basepath, &base)
    };
    current()?;
    if let Some(existing) = child(&base, id)? {
        let stored = read_limited(&existing, PLAN_FILE, PLAN_LIMIT)?;
        current()?;
        directory_current(&final_dir, &existing)?;
        return if stored == bytes {
            Ok(result.into())
        } else {
            Err("原草稿准备清单已经变化".into())
        };
    }
    let name = format!(".draft-{}", Uuid::new_v4());
    base.create_dir(&name)
        .map_err(|_| "无法创建商品草稿准备目录")?;
    let pending = child(&base, &name)?.ok_or("原草稿准备目录无法核对")?;
    let pending_path = basepath.join(&name);
    let saved = (|| {
        directory_current(&pending_path, &pending)?;
        write_new(&pending, PLAN_FILE, &bytes)?;
        current()?;
        directory_current(&pending_path, &pending)?;
        if child(&base, id)?.is_some() {
            return Err("同一版本草稿刚已准备，请重试读取该清单".into());
        }
        base.rename(&name, &base, id)
            .map_err(|_| "无法保存本次草稿准备清单")?;
        Ok(result.to_owned())
    })();
    if saved.is_err() && directory_current(&pending_path, &pending).is_ok() {
        pending
            .remove_open_dir_all()
            .map_err(|_| "草稿准备未完成，临时目录待核对")?;
    }
    saved
}

#[cfg(test)]
#[test]
fn product_draft_plan_requires_complete_spec_images_and_reuses_original() {
    let asset = json!({"name":"封面.png","bytes":196});
    let source = json!({"productRecordId":"recProduct","sourceShop":"资料店","title":"课件",
    "mainImages":[asset.clone()],"detailImages":[asset.clone()],"skus":[
        {"recordId":"recA","name":"一课","pages":10,"priceFen":100,"stock":50,"images":[asset.clone()]},
        {"recordId":"recB","name":"二课","pages":21,"priceFen":200,"stock":40,"images":[asset]}
    ]});
    let note = "提取码：{extraction_code}";
    let plan = draft_fields(&source, note).unwrap();
    assert_eq!(plan["pageRange"], "10-21页");
    assert_eq!(plan["skus"][1]["stock"], 40);
    assert!(draft_fields(&source, "无占位").is_err());
    let mut missing = source;
    missing["skus"][0]["images"] = json!([]);
    assert!(draft_fields(&missing, note).is_err());
    let fixture = tempfile::tempdir().unwrap();
    let project = dunce::canonicalize(fixture.path()).unwrap();
    let root = super::super::ambient(&project).unwrap();
    let key = fingerprint(&plan);
    let first = store(&project, &root, &key, &plan, &|| Ok(())).unwrap();
    assert_eq!(
        first,
        store(&project, &root, &key, &plan, &|| Ok(())).unwrap()
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&std::fs::read(&first).unwrap()).unwrap(),
        plan
    );
    assert!(store(&project, &root, &key, &json!({}), &|| Ok(())).is_err());
}
