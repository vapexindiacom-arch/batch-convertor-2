'use strict';

const queues = new Map();
let batch = new Map();
let loadRevision = 0;
let previousFiles = [];

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function invalidate(queue) {
  queue.prepared = null;
  const {download, preview, result, output} = queue.ui;
  download.disabled = true;
  preview.open = false;
  preview.hidden = true;
  result.hidden = true;
  output.replaceChildren();
}

function amountLabel(amount) {
  return amount === null || amount === undefined ? '—' : '₹' + cash(amount);
}

function formatName(route) {
  if (route === 'express-standard') return 'Standard COD · +₹130 shipping';
  if (route === 'express-manual') return 'Express COD · ₹99 deducted';
  return 'Prepaid';
}

function createParcel(entry) {
  const {order} = entry;
  const weightControl = input('Packed weight in grams for ' + order.name, order.weight || '450');
  weightControl.inputMode = 'numeric';
  const dimensionControls = Object.fromEntries(Object.entries(defaultDimensions).map(([dimension, value]) =>
    [dimension, input('Packed ' + dimension + ' in cm for ' + order.name, order.dimensions?.[dimension] || value, true)]));
  return {weightControl, dimensionControls};
}

function removeOrSwitch(entry, route) {
  if (entry.exported || !entry.candidates.has(route)) return;
  entry.selection = entry.selection === route ? '' : route;
  refreshBatch();
}

function renderOrder(queue, entry, route) {
  const order = entry.candidates.get(route);
  entry.parcel ??= createParcel(entry);
  Object.assign(order, entry.parcel);
  const row = queue.ui.orders.insertRow();
  cell(row, order.name, 'num');
  const status = [
    order.paidCodStatus ? 'Paid · prepaid' : order.status || 'Status missing', order.method, order.shippingMethod,
    order.codTypeFromNote ? 'COD type from Notes' : '', order.shipping == null ? '' : 'Shipping ' + amountLabel(order.shipping)
  ].filter(Boolean).join(' · ');
  const info = cell(row, status);
  if (order.notes) {
    const details = element('details');
    details.append(element('summary', 'Shopify notes'), element('p', order.notes, 'hint order-notes'));
    info.append(details);
  }
  if (order.fromDelhivery && !order.paymentFields) order.paymentReview = renderImportedPayment(order);
  const original = route === 'express-standard' ? order.standardBalance - standardShippingFee : order.total;
  cell(row, order.paymentReview ?? amountLabel(original), 'num order-amount');

  const dispatch = element('div');
  if (queue.config.type) {
    const options = [['express-manual', formatName('express-manual')], ['express-standard', formatName('express-standard')]]
      .filter(([format]) => entry.candidates.has(format));
    if (options.length > 1 && !entry.exported) {
      const type = choice(options, 'Conversion for ' + order.name);
      type.value = route;
      type.addEventListener('change', () => removeOrSwitch(entry, type.value));
      dispatch.append(type);
    } else {
      dispatch.append(element('span', formatName(route)));
    }
    if (route === 'cod-prepaid' && !order.upiControl) order.upiControl = {checked: true};
    if (order.fromDelhivery) {
      if (!order.upiLabel) {
        const {label, checkbox} = verificationLabel('Confirmed the full UPI amount', order.name);
        checkbox.checked = true;
        order.upiControl = checkbox;
        order.upiLabel = label;
        order.paymentFields.total.addEventListener('input', () => { checkbox.checked = false; });
      }
      dispatch.append(order.upiLabel);
    }
  } else {
    dispatch.append(element('span', route === 'shipway' ? 'Prepaid'
      : order.codType === 'express' ? 'Express COD' : 'Standard COD'));
    if (order.reviewPrepaid) {
      if (!order.upiControl) {
        const {label, checkbox} = verificationLabel('I verified the full UPI payment', order.name);
        order.upiControl = checkbox;
        order.upiLabel = label;
      }
      dispatch.append(order.upiLabel);
    }
  }
  if (entry.exported) {
    dispatch.append(element('p', 'CSV downloaded', 'hint'));
  } else {
    const actions = element('div', '', 'controls');
    const remove = element('button', queue.config.type ? 'Deselect' : 'Exclude', 'quiet');
    remove.type = 'button';
    remove.setAttribute('aria-label', remove.textContent + ' ' + order.name);
    remove.addEventListener('click', () => {
      if (queue.config.type) entry.selection = '';
      else entry.excluded.add(route);
      refreshBatch();
    });
    actions.append(remove);
    dispatch.append(actions);
  }
  cell(row, dispatch);
  if (!carriers[route].isShipway) {
    const balance = order.codType === 'express' && route !== 'express-standard' ? order.expressBalance : order.standardBalance;
    cell(row, balance > 0 ? amountLabel(balance) : 'Check Shopify balance', 'num');
  }
  cell(row, order.weightControl);
  const dimensions = element('div', '', 'parcel-dimensions');
  dimensions.append(...Object.values(order.dimensionControls));
  cell(row, dimensions);
}

