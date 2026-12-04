import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const slice = (text, start, end) => {
  const first = text.indexOf(start), last = text.indexOf(end, first + start.length);
  if (first < 0 || last <= first) throw new Error(`发行来源章节缺失：${start}`);
  return text.slice(first, last);
};
const adaptPaths = text => text.replaceAll('~/Obsidian/PersonalWiki', '<当前已授权知识库>').replaceAll('~/Obsidian/收件箱', '<当前已授权收件箱>').replaceAll('~/Echo', '<显式维护者源项目>').replaceAll('teacher/Echo/知发/融景等多项目', '多个项目').replaceAll('teacher/知发/Echo', '多个项目').replaceAll('teacher/Echo', '多个项目').replaceAll('teacher-skill-simplify-20260804', 'workflow-update-20260804');
/** 在独立目录生成候选镜像。安装与构建消费已提交资源。维护步骤见 resources/工作流镜像维护说明.md。 */
export async function prepareEchoWorkflowResources({ echoRoot, supplementalSkillRoot, destination }) {
  for (const value of [echoRoot, supplementalSkillRoot, destination]) if (!path.isAbsolute(value)) throw new Error('发行来源和目标必须显式指定绝对路径');
  const entries = [];
  async function write(relative, content, source, transformation) {
    const bytes = Buffer.from(content); const target = path.join(destination, relative);
    await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, bytes);
    entries.push({ path: relative, sha256: sha(bytes), bytes: bytes.length, source, transformation });
  }
  async function from(relative, filename, label, transform, description) {
    const bytes = await fs.readFile(filename), content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    await write(relative, transform(content), { path: label, sha256: sha(bytes), bytes: bytes.length }, description);
  }
  for (const name of ['AGENTS.md', 'CLAUDE.md']) await from(`config/${name}`, path.join(echoRoot, 'config', name), `Echo/config/${name}`, text => adaptPaths(text.replace(/## 关于我\n[\s\S]*?(?=## 沟通原则)/, '## 关于使用者\n\n使用者身份、业务与个人偏好以当前使用者指令及已授权项目资料为准。\n\n')), 'portable-v1: replace author profile; map author home examples to explicitly selected sources');
  const notice = '\n\n## 工作台发行适配\n\n此文为固定版本通用流程说明。所有读取和保存只针对当前使用者明确选择、授权的知识库与目录。通过工作台实际提供的受控操作执行；需要未提供的工具时明确说明依赖。来源示例中的路径不构成授权，也不要求安装作者的全局 Skill 或 Echo 项目。\n\n';
  for (const id of ['obsidian-capture', 'obsidian-intake', 'obsidian-wiki', 'obsidian-lint', 'obsidian-radar']) {
    const supplemental = ['obsidian-wiki', 'obsidian-radar'].includes(id);
    const filename = path.join(supplemental ? supplementalSkillRoot : path.join(echoRoot, '.agents/skills'), id, 'SKILL.md');
    await from(`skills/${id}/SKILL.md`, filename, `${supplemental ? 'supplemental-skills' : 'Echo/.agents/skills'}/${id}/SKILL.md`, text => {
      const front = text.match(/^---\n[\s\S]*?\n---\n/)?.[0]; if (!front) throw new Error(`${id} 缺少说明头`);
      let body;
      if (id === 'obsidian-capture') body = slice(text, '## 目录结构\n', '## Step 1：识别记录类型\n') + '\n## Step 1：识别记录类型\n\n按当前库目录与用户意图选择记录类型，先预览、去重与确认目标，再受控写入。\n\n' + (text.split('\n').find(line => line.startsWith('| standard-doc |')) ?? '') + '\n\n' + slice(text, '### 2a — Frontmatter\n', '**project-pitfall**') + '**project-pitfall**\n';
      else if (id === 'obsidian-intake') body = slice(text, '## 什么时候用这个\n', '## 怎么用\n') + '\n## 流程\n\n读取当前资料，依据随包分流契约判断层级和目标；对当前库的已授权目录做去重与关联建议，生成可审阅草稿。保存须按当前操作的确认流程执行，飞书建议不自动触发外部写入。\n';
      else if (id === 'obsidian-wiki') body = slice(text, '## 收件箱主边界规则\n', '## 决策 JSON Schema\n');
      else if (id === 'obsidian-lint') body = text.slice(text.indexOf('## 检查内容\n'));
      else body = slice(text, '## 三层发现机制\n', '## 抓取层') + slice(text, '## 评分层\n', '## 收件箱写入\n');
      return adaptPaths(front + notice + body).replaceAll('扫描 `PersonalWiki` 目录树', '扫描当前已授权知识库目录树').replace('**L2/L3 仅 Claude 端执行**（依赖 WebSearch 工具）；Codex 端只跑 L1（`python3 -m scripts.run --layer l1`）。', 'L2/L3 需要实际可用的搜索能力；未接入时明确报告不可执行。');
    }, `portable-v1: selected generic ${id} sections; omit local CLI, private identities, historical setup and project examples; map paths`);
  }
  for (const name of ['intake_judge.py', 'normalize.py', 'schema.py', 'validate.py']) await from(`router/${name}`, path.join(echoRoot, 'scripts/obsidian_router', name), `Echo/scripts/obsidian_router/${name}`, text => text, 'verbatim read-only contract; never executed');
  await write('writing-guidance.md', '# 通用写作规范\n\n准确区分原文、推断与建议，保留可追溯来源。使用清晰、简洁的中文，先呈现结论，再给必要依据。资料不足时明确说明，不补造事实。个人写作风格仅依据当前使用者明确授权的规范。\n', { path: 'workbench/portable-writing-guidance-v1', kind: 'authored' }, 'portable-v1: generic application guidance; no personal vault source');
  for (const [relative, filename, label] of [
    ['rule-discovery/query_rules.py', path.join(echoRoot, 'scripts/rule-discovery/query_rules.py'), 'Echo/scripts/rule-discovery/query_rules.py'],
    ['rule-discovery/rule-sync-matrix.yml', path.join(echoRoot, 'config/rule-sync-matrix.yml'), 'Echo/config/rule-sync-matrix.yml'],
    ['rule-discovery/bridge.py', path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../resources/echo-workflow-sources/rule-discovery/bridge.py'), 'workbench/rule-discovery-bridge-v1']
  ]) await from(relative, filename, label, text => text, relative.endsWith('bridge.py') ? 'authored portable read-only adapter' : 'verbatim authoritative read-only contract');
  await fs.writeFile(path.join(destination, 'manifest.json'), JSON.stringify({ version: 1, adapter: 'portable-v1', entries }, null, 2) + '\n');
  return entries;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [echoRoot, supplementalSkillRoot, destination] = process.argv.slice(2);
  if (!echoRoot || !supplementalSkillRoot || !destination) throw new Error('用法：node prepare-echo-workflow-resources.mjs <Echo源根> <补充Skill根> <发行资源目标>');
  await prepareEchoWorkflowResources({ echoRoot, supplementalSkillRoot, destination });
}
