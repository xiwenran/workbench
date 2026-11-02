import { localEndpoint } from './publishing-bitbrowser.js';
import { PublishingSafetyStop, publishingPageSafetyExpression } from './publishing-safety.js';

type Result = Record<string, any>;
/** 仅通过标准 CDP 连接用户选定的环境，不修改指纹、登录态或网页脚本。 */
export class PublishingCdp {
  private nextId = 0;
  private observers = new Set<(message: Result) => void>();
  private pending = new Map<number, { resolve: (value: Result) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private constructor(private socket: WebSocket) {
    socket.addEventListener('message', event => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { this.fail(); return; }
      if (message.method) { for (const observe of this.observers) observe(message); return; }
      const request = this.pending.get(message.id);
      if (!request) return;
      clearTimeout(request.timer); this.pending.delete(message.id);
      if (message.error) request.reject(new Error('浏览器操作未成功，请检查页面状态'));
      else request.resolve(message.result || {});
    });
    socket.addEventListener('close', () => this.fail());
    socket.addEventListener('error', () => this.fail());
  }
  observe(sessionId: string, listener: (method: string, params: Result) => void) {
    const observe = (message: Result) => { if (message.sessionId === sessionId) listener(message.method, message.params || {}); };
    this.observers.add(observe);
    return () => { this.observers.delete(observe); };
  }
  private fail() {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('浏览器连接中断，当前操作结果未知')); }
    this.pending.clear();
  }
  static async connect(address: string) {
    localEndpoint(address, 'ws:');
    const socket = new WebSocket(address);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { socket.close(); reject(new Error('浏览器连接超时')); }, 10_000);
      socket.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('浏览器连接失败')); }, { once: true });
    });
    return new PublishingCdp(socket);
  }
  send(method: string, params: Result = {}, sessionId?: string): Promise<Result> {
    return new Promise((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) { reject(new Error('浏览器连接未打开')); return; }
      const id = ++this.nextId;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('浏览器操作超时')); }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch { clearTimeout(timer); this.pending.delete(id); reject(new Error('浏览器命令发送失败')); }
    });
  }
  async page(targetId?: string) {
    // 独立最小化窗口避免后台新标签仍激活整个应用；已有页面保持原窗口状态。
    const id = targetId || (await this.send('Target.createTarget', {
      url: 'about:blank', background: true, newWindow: true, windowState: 'minimized'
    })).targetId;
    if (typeof id !== 'string') throw new Error('浏览器未返回页面编号');
    const { sessionId } = await this.send('Target.attachToTarget', { targetId: id, flatten: true });
    if (typeof sessionId !== 'string') throw new Error('无法连接指定发布页，请保留原页面');
    return new PublishingPage(this, id, sessionId, !targetId);
  }
  close() { this.fail(); this.socket.close(); }
}
export class PublishingPage {
  constructor(private cdp: PublishingCdp, readonly targetId: string, private sessionId: string, private ownWindow = false) {}
  async withInputWindow<T>(action: () => Promise<T>, confirmedTaskPage = false): Promise<T> {
    if (!this.ownWindow && !confirmedTaskPage) return action();
    const {windowId,bounds} = await this.cdp.send('Browser.getWindowForTarget',{targetId:this.targetId});
    if (!Number.isSafeInteger(windowId) || !bounds || typeof bounds.windowState !== 'string') throw new Error('发布窗口状态无法确认，未输入');
    const minimized = bounds.windowState === 'minimized';
    if (minimized) {
      const {targetInfos}=await this.cdp.send('Target.getTargets');
      if(!Array.isArray(targetInfos)||!targetInfos.some(t=>t.targetId===this.targetId&&t.type==='page'))throw new Error('任务窗口归属无法确认，未输入');
      for(const target of targetInfos.filter(t=>t.type==='page'&&t.targetId!==this.targetId)) {
        const other=await this.cdp.send('Browser.getWindowForTarget',{targetId:target.targetId});
        if(!Number.isSafeInteger(other.windowId))throw new Error('其他页面窗口归属无法确认，未输入');
        if(other.windowId===windowId)throw new Error('任务页与其他标签共用最小化窗口，请将任务页移到独立窗口后继续');
      }
    }
    let restoreRequested=false;
    try {
      if(minimized){restoreRequested=true;await this.cdp.send('Browser.setWindowBounds',{windowId,bounds:{windowState:'normal'}});}
      return await action();
    }
    finally {
      if (restoreRequested) {
        try { await this.cdp.send('Browser.setWindowBounds',{windowId,bounds:{windowState:'minimized'}}); }
        catch {
          const {targetInfos} = await this.cdp.send('Target.getTargets');
          if (!Array.isArray(targetInfos) || targetInfos.some(t=>t.targetId===this.targetId)) throw new Error('原发布窗口未能恢复最小化，请检查保留的页面');
        }
      }
    }
  }
  send(method: string, params: Result = {}) { return this.cdp.send(method, params, this.sessionId); }
  observe(listener: (method: string, params: Result) => void) { return this.cdp.observe(this.sessionId, listener); }
  async evaluate<T>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails || result.result?.subtype === 'error') throw new Error('无法读取发布页面，页面结构可能已变化');
    return result.result?.value as T;
  }
  async assertSafe() {
    const reason = await this.evaluate<ConstructorParameters<typeof PublishingSafetyStop>[0] | null>(publishingPageSafetyExpression);
    if (reason) throw new PublishingSafetyStop(reason);
  }
  async navigate(url: string) {
    const address = new URL(url);
    if (address.protocol !== 'https:' || !['www.xiaohongshu.com', 'creator.xiaohongshu.com'].includes(address.hostname) || address.username || address.password) throw new Error('仅允许导航至小红书页面');
    const result = await this.send('Page.navigate', { url });
    if (result.errorText) throw new Error('小红书页面未能打开');
    if (typeof result.frameId !== 'string') throw new Error('浏览器未返回导航文档编号');
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const { frameTree } = await this.send('Page.getFrameTree');
      const frame = frameTree?.frame;
      // 同一站点的旧文档也可能处于 complete，必须先核对本次导航的 loader。
      if (frame?.id === result.frameId && (!result.loaderId || frame.loaderId === result.loaderId)) {
        const ready = await this.evaluate<boolean>(`location.href === ${JSON.stringify(frame.url)} && location.origin === ${JSON.stringify(address.origin)} && document.readyState === 'complete'`);
        if (ready) { await this.assertSafe(); return; }
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('本次页面导航未完成，请检查登录或网络状态');
  }
  async wait<T>(expression: string, timeout = 15_000): Promise<T> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      await this.assertSafe();
      const value = await this.evaluate<T>(expression);
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('等待页面元素超时，请检查登录、验证提示或页面变化');
  }
  async click(expression: string, beforeInput?: () => Promise<void>) {
    await this.assertSafe();
    // 只点击实际可见且未被遮挡的元素，不派发页面内部的发布事件。
    const point = await this.evaluate<{ x: number; y: number } | null>(`(() => {
      const element = (${expression}); if (!element || element.disabled) return null;
      element.scrollIntoView({block:'center'});
      const r = element.getBoundingClientRect(), style = getComputedStyle(element);
      if (r.width <= 0 || r.height <= 0 || style.visibility !== 'visible' || Number(style.opacity) < 0.1) return null;
      const x=r.x+r.width/2, y=r.y+r.height/2, hit=document.elementFromPoint(x,y);
      return hit && (hit === element || element.contains(hit)) ? {x,y} : null;
    })()`);
    if (!point) throw new Error('操作目标不可见、被遮挡或不可点击，已停止');
    await beforeInput?.();
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async type(expression: string, text: string, readbackExpression?: string) {
    await this.click(expression);
    // 首次填写不覆盖页面中已有的用户内容。
    const empty = await this.evaluate<boolean>(`(() => { const e=(${expression}); return e && !(e.value ?? e.innerText ?? '').trim(); })()`);
    if (!empty) throw new Error('编辑器已有内容，保留原内容并停止填写');
    const focused = await this.evaluate<boolean>(`(() => {const e=(${expression});return !!e&&(document.activeElement===e||e.contains(document.activeElement));})()`);
    if (!focused) throw new Error('输入目标未取得焦点，未输入文字');
    await this.assertSafe();
    await this.send('Input.insertText', { text });
    const readback = readbackExpression || `(() => {const e=(${expression});return e?.value??e?.innerText??'';})()`;
    const expected = JSON.stringify(text.replace(/\r\n/g,'\n'));
    if (await this.evaluate<boolean>(String.raw`String((${readback})).replace(/\r\n/g,'\n') === ${expected}`) !== true) throw new Error('实际输入文字与任务不符，保留原页并停止');
  }
  async files(expression: string, files: string[]) {
    await this.assertSafe();
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: false });
    const objectId = result.result?.objectId;
    if (!objectId) throw new Error('未找到图片上传入口');
    try { await this.send('DOM.setFileInputFiles', { files, objectId }); }
    finally { await this.send('Runtime.releaseObject', { objectId }); }
  }
  async closeOwnTab() { await this.cdp.send('Target.closeTarget', { targetId: this.targetId }); }
}
