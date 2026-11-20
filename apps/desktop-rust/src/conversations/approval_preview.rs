use crate::file_identity::open_read_only;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::Path};

const PREFIX: &str = "确认本次写入？\n";
const FULL: &str = "\n\n完整写入预览由工作台展示。SHA-256：";
const PATCH: &str = "\n\n完整补丁由工作台展示。补丁 SHA-256：";
const LIMIT: usize = 256_000;
const DECLINE: &str = "拒绝本次写入（推荐）";

fn is_write(question: &Value) -> bool {
    question["id"]
        .as_str()
        .is_some_and(|id| id.starts_with("echo_write_"))
}

fn valid_digest(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn complete_question(root: &Path, thread: &str, question: &Value) -> Option<String> {
    let id = question["id"].as_str()?;
    if !valid_digest(id.strip_prefix("echo_write_")?)
        || question["header"] != "写入审批"
        || thread.is_empty()
        || thread.len() > 128
        || !thread
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    let original = question["question"].as_str()?;
    if !original.starts_with(PREFIX) {
        return None;
    }
    let (digest, full) = match (original.rsplit_once(FULL), original.rsplit_once(PATCH)) {
        (Some((_, digest)), None) => (digest, true),
        (None, Some((_, digest))) => (digest, false),
        (None, None) => {
            return (!original.contains("完整写入预览由工作台展示。")
                && !original.contains("完整补丁由工作台展示。")
                && original.encode_utf16().count() <= LIMIT)
                .then(|| original.to_owned())
        }
        _ => return None,
    };
    if !valid_digest(digest) {
        return None;
    }
    let parent = root.join("echo-write-previews").join(thread);
    if dunce::canonicalize(&parent).ok()? != parent {
        return None;
    }
    let path = parent.join(format!("{id}.{}", if full { "preview" } else { "patch" }));
    if !fs::symlink_metadata(&path).ok()?.is_file() || dunce::canonicalize(&path).ok()? != path {
        return None;
    }
    let file = open_read_only(&path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > (LIMIT * 3) as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(meta.len() + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 != meta.len() || format!("{:x}", Sha256::digest(&bytes)) != digest {
        return None;
    }
    let preview = String::from_utf8(bytes).ok()?;
    if preview.encode_utf16().count() > LIMIT {
        return None;
    }
    if full {
        preview.starts_with(PREFIX).then_some(preview)
    } else {
        Some(format!("{original}\n\n{preview}"))
    }
}

pub fn hydrate(root: &Path, raw: &Value, projected: &mut Value) {
    let (Some(thread), Some(source), Some(target)) = (
        raw["threadId"].as_str(),
        raw["questions"].as_array(),
        projected["questions"].as_array_mut(),
    ) else {
        return;
    };
    for (question, visible) in source.iter().zip(target) {
        if !is_write(question) || !visible.is_object() {
            continue;
        }
        if let Some(text) = complete_question(root, thread, question) {
            visible["question"] = text.into();
        } else {
            visible["question"] = "完整写入预览不可读取或校验未通过。可以拒绝本次写入。".into();
            if let Some(options) = visible["options"].as_array_mut() {
                options.retain(|option| option["label"] == DECLINE);
            }
            visible["isOther"] = false.into();
        }
    }
}

pub fn validate_reply(
    root: &Path,
    thread: &str,
    params: &Value,
    reply: &Value,
) -> Result<(), &'static str> {
    for question in params["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|question| is_write(question))
    {
        let id = question["id"].as_str().expect("write question id");
        let answers = reply["answers"][id]["answers"].as_array();
        let declined = answers.is_some_and(|answers| answers.len() == 1 && answers[0] == DECLINE);
        if !declined && complete_question(root, thread, question).is_none() {
            return Err("完整写入预览校验未通过，无法批准本次写入");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conversations::events::{snapshot_request, Journal};
    use serde_json::json;
    use tokio::sync::broadcast;

    #[tokio::test]
    async fn full_preview_is_delivered_live_and_rechecked_on_reply() {
        let directory = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(directory.path()).unwrap();
        let thread = "fixture-thread";
        let id = format!("echo_write_{}", "a".repeat(64));
        let complete = format!(
            "{PREFIX}写入 /fixture/readme.md\n\n{}\n结尾标记",
            "补丁内容".repeat(20_000)
        );
        let digest = format!("{:x}", Sha256::digest(complete.as_bytes()));
        let params = json!({"threadId":thread,"questions":[{"id":id,"header":"写入审批",
            "question":format!("{PREFIX}本次涉及 1 个写入目标。{FULL}{digest}"),
            "options":[{"label":DECLINE},{"label":"批准本次写入"}]}]});
        let mut approve = json!({"answers":{}});
        approve["answers"][&id] = json!({"answers":["批准本次写入"]});
        assert!(validate_reply(&root, thread, &params, &approve).is_err());
        let parent = root.join("echo-write-previews").join(thread);
        fs::create_dir_all(&parent).unwrap();
        let path = parent.join(format!("{id}.preview"));
        fs::write(&path, &complete).unwrap();
        assert!(validate_reply(&root, thread, &params, &approve).is_ok());
        assert!(validate_reply(&root, "another-thread", &params, &approve).is_err());
        let method = "item/tool/requestUserInput";
        let snapshot = snapshot_request(&root, "request", "nonce", method, &params).unwrap();
        assert_eq!(snapshot["params"]["questions"][0]["question"], complete);

        let (sender, _) = broadcast::channel(8);
        let mut journal = Journal::default();
        let mut stream = journal.subscription(
            thread,
            "epoch",
            None,
            false,
            vec![],
            sender.subscribe(),
            Some(root.clone()),
        );
        let _ = stream.next().await.unwrap();
        let mut event = json!({"method": method,"requestId":"request","connectionNonce":"nonce","params":params});
        journal.record(&mut event, "epoch");
        sender.send(event).unwrap();
        let frame = stream.next().await.unwrap();
        assert!(frame.contains("结尾标记"));
        assert!(!frame.contains("完整写入预览由工作台展示"));

        fs::write(&path, complete.replace("结尾标记", "校验失败")).unwrap();
        let snapshot = snapshot_request(&root, "request", "nonce", method, &params).unwrap();
        assert_eq!(
            snapshot["params"]["questions"][0]["options"],
            json!([{"label":DECLINE}])
        );
        assert!(validate_reply(&root, thread, &params, &approve).is_err());
        approve["answers"][&id] = json!({"answers":[DECLINE]});
        assert!(validate_reply(&root, thread, &params, &approve).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_matching_content_through_a_symbolic_link() {
        let directory = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(directory.path()).unwrap();
        let id = format!("echo_write_{}", "b".repeat(64));
        let patch = "*** Begin Patch\n*** End Patch";
        let digest = format!("{:x}", Sha256::digest(patch.as_bytes()));
        let question = json!({"id":id,"header":"写入审批","question":format!("{PREFIX}修改目标{PATCH}{digest}")});
        let outside = root.join("other.patch");
        let parent = root.join("echo-write-previews/thread");
        fs::create_dir_all(&parent).unwrap();
        fs::write(&outside, patch).unwrap();
        std::os::unix::fs::symlink(outside, parent.join(format!("{id}.patch"))).unwrap();
        assert!(complete_question(&root, "thread", &question).is_none());
    }
}
