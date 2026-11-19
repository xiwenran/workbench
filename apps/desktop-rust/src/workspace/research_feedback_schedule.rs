use super::{
    accounts, apply_import, change, read, validate, Prepared, SourceAccount, Store, Workspace,
};
use serde_json::{json, Value};
use std::error::Error;
use time::{format_description::well_known::Rfc3339, Duration, OffsetDateTime};

pub(crate) struct Claim {
    pub(crate) account: SourceAccount,
    pub(crate) mapping: Value,
    pub(crate) binding_key: Option<String>,
    run_id: String,
    scheduled: bool,
}

fn plans(state: &mut Value) -> Result<&mut Vec<Value>, Box<dyn Error>> {
    state
        .get_mut("collectionPlans")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "请先取数并确认字段，再设置回收计划".into())
}

fn plan<'a>(state: &'a mut Value, account: &str) -> Result<&'a mut Value, Box<dyn Error>> {
    plans(state)?
        .iter_mut()
        .find(|plan| plan["accountId"] == account)
        .ok_or_else(|| "请先取数并确认字段".into())
}

fn binding_key(plan: &Value) -> Result<Option<&str>, &'static str> {
    match plan.get("source").map(Value::as_str) {
        None | Some(Some("yixiaoer")) => Ok(None),
        Some(Some("bitbrowser")) => plan["bindingKey"]
            .as_str()
            .filter(|key| !key.trim().is_empty())
            .map(Some)
            .ok_or("比特回收缺少已确认的账号绑定"),
        _ => Err("回收来源无法识别"),
    }
}

fn interval(plan: &Value) -> Result<i64, Box<dyn Error>> {
    plan["intervalHours"]
        .as_i64()
        .filter(|hours| matches!(hours, 6 | 12 | 24))
        .ok_or_else(|| "请选择 6、12 或 24 小时".into())
}

fn format(time: OffsetDateTime) -> Result<String, Box<dyn Error>> {
    Ok(time.format(&Rfc3339)?)
}

fn next(now: OffsetDateTime, hours: i64, enabled: bool) -> Result<Value, Box<dyn Error>> {
    if enabled {
        Ok(json!(format(
            now.checked_add(Duration::hours(hours))
                .ok_or("下一次回收时间无效")?
        )?))
    } else {
        Ok(Value::Null)
    }
}

pub(crate) fn set(
    workspace: &Workspace,
    project: &str,
    id: &str,
    enabled: bool,
    hours: i64,
    now: OffsetDateTime,
) -> Result<Value, Box<dyn Error>> {
    if !matches!(hours, 6 | 12 | 24) {
        return Err("请选择 6、12 或 24 小时".into());
    }
    change(workspace, project, false, |state, _| {
        let current = plan(state, id)?;
        if enabled {
            binding_key(current)?;
        }
        current["enabled"] = json!(enabled);
        current["intervalHours"] = json!(hours);
        current["nextRunAt"] = next(now, hours, enabled)?;
        current["state"] = json!("idle");
        current["message"] = json!(if enabled {
            "工作台运行时按设置间隔回收。"
        } else {
            "定时回收已关闭。"
        });
        if let Some(object) = current.as_object_mut() {
            object.remove("runId");
        }
        Ok((current.clone(), true))
    })
}

pub(crate) fn due(
    workspace: &Workspace,
    project: &str,
    now: OffsetDateTime,
) -> Result<Vec<String>, Box<dyn Error>> {
    let _guard = workspace
        .settings_guard
        .lock()
        .map_err(|_| "运营反馈计划暂不可读取")?;
    if workspace.feedback_directory_inode(project)?.is_none() {
        return Ok(Vec::new());
    }
    let store = Store::open(workspace, project, false)?;
    let Some(state) = read(&store.dir)? else {
        return Ok(Vec::new());
    };
    validate(&state)?;
    let result = state["collectionPlans"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|plan| ready(plan, now))
        .filter_map(|plan| plan["accountId"].as_str().map(str::to_owned))
        .collect();
    store.check(workspace, project)?;
    Ok(result)
}

fn ready(plan: &Value, now: OffsetDateTime) -> bool {
    binding_key(plan).is_ok()
        && plan["enabled"] == true
        && super::super::timestamp(&plan["nextRunAt"]).is_some_and(|at| at <= now)
}

