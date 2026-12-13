'use strict';
// واجهة الإدارة (/api/admin/*): محمية بالكامل بـ requireAdmin، وكل إجراء يُوثَّق في جدول audit_log
const { HttpError, bad, text, money, integer, oneOf, latin, round2, nowIso } = require('../util');
const { PLANS } = require('../domain');
const { consumeFifoCost, restoreFifoBatches } = require('../profit-engine');

const DAY_MS = 86400_000;

module.exports = (r, app) => {
  const { q, tx, cipher, session, notify, logAudit, logPiiAccess, model } = app;
  const dec = (v) => (cipher ? cipher.decrypt(v) : String(v || ''));

  const clientRowOf = async (u) => ({
    id: u.id,
    storeName: u.store_name,
    phone: u.phone,
    email: u.email || '',
    emailVerified: Boolean(u.email_verified_at),
    role: u.role || 'client',
    status: u.status || 'active',
    plan: u.plan,
    planName: (PLANS[u.plan] || PLANS.free).name,
    planCycle: u.plan_cycle || 'monthly',
    planExpiresAt: u.plan_expires_at || null,
    taxId: dec(u.tax_id),
    instaPayHandle: dec(u.instapay),
    isDemo: Boolean(u.is_demo),
    productsCount: u.products_count ?? (await q('SELECT COUNT(*) n FROM products WHERE user_id = ?').get(u.id)).n,
    approvedProductsCount: u.approved_products_count ?? (await q("SELECT COUNT(*) n FROM products WHERE user_id = ? AND approval_status = 'approved'").get(u.id)).n,
    ordersCount: u.orders_count ?? (await q('SELECT COUNT(*) n FROM orders WHERE user_id = ?').get(u.id)).n,
    totalPaid: round2(u.total_paid ?? (await q("SELECT COALESCE(SUM(amount), 0) s FROM plan_payments WHERE user_id = ? AND status = 'paid'").get(u.id)).s),
    createdAt: u.created_at,
    lastSyncAt: u.last_sync_at || null
  });

  const findClient = async (id) => {
    const u = await q("SELECT * FROM users WHERE id = ? AND role = 'client'").get(Number(id) || 0);
    if (!u) throw new HttpError(404, 'العميل غير موجود');
    return u;
  };

  // 1. لوحة تحكم الإدارة والإحصاءات الشاملة
  r.get('/api/admin/dashboard', async () => {
    const stats = await q(`SELECT
        COUNT(*) AS "totalUsers",
        COALESCE(SUM(CASE WHEN role = 'client' AND is_demo = 0 THEN 1 ELSE 0 END), 0) AS "totalClients",
        COALESCE(SUM(CASE WHEN role = 'client' AND is_demo = 0 AND status = 'pending' THEN 1 ELSE 0 END), 0) AS "pendingClients",
        COALESCE(SUM(CASE WHEN role = 'client' AND is_demo = 0 AND status = 'active' THEN 1 ELSE 0 END), 0) AS "activeClients",
        COALESCE(SUM(CASE WHEN role = 'client' AND is_demo = 0 AND status = 'rejected' THEN 1 ELSE 0 END), 0) AS "rejectedClients",
        COALESCE(SUM(CASE WHEN role = 'client' AND is_demo = 0 AND status = 'suspended' THEN 1 ELSE 0 END), 0) AS "suspendedClients",
        COALESCE(SUM(CASE WHEN is_demo = 1 THEN 1 ELSE 0 END), 0) AS "demoUsers",
        COALESCE(SUM(CASE WHEN role = 'client' AND is_demo = 0 AND plan = 'free' THEN 1 ELSE 0 END), 0) AS "freeCount",
        COALESCE(SUM(CASE WHEN role = 'client' AND is_demo = 0 AND plan = 'pro' THEN 1 ELSE 0 END), 0) AS "proCount",
        COALESCE(SUM(CASE WHEN role = 'client' AND is_demo = 0 AND plan = 'business' THEN 1 ELSE 0 END), 0) AS "businessCount"
      FROM users`).get();

    const prodStats = await q(`SELECT
        COUNT(*) AS "totalProducts",
        COALESCE(SUM(CASE WHEN approval_status = 'pending' THEN 1 ELSE 0 END), 0) AS "pendingProducts",
        COALESCE(SUM(CASE WHEN approval_status = 'approved' THEN 1 ELSE 0 END), 0) AS "approvedProducts",
        COALESCE(SUM(CASE WHEN approval_status = 'rejected' THEN 1 ELSE 0 END), 0) AS "rejectedProducts"
      FROM products WHERE user_id IN (SELECT id FROM users WHERE is_demo = 0)`).get();

    const ordStats = await q(`SELECT
        COUNT(*) AS "totalOrders",
        COALESCE(SUM(CASE WHEN approval_status = 'pending' THEN 1 ELSE 0 END), 0) AS "pendingOrders",
        COALESCE(SUM(CASE WHEN approval_status = 'approved' THEN 1 ELSE 0 END), 0) AS "approvedOrders",
        COALESCE(SUM(CASE WHEN approval_status = 'rejected' THEN 1 ELSE 0 END), 0) AS "rejectedOrders",
        COALESCE(SUM(CASE WHEN status NOT IN (3, 4) AND approval_status != 'rejected' THEN total ELSE 0 END), 0) AS "totalGmv"
      FROM orders WHERE user_id IN (SELECT id FROM users WHERE is_demo = 0)`).get();

    const payStats = await q(`SELECT
        COUNT(*) AS "totalPayments",
        COALESCE(SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END), 0) AS "paidCount",
        COALESCE(SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END), 0) AS "totalRevenue"
      FROM plan_payments WHERE user_id IN (SELECT id FROM users WHERE is_demo = 0)`).get();

    const recentClientRows = await q("SELECT * FROM users WHERE role = 'client' AND is_demo = 0 ORDER BY id DESC LIMIT 6").all();
    const recentClients = await Promise.all(recentClientRows.map(clientRowOf));
    const recentAudit = (await q(`SELECT a.*, u.store_name AS admin_name, u.phone AS admin_phone, u.email AS admin_email, u.role AS user_role
      FROM audit_log a LEFT JOIN users u ON u.id = a.admin_id
      ORDER BY a.id DESC LIMIT 10`).all()).map(model.auditOf);

    const kpis = {
      totalClients: stats.totalClients,
      pendingClients: stats.pendingClients,
      activeClients: stats.activeClients,
      rejectedClients: stats.rejectedClients,
      suspendedClients: stats.suspendedClients,
      demoUsers: stats.demoUsers,
      pendingProducts: prodStats.pendingProducts,
      pendingOrders: ordStats.pendingOrders,
      pendingTotal: prodStats.pendingProducts + ordStats.pendingOrders,
      pendingApprovals: prodStats.pendingProducts + ordStats.pendingOrders,
      approvedProducts: prodStats.approvedProducts,
      approvedOrders: ordStats.approvedOrders,
      totalProducts: prodStats.totalProducts,
      totalOrders: ordStats.totalOrders,
      totalGmv: round2(ordStats.totalGmv),
      totalRevenue: round2(payStats.totalRevenue),
      totalSubscriptionsEGP: round2(payStats.totalRevenue),
      paidSubscriptions: payStats.paidCount
    };

    return {
      kpis,
      stats: kpis,
      planBreakdown: {
        free: stats.freeCount,
        pro: stats.proCount,
        business: stats.businessCount
      },
      recentClients,
      recentAudit
    };
  }, { owner: true });

  // 2. قائمة وبحث التجار/العملاء (لا تشمل المالك أو المشرفين أبدًا)
  r.get('/api/admin/clients', async ({ query }) => {
    const where = ['u.is_demo = 0', "u.role = 'client'"];
    const args = [];
    if (query.status && ['pending', 'active', 'rejected', 'suspended'].includes(query.status)) {
      where.push('u.status = ?');
      args.push(query.status);
    }
    if (query.plan && PLANS[query.plan]) {
      where.push('u.plan = ?');
      args.push(query.plan);
    }
    const search = String(query.q ?? '').trim().slice(0, 60);
    if (search) {
      const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      const taxHash = cipher ? cipher.blindIndex(latin(search)) : '';
      if (taxHash) {
        where.push(`(u.store_name LIKE ? ESCAPE '\\' OR u.phone LIKE ? ESCAPE '\\' OR COALESCE(u.email, '') LIKE ? ESCAPE '\\' OR u.tax_id_hash = ?)`);
        args.push(like, like, like, taxHash);
      } else {
        where.push(`(u.store_name LIKE ? ESCAPE '\\' OR u.phone LIKE ? ESCAPE '\\' OR COALESCE(u.email, '') LIKE ? ESCAPE '\\')`);
        args.push(like, like, like);
      }
    }
    const perPage = Math.min(100, Math.max(5, Number(query.limit) || 25));
    const total = (await q(`SELECT COUNT(*) n FROM users u WHERE ${where.join(' AND ')}`).get(...args)).n;
    const pages = Math.max(1, Math.ceil(total / perPage));
    const page = Math.min(pages, Math.max(1, Number(query.page) || 1));

    const rows = await q(`SELECT u.*,
        (SELECT COUNT(*) FROM products p WHERE p.user_id = u.id) AS products_count,
        (SELECT COUNT(*) FROM products p WHERE p.user_id = u.id AND p.approval_status = 'approved') AS approved_products_count,
        (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS orders_count,
        (SELECT COALESCE(SUM(amount), 0) FROM plan_payments pp WHERE pp.user_id = u.id AND pp.status = 'paid') AS total_paid
      FROM users u
      WHERE ${where.join(' AND ')}
      ORDER BY u.id DESC LIMIT ? OFFSET ?`).all(...args, perPage, (page - 1) * perPage);

    return { clients: await Promise.all(rows.map(clientRowOf)), total, page, pages };
  }, { owner: true });

  // 3. تفاصيل عميل محدد
  r.get('/api/admin/clients/:id', async ({ user, params, ip }) => {
    const u = await findClient(params.id);
    const products = (await q('SELECT * FROM products WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(u.id)).map(model.productOf);
    const orders = (await q('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(u.id)).map(model.orderOf);
    if (orders.length > 0 && logPiiAccess) {
      await logPiiAccess({ actorId: user.id, ownerUserId: u.id, action: 'owner_view_client_orders', targetType: 'order', count: orders.length, ip });
    }
    const payments = await model.paymentsOf(u.id);
    const auditLogs = (await q(`SELECT a.*, adm.store_name AS admin_name, adm.phone AS admin_phone
      FROM audit_log a LEFT JOIN users adm ON adm.id = a.admin_id
      WHERE a.target_type = 'user' AND a.target_id = ?
      ORDER BY a.id DESC LIMIT 30`).all(u.id)).map(model.auditOf);

    return {
      client: await clientRowOf(u),
      settings: model.settingsOf(u),
      plan: await model.planOf(u),
      counts: await model.counts(u.id),
      products,
      orders,
      payments,
      auditLogs
    };
  }, { owner: true });

  // 4. تعليق أو إعادة تفعيل حساب عميل
  const setClientStatus = async (adminUser, targetId, nextStatus, reason, ip) => {
    const u = await findClient(targetId);
    if (u.id === adminUser.id) throw bad('لا يمكنك تعليق حسابك الشخصي');
    const st = oneOf(nextStatus, ['active', 'suspended', 'rejected', 'pending'], 'حالة الحساب');
    if (st === 'suspended' || st === 'rejected') {
      await q('UPDATE users SET status = ?, reject_reason = ?, token_ver = token_ver + 1, reviewed_by = ?, reviewed_at = ? WHERE id = ?')
        .run(st, reason || '', adminUser.id, nowIso(), u.id);
    } else {
      await q('UPDATE users SET status = ?, reject_reason = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?')
        .run(st, '', adminUser.id, nowIso(), u.id);
    }
    const action = st === 'suspended' ? 'client.suspend' : st === 'rejected' ? 'client.reject' : 'client.reactivate';
    await logAudit(adminUser.id, action, 'user', u.id, { status: st, reason: reason || '', storeName: u.store_name }, ip);
    await notify(
      u.id,
      st === 'suspended' ? 'warning' : 'ok',
      st === 'suspended' ? 'تم تعليق الحساب مؤقتًا' : 'تمت إعادة تفعيل حسابك بنجاح ✓',
      reason || (st === 'suspended' ? 'تواصل مع الإدارة لمزيد من التفاصيل.' : 'يمكنك الآن متابعة إدارة متجرك بشكل طبيعي.')
    );
    return await clientRowOf(await findClient(u.id));
  };

  r.post('/api/admin/clients/:id/status', async ({ user, params, body, ip }) => {
    const client = await setClientStatus(user, params.id, body.status, body.reason, ip);
    return { ok: true, client };
  }, { admin: true });

  r.post('/api/admin/clients/:id/suspend', async ({ user, params, body, ip }) => {
    const client = await setClientStatus(user, params.id, 'suspended', body.reason, ip);
    return { ok: true, client };
  }, { admin: true });

  r.post('/api/admin/clients/:id/reactivate', async ({ user, params, body, ip }) => {
    const client = await setClientStatus(user, params.id, 'active', body.reason, ip);
    return { ok: true, client };
  }, { admin: true });

  // 5. تغيير باقة العميل من الإدارة
  const updateClientPlan = async ({ user, params, body, ip }) => {
    const u = await findClient(params.id);
    const normalizedPlan = body.plan === 'ent' ? 'business' : body.plan;
    const targetPlan = PLANS[oneOf(normalizedPlan, Object.keys(PLANS), 'الباقة')];
    const cycle = body.cycle === 'yearly' ? 'yearly' : 'monthly';
    const expiresAt = targetPlan.id === 'free' ? null : new Date(Date.now() + (cycle === 'yearly' ? 365 : 30) * DAY_MS).toISOString();
    const prevPlan = u.plan;
    await q('UPDATE users SET plan = ?, plan_cycle = ?, plan_expires_at = ? WHERE id = ?').run(targetPlan.id, cycle, expiresAt, u.id);
    await logAudit(user.id, 'client.change_plan', 'user', u.id, { from: prevPlan, to: targetPlan.id, cycle, storeName: u.store_name }, ip);
    await notify(u.id, 'ok', `تم تحديث باقة متجرك إلى «${targetPlan.name}»`, `تم تفعيل ${targetPlan.name} (${cycle === 'yearly' ? 'سنوي' : 'شهري'}) بواسطة إدارة المنصة.`, '#/pay');
    const fresh = await findClient(u.id);
    return { ok: true, client: await clientRowOf(fresh), plan: await model.planOf(fresh) };
  };

  r.post('/api/admin/clients/:id/plan', updateClientPlan, { admin: true });
  r.put('/api/admin/clients/:id/plan', updateClientPlan, { admin: true });

  // 6. معاينة حساب العميل بوضع القراءة فقط (Read-Only Impersonation — مسجّلة في سجل المراجعة)
  r.post('/api/admin/clients/:id/impersonate', async ({ user, params, ip }) => {
    const u = await findClient(params.id);
    const token = session.issueImpersonation(user, u);
    await logAudit(user.id, 'client.impersonate', 'user', u.id, { storeName: u.store_name, phone: u.phone, readOnly: true }, ip);
    return {
      ok: true,
      token,
      impersonationToken: token,
      readOnly: true,
      client: await clientRowOf(u),
      me: await model.meOf({ ...u, _impersonatedBy: user.id, _readOnly: true })
    };
  }, { admin: true });

  // 7. طابور الاعتمادات (المنتجات والطلبات)
  r.get('/api/admin/approvals', async ({ user, query, ip }) => {
    const statusFilter = ['pending', 'approved', 'rejected', 'all'].includes(query.status) ? query.status : 'pending';
    const typeFilter = ['all', 'product', 'order'].includes(query.type) ? query.type : 'all';
    const search = String(query.q ?? '').trim().slice(0, 60);

    const buildWhere = (alias, nameCol) => {
      const w = ['u.is_demo = 0'];
      const a = [];
      if (statusFilter !== 'all') { w.push(`${alias}.approval_status = ?`); a.push(statusFilter); }
      if (search) {
        const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
        w.push(`(${alias}.${nameCol} LIKE ? ESCAPE '\\' OR u.store_name LIKE ? ESCAPE '\\' OR u.phone LIKE ? ESCAPE '\\')`);
        a.push(like, like, like);
      }
      return { sql: w.join(' AND '), args: a };
    };

    let products = [];
    if (typeFilter === 'all' || typeFilter === 'product') {
      const pw = buildWhere('p', 'name');
      products = (await q(`SELECT p.*, u.store_name, u.phone AS user_phone
        FROM products p JOIN users u ON u.id = p.user_id
        WHERE ${pw.sql} ORDER BY p.id DESC LIMIT 100`).all(...pw.args)).map((p) => ({
        ...model.productOf(p),
        userId: p.user_id,
        storeName: p.store_name,
        userPhone: p.user_phone
      }));
    }

    let orders = [];
    if (typeFilter === 'all' || typeFilter === 'order') {
      const ow = buildWhere('o', 'customer');
      orders = (await q(`SELECT o.*, u.store_name, u.phone AS user_phone
        FROM orders o JOIN users u ON u.id = o.user_id
        WHERE ${ow.sql} ORDER BY o.id DESC LIMIT 100`).all(...ow.args)).map((o) => ({
        ...model.orderOf(o),
        userId: o.user_id,
        storeName: o.store_name,
        userPhone: o.user_phone
      }));
    }
    if (orders.length > 0 && logPiiAccess) {
      await logPiiAccess({ actorId: user.id, ownerUserId: null, action: 'owner_view_approvals_orders', targetType: 'order', count: orders.length, ip });
    }

    const pendingProducts = (await q("SELECT COUNT(*) n FROM products p JOIN users u ON u.id = p.user_id WHERE u.is_demo = 0 AND p.approval_status = 'pending'").get()).n;
    const pendingOrders = (await q("SELECT COUNT(*) n FROM orders o JOIN users u ON u.id = o.user_id WHERE u.is_demo = 0 AND o.approval_status = 'pending'").get()).n;

    return {
      products,
      orders,
      counts: {
        pendingProducts,
        pendingOrders,
        totalPending: pendingProducts + pendingOrders
      }
    };
  }, { admin: true });

  // تنفيذ الاعتماد أو الرفض مع السبب والتوثيق في سجل المراجعة
  async function handleApprovalDecision({ adminUser, rawType, itemId, decision, reasonText, ip }) {
    const isProd = rawType === 'product' || rawType === 'products';
    const isOrd = rawType === 'order' || rawType === 'orders';
    if (!isProd && !isOrd) throw bad('نوع العنصر غير صالح (product أو order)');
    const id = integer(itemId, 'المعرّف', { min: 1 });
    const reason = decision === 'rejected' ? text(reasonText, 'سبب الرفض', { min: 2, max: 300 }) : '';

    return await tx(async () => {
      if (isProd) {
        const p = await q('SELECT * FROM products WHERE id = ?').get(id);
        if (!p) throw new HttpError(404, 'المنتج غير موجود');
        await q('UPDATE products SET approval_status = ?, reject_reason = ?, updated_at = ? WHERE id = ?')
          .run(decision, reason, nowIso(), p.id);
        const action = decision === 'approved' ? 'product.approve' : 'product.reject';
        await logAudit(adminUser.id, action, 'product', p.id, { name: p.name, sku: p.sku, userId: p.user_id, reason }, ip);
        await notify(
          p.user_id,
          decision === 'approved' ? 'ok' : 'warning',
          decision === 'approved' ? `تم اعتماد منتجك «${p.name}» ✓` : `تم رفض منتجك «${p.name}»`,
          decision === 'approved' ? 'المنتج الآن نشط ويدخل ضمن المخزون المتزامن مع الأسواق.' : `سبب الرفض: ${reason}`,
          '#/prod'
        );
        return { ok: true, type: 'product', item: model.productOf(await q('SELECT * FROM products WHERE id = ?').get(p.id)) };
      }

      const o = await q('SELECT * FROM orders WHERE id = ?').get(id);
      if (!o) throw new HttpError(404, 'الطلب غير موجود');
      const prevApproval = o.approval_status;
      await q('UPDATE orders SET approval_status = ?, reject_reason = ? WHERE id = ?')
        .run(decision, reason, o.id);

      // إذا رُفض الطلب وكان قد خُصم من المخزون، نُعيد الكميات ودُفعات FIFO للمنتجات
      if (decision === 'rejected' && prevApproval !== 'rejected' && o.status !== 3 && o.status !== 4) {
        for (const it of await q('SELECT * FROM order_items WHERE order_id = ? AND product_id IS NOT NULL').all(o.id)) {
          await q('UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ?').run(it.qty, nowIso(), it.product_id);
        }
        try { await restoreFifoBatches(q, { userId: o.user_id, orderId: o.id }); } catch (_) {}
      } else if (decision === 'approved' && prevApproval === 'rejected' && o.status !== 3 && o.status !== 4) {
        const ordItems = await q('SELECT * FROM order_items WHERE order_id = ? AND product_id IS NOT NULL').all(o.id);
        let costTotal = 0;
        for (const it of ordItems) {
          await q('UPDATE products SET stock = CASE WHEN stock > ? THEN stock - ? ELSE 0 END, updated_at = ? WHERE id = ?').run(it.qty, it.qty, nowIso(), it.product_id);
          try {
            const fifo = await consumeFifoCost(q, { userId: o.user_id, productId: it.product_id, qty: it.qty, orderId: o.id });
            costTotal += fifo.totalCost;
          } catch (_) {}
        }
        if (ordItems.length > 0 && costTotal > 0) {
          await q('UPDATE orders SET cost_total = ? WHERE id = ?').run(round2(costTotal), o.id);
        }
      }

      const action = decision === 'approved' ? 'order.approve' : 'order.reject';
      const custPlain = model.dec(o.customer);
      await logAudit(adminUser.id, action, 'order', o.id, { no: o.no, userId: o.user_id, reason }, ip);
      await notify(
        o.user_id,
        decision === 'approved' ? 'ok' : 'warning',
        decision === 'approved' ? `تم اعتماد الطلب #${o.no} ✓` : `تم رفض الطلب #${o.no}`,
        decision === 'approved' ? `الطلب الخاص بالعميل ${custPlain} معتمد وجاهز للمزامنة والشحن.` : `سبب الرفض: ${reason}`,
        '#/ord'
      );
      return { ok: true, type: 'order', item: model.orderOf(await q('SELECT * FROM orders WHERE id = ?').get(o.id)) };
    });
  }

  r.post('/api/admin/approvals/:type/:id/approve', ({ user, params, ip }) =>
    handleApprovalDecision({ adminUser: user, rawType: params.type, itemId: params.id, decision: 'approved', reasonText: '', ip }), { admin: true });

  r.post('/api/admin/approvals/:type/:id/reject', ({ user, params, body, ip }) =>
    handleApprovalDecision({ adminUser: user, rawType: params.type, itemId: params.id, decision: 'rejected', reasonText: body.reason, ip }), { admin: true });

  r.post('/api/admin/products/:id/approve', ({ user, params, ip }) =>
    handleApprovalDecision({ adminUser: user, rawType: 'product', itemId: params.id, decision: 'approved', reasonText: '', ip }), { admin: true });

  r.post('/api/admin/products/:id/reject', ({ user, params, body, ip }) =>
    handleApprovalDecision({ adminUser: user, rawType: 'product', itemId: params.id, decision: 'rejected', reasonText: body.reason, ip }), { admin: true });

  r.post('/api/admin/orders/:id/approve', ({ user, params, ip }) =>
    handleApprovalDecision({ adminUser: user, rawType: 'order', itemId: params.id, decision: 'approved', reasonText: '', ip }), { admin: true });

  r.post('/api/admin/orders/:id/reject', ({ user, params, body, ip }) =>
    handleApprovalDecision({ adminUser: user, rawType: 'order', itemId: params.id, decision: 'rejected', reasonText: body.reason, ip }), { admin: true });

  // 8. نظرة عامة على المدفوعات والاشتراكات
  r.get('/api/admin/payments', async ({ query }) => {
    const where = ['u.is_demo = 0'];
    const args = [];
    if (query.status && ['paid', 'pending', 'failed', 'cancelled', 'review'].includes(query.status)) {
      where.push('p.status = ?');
      args.push(query.status);
    }
    const search = String(query.q ?? '').trim().slice(0, 60);
    if (search) {
      const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      where.push(`(p.tx_ref LIKE ? ESCAPE '\\' OR u.store_name LIKE ? ESCAPE '\\' OR u.phone LIKE ? ESCAPE '\\' OR p.coupon LIKE ? ESCAPE '\\')`);
      args.push(like, like, like, like);
    }

    const payments = (await q(`SELECT p.*, u.store_name, u.phone AS user_phone
      FROM plan_payments p JOIN users u ON u.id = p.user_id
      WHERE ${where.join(' AND ')}
      ORDER BY p.id DESC LIMIT 100`).all(...args)).map(model.paymentOf);

    const summary = await q(`SELECT
        COALESCE(SUM(CASE WHEN p.status = 'paid' THEN p.amount ELSE 0 END), 0) AS "totalPaid",
        COALESCE(SUM(CASE WHEN p.status = 'paid' THEN p.vat ELSE 0 END), 0) AS "totalVat",
        COALESCE(SUM(CASE WHEN p.status = 'paid' THEN p.discount ELSE 0 END), 0) AS "totalDiscount",
        COALESCE(SUM(CASE WHEN p.status = 'paid' THEN 1 ELSE 0 END), 0) AS "countPaid",
        COALESCE(SUM(CASE WHEN p.status = 'pending' THEN 1 ELSE 0 END), 0) AS "countPending",
        COALESCE(SUM(CASE WHEN p.status IN ('failed', 'cancelled', 'review') THEN 1 ELSE 0 END), 0) AS "countFailed"
      FROM plan_payments p JOIN users u ON u.id = p.user_id
      WHERE u.is_demo = 0`).get();

    return {
      payments,
      summary: {
        totalPaid: round2(summary.totalPaid),
        paidTotal: round2(summary.totalPaid),
        totalVat: round2(summary.totalVat),
        totalDiscount: round2(summary.totalDiscount),
        countPaid: summary.countPaid,
        paidCount: summary.countPaid,
        countPending: summary.countPending,
        countFailed: summary.countFailed
      }
    };
  }, { admin: true });

  // 9. إدارة الكوبونات (CRUD كامل في قاعدة البيانات)
  r.get('/api/admin/coupons', async () => {
    const coupons = (await q('SELECT * FROM coupons ORDER BY id DESC').all()).map(model.couponOf);
    return { coupons };
  }, { admin: true });

  r.post('/api/admin/coupons', async ({ user, body, ip }) => {
    const code = latin(text(body.code, 'كود الكوبون', { min: 2, max: 30 })).toUpperCase().replace(/\s+/g, '');
    if (!/^[A-Z0-9_-]{2,30}$/.test(code)) throw bad('كود الكوبون يجب أن يتكون من حروف إنجليزية وأرقام فقط');
    const type = oneOf(body.type || 'pct', ['pct', 'fixed'], 'نوع الخصم');
    const rawVal = body.value !== undefined ? body.value : body.pct;
    const value = money(rawVal, 'قيمة الخصم', { min: 1, max: type === 'pct' ? 100 : 100_000 });
    const desc = text(body.desc || '', 'وصف الكوبون', { max: 140, optional: true }) || (type === 'pct' ? `خصم ${value}٪` : `خصم ${value} ج.م`);
    const oncePerUser = body.oncePerUser ? 1 : 0;
    const active = body.active === undefined ? 1 : (body.active ? 1 : 0);
    const maxUses = body.maxUses == null || body.maxUses === '' ? null : integer(body.maxUses, 'الحد الأقصى للاستخدام', { min: 1, max: 1_000_000 });
    const expiresAt = body.expiresAt ? String(body.expiresAt).trim() : null;

    let id;
    try {
      id = Number((await q('INSERT INTO coupons (code, type, value, "desc", once_per_user, active, max_uses, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(code, type, value, desc, oncePerUser, active, maxUses, expiresAt, nowIso())).lastInsertRowid);
    } catch (e) {
      if (/UNIQUE/i.test(e.message)) throw new HttpError(409, 'كود الكوبون موجود بالفعل');
      throw e;
    }
    await logAudit(user.id, 'coupon.create', 'coupon', id, { code, type, value }, ip);
    return { ok: true, coupon: model.couponOf(await q('SELECT * FROM coupons WHERE id = ?').get(id)) };
  }, { admin: true });

  r.put('/api/admin/coupons/:id', async ({ user, params, body, ip }) => {
    const cur = await q('SELECT * FROM coupons WHERE id = ? OR code = ?').get(Number(params.id) || 0, String(params.id).toUpperCase());
    if (!cur) throw new HttpError(404, 'الكوبون غير موجود');
    const code = body.code !== undefined ? latin(text(body.code, 'كود الكوبون', { min: 2, max: 30 })).toUpperCase().replace(/\s+/g, '') : cur.code;
    if (!/^[A-Z0-9_-]{2,30}$/.test(code)) throw bad('كود الكوبون يجب أن يتكون من حروف إنجليزية وأرقام فقط');
    const type = body.type !== undefined ? oneOf(body.type, ['pct', 'fixed'], 'نوع الخصم') : cur.type;
    const rawVal = body.value !== undefined ? body.value : body.pct;
    const value = rawVal !== undefined ? money(rawVal, 'قيمة الخصم', { min: 1, max: type === 'pct' ? 100 : 100_000 }) : cur.value;
    const desc = body.desc !== undefined ? text(body.desc, 'وصف الكوبون', { max: 140, optional: true }) : cur.desc;
    const oncePerUser = body.oncePerUser !== undefined ? (body.oncePerUser ? 1 : 0) : cur.once_per_user;
    const active = body.active !== undefined ? (body.active ? 1 : 0) : cur.active;
    const maxUses = body.maxUses !== undefined ? (body.maxUses === '' || body.maxUses == null ? null : integer(body.maxUses, 'الحد الأقصى', { min: 1, max: 1_000_000 })) : cur.max_uses;
    const expiresAt = body.expiresAt !== undefined ? (body.expiresAt ? String(body.expiresAt).trim() : null) : cur.expires_at;

    try {
      await q('UPDATE coupons SET code = ?, type = ?, value = ?, "desc" = ?, once_per_user = ?, active = ?, max_uses = ?, expires_at = ? WHERE id = ?')
        .run(code, type, value, desc, oncePerUser, active, maxUses, expiresAt, cur.id);
    } catch (e) {
      if (/UNIQUE/i.test(e.message)) throw new HttpError(409, 'كود الكوبون موجود بالفعل');
      throw e;
    }
    await logAudit(user.id, 'coupon.update', 'coupon', cur.id, { code, type, value, active: Boolean(active) }, ip);
    return { ok: true, coupon: model.couponOf(await q('SELECT * FROM coupons WHERE id = ?').get(cur.id)) };
  }, { admin: true });

  r.delete('/api/admin/coupons/:id', async ({ user, params, ip }) => {
    const cur = await q('SELECT * FROM coupons WHERE id = ? OR code = ?').get(Number(params.id) || 0, String(params.id).toUpperCase());
    if (!cur) throw new HttpError(404, 'الكوبون غير موجود');
    await q('DELETE FROM coupons WHERE id = ?').run(cur.id);
    await logAudit(user.id, 'coupon.delete', 'coupon', cur.id, { code: cur.code }, ip);
    return { ok: true };
  }, { admin: true });

  // 10. سجل المراجعة الإدارية (Audit Log)
  const getAuditLogs = async ({ query }) => {
    const where = ['1 = 1'];
    const args = [];
    if (query.action) {
      where.push('a.action = ?');
      args.push(String(query.action));
    }
    const search = String(query.q ?? '').trim().slice(0, 60);
    if (search) {
      const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      where.push(`(a.action LIKE ? ESCAPE '\\' OR a.details LIKE ? ESCAPE '\\' OR COALESCE(u.store_name, '') LIKE ? ESCAPE '\\')`);
      args.push(like, like, like);
    }
    const limit = Math.min(200, Math.max(10, Number(query.limit) || 100));
    const logs = (await q(`SELECT a.*, u.store_name AS admin_name, u.phone AS admin_phone
      FROM audit_log a LEFT JOIN users u ON u.id = a.admin_id
      WHERE ${where.join(' AND ')}
      ORDER BY a.id DESC LIMIT ?`).all(...args, limit)).map(model.auditOf);
    return { logs, items: logs };
  };

  r.get('/api/admin/audit', getAuditLogs, { admin: true });
  r.get('/api/admin/audit-log', getAuditLogs, { admin: true });
};
