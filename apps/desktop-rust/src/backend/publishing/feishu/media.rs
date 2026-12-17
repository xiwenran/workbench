use super::{
    connection, fetch_raw_selected, record, tenant_token, transport, valid_id, valid_text, Backend,
    Platform, Profile, ScanSource, FEISHU,
};
use super::super::media_order::attachment_order;
use serde_json::Value;
use std::{collections::HashMap, fs::File, io::Seek};
use url::Url;

const MAX_SIZE: u64 = 512 * 1024 * 1024;

#[derive(Clone)]
pub(in crate::backend::publishing) struct Attachment {
    pub(in crate::backend::publishing) name: String,
    pub(in crate::backend::publishing) size: u64,
    pub(in crate::backend::publishing) cover: bool,
    token: String,
    extra: Option<String>,
}

pub(in crate::backend::publishing) struct MediaBatch {
    profile: Profile,
    access: String,
    pub(in crate::backend::publishing) source: ScanSource,
    pub(in crate::backend::publishing) assets: HashMap<String, Vec<Attachment>>,
}

impl MediaBatch {
    pub(in crate::backend::publishing) fn write_status_once_with_note(
        &self,
        record_id: &str,
        status: &str,
        note: Option<&str>,
    ) -> Result<(), String> {
        if self.source.records.len() != 1 || self.source.records[0]["recordId"] != record_id {
            return Err("飞书回写目标与原记录不一致".into());
        }
        let url = Url::parse(&format!(
            "{FEISHU}/open-apis/bitable/v1/apps/{}/tables/{}/records/{record_id}",
            self.profile.app_token, self.profile.table_id,
        ))
        .map_err(|_| "飞书回写地址无效")?;
        let field = match self.source.platform {
            Platform::Xiaohongshu => "小红书发布状态",
            Platform::Douyin => "抖音发布状态",
        };
        let mut payload = serde_json::json!({"fields":{(field):status}});
        if let Some(note) = note {
            payload["fields"]["备注"] = note.into();
        }
        let reply = transport::put_status(&url, &self.access, &payload)?;
        super::ensure_success(&reply, "飞书状态回写未获确认")
    }

    pub(in crate::backend::publishing) fn legacy_content_hash(
        &self,
        record_id: &str,
        title: &str,
        description: &str,
    ) -> Result<String, String> {
        let assets = self.assets.get(record_id).ok_or("素材所属飞书记录无效")?;
        Ok(legacy_content_hash(
            title,
            description,
            assets
                .iter()
                .filter(|asset| !asset.cover)
                .map(|asset| asset.token.as_str()),
        ))
    }

