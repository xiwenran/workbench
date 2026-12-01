use super::{child, feishu::ProjectAnchor, optional_json, Backend};
use client::{safe_label, valid_id, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{atomic::Ordering, Mutex},
};

mod cdp;
mod client;
mod feedback;
pub(in crate::backend) use feedback::{feedback_contents, with_feedback_binding, FeedbackSourceError};
pub(in crate::backend) fn verify_local_product_browser(address: &str) -> Result<(), String> {
    let connection=product_browser(address)?;
    runtime()?.block_on(connection.health())
}

fn product_browser(address:&str)->Result<client::Connection,String>{
    let mut url = tauri::Url::parse(address).map_err(|_| "商品浏览器地址无效")?;
    url.set_path("/");
    client::Connection::new(url.as_str(),None,0)
}

pub(in crate::backend) fn read_qianfan_product(
    backend:&Backend,address:&str,window:&str,shop:&str,product:&str,draft:bool,seller:Option<&str>,
    guard:&impl Fn()->Result<(),String>,
)->Result<Value,String>{
    with_product_window(backend,address,window,guard,|endpoint|cdp::qianfan_snapshot(endpoint,shop,product,draft,seller,guard))
}

pub(in crate::backend) fn read_qianfan_promotion(
    backend:&Backend,binding:&[String;3],product:&str,seller:&str,activity:Option<&str>,
    guard:&impl Fn()->Result<(),String>,
)->Result<Value,String>{
    let [address,window,shop]=binding;
    with_product_window(backend,address,window,guard,|endpoint|
        cdp::qianfan_promotion_snapshot(endpoint,shop,seller,product,activity,guard))
}

pub(in crate::backend) fn fill_qianfan_promotion(
    backend:&Backend,binding:&[String;3],plan:&Value,guard:&impl Fn()->Result<(),String>,
    prior:Option<&Value>,
    mark: impl FnOnce()->Result<(),String>,
    opened:impl FnOnce(&Value)->Result<(),String>,
)->Result<Value,String>{
    let [address,window,shop]=binding;
    if plan["shopName"]!=*shop || plan["windowId"]!=*window{
        return Err("特价计划属于其他店铺或窗口".into());
    }
    let revision=plan["planRevision"].as_str().ok_or("特价计划版本缺失")?;
    with_product_window(backend,address,window,guard,|endpoint|{
        use sha2::{Digest,Sha256};
        let endpoint_hash=format!("{:x}",Sha256::digest(endpoint.as_str()));
        let prior=prior.map(|record| {
            if record["endpointSha256"]!=endpoint_hash||record["planRevision"]!=revision{
                return Err("原特价编辑窗口已变化".to_owned());
            }
            serde_json::from_value::<cdp::PromotionEditor>(record["editor"].clone())
                .map_err(|_|"原特价编辑页记录无法读取".to_owned())
        }).transpose()?;
        let (_,reused)=cdp::qianfan_promotion_fill(endpoint,plan,prior.as_ref(),guard,mark,|editor|
            opened(&json!({"endpointSha256":endpoint_hash,"planRevision":revision,"editor":editor})))?;
        Ok(json!({"planRevision":revision,"state":"filled","productId":plan["productId"],
            "sellerId":plan["sellerId"],"reused":reused}))
    })
}

pub(in crate::backend) fn submit_qianfan_promotion(
    backend:&Backend,binding:&[String;3],plan:&Value,record:&Value,guard:&impl Fn()->Result<(),String>,
    mark:impl FnOnce()->Result<(),String>,observed:impl FnOnce(&str)->Result<(),String>,
)->Result<String,String>{
    let [address,window,shop]=binding;
    if plan["shopName"]!=*shop||plan["windowId"]!=*window{return Err("特价计划属于其他店铺或窗口".into());}
    with_product_window(backend,address,window,guard,|endpoint|{
        let editor=bound_promotion_editor(endpoint,plan,record)?;
        cdp::promotion_submit(endpoint,plan,&editor,guard,mark,observed)
    })
}

