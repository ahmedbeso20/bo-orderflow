# دليل رفع OrderFlow على Hostinger VPS + Supabase

هذا الدليل يوضّح خطوات رفع **OrderFlow** على **Hostinger KVM VPS** (بنظام Ubuntu 24.04 + Docker + SSL تلقائي عبر Caddy) مع ربط قاعدة البيانات وتخزين الصور والنسخ الاحتياطية على **Supabase**.

---

## المعمارية
- **Hostinger VPS (Docker Compose):**
  - `caddy` (المنافذ 80 و 443): شهادة SSL مجانية وتلقائية (Let's Encrypt) + Reverse Proxy.
  - `web` (Next.js 16): الواجهة الأمامية الحديثة.
  - `api` (Node.js 22): الخادم والمنطق الأمني والتكامل مع الأسواق (أمازون، نون، جوميا، ترينديول، كنز) وشركات الشحن (بوسطة، أرامكس، مايلرز) وكاشير وGemini AI.
- **Supabase (مشروع `orderflow` — منطقة Frankfurt `eu-central-1`):**
  - **PostgreSQL Database:** جميع الجداول (36 جدولًا) مع تفعيل RLS وحجب الوصول المباشر عبر Data API.
  - **Supabase Storage:**
    - `product-images`: تخزين دائم لصور المنتجات ومخرجات AI Photo Studio.
    - `orderflow-backups`: تخزين خاص للنسخ الاحتياطية عند الحاجة.

---

## الخطوة 1: تجهيز بيانات الاتصال من Supabase
تم بالفعل إنشاء المشروع وتطبيق الجداول والـ Storage Buckets على مشروعك:
- **Project Ref:** `gmwmgxuorqdnsdldsysc`
- **Project URL:** `https://gmwmgxuorqdnsdldsysc.supabase.co`
- **Region:** `eu-central-1` (Frankfurt)

من لوحة **Supabase Dashboard** لمشروع `orderflow`:
1. **رابط قاعدة البيانات (`DATABASE_URL`):**
   - اضغط **Connect** في أعلى الصفحة ← تبويب **Connection String** ← اختر **Transaction pooler** (المنفذ `6543`) أو **Session pooler** (المنفذ `5432`).
   - انسخ الرابط واستبدل `[YOUR-PASSWORD]` بكلمة مرور قاعدة البيانات (ولو نسيتها اضغط **Database Settings ← Reset database password**).
   - مثال:
     ```text
     postgresql://postgres.gmwmgxuorqdnsdldsysc:YOUR_DB_PASSWORD@aws-0-eu-central-1.pooler.supabase.com:6543/postgres
     ```
2. **مفاتيح الـ API (`SUPABASE_PUBLISHABLE_KEY` و `SUPABASE_SERVICE_ROLE_KEY`):**
   - اذهب إلى **Project Settings ← API Keys**.
   - انسخ `Publishable key` (`sb_publishable_...`) إلى `SUPABASE_PUBLISHABLE_KEY`.
   - انسخ `Secret key` (`sb_secret_...`) أو `service_role` key إلى `SUPABASE_SERVICE_ROLE_KEY` (يُستخدم داخل السيرفر فقط ولا يُرسل أبدًا للمتصفح).

---

## الخطوة 2: ربط الدومين بـ Hostinger VPS
من لوحة DNS الخاصة بدومينك (Hostinger hPanel أو Cloudflare):
- أنشئ سجل **A Record**:
  - **Name:** `@` (أو `app` إذا كنت ستستخدم `app.yourdomain.com`)
  - **Value:** عنوان الـ IPv4 الخاص بـ Hostinger VPS
  - **TTL:** 300
- تأكد من فتح المنافذ `80` و `443` في جدار الحماية (Hostinger Firewall + UFW).

---

## الخطوة 3: سحب الكود وتشغيل الموقع على Hostinger VPS
اتصل بالسيرفر عبر SSH:
```bash
ssh root@YOUR_VPS_IP
```

ثم نفّذ:
```bash
# 1. استنساخ المشروع
git clone https://github.com/ahmedbeso20/bo-orderflow.git /opt/orderflow
cd /opt/orderflow

# 2. إنشاء ملف الإعدادات من القالب
cp .env.example .env

# 3. توليد مفاتيح التشفير الآمنة
node -e "console.log('SESSION_SECRET=' + require('crypto').randomBytes(32).toString('hex'))" 2>/dev/null || openssl rand -hex 32
openssl rand -hex 32  # انسخها في SESSION_SECRET
openssl rand -hex 32  # انسخها في DATA_ENCRYPTION_KEY
openssl rand -hex 32  # انسخها في BACKUP_ENCRYPTION_KEY

# 4. تعديل ملف .env
nano .env
```

عبّئ القيم الأساسية في `.env`:
- `DOMAIN=app.yourdomain.com`
- `APP_URL=https://app.yourdomain.com`
- `NEXT_PUBLIC_APP_URL=https://app.yourdomain.com`
- `ALLOWED_ORIGINS=https://app.yourdomain.com`
- `DATABASE_URL=...` (من Supabase)
- `SUPABASE_URL=https://gmwmgxuorqdnsdldsysc.supabase.co`
- `SUPABASE_PUBLISHABLE_KEY=...`
- `SUPABASE_SERVICE_ROLE_KEY=...`
- `SESSION_SECRET=...` (64 حرفًا)
- `DATA_ENCRYPTION_KEY=...` (64 حرفًا مختلفة)
- `OWNER_EMAIL=...` و `OWNER_PHONE=...` و `OWNER_PASSWORD=...` (12 حرفًا فأكثر)
- وأضف مفاتيح الخدمات التي تستخدمها (`RESEND_API_KEY`, `MAIL_FROM`, `KASHIER_*`, `GEMINI_API_KEY`, `TURNSTILE_*`).

ثم شغّل سكربت الرفع التلقائي:
```bash
chmod +x scripts/deploy-hostinger.sh
bash scripts/deploy-hostinger.sh
```

---

## الخطوة 4: التحقق بعد التشغيل
1. افتح `https://app.yourdomain.com/api/health` — يجب أن يرجع:
   ```json
   { "ok": true, "db": true, "dbEngine": "pg", "storage": "supabase", ... }
   ```
2. سجّل الدخول بحساب المالك في `https://app.yourdomain.com/login` وفعّل المصادقة الثنائية **2FA (TOTP)** الإلزامية.
3. من لوحة المالك تحقق من صفحة **جاهزية الإنتاج (Readiness)** لتأكيد حالة قاعدة البيانات وStorage والبريد وكاشير وGemini.

---

## تحديث الموقع لاحقًا (Zero-headache Redeploy)
```bash
cd /opt/orderflow
git pull origin main
docker compose up -d --build
```
جميع بياناتك وصور منتجاتك محفوظة بشكل دائم في **Supabase** ولن تتأثر بإعادة بناء الحاويات.
