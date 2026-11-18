((scope, request) => {
  if (location.origin !== scope.origin || location.pathname !== scope.path || location.search || location.hash) return null;
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
  const all = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const text = el => (el.innerText || '').trim();
  const one = nodes => nodes.length === 1 ? nodes[0] : null;
  const exact = (root, selector, value) => all(root,selector).filter(el => text(el) === value);
  const leaf = nodes => one(nodes.filter(el => !nodes.some(other => el !== other && el.contains(other))));
  const headers = all(document,'header,[role="banner"],.ark-header,.layout-header,.d-layout-header,.header,[class*="ark-header"]');
  if (!headers.some(header => exact(header,'span,a,button,div,p',scope.shop).length) ||
      all(document,'.d-modal-mask,[role="dialog"],[class*="captcha"]').some(el =>
        /当前页面已失效|登录|安全验证|验证码/.test(text(el)))) return null;

  function click(el) {
    const control = el?.closest('button,input');
    if (!el?.isConnected || !visible(el) || el.closest('a[href]') || el.getAttribute('aria-disabled') === 'true' ||
        (control && (control.disabled || ['submit','reset'].includes(control.type)))) return false;
    el.click();
    return true;
  }
  const named = (root,label) => leaf(exact(root,'button,[role="button"]',label));
  function input(el,value,enter=false) {
    if (!el?.isConnected || !visible(el) || el.disabled || el.readOnly) return false;
    const before = el.value;
    el.focus();
    if (!el.isConnected || el.value !== before) return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value);
    el.dispatchEvent(new Event('input',{bubbles:true}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
    if (enter) {
      const key = new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:false,cancelable:true});
      key.preventDefault();
      el.dispatchEvent(key);
    }
    el.blur();
    return true;
  }
  const name = one(all(document,'input[placeholder="请输入活动名称"]'));
  const dates = all(document,'.d-daterangepicker-content input');
  const renewLabels = all(document,'label').filter(el => text(el).includes('自动续期'));
  const namedRenew = renewLabels.flatMap(el => [...el.querySelectorAll('input[type="checkbox"]')]);
  const generalRenew = all(document,'input[type="checkbox"]');
  const renew = one(namedRenew) || (namedRenew.length === 0 ? one(generalRenew) : null);
  if (request.op === 'meta') {
    return name && dates.length === 2 && renew ?
      {name:name.value,startAt:dates[0].value,endAt:dates[1].value,autoRenew:renew.checked} : null;
  }
  if (request.op === 'name') return scope.create && input(name,request.value);
  if (request.op === 'date') return scope.create && dates.length === 2 && input(dates[request.index],request.value,true);
  if (request.op === 'renew') {
    if (!scope.create || !renew || renew.disabled) return null;
    if (renew.checked === request.value) return true;
    const label = renew.closest('label');
    return click(label && one(all(label,'.d-checkbox-simulator')));
  }
  if (request.op === 'renewConfirm') {
    if (!scope.create) return null;
    const dialog = one(all(document,'.d-modal').filter(el => exact(el,'div,p,span','确认关闭自动续期？').length));
    return dialog ? click(named(dialog,'确定')) : true;
  }

  if (request.op === 'promptJoin') return click(leaf(exact(document,'button,[role="button"],span','新增商品')));
  if (request.op === 'addProduct') return click(named(document,'添加商品'));
  const search = one(all(document,'input[placeholder="搜索商品名称/商品ID"]'));
  const searchArea = search?.closest('.d-modal,[role="dialog"],.d-drawer');
  const selection = one(all(document,'.ths-table-body'));
  if (request.op === 'search') return searchArea ? input(search,scope.product,true) : null;
  if (request.op === 'productFound' || request.op === 'expand') {
    const product = selection && one(all(selection,'.ths-row').filter(row =>
      exact(row,'span,div,p','商品ID：'+scope.product).length && !/规格ID：/.test(text(row))));
    if (!product || all(selection,'.goods-cell-id').length !== 1 || search?.value !== scope.product) return null;
    if (request.op === 'productFound') return true;
    const open = one(all(product,'button[aria-label="Expand"],button[title="Expand"]'));
    if (!click(open)) return false;
    window.__tuyanPromotionPicker = {root:selection,search,product:scope.product};
    return true;
  }
  if (request.op === 'selectSku') {
    const picker = window.__tuyanPromotionPicker;
    if (!selection || !searchArea || search.value !== scope.product || picker?.root !== selection ||
        picker.search !== search || picker.product !== scope.product) return null;
    const row = one(all(selection,'.ths-row').filter(row => exact(row,'span,div,p','规格ID：'+request.id).length));
    if (!row) return null;
    const box = one([...row.querySelectorAll('input[type="checkbox"]')]);
    if (!box || box.disabled) return false;
    return box.checked || click(one(all(row,'label.custom-checkbox')));
  }
  if (request.op === 'acceptSelection') {
    const picker = window.__tuyanPromotionPicker;
    if (!searchArea || search.value !== scope.product || picker?.root !== selection ||
        picker.search !== search || picker.product !== scope.product) return null;
    const pattern = new RegExp('^确认选择\\s*\\(' + request.count + '\\)$');
    return click(one(all(searchArea,'button,[role="button"]').filter(node => pattern.test(text(node)))));
  }

  const matching = all(document,'tr').filter(row => exact(row,'span,div,p','商品ID：'+scope.product).length);
  const summary = one(matching.filter(row => !/规格ID：/.test(text(row))));
  const rows = all(document,'tr').filter(row => /规格ID：/.test(text(row)) &&
    all(row,'input[placeholder="请输入促销价"]').length);
  function viewport() {
    if (request.picker) return selection;
    let parent = (rows[0] || summary)?.parentElement;
    while (parent && !(/auto|scroll/.test(getComputedStyle(parent).overflowY) && parent.scrollHeight > parent.clientHeight)) parent = parent.parentElement;
    return parent;
  }
  if (request.op === 'top' || request.op === 'scroll') {
    const port = viewport();
    if (!port) return false;
    const before = port.scrollTop;
    port.scrollTop = request.op === 'top' ? 0 : before + Math.max(20,Math.floor(port.clientHeight * 0.6));
    return port.scrollTop !== before;
  }
  if (request.op === 'expandPrices') {
    if (rows.length) return true;
    return click(summary && one(all(summary.cells?.[0] || summary,'span.d-icon')));
  }
  const cents = value => {
    const match = /^([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(value.trim());
    return match ? String(BigInt(match[1])*100n + BigInt((match[2] || '').padEnd(2,'0'))) : null;
  };
  const records = [];
  for (const row of rows) {
    const id = text(row).match(/规格ID：([a-f0-9]{24})/)?.[1];
    const sellerItem = exact(row,'span,div,p','商品ID：'+scope.product);
    const field = one(all(row,'input[placeholder="请输入促销价"]'));
    if (!id || !sellerItem.length || !field) return null;
    records.push({id,field,price:cents(field.value),empty:!field.value.trim()});
  }
  if (request.op === 'rows') return records.map(({id,price,empty})=>({id,price,empty}));
  if (request.op !== 'price') return null;
  const row = one(records.filter(row => row.id === request.id));
  if (!row) return null;
  if (request.before === null ? !row.empty : row.price !== request.before) return false;
  return input(row.field,request.value);
})
