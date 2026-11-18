use super::{Page, BODY, TITLE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashSet, time::Duration};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(in crate::backend::publishing) enum Declaration {
    None,
    AiGenerated,
    Commercial,
}

impl Declaration {
    pub(in crate::backend::publishing) fn label(self) -> &'static str {
        match self {
            Self::None => "无内容类型声明",
            Self::AiGenerated => "笔记含AI合成内容",
            Self::Commercial => "内容包含营销广告",
        }
    }

    fn platform_label(self) -> &'static str {
        match self {
            Self::None => "添加内容类型声明",
            _ => self.label(),
        }
    }
}

pub(super) const TOPICS: &str = r#"(() => Array.from((__EDITOR__)?.querySelectorAll('a.tiptap-topic')||[]).map(e=>{
    const topic=JSON.parse(e.getAttribute('data-topic')||'null');
    if(!topic||!/^[a-f0-9]{24}$/.test(topic.id)||typeof topic.name!=='string'||!topic.name||
      e.getAttribute('contenteditable')!=='false'||e.firstChild?.nodeValue!=='#'+topic.name) throw Error('话题绑定无法核对');
    return {id:topic.id,name:topic.name};
}))()"#;

pub(super) const CONTENT: &str = r#"(() => {
  const editor=(__EDITOR__); if(!editor) throw Error('正文未就绪');
  const nodes=Array.from(editor.childNodes);
  if(editor.classList.contains('tiptap')) {
    const visible=n=>{const s=getComputedStyle(n);if(s.display==='none'||s.visibility!=='visible'||Number(s.opacity)<0.1)throw Error('正文含不可核对的隐藏内容');};
    const inline=n=>{
      if(n.nodeType===3)return n.nodeValue||'';
      if(n.nodeType===1&&n.tagName==='A'&&n.classList.contains('tiptap-topic')){
        const t=JSON.parse(n.getAttribute('data-topic')||'null');visible(n);
        if(!t||!/^[a-f0-9]{24}$/.test(t.id)||typeof t.name!=='string'||n.getAttribute('contenteditable')!=='false'||n.firstChild?.nodeValue!=='#'+t.name)throw Error('话题绑定无法核对');
        const children=Array.from(n.childNodes);if(children.length!==2||children[1].nodeType!==1||children[1].tagName!=='SPAN'||children[1].className!=='content-hide'||children[1].textContent!=='[话题]#')throw Error('话题结构无法核对');
        return '#'+t.name;
      }
      if(n.nodeType!==1||!['SPAN','STRONG','B','EM','I','U','S','BR'].includes(n.tagName))throw Error('正文含未支持的嵌入结构');
      visible(n);return n.tagName==='BR'?'\n':Array.from(n.childNodes).map(inline).join('');
    };
    if(!nodes.every(n=>n.nodeType===1&&n.tagName==='P'))throw Error('正文段落结构无法核对');
    return nodes.map(p=>{
      visible(p);let children=Array.from(p.childNodes);
      const last=children.at(-1),separator=children.at(-2);
      if(last?.nodeType===1&&last.tagName==='BR'&&last.className==='ProseMirror-trailingBreak'&&separator?.nodeType===1&&separator.tagName==='IMG'&&separator.className==='ProseMirror-separator'&&separator.getAttribute('alt')===''&&separator.attributes.length===2&&Array.from(separator.attributes).every(a=>a.name==='class'||a.name==='alt'))children=children.slice(0,-2);
      return p.textContent===''&&children.every(n=>n.nodeType===1&&n.tagName==='BR')?'':children.map(inline).join('');
    }).join('\n');
  }
  return editor.innerText||'';
})()"#;

const MENU: &str = r#"(() => {
  const e=document.querySelector('#creator-editor-topic-container');
  if (!e) return false;
  const rect=e.getBoundingClientRect(), style=getComputedStyle(e);
  return rect.width>0 && rect.height>0 && style.display!=='none' && style.visibility==='visible';
})()"#;

const STATE: &str = r#"(() => {
  const visible=e=>{if(!e)return false;const r=e.getBoundingClientRect();if(!r.width||!r.height)return false;for(let n=e;n;n=n.parentElement){const s=getComputedStyle(n);if(s.display==='none'||s.visibility!=='visible'||Number(s.opacity)<0.1)return false;}return true;};
  const one=selector=>{const nodes=Array.from(document.querySelectorAll(selector)).filter(visible);return nodes.length===1?nodes[0]:null;};
  const counter=e=>{const text=e.innerText.replace(/\s/g,'');const m=text.match(/^(\d+)\/(\d+)$/);if(!m)throw Error('平台字数计数无法核对');return {count:Number(m[1]),limit:Number(m[2])};};
  const title=one('.publish-page-content-base .count-tip'),body=one('.publish-page-content-base .editor-length-wrapper');
  const declare=one('.publish-page-content-setting-content .d-select-content'), permission=one('.permission-card-wrapper .d-select-content');
  if(!title||!body||!declare||!permission)return null;
  if(Array.from(document.querySelectorAll('.title-container .max_suffix,.edit-container .length-error,.count-tip.error')).some(visible))throw Error('平台提示标题或正文不符合要求');
  const toggle=label=>{const cards=Array.from(document.querySelectorAll('.custom-switch-card')).filter(e=>e.querySelector('.custom-switch-text-content')?.textContent.trim()===label&&visible(e));if(cards.length!==1)throw Error('平台开关缺失或不唯一');const inputs=cards[0].querySelectorAll('input[type="checkbox"]');if(inputs.length!==1||typeof inputs[0].checked!=='boolean')throw Error('平台开关状态未知');return inputs[0].checked;};
  return {title:counter(title),body:counter(body),visibility:permission.innerText.trim(),
    scheduled:toggle('定时发布'),original:toggle('原创声明'),declaration:declare.innerText.trim()};
})()"#;