pub(in crate::backend) fn observe_qianfan_promotion_task(
    backend:&Backend,binding:&[String;3],plan:&Value,record:&Value,task:&str,guard:&impl Fn()->Result<(),String>,
)->Result<String,String>{
    let [address,window,shop]=binding;
    if plan["shopName"]!=*shop||plan["windowId"]!=*window{return Err("特价计划属于其他店铺或窗口".into());}
    with_product_window(backend,address,window,guard,|endpoint|{
        let editor=bound_promotion_editor(endpoint,plan,record)?;
        cdp::promotion_recover_task(endpoint,plan,&editor,task,guard)
    })
}

pub(in crate::backend) fn verify_qianfan_promotion(
    backend:&Backend,binding:&[String;3],plan:&Value,activity:&str,guard:&impl Fn()->Result<(),String>,
)->Result<(),String>{
    let product=plan["productId"].as_str().ok_or("原商品编号缺失")?;
    let seller=plan["sellerId"].as_str().ok_or("原卖家编号缺失")?;
    let data=read_qianfan_promotion(backend,binding,product,seller,Some(activity),guard)?;
    cdp::promotion_verify_snapshot(plan,&data,activity)
}

fn bound_promotion_editor(endpoint:&tauri::Url,plan:&Value,record:&Value)->Result<cdp::PromotionEditor,String>{
    use sha2::{Digest,Sha256};
    let hash=format!("{:x}",Sha256::digest(endpoint.as_str()));
    if record["endpointSha256"]!=hash||record["planRevision"]!=plan["planRevision"]{
        return Err("原特价编辑窗口已变化".into());
    }
    serde_json::from_value(record["editor"].clone()).map_err(|_|"原特价编辑页记录无法读取".into())
}

pub(in crate::backend) fn apply_qianfan_sku(
    backend: &Backend,
    address: &str,
    window: &str,
    baseline: &Value,
    sku: &str,
    before: &crate::backend::SkuValue,
    after: &crate::backend::SkuValue,
    guard: &impl Fn() -> Result<(), String>,
    mark: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    with_product_window(backend, address, window, guard, |endpoint| {
        cdp::qianfan_sku(endpoint, baseline, sku, before, after, guard, mark)
    })
}

pub(in crate::backend) fn open_qianfan_draft_editor(
    backend: &Backend,
    binding: &[String; 3],
    plan: &Value,
    skus: &[Value],
    guard: &impl Fn() -> Result<(), String>,
    begin: impl FnOnce() -> Result<(), String>,
    before_edit: impl FnOnce() -> Result<(), String>,
) -> Result<Value, String> {
    let [address, window, shop] = binding;
    let revision = plan["planRevision"].as_str().ok_or("草稿准备清单缺少版本")?;
    let template = plan["template"]["productId"].as_str().ok_or("草稿准备清单缺少模板商品")?;
    let seller = plan["template"]["sellerId"].as_str().ok_or("草稿准备清单缺少卖家")?;
    let title = plan["product"]["title"].as_str().ok_or("草稿准备清单缺少商品标题")?;
    let details = plan["product"]["description"].as_str().unwrap_or_default();
    let pages = plan["product"]["pageRange"].as_str().ok_or("草稿准备清单缺少页数范围")?;
    let mut editors = backend.publishing_bitbrowser.product_editors.lock()
        .map_err(|_| "千帆编辑页状态暂不可用")?;
    with_product_window(backend, address, window, guard, |endpoint| {
        let prior = editors.get(revision);
        if prior.is_some_and(|entry| &entry.endpoint != endpoint) {
            return Err("本次编辑使用的比特窗口已变化，请先核对原编辑页".into());
        }
        let (page, reused) = cdp::qianfan_editor(
            endpoint, shop, template, seller, [title, details], skus, pages, prior.map(|entry| &entry.page), guard, begin, before_edit,
        )?;
        if !reused {
            editors.insert(revision.into(), ProductEditor {
                endpoint: endpoint.clone(), page, picture_proof:None, transfer:None,
            });
        }
        Ok(json!({"planRevision":revision,"stage":"fields_ready","templateProductId":template,
            "skuCount":skus.len(),"reused":reused}))
    })
}

