use super::*;
use std::collections::HashSet;

const BAD_SHOT: Failure = (StatusCode::BAD_REQUEST, "分镜格式、编号或素材归属无效");
const BAD_LAYOUT: Failure = (StatusCode::BAD_REQUEST, "分镜画面结构或时间范围无效");

pub(super) fn replace(saved: &mut Value, input: &Value) -> Result<(), Failure> {
    let input = input
        .as_array()
        .filter(|entries| entries.len() <= 500)
        .ok_or(BAD_SHOT)?;
    let assets: HashSet<&str> = saved["assets"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .filter(|asset| asset["kind"] == "image")
        .filter_map(|asset| asset["id"].as_str())
        .collect();
    let known = |value: &Value| value.as_str().is_some_and(|id| assets.contains(id));
    let mut seen = HashSet::new();
    let mut output = Vec::with_capacity(input.len());
    for shot in input {
        let id = shot["id"]
            .as_str()
            .filter(|id| is_thread_id(id) && seen.insert(*id))
            .ok_or(BAD_SHOT)?;
        let mut row = json!({"id":id,
            "narration": checked_text(&shot["narration"], 5000, false)?,
            "imagePrompt": checked_text(&shot["imagePrompt"], 5000, false)?
        });
        if let Some(title) = shot.get("title") {
            row["title"] = json!(checked_text(title, 20, true)?);
        }
        if let Some(seconds) = shot.get("seconds") {
            if !seconds
                .as_f64()
                .is_some_and(|value| value > 0.0 && value <= 600.0)
            {
                return Err(BAD_LAYOUT);
            }
            row["seconds"] = seconds.clone();
        }
        for key in ["imageAssetId", "drawingContextAssetId"] {
            if let Some(asset) = shot.get(key) {
                if !known(asset) {
                    return Err(BAD_SHOT);
                }
                row[key] = asset.clone();
            }
        }
        visual_fields(shot, &mut row, known)?;
        if let Some(old) = saved["shots"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|previous| previous["id"] == id)
        {
            if old["imageAssetId"] == row["imageAssetId"] {
                for (key, fields) in [
                    (
                        "drawingImageSha256",
                        &[
                            "drawingParts",
                            "drawingFrame",
                            "drawingSourceRect",
                            "drawingSourcePolygon",
                        ][..],
                    ),
                    ("characterImageSha256", &["characterLayers"][..]),
                ] {
                    if let Some(digest) = old
                        .get(key)
                        .filter(|_| fields.iter().all(|field| old[*field] == row[*field]))
                    {
                        row[key] = digest.clone();
                    }
                }
            }
        }
        output.push(row);
    }
    if let Some(sha) = saved["audioScriptSha256"].as_str() {
        let script: Vec<_> = output.iter().map(|row| &row["narration"]).collect();
        let bytes = serde_json::to_vec(&script).map_err(|_| WRITE_FAILED)?;
        if format!("{:x}", Sha256::digest(bytes)) != sha {
            let record = saved.as_object_mut().ok_or(INVALID)?;
            record.remove("audioAssetId");
            record.remove("audioScriptSha256");
            saved["captions"] = json!([]);
            for row in &mut output {
                row.as_object_mut().ok_or(INVALID)?.remove("seconds");
            }
        }
    }
    verify_timeline(saved, &output)?;
    saved["shots"] = Value::Array(output);
    Ok(())
}

pub(super) fn verify_timeline(saved: &Value, shots: &[Value]) -> Result<(), Failure> {
    let total = shots.iter().filter_map(|row| row["seconds"].as_f64()).sum();
    if uploads::verify_timing(saved, total).is_err() {
        return Err((
            StatusCode::BAD_REQUEST,
            "分镜总时长未覆盖已保存的手绘场景或标注",
        ));
    }
    verify_pen_timing(saved, shots)
}

pub(super) fn update_notebook(saved: &mut Value, input: &Value) -> Result<bool, Failure> {
    let mut changed = false;
    for (field, validate) in [
        (
            "drawingActions",
            drawing_actions as fn(&Value, &Value) -> Result<Value, Failure>,
        ),
        ("drawingOverlays", drawing_overlays),
    ] {
        if let Some(value) = input.get(field) {
            if saved["template"] != "handdraw" {
                return Err(BAD_LAYOUT);
            }
            saved[field] = validate(value, &saved["assets"])?;
            changed = true;
        }
    }
    Ok(changed)
}

fn registered_asset(assets: &Value, id: &Value, kind: &str) -> bool {
    id.as_str().is_some_and(|id| {
        assets
            .as_array()
            .into_iter()
            .flatten()
            .any(|asset| asset["id"] == id && asset["kind"] == kind)
    })
}

fn drawing_actions(input: &Value, assets: &Value) -> Result<Value, Failure> {
    let entries = input
        .as_array()
        .filter(|rows| rows.len() <= 100)
        .ok_or(BAD_LAYOUT)?;
    let mut previous_end = 0.0;
    let mut ids = HashSet::new();
    let mut rows = Vec::with_capacity(entries.len());
    for action in entries {
        let id = checked_text(&action["id"], 200, false)?;
        if !ids.insert(id) || !registered_asset(assets, &action["assetId"], "image") {
            return Err(BAD_LAYOUT);
        }
        let [Some(start), Some(end), Some(scene_end)] =
            ["start", "end", "sceneEnd"].map(|name| action[name].as_f64())
        else {
            return Err(BAD_LAYOUT);
        };
        if start < previous_end || end <= start || scene_end < end {
            return Err(BAD_LAYOUT);
        }
        previous_end = end;
        let mut row = json!({"id":id,"assetId":action["assetId"],"start":start,"end":end,"sceneEnd":scene_end});
        // The existing shot validator owns the drawing frame, crop, outline and polygons.
        let geometry = Value::Object(
            action
                .as_object()
                .ok_or(BAD_LAYOUT)?
                .iter()
                .filter(|(name, _)| {
                    matches!(
                        name.as_str(),
                        "drawingFrame"
                            | "drawingParts"
                            | "drawingSourceRect"
                            | "drawingSourcePolygon"
                    )
                })
                .map(|(name, value)| (name.clone(), value.clone()))
                .collect(),
        );
        visual_fields(&geometry, &mut row, |_| false)?;
        if !row["drawingFrame"].is_object() || !row["drawingParts"].is_array() {
            return Err(BAD_LAYOUT);
        }
        if let Some(title) = action.get("title") {
            row["title"] = json!(checked_text(title, 20, true)?);
        }
        if let Some(asset) = action.get("outlineAssetId") {
            if !registered_asset(assets, asset, "image") {
                return Err(BAD_LAYOUT);
            }
            row["outlineAssetId"] = asset.clone();
        }
        for (field, min, max) in [
            ("drawingSpeed", 0.25, 4.0),
            ("drawingPlaybackRate", 1.0, 8.0),
        ] {
            if let Some(value) = action.get(field) {
                if !in_range(value, min, max) {
                    return Err(BAD_LAYOUT);
                }
                row[field] = value.clone();
            }
        }
        if action.get("settleFrame").is_some() || action.get("settleEnd").is_some() {
            notebook_frame(&action["settleFrame"], 0.82)?;
            if !action["settleEnd"]
                .as_f64()
                .is_some_and(|time| time > end && time <= scene_end)
            {
                return Err(BAD_LAYOUT);
            }
            row["settleFrame"] = action["settleFrame"].clone();
            row["settleEnd"] = action["settleEnd"].clone();
        }
        rows.push(row);
    }
    Ok(json!(rows))
}

fn notebook_frame(frame: &Value, bottom: f64) -> Result<(), Failure> {
    check_rect(frame, bottom)?;
    if !in_range(&frame["w"], 0.001, 1.0)
        || !in_range(&frame["h"], 0.001, bottom)
        || frame["x"].as_f64().ok_or(BAD_LAYOUT)? + frame["w"].as_f64().ok_or(BAD_LAYOUT)? > 1.0
    {
        return Err(BAD_LAYOUT);
    }
    Ok(())
}

fn drawing_overlays(input: &Value, assets: &Value) -> Result<Value, Failure> {
    let entries = input
        .as_array()
        .filter(|rows| rows.len() <= 100)
        .ok_or(BAD_LAYOUT)?;
    let mut ids = HashSet::new();
    let mut rows = Vec::with_capacity(entries.len());
    for layer in entries {
        let id = layer["id"]
            .as_str()
            .filter(|id| {
                (1..=80).contains(&id.len())
                    && id
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
                    && ids.insert(*id)
            })
            .ok_or(BAD_LAYOUT)?;
        let [Some(start), Some(draw_end), Some(end)] =
            ["start", "drawEnd", "end"].map(|name| layer[name].as_f64())
        else {
            return Err(BAD_LAYOUT);
        };
        if start < 0.0 || draw_end < start + 0.01 || end < draw_end {
            return Err(BAD_LAYOUT);
        }
        notebook_frame(&layer["frame"], 0.82)?;
        let kind = layer["kind"].as_str().ok_or(BAD_LAYOUT)?;
        let mut row = json!({"id":id,"kind":kind,"start":start,"drawEnd":draw_end,"end":end,"frame":layer["frame"]});
        if let Some(color) = layer.get("color") {
            if !color
                .as_str()
                .and_then(|text| text.strip_prefix('#'))
                .is_some_and(|hex| {
                    hex.len() == 6 && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
                })
            {
                return Err(BAD_LAYOUT);
            }
            row["color"] = color.clone();
        }
        match kind {
            "handwriting" => {
                let text = layer["text"]
                    .as_str()
                    .filter(|text| {
                        !text.trim().is_empty()
                            && text.encode_utf16().count() <= 40
                            && !text.bytes().any(|byte| byte < 32)
                    })
                    .ok_or(BAD_LAYOUT)?;
                let size = layer
                    .get("size")
                    .map_or(Some(38.0), Value::as_f64)
                    .ok_or(BAD_LAYOUT)?;
                if !(18.0..=80.0).contains(&size) {
                    return Err(BAD_LAYOUT);
                }
                row["text"] = json!(text);
                row["size"] = json!(size);
            }
            "image" | "waveform" => {
                let asset_kind = if kind == "image" { "image" } else { "audio" };
                if !registered_asset(assets, &layer["assetId"], asset_kind) {
                    return Err(BAD_LAYOUT);
                }
                row["assetId"] = layer["assetId"].clone();
                if let Some(crop) = layer.get("crop").filter(|_| kind == "image") {
                    notebook_frame(crop, 1.0)?;
                    row["crop"] = crop.clone();
                }
            }
            "stroke" => {
                let width = layer
                    .get("lineWidth")
                    .map_or(Some(3.0), Value::as_f64)
                    .ok_or(BAD_LAYOUT)?;
                if !(1.0..=12.0).contains(&width) || !points(&layer["points"], 2, 200, 0.0, 1.0) {
                    return Err(BAD_LAYOUT);
                }
                row["points"] = layer["points"].clone();
                row["lineWidth"] = json!(width);
            }
            _ => return Err(BAD_LAYOUT),
        }
        rows.push(row);
    }
    Ok(json!(rows))
}

fn checked_text(value: &Value, limit: usize, empty: bool) -> Result<&str, Failure> {
    value
        .as_str()
        .filter(|text| text.encode_utf16().count() <= limit)
        .map(str::trim)
        .filter(|text| empty || !text.is_empty())
        .ok_or(BAD_SHOT)
}

fn visual_fields(
    source: &Value,
    row: &mut Value,
    registered: impl Fn(&Value) -> bool,
) -> Result<(), Failure> {
    for key in ["drawingFrame", "drawingSourceRect", "drawingContextRect"] {
        if let Some(frame) = source.get(key) {
            check_rect(
                frame,
                if key == "drawingFrame" {
                    0.82
                } else {
                    1.000001
                },
            )?;
            row[key] = frame.clone();
        }
    }
    if source.get("drawingContextAssetId").is_some() && source.get("drawingContextRect").is_none() {
        return Err(BAD_LAYOUT);
    }
    if let Some(outline) = source.get("drawingSourcePolygon") {
        if source.get("drawingSourceRect").is_none() || !points(outline, 3, 100, 0.0, 1.0) {
            return Err(BAD_LAYOUT);
        }
        row["drawingSourcePolygon"] = outline.clone();
    }
    if let Some(parts) = source.get("drawingParts") {
        let parts = parts
            .as_array()
            .filter(|parts| (1..=50).contains(&parts.len()))
            .ok_or(BAD_LAYOUT)?;
        for part in parts {
            checked_text(&part["id"], 80, false)?;
            if !points(&part["polygon"], 3, 100, 0.0, 1.0) {
                return Err(BAD_LAYOUT);
            }
        }
        row["drawingParts"] = json!(parts);
    }
    if let Some(material) = source.get("material") {
        material_fields(material, &registered)?;
        row["material"] = material.clone();
    }
    if let Some(layers) = source.get("characterLayers") {
        let layers = layers
            .as_array()
            .filter(|layers| (1..=100).contains(&layers.len()))
            .ok_or(BAD_LAYOUT)?;
        for layer in layers {
            character_layer(layer, row["seconds"].as_f64(), &registered)?;
        }
        row["characterLayers"] = json!(layers);
    }
    Ok(())
}

fn check_rect(value: &Value, bottom: f64) -> Result<(), Failure> {
    let [Some(x), Some(y), Some(w), Some(h)] = ["x", "y", "w", "h"].map(|key| value[key].as_f64())
    else {
        return Err(BAD_LAYOUT);
    };
    let right = if bottom < 1.0 { 1.000001 } else { bottom };
    if x >= 0.0 && y >= 0.0 && w > 0.0 && h > 0.0 && x + w <= right && y + h <= bottom {
        Ok(())
    } else {
        Err(BAD_LAYOUT)
    }
}

fn points(value: &Value, count: usize, cap: usize, min: f64, max: f64) -> bool {
    value.as_array().is_some_and(|points| {
        (count..=cap).contains(&points.len())
            && points.iter().all(|point| {
                point.as_array().is_some_and(|point| {
                    point.len() == 2
                        && point
                            .iter()
                            .all(|coordinate| in_range(coordinate, min, max))
                })
            })
    })
}

fn in_range(value: &Value, min: f64, max: f64) -> bool {
    value
        .as_f64()
        .is_some_and(|value| (min..=max).contains(&value))
}

fn material_fields(value: &Value, registered: &impl Fn(&Value) -> bool) -> Result<(), Failure> {
    if !matches!(
        value["layout"].as_str(),
        Some("hero" | "wave" | "media" | "focus" | "compare" | "quote")
    ) || value
        .get("theme")
        .is_some_and(|theme| !matches!(theme.as_str(), Some("dark" | "light")))
        || value
            .get("body")
            .is_some_and(|body| checked_text(body, 500, true).is_err())
        || value
            .get("compareAssetId")
            .is_some_and(|asset| !registered(asset))
    {
        return Err(BAD_LAYOUT);
    }
    if let Some(focus) = value.get("focus") {
        check_rect(focus, 1.0)?;
    } else if value["layout"] == "focus" {
        return Err(BAD_LAYOUT);
    }
    if let Some(transition) = value.get("transition") {
        match transition["type"].as_str() {
            Some("cut") if transition["duration"].as_f64() == Some(0.0) => {}
            Some("dissolve" | "wipe" | "zoom" | "iris")
                if transition["duration"]
                    .as_f64()
                    .is_some_and(|time| time > 0.0 && time <= 2.0) => {}
            _ => return Err(BAD_LAYOUT),
        }
    }
    Ok(())
}

fn character_layer(
    value: &Value,
    duration: Option<f64>,
    registered: &impl Fn(&Value) -> bool,
) -> Result<(), Failure> {
    let layer = value.as_object().ok_or(BAD_LAYOUT)?;
    for name in ["x", "y", "w"] {
        if !layer.contains_key(name) {
            return Err(BAD_LAYOUT);
        }
    }
    for name in [
        "x",
        "y",
        "w",
        "h",
        "size",
        "from",
        "to",
        "lineWidth",
        "angle",
        "alpha",
        "progress",
    ] {
        if let Some(number) = layer.get(name) {
            check_layer_number(name, number)?;
        }
    }
    if let Some(color) = layer.get("color") {
        if !color
            .as_str()
            .and_then(|text| text.strip_prefix('#'))
            .is_some_and(|hex| hex.len() == 6 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
        {
            return Err(BAD_LAYOUT);
        }
    }
    if layer.get("bold").is_some_and(|bold| !bold.is_boolean()) {
        return Err(BAD_LAYOUT);
    }
    match value["type"].as_str() {
        Some("image") if value["assetId"] == "shot" || registered(&value["assetId"]) => {
            if let Some(crop) = value.get("crop") {
                check_rect(crop, 1.000001)?;
            }
        }
        Some("text") => {
            checked_text(&value["text"], 100, false)?;
        }
        Some("line") if points(&value["points"], 2, 1000, -10000.0, 10000.0) => {}
        Some("arrow" | "underline") => {}
        _ => return Err(BAD_LAYOUT),
    }
    if let Some(duration) = duration {
        let from = value["from"].as_f64().unwrap_or(0.0);
        let to = value["to"].as_f64().unwrap_or(duration);
        if from > to || to > duration {
            return Err(BAD_LAYOUT);
        }
    }
    if let Some(keys) = value.get("keys") {
        let keys = keys
            .as_array()
            .filter(|keys| keys.len() <= 100)
            .ok_or(BAD_LAYOUT)?;
        let mut previous = -1.0;
        for key in keys {
            let time = key["t"]
                .as_f64()
                .filter(|time| {
                    *time > previous && *time >= 0.0 && *time <= duration.unwrap_or(600.0)
                })
                .ok_or(BAD_LAYOUT)?;
            for (name, number) in key.as_object().ok_or(BAD_LAYOUT)? {
                if name == "t" {
                    continue;
                }
                if !["x", "y", "w", "angle", "alpha", "progress"].contains(&name.as_str()) {
                    return Err(BAD_LAYOUT);
                }
                check_layer_number(name, number)?;
            }
            previous = time;
        }
    }
    Ok(())
}

fn check_layer_number(name: &str, number: &Value) -> Result<(), Failure> {
    let number = number
        .as_f64()
        .filter(|number| number.abs() <= 10000.0)
        .ok_or(BAD_LAYOUT)?;
    let valid = match name {
        "w" | "h" | "size" | "lineWidth" => number > 0.0,
        "from" | "to" => number >= 0.0,
        "alpha" | "progress" => (0.0..=1.0).contains(&number),
        _ => true,
    };
    valid.then_some(()).ok_or(BAD_LAYOUT)
}

fn verify_pen_timing(saved: &Value, shots: &[Value]) -> Result<(), Failure> {
    let overlays = saved["drawingOverlays"]
        .as_array()
        .filter(|items| !items.is_empty());
    let Some(overlays) = overlays else {
        return Ok(());
    };
    let timeout = |row: &Value, key: &str| {
        row[key]
            .as_f64()
            .filter(|time| *time >= 0.0)
            .ok_or(BAD_LAYOUT)
    };
    let mut spans = Vec::new();
    if let Some(actions) = saved["drawingActions"]
        .as_array()
        .filter(|items| !items.is_empty())
    {
        for action in actions {
            spans.push((timeout(action, "start")?, timeout(action, "end")?));
        }
    } else {
        let mut cursor = 0.0;
        for shot in shots {
            let duration = shot["seconds"].as_f64().unwrap_or(0.0);
            spans.push((cursor, cursor + duration * 0.7));
            cursor += duration;
        }
    }
    for overlay in overlays {
        if matches!(overlay["kind"].as_str(), Some("handwriting" | "stroke")) {
            spans.push((timeout(overlay, "start")?, timeout(overlay, "drawEnd")?));
        }
    }
    spans.sort_by(|a, b| a.0.total_cmp(&b.0));
    if spans.windows(2).any(|pair| pair[1].0 < pair[0].1 - 1e-6) {
        return Err((StatusCode::BAD_REQUEST, "持笔动作时间重叠"));
    }
    Ok(())
}
