use super::{
    authorized_post, connection, ensure_success, import_destination, record, tenant_token, text,
    transport, valid_id, Backend, Platform, Profile, PublicationScope, ScanSource, FEISHU,
};
use serde_json::{json, Value};
use std::{
    fs::File,
    io::{Cursor, Read},
    path::PathBuf,
};
use tauri::Url;

const SIMPLE_UPLOAD: u64 = 20 * 1024 * 1024;
const MAX_ASSET: u64 = 512 * 1024 * 1024;

pub(in crate::backend::publishing) struct Writer {
    profile: Profile,
    platform: Platform,
    generation: u64,
    access: String,
    app_data: PathBuf,
}

fn client_token(base: &str, table: &str, fingerprint: &str) -> uuid::Uuid {
    use sha2::{Digest, Sha256};
    let digest =
        Sha256::digest(json!(["workbench-import-v1", base, table, fingerprint]).to_string());
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(bytes)
}

impl Writer {
    pub(in crate::backend::publishing) fn card_filename(&self, id: &str) -> Result<String, String> {
        ScanSource {
            platform: self.platform,
            records: Vec::new(),
            base: self.profile.app_token.clone(),
            table: self.profile.table_id.clone(),
        }
        .approved_card_filename(id)
    }

    pub(in crate::backend::publishing) fn card_target(&self, fingerprint: &str) -> uuid::Uuid {
        client_token(&self.profile.app_token, &self.profile.table_id, fingerprint)
    }

    pub(in crate::backend::publishing) fn scope_hash(&self, id: &str) -> Result<String, String> {
        PublicationScope {
            base_token: self.profile.app_token.clone(),
            table_id: self.profile.table_id.clone(),
            record_id: id.to_owned(),
            platform: self.platform.key().into(),
        }
        .digest()
    }

