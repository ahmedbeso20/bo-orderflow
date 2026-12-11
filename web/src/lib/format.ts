export function fmtEGP(amount: number | string | null | undefined): string {
  const n = Number(amount || 0);
  return `${Math.round(n).toLocaleString('ar-EG')} ج.م`;
}

export function fmtNum(value: number | string | null | undefined): string {
  return Number(value || 0).toLocaleString('ar-EG');
}

export function fmtDate(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('ar-EG', { year: 'numeric', month: 'short', day: 'numeric' });
}

export const MARKET_NAMES: Record<string, string> = {
  a: 'أمازون مصر',
  n: 'نون',
  j: 'جوميا',
  t: 'ترينديول',
  k: 'كنز'
};

export const ORDER_STATUS_LABELS: Record<number, { label: string; tone: string }> = {
  0: { label: 'قيد التجهيز', tone: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200' },
  1: { label: 'تم الشحن', tone: 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200' },
  2: { label: 'تم التسليم', tone: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200' },
  3: { label: 'مرتجع RTO', tone: 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200' },
  4: { label: 'ملغى', tone: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300' }
};

const LEGACY_LINK_MAP: Record<string, string> = {
  '#/': '/dashboard',
  '#/dash': '/dashboard',
  '#/prod': '/dashboard/products',
  '#/ord': '/dashboard/orders',
  '#/pay': '/dashboard/billing',
  '#/cod': '/dashboard/cod',
  '#/ret': '/dashboard/returns',
  '#/crm': '/dashboard/customers',
  '#/int': '/dashboard/integrations',
  '#/ai': '/dashboard/ai',
  '#/pnl': '/dashboard/pnl',
  '#/studio': '/dashboard/photo-studio',
  '#/set': '/dashboard/settings',
  '#/help': '/dashboard/services',
  '#/services': '/dashboard/services',
  '#/notifications': '/dashboard/notifications'
};

export function mapLegacyLink(link?: string | null): string {
  const raw = String(link || '').trim();
  if (!raw) return '/dashboard';
  const baseHash = raw.split('?')[0].replace(/\/+$/, '') || '#/';
  if (raw.startsWith('#/')) {
    return LEGACY_LINK_MAP[baseHash === '#' ? '#/' : baseHash] || '/dashboard';
  }
  if (raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\')) {
    return raw;
  }
  return '/dashboard';
}

export function formatPlanAr(plan?: string | null): string {
  const key = String(plan || '').trim().toLowerCase();
  const map: Record<string, string> = {
    free: 'مجانية (البداية)',
    pro: 'محترف',
    business: 'شركات',
    enterprise: 'مؤسسات'
  };
  return map[key] || (plan ? String(plan) : '—');
}

export function formatPaymentStatusAr(status?: string | null): string {
  const key = String(status || '').trim().toLowerCase();
  const map: Record<string, string> = {
    paid: 'مدفوعة',
    success: 'مدفوعة',
    completed: 'مكتملة',
    pending: 'قيد الانتظار',
    review: 'قيد المراجعة',
    processing: 'جارٍ المعالجة',
    failed: 'فشلت',
    cancelled: 'ملغاة',
    canceled: 'ملغاة',
    refunded: 'مستردة',
    expired: 'منتهية'
  };
  return map[key] || (status ? String(status) : '—');
}

export function formatAccountStatusAr(status?: string | null): string {
  const key = String(status || '').trim().toLowerCase();
  const map: Record<string, string> = {
    active: 'نشط',
    approved: 'معتمد',
    pending: 'قيد المراجعة',
    rejected: 'مرفوض',
    suspended: 'موقوف',
    disabled: 'معطّل',
    deleted: 'محذوف'
  };
  return map[key] || (status ? String(status) : '—');
}

export function formatTicketStatusAr(status?: string | null): string {
  const key = String(status || '').trim().toLowerCase();
  const map: Record<string, string> = {
    open: 'مفتوحة',
    pending: 'قيد الانتظار',
    scheduled: 'مجدولة',
    in_progress: 'قيد التنفيذ',
    resolved: 'تم الحل',
    completed: 'مكتمل',
    closed: 'مغلقة',
    cancelled: 'ملغى',
    canceled: 'ملغى'
  };
  return map[key] || (status ? String(status) : '—');
}

export function formatOutboxStatusAr(status?: string | null): string {
  const key = String(status || '').trim().toLowerCase();
  const map: Record<string, string> = {
    pending: 'قيد الانتظار',
    queued: 'في الطابور',
    processing: 'جارٍ الدفع',
    retrying: 'إعادة محاولة',
    retry: 'إعادة محاولة',
    done: 'تمت المزامنة',
    synced: 'تمت المزامنة',
    success: 'ناجحة',
    completed: 'مكتملة',
    failed: 'فشلت',
    error: 'خطأ',
    skipped: 'تم التخطي',
    idle: 'خامل'
  };
  return map[key] || (status ? String(status) : '—');
}

export function formatAiSourceAr(source?: string | null): string {
  const key = String(source || '').trim().toLowerCase();
  if (!key) return '';
  const map: Record<string, string> = {
    gemini: 'Gemini AI',
    'gemini-live': 'Gemini AI (مباشر)',
    'gemini-search': 'Gemini AI مع بحث الويب',
    'gemini-thinking': 'Gemini AI (تحليل عميق)',
    fallback: 'محرك تحليلي محلي (تقديري)',
    local: 'محرك تحليلي محلي',
    demo: 'نتيجة تجريبية',
    heuristic: 'تحليل محلي ذكي',
    cache: 'نتيجة محفوظة مؤقتًا'
  };
  if (map[key]) return map[key];
  if (key.includes('gemini')) return 'Gemini AI';
  if (key.includes('fallback') || key.includes('local') || key.includes('mock')) return 'محرك تحليلي محلي';
  return String(source);
}

export function formatAuditActionAr(action?: string | null): string {
  const key = String(action || '').trim();
  if (!key) return '—';
  const map: Record<string, string> = {
    'auth.login': 'تسجيل دخول',
    'auth.logout': 'تسجيل خروج',
    'auth.register': 'تسجيل حساب جديد',
    'auth.password_reset': 'إعادة تعيين كلمة المرور',
    'auth.2fa_enable': 'تفعيل المصادقة الثنائية',
    'auth.2fa_disable': 'تعطيل المصادقة الثنائية',
    'client.approve': 'تفعيل حساب تاجر',
    'client.reject': 'رفض حساب تاجر',
    'client.suspend': 'إيقاف حساب تاجر',
    'client.status': 'تغيير حالة تاجر',
    'client.status_update': 'تغيير حالة تاجر',
    'client.plan': 'تعديل باقة تاجر',
    'client.plan_update': 'تعديل باقة تاجر',
    'client.impersonate': 'بدء معاينة متجر (قراءة فقط)',
    'moderator.create': 'إضافة مشرف جديد',
    'moderator.delete': 'حذف مشرف',
    'moderator.status': 'تحديث حالة مشرف',
    'moderator.permissions': 'تعديل صلاحيات مشرف',
    'moderator.reset_2fa': 'إعادة تعيين 2FA لمشرف',
    'approval.approve': 'اعتماد منتج/طلب',
    'approval.reject': 'رفض منتج/طلب',
    'payment.refund': 'استرداد دفعة',
    'payment.review': 'مراجعة دفعة',
    'payment.approve': 'اعتماد دفعة',
    'payment.reject': 'رفض دفعة',
    'payment.reconcile': 'مطابقة المدفوعات المعلقة',
    'coupon.create': 'إنشاء كوبون خصم',
    'coupon.update': 'تحديث كوبون خصم',
    'coupon.delete': 'حذف كوبون خصم',
    'ticket.reply': 'الرد على تذكرة دعم',
    'service.status': 'تحديث طلب خدمة خبراء',
    'platform.settings_update': 'تحديث إعدادات المنصة',
    'platform.mail_test': 'اختبار البريد الإلكتروني',
    'platform.sms_test': 'اختبار رسائل SMS',
    'platform.backup': 'إنشاء نسخة احتياطية',
    'security.ack': 'الإقرار بتنبيه أمني',
    'security.alert_test': 'إرسال تنبيه أمني اختباري',
    'pii.read': 'عرض بيانات شخصية',
    'pii.export': 'تصدير بيانات شخصية'
  };
  return map[key] || key;
}

export function safeExternalUrl(url?: string | null): string | null {
  const raw = String(url || '').trim();
  if (!raw || /[\u0000-\u001F\u007F]/.test(raw)) return null;
  if (raw.startsWith('/')) {
    if (raw.startsWith('//') || raw.startsWith('/\\')) return null;
    return raw;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}