function productEditor(queue, line, imported) {
  const sku = carriers[queue.config.format].isShipway && line.sku ? line.sku : delhiverySKU(line.key);
  return {
    title: line.title, sku: line.sku,
    skuControl: input(carriers[queue.config.format].name + ' SKU for ' + line.title, sku),
    nameControl: input('Contents name for ' + line.title, imported ? line.title : ''),
    copyControl: Object.assign(document.createElement('input'), {type: 'checkbox', checked: true})
  };
}

function renderProducts(queue) {
  const {products, copyTools, copyStatus} = queue.ui;
  const active = new Map();
  for (const [entry, route] of queue.assigned) {
    const order = entry.candidates.get(route);
    for (const line of order.lines) {
      if (!queue.productCache.has(line.key)) queue.productCache.set(line.key, productEditor(queue, line, order.fromDelhivery));
      active.set(line.key, queue.productCache.get(line.key));
    }
  }
  queue.products = active;
  products.replaceChildren();
  copyTools.hidden = active.size < 2;
  copyStatus.textContent = '';
  for (const [index, item] of [...active.values()].entries()) {
    const row = products.insertRow();
    cell(row, item.title + (item.sku ? ' · ' + item.sku : ''));
    cell(row, item.skuControl);
    item.nameControl.placeholder = 'Type the contents name';
    const contents = cell(row, item.nameControl);
    if (index) {
      const label = element('label', '', 'check hint');
      item.copyControl.setAttribute('aria-label', 'Use first description for ' + item.title);
      label.append(item.copyControl, 'Use first description');
      contents.append(label);
    }
  }
}

function copyContents(queue) {
  const [firstProduct, ...rest] = queue.products.values();
  const description = textOf(firstProduct.nameControl.value);
  if (!description) {
    queue.ui.copyStatus.textContent = 'Enter the first product description.';
    firstProduct.nameControl.focus();
    return;
  }
  const blank = rest.filter(product => product.copyControl.checked && !textOf(product.nameControl.value));
  for (const product of blank) product.nameControl.value = description;
  if (blank.length) invalidate(queue);
  queue.ui.copyStatus.textContent = blank.length ? 'Filled ' + blank.length + ' product descriptions.' : 'No selected descriptions are blank.';
}

function setPickerOpen(queue, open) {
  queue.ui.searchPanel.hidden = !open;
  queue.ui.toggleSearch.setAttribute('aria-expanded', String(open));
  queue.ui.toggleSearch.textContent = open ? 'Hide results' : 'Browse orders';
  if (open) renderPicker(queue);
}

function pickerRoute(queue) {
  return queue.key === 'express-manual' ? queue.ui.bulkRoute.value : 'cod-prepaid';
}