pub(in crate::backend::publishing) fn topic_names(body: &str) -> Result<Vec<&str>, String> {
    let mut found = HashSet::new();
    let mut result = Vec::new();
    for token in body.split_whitespace() {
        let Some(word) = token.strip_prefix('#') else {
            continue;
        };
        let end = word
            .char_indices()
            .find(|(_, ch)| !ch.is_alphanumeric() && !matches!(*ch, '_' | '-'))
            .map_or(word.len(), |(index, _)| index);
        let name = &word[..end];
        if name.is_empty() {
            continue;
        }
        if !found.insert(name) {
            return Err("正文含重复话题，请核对后重新准备".into());
        }
        result.push(name);
    }
    Ok(result)
}

impl<G: Fn() -> Result<(), String>> Page<'_, G> {
    fn topics(&mut self) -> Result<Vec<Topic>, String> {
        let decoded: Vec<Topic> =
            serde_json::from_value(self.eval(&TOPICS.replace("__EDITOR__", BODY), false)?)
                .map_err(|_| "小红书话题身份无法核对")?;
        if decoded
            .iter()
            .any(|topic| !super::super::valid_uid(&topic.id) || topic.name.is_empty())
        {
            return Err("小红书话题身份无法核对".into());
        }
        Ok(decoded)
    }

    pub(super) fn bind_topics(&mut self, expected: &[&str]) -> Result<(), String> {
        self.dismiss_topic_menu()?;
        for name in expected {
            if self
                .topics()?
                .iter()
                .any(|topic| topic.name.as_str() == *name)
            {
                continue;
            }
            self.activate(BODY, "focus")?;
            let tag = json!(format!("#{name}"));
            let select = format!(
                r#"(() => {{
              const editor=({BODY}), matches=[], text={tag};
              if(!editor || !(document.activeElement===editor||editor.contains(document.activeElement)))return false;
              const walker=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT);
              for(let node=walker.nextNode();node;node=walker.nextNode()){{
                if(node.parentElement.closest('a.tiptap-topic'))continue;
                let start=0,i;
                while((i=node.nodeValue.indexOf(text,start))>=0){{
                  const before=node.nodeValue.slice(0,i),after=node.nodeValue.slice(i+text.length);
                  if((!before||/\s$/.test(before))&&!/^[\p{{L}}\p{{N}}_-]/u.test(after))matches.push([node,i]);
                  start=i+text.length;
                }}
              }}
              if(matches.length!==1)return false;
              const [node,index]=matches[0],range=document.createRange();
              range.setStart(node,index);range.setEnd(node,index+text.length);
              const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
              return selection.toString()===text;
            }})()"#
            );
            self.check()?;
            if self.eval(&select, false)? != true {
                return Err("正文里的原话题无法唯一定位，已保留页面".into());
            }
            self.check()?;
            self.command("Input.insertText", json!({"text":"#"}))?;
            self.command("Input.insertText", json!({"text":name}))?;
            let option = format!(
                r#"(() => {{
                const choices=Array.from(document.querySelectorAll('#creator-editor-topic-container .item'))
                  .filter(e=>e.querySelector('.name')?.textContent==={tag}&&e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0);
                return choices.length===1?choices[0]:null;
            }})()"#
            );
            self.wait(
                |page| {
                    page.eval(&format!("Boolean({option})"), false)
                        .map(|value| value == true)
                },
                Duration::from_secs(8),
            )?;
            self.click(&option)?;
            self.wait(
                |page| {
                    page.topics()
                        .map(|topics| topics.iter().any(|topic| topic.name.as_str() == *name))
                },
                Duration::from_secs(8),
            )?;
            let added_space = format!(
                r#"(() => {{
                const sel=getSelection(), editor=({BODY});
                return Boolean(sel?.isCollapsed && editor?.contains(sel.anchorNode) &&
                  sel.anchorNode?.nodeType===3 && sel.anchorOffset>0 &&
                  sel.anchorNode.nodeValue[sel.anchorOffset-1]==='\u00a0');
            }})()"#
            );
            if self.eval(&added_space, false)? == true {
                self.check()?;
                self.key("Backspace", 8)?;
            }
        }
        Ok(())
    }

    fn key(&mut self, key: &str, code: u32) -> Result<(), String> {
        for kind in ["keyDown", "keyUp"] {
            self.command(
                "Input.dispatchKeyEvent",
                json!({"type":kind,"key":key,"code":key,"windowsVirtualKeyCode":code}),
            )?;
        }
        Ok(())
    }

    fn dismiss_topic_menu(&mut self) -> Result<(), String> {
        if self.eval(MENU, false)? == true {
            let focus = format!("(() => {{const e=({BODY}); return Boolean(e?.contains(document.activeElement));}})()");
            if self.eval(&focus, false)? != true {
                return Err("话题联想遮住了原编辑控件，请检查比特预览页".into());
            }
            self.check()?;
            self.key("Escape", 27)?;
            self.wait(
                |page| page.eval(MENU, false).map(|value| value == false),
                Duration::from_secs(3),
            )?;
        }
        Ok(())
    }

    pub(super) fn declarations(&mut self, chosen: Declaration) -> Result<(), String> {
        self.dismiss_topic_menu()?;
        self.activate(TITLE, "focus")?;
        self.wait(
            |page| page.eval(STATE, false).map(|value| !value.is_null()),
            Duration::from_secs(4),
        )?;
        let original = self.page_state()?;
        verify_options(&original)?;
        if original.declaration == chosen.platform_label() {
            return Ok(());
        }
        if chosen == Declaration::None || original.declaration != Declaration::None.platform_label()
        {
            return Err("平台已带有其他内容声明，请在原页核对".into());
        }
        self.click(
            "document.querySelector('.publish-page-content-setting-content .d-select-content')",
        )?;
        let label = json!(chosen.platform_label());
        let option = format!(
            r#"(() => {{
            const choices=Array.from(document.querySelectorAll('.d-options-wrapper .d-option-content'))
                .filter(e=>e.textContent.trim()==={label}&&e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0);
            return choices.length===1?choices[0]:null;
        }})()"#
        );
        self.wait(
            |page| {
                page.eval(&format!("Boolean({option})"), false)
                    .map(|value| value == true)
            },
            Duration::from_secs(8),
        )?;
        self.click(&option)?;
        let read = format!("document.querySelector('.publish-page-content-setting-content .d-select-content')?.innerText.trim() === {label}");
        self.wait(
            |page| page.eval(&read, false).map(|value| value == true),
            Duration::from_secs(4),
        )?;
        Ok(())
    }

    fn page_state(&mut self) -> Result<PageState, String> {
        serde_json::from_value(self.eval(STATE, false)?)
            .map_err(|_| "小红书发布设置读回结果无效".into())
    }

    pub(super) fn verify_content_settings(
        &mut self,
        body: &str,
        expected: &[&str],
        chosen: Declaration,
    ) -> Result<Value, String> {
        self.check()?;
        self.verify_body(body)?;
        let topics = self.topics()?;
        if !topics
            .iter()
            .map(|topic| topic.name.as_str())
            .eq(expected.iter().copied())
        {
            return Err("平台话题未完整绑定或顺序与原正文不符".into());
        }
        self.activate(TITLE, "focus")?;
        self.wait(
            |page| page.eval(STATE, false).map(|value| !value.is_null()),
            Duration::from_secs(4),
        )?;
        let state = self.page_state()?;
        verify_options(&state)?;
        if state.declaration != chosen.platform_label() {
            return Err("比特预览的内容声明与确认项不符".into());
        }
        Ok(json!({"topics":topics,"settings":state}))
    }

    pub(super) fn verify_body(&mut self, body: &str) -> Result<(), String> {
        let actual = self.eval(&CONTENT.replace("__EDITOR__", BODY), false)?;
        if actual.as_str().map(|value| value.replace("\r\n", "\n"))
            != Some(body.replace("\r\n", "\n"))
        {
            return Err("比特预览的正文读回与原内容不一致".into());
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
struct Topic {
    id: String,
    name: String,
}

#[derive(Deserialize, Serialize)]
struct Count {
    count: u32,
    limit: u32,
}

#[derive(Deserialize, Serialize)]
struct PageState {
    title: Count,
    body: Count,
    visibility: String,
    scheduled: bool,
    original: bool,
    declaration: String,
}

fn verify_options(state: &PageState) -> Result<(), String> {
    if state.title.limit != 20
        || state.body.limit != 1000
        || !(1..=state.title.limit).contains(&state.title.count)
        || !(1..=state.body.limit).contains(&state.body.count)
    {
        return Err("平台标题或正文字数无法核对".into());
    }
    if state.visibility != "公开可见" || state.scheduled || state.original {
        return Err("原页的可见范围、平台定时或原创声明需要核对".into());
    }
    Ok(())
}
