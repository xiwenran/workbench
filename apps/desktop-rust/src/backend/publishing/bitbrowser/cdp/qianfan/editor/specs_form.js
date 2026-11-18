((scope, request) => {
  if (location.origin !== scope.origin || location.pathname !== scope.path ||
      location.search !== scope.search || location.hash) return null;
  const shown = element => element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility === 'visible';
  if ([...document.querySelectorAll('.d-modal-mask,[role="dialog"],[class*="captcha"]')].some(element =>
    shown(element) && /当前页面已失效|页面过期提醒|登录|安全验证|验证码/.test(element.innerText || ''))) return null;
  const headers = document.querySelectorAll('header,[role="banner"],.ark-header,.d-layout-header,.layout-header,.header,[class*="ark-header"]');
  if (![...headers].some(header => [...header.querySelectorAll('span,a,button,div,p')].some(element =>
    shown(element) && (element.innerText || '').trim() === scope.shop))) return null;
  if (!(document.body?.innerText || '').replace(/\s+/g, '').includes(scope.category)) return null;

  const areas = [...document.querySelectorAll('.goods-variants')].filter(shown);
  if (areas.length !== 1) return null;
  const area = areas[0];
  const variants = [...area.querySelectorAll('.variant-info')].filter(shown);
  if (variants.length > 1) return null;
  const inputs = [...area.querySelectorAll('input[placeholder="请输入规格值"]')].filter(shown);
  const names = inputs.map(input => input.value).filter(Boolean);
  const text = element => (element.innerText || '').trim();
  const one = list => list.length === 1 ? list[0] : null;
  const expectedNames = () => JSON.stringify(names) === JSON.stringify(request.before);
  function localClick(element) {
    if (!element || !element.isConnected || !shown(element) || element.closest('a[href]')) return false;
    const button = element.closest('button,input');
    if (button && (button.disabled || button.type === 'submit' || button.type === 'reset')) return false;
    if (element.getAttribute('aria-disabled') === 'true') return false;
    element.click();
    return true;
  }
  function set(element, value) {
    if (!element?.isConnected || element.disabled || element.readOnly) return false;
    if (location.origin !== scope.origin || location.pathname !== scope.path ||
        location.search !== scope.search || location.hash) return false;
    if (element.value === value) return true;
    const prototype = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
    element.dispatchEvent(new Event('input', {bubbles:true}));
    element.dispatchEvent(new Event('change', {bubbles:true}));
    return true;
  }

  switch (request.op) {
    case 'names':
      return {names, group: variants.length === 1};
    case 'remove': {
      if (!expectedNames() || !names.length) return null;
      const controls = [...area.querySelectorAll('.variant-info-main .delete-icon')].filter(shown);
      if (controls.length !== inputs.filter(input => input.value).length) return null;
      const target = inputs.find(input => input.value === names.at(-1));
      const owner = target?.closest('div[id^="anchor-cell-variantValue"]');
      const anchored = owner ? one(controls.filter(control => owner.contains(control))) : null;
      const group = target?.closest('.variant-info-main');
      const remove = anchored || (group && controls.every(control => group.contains(control)) &&
        inputs.filter(input => input.value).every(input => group.contains(input)) ? controls.at(-1) : null);
      return localClick(remove);
    }
    case 'kind': {
      if (variants.length) return true;
      if (names.length) return null;
      const labels = [...area.querySelectorAll('button,span,label,div')]
        .filter(element => shown(element) && text(element) === '套装规格');
      return localClick(one(labels.filter(element => !labels.some(other => other !== element && element.contains(other)))));
    }
    case 'add': {
      if (!expectedNames() || !variants.length || names.includes(request.name)) return null;
      const input = one(inputs.filter(input => input.value === ''));
      if (!input || input.disabled || input.readOnly) return null;
      input.focus();
      if (!input.isConnected || input.value !== '') return null;
      if (!set(input, request.name)) return null;
      input.blur();
      return true;
    }
  }

  const priceHeading = cell => ['价格','销售价','销售价格','售价'].includes(text(cell)
    .replace(/\s/g, '').replace(/（/g, '(').replace(/）/g, ')').replace(/\(元\)$/, ''));
  const tables = [...document.querySelectorAll('table')].filter(table => shown(table) &&
    [...(table.tHead?.rows || [])].some(row => [...row.cells].some(priceHeading)));
  const table = one(tables);
  if (!table) return null;
  if (request.op === 'top' || request.op === 'scroll') {
    let port = table.parentElement;
    while (port && !(getComputedStyle(port).overflowY.match(/auto|scroll/) && port.scrollHeight > port.clientHeight)) {
      port = port.parentElement;
    }
    port = port || document.scrollingElement;
    if (!port) return false;
    const previous = port.scrollTop;
    port.scrollTop = request.op === 'top' ? 0 : previous + Math.max(1, Math.floor(port.clientHeight * 0.65));
    return port.scrollTop !== previous;
  }
  if (!expectedNames()) return null;
  const row = one([...table.querySelectorAll('tbody tr')].filter(row => {
    const first = row.cells[0];
    return first && shown(row) && [first, ...first.querySelectorAll('span,div,a')]
      .some(element => shown(element) && text(element) === request.name);
  }));
  if (!row) return null;
  const enable = one([...row.querySelectorAll('.sku-enabled-btn')].filter(shown));
  const state = enable ? text(enable) : '';
  if (!['启用','不启用'].includes(state)) return null;
  if (request.op === 'enable') return state === '不启用' || localClick(enable);
  if (state !== '不启用') return {disabled:true};

  const headersForRow = [...table.tHead.rows].filter(header => header.cells.length === row.cells.length &&
    [...header.cells].every(cell => cell.colSpan === 1 && cell.rowSpan === 1));
  const indexes = new Set(headersForRow.flatMap(header => [...header.cells].filter(priceHeading).map(cell => cell.cellIndex)));
  if (indexes.size !== 1 || [...row.cells].some(cell => cell.colSpan !== 1)) return null;
  const price = one([...row.cells[[...indexes][0]].querySelectorAll('input[placeholder="请输入"]')].filter(shown));
  const stock = one([...row.querySelectorAll('[id$="-stock"] input')].filter(shown));
  const field = prefix => one([...row.querySelectorAll('input[placeholder],textarea[placeholder]')]
    .filter(input => shown(input) && input.placeholder.startsWith(prefix)));
  const link = field('请输入准确的发货内容链接');
  const note = field('请输入准确的发货内容说明');
  const fields = [price,stock,link,note];
  if (fields.some(input => !input || input.disabled || input.readOnly)) return null;
  const values = fields.map(input => input.value);
  if (request.op === 'write') {
    if (JSON.stringify(values) !== JSON.stringify(request.values)) return null;
    const desired = [request.sku.price,request.sku.stock,request.sku.link,request.sku.note];
    return fields.every((input,index) => set(input, desired[index]));
  }
  if (request.op !== 'read') return null;
  const cents = /^([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(price.value.trim());
  const inventory = /^([0-9]+)(?:\.0+)?$/.exec(stock.value.trim());
  return {
    values,
    priceFen:cents ? String(BigInt(cents[1]) * 100n + BigInt((cents[2] || '').padEnd(2, '0'))) : null,
    stock:inventory ? String(BigInt(inventory[1])) : null,
    link:link.value,note:note.value,
  };
})