function renderPicker(queue) {
  const {matches, search, searchCount, selectAll} = queue.ui;
  const previousFocus = matches.contains(document.activeElement) ? document.activeElement.dataset.orderKey : '';
  const scrollTop = matches.scrollTop;
  const targets = searchTerms(search.value);
  const hits = queue.review.filter(entry => matchesOrder(entry.order, targets));
  const action = pickerRoute(queue);
  const selectable = hits.filter(entry => !entry.exported && !entry.selection && entry.candidates.has(action));
  queue.pickable = selectable;
  selectAll.disabled = !targets.length || !selectable.length;
  const found = new Set(hits.flatMap(entry => [entry.order.key, orderKey(entry.order.shopifyId)]));
  const unmatched = targets.filter(term => !found.has(term)).length;
  searchCount.textContent = hits.length + (hits.length === 1 ? ' match' : ' matches') +
    (unmatched ? ' · ' + unmatched + ' IDs not found' : '') + ' · ' + selectable.length + ' available to select';

  const fragment = document.createDocumentFragment();
  let focus;
  for (const entry of hits) {
    const {order} = entry;
    const assigned = queueOf(routeOf(entry));
    const selected = assigned === queue.key && Boolean(entry.selection || entry.exported);
    const checkbox = Object.assign(document.createElement('input'), {
      type: 'checkbox', checked: selected, disabled: Boolean(entry.exported) || (!selected && !entry.candidates.has(action))
    });
    checkbox.dataset.orderKey = order.key;
    checkbox.setAttribute('aria-label', 'Select ' + order.name + ' in ' + queue.config.title);
    checkbox.addEventListener('change', () => {
      entry.selection = checkbox.checked ? action : '';
      refreshBatch();
    });
    if (previousFocus === order.key) focus = checkbox;
    const description = entry.exported ? 'CSV downloaded · ' + queues.get(assigned).config.title
      : selected ? formatName(entry.selection)
      : !entry.candidates.has(action) ? entry.reasons.get(action) || order.holdReason || 'Needs review in Shopify'
      : assigned ? 'Currently in ' + queues.get(assigned).config.title
      : order.advanceConfirmed ? '₹99 advance recorded' : order.status || 'Review payment';
    const label = element('label', '', 'match');
    label.append(checkbox, element('strong', order.name), element('span', description, 'hint'));
    fragment.append(label);
  }
  if (!hits.length) fragment.append(element('p', 'No matching orders in this section.', 'match hint'));
  matches.replaceChildren(fragment);
  matches.scrollTop = scrollTop;
  if (focus && !focus.disabled) focus.focus({preventScroll: true});
}

function refreshBatch() {
  const assignments = new Map([...queues.keys()].map(key => [key, []]));
  const held = [];
  for (const entry of batch.values()) {
    const route = routeOf(entry);
    if (route) assignments.get(queueOf(route)).push([entry, route]);
    else if (!entry.excluded.size) held.push(entry);
  }
  for (const queue of queues.values()) {
    const next = assignments.get(queue.key);
    const changed = !queue.assigned || next.length !== queue.assigned.length ||
      next.some(([entry, route], index) => entry !== queue.assigned[index][0] || route !== queue.assigned[index][1]);
    queue.assigned = next;
    const count = queue.assigned.length;
    queue.ui.count.textContent = count + ' assigned';
    queue.ui.body.hidden = !batch.size;
    queue.ui.validate.disabled = !count;
    queue.ui.orderReview.hidden = !count;
    queue.ui.productReview.hidden = !count;
    queue.ui.empty.hidden = Boolean(count);
    if (changed) {
      invalidate(queue);
      queue.ui.orders.replaceChildren();
      for (const [entry, route] of next) renderOrder(queue, entry, route);
      renderProducts(queue);
      if (count && queue.config.type) queue.ui.orderReview.open = true;
    }
    if (queue.config.type) {
      queue.review = [...batch.values()].filter(entry => entry.order.codType === queue.config.type);
      queue.ui.empty.textContent = queue.review.length
        ? 'Search or browse ' + queue.review.length + (queue.config.type === 'express' ? ' Express COD orders.' : ' Standard COD orders.')
        : 'No ' + (queue.config.type === 'express' ? 'Express' : 'Standard') + ' COD orders in this upload.';
      if (!queue.ui.searchPanel.hidden) renderPicker(queue);
    } else {
      queue.ui.empty.textContent = 'No orders assigned to this export.';
    }
    const excluded = [...batch.values()].filter(entry => entry.excluded.has(queue.key) && !routeOf(entry));
    queue.restore.hidden = !excluded.length;
    queue.restore.disabled = !excluded.length;
    queue.restore.textContent = 'Restore ' + excluded.length + ' excluded ' + (excluded.length === 1 ? 'order' : 'orders');
  }
  get('held-details').hidden = !held.length;
  get('held-summary').textContent = held.length + (held.length === 1 ? ' order awaiting review or omitted' : ' orders awaiting review or omitted');
  get('held-orders').replaceChildren(...held.map(entry => {
    const {order} = entry;
    const reason = order.holdReason || (order.fromDelhivery ? 'Confirm Standard COD and full UPI payment'
      : order.codType === 'express' && (entry.candidates.has('express-manual') || entry.candidates.has('express-standard'))
        ? 'Review payment in Manual Express COD'
        : entry.candidates.has('cod-prepaid') ? 'Review payment in COD Paid via UPI'
        : entry.reasons.get('delhivery') || entry.reasons.get('shipway') || 'Check the payment and shipping method');
    return element('li', order.name + ' · ' + reason, 'hint');
  }));
}

