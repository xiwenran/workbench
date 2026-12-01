const accountNotice = document.getElementById('account-notice');
const decoder = new TextDecoder();
const encoder = new TextEncoder();
const threadList = document.getElementById('thread-list');
const elements = new Map([
  [1, accountNotice], [2, document.getElementById('workspace-title')], [3, threadList],
  [4, document.getElementById('transcript')], [5, document.getElementById('thread-title')],
]);
let wasm;

function read(ptr, len) {
  return decoder.decode(new Uint8Array(wasm.memory.buffer, ptr, len));
}

function deliver(request, status, buffer) {
  const ptr = wasm.allocate(buffer.byteLength);
  new Uint8Array(wasm.memory.buffer, ptr, buffer.byteLength).set(new Uint8Array(buffer));
  wasm.receive(request, status, ptr, buffer.byteLength);
}

const dom = {
  set_text(element, ptr, len) {
    const target = elements.get(element);
    if (target) target.textContent = read(ptr, len);
  },
  set_markup(element, ptr, len) {
    const target = elements.get(element);
    if (target) target.innerHTML = read(ptr, len);
  },
  get(ptr, len, request) {
    const url = new URL(read(ptr, len), location.origin);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return;
    void fetch(url, { credentials: 'same-origin', redirect: 'error' })
      .then(async result => deliver(request, result.status, await result.arrayBuffer()))
      .catch(() => deliver(request, 0, new ArrayBuffer(0)));
  },
};

try {
  const code = new URLSearchParams(location.hash.slice(1)).get('workbench-launch');
  if (code) {
    history.replaceState(null, '', location.pathname + location.search);
    const session = await fetch('/_desktop/session', {
      method: 'POST', headers: { 'x-tuyan-launch': code }, credentials: 'same-origin', redirect: 'error',
    });
    if (!session.ok) throw new Error('工作台会话未建立');
  }
  const { instance } = await WebAssembly.instantiateStreaming(fetch('/workbench.wasm'), { workbench_dom: dom });
  wasm = instance.exports;
  threadList.addEventListener('click', event => {
    const target = event.target.closest('button[data-thread]');
    if (!target) return;
    const data = encoder.encode(target.dataset.thread);
    const ptr = wasm.allocate(data.byteLength);
    new Uint8Array(wasm.memory.buffer, ptr, data.byteLength).set(data);
    wasm.open_thread(ptr, data.byteLength);
  });
  wasm.start();
} catch {
  accountNotice.textContent = '工作台启动失败，请重新打开。';
}