pub(in crate::backend) fn save_qianfan_draft(
    backend:&Backend,binding:&[String;3],plan:&Value,skus:&[Value],guard:&impl Fn()->Result<(),String>,
    mark:impl FnOnce(&[Vec<String>])->Result<(),String>,
    observed:impl FnOnce(&str)->Result<(),String>,
)->Result<String,String>{
    let [address,window,shop]=binding;
    let revision=plan["planRevision"].as_str().ok_or("草稿清单版本缺失")?;
    let template=plan["template"]["productId"].as_str().ok_or("草稿模板编号缺失")?;
    let title=plan["product"]["title"].as_str().ok_or("草稿标题缺失")?;
    let details=plan["product"]["description"].as_str().unwrap_or_default();
    let pages=plan["product"]["pageRange"].as_str().ok_or("草稿页数范围缺失")?;
    let editors=backend.publishing_bitbrowser.product_editors.lock().map_err(|_|"千帆编辑页状态暂不可用")?;
    let editor=editors.get(revision).ok_or("请先填写本次草稿商品及图片")?;
    let proof=editor.picture_proof.as_ref().ok_or("请先完成本次草稿图片核对")?;
    if editor.transfer.is_some(){return Err("本次图片上传结果尚未确认".into());}
    with_product_window(backend,address,window,guard,|endpoint|{
        if &editor.endpoint!=endpoint {return Err("千帆原编辑窗口已变化".into());}
        cdp::qianfan_editor_images(endpoint,&editor.page,shop,template,[title,details],skus,
            &proof.files,Some(&proof.urls),guard,||Err("本次保存流程只读核对图片".into()))?;
        let id=cdp::qianfan_click_save(endpoint,&editor.page,shop,template,[title,details],
            skus,pages,&proof.urls,guard,||mark(&proof.urls))?;
        observed(&id)?;
        Ok(id)
    })
}

pub(in crate::backend) fn read_saved_qianfan_draft(
    backend:&Backend,binding:&[String;3],plan:&Value,skus:&[Value],draft:&str,
    pictures:&[Vec<String>],delivery:&[String],guard:&impl Fn()->Result<(),String>,
)->Result<(),String>{
    let [address,window,shop]=binding;
    let seller=plan["template"]["sellerId"].as_str().ok_or("草稿卖家编号缺失")?;
    let title=plan["product"]["title"].as_str().ok_or("草稿标题缺失")?;
    let details=plan["product"]["description"].as_str().unwrap_or_default();
    let pages=plan["product"]["pageRange"].as_str().ok_or("草稿页数范围缺失")?;
    with_product_window(backend,address,window,guard,|endpoint|{
        cdp::qianfan_check_draft(endpoint,shop,seller,draft,[title,details],skus,pages,pictures,delivery,guard)
    })
}