function compileQueue(queue) {
  // The two Express conversions share Delhivery columns and SKU validation.
  const orders = queue.assigned.map(([entry, route]) => entry.candidates.get(route));
  const routes = new Map(queue.assigned.map(([entry, route]) => [entry.order.key, route]));
  return compileBatch({orders, products: queue.products}, queue.config.format, queue.ui.transport.value, routes);
}

function validateQueue(queue) {
  invalidate(queue);
  if (!queue.assigned?.length) return;
  const {errors, rows, count} = compileQueue(queue);
  const {result, output, preview, download, productReview, settings} = queue.ui;
  result.hidden = false;
  if (errors.length) {
    result.className = 'error hint';
    const list = element('ul');
    list.append(...errors.map(error => element('li', error)));
    result.replaceChildren(element('p', 'Resolve ' + errors.length + (errors.length === 1 ? ' issue.' : ' issues.')), list);
    if (errors.some(error => error.includes('transport mode'))) settings.open = true;
    if (errors.some(error => error.includes('SKU and accurate contents name'))) productReview.open = true;
    return;
  }
  const previewRows = carriers[queue.config.format].isShipway ? rows : rows.slice(0, 10);
  result.className = 'ok hint';
  result.textContent = count + (count === 1 ? ' order' : ' orders') + ' · ' + rows.length + ' CSV rows. ' +
    (previewRows.length < rows.length ? 'Preview shows the first ' + previewRows.length + ' rows.' : 'Review the CSV below.');
  const headings = output.createTHead().insertRow();
  for (const {header} of carriers[queue.config.format].columns) {
    const heading = element('th', header);
    heading.scope = 'col';
    headings.append(heading);
  }
  const body = output.createTBody();
  for (const values of previewRows) {
    const row = body.insertRow();
    for (const value of values) cell(row, value);
  }
  queue.prepared = {csv: formatCSV(rows, queue.config.format), orders: [...queue.assigned]};
  preview.hidden = false;
  preview.open = true;
  download.disabled = false;
}

function downloadQueue(queue) {
  if (!queue.prepared) return;
  const {csv, orders} = queue.prepared;
  if (orders.some(([entry, route]) => routeOf(entry) !== route)) {
    invalidate(queue);
    return;
  }
  const url = URL.createObjectURL(new Blob([csv], {type: 'text/csv;charset=utf-8'}));
  const link = element('a');
  link.href = url;
  link.download = queue.config.filename ?? carriers[queue.config.format].filename ?? queue.key + '-bulk-orders.csv';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  let newlyExported = false;
  for (const [entry, route] of orders) {
    if (entry.exported) continue;
    entry.exported = route;
    newlyExported = true;
  }
  if (newlyExported) {
    queue.ui.orders.replaceChildren();
    for (const [entry, route] of orders) renderOrder(queue, entry, route);
    for (const manual of queues.values()) {
      if (manual.config.type && !manual.ui.searchPanel.hidden) renderPicker(manual);
    }
  }
}

