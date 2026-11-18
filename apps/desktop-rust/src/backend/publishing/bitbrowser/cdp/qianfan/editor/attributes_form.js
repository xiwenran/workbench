((scope, request) => {
  if (location.origin !== scope.origin || location.pathname !== scope.path ||
      location.search !== scope.search || location.hash) return null;
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
  const all = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const text = el => (el.innerText || '').trim();
  const one = list => list.length === 1 ? list[0] : null;
  const exact = (root, selector, label) => all(root, selector).filter(el => text(el) === label);
  const leaf = list => one(list.filter(el => !list.some(other => el !== other && el.contains(other))));
  const headers = all(document, 'header,[role="banner"],.ark-header,.d-layout-header,.layout-header,.header,[class*="ark-header"]');
  if (!headers.some(header => exact(header, 'span,a,button,div,p', scope.shop).length) ||
      !(document.body?.innerText || '').replace(/\s+/g, '').includes(scope.category)) return null;
  if (all(document, '.d-modal-mask,[role="dialog"],[class*="captcha"]').some(el =>
    /当前页面已失效|页面过期提醒|登录|安全验证|验证码/.test(text(el)))) return null;
  const line = label => one(all(document, '.FormItemLine').filter(row => exact(row, 'label,span,p,div', label).length));
  const pages = line('页数范围');
  const listing = line('开售时间');
  const service = line('售后服务');
  const select = pages && one(all(pages, '.d-select-wrapper'));
  const manual = listing && one([...listing.querySelectorAll('input[type="radio"][value="2"]')]);
  const returns = service && one([...service.querySelectorAll('input[type="checkbox"]')]);
  if (!select || !manual || (!returns && !scope.saved)) return null;

  const matchesPages = exact(select, 'span,div,input', request.pages).some(element =>
    !element.closest('.custom-option-content,.d-select-dropdown,[role="option"]')) ||
    [...select.querySelectorAll('input')].some(input => input.readOnly && input.value === request.pages);
  if (request.op === 'read') {
    return {pages:matchesPages,manual:manual.checked,returns:returns?.checked ?? null};
  }
  function click(element, root) {
    const control = element?.closest('button,input');
    if (!element?.isConnected || !root.contains(element) || !visible(element) ||
        element.closest('a[href]') || element.getAttribute('aria-disabled') === 'true' ||
        (control && (control.disabled || ['submit','reset'].includes(control.type)))) return false;
    element.click();
    return true;
  }
  if (request.op === 'manual') {
    return manual.checked || click(leaf(exact(listing,'label,span,div','不设置，手工上架开售')),listing);
  }
  if (request.op === 'returns') {
    return !returns.checked || click(leaf(exact(service,'label,span,div','支持七天无理由退货')),service);
  }
  const menus = all(document,'.d-select-dropdown,[role="listbox"]');
  if (request.op === 'pagesOpen') {
    if (matchesPages) return true;
    if (menus.length || !click(select,pages)) return false;
    window.__tuyanPageRangeControl = select;
    return true;
  }
  if (request.op !== 'pagesChoose') return null;
  if (matchesPages) return true;
  if (window.__tuyanPageRangeControl !== select) return false;
  const menu = one(menus.filter(el => !menus.some(other => other !== el && el.contains(other))));
  if (!menu) return null;
  const option = one(exact(menu,'.custom-option-content',request.pages));
  if (option) return click(option,menu);
  const custom = one(all(menu,'input[placeholder="请输入自定义名称，回车即添加"]'));
  if (!custom || custom.disabled || custom.readOnly || !custom.isConnected ||
      !custom.closest('.d-select-dropdown,[role="listbox"],.d-select-wrapper')) return null;
  const original = custom.value;
  if (original && original !== request.pages) return null;
  custom.focus();
  if (!custom.isConnected || custom.value !== original) return null;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(custom,request.pages);
  custom.dispatchEvent(new Event('input',{bubbles:true}));
  custom.dispatchEvent(new Event('change',{bubbles:true}));
  const enter = new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:false,cancelable:true});
  enter.preventDefault();
  custom.dispatchEvent(enter);
  return true;
})
