use serde_json::Value;
use std::sync::LazyLock;

static CATALOGUES: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../packages/core/src/visual-catalogs.json"
    ))
    .expect("invalid bundled visual catalogue")
});

pub fn catalogs() -> &'static [Value] {
    CATALOGUES.as_slice()
}

pub fn find(skill: &str) -> Option<&'static Value> {
    catalogs().iter().find(|item| item["skillName"] == skill)
}
