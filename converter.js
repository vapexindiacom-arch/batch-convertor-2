"use strict";

const get = id => document.getElementById(id);
const normalized = value => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const textOf = value => String(value ?? '').trim();
const first = (...values) => values.find(Boolean) || '';
const cash = amount => (amount / 100).toFixed(2);
const shipwayMoney = amount => cash(amount).replace(/\.00$/, '');
const productKey = (sku, name) => sku ? 'sku:' + sku : 'name:' + name;
const pendingStatuses = new Set(['pending', 'payment pending', 'pending payment']);
const codShippingMethod = /^(standard|express) cod(?: |$)/;
const codMethod = /\b(?:cod|cash on delivery)\b/;
const expressAdvance = 9900;
const standardShippingFee = 13000;
const taxValueColumn = /^tax \d+ value$/;

function delhiverySKU(productKey) {
  // FNV-1a keeps the same Shopify product's alias stable across batches.
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(productKey)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return 'Gift-' + hash.toString(36).toUpperCase();
}

function parseCSV(source, label) {
  const raw = source.replace(/^\uFEFF/, '');
  const records = [];
  let fields = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  function endRecord() {
    fields.push(cell);
    if (fields.some(value => value.trim() !== '')) records.push(fields);
    fields = [];
    cell = '';
    closed = false;
  }

  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (!quoted && char === '\uFEFF' && (index === 0 || /[\r\n]/.test(raw[index - 1]))) continue;
    if (quoted) {
      if (char !== '"') cell += char;
      else if (raw[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (char === ',') {
      fields.push(cell);
      cell = '';
      closed = false;
    } else if (char === '\r' || char === '\n') {
      endRecord();
      if (char === '\r' && raw[index + 1] === '\n') index += 1;
    } else if (char === '"' && !cell && !closed) {
      quoted = true;
    } else if (char === '"' || closed) {
      throw new Error(label + ' has invalid CSV quoting. Download a fresh CSV.');
    } else {
      cell += char;
    }
  }
  if (quoted) throw new Error(label + ' has an unterminated quoted field.');
  if (cell || fields.length || closed) endRecord();
  const header = records.shift();
  if (!header || header.length < 2) throw new Error(label + ' must be a comma-separated CSV.');
  return {header, rows: records};
}

function money(value) {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fractional = ''] = value.split('.');
  const amount = Number(whole) * 100 + Number(fractional.padEnd(2, '0'));
  return Number.isSafeInteger(amount) ? amount : null;
}

function digits(value) {
  return value.replace(/^'/, '').replace(/[\s()-]+/g, '');
}

function phone(value) {
  return digits(value).replace(/^(?:\+91|0091|91)(?=\d{10}$)/, '').replace(/^0(?=\d{10}$)/, '');
}

function oneValue(record, key) {
  return textOf(record.get(normalized(key)));
}

function hasCodPaidMarker(cell) {
  for (const match of cell.matchAll(/\bcod[\s_-]+paid\b/gi)) {
    const before = cell.slice(0, match.index);
    const after = cell.slice(match.index + match[0].length);
    if (/\b(?:not|never|awaiting|if)[ \t]*[:=-]?[ \t]*$/i.test(before)) continue;
    if (/^[ \t]*(?:\?|[:=–-]?[ \t]*(?:not|pending|later|unverified|false|no)\b)/i.test(after)) continue;
    const statedAmount = after.match(/^[ \t]*[:=,–-]?[ \t]*(?:(?:₹|rs\.?|inr)[ \t]*)?(\d+(?:\.\d+)?)(?!\d|\.\d)/i)?.[1];
    if (statedAmount !== undefined && Number(statedAmount) !== 99) continue;
    return true;
  }
  return false;
}

function readPaymentNote(notes) {
  const lines = notes.split(/[\r\n;|]+/);
  const codTypes = new Set(lines.map(line => normalized(line)
    .match(/^(?:(?:shipping|delivery)(?: (?:method|type))? )?(standard|express) cod\b/)?.[1]).filter(Boolean));
  const paidInFullByUpi = lines.some(line => /^(?:(?:fully paid|paid in full|full payment (?:received|verified)) (?:via|by|on|through) upi|upi (?:fully paid|paid in full|full payment (?:received|verified)))\b/.test(normalized(line)));
  const advanceReceived = lines.some(line => {
    const entry = line.trim().replace(/^express\s+cod\b\s*[:,–-]?\s*/i, '');
    return /^(?:(?:₹|rs\.?|inr)?\s*99(?:\.00)?(?:\s+advance(?: payment)?)?\s+(?:received|paid)|advance(?: payment)?\s+(?:of\s+)?(?:₹|rs\.?|inr)?\s*99(?:\.00)?\s+(?:received|paid))(?:\s+via\s+upi)?(?:\s*[,–-]?\s+(?:rest|remaining|balance)\b.*|\.?)$/i.test(entry);
  });
  return {codTypes, paidInFullByUpi, advanceReceived};
}

function orderKey(value) {
  return textOf(value).replace(/^#\s*/, '').toLowerCase();
}

function groupShopify(csv) {
  const keys = csv.header.map(normalized);
  const required = ['Name', 'Financial Status', 'Fulfillment Status', 'Currency', 'Total', 'Lineitem name', 'Lineitem quantity', 'Lineitem price', 'Shipping Name', 'Shipping Address1', 'Shipping City', 'Shipping Zip', 'Shipping Country'];
  const missing = required.filter(field => !keys.includes(normalized(field)));
  if (missing.length) throw new Error('Use Shopify’s Orders CSV. Missing ' + missing.join(', ') + '.');

  const orderNumberIndex = keys.indexOf('name');
  const paymentStatusIndex = keys.indexOf('financial status');
  const paidOrderNumbers = new Set(csv.rows.filter(row => normalized(textOf(row[paymentStatusIndex])) === 'paid').map(row => orderKey(row[orderNumberIndex])));
  const confirmedAdvanceOrders = new Set();
  const seenRows = new Set();
  const grouped = new Map();
  for (const [index, cells] of csv.rows.entries()) {
    if (cells.length !== keys.length) throw new Error('Shopify CSV record ' + (index + 2) + ' has the wrong number of columns.');
    const record = new Map();
    keys.forEach((key, column) => {
      const value = textOf(cells[column]);
      if (key && value && !record.has(key)) record.set(key, value);
    });
    const name = oneValue(record, 'Name');
    if (!name) throw new Error('Shopify CSV record ' + (index + 2) + ' has no order number.');
    const key = orderKey(name);
    if (cells.some(hasCodPaidMarker)) confirmedAdvanceOrders.add(key);
    const signature = JSON.stringify([key, ...cells.filter((_, column) => column !== orderNumberIndex).map(textOf)]);
    if (seenRows.has(signature)) continue;
    seenRows.add(signature);
    const nameOnLine = oneValue(record, 'Lineitem name');
    const quantity = oneValue(record, 'Lineitem quantity');
    const price = money(oneValue(record, 'Lineitem price'));
    if (paidOrderNumbers.has(key)) {
      const rowStatus = normalized(oneValue(record, 'Financial Status'));
      const completeLine = nameOnLine && /^[1-9]\d*$/.test(quantity) && price !== null;
      const hasOrderUpdate = [
        'Fulfillment Status', 'Canceled at', 'Cancelled at', 'Refunded Amount', 'Notes'
      ].some(field => oneValue(record, field));
      if ((!rowStatus || pendingStatuses.has(rowStatus)) && !completeLine && !hasOrderUpdate) continue;
    }
    if (!grouped.has(key)) grouped.set(key, {key, name, header: new Map(), lines: [], conflicts: new Set(), notes: new Set(), lineIds: new Map()});
    const order = grouped.get(key);
    if (name.startsWith('#')) order.name = name;
    for (const [key, value] of record) {
      if (key.startsWith('lineitem') || /^tax \d /.test(key)) continue;
      if (!order.header.has(key)) order.header.set(key, value);
      else if (['id', 'total', 'currency', 'shipping name', 'shipping address1', 'shipping address2', 'shipping zip', 'shipping phone', 'shipping city', 'shipping country', 'shipping province', 'shipping province name', 'financial status', 'fulfillment status', 'shipping', 'shipping method', 'outstanding balance', 'discount amount', 'taxes', 'cancelled at', 'canceled at'].includes(key) && order.header.get(key) !== value) order.conflicts.add(key);
    }
    if (oneValue(record, 'Notes')) order.notes.add(oneValue(record, 'Notes'));
    if (!nameOnLine && !quantity) continue;
    const requiresShipping = normalized(oneValue(record, 'Lineitem requires shipping'));
    const shippable = !['false', 'no', '0'].includes(requiresShipping);
    const advanceLine = /^Partial Payment for /i.test(nameOnLine);
    if (!shippable && !advanceLine) continue;
    const sku = oneValue(record, 'Lineitem SKU');
    const line = {
      title: nameOnLine,
      sku, key: productKey(sku, nameOnLine),
      quantity, shippable, advanceLine,
      price,
      discount: money(oneValue(record, 'Lineitem discount')),
      tax: [...record].filter(([key]) => taxValueColumn.test(key)).reduce((sum, [, value]) => sum + (money(value) ?? 0), 0)
    };
    const lineId = oneValue(record, 'Lineitem ID');
    if (lineId) {
      const existing = order.lineIds.get(lineId);
      if (existing) {
        if (JSON.stringify(existing) !== JSON.stringify(line)) order.conflicts.add('lineitem id');
        continue;
      }
      order.lineIds.set(lineId, line);
    } else if (csv.blocks) {
      order.lineBlocks ??= new Map();
      const itemSignature = JSON.stringify(line);
      const block = csv.blocks[index];
      const priorBlock = order.lineBlocks.get(itemSignature);
      if (priorBlock !== undefined && priorBlock !== block) continue;
      order.lineBlocks.set(itemSignature, block);
    }
    order.lines.push(line);
  }
  if (!grouped.size) throw new Error('The Shopify CSV contains no orders.');
  return {grouped, confirmedAdvanceOrders};
}

function readShopify({grouped, confirmedAdvanceOrders}, carrier) {
  const config = carriers[carrier];
  const isCod = !config.isShipway;
  const manual = config.manual;
  const convertToStandard = manual === 'standard';
  const review = carrier === 'review';

  const orders = [];
  const skipped = [];
  for (const source of grouped.values()) {
    const order = {...source};
    const value = key => oneValue(order.header, key);
    const fulfillment = normalized(value('Fulfillment Status'));
    const status = normalized(value('Financial Status'));
    const total = money(value('Total'));
    const shipping = money(value('Shipping'));
    const balanceText = value('Outstanding Balance');
    const balance = money(balanceText);
    const fullyPaid = status === 'paid' && (!balanceText || balance === 0);
    const refund = value('Refunded Amount');
    const method = value('Payment Method');
    const shippingMethod = value('Shipping Method');
    const methodName = normalized(shippingMethod);
    const shippingType = methodName === 'cod fee' ? 'standard' : methodName.match(codShippingMethod)?.[1];
    const notes = [...order.notes].join('\n');
    const paymentNote = readPaymentNote(notes);
    const [notedType] = paymentNote.codTypes;
    const codType = shippingType || notedType;
    const codOrder = Boolean(codType) || [shippingMethod, method].some(name => codMethod.test(normalized(name)));
    const paidCodStatus = codOrder && status === 'paid';
    if (manual && codType !== (isCod ? 'express' : 'standard')) continue;
    const conflictingCodType = paymentNote.codTypes.size > 1 || (shippingType && notedType && shippingType !== notedType);
    const unpaid = pendingStatuses.has(status);
    const collectable = unpaid || status === 'partially paid';
    const reviewPrepaid = !paidCodStatus && !fullyPaid && paymentNote.paidInFullByUpi && (collectable || status === 'paid');
    const advanceConfirmed = paymentNote.advanceReceived || confirmedAdvanceOrders.has(order.key);
    const deposit = /^partial_payment_variants:\s*\[[^\]]+\]/im.test(value('Note Attributes'));
    const expressDeposit = convertToStandard || (codType === 'express' || paymentNote.paidInFullByUpi) && deposit;
    const advanceLines = expressDeposit ? order.lines.filter(line => line.advanceLine) : [];
    const usableAdvance = advanceLines.every(line => line.price !== null && /^[1-9]\d*$/.test(line.quantity));
    const advanceLineAmount = usableAdvance
      ? advanceLines.reduce((sum, line) => sum + line.price * Number(line.quantity) - (line.discount ?? 0), 0)
      : 0;
    order.lines = order.lines.filter(line => line.shippable && !(expressDeposit && line.advanceLine));
    const cancelled = first(value('Canceled at'), value('Cancelled at'));
    const country = normalized(value('Shipping Country'));
    const prepaid = paidCodStatus || fullyPaid || reviewPrepaid;
    const prepaidRoute = codOrder && !paidCodStatus ? 'Payment recorded in Notes. Mark the order Paid in Shopify for Shipway.' : 'Prepaid order goes to Shipway';
    let reason = '';
    if (cancelled || ['canceled', 'cancelled'].includes(fulfillment) || ['canceled', 'cancelled'].includes(status)) reason = 'Cancelled';
    else if (isCod && !codType) reason = prepaid ? prepaidRoute : 'Choose Standard COD or Express COD in Shipping Method or Notes';
    else if (isCod && codType === 'express' && prepaid) reason = prepaidRoute;
    else if (convertToStandard && advanceConfirmed) reason = 'Express COD advance is already recorded';
    else if (convertToStandard && !unpaid) reason = 'Shopify Financial Status must be Pending to switch to Standard COD';
    else if (isCod && !manual && codType === 'express' && !advanceConfirmed) reason = 'Express COD: ₹99 advance is not confirmed in the Shopify CSV';
    else if (!isCod && !manual && codOrder && !paidCodStatus) reason = 'COD orders need Financial Status Paid for Shipway prepaid';
    else if (!isCod && !manual && !prepaid) reason = 'The CSV must show Paid with no outstanding balance or contain a full UPI payment note';
    let holdReason = '';
    if ((isCod || manual) && conflictingCodType) holdReason = 'Standard and Express COD conflict in Shipping Method or Notes';
    else if (isCod && prepaid) holdReason = prepaidRoute;
    else if (!order.lines.length) holdReason = 'No shippable items';
    else if (fulfillment !== 'unfulfilled') holdReason = 'Check fulfillment status (' + (fulfillment || 'blank') + ')';
    else if (value('Currency').toUpperCase() !== 'INR' || !['in', 'india'].includes(country)) holdReason = 'Outside domestic INR scope';
    else if (['refunded', 'partially refunded', 'voided', 'expired'].includes(status) || (refund && money(refund) !== 0)) holdReason = 'Refunded, voided, expired, or requires refund review';
    else if (order.conflicts.size) holdReason = 'Conflicting order data in export';
    if (!reason && holdReason && !(isCod && codType === 'standard')) reason = holdReason;
    if (reason && !review) {
      skipped.push({key: order.key, name: order.name, reason});
      continue;
    }
    const address1 = first(value('Shipping Address1'), value('Shipping Street'));
    const address2 = value('Shipping Address2');
    const recipient = value('Shipping Name');
    const [givenName = '', ...familyName] = recipient.split(/\s+/);
    const placedDate = value('Created at').match(/^\d{4}-\d{2}-\d{2}\b/)?.[0];
    Object.assign(order, {
      status, method, shippingMethod, notes, total, shipping, codType, advanceLineAmount, reviewPrepaid,
      holdReason: review ? (cancelled || reason === 'Cancelled' ? 'Cancelled' : holdReason) : holdReason,
      paidCodStatus, advanceConfirmed, fullyPaid, shopifyId: value('Id'),
      codTypeFromNote: !shippingType && Boolean(notedType),
      standardBalance: balanceText ? balance : total,
      orderDiscount: money(value('Discount Amount')),
      orderTax: money(value('Taxes')),
      values: {
        id: order.name,
        name: recipient,
        firstName: first(value('Shipping First Name'), givenName),
        lastName: first(value('Shipping Last Name'), familyName.join(' ')),
        email: value('Email'),
        country: 'India',
        date: placedDate ? '[' + placedDate + ']' : '',
        phone: phone(first(value('Shipping Phone'), value('Phone'))),
        address1, address2,
        city: value('Shipping City'), pin: digits(value('Shipping Zip')),
        state: first(value('Shipping Province Name'), value('Shipping Province'))
      }
    });
    if (convertToStandard) {
      const lines = order.lines.map(line => ({...line, quantity: Number(line.quantity)}));
      const base = advanceLines.length ? (usableAdvance ? reconcileAmounts(order, lines)?.total : null) : total;
      if (!Number.isSafeInteger(base) || base <= 0 || !Number.isSafeInteger(base + standardShippingFee)) {
        skipped.push({key: order.key, name: order.name, reason: 'Check the order total and any separate advance line in Shopify'});
        continue;
      }
      if (balanceText && (balance === null || balance < base)) {
        skipped.push({key: order.key, name: order.name, reason: 'Outstanding balance suggests a payment or needs review'});
        continue;
      }
      order.standardBalance = base + standardShippingFee;
    } else if (isCod && codType === 'express') {
      const amounts = reconcileAmounts(order, order.lines.map(line => ({...line, quantity: Number(line.quantity)})), expressAdvance);
      order.expressBalance = amounts ? amounts.total - expressAdvance : null;
    }
    orders.push(order);
  }
  return {orders, skipped};
}

const templateHeader = "*Sale Order Number,*Pickup Location Name,*Transport Mode,*Payment Mode,COD Amount,*Customer Name,*Customer Phone,*Shipping Address Line1,Shipping Address Line2,*Shipping City,*Shipping State,*Shipping Pincode,*Item Sku Code,*Item Sku Name,*Quantity Ordered,Packaging Type,*Unit Item Price,Length (cm),Breadth (cm),Height (cm),Weight (gm),Fragile Shipment,Discount Type,Discount Value,Tax Class Code,Customer Email,Billing Address same as Shipping Address,Billing Address Line1,Billing Address Line2,Billing City,Billing State,Billing Pincode,e-Way Bill Number,Seller Name,Seller GST Number,Seller Address Line1,Seller Address Line2,Seller City,Seller State,Seller Pincode,Select NDD";
const templateSources = new Map([
  ["*Sale Order Number", "id"],
  ["*Pickup Location Name", "pickup"],
  ["*Transport Mode", "transport"],
  ["*Payment Mode", "mode"],
  ["COD Amount", "cod"],
  ["*Customer Name", "name"],
  ["*Customer Phone", "phone"],
  ["*Shipping Address Line1", "address1"],
  ["Shipping Address Line2", "address2"],
  ["*Shipping City", "city"],
  ["*Shipping State", "state"],
  ["*Shipping Pincode", "pin"],
  ["*Item Sku Code", "sku"],
  ["*Item Sku Name", "product"],
  ["*Quantity Ordered", "qty"],
  ["*Unit Item Price", "price"],
  ["Length (cm)", "length"],
  ["Breadth (cm)", "breadth"],
  ["Height (cm)", "height"],
  ["Weight (gm)", "weight"],
]);
const templateColumns = parseCSV(templateHeader, "Delhivery template").header.map(header => ({
  header, key: templateSources.get(header), required: header.startsWith("*")
}));

function readDelhiveryCOD(csv) {
  const keys = csv.header.map(normalized);
  const required = ['Sale Order Number', 'Payment Mode', 'Item Sku Code', 'Item Sku Name', 'Quantity Ordered', 'Unit Item Price'];
  const missing = required.filter(field => !keys.includes(normalized(field)));
  if (missing.length) throw new Error('Use a Delhivery bulk-order CSV or the original Shopify Orders CSV. Missing ' + missing.join(', ') + '.');

  const grouped = new Map();
  const seenRows = new Set();
  const orderFields = ['payment mode', 'cod amount', 'customer name', 'customer phone', 'customer email',
    'shipping address line1', 'shipping address line2', 'shipping city', 'shipping state', 'shipping pincode',
    'length cm', 'breadth cm', 'height cm', 'weight gm', 'order date', 'created at', 'cod type', 'shipping method'];
  for (const [index, cells] of csv.rows.entries()) {
    if (cells.length !== keys.length) throw new Error('Delhivery CSV record ' + (index + 2) + ' has the wrong number of columns.');
    const record = new Map(keys.map((key, column) => [key, cells[column]]));
    const value = key => oneValue(record, key);
    const name = value('Sale Order Number');
    if (!name) throw new Error('Delhivery CSV record ' + (index + 2) + ' has no sale order number.');
    const key = orderKey(name);
    const signature = JSON.stringify([key, ...cells.filter((_, column) => keys[column] !== 'sale order number').map(textOf)]);
    if (seenRows.has(signature)) continue;
    seenRows.add(signature);
    if (!grouped.has(key)) grouped.set(key, {key, name, fields: new Map(), lines: [], conflict: false, unsupportedPricing: false});
    const order = grouped.get(key);
    for (const key of orderFields) {
      const current = value(key);
      if (!current) continue;
      const previous = order.fields.get(key);
      if (!previous) order.fields.set(key, current);
      else if (previous !== current) order.conflict = true;
    }
    order.unsupportedPricing ||= Boolean(value('Tax Class Code')) || Boolean(value('Discount Value')) && money(value('Discount Value')) !== 0;
    const sku = value('Item Sku Code');
    const title = value('Item Sku Name');
    order.lines.push({
      title, sku, key: productKey(sku, title), quantity: value('Quantity Ordered'),
      price: money(value('Unit Item Price')), discount: null, tax: 0
    });
  }
  if (!grouped.size) throw new Error('The Delhivery CSV contains no orders.');

  const orders = [];
  const skipped = [];
  for (const order of grouped.values()) {
    const value = key => oneValue(order.fields, key);
    const mode = normalized(value('Payment Mode'));
    const codType = normalized(first(value('COD Type'), value('Shipping Method'))).match(codShippingMethod)?.[1];
    if (!['cod', 'cash on delivery', 'standard cod'].includes(mode) || codType === 'express') {
      skipped.push({key: order.key, name: order.name, reason: 'Use the Shopify Orders CSV to route this shipment'});
      continue;
    }
    if (order.conflict || order.unsupportedPricing) {
      skipped.push({key: order.key, name: order.name, reason: order.conflict ? 'Conflicting details across Delhivery CSV rows' : 'Use the Shopify Orders CSV to retain the original tax and discounts'});
      continue;
    }
    const recipient = value('Customer Name');
    const [givenName = '', ...familyName] = recipient.split(/\s+/);
    const total = money(value('COD Amount'));
    const date = first(value('Order Date'), value('Created at')).match(/^\[?(\d{4}-\d{2}-\d{2})\b/)?.[1];
    orders.push({
      key: order.key, name: order.name, codType: 'standard', lines: order.lines, total, shipping: 0, orderDiscount: 0, orderTax: 0,
      fromDelhivery: true, status: 'Delhivery CSV', method: 'COD',
      weight: value('Weight (gm)'),
      dimensions: {length: value('Length (cm)'), breadth: value('Breadth (cm)'), height: value('Height (cm)')},
      values: {
        id: order.name, name: recipient, firstName: givenName, lastName: familyName.join(' '),
        email: value('Customer Email'), country: 'India', date: date ? '[' + date + ']' : '',
        phone: phone(value('Customer Phone')), address1: value('Shipping Address Line1'),
        address2: value('Shipping Address Line2'), city: value('Shipping City'), pin: digits(value('Shipping Pincode')), state: value('Shipping State')
      }
    });
  }
  return {orders, skipped};
}

const shipwayHeader = "*Order ID,Order Tags,Warehouse ID,*SKU,*Product Name,*Product Price(Inclusive of all taxes),Product Discount,*Product Quantity,Order Discount,Shipping Amount,*Order Total Amount,*Payment Type,*Order Date,*Order Dead Weight(g),*Length(cm),*Breadth(cm),*Height(cm),*Shipping:FirstName,*Shipping:LastName,*Shipping:Phone,*Shipping:Email,*Shipping:Address,Shipping:Address2,*Shipping:Pincode,*Shipping:City,*Shipping:State,*Shipping:Country,Billing:FirstName,Billing:LastName,Billing:Phone,Billing:Address,Billing:Address2,Billing:Pincode,Billing:City,Billing:State,Billing:Country,Order Confirmation,Address Confirmation";
const shipwayKeys = ["id",null,"warehouse","sku","product","price","productDiscount","qty","orderDiscount","shipping","total","mode","date","weight","length","breadth","height","firstName","lastName","phone","email","address1","address2","pin","city","state","country",null,null,null,null,null,null,null,null,null,null,null];
const shipwayColumns = parseCSV(shipwayHeader, "Shipway template").header.map((header, index) => ({
  header, key: shipwayKeys[index], required: header.startsWith("*")
}));
const delhiveryFormat = {
  name: 'Delhivery',
  header: templateHeader,
  columns: templateColumns,
  instructions: 'Upload the CSV in Delhivery One under Forward Orders → Upload Bulk Orders.'
};
const shipwayFormat = {
  name: 'Shipway',
  isShipway: true,
  header: shipwayHeader,
  columns: shipwayColumns,
  instructions: 'Import the CSV in Shipway, then choose Blue Dart in Shipway.'
};
const carriers = {
  review: shipwayFormat,
  delhivery: {
    ...delhiveryFormat,
    title: 'Delhivery One',
    routing: 'Standard COD uses the amount due. For Express COD, “COD paid” can appear in any CSV field on that order. The ₹99 advance is deducted once.'
  },
  'express-manual': {
    ...delhiveryFormat,
    title: 'Manual Express COD',
    manual: 'express',
    filename: 'delhivery-express-cod-bulk-orders.csv',
    routing: 'Review the payment for each order and tick ₹99 paid to include it. The Delhivery CSV deducts the advance from the amount to collect.'
  },
  'express-standard': {
    ...delhiveryFormat,
    title: 'Express to Standard COD',
    manual: 'standard',
    filename: 'delhivery-express-to-standard-cod.csv',
    routing: 'Confirm the ₹99 advance has not been received and select each order to convert. The Delhivery COD amount includes ₹130 shipping per selected order.'
  },
  shipway: {
    ...shipwayFormat,
    title: 'Shipway',
    routing: 'COD orders with Shopify Financial Status “Paid” export as prepaid.'
  },
  'cod-prepaid': {
    ...shipwayFormat,
    title: 'COD Paid via UPI',
    manual: 'upi',
    filename: 'shipway-cod-paid-via-upi.csv',
    routing: 'Verify that the original order was Standard COD and that the full amount was paid by UPI. Only checked orders export as prepaid.'
  }
};
const transportModes = new Set(["Surface", "Express"]);
const pickupLocation = "Shrirampur";
const shipwayWarehouseId = '102770'; // Serampore N
const defaultDimensions = {length: '23', breadth: '18', height: '4'};
const settingsKey = "shopify-delhivery-shipping-settings";
const requiredOrderFields = [['name', 'recipient name'], ['address1', 'address'], ['city', 'city'], ['state', 'state']];
const missingEmailPlaceholder = 'test@example.com';
const danger = /^[=+@-]|^[\t\r\n]/;

function cell(row, content, className = '') {
  const td = row.insertCell();
  td.className = className;
  if (content instanceof Node) td.append(content);
  else td.textContent = content;
  return td;
}

function choice(items, label) {
  const select = document.createElement('select');
  select.setAttribute('aria-label', label);
  for (const [value, text] of items) select.add(new Option(text, value));
  return select;
}

function input(label, value = '', numeric = false) {
  const field = document.createElement('input');
  field.type = 'text';
  field.value = value;
  field.setAttribute('aria-label', label);
  if (numeric) field.inputMode = 'decimal';
  return field;
}


function verificationLabel(text, orderName) {
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.setAttribute('aria-label', text + ' for ' + orderName);
  const label = document.createElement('label');
  label.className = 'check hint';
  label.append(checkbox, text);
  return {label, checkbox};
}


function renderImportedPayment(order) {
  const wrap = document.createElement('div');
  wrap.className = 'payment-review';
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Shipping and discount';
  details.append(summary);
  const fields = [
    ['total', 'Full order total (₹)', order.total === null ? '' : cash(order.total)],
    ['date', 'Original order date', order.values.date.slice(1, -1)],
    ['shipping', 'Shipping charged (₹)', '0'],
    ['discount', 'Order discount (₹)', '0']
  ];
  if (!order.values.lastName) fields.push(['lastName', 'Recipient last name', '']);
  order.paymentFields = {};
  for (const [key, text, value] of fields) {
    const label = document.createElement('label');
    label.className = 'hint';
    const field = input(text + ' for ' + order.name, value, key !== 'date' && key !== 'lastName');
    if (key === 'date') {
      field.type = 'date';
      field.value = value;
    }
    label.append(text, field);
    order.paymentFields[key] = field;
    (key === 'shipping' || key === 'discount' ? details : wrap).append(label);
  }
  wrap.append(details);
  return wrap;
}


function orderPayment(order, carrier, errors) {
  if (order.total === null) errors.add('Missing or invalid Shopify checkout total');
  const config = carriers[carrier];
  if (config.isShipway) {
    if (order.reviewPrepaid && !order.upiControl?.checked) errors.add('Verify the full UPI payment before exporting as prepaid');
    if (order.fromDelhivery && !order.upiControl?.checked) errors.add('Confirm the full amount shown against the UPI payment');
    return {mode: 'P'};
  }
  const convertToStandard = config.manual === 'standard';
  const express = order.codType === 'express' && !convertToStandard;
  const amount = express ? order.expressBalance : order.standardBalance;
  const maxAmount = convertToStandard && order.total !== null ? order.total + standardShippingFee : order.total;
  if (!(amount > 0 && amount <= maxAmount)) {
    errors.add(express ? 'Check the Shopify order value and the ₹99 Express COD advance' : 'Check the outstanding Standard COD balance in Shopify');
  }
  return {mode: 'COD', cod: amount > 0 ? cash(amount) : ''};
}

function reconcileAmounts(order, lines, advance = 0) {
  const shipping = order.shipping ?? 0;
  const lineDiscount = lines.reduce((sum, line) => sum + (line.discount ?? 0), 0);
  const orderDiscount = order.orderDiscount ?? 0;
  const tax = order.orderTax ?? 0;
  const gross = lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
  const totals = [order.total];
  // COD King may include the advance as a separate line in the exported checkout total.
  if (Number.isSafeInteger(order.advanceLineAmount) && order.advanceLineAmount > 0 && order.advanceLineAmount <= order.total) {
    totals.unshift(order.total - order.advanceLineAmount);
  }
  // Some exports carry only the remaining balance in Total while retaining full product prices.
  if (advance && !order.advanceLineAmount && order.total !== null) {
    totals.push(order.total + advance);
  }
  for (const total of totals) {
    if (total === null) continue;
    for (const addTax of tax ? [false, true] : [false]) {
      const discounts = gross + (addTax ? tax : 0) + shipping - total;
      if (discounts !== orderDiscount && discounts !== orderDiscount + lineDiscount) continue;
      if (discounts < lineDiscount) continue;
      if (addTax && lines.reduce((sum, line) => sum + line.tax, 0) !== tax) continue;
      const amounts = lines.map(line => ({
        price: line.price + (addTax ? line.tax / line.quantity : 0),
        discount: (line.discount ?? 0) / line.quantity
      }));
      if (amounts.some(({price, discount}) => !Number.isInteger(price) || !Number.isInteger(discount) || discount > price)) continue;
      return {total, shipping, orderDiscount: discounts - lineDiscount, amounts};
    }
  }
  return null;
}

function compileBatch(state, carrier, transport = '', routes = new Map()) {
  const {columns, manual, isShipway} = carriers[carrier];
  const warehouse = isShipway ? shipwayWarehouseId : '';
  if (!isShipway && !transportModes.has(transport)) {
    return {errors: ['Choose a Delhivery transport mode.'], rows: [], count: 0};
  }

  const errors = [];
  const rows = [];
  const usedSKUs = new Map();
  let count = 0;
  for (const order of state.orders) {
    count += 1;
    const orderErrors = new Set();
    for (const [key, label] of requiredOrderFields) {
      if (!order.values[key]) orderErrors.add('Missing shipping ' + label);
    }
    if (!/^\d{10}$/.test(order.values.phone)) orderErrors.add('Shipping phone must have ten digits');
    if (!/^[1-9]\d{5}$/.test(order.values.pin)) orderErrors.add('Shipping PIN must have six digits');
    const weight = textOf(order.weightControl.value);
    if (!/^\d+$/.test(weight) || !Number.isSafeInteger(Number(weight)) || Number(weight) < 1) {
      orderErrors.add('Enter the packed weight as a positive whole number in grams');
    }
    const dimensions = {};
    for (const [dimension, control] of Object.entries(order.dimensionControls)) {
      const value = textOf(control.value);
      if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) || !Number.isFinite(Number(value)) || Number(value) <= 0) {
        orderErrors.add('Enter a positive packed ' + dimension + ' in cm');
      } else {
        dimensions[dimension] = String(Number(value));
      }
    }
    const linesBySKU = new Map();
    for (const line of order.lines) {
      const product = state.products.get(line.key);
      const sku = textOf(product.skuControl.value);
      const name = textOf(product.nameControl.value);
      if (!sku || !name) orderErrors.add('Enter a SKU and accurate contents name for ' + line.title);
      if (sku && usedSKUs.has(sku) && usedSKUs.get(sku) !== line.key) orderErrors.add('SKU ' + sku + ' maps to more than one Shopify product');
      if (sku) usedSKUs.set(sku, line.key);
      const quantity = Number(line.quantity);
      if (!line.title || !/^\d+$/.test(line.quantity) || !Number.isSafeInteger(quantity) || quantity <= 0 ||
          line.price === null) {
        orderErrors.add('Missing product title, invalid quantity, or invalid price for ' + (line.title || 'an item'));
      }
      const previous = linesBySKU.get(sku);
      if (previous) {
        if (previous.price !== line.price || previous.discount !== line.discount || line.discount > 0) {
          orderErrors.add('Repeated SKU ' + sku + ' has pricing or discount details that need review in Shopify');
        }
        previous.quantity += quantity;
        previous.tax += line.tax;
      } else {
        linesBySKU.set(sku, {...line, sku, name, quantity});
      }
    }
    const lines = [...linesBySKU.values()];
    let shippingOrder = order;
    if (order.fromDelhivery) {
      const {total, shipping, discount, date, lastName} = order.paymentFields;
      const paidTotal = money(textOf(total.value));
      const shippingCharge = money(textOf(shipping.value));
      const orderDiscount = money(textOf(discount.value));
      const orderDate = textOf(date.value);
      if (!paidTotal) orderErrors.add('Enter the full order total you verified against the UPI payment');
      if (shippingCharge === null || orderDiscount === null) orderErrors.add('Enter valid shipping and discount amounts');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate)) orderErrors.add('Enter the original order date');
      shippingOrder = {
        ...order, total: paidTotal, shipping: shippingCharge, orderDiscount,
        values: {...order.values, date: orderDate ? '[' + orderDate + ']' : '', lastName: first(textOf(lastName?.value), order.values.lastName)}
      };
    }
    const paidExpressAdvance = order.paidCodStatus && order.codType === 'express' ? expressAdvance : 0;
    const fees = isShipway ? reconcileAmounts(shippingOrder, lines, paidExpressAdvance) : null;
    if (isShipway && !fees) orderErrors.add(order.fromDelhivery
      ? 'Item prices, shipping and discount must add up to the full total. Use the original Shopify CSV if it contains additional tax or discounts.'
      : 'Shipway needs prices, discounts and tax that reconcile to the Shopify order total. Review the amounts in Shopify.');
    const pay = orderPayment(shippingOrder, routes.get(order.key) ?? carrier, orderErrors);
    for (const [index, line] of lines.entries()) {
      const fields = {
        ...shippingOrder.values, ...pay, ...dimensions, pickup: pickupLocation, transport, warehouse, weight, sku: line.sku, product: line.name,
        qty: String(line.quantity), price: line.price === null ? '' : cash(line.price)
      };
      if (fees) {
        fields.price = shipwayMoney(fees.amounts[index].price);
        fields.productDiscount = cash(fees.amounts[index].discount);
        fields.orderDiscount = shipwayMoney(fees.orderDiscount);
        fields.shipping = shipwayMoney(fees.shipping);
        fields.total = cash(fees.total);
      }
      const row = columns.map(column => {
        let output = column.key ? textOf(fields[column.key]) : '';
        if (!output && column.required && column.key === 'email') output = missingEmailPlaceholder;
        if (column.required && !output) orderErrors.add('Missing required value for ' + column.header);
        if (output && danger.test(output)) orderErrors.add('Review the first character in ' + column.header + ' before exporting');
        return output;
      });
      rows.push(row);
    }
    errors.push(...[...orderErrors].map(message => order.name + ' · ' + message));
  }
  if (!count) errors.push(manual === 'express' ? 'Tick ₹99 paid for at least one Express COD order.'
    : manual === 'standard' ? 'Select at least one unpaid Express COD order to convert.'
    : manual === 'upi' ? 'Confirm full UPI payment for at least one Standard COD order.'
    : 'There are no orders selected for export.');
  return {errors, rows, count};
}

