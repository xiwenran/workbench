((scope, request) => {
  if (location.origin !== scope.origin || location.pathname !== scope.path ||
      location.search !== scope.search || location.hash) return null;
  const visible = element => element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility === 'visible';
  const all = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const one = nodes => nodes.length === 1 ? nodes[0] : null;
  const text = element => (element.innerText || '').trim();
  const exact = (root, selector, name) => all(root, selector).filter(node => text(node) === name);
  const warnings = all(document, '.d-modal-mask,[role="dialog"],[class*="captcha"]');
  if (warnings.some(node => /当前页面已失效|页面过期提醒|登录|安全验证|验证码/.test(text(node)))) return null;
  const headers = all(document, 'header,[role="banner"],.ark-header,.d-layout-header,.layout-header,.header,[class*="ark-header"]');
  if (!headers.some(header => exact(header, 'span,a,button,div,p', scope.shop).length)) return null;
  if (!(document.body?.innerText || '').replace(/\s+/g, '').includes(scope.category)) return null;

  let target;
  if (request.kind === 'sku') {
    const variants = one(all(document, '.goods-variants'));
    const input = variants && one(all(variants, 'input[placeholder="请输入规格值"]')
      .filter(element => element.value === request.name));
    target = input?.closest('div[id^="anchor-cell-variantValue"]');
  } else if (request.kind === 'main' || request.kind === 'detail') {
    const label = request.kind === 'main' ? '商品主图' : '详情页图片';
    const area = one(all(document, '.FormItemLine').filter(row => exact(row, 'span,label,div,p', label).length));
    target = request.kind === 'main' ? area && all(area, '.product-images-container .material-space')[0] : area;
  }
  if (!target?.isConnected || !visible(target)) return null;
  const images = all(target, '.upload-image img');
  const previews = images.map(image => {
    try {
      const url = new URL(image.getAttribute('data-src') || image.src, location.origin);
      url.search = '';
      url.hash = '';
      return url.href;
    } catch {
      return null;
    }
  });
  if (previews.some(url => url === null)) return null;
  if (request.op === 'read') return previews;
  if (JSON.stringify(previews) !== JSON.stringify(request.before)) return null;

  const space = all(document, '.material-space-drawer');
  const upload = all(document, '.material-upload-drawer');
  const button = (root, label) => root && one(exact(root, 'button,[role="button"]', label));
  function click(element, root) {
    if (!element?.isConnected || !root.contains(element) || !visible(element) ||
        element.disabled || element.getAttribute('aria-disabled') === 'true' ||
        element.closest('a[href]')) return false;
    const control = element.closest('button,input');
    if (control && (control.type === 'submit' || control.type === 'reset')) return false;
    element.click();
    return true;
  }
  const openUpload = one(upload);
  const placeholder = one(space);
  if (request.op === 'open') {
    return !space.length && !upload.length && click(one(all(target, '.upload-anchor:not(.upload-disabled)')), target);
  }
  if (request.op === 'spaceReady') return Boolean(placeholder && !upload.length);
  if (request.op === 'local') {
    return Boolean(!upload.length && placeholder && click(button(placeholder, '上传本地图片'), placeholder));
  }
  if (request.op === 'input') {
    const file = openUpload && one([...openUpload.querySelectorAll('input[type="file"]')]);
    return file && !file.disabled && (request.count === 1 || file.multiple) ? file : null;
  }
  if (request.op === 'status' || request.op === 'confirm') {
    if (!openUpload) return null;
    const rows = exact(openUpload, 'span,p,div', '上传成功');
    const success = rows.filter(node => !rows.some(other => node !== other && node.contains(other))).length;
    const failure = /上传失败|上传出错/.test(text(openUpload));
    if (request.op === 'status') return {success,failure};
    return !failure && success === request.count && click(button(openUpload, '确认'),openUpload);
  }
  if (space.length || upload.length || !images.length) return null;
  const last = images.at(-1);
  const card = last.closest('.upload-image');
  if (request.op === 'point') {
    card.scrollIntoView({block:'nearest',inline:'nearest'});
    const rect = last.getBoundingClientRect();
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    const hit = document.elementFromPoint(x,y);
    return hit && card.contains(hit) ? {x,y} : null;
  }
  if (request.op === 'remove') {
    const items = exact(card,'.trigger-opera__item','删除');
    return click(one(items),card);
  }
  return null;
})