pub(in crate::backend) fn upload_qianfan_draft_images(
    backend: &Backend,
    binding: &[String;3],
    plan: &Value,
    skus: &[Value],
    guard: &impl Fn() -> Result<(), String>,
    stage: impl FnOnce() -> Result<(tempfile::TempDir, Value), String>,
    mark: impl FnOnce() -> Result<(), String>,
) -> Result<Value, String> {
    let [address, window, shop] = binding;
    let revision=plan["planRevision"].as_str().ok_or("草稿准备清单缺少版本")?;
    let template=plan["template"]["productId"].as_str().ok_or("草稿准备清单缺少模板")?;
    let title=plan["product"]["title"].as_str().ok_or("草稿准备清单缺少标题")?;
    let details=plan["product"]["description"].as_str().unwrap_or_default();
    let mut editors=backend.publishing_bitbrowser.product_editors.lock().map_err(|_|"千帆编辑页状态暂不可用")?;
    let editor=editors.get_mut(revision).ok_or("请先在原比特窗口填写本清单的商品资料")?;
    with_product_window(backend,address,window,guard,|endpoint|{
        if &editor.endpoint!=endpoint {return Err("原比特品牌窗口已变化，请核对原编辑页".into());}
        if editor.transfer.is_some() {return Err("原图片上传结果待回查，保留现场供核对".into());}
        let reused=editor.picture_proof.is_some();
        let mut pending=if reused {None} else {Some(stage()?)};
        let files=pending.as_ref().map(|(_,files)|files.clone())
            .or_else(|| editor.picture_proof.as_ref().map(|receipt| receipt.files.clone()))
            .ok_or("缺少本次图片核对依据")?;
        let mut mark=Some(mark);
        let proof=cdp::qianfan_editor_images(endpoint,&editor.page,shop,template,[title,details],
            skus,&files,editor.picture_proof.as_ref().map(|receipt| &receipt.urls),guard,||{
                if let Some(mark)=mark.take(){
                    mark()?;
                    editor.transfer=pending.take().map(|(directory,_)|directory);
                }
                Ok(())
            })?;
        let count=proof.iter().map(Vec::len).sum::<usize>();
        let mut metadata=files;
        for group in metadata.as_array_mut().ok_or("图片分组无效")? {
            for file in group["files"].as_array_mut().ok_or("图片文件清单无效")? {
                file.as_object_mut().ok_or("图片文件信息无效")?.remove("path");
            }
        }
        editor.picture_proof=Some(ProductPictureReceipt {urls:proof,files:metadata});
        editor.transfer=None;
        Ok(json!({"planRevision":revision,"stage":"images_ready","templateProductId":template,
            "imageCount":count,"reused":reused}))
    })
}

fn with_product_window<T>(
    backend:&Backend,address:&str,window:&str,guard:&impl Fn()->Result<(),String>,
    operation:impl FnOnce(&tauri::Url)->Result<T,String>,
)->Result<T,String>{
    guard()?;
    let connection=product_browser(address)?;
    let _lease=backend.publishing_bitbrowser.windows.take(&backend.engine.app_data,window)?;
    let local=runtime()?;
    let original=local.block_on(connection.opened_window(window,guard))?.ok_or("指定比特店铺窗口尚未打开")?;
    let snapshot=operation(&original)?;
    if local.block_on(connection.opened_window(window,guard))?.as_ref()!=Some(&original){
        return Err("原比特店铺窗口在读取期间发生变化".into());
    }
    guard()?;
    Ok(snapshot)
}
mod process;
mod window;
pub(in crate::backend::publishing) use cdp::{
    topic_names, Declaration, ImageIdentity, Picture, SubmitOutcome,
};

#[derive(Default)]
pub(in crate::backend) struct Settings {
    connections: Mutex<HashMap<String, Connection>>,
    windows: window::Registry,
    previews: Mutex<HashMap<String, PreviewReceipt>>,
    product_editors: Mutex<HashMap<String, ProductEditor>>,
}

struct ProductEditor {
    endpoint: tauri::Url,
    page: cdp::QianfanEditorPage,
    picture_proof: Option<ProductPictureReceipt>,
    transfer: Option<tempfile::TempDir>,
}

struct ProductPictureReceipt {
    urls: Vec<Vec<String>>,
    files: Value,
}

struct PreviewReceipt {
    prepared: Option<ReadyPreview>,
    _sources: tempfile::TempDir,
}

#[derive(Clone, serde::Serialize)]
pub(in crate::backend::publishing) struct ReadyPreview {
    endpoint: tauri::Url,
    page: cdp::PreparedPage,
    binding: Value,
    revision: u64,
    images: Vec<ImageIdentity>,
    pub(in crate::backend::publishing) declaration: Declaration,
}

