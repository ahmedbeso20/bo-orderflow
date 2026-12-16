'use strict';
// واجهة المشرفين (/api/moderator/*): محمية بالكامل بـ requireModerator + فحص الصلاحيات المخصصة لكل مهمة
// يُمنع المشرف برمجيًا من الوصول للوحة المالك أو إعدادات المنصة أو رؤية/تعديل المشرفين الآخرين أو المالك
const { ROLES, MODERATOR_PERMISSION_META, normalizePermissions, assertNotOwnerTarget } = require('../rbac');
const { HttpError, bad, text, integer, nowIso } = require('../util');
const { PLANS } = require('../domain');
const { consumeFifoCost, restoreFifoBatches } = require('../profit-engine');

module.exports = (r, app) => {
  const { q, tx, cfg, mailer, notify, logAudit, logPiiAccess, model } = app;

  const pendingClientRowOf = (u) => ({
    id: u.id,
    storeName: u.store_name,
    fullName: u.full_name || u.store_name,
    phone: u.phone,
    email: u.email || '',
    status: u.status,
    rejectReason: u.reject_reason || '',
    plan: u.plan,
    planName: (PLANS[u.plan] || PLANS.free).name,
    reviewedAt: u.reviewed_at || null,
    createdAt: u.created_at
  });

  const findClientOnly = async (id) => {
    const u = await q("SELECT * FROM users WHERE id = ? AND role = 'client' AND is_demo = 0").get(Number(id) || 0);
    if (!u) throw new HttpError(404, 'طلب العميل غير موجود');
    assertNotOwnerTarget(u);
    return u;
  };

  // 1. لوحة المشرف: إحصاءات طلبات العملاء + صلاحياته المفعّلة + سجل قراراته الشخصية فقط
  r.get('/api/moderator/dashboard', async ({ user }) => {
    const perms = normalizePermissions(user.permissions);
    const [counts, myStats, recentActionRows, pendingProdRow, pendingOrdRow] = await Promise.all([
      q(`SELECT
          COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS "pendingClients",
          COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS "activeClients",
          COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) AS "rejectedClients",
          COUNT(*) AS "totalClients"
        FROM users WHERE role = 'client' AND is_demo = 0`).get(),
      q(`SELECT
          COALESCE(SUM(CASE WHEN action = 'client.approve' THEN 1 ELSE 0 END), 0) AS "myApproved",
          COALESCE(SUM(CASE WHEN action = 'client.reject' THEN 1 ELSE 0 END), 0) AS "myRejected"
        FROM audit_log WHERE admin_id = ?`).get(user.id),
      q(`SELECT a.*
        FROM audit_log a
        WHERE a.admin_id = ?
        ORDER BY a.id DESC LIMIT 10`).all(user.id),
      perms.review_products_orders
        ? q("SELECT COUNT(*) n FROM products p JOIN users u ON u.id = p.user_id WHERE u.is_demo = 0 AND p.approval_status = 'pending'").get()
        : Promise.resolve({ n: 0 }),
      perms.review_products_orders
        ? q("SELECT COUNT(*) n FROM orders o JOIN users u ON u.id = o.user_id WHERE u.is_demo = 0 AND o.approval_status = 'pending'").get()
        : Promise.resolve({ n: 0 })
    ]);
    const myRecentActions = recentActionRows.map(model.auditOf);
    const pendingProducts = Number(pendingProdRow?.n || 0);
    const pendingOrders = Number(pendingOrdRow?.n || 0);

    return {
      moderator: {
        id: user.id,
        fullName: user.full_name || user.store_name,
        email: user.email || '',
        permissions: perms,
        permissionMeta: MODERATOR_PERMISSION_META
      },
      counts: {
        pendingClients: counts.pendingClients,
        activeClients: counts.activeClients,
        rejectedClients: counts.rejectedClients,
        totalClients: counts.totalClients,
        myApproved: myStats.myApproved,
        myRejected: myStats.myRejected,
        pendingProducts,
        pendingOrders
      },
      myRecentActions
    };
  }, { moderator: true });

  // 2. جدول طلبات العملاء الجدد (Pending Accounts) مع البحث — مقتصر على طابور قيد المراجعة فقط ولا يعرض المالك أو المشرفين
  r.get('/api/moderator/clients', async ({ query }) => {
    const where = ["role = 'client'", 'is_demo = 0', "status = 'pending'"];
    const args = [];
    const search = String(query.q ?? '').trim().slice(0, 60);
    if (search) {
      const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      where.push(`(store_name LIKE ? ESCAPE '\\' OR full_name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR COALESCE(email, '') LIKE ? ESCAPE '\\')`);
      args.push(like, like, like, like);
    }

    const clients = (await q(`SELECT * FROM users WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 100`)
      .all(...args))
      .map(pendingClientRowOf);

    const counts = await q(`SELECT
        COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) pending,
        COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) active,
        COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) rejected
      FROM users WHERE role = 'client' AND is_demo = 0`).get();

    return { clients, counts };
  }, { moderator: true, permission: 'view_pending_clients' });

  // 3. قبول حساب العميل (Approve) -> تحويل الحالة إلى active + توثيق في سجل المراقبة (لطلبات pending فقط)
  r.post('/api/moderator/clients/:id/approve', async ({ user, params, ip }) => {
    const u = await findClientOnly(params.id);
    if (u.status === 'suspended') {
      throw new HttpError(403, 'هذا الحساب موقوف بقرار من مالك المنصة، ولا يمكن تفعيله إلا عبر المالك.');
    }
    if (u.status !== 'pending') {
      throw new HttpError(409, 'يمكن اعتماد طلبات التسجيل قيد المراجعة فقط.', { code: 'INVALID_STATUS' });
    }
    const now = nowIso();
    const upd = await q("UPDATE users SET status = 'active', reject_reason = '', reviewed_by = ?, reviewed_at = ? WHERE id = ? AND status = 'pending'")
      .run(user.id, now, u.id);
    if (upd.changes !== 1) {
      throw new HttpError(409, 'تغيّرت حالة هذا الطلب بالفعل، أعد تحميل القائمة.', { code: 'INVALID_STATUS' });
    }
    await logAudit(user.id, 'client.approve', 'user', u.id, {
      storeName: u.store_name,
      fullName: u.full_name || u.store_name,
      email: u.email || '',
      phone: u.phone
    }, ip);
    await notify(
      u.id,
      'ok',
      'تم تفعيل حسابك بنجاح ✓',
      'تمت مراجعة حسابك والموافقة عليه. يمكنك الآن تسجيل الدخول واستخدام جميع خدمات OrderFlow.',
      '#/dash'
    );
    if (u.email && mailer) {
      await mailer.send({
        to: u.email,
        subject: 'تمت الموافقة على حسابك في OrderFlow ✓',
        type: 'account_approved',
        storeName: u.store_name,
        url: app.appUrlPath('/login'),
        text: `مرحبًا ${u.store_name}، تمت الموافقة على حسابك في OrderFlow ويمكنك الآن تسجيل الدخول.`
      });
    }
    return { ok: true, client: pendingClientRowOf(await findClientOnly(u.id)) };
  }, { moderator: true, permission: 'approve_clients' });

  // 4. رفض حساب العميل (Reject) مع إمكانية إضافة سبب الرفض + توثيق في سجل المراقبة (لطلبات pending فقط)
  r.post('/api/moderator/clients/:id/reject', async ({ user, params, body, ip }) => {
    const u = await findClientOnly(params.id);
    if (u.status === 'suspended') {
      throw new HttpError(403, 'هذا الحساب موقوف بقرار من مالك المنصة.');
    }
    if (u.status !== 'pending') {
      throw new HttpError(409, 'يمكن رفض طلبات التسجيل قيد المراجعة فقط.', { code: 'INVALID_STATUS' });
    }
    const reason = text(body.reason || '', 'سبب الرفض', { max: 300, optional: true });
    const now = nowIso();
    const upd = await q("UPDATE users SET status = 'rejected', reject_reason = ?, reviewed_by = ?, reviewed_at = ?, token_ver = token_ver + 1 WHERE id = ? AND status = 'pending'")
      .run(reason, user.id, now, u.id);
    if (upd.changes !== 1) {
      throw new HttpError(409, 'تغيّرت حالة هذا الطلب بالفعل، أعد تحميل القائمة.', { code: 'INVALID_STATUS' });
    }
    await logAudit(user.id, 'client.reject', 'user', u.id, {
      storeName: u.store_name,
      fullName: u.full_name || u.store_name,
      email: u.email || '',
      phone: u.phone,
      reason
    }, ip);
    if (u.email && mailer) {
      await mailer.send({
        to: u.email,
        subject: 'تحديث بخصوص طلب تسجيل متجرك — OrderFlow',
        type: 'account_rejected',
        storeName: u.store_name,
        reason,
        text: `مرحبًا ${u.store_name}، نعتذر لعدم قبول طلب تسجيلك حاليًا.${reason ? ` السبب: ${reason}` : ''}`
      });
    }
    return { ok: true, client: pendingClientRowOf(await findClientOnly(u.id)) };
  }, { moderator: true, permission: 'reject_clients' });

  // 5. مراجعة المنتجات والطلبات (متاحة فقط إذا فعّل المالك صلاحية review_products_orders للمشرف)
  r.get('/api/moderator/approvals', async ({ user, query, ip }) => {
    const statusFilter = ['pending', 'approved', 'rejected', 'all'].includes(query.status) ? query.status : 'pending';
    const whereSql = statusFilter === 'all'
      ? "u.role = 'client' AND u.is_demo = 0"
      : "u.role = 'client' AND u.is_demo = 0 AND x.approval_status = ?";
    const args = statusFilter === 'all' ? [] : [statusFilter];
    const products = (await q(`SELECT x.*, u.store_name, u.phone AS user_phone
      FROM products x JOIN users u ON u.id = x.user_id
      WHERE ${whereSql} ORDER BY x.id DESC LIMIT 60`).all(...args)).map((p) => ({
      ...model.productOf(p), userId: p.user_id, storeName: p.store_name, storePhone: p.user_phone
    }));
    const orders = (await q(`SELECT x.*, u.store_name, u.phone AS user_phone
      FROM orders x JOIN users u ON u.id = x.user_id
      WHERE ${whereSql} ORDER BY x.id DESC LIMIT 60`).all(...args)).map((o) => ({
      ...model.orderOf(o), userId: o.user_id, storeName: o.store_name, storePhone: o.user_phone
    }));
    if (orders.length > 0 && logPiiAccess) {
      await logPiiAccess({ actorId: user.id, ownerUserId: null, action: 'moderator_view_approvals_orders', targetType: 'order', count: orders.length, ip });
    }
    return { products, orders };
  }, { moderator: true, permission: 'review_products_orders' });

  const handleModItemDecision = async ({ modUser, rawType, itemId, decision, reasonText, ip }) => {
    const isProd = rawType === 'product' || rawType === 'products';
    const isOrd = rawType === 'order' || rawType === 'orders';
    if (!isProd && !isOrd) throw bad('نوع العنصر غير صالح');
    const id = integer(itemId, 'المعرّف', { min: 1 });
    const reason = decision === 'rejected' ? text(reasonText, 'سبب الرفض', { min: 2, max: 300 }) : '';

    return await tx(async () => {
      if (isProd) {
        const p = await q("SELECT p.* FROM products p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND u.role = 'client' AND u.is_demo = 0").get(id);
        if (!p) throw new HttpError(404, 'المنتج غير موجود');
        await q('UPDATE products SET approval_status = ?, reject_reason = ?, updated_at = ? WHERE id = ?')
          .run(decision, reason, nowIso(), p.id);
        await logAudit(modUser.id, decision === 'approved' ? 'product.approve' : 'product.reject', 'product', p.id, { name: p.name, sku: p.sku, userId: p.user_id, reason }, ip);
        await notify(
          p.user_id,
          decision === 'approved' ? 'ok' : 'warning',
          decision === 'approved' ? `تم اعتماد منتجك «${p.name}» ✓` : `تم رفض منتجك «${p.name}»`,
          decision === 'approved' ? 'المنتج الآن نشط ويدخل ضمن المخزون المتزامن مع الأسواق.' : `سبب الرفض: ${reason}`,
          '#/prod'
        );
        return { ok: true, type: 'product', item: model.productOf(await q('SELECT * FROM products WHERE id = ?').get(p.id)) };
      }
      const o = await q("SELECT o.* FROM orders o JOIN users u ON u.id = o.user_id WHERE o.id = ? AND u.role = 'client' AND u.is_demo = 0").get(id);
      if (!o) throw new HttpError(404, 'الطلب غير موجود');
      const prevApproval = o.approval_status;
      await q('UPDATE orders SET approval_status = ?, reject_reason = ? WHERE id = ?').run(decision, reason, o.id);

      // استعادة كميات المخزون ودُفعات FIFO تلقائيًا عند رفض الطلب (وخصمها مجددًا عند إعادة الاعتماد بعد الرفض)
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
          await q('UPDATE orders SET cost_total = ? WHERE id = ?').run(Math.round(costTotal * 100) / 100, o.id);
        }
      }

      const custPlain = model.dec(o.customer);
      await logAudit(modUser.id, decision === 'approved' ? 'order.approve' : 'order.reject', 'order', o.id, { no: o.no, userId: o.user_id, reason }, ip);
      await notify(
        o.user_id,
        decision === 'approved' ? 'ok' : 'warning',
        decision === 'approved' ? `تم اعتماد الطلب #${o.no} ✓` : `تم رفض الطلب #${o.no}`,
        decision === 'approved' ? `الطلب الخاص بالعميل ${custPlain} معتمد وجاهز للمزامنة والشحن.` : `سبب الرفض: ${reason} — تم استرجاع كميات المخزون تلقائيًا.`,
        '#/ord'
      );
      return { ok: true, type: 'order', item: model.orderOf(await q('SELECT * FROM orders WHERE id = ?').get(o.id)) };
    });
  };

  r.post('/api/moderator/approvals/:type/:id/approve', ({ user, params, ip }) =>
    handleModItemDecision({ modUser: user, rawType: params.type, itemId: params.id, decision: 'approved', reasonText: '', ip }),
    { moderator: true, permission: 'review_products_orders' });

  r.post('/api/moderator/approvals/:type/:id/reject', ({ user, params, body, ip }) =>
    handleModItemDecision({ modUser: user, rawType: params.type, itemId: params.id, decision: 'rejected', reasonText: body.reason, ip }),
    { moderator: true, permission: 'review_products_orders' });
};