    pub(in crate::backend::publishing) fn refresh_records(&mut self) -> Result<(), String> {
        let ids = self
            .source
            .records
            .iter()
            .map(|record| {
                record["recordId"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or("素材所属飞书记录无效")
            })
            .collect::<Result<Vec<_>, _>>()?;
        let mut access = Some(std::mem::take(&mut self.access));
        let rows = fetch_raw_selected(&self.profile, &ids, &transport::post, &mut access)?;
        self.access = access.ok_or("飞书附件连接暂不可用")?;
        self.source.records = rows
            .iter()
            .map(|row| record(row, self.source.platform))
            .collect::<Result<_, _>>()?;
        Ok(())
    }

    pub(in crate::backend::publishing) fn open(
        backend: &Backend,
        platform: Platform,
        ids: &[String],
    ) -> Result<Self, String> {
        if ids.is_empty() || ids.len() > 100 || ids.iter().any(|id| !valid_id(id)) {
            return Err("素材所属飞书记录无效".into());
        }
        let (profile, generation) = connection::resolve(backend, platform)?;
        let mut token = None;
        let records = fetch_raw_selected(&profile, ids, &transport::post, &mut token)?;
        if !connection::unchanged(backend, generation) {
            return Err("飞书连接已变化，请重新准备素材".into());
        }
        let mut assets = HashMap::new();
        let mut projected = Vec::new();
        for row in &records {
            let visible = record(row, platform)?;
            let id = visible["recordId"].as_str().ok_or("素材所属飞书记录无效")?;
            let entries = parse_assets(&row["fields"], &profile.table_id, id)?;
            assets.insert(id.into(), entries);
            projected.push(visible);
        }
        let source = ScanSource {
            platform,
            records: projected,
            base: profile.app_token.clone(),
            table: profile.table_id.clone(),
        };
        Ok(Self {
            profile,
            access: token.ok_or("飞书附件连接暂不可用")?,
            source,
            assets,
        })
    }

    pub(in crate::backend::publishing) fn download(
        &mut self,
        attachment: &Attachment,
        target: &mut File,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<(u64, String), String> {
        download_attachment(&self.profile, &mut self.access, attachment, target, guard)
    }
}

pub(super) fn download_attachment(
    profile: &Profile,
    access: &mut String,
    attachment: &Attachment,
    target: &mut File,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(u64, String), String> {
    let url = asset_url(attachment)?;
    match transport::download_media(&url, access, attachment.size, target, guard) {
        Ok(result) => Ok(result),
        Err(transport::MediaError::Failed(error)) => Err(error),
        Err(transport::MediaError::Unauthorized) => {
            guard()?;
            target
                .set_len(0)
                .and_then(|_| target.rewind())
                .map_err(|_| "无法重新准备附件文件")?;
            *access = tenant_token(profile, &transport::post)?;
            guard()?;
            match transport::download_media(&url, access, attachment.size, target, guard) {
                Ok(result) => Ok(result),
                Err(transport::MediaError::Failed(error)) => Err(error),
                Err(transport::MediaError::Unauthorized) => Err("飞书附件下载授权未通过".into()),
            }
        }
    }
}

fn legacy_content_hash<'a>(
    title: &str,
    description: &str,
    tokens: impl Iterator<Item = &'a str>,
) -> String {
    use sha2::{Digest, Sha256};
    let normalize = |text: &str| {
        text.chars()
            .filter(|ch| !((*ch != '\u{0085}' && ch.is_whitespace()) || *ch == '\u{feff}'))
            .collect::<String>()
    };
    let mut tokens = tokens.collect::<Vec<_>>();
    tokens.sort_unstable();
    let text = format!(
        "{}\n{}\n{}",
        normalize(title),
        normalize(description),
        tokens.join(",")
    );
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn parse_assets(fields: &Value, table: &str, record: &str) -> Result<Vec<Attachment>, String> {
    let mut assets = Vec::new();
    for (key, cover) in [("素材", false), ("视频封面", true)] {
        if fields[key].is_null() {
            continue;
        }
        let raw = fields[key].as_array().ok_or("飞书附件字段格式无效")?;
        let names = raw
            .iter()
            .map(|item| item["name"].as_str().unwrap_or_default())
            .collect::<Vec<_>>();
        for index in attachment_order(&names) {
            assets.push(attachment(&raw[index], cover, table, record)?);
        }
    }
    if !assets.iter().any(|asset| !asset.cover) {
        return Err("这条飞书记录没有正文素材".into());
    }
    Ok(assets)
}

pub(super) fn attachment(
    entry: &Value,
    cover: bool,
    table: &str,
    record: &str,
) -> Result<Attachment, String> {
    let token = entry["file_token"]
        .as_str()
        .filter(|token| valid_id(token))
        .ok_or("飞书附件缺少有效文件标识")?;
    let name = entry["name"]
        .as_str()
        .filter(|name| !name.trim().is_empty() && valid_text(name, 512))
        .ok_or("飞书附件名称无效")?;
    let size = entry["size"]
        .as_u64()
        .filter(|size| (1..=MAX_SIZE).contains(size))
        .ok_or("飞书附件大小无效或超过 512 MiB")?;
    Ok(Attachment {
        name: name.into(),
        size,
        cover,
        token: token.into(),
        extra: read_extra(entry, token, table, record)?,
    })
}

fn asset_url(attachment: &Attachment) -> Result<Url, String> {
    let mut url = Url::parse(&format!(
        "{FEISHU}/open-apis/drive/v1/medias/{}/download",
        attachment.token
    ))
    .map_err(|_| "飞书附件下载地址无效")?;
    if let Some(extra) = &attachment.extra {
        url.query_pairs_mut().append_pair("extra", extra);
    }
    Ok(url)
}

fn read_extra(
    entry: &Value,
    token: &str,
    table: &str,
    record: &str,
) -> Result<Option<String>, String> {
    let origin = Url::parse(FEISHU).map_err(|_| "飞书连接地址无效")?;
    for field in ["url", "tmp_url"] {
        let Some(link) = entry[field].as_str().filter(|link| !link.is_empty()) else {
            continue;
        };
        let parsed = Url::parse(link).map_err(|_| "飞书附件链接无效")?;
        if parsed.origin() != origin.origin()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err("飞书附件链接来源无法核对".into());
        }
        let expected = format!("/open-apis/drive/v1/medias/{token}/download");
        let correct = if field == "url" {
            parsed.path() == expected
        } else {
            parsed.path() == "/open-apis/drive/v1/medias/batch_get_tmp_download_url"
                && parsed
                    .query_pairs()
                    .filter(|(key, _)| key == "file_tokens")
                    .map(|(_, value)| value.into_owned())
                    .eq([token.to_owned()])
        };
        if !correct {
            return Err("飞书附件链接对应关系无效".into());
        }
        let mut values = parsed
            .query_pairs()
            .filter(|(key, _)| key == "extra")
            .map(|(_, value)| value.into_owned());
        let Some(extra) = values.next() else {
            continue;
        };
        if values.next().is_some() || extra.len() > 8192 {
            return Err("飞书附件授权范围无效".into());
        }
        let value: Value = serde_json::from_str(&extra).map_err(|_| "飞书附件授权范围无效")?;
        if !value.as_object().is_some_and(|object| object.len() == 1) {
            return Err("飞书附件授权范围无效".into());
        }
        let permission = value["bitablePerm"]
            .as_object()
            .ok_or("飞书附件授权范围无效")?;
        if permission.get("tableId").and_then(Value::as_str) != Some(table)
            || permission
                .keys()
                .any(|key| !matches!(key.as_str(), "tableId" | "rev" | "attachments"))
        {
            return Err("飞书附件授权对应的数据表已变化".into());
        }
        if let Some(rev) = permission.get("rev") {
            if rev.as_u64().is_none() {
                return Err("飞书附件权限版本无效".into());
            }
        }
        let mut narrowed = serde_json::json!({"bitablePerm":{"tableId":table}});
        if let Some(rev) = permission.get("rev") {
            narrowed["bitablePerm"]["rev"] = rev.clone();
        }
        if let Some(attachments) = permission.get("attachments") {
            let fields = attachments.as_object().ok_or("飞书附件授权字段无效")?;
            let mut found = fields.iter().filter(|(field, records)| {
                valid_id(field)
                    && records
                        .get(record)
                        .and_then(Value::as_array)
                        .is_some_and(|ids| ids.iter().any(|id| id == token))
            });
            let (field, _) = found.next().ok_or("飞书附件授权对应的记录已变化")?;
            if found.next().is_some() {
                return Err("飞书附件授权字段有歧义".into());
            }
            narrowed["bitablePerm"]["attachments"] =
                serde_json::json!({(field):{(record):[token]}});
        }
        if !permission.contains_key("rev") && !permission.contains_key("attachments") {
            return Err("飞书附件授权范围缺少权限版本或记录".into());
        }
        return Ok(Some(narrowed.to_string()));
    }
    Ok(None)
}

#[cfg(test)]
#[test]
fn publishing_materials_narrows_base_permission_and_preserves_original_attachment_order() {
    use serde_json::json;
    let url = |host: &str, table: &str| {
        let mut url = Url::parse(&format!(
            "https://{host}/open-apis/drive/v1/medias/fixture-a/download"
        ))
        .unwrap();
        url.query_pairs_mut().append_pair(
            "extra",
            &json!({"bitablePerm":{
                "tableId":table,"attachments":{"fld-1":{"rec-1":["fixture-a","other-token"]}}
            }})
            .to_string(),
        );
        url.to_string()
    };
    let fields = json!({"素材":[
        {"name":"10.png","file_token":"fixture-a","size":130,"url":url("open.feishu.cn","tbl-1")},
        {"name":"2.png","file_token":"fixture-b","size":120}
    ]});
    let assets = parse_assets(&fields, "tbl-1", "rec-1").unwrap();
    assert_eq!(assets[0].name, "2.png");
    let link = asset_url(&assets[1]).unwrap();
    assert_eq!(link.host_str(), Some("open.feishu.cn"));
    let extra = link
        .query_pairs()
        .find(|(key, _)| key == "extra")
        .unwrap()
        .1;
    assert!(!extra.contains("other-token"));
    assert!(extra.contains("fixture-a"));
    for (host, table) in [("example.org", "tbl-1"), ("open.feishu.cn", "other-table")] {
        let mut wrong = fields.clone();
        wrong["素材"][0]["url"] = json!(url(host, table));
        assert!(parse_assets(&wrong, "tbl-1", "rec-1").is_err());
    }
}

#[cfg(test)]
#[test]
fn publishing_feishu_parse_assets_keeps_cover_ahead_of_numbered_pages_and_respects_boundaries() {
    use serde_json::json;

    let make_fields = |names: &[&str]| {
        let items = names
            .iter()
            .enumerate()
            .map(|(idx, name)| {
                json!({
                    "name": name,
                    "file_token": format!("tok-{idx}"),
                    "size": 100 + idx as u64,
                })
            })
            .collect::<Vec<_>>();
        json!({ "素材": items })
    };

    // 真实线上事故复现：飞书素材首位为 <12hex>_00-cover.jpg，后接 01.jpg~14.jpg
    let a4 = [
        "3cebb7826e8a_00-cover.jpg",
        "3d52db6003fb_01.jpg",
        "a841298726c3_02.jpg",
        "b76543210fed_10.jpg",
        "e034226c5ae8_14.jpg",
    ];
    let parsed = parse_assets(&make_fields(&a4), "tbl-1", "rec-a4").unwrap();
    let names: Vec<_> = parsed.iter().map(|item| item.name.as_str()).collect();
    assert_eq!(names, a4);

    // 即使在飞书字段中顺序被打乱，封面仍排首位
    let shuffled = [a4[2], a4[4], a4[0], a4[1], a4[3]];
    let parsed_shuffled = parse_assets(&make_fields(&shuffled), "tbl-1", "rec-a4-shuffled").unwrap();
    let names_shuffled: Vec<_> = parsed_shuffled.iter().map(|item| item.name.as_str()).collect();
    assert_eq!(names_shuffled, a4);

    // 覆盖常见封面变体
    for cover in [
        "aaaaaaaaaaaa_0.jpg",
        "aaaaaaaaaaaa_00.jpg",
        "aaaaaaaaaaaa_0-cover.png",
        "aaaaaaaaaaaa_00_cover.jpg",
        "aaaaaaaaaaaa_00-封面.jpg",
        "aaaaaaaaaaaa_cover.jpg",
        "aaaaaaaaaaaa_封面.jpg",
    ] {
        let input = [
            "bbbbbbbbbbbb_02.jpg",
            cover,
            "cccccccccccc_01.jpg",
        ];
        let assets = parse_assets(&make_fields(&input), "tbl-1", "rec-cover").unwrap();
        let ordered: Vec<_> = assets.iter().map(|item| item.name.as_str()).collect();
        assert_eq!(
            ordered,
            [cover, "cccccccccccc_01.jpg", "bbbbbbbbbbbb_02.jpg"],
            "feishu parse_assets failed for {cover}"
        );
    }

    // 守住日期前缀、非 0 编号前缀与视频边界
    for boundary in ["20260422-cover.png", "1_cover.png", "00-cover.mp4"] {
        let input = [boundary, "02.jpg", "01.jpg"];
        let assets = parse_assets(&make_fields(&input), "tbl-1", "rec-boundary").unwrap();
        let ordered: Vec<_> = assets.iter().map(|item| item.name.as_str()).collect();
        assert_eq!(
            ordered,
            ["01.jpg", "02.jpg", boundary],
            "boundary file should not preempt 01.jpg: {boundary}"
        );
    }
}