    pub(in crate::backend::publishing) fn open(
        backend: &Backend,
        platform: Platform,
        expected: &str,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Self, String> {
        guard()?;
        let (profile, generation) = connection::resolve(backend, platform)?;
        if import_destination(&profile, generation) != expected {
            return Err("目标飞书表已变化，请重新预览".into());
        }
        let access = tenant_token(&profile, &transport::post)?;
        guard()?;
        if !connection::unchanged(backend, generation) {
            return Err("飞书连接已变化，请重新预览".into());
        }
        Ok(Self {
            profile,
            platform,
            generation,
            access,
            app_data: backend.engine.app_data.clone(),
        })
    }

    pub(in crate::backend::publishing) fn current(&self, backend: &Backend) -> Result<(), String> {
        if !connection::unchanged(backend, self.generation) {
            return Err("飞书连接已更新，建档已停止".into());
        }
        Ok(())
    }

    fn records_url(&self, suffix: &str) -> Result<Url, String> {
        Url::parse(&format!(
            "{FEISHU}/open-apis/bitable/v1/apps/{}/tables/{}/records{suffix}",
            self.profile.app_token, self.profile.table_id
        ))
        .map_err(|_| "飞书目标表地址无效".into())
    }

    pub(in crate::backend::publishing) fn locate(
        &mut self,
        fingerprint: &str,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Option<Value>, String> {
        let mut url = self.records_url("/search")?;
        url.query_pairs_mut().append_pair("page_size", "2");
        let payload = json!({"automatic_fields":true,"filter":{"conjunction":"and","conditions":[
            {"field_name":"导入指纹","operator":"is","value":[fingerprint]}
        ]}});
        let request = |url: &Url, access: Option<&str>, body: &Value| {
            guard()?;
            let reply = transport::post(url, access, body)?;
            guard()?;
            Ok(reply)
        };
        let mut access = Some(std::mem::take(&mut self.access));
        let reply = authorized_post(&self.profile, &url, &payload, &request, &mut access);
        self.access = access.ok_or("飞书连接凭据不可用")?;
        let reply = reply?;
        ensure_success(&reply, "飞书记录查重未完成")?;
        let data = &reply.data["data"];
        let rows = data["items"].as_array().ok_or("飞书查重响应格式无效")?;
        if data["has_more"] != false || rows.len() > 1 {
            return Err("飞书同平台存在多条同指纹记录，请先核对".into());
        }
        rows.first()
            .map(|row| {
                let field = &row["fields"]["导入指纹"];
                if text(field.get("value").unwrap_or(field)) != fingerprint {
                    return Err("飞书查重返回其他记录，已停止".into());
                }
                let mut snapshot = record(row, self.platform)?;
                snapshot["attachmentTokens"] = row["fields"]["素材"]
                    .as_array()
                    .map(|files| {
                        Value::Array(
                            files
                                .iter()
                                .map(|file| file["file_token"].clone())
                                .collect(),
                        )
                    })
                    .unwrap_or(Value::Null);
                Ok(snapshot)
            })
            .transpose()
    }

    pub(in crate::backend::publishing) fn upload(
        &self,
        file: &mut File,
        size: u64,
        name: &str,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<String, String> {
        if !(1..=MAX_ASSET).contains(&size)
            || !super::valid_text(name, 255)
            || name.chars().any(char::is_control)
            || file.metadata().map_err(|_| "附件快照不可读取")?.len() != size
        {
            return Err("已确认附件的名称或大小无效".into());
        }
        // Preserve the original name while retaining the old attachment-prefix contract.
        let token_name = format!(
            "{}_{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12],
            name
        );
        guard()?;
        if size <= SIMPLE_UPLOAD {
            let fields = [
                ("file_name", token_name),
                ("parent_type", "bitable_file".into()),
                ("parent_node", self.profile.app_token.clone()),
                ("size", size.to_string()),
            ];
            let reply = transport::upload_form(
                &self.app_data,
                "upload_all",
                &self.access,
                &fields,
                file,
                size,
            )?;
            guard()?;
            return file_token(reply);
        }
        let ready = self.drive(
            "upload_prepare",
            &json!({"file_name":token_name,"parent_type":"bitable_file",
            "parent_node":self.profile.app_token,"size":size}),
            guard,
        )?;
        let upload = ready.data["data"]["upload_id"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or("飞书分片会话编号无效")?;
        let block = ready.data["data"]["block_size"]
            .as_u64()
            .filter(|value| (1..=SIMPLE_UPLOAD).contains(value))
            .ok_or("飞书分片大小无效")?;
        let total = size.div_ceil(block);
        if total > 2048 || ready.data["data"]["block_num"].as_u64() != Some(total) {
            return Err("飞书分片数与附件大小不符".into());
        }
        let mut buffer = vec![0; block as usize];
        let mut remaining = size;
        for sequence in 0..total {
            guard()?;
            let count = remaining.min(block) as usize;
            let bytes = &mut buffer[..count];
            file.read_exact(bytes).map_err(|_| "附件快照读取未完成")?;
            let fields = [
                ("upload_id", upload.into()),
                ("seq", sequence.to_string()),
                ("size", count.to_string()),
                ("checksum", adler32(bytes).to_string()),
            ];
            let response = transport::upload_form(
                &self.app_data,
                "upload_part",
                &self.access,
                &fields,
                &mut Cursor::new(bytes),
                count as u64,
            )?;
            ensure_success(&response, "飞书附件分片未获确认")?;
            remaining -= count as u64;
        }
        let finished = self.drive(
            "upload_finish",
            &json!({"upload_id":upload,"block_num":total}),
            guard,
        )?;
        file_token(finished)
    }

    fn drive(
        &self,
        action: &str,
        input: &Value,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<super::Reply, String> {
        guard()?;
        let url = Url::parse(&format!("{FEISHU}/open-apis/drive/v1/medias/{action}"))
            .map_err(|_| "飞书附件地址无效")?;
        let reply = transport::post(&url, Some(&self.access), input)?;
        guard()?;
        ensure_success(&reply, "飞书附件操作未获确认")?;
        Ok(reply)
    }

    pub(in crate::backend::publishing) fn create_once(
        &self,
        fields: &Value,
    ) -> Result<String, String> {
        // Never use authorized_post here: an unobserved response cannot authorize a second write.
        let fingerprint = fields["导入指纹"]
            .as_str()
            .filter(|text| {
                text.len() == 64
                    && text
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
            .ok_or("导入指纹无效")?;
        let mut url = self.records_url("")?;
        let token = client_token(&self.profile.app_token, &self.profile.table_id, fingerprint);
        url.query_pairs_mut()
            .append_pair("client_token", &token.to_string());
        let reply = transport::post(&url, Some(&self.access), &json!({"fields":fields}))?;
        ensure_success(&reply, "飞书建档未获确认")?;
        reply.data["data"]["record"]["record_id"]
            .as_str()
            .filter(|id| valid_id(id))
            .map(str::to_owned)
            .ok_or_else(|| "飞书建档未返回可核实的记录编号".into())
    }
}

fn adler32(bytes: &[u8]) -> u32 {
    let (mut a, mut b) = (1, 0);
    for &byte in bytes {
        a = (a + byte as u32) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}

fn file_token(reply: super::Reply) -> Result<String, String> {
    ensure_success(&reply, "飞书附件未获确认")?;
    reply.data["data"]["file_token"]
        .as_str()
        .filter(|id| valid_id(id))
        .map(str::to_owned)
        .ok_or_else(|| "飞书附件未返回有效编号".into())
}
