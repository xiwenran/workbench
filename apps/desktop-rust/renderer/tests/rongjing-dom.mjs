import { parseHTML } from 'linkedom';
import { readFile } from 'node:fs/promises';
import { strict as assert } from 'node:assert';

const [, , origin, cookie, input, project] = process.argv;
const nativeFetch = globalThis.fetch;
const { document, window } = parseHTML(await (await nativeFetch(origin)).text());
const NativeFormData = globalThis.FormData;
globalThis.document = document;
globalThis.window = window;
globalThis.location = new URL(origin);
globalThis.history = { replaceState() {} };
globalThis.EventSource = class { addEventListener() {} close() {} };
let lostReceipt = false;
globalThis.fetch = async (url, options = {}) => {
  const target = new URL(url, origin);
  const response = await nativeFetch(target, {
    ...options, headers: { ...Object.fromEntries(new Headers(options.headers)), Cookie: cookie },
  });
  if (!lostReceipt && options.method === 'POST' && target.pathname === `/api/projects/${project}/rongjing/jobs` && response.status === 201) {
    const input = JSON.parse(options.body);
    assert.equal(input.realismEnabled, true);
    assert.equal(input.realismStrength, 70);
    lostReceipt = true;
    throw new TypeError('isolated lost submission response');
  }
  return response;
};
globalThis.FormData = class extends NativeFormData {
  constructor(form) {
    super();
    for (const field of form?.querySelectorAll('[name]') ?? []) {
      if (field.disabled || (field.type === 'checkbox' && !(field.checked ?? field.hasAttribute('checked')))) continue;
      const value = field.localName === 'select'
        ? (field.querySelector('option[selected]') ?? field.querySelector('option'))?.value
        : field.value;
      if (value !== undefined) this.append(field.name, value);
    }
  }
};
const setInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => setInterval(...args).unref();
await import('../loader.js');

async function until(check) {
  const deadline = Date.now() + 10000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 40));
  assert.ok(check(), document.querySelector('#rongjing-actions')?.textContent);
}

const select = selector => document.querySelector(selector);
await until(() => select('#rongjing-actions input')?.value === project);
select('#rongjing-nav').click();
await until(() => select('#rongjing-templates input[value="课堂测试样本"]'));
assert.equal(select('#rongjing-page').hidden, false);
const inputs = select('#rongjing-files');
Object.defineProperty(inputs, 'files', { value: [new File([await readFile(input)], '课件.png')] });
inputs.dispatchEvent(new window.Event('change'));
await until(() => select('#rongjing-sources').textContent.includes('已导入 1 张图片'));
select('#rongjing-templates input[value="课堂测试样本"]').checked = true;
select('#rongjing-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
select('#conversation-nav').click();
assert.equal(select('#rongjing-page').hidden, true);
select('#rongjing-nav').click();
await until(() => select('#rongjing-output').textContent.includes('已完成 · 1/1 张'));
assert.equal(lostReceipt, true);
const preview = select('#rongjing-output img').getAttribute('src');
assert.ok(preview.startsWith(`/api/projects/${project}/rongjing/jobs/`));
const result = await fetch(preview);
assert.equal(result.status, 200);
const png = Buffer.from(await result.arrayBuffer());
assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 900]);
await until(() => select('#rongjing-history [data-rongjing-job]'));
if (process.env.WORKBENCH_TEST_PAPER_FIXTURE) {
  select('#rongjing-templates input[value="课堂测试样本"]').checked = false;
  select('#rongjing-templates input[value="paper"]').checked = true;
  select('#rongjing-form [name="realismEnabled"]').checked = false;
  select('#rongjing-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await until(() => select('#rongjing-output img') && select('#rongjing-output img').getAttribute('src') !== preview);
  const paper = await fetch(select('#rongjing-output img').getAttribute('src'));
  assert.equal(paper.status, 200);
  const png = Buffer.from(await paper.arrayBuffer());
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [960, 750]);
}
select('#rongjing-history [data-rongjing-job]').click();
console.log('融景虚拟 DOM + 真实 WASM/HTTP 回验通过（固定业务工作区、导入、回执丢失后的任务接管、跨模块、成品与历史）');
