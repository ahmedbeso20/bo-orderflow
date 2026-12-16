'use strict';
// بيانات الحساب التجريبي: المنتجات والطلبات الأصلية + سجل مبيعات سنة كاملة لتبدو اللوحة واقعية
const { COURIERS, COD } = require('./domain');
const { nowIso } = require('./util');

const DAY = 86400000;
const arNum = (n) => String(n).replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d]);

const svgThumb = (bg, fg, icon) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" rx="20" fill="${bg}"/><text x="48" y="60" font-size="42" text-anchor="middle" fill="${fg}">${icon}</text></svg>`)}`;

// [الاسم، SKU، الأسواق، السعر، المخزون، التكلفة، الفئة، الصورة]
const PRODUCTS = [
  ['سماعة بلوتوث لاسلكية عازلة للضوضاء', '101-BT', 'anj', 450, 4, 250, 'إلكترونيات', svgThumb('#DCEFFC', '#0C5CA4', '🎧')],
  ['حافظة هاتف مقاومة للصدمات شفاف', '220-CS', 'an', 95, 12, 35, 'إكسسوارات', svgThumb('#E0F9F5', '#087F72', '📱')],
  ['شاحن سريع Gan بقدرة ٦٥ واط', '330-CH', 'aj', 320, 8, 185, 'إلكترونيات', svgThumb('#FEF3C7', '#B45309', '⚡')],
  ['ساعة ذكية رياضية ضد الماء IP68', '410-SW', 'anj', 990, 38, 610, 'ساعات ذكية', svgThumb('#DCEFFC', '#0C5CA4', '⌚')],
  ['كابل شحن قماشي USB-C سريع ٢ متر', '505-CB', 'an', 75, 115, 25, 'إكسسوارات', svgThumb('#E8EEF7', '#2B445E', '🔌')],
  ['باور بانك ٢٠٠٠٠ مللي أمبير شحن فائق', '612-PB', 'anj', 680, 26, 410, 'إلكترونيات', svgThumb('#E0F9F5', '#087F72', '🔋')],
  ['حامل لابتوب ألومنيوم قابل للطي', '718-ST', 'nj', 260, 19, 130, 'مكتب', svgThumb('#DCEFFC', '#0C5CA4', '💻')]
];

const RETURN_REASONS = [
  'العميل لم يرد على مندوب الشحن ٣ مرات',
  'تغيير رأي العميل عند الاستلام',
  'تأخر التوصيل عن الموعد المحدد',
  'العنوان غير واضح للمندوب'
];

// [السوق، العميل، المحافظة، الدفع، الشحن، قبل كم يوم، الحالة، [[رقم المنتج، الكمية]]]
const RECENT = [
  ['a', 'هبة إبراهيم', 'أسيوط', COD, 'بوسطة', 0, 0, [[5, 1]]],
  ['n', 'كريم عادل', 'القاهرة الجديدة', 'فودافون كاش', 'أرامكس', 0, 0, [[1, 1]]],
  ['j', 'نورا فتحي', 'الشرقية', COD, 'مايلرز', 1, 1, [[3, 1]]],
  ['a', 'أحمد محمد علي', 'القاهرة', COD, 'بوسطة', 1, 0, [[0, 1]]],
  ['n', 'سارة علي حسن', 'الجيزة', 'إنستاباي', 'أرامكس', 2, 1, [[2, 1]]],
  ['j', 'محمود حسن', 'الإسكندرية', COD, 'بوسطة', 3, 2, [[0, 2]]],
  ['a', 'منى سعيد', 'الدقهلية', COD, 'مايلرز', 4, 3, [[6, 1]]],
  ['n', 'خالد يوسف', 'الغربية', 'بطاقة بنكية', 'أرامكس', 5, 2, [[2, 1], [4, 1]]]
];

const FIRST = ['أحمد', 'محمد', 'محمود', 'مصطفى', 'خالد', 'كريم', 'عمر', 'يوسف', 'حسن', 'إبراهيم', 'هبة', 'نورا', 'سارة', 'منى', 'دينا', 'ياسمين', 'آية', 'ريم', 'هدى', 'فاطمة'];
const LAST = ['علي', 'حسن', 'إبراهيم', 'عبد الله', 'سعيد', 'فتحي', 'عادل', 'السيد', 'محمود', 'شحاتة', 'رمضان', 'جمال'];
const GOVS = [['القاهرة', 18], ['الجيزة', 14], ['الإسكندرية', 10], ['الدقهلية', 6], ['الشرقية', 6], ['الغربية', 5], ['القليوبية', 6], ['المنوفية', 4], ['أسيوط', 3], ['سوهاج', 3], ['المنيا', 3], ['البحيرة', 4], ['الفيوم', 2], ['بورسعيد', 2], ['السويس', 2], ['الإسماعيلية', 2], ['كفر الشيخ', 2], ['أسوان', 1]];
const MARKET_W = [['a', 52], ['n', 31], ['j', 17]];
const PAY_W = [[COD, 64], ['فودافون كاش', 11], ['إنستاباي', 10], ['بطاقة بنكية', 10], ['فوري', 5]];
const COURIER_W = [['بوسطة', 50], ['أرامكس', 30], ['مايلرز', 20]];
const PRODUCT_W = [16, 22, 14, 8, 24, 10, 6];

