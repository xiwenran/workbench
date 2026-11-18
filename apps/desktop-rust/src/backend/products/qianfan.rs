use super::{product_scope, project_directory, settings, Backend};
use serde::Deserialize;
use serde_json::Value;
use std::sync::atomic::Ordering;
mod price;
pub(super) use price::{handle as price_action, Action as PriceAction};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Input {
    pub(super) project_id: String,
    pub(super) product_id: String,
    pub(super) draft: Option<bool>,
    pub(super) expected_seller_id: Option<String>,
}

pub(super) fn read(
    backend: &Backend,
    input: Input,
    active: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let (cwd, root) = project_directory(backend, &input.project_id)?;
    let initial = settings::qianfan_binding(&backend.engine.app_data)?;
    let guard = || {
        active()?;
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭".into());
        }
        product_scope(backend, &input.project_id, &cwd, &root)?;
        if settings::qianfan_binding(&backend.engine.app_data)? != initial {
            return Err("本次读取的比特窗口或店铺配置已变化，请重新核对".into());
        }
        Ok(())
    };
    guard()?;
    let [address, window, shop] = &initial;
    crate::backend::publishing::read_qianfan_product(
        backend,
        address,
        window,
        shop,
        &input.product_id,
        input.draft == Some(true),
        input.expected_seller_id.as_deref(),
        &guard,
    )
}
