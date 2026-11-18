use super::{product_scope, project_directory, settings, Backend};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::atomic::Ordering;
mod price;
pub(super) use price::{handle as price_action, Action as PriceAction};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub(crate) enum SkuValue {
    Price(u64),
    Name(String),
    Delivery { link: String, content: String },
}

impl SkuValue {
    pub(crate) fn kind(&self) -> &'static str {
        match self {
            Self::Price(_) => "price",
            Self::Name(_) => "name",
            Self::Delivery { .. } => "delivery",
        }
    }

    pub(crate) fn in_row(&self, row: &Value) -> Option<Self> {
        match self {
            Self::Price(_) => Some(Self::Price(row["priceFen"].as_u64()?)),
            Self::Name(_) => Some(Self::Name(row["name"].as_str()?.into())),
            Self::Delivery { .. } => Some(Self::Delivery {
                link: row["deliveryLink"].as_str().unwrap_or_default().into(),
                content: row["deliveryContent"].as_str().unwrap_or_default().into(),
            }),
        }
    }

    pub(crate) fn apply(&self, row: &mut Value) {
        match self {
            Self::Price(cents) => row["priceFen"] = (*cents).into(),
            Self::Name(name) => row["name"] = name.clone().into(),
            Self::Delivery { link, content } => {
                row["deliveryLink"] = link.clone().into();
                row["deliveryContent"] = content.clone().into();
            }
        }
    }
}

pub(crate) fn compatible_sku_snapshot(expected: &Value, actual: &Value) -> bool {
    if expected == actual {
        return true;
    }
    let (Some(expected), Some(actual)) = (expected.as_object(), actual.as_object()) else {
        return false;
    };
    let added = ["nonEditableFingerprint", "skuFieldFingerprints"];
    added
        .iter()
        .all(|key| !expected.contains_key(*key) && actual.contains_key(*key))
        && actual.len() == expected.len() + added.len()
        && expected
            .iter()
            .all(|(key, value)| actual.get(key) == Some(value))
}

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