function rng(seed) { // مولّد أرقام شبه عشوائية ثابت (mulberry32)
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rand, list) => {
  let t = rand() * list.reduce((s, x) => s + x[1], 0);
  for (const [v, w] of list) if ((t -= w) < 0) return v;
  return list[list.length - 1][0];
};

async function seedDemo({ q, tx, cipher }, uid) {
  const now = Date.now();
  const rand = rng(uid * 7919 + 13);
  const enc = (v) => (cipher && v ? cipher.encrypt(String(v)) : String(v || ''));
  const phHash = (v) => (cipher && v ? cipher.blindIndex(String(v).replace(/[^\d+]/g, '')) : '');

  const batchInsertReturningIds = async (prefix, rowPlaceholder, rowsData, chunkSize = 100) => {
    const outIds = [];
    for (let i = 0; i < rowsData.length; i += chunkSize) {
      const slice = rowsData.slice(i, i + chunkSize);
      const placeholders = slice.map(() => rowPlaceholder).join(',');
      const params = [];
      for (const r of slice) params.push(...r);
      const res = await q(`${prefix} VALUES ${placeholders} RETURNING id`).all(...params);
      for (const row of res) outIds.push(Number(row.id));
    }
    return outIds;
  };

  const batchInsert = async (prefix, rowPlaceholder, rowsData, chunkSize = 250) => {
    for (let i = 0; i < rowsData.length; i += chunkSize) {
      const slice = rowsData.slice(i, i + chunkSize);
      const placeholders = slice.map(() => rowPlaceholder).join(',');
      const params = [];
      for (const r of slice) params.push(...r);
      await q(`${prefix} VALUES ${placeholders}`).run(...params);
    }
  };

  await tx(async () => {
    for (const t of ['orders', 'customers', 'products', 'payouts', 'plan_payments', 'notifications']) {
      await q(`DELETE FROM ${t} WHERE user_id = ?`).run(uid);
    }

    const stamp = nowIso();
    const productRows = PRODUCTS.map((p) => [uid, p[0], p[1], p[6], p[2], p[3], p[5], p[4], p[7], 'approved', 'seed', stamp, stamp]);
    const ids = await batchInsertReturningIds(
      'INSERT INTO products (user_id,name,sku,cat,markets,price,cost,stock,image,approval_status,source,created_at,updated_at)',
      '(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      productRows,
      50
    );

    const rows = []; // {t, market, customer, gov, pay, courier, status, lines}
    const person = () => `${FIRST[Math.floor(rand() * FIRST.length)]} ${LAST[Math.floor(rand() * LAST.length)]}`;

    for (const [market, customer, gov, pay, courier, daysAgo, status, lines] of RECENT) {
      rows.push({ t: now - daysAgo * DAY - (1 + Math.floor(rand() * 9)) * 3600_000, market, customer, gov, pay, courier, status, lines });
    }

    for (let d = 365; d >= 0; d--) { // سجل المبيعات حتى اليوم: يزداد تدريجيًا من ~٢ إلى ~٥ طلبات يوميًا
      const recentBoost = d <= 2 ? 22 : 0;
      const n = Math.floor(1.6 + ((365 - d) / 365) * 3.4 + rand()) + recentBoost;
      for (let i = 0; i < n; i++) {
        const t = d === 0 ? now - 60_000 - Math.floor(rand() * 14 * 3600_000) : now - d * DAY + Math.floor(rand() * DAY);
        const market = pick(rand, MARKET_W);
        const pool = PRODUCTS.map((p, i2) => [i2, PRODUCT_W[i2]]).filter(([i2]) => PRODUCTS[i2][2].includes(market));
        const lines = [[pick(rand, pool), rand() < 0.8 ? 1 : rand() < 0.85 ? 2 : 3]];
        if (rand() < 0.18) { const extra = pick(rand, pool); if (extra !== lines[0][0]) lines.push([extra, 1]); }
        const age = (now - t) / DAY;
        const r = rand();
        // الأقدم مُسلَّم غالبًا، والأحدث قيد التجهيز أو الشحن
        const status = age > 12 ? (r < 0.06 ? 3 : 2)
          : age > 6 ? (r < 0.72 ? 2 : r < 0.95 ? 1 : 3)
          : age > 2 ? (r < 0.35 ? 2 : r < 0.9 ? 1 : 0)
          : (r < 0.55 ? 0 : 1);
        rows.push({ t, market, customer: person(), gov: pick(rand, GOVS), pay: pick(rand, PAY_W), courier: pick(rand, COURIER_W), status, lines });
      }
    }

    rows.sort((a, b) => a.t - b.t);

    // 1. Collect and batch-insert unique customers in order of first appearance
    const custByName = new Map();
    const custList = [];
    const custInsertRows = [];
    let custSeq = 0;
    for (let i = 0; i < rows.length; i++) {
      const o = rows[i];
      if (!custByName.has(o.customer)) {
        const createdAt = new Date(o.t).toISOString();
        const ph = `010${String(10000000 + ((custSeq++ * 7919 + 1234) % 89999999)).slice(0, 8)}`;
        const phH = phHash(ph);
        const encName = enc(o.customer);
        const encPh = enc(ph);
        const entry = { id: 0, encName, encPh, phH };
        custByName.set(o.customer, entry);
        custList.push(entry);
        custInsertRows.push([uid, encName, encPh, phH, '', o.gov, '', '', '', createdAt, createdAt]);
      }
    }
    const custIds = await batchInsertReturningIds(
      'INSERT INTO customers (user_id,name,phone,phone_hash,email,gov,address,notes,tags,created_at,updated_at)',
      '(?,?,?,?,?,?,?,?,?,?,?)',
      custInsertRows,
      100
    );
    for (let i = 0; i < custList.length; i++) custList[i].id = custIds[i];

    // 2. Build and batch-insert orders
    const orderInsertRows = [];
    for (let i = 0; i < rows.length; i++) {
      const o = rows[i];
      let total = 0, cost = 0;
      const parts = o.lines.map(([pi, qty]) => {
        const p = PRODUCTS[pi];
        total += p[3] * qty; cost += p[5] * qty;
        return `${p[0]}${qty > 1 ? ` (${arNum(qty)} قطع)` : ''}`;
      });
      const age = (now - o.t) / DAY;
      const settled = o.status === 2 && o.pay === COD && age > 14 ? new Date(o.t + 6 * DAY).toISOString() : null;
      const deliveredAt = o.status === 2 ? new Date(Math.min(now, o.t + 3 * DAY)).toISOString() : null;
      const createdAt = new Date(o.t).toISOString();
      const cust = custByName.get(o.customer);
      const retReason = o.status === 3 ? RETURN_REASONS[i % RETURN_REASONS.length] : '';
      orderInsertRows.push([
        uid, 1001 + i, o.market, cust.encName, cust.id, cust.encPh, cust.phH, o.gov, '',
        o.pay, o.courier, total, cost, COURIERS[o.courier].fee, o.status, parts.join(' + '),
        'approved', retReason, 'seed', deliveredAt, createdAt, settled
      ]);
    }
    const orderIds = await batchInsertReturningIds(
      'INSERT INTO orders (user_id,no,market,customer,customer_id,phone,phone_hash,gov,address,pay,courier,total,cost_total,ship_fee,status,items,approval_status,return_reason,source,delivered_at,created_at,settled_at)',
      '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      orderInsertRows,
      100
    );

    // 3. Batch-insert all order_items
    const itemInsertRows = [];
    for (let i = 0; i < rows.length; i++) {
      const oid = orderIds[i];
      for (const [pi, qty] of rows[i].lines) {
        itemInsertRows.push([oid, ids[pi], PRODUCTS[pi][0], qty, PRODUCTS[pi][3], PRODUCTS[pi][5]]);
      }
    }
    await batchInsert(
      'INSERT INTO order_items (order_id,product_id,name,qty,price,cost)',
      '(?,?,?,?,?,?)',
      itemInsertRows,
      250
    );

    const pStart = new Date(now - 12 * DAY).toISOString();
    const pEnd = new Date(now + 18 * DAY).toISOString();
    await q(`INSERT INTO plan_payments (user_id,tx_ref,plan,cycle,method,amount,vat,discount,coupon,payer_info,status,period_start,period_end,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      uid, `OF-PAY-${uid}-101`, 'pro', 'monthly', 'instapay', 1000, 122.81, 0, '', 'elnoor.store@instapay', 'paid', pStart, pEnd, pStart
    );

    await batchInsert(
      'INSERT INTO notifications (user_id,type,title,body,link,read_at,created_at)',
      '(?,?,?,?,?,?,?)',
      [
        [uid, 'warning', 'تنبيه نفاد المخزون: سماعة بلوتوث لاسلكية', 'المتبقي ٤ قطع فقط على أمازون ونون وجوميا. نوصي بتزويد المخزون لتجنب غرامات الإلغاء.', '#/prod', null, new Date(now - 1800_000).toISOString()],
        [uid, 'ok', 'رصيد تحصيلات COD جاهز للتحويل', 'لديك تحصيلات مستحقة لدى بوسطة وأرامكس جاهزة للسحب الفوري على إنستاباي.', '#/cod', null, new Date(now - 7200_000).toISOString()],
        [uid, 'info', 'تمت مزامنة الكتالوج مع الأسواق الثلاثة', 'تم تحديث الأسعار والكميات لـ ٧ منتجات معتمدة بنجاح.', '#/int', new Date(now - 3600_000).toISOString(), new Date(now - 14400_000).toISOString()]
      ],
      10
    );

    await q('UPDATE users SET order_seq = ?, last_sync_at = ?, ai_cache = ?, plan_cycle = ?, plan_expires_at = ?, default_pay_method = ? WHERE id = ?')
      .run(1000 + rows.length, new Date(now - 2 * 60_000).toISOString(), '{}', 'monthly', pEnd, 'instapay', uid);
  });
}

module.exports = { seedDemo };

