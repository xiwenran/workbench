use serde_json::Value;
use std::collections::BTreeSet;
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

static PREVIEW_FILES: LazyLock<BTreeSet<&'static str>> = LazyLock::new(|| {
    let fields = |value: &'static Value, key: &str| value[key].as_array().into_iter().flatten();
    catalogs()
        .iter()
        .flat_map(|tool| fields(tool, "dimensions"))
        .flat_map(|dimension| fields(dimension, "options"))
        .flat_map(|option| {
            std::iter::once(&option["previewUrl"])
                .chain(fields(option, "previewPages").map(|page| &page["url"]))
        })
        .filter_map(Value::as_str)
        .map(|url| {
            let file = url
                .strip_prefix("/workflow-previews/")
                .expect("invalid visual preview path");
            let stem = file
                .strip_suffix(".png")
                .expect("invalid visual preview format");
            assert!(
                !stem.is_empty()
                    && stem
                        .bytes()
                        .all(|byte| byte.is_ascii_lowercase() || byte == b'-')
            );
            file
        })
        .collect()
});

pub fn preview_files() -> &'static BTreeSet<&'static str> {
    &PREVIEW_FILES
}

pub fn preview_file(path: &str) -> Option<&str> {
    let name = path.strip_prefix("/workflow-previews/")?;
    preview_files().contains(name).then_some(name)
}
