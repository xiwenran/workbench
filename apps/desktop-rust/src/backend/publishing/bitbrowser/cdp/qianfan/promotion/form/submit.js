((scope, request) => {
  if (location.origin !== scope.origin || location.pathname !== scope.path || location.search || location.hash ||
      window.__tuyanPromotionEditor !== scope.marker) return null;
  const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible';
  const all = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const text = node => (node.innerText || '').trim();
  const exact = (root, selector, expected) => all(root, selector).filter(node => text(node) === expected);
  const one = values => values.length === 1 ? values[0] : null;
  const headers = all(document,'header,[role="banner"],.ark-header,.layout-header,.d-layout-header,.header,[class*="ark-header"]');
  if (!headers.some(header => exact(header,'span,a,button,div,p',scope.shop).length)) return null;
  const dialogs = all(document,'.d-modal,[role="dialog"],[class*="captcha"]');
  if (dialogs.some(dialog => /当前页面已失效|登录|安全验证|验证码/.test(text(dialog)))) return null;
  const watch = window.__tuyanPromotionCommit;
  if (request.op === 'arm') {
    if (dialogs.length) return false;
    watch?.controller.abort();
    const controller = new AbortController();
    const state = {token:scope.token,dirty:false,controller};
    window.__tuyanPromotionCommit = state;
    for (const event of ['input','change','pointerdown','keydown']) {
      document.addEventListener(event,event=>{
        if (event.isTrusted) state.dirty=true;
      },{capture:true,signal:controller.signal});
    }
    return true;
  }
  if (!watch || watch.token !== scope.token || watch.dirty) return null;
  const click = node => {
    if (!node?.isConnected || !visible(node) || node.disabled || node.closest('a[href]') ||
        node.getAttribute('aria-disabled') === 'true' || getComputedStyle(node).pointerEvents === 'none') return false;
    node.click();
    return true;
  };
  if (request.op === 'check' || request.op === 'start') {
    if (dialogs.length) return false;
    const button=one(exact(document,'button,[role="button"]',scope.create ? '创建' : '提交'));
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true' || button.closest('a[href]')) return false;
    return request.op === 'check' || click(button);
  }
  const outer=dialogs.filter(dialog=>!dialogs.some(other=>other!==dialog&&dialog.contains(other)));
  const dialog=one(outer);
  if (!dialog) return dialogs.length ? false : null;
  const copy=dialog.cloneNode(true);
  for (const node of copy.querySelectorAll('button,[role="button"],.d-modal-header,.d-modal-title')) {
    const label=(node.textContent || '').trim();
    const control=node.matches('button,[role="button"]');
    if ((control && ['确定','取消','关闭',''].includes(label)) ||
        (!control && ['提示','确认','温馨提示'].includes(label))) node.remove();
  }
  const message=(copy.textContent || '').replace(/\s+/g,' ').trim();
  const lowDiscount=/^您设置的(?:优惠|店铺优惠)折扣低于\s*5\s*折(?:[，,]\s*(?:是否确认提交|确认提交)\s*[？?])?[。.]?$/.test(message);
  const batch=message.match(/^上传\s*(\d+)\s*条(?:\s*、\s*删除\s*(\d+)\s*(?:条)?)?(?:\s*、\s*修改\s*(\d+)\s*条)?\s*规格信息[，,]\s*可在活动管理查看任务结果[。.]?$/);
  if (request.op==='status') {
    if (lowDiscount && !batch) return 'discount';
    if (batch && !lowDiscount) return {joins:Number(batch[1]),deletes:Number(batch[2]||0),reprices:Number(batch[3]||0)};
    return false;
  }
  const confirm=one(exact(dialog,'button,[role="button"]','确定'));
  if (request.op==='discount') return lowDiscount && !batch && click(confirm);
  if (request.op!=='confirm' || !batch || lowDiscount || Number(batch[1])!==scope.joins ||
      Number(batch[2]||0)!==0 || Number(batch[3]||0)!==scope.reprices) return false;
  const clickedAt=Date.now();
  if (!click(confirm)) return false;
  watch.controller.abort();
  delete window.__tuyanPromotionCommit;
  return clickedAt;
})