pub(in crate::backend::publishing) fn bindings_for_preview(
    backend: &Backend,
    anchor: &ProjectAnchor,
    project: &str,
    account: &str,
) -> Result<(Value, u64), String> {
    let rows = bindings(anchor, project)?;
    let mut matching = rows
        .into_iter()
        .filter(|row| row["enabled"] == true && row["name"] == account);
    let binding = matching
        .next()
        .ok_or("原排期账号没有已启用的比特发布绑定")?;
    if matching.next().is_some() {
        return Err("原排期账号对应多个比特发布绑定".into());
    }
    let revision = local_connection(backend, project)?.revision;
    Ok((binding, revision))
}

fn local_connection(backend: &Backend, project: &str) -> Result<Connection, String> {
    backend
        .publishing_bitbrowser
        .connections
        .lock()
        .map_err(|_| "比特连接设置暂不可用")
        .map(|connections| connections.get(project).cloned().unwrap_or_default())
        .map_err(str::to_owned)
}

#[cfg(target_os = "macos")]
pub(super) fn legacy_connection_status(backend: &Backend, project: &str) -> Result<Value, String> {
    let connection = local_connection(backend, project)?;
    Ok(json!({"address":connection.address().trim_end_matches('/'),
        "apiKeyConfigured":connection.key_configured(),"sessionOnly":true}))
}

pub(in crate::backend::publishing) struct Preview<'a> {
    pub(in crate::backend::publishing) project: &'a str,
    pub(in crate::backend::publishing) scope: &'a str,
    pub(in crate::backend::publishing) binding: &'a Value,
    pub(in crate::backend::publishing) revision: u64,
    pub(in crate::backend::publishing) title: &'a str,
    pub(in crate::backend::publishing) body: &'a str,
    pub(in crate::backend::publishing) pictures: &'a [Picture],
    pub(in crate::backend::publishing) declaration: Declaration,
    pub(in crate::backend::publishing) sources: tempfile::TempDir,
}

pub(in crate::backend::publishing) fn browser_preview(
    backend: &Backend,
    preview: Preview<'_>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let profile = preview.binding["profileId"]
        .as_str()
        .ok_or("原比特窗口编号缺失")?;
    let uid = preview.binding["accountId"]
        .as_str()
        .ok_or("原比特发布账号编号缺失")?;
    let connection = local_connection(backend, preview.project)?;
    let current = || {
        guard()?;
        if local_connection(backend, preview.project)?.revision != preview.revision {
            return Err("比特原连接已变化，请重新确认预览".into());
        }
        Ok(())
    };
    current()?;
    let operation = backend
        .publishing_bitbrowser
        .windows
        .take(&backend.engine.app_data, profile)?;
    if let Some(receipt) = backend
        .publishing_bitbrowser
        .previews
        .lock()
        .map_err(|_| "比特预览状态不可读取")?
        .get(preview.scope)
    {
        return Err(if receipt.prepared.is_some() {
            "原记录的比特预览已就绪，请查看原窗口"
        } else {
            "原记录已发起比特预览，请核对原窗口"
        }
        .into());
    }
    let runtime = runtime()?;
    let window = runtime.block_on(operation.acquire(&connection, &current))?;
    cdp::verify_account(&window.endpoint, uid, &current)?;
    let sources = preview.sources;
    let mark_page = || {
        current()?;
        let mut receipts = backend
            .publishing_bitbrowser
            .previews
            .lock()
            .map_err(|_| "比特预览状态不可读取")?;
        match receipts.entry(preview.scope.into()) {
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(PreviewReceipt {
                    prepared: None,
                    _sources: sources,
                });
                Ok(())
            }
            std::collections::hash_map::Entry::Occupied(_) => {
                Err("原记录已有比特预览，请核对原窗口".into())
            }
        }
    };
    let page = cdp::prepare_picture(
        &window.endpoint,
        uid,
        preview.title,
        preview.body,
        preview.pictures,
        preview.declaration,
        &current,
        mark_page,
    )?;
    runtime.block_on(operation.confirm_current(&connection, &window, &current))?;
    current()?;
    let mut receipts = backend
        .publishing_bitbrowser
        .previews
        .lock()
        .map_err(|_| "比特原预览回执未能保存")?;
    let receipt = receipts
        .get_mut(preview.scope)
        .ok_or("比特原预览回执已变化")?;
    let topic_count = page.fields["topics"].as_array().map_or(0, Vec::len);
    receipt.prepared = Some(ReadyPreview {
        endpoint: window.endpoint,
        page,
        binding: preview.binding.clone(),
        revision: preview.revision,
        images: preview
            .pictures
            .iter()
            .map(|picture| picture.actual.clone())
            .collect(),
        declaration: preview.declaration,
    });
    Ok(
        json!({"status":"browser_preview_ready","pictureCount":preview.pictures.len(),
        "topicCount":topic_count,
        "declarationLabel":preview.declaration.label()}),
    )
}