function createQueue(key, config) {
  const panel = get('queue-template').content.firstElementChild.cloneNode(true);
  const parts = Object.fromEntries([...panel.querySelectorAll('[data-part]')].map(node =>
    [node.dataset.part.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), node]));
  const carrier = carriers[config.format];
  const queue = {key, config, ui: parts, productCache: new Map(), review: []};
  panel.id = 'queue-' + key;
  parts.title.id = panel.id + '-title';
  panel.setAttribute('aria-labelledby', parts.title.id);
  parts.title.textContent = config.title;
  parts.caption.textContent = config.caption;
  parts.searchPanel.id = panel.id + '-matches';
  parts.toggleSearch.setAttribute('aria-controls', parts.searchPanel.id);
  parts.settings.hidden = Boolean(carrier.isShipway);
  parts.pickup.value = pickupLocation;
  parts.codHeading.hidden = Boolean(carrier.isShipway);
  parts.searchArea.hidden = !config.type;
  parts.bulkSetting.hidden = key !== 'express-manual';
  parts.skuHeading.textContent = carrier.name + ' SKU';
  parts.download.textContent = 'Download ' + carrier.name + ' CSV';
  const jump = element('a', config.title);
  jump.href = '#' + panel.id;
  get('queue-nav').append(jump);
  get('sections').append(panel);

  const restore = element('button', '', 'quiet');
  restore.hidden = true;
  restore.type = 'button';
  parts.empty.after(restore);
  restore.addEventListener('click', () => {
    for (const entry of batch.values()) entry.excluded.delete(key);
    refreshBatch();
  });
  queue.restore = restore;

  try {
    const choices = JSON.parse(localStorage.getItem(settingsKey) || '{}');
    const transport = choices[key] || choices.transport;
    if (transportModes.has(transport)) parts.transport.value = transport;
  } catch { /* Settings are optional when storage is unavailable. */ }
  parts.transport.addEventListener('change', () => {
    try {
      const choices = JSON.parse(localStorage.getItem(settingsKey) || '{}');
      localStorage.setItem(settingsKey, JSON.stringify({...choices, [key]: parts.transport.value}));
    } catch { /* The form still holds the choice for the current batch. */ }
  });
  const invalidateOnEdit = event => {
    if (!parts.searchArea.contains(event.target)) invalidate(queue);
  };
  parts.body.addEventListener('input', invalidateOnEdit);
  parts.body.addEventListener('change', invalidateOnEdit);
  parts.search.addEventListener('focus', () => setPickerOpen(queue, true));
  parts.search.addEventListener('input', () => setPickerOpen(queue, true));
  parts.searchArea.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !parts.searchPanel.hidden) {
      parts.toggleSearch.focus();
      setPickerOpen(queue, false);
    }
  });
  parts.toggleSearch.addEventListener('click', () => setPickerOpen(queue, parts.searchPanel.hidden));
  parts.bulkRoute.addEventListener('change', () => setPickerOpen(queue, true));
  parts.selectAll.addEventListener('click', () => {
    const action = pickerRoute(queue);
    for (const entry of queue.pickable) entry.selection = action;
    refreshBatch();
  });
  parts.copy.addEventListener('click', () => copyContents(queue));
  parts.validate.addEventListener('click', () => validateQueue(queue));
  parts.download.addEventListener('click', () => downloadQueue(queue));
  return queue;
}

async function loadFiles() {
  const revision = ++loadRevision;
  const selected = [...get('order-files').files];
  if (!selected.length) return;
  const message = get('file-message');
  message.hidden = false;
  message.className = 'hint';
  message.textContent = 'Reading order CSVs…';
  const previousValidated = new Map();
  for (const queue of queues.values()) {
    previousValidated.set(queue.key, !queue.ui.download.disabled);
    queue.ui.validate.disabled = true;
    queue.ui.download.disabled = true;
  }
  try {
    const decoder = new TextDecoder('utf-8', {fatal: true});
    const files = await Promise.all(selected.map(async file => {
      if (!/\.csv$/i.test(file.name)) throw new Error('Choose order files ending in .csv.');
      return {name: file.name, source: decoder.decode(await file.arrayBuffer())};
    }));
    if (revision !== loadRevision) return;
    if (files.length !== previousFiles.length || files.some(({source}, index) => source !== previousFiles[index])) {
      const imported = buildBatch(files);
      previousFiles = files.map(file => file.source);
      batch = imported;
      for (const queue of queues.values()) {
        queue.productCache.clear();
        queue.ui.search.value = '';
        setPickerOpen(queue, false);
        invalidate(queue);
      }
    }
    refreshBatch();
    for (const queue of queues.values()) queue.ui.download.disabled = !queue.prepared;
    get('queue-nav').hidden = false;
    message.textContent = 'Loaded ' + batch.size + (batch.size === 1 ? ' order from ' : ' unique orders from ') + files.map(file => file.name).join(', ') + '.';
    message.className = 'hint';
  } catch (error) {
    if (revision !== loadRevision) return;
    message.className = 'hint error';
    message.textContent = error.message + (batch.size ? ' The previous batch is still open.' : '');
    refreshBatch();
    for (const queue of queues.values()) queue.ui.download.disabled = !previousValidated.get(queue.key) || !queue.prepared;
  }
}

for (const [key, config] of Object.entries(sectionConfig)) queues.set(key, createQueue(key, config));
get('order-files').addEventListener('change', loadFiles);