pub(crate) fn claim(
    workspace: &Workspace,
    project: &str,
    id: &str,
    scheduled: bool,
    now: OffsetDateTime,
) -> Result<Claim, Box<dyn Error>> {
    let mut claimed = None;
    change(workspace, project, false, |state, store| {
        let owner = accounts(state)?
            .iter()
            .find(|owner| owner["id"] == id)
            .ok_or("账号不属于当前项目")?;
        let account = SourceAccount::from_owner(owner, store)?;
        if !matches!(account.platform.as_str(), "xhs" | "douyin") {
            return Err("当前账号平台不支持自动回收".into());
        }
        let current = plan(state, id)?;
        let binding_key = binding_key(current)?.map(str::to_owned);
        if binding_key.is_some() && account.platform != "xhs" {
            return Err("比特回收仅支持已绑定的小红书账号".into());
        }
        if scheduled && !ready(current, now) {
            return Err("回收计划尚未到期或已经关闭".into());
        }
        if current["state"] == "running"
            && super::super::timestamp(&current["lastAttemptAt"])
                .is_some_and(|attempt| (now - attempt) < Duration::minutes(6))
        {
            return Err("该账号正在回收，请稍后再查看".into());
        }
        let mapping = current["mapping"]
            .as_object()
            .filter(|map| !map.is_empty())
            .map(|map| Value::Object(map.clone()))
            .ok_or("请先确认回收字段")?;
        let run_id = uuid::Uuid::new_v4().to_string();
        current["runId"] = json!(run_id);
        current["state"] = json!("running");
        current["lastAttemptAt"] = json!(format(now)?);
        current["nextRunAt"] = next(now, interval(current)?, current["enabled"] == true)?;
        current["message"] = json!(if binding_key.is_some() {
            "正在读取比特作品数据。"
        } else {
            "正在读取蚁小二作品数据。"
        });
        claimed = Some(Claim {
            account,
            mapping,
            binding_key,
            run_id,
            scheduled,
        });
        Ok((Value::Null, true))
    })?;
    claimed.ok_or_else(|| "未取得运营反馈回收凭据".into())
}

fn matches(current: &Value, claim: &Claim) -> bool {
    current["runId"] == claim.run_id
        && current["state"] == "running"
        && binding_key(current) == Ok(claim.binding_key.as_deref())
        && current["mapping"] == claim.mapping
        && (!claim.scheduled || current["enabled"] == true)
}

pub(crate) fn finish(
    workspace: &Workspace,
    project: &str,
    claim: &Claim,
    prepared: Option<&Prepared>,
    observed: &str,
    coverage: &str,
) -> Result<Value, Box<dyn Error>> {
    let observed_time = super::super::timestamp(&json!(observed)).ok_or("本次采集时间无效")?;
    change(workspace, project, false, |state, store| {
        let owner = accounts(state)?
            .iter()
            .find(|owner| owner["id"] == claim.account.id)
            .ok_or("运营反馈账号已变化")?;
        if SourceAccount::from_owner(owner, store)? != claim.account
            || !matches(plan(state, &claim.account.id)?, claim)
        {
            return Err("账号或回收计划已变化，本次结果未保存".into());
        }
        let receipt = if let Some(prepared) = prepared {
            if prepared.owner != project
                || prepared.account != claim.account.id
                || prepared.data["mapping"] != claim.mapping
                || prepared.data["basis"] != "lifetime"
                || !prepared.remote.as_ref().is_some_and(|remote| {
                    remote.account == claim.account
                        && remote.source.binding_key() == claim.binding_key.as_deref()
                })
            {
                return Err("回收结果不属于本次任务".into());
            }
            apply_import(state, store, prepared, false)?.0
        } else {
            json!({"duplicate":false,"imported":0})
        };
        let current = plan(state, &claim.account.id)?;
        current["state"] = json!("success");
        if super::super::timestamp(&current["lastSuccessAt"])
            .is_none_or(|before| before <= observed_time)
        {
            current["lastSuccessAt"] = json!(observed);
        }
        let imported = receipt["imported"].as_u64().unwrap_or(0);
        current["message"] = json!(format!("已保存 {imported} 条反馈。{coverage}"));
        if let Some(object) = current.as_object_mut() {
            object.remove("runId");
        }
        Ok((receipt, true))
    })
}

pub(crate) fn fail(
    workspace: &Workspace,
    project: &str,
    claim: &Claim,
    message: &str,
    pause: bool,
) -> Result<(), Box<dyn Error>> {
    change(workspace, project, false, |state, _| {
        let current = plan(state, &claim.account.id)?;
        if !matches(current, claim) {
            return Ok((Value::Null, false));
        }
        current["state"] = json!("failed");
        current["message"] = json!(message.chars().take(240).collect::<String>());
        if pause && claim.binding_key.is_some() {
            current["enabled"] = json!(false);
            current["nextRunAt"] = Value::Null;
        }
        if let Some(object) = current.as_object_mut() {
            object.remove("runId");
        }
        Ok((Value::Null, true))
    })?;
    Ok(())
}