pub(in crate::backend::publishing) fn prepared_preview(
    backend: &Backend,
    scope: &str,
    binding: &Value,
    revision: u64,
) -> Result<ReadyPreview, String> {
    backend
        .publishing_bitbrowser
        .previews
        .lock()
        .map_err(|_| "比特原预览不可读取")?
        .get(scope)
        .and_then(|entry| entry.prepared.as_ref())
        .filter(|entry| entry.binding == *binding && entry.revision == revision)
        .cloned()
        .ok_or_else(|| "当前比特绑定没有已核对的原预览".into())
}

pub(in crate::backend::publishing) fn publish_prepared(
    backend: &Backend,
    project: &str,
    snapshot: &ReadyPreview,
    title: &str,
    body: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> SubmitOutcome {
    let run = || -> Result<SubmitOutcome, String> {
        guard()?;
        let connection = local_connection(backend, project)?;
        if snapshot.revision != connection.revision {
            return Err("原比特连接已变化".into());
        }
        let profile = snapshot.binding["profileId"]
            .as_str()
            .ok_or("原比特窗口编号无效")?;
        let uid = snapshot.binding["accountId"]
            .as_str()
            .ok_or("原比特账号编号无效")?;
        let operation = backend
            .publishing_bitbrowser
            .windows
            .take(&backend.engine.app_data, profile)?;
        runtime()?.block_on(operation.confirm_endpoint(&connection, &snapshot.endpoint, guard))?;
        let original = cdp::Original {
            page: &snapshot.page,
            account: uid,
            title,
            body,
            images: &snapshot.images,
            declaration: snapshot.declaration,
        };
        Ok(cdp::submit_picture(&snapshot.endpoint, &original, guard))
    };
    run().unwrap_or_else(SubmitOutcome::NotAttempted)
}

pub(in crate::backend::publishing) fn observe_publication(
    backend: &Backend,
    project: &str,
    binding: &Value,
    revision: u64,
    post: &str,
    title: &str,
    submitted_at: i64,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<bool, String> {
    guard()?;
    let connection = local_connection(backend, project)?;
    if connection.revision != revision {
        return Err("原比特连接已变化".into());
    }
    let profile = binding["profileId"].as_str().ok_or("原比特窗口编号无效")?;
    let account = binding["accountId"].as_str().ok_or("原比特账号编号无效")?;
    let operation = backend
        .publishing_bitbrowser
        .windows
        .take(&backend.engine.app_data, profile)?;
    let runtime = runtime()?;
    let window = runtime.block_on(operation.acquire(&connection, guard))?;
    let published =
        cdp::observe_published(&window.endpoint, account, post, title, submitted_at, guard)?;
    runtime.block_on(operation.confirm_current(&connection, &window, guard))?;
    runtime.block_on(operation.release(&connection, window, guard))?;
    guard()?;
    Ok(published)
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Action {
    Read,
    Save {
        address: String,
        api_key: Option<String>,
        clear_key: bool,
        revision: u64,
    },
    ListWindows,
    CheckWindow {
        binding_id: String,
    },
    VerifyAccount {
        binding_id: String,
    },
}

pub(in crate::backend) fn apply(
    backend: &Backend,
    project: &str,
    action: Action,
) -> Result<Value, String> {
    let anchor = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
    let scope_current = || -> Result<(), String> {
        if backend.closing.load(Ordering::Acquire) || !anchor.current(backend, project) {
            return Err("原发布工作区已变化，请重新打开比特设置".into());
        }
        Ok(())
    };
    scope_current()?;
    let state = &backend.publishing_bitbrowser.connections;
    let known = || {
        state
            .lock()
            .map_err(|_| "比特连接设置暂不可用")
            .map(|current| current.get(project).cloned().unwrap_or_default())
    };
    let connection = known()?;

    if let Action::Save {
        address,
        api_key,
        clear_key,
        revision,
    } = action
    {
        let mut live = state.lock().map_err(|_| "比特连接设置暂不可用")?;
        scope_current()?;
        let current = live.get(project).cloned().unwrap_or_default();
        if revision != current.revision {
            return Err("比特连接设置已变化，请重新读取".into());
        }
        let next = current.with_settings(&address, api_key.as_deref(), clear_key)?;
        let response = view(&anchor, project, &next);
        live.insert(project.into(), next);
        return Ok(response);
    }
    let current = || -> Result<(), String> {
        scope_current()?;
        if known()?.revision != connection.revision {
            return Err("比特连接已更新，请重新核对".into());
        }
        Ok(())
    };
    let verify = matches!(&action, Action::VerifyAccount { .. });
    match action {
        Action::Read => Ok(view(&anchor, project, &connection)),
        Action::ListWindows => {
            let runtime = runtime()?;
            let profiles = runtime.block_on(async {
                current()?;
                connection.health().await?;
                connection.profiles(&current).await
            })?;
            current()?;
            Ok(json!({"windows":profiles}))
        }
        Action::CheckWindow { binding_id } | Action::VerifyAccount { binding_id } => {
            let before = bindings(&anchor, project)?;
            let original = original_binding(&before, &binding_id)?;
            let profile = original["profileId"]
                .as_str()
                .ok_or("比特绑定的窗口编号无效")?;
            let bound = || {
                current()?;
                if original_binding(&bindings(&anchor, project)?, &binding_id)? != original {
                    return Err("比特发布窗口绑定已变化，请重新核对".into());
                }
                Ok(())
            };
            let runtime = runtime()?;
            if verify {
                let account = original["accountId"].as_str().ok_or("原绑定缺少账号编号")?;
                let operation = backend
                    .publishing_bitbrowser
                    .windows
                    .take(&backend.engine.app_data, profile)?;
                let window = runtime.block_on(operation.acquire(&connection, &bound))?;
                cdp::verify_account(&window.endpoint, account, &bound)?;
                let requested = window.requested;
                let closed = runtime.block_on(operation.release(&connection, window, &bound))?;
                bound()?;
                let lifecycle = if closed {
                    "released"
                } else if requested {
                    "retained"
                } else {
                    "reused"
                };
                return Ok(
                    json!({"bindingId":binding_id,"state":"account_verified","windowLifecycle":lifecycle}),
                );
            }
            let endpoint = runtime.block_on(connection.opened_window(profile, &bound))?;
            bound()?;
            Ok(
                json!({"bindingId":binding_id,"state":if endpoint.is_some() {"ready"} else {"not_open"}}),
            )
        }
        Action::Save { .. } => unreachable!(),
    }
}

fn runtime() -> Result<tokio::runtime::Runtime, String> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| "比特本地查询暂不可用".into())
}

fn view(anchor: &ProjectAnchor, project: &str, connection: &Connection) -> Value {
    let mut result = json!({"address":connection.address(),"revision":connection.revision,
        "apiKeyConfigured":connection.key_configured()});
    match bindings(anchor, project) {
        Ok(items) => result["bindings"] = json!(items),
        Err(error) => result["bindingsError"] = json!(error),
    }
    result
}

fn bindings(anchor: &ProjectAnchor, project: &str) -> Result<Vec<Value>, String> {
    let root = anchor.open_directory()?;
    let folder = child(&root, ".publishing")?;
    let Some(raw) = optional_json(folder.as_ref(), "workspace.json")? else {
        return Ok(Vec::new());
    };
    parse_bindings(&raw, project, anchor.path())
}

fn parse_bindings(
    raw: &Value,
    project: &str,
    path: &std::path::Path,
) -> Result<Vec<Value>, String> {
    if raw["version"] != 1
        || raw["projectId"] != project
        || raw["projectRoot"].as_str().map(std::path::Path::new) != Some(path)
    {
        return Err("比特发布绑定的项目归属无法核对".into());
    }
    let rows = raw["bindings"].as_array().ok_or("比特发布绑定无法读取")?;
    let mut ids = std::collections::HashSet::new();
    let mut profiles = std::collections::HashSet::new();
    let mut accounts = std::collections::HashSet::new();
    let mut result = Vec::new();
    for row in rows {
        if row["channel"] != "bitbrowser" {
            continue;
        }
        let id = row["id"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or("比特绑定编号无效")?;
        let profile = row["connectionId"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or("比特绑定的窗口编号无效")?;
        let account = row["accountId"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or("比特发布账号编号无效")?;
        let enabled = row["enabled"].as_bool().ok_or("比特发布绑定状态无效")?;
        let name = row["name"]
            .as_str()
            .filter(|name| safe_label(name))
            .ok_or("比特发布绑定名称无效")?;
        if row["platform"] != "xiaohongshu"
            || !ids.insert(id)
            || (enabled && (!profiles.insert(profile) || !accounts.insert(account)))
        {
            return Err("比特发布绑定的账号或窗口重复".into());
        }
        result.push(
            json!({"id":id,"name":name,"profileId":profile,"accountId":account,"enabled":enabled}),
        );
    }
    Ok(result)
}

fn original_binding<'a>(bindings: &'a [Value], binding_id: &str) -> Result<&'a Value, String> {
    if !valid_id(binding_id) {
        return Err("原比特发布绑定编号无效".into());
    }
    bindings
        .iter()
        .find(|item| item["id"] == binding_id && item["enabled"] == true)
        .ok_or_else(|| "未找到已启用的原比特发布绑定".into())
}

#[cfg(test)]
#[test]
fn bitbrowser_bindings_require_original_project_root_and_unique_accounts() {
    use std::path::Path;
    let root = Path::new("/fixture");
    let mut data = json!({"version":1,"projectId":"project-a","projectRoot":"/fixture","bindings":[
        {"id":"one","channel":"bitbrowser","platform":"xiaohongshu","connectionId":"original-window","name":"测试号",
            "accountId":"original-account","enabled":true,"extra":"fixture-private"},
        {"id":"two","channel":"yixiaoer","platform":"xiaohongshu","connectionId":"not-for-bitbrowser"}
    ]});
    let entries = parse_bindings(&data, "project-a", root).unwrap();
    assert_eq!(
        original_binding(&entries, "one").unwrap()["profileId"],
        "original-window"
    );
    assert!(original_binding(&entries, "two").is_err());
    assert!(!json!(entries).to_string().contains("fixture-private"));
    assert!(parse_bindings(&data, "different", root).is_err());
    data["bindings"][1] = data["bindings"][0].clone();
    data["bindings"][1]["id"] = json!("another");
    assert!(parse_bindings(&data, "project-a", root).is_err());
}