function formatCSV(rows, carrier) {
  const quote = value => /[",\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
  return [carriers[carrier].header, ...rows.map(row => row.map(quote).join(','))].join('\r\n') + '\r\n';
}


const sectionConfig = {
  delhivery: {
    title: 'Delhivery',
    caption: 'Standard COD and Express COD with the ₹99 advance recorded.',
    format: 'delhivery'
  },
  shipway: {
    title: 'Shipway',
    caption: 'Prepaid orders and COD marked Paid in Shopify. Choose Blue Dart in Shipway.',
    format: 'shipway'
  },
  'express-manual': {
    title: 'Manual Express COD',
    caption: 'Verify a ₹99 advance or convert an unpaid Express order to Standard COD with ₹130 shipping.',
    format: 'express-manual',
    type: 'express',
    filename: 'delhivery-manual-express-orders.csv'
  },
  'cod-prepaid': {
    title: 'COD Paid via UPI',
    caption: 'Select Standard COD orders you verified were paid in full. Export them as Shipway prepaid.',
    format: 'cod-prepaid',
    type: 'standard'
  }
};

function inputKind(header) {
  const keys = new Set(header.map(value => normalized(textOf(value).replace(/^\uFEFF/, ''))));
  if (['name', 'financial status', 'lineitem name'].every(key => keys.has(key))) return 'shopify';
  if (['sale order number', 'payment mode', 'item sku name'].every(key => keys.has(key))) return 'delhivery';
  return '';
}

function mergeOrderFiles(files) {
  const groups = new Map();
  let block = 0;
  for (const {source, name} of files) {
    const parsed = parseCSV(source, name);
    let columns;
    let group;
    for (const cells of [parsed.header, ...parsed.rows]) {
      const kind = inputKind(cells);
      if (kind) {
        block += 1;
        columns = cells.map(value => textOf(value).replace(/^\uFEFF/, ''));
        if (!groups.has(kind)) groups.set(kind, {header: new Map(), records: []});
        group = groups.get(kind);
        for (const column of columns) {
          const key = normalized(column);
          if (key && !group.header.has(key)) group.header.set(key, column);
        }
        continue;
      }
      if (!group) throw new Error(name + ' needs a Shopify Orders or Delhivery bulk-order header.');
      if (cells.length !== columns.length) {
        throw new Error(name + ' has a row with ' + cells.length + ' columns. Expected ' + columns.length + ' after its latest header.');
      }
      const record = new Map();
      columns.forEach((header, index) => {
        const key = normalized(header);
        const value = textOf(cells[index]);
        if (key && value && !record.has(key)) record.set(key, value);
      });
      group.records.push({record, block});
    }
  }
  return new Map([...groups].filter(([, group]) => group.records.length).map(([kind, group]) => [kind, {
    header: [...group.header.values()],
    rows: group.records.map(({record}) => [...group.header.keys()].map(key => record.get(key) ?? '')),
    blocks: group.records.map(row => row.block)
  }]));
}

function buildBatch(files) {
  const inputs = mergeOrderFiles(files);
  const batch = new Map();
  if (inputs.has('shopify')) {
    const source = groupShopify(inputs.get('shopify'));
    const review = readShopify(source, 'review').orders;
    for (const order of review) {
      batch.set(order.key, {order, candidates: new Map(), reasons: new Map(), selection: '', excluded: new Set()});
    }
    for (const carrier of ['delhivery', 'shipway', 'express-manual', 'express-standard', 'cod-prepaid']) {
      const {orders, skipped} = readShopify(source, carrier);
      for (const order of orders) {
        const entry = batch.get(order.key);
        const expressPaidInFull = carrier === 'express-manual' && entry.order.paidCodStatus;
        if (order.holdReason || expressPaidInFull) {
          entry.reasons.set(carrier, order.holdReason || 'Full payment is recorded');
        } else {
          entry.candidates.set(carrier, order);
        }
      }
      for (const {key, reason} of skipped) batch.get(key).reasons.set(carrier, reason);
    }
  }
  const source = inputs.get('delhivery');
  if (source) {
    const {orders, skipped} = readDelhiveryCOD(source);
    for (const order of orders) {
      if (batch.has(order.key)) continue;
      batch.set(order.key, {order, candidates: new Map([['cod-prepaid', order]]), reasons: new Map(),
        selection: '', excluded: new Set()});
    }
    for (const {key, name, reason} of skipped) {
      if (!batch.has(key)) batch.set(key, {order: {key, name, holdReason: reason}, candidates: new Map(),
        reasons: new Map(), selection: '', excluded: new Set()});
    }
  }
  if (!batch.size) throw new Error('The selected CSV files contain no orders.');
  for (const entry of batch.values()) {
    entry.automatic = ['shipway', 'delhivery'].find(carrier => entry.candidates.has(carrier)) ?? '';
  }
  return batch;
}

function routeOf(entry) {
  if (entry.exported) return entry.exported;
  if (entry.selection) return entry.selection;
  return entry.excluded.has(entry.automatic) ? '' : entry.automatic;
}

function queueOf(route) {
  return route === 'express-standard' ? 'express-manual' : route;
}

function searchTerms(value) {
  return [...new Set(value.split(/[\s,;]+/).map(orderKey).filter(Boolean))];
}

function matchesOrder(order, terms) {
  if (!terms.length) return true;
  const ids = [order.key, orderKey(order.shopifyId)].filter(Boolean);
  return terms.some(term => ids.includes(term));
}
