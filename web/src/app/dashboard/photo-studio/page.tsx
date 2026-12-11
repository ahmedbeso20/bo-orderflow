'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { AppShell } from '@/components/AppShell';
import { api, ApiError } from '@/lib/api';
import { useBootstrap } from '@/lib/useBootstrap';
import { fmtNum } from '@/lib/format';
import type { Product } from '@/lib/types';

type TargetMarketplace = 'amazon' | 'noon' | 'jumia' | 'trendyol' | 'kenzz';
type StudioPresetId =
  | 'amazon_main_white'
  | 'noon_pearl_podium'
  | 'egyptian_lifestyle'
  | 'infographic_clean';
type ApiAspectRatio = '1:1' | '4:5';
type CheckSeverity = 'pass' | 'warn' | 'fail';

interface ComplianceCheck {
  code: string;
  severity: CheckSeverity;
  passed: boolean;
  titleAr: string;
  fixHintAr: string;
}

interface ComplianceReport {
  score: number;
  passed: boolean;
  marketplace: TargetMarketplace;
  metrics: {
    width: number;
    height: number;
    aspectRatio: number;
    borderWhitePct: number;
    borderHex: string;
    fillRatio: number;
    fillPct: number;
  };
  checks: ComplianceCheck[];
}

interface PhotoStudioResponse {
  ok?: boolean;
  source?: string;
  model?: string;
  preset?: string;
  notice?: string;
  imageUrl?: string;
  image?: { url?: string };
}

const ALLOWED_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp'
]);
const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4MB

const MARKETPLACE_TARGETS: Array<{
  id: TargetMarketplace;
  label: string;
  specLabel: string;
  targetWidth: number;
  targetHeight: number;
  defaultApiRatio: ApiAspectRatio;
}> = [
  {
    id: 'amazon',
    label: 'أمازون مصر',
    specLabel: '1600×1600 · 1:1',
    targetWidth: 1600,
    targetHeight: 1600,
    defaultApiRatio: '1:1'
  },
  {
    id: 'noon',
    label: 'نون مصر',
    specLabel: '1280×1600 · 4:5',
    targetWidth: 1280,
    targetHeight: 1600,
    defaultApiRatio: '4:5'
  },
  {
    id: 'jumia',
    label: 'جوميا',
    specLabel: '1600×1600 · 1:1',
    targetWidth: 1600,
    targetHeight: 1600,
    defaultApiRatio: '1:1'
  },
  {
    id: 'trendyol',
    label: 'ترينديول',
    specLabel: '1200×1800 · 2:3',
    targetWidth: 1200,
    targetHeight: 1800,
    defaultApiRatio: '4:5'
  },
  {
    id: 'kenzz',
    label: 'كنز',
    specLabel: '1600×1600 · 1:1',
    targetWidth: 1600,
    targetHeight: 1600,
    defaultApiRatio: '1:1'
  }
];

const STUDIO_PRESETS: Array<{
  id: StudioPresetId;
  labelAr: string;
  descriptionAr: string;
}> = [
  {
    id: 'amazon_main_white',
    labelAr: 'خلفية بيضاء رسمية لأمازون',
    descriptionAr: 'خلفية بيضاء نقية #FFFFFF مع إضاءة استوديو وملء 85% من الإطار'
  },
  {
    id: 'noon_pearl_podium',
    labelAr: 'منصة عرض نون الفاخرة',
    descriptionAr: 'منصة بيضاء لؤلؤية بظل أرضي ناعم متوافقة مع نون مصر'
  },
  {
    id: 'egyptian_lifestyle',
    labelAr: 'تصوير لايف ستايل واقعي',
    descriptionAr: 'مشهد استخدام عصري دافئ يرفع معدل التحويل على السوشيال والأسواق'
  },
  {
    id: 'infographic_clean',
    labelAr: 'تصميم إنفوجرافيك للمزايا',
    descriptionAr: 'توزيع بصري نظيف يبرز المنتج بمساحة جانبية لعرض المزايا'
  }
];

function isSafeImageSrc(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
    return trimmed;
  }
  if (/^\/api\/uploads\/products\/[A-Za-z0-9._-]+$/.test(trimmed) && !trimmed.includes('..')) {
    return trimmed;
  }
  if (/^https:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:') return parsed.href;
    } catch {
      return null;
    }
  }
  return null;
}

function rgbToHex(r: number, g: number, b: number): string {
  const hex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0').toUpperCase();
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new window.Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('تعذّر تحميل بيانات الصورة للفحص.'));
    img.src = src;
  });
}

async function auditImageCompliance(
  src: string,
  marketplace: TargetMarketplace
): Promise<ComplianceReport> {
  const img = await loadImageElement(src);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;

  const maxSample = 480;
  const scale = Math.min(1, maxSample / Math.max(w, h, 1));
  const sw = Math.max(1, Math.round(w * scale));
  const sh = Math.max(1, Math.round(h * scale));

  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('المتصفح لا يدعم سياق Canvas ثنائي الأبعاد.');
  }
  ctx.drawImage(img, 0, 0, sw, sh);
  const rgba = ctx.getImageData(0, 0, sw, sh).data;

  const checks: ComplianceCheck[] = [];
  let score = 100;

  // 1) Dimensions / Resolution
  const minSide = Math.min(w, h);
  let resSeverity: CheckSeverity = 'pass';
  let resPassed = true;
  let resTitle = `دقة ممتازة (${w}×${h} بكسل — تدعم التكبير Zoom)`;
  let resHint = 'الأبعاد مطابقة لمتطلبات العرض الاحترافي.';
  if (minSide < 500) {
    score -= 35;
    resSeverity = 'fail';
    resPassed = false;
    resTitle = `دقة منخفضة جدًا (${w}×${h} بكسل — سترفضها المنصة فورًا)`;
    resHint = 'استخدم صورة أعلى دقة أو اضغط «تجهيز محلي فوري» لرفع المقاس.';
  } else if (minSide < 1000) {
    score -= 25;
    resSeverity = 'fail';
    resPassed = false;
    resTitle = `دقة أقل من الحد الأدنى (${w}×${h} بكسل — المطلوب ١٠٠٠ بكسل على الأقل)`;
    resHint = 'ارفع صورة بحد أدنى ١٠٠٠ بكسل، ويفضّل ١٦٠٠ بكسل لتفعيل ميزة التكبير.';
  } else if (minSide < 1600) {
    score -= 4;
    resSeverity = 'warn';
    resPassed = true;
    resTitle = `دقة مقبولة (${w}×${h} بكسل — يُفضّل ١٦٠٠ بكسل فأكثر لتفعيل Zoom)`;
    resHint = 'الصورة مقبولة، لكن رفع المقاس إلى ١٦٠٠ يحسّن تجربة التكبير.';
  }
  checks.push({ code: 'RESOLUTION', severity: resSeverity, passed: resPassed, titleAr: resTitle, fixHintAr: resHint });

  // 2) Aspect Ratio
  const aspectRatio = Number((w / Math.max(h, 1)).toFixed(4));
  const isSquare = Math.abs(aspectRatio - 1) <= 0.02;
  const isFourFive = Math.abs(aspectRatio - 0.8) <= 0.03;
  const isTwoThree = Math.abs(aspectRatio - 2 / 3) <= 0.03;
  const isNoonPortrait = Math.abs(aspectRatio - 0.73) <= 0.03;

  let aspectPassed = false;
  let aspectSeverity: CheckSeverity = 'fail';
  let aspectTitle = '';
  let aspectHint = '';

  if (marketplace === 'amazon' || marketplace === 'jumia' || marketplace === 'kenzz') {
    const mLabel = MARKETPLACE_TARGETS.find((m) => m.id === marketplace)?.label || marketplace;
    aspectPassed = isSquare;
    aspectSeverity = isSquare ? 'pass' : 'fail';
    aspectTitle = isSquare
      ? `نسبة الأبعاد مربعة 1:1 مطابقة تمامًا لشروط ${mLabel}`
      : `نسبة الأبعاد (${w}×${h}) غير مربعة 1:1 المطلوبة لمنصة ${mLabel}`;
    aspectHint = isSquare ? 'النسبة مربعة مثالية.' : `تشترط ${mLabel} نسبة 1:1 (مثال ١٦٠٠×١٦٠٠).`;
  } else if (marketplace === 'noon') {
    aspectPassed = isFourFive || isSquare || isNoonPortrait;
    aspectSeverity = aspectPassed ? 'pass' : 'fail';
    aspectTitle = aspectPassed
      ? `نسبة الأبعاد (${isFourFive ? '4:5' : isSquare ? '1:1' : '730×1000'}) مطابقة لشروط نون مصر`
      : `نسبة الأبعاد (${w}×${h}) غير مطابقة لنون مصر (تقبل 4:5 أو 1:1)`;
    aspectHint = aspectPassed ? 'النسبة معتمدة لنون مصر.' : 'اضبط المقاس على 4:5 (١٢٨٠×١٦٠٠) أو 1:1.';
  } else {
    // Trendyol 2:3 target
    if (isTwoThree) {
      aspectPassed = true;
      aspectSeverity = 'pass';
      aspectTitle = 'نسبة الأبعاد 2:3 مطابقة تمامًا لشروط ترينديول';
      aspectHint = 'النسبة الرأسية مثالية لبطاقات عرض ترينديول.';
    } else if (isFourFive) {
      aspectPassed = true;
      aspectSeverity = 'warn';
      aspectTitle = 'نسبة الأبعاد 4:5 قريبة — يُفضّل 2:3 (١٢٠٠×١٨٠٠) لترينديول';
      aspectHint = 'استخدم «تجهيز محلي فوري» لإخراجها بمقاس 2:3 دقيق.';
      score -= 8;
    } else {
      aspectPassed = false;
      aspectSeverity = 'fail';
      aspectTitle = `نسبة الأبعاد (${w}×${h}) غير مطابقة لنسبة 2:3 المطلوبة لترينديول`;
      aspectHint = 'ترينديول يفضّل نسبة 2:3 (مثال ١٢٠٠×١٨٠٠) لتجنب اقتصاص المنتج.';
    }
  }
  if (!aspectPassed) score -= 20;
  checks.push({ code: 'ASPECT_RATIO', severity: aspectSeverity, passed: aspectPassed, titleAr: aspectTitle, fixHintAr: aspectHint });

  // 3) Outer border pure white coverage (4% ring)
  const marginX = Math.max(1, Math.round(sw * 0.04));
  const marginY = Math.max(1, Math.round(sh * 0.04));
  const stepX = Math.max(1, Math.floor(sw / 240));
  const stepY = Math.max(1, Math.floor(sh / 240));

  let borderTotal = 0;
  let borderPureWhite = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;

  for (let y = 0; y < sh; y += stepY) {
    const inY = y < marginY || y >= sh - marginY;
    for (let x = 0; x < sw; x += stepX) {
      const inX = x < marginX || x >= sw - marginX;
      if (!inY && !inX) continue;
      const idx = (y * sw + x) * 4;
      const a = rgba[idx + 3];
      const r = a < 250 ? Math.round((rgba[idx] * a + 255 * (255 - a)) / 255) : rgba[idx];
      const g = a < 250 ? Math.round((rgba[idx + 1] * a + 255 * (255 - a)) / 255) : rgba[idx + 1];
      const b = a < 250 ? Math.round((rgba[idx + 2] * a + 255 * (255 - a)) / 255) : rgba[idx + 2];
      borderTotal += 1;
      sumR += r;
      sumG += g;
      sumB += b;
      if (r >= 253 && g >= 253 && b >= 253 && a >= 250) {
        borderPureWhite += 1;
      }
    }
  }

  const borderWhitePct = borderTotal > 0 ? Math.round((borderPureWhite / borderTotal) * 1000) / 10 : 0;
  const avgR = borderTotal > 0 ? sumR / borderTotal : 0;
  const avgG = borderTotal > 0 ? sumG / borderTotal : 0;
  const avgB = borderTotal > 0 ? sumB / borderTotal : 0;
  const borderHex = rgbToHex(avgR, avgG, avgB);
  const bgPassed = borderWhitePct >= 92 && avgR >= 252 && avgG >= 252 && avgB >= 252;

  let bgSeverity: CheckSeverity = 'pass';
  if (!bgPassed) {
    score -= borderWhitePct < 50 ? 35 : 25;
    bgSeverity = borderWhitePct >= 75 ? 'warn' : 'fail';
  }
  checks.push({
    code: 'PURE_WHITE_BG',
    severity: bgSeverity,
    passed: bgPassed,
    titleAr: bgPassed
      ? `خلفية بيضاء نقية مطابقة (${borderHex} — نقاء الحواف ${borderWhitePct}٪)`
      : `الخلفية ليست بيضاء نقية #FFFFFF (المكتشف ${borderHex} — نقاء ${borderWhitePct}٪)`,
    fixHintAr: bgPassed
      ? 'الخلفية مطابقة لسياسة الصورة الرئيسية.'
      : 'اختر نمط «خلفية بيضاء رسمية لأمازون» أو استخدم التجهيز المحلي الفوري لتوحيد الحواف.'
  });

  // 4) Foreground fill ratio (85% rule)
  const scanStepX = Math.max(1, Math.floor(sw / 320));
  const scanStepY = Math.max(1, Math.floor(sh / 320));
  let minX = sw;
  let maxX = -1;
  let minY = sh;
  let maxY = -1;
  const bgRefR = borderTotal > 0 ? avgR : 255;
  const bgRefG = borderTotal > 0 ? avgG : 255;
  const bgRefB = borderTotal > 0 ? avgB : 255;
  const isBgBright = bgRefR >= 220 && bgRefG >= 220 && bgRefB >= 220;

  for (let y = 0; y < sh; y += scanStepY) {
    for (let x = 0; x < sw; x += scanStepX) {
      const idx = (y * sw + x) * 4;
      const a = rgba[idx + 3];
      if (a < 20) continue;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const isWhite = r >= 248 && g >= 248 && b >= 248;
      const dist = Math.abs(r - bgRefR) + Math.abs(g - bgRefG) + Math.abs(b - bgRefB);
      const isFg = isBgBright ? !isWhite && dist > 24 : dist > 36;
      if (isFg) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  let bboxW = 0;
  let bboxH = 0;
  if (maxX >= minX && maxY >= minY) {
    bboxW = Math.min(sw, maxX - minX + scanStepX);
    bboxH = Math.min(sh, maxY - minY + scanStepY);
  }
  const fillRatio = Number(Math.max(bboxW / sw, bboxH / sh).toFixed(3));
  const fillPct = Math.round(fillRatio * 100);
  const fillPassed = fillRatio >= 0.75 && fillRatio <= 0.92;
  let fillSeverity: CheckSeverity = 'pass';
  let fillTitle = `نسبة امتلاء المنتج مثالية (${fillPct}٪ — النطاق الموصى به ٧٥٪ إلى ٩٢٪)`;
  let fillHint = 'حجم المنتج وتمركزه مثاليان للظهور في نتائج البحث.';

  if (fillRatio < 0.75) {
    fillSeverity = fillRatio < 0.55 ? 'fail' : 'warn';
    fillTitle = `المنتج صغير داخل الإطار (${fillPct}٪ فقط — المستهدف نحو ٨٥٪)`;
    fillHint = 'قص الهوامش الفارغة ووسّط المنتج ليشغل نحو ٨٥٪ من الإطار.';
    score -= fillRatio < 0.55 ? 20 : 12;
  } else if (fillRatio > 0.92) {
    fillSeverity = 'warn';
    fillTitle = `المنتج قريب جدًا من الحواف (${fillPct}٪ — قد يُقتص جزء منه)`;
    fillHint = 'أضف هامشًا أبيضًا متوازنًا حول المنتج ليصل الامتلاء إلى ٨٥٪.';
    if (fillRatio > 0.95) score -= 10;
  }
  checks.push({ code: 'FRAME_FILL_RATIO', severity: fillSeverity, passed: fillPassed, titleAr: fillTitle, fixHintAr: fillHint });

  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  const hasFail = checks.some((c) => c.severity === 'fail');
  const passed = !hasFail && finalScore >= 85 && bgPassed && resPassed && aspectPassed && fillPassed;

  return {
    score: finalScore,
    passed,
    marketplace,
    metrics: { width: w, height: h, aspectRatio, borderWhitePct, borderHex, fillRatio, fillPct },
    checks
  };
}

async function buildLocalWhiteFramedImage(
  src: string,
  targetW: number,
  targetH: number
): Promise<string> {
  const img = await loadImageElement(src);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;

  const probe = document.createElement('canvas');
  probe.width = w;
  probe.height = h;
  const pCtx = probe.getContext('2d', { willReadFrequently: true });
  if (!pCtx) throw new Error('تعذّرت معالجة الصورة محليًا.');
  pCtx.fillStyle = '#FFFFFF';
  pCtx.fillRect(0, 0, w, h);
  pCtx.drawImage(img, 0, 0, w, h);

  const data = pCtx.getImageData(0, 0, w, h).data;
  const step = Math.max(1, Math.floor(Math.max(w, h) / 400));
  let minX = w;
  let maxX = -1;
  let minY = h;
  let maxY = -1;
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      if (data[i] < 246 || data[i + 1] < 246 || data[i + 2] < 246) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  const cropX = maxX >= minX ? Math.max(0, minX - step) : 0;
  const cropY = maxY >= minY ? Math.max(0, minY - step) : 0;
  const cropW = maxX >= minX ? Math.min(w - cropX, maxX - minX + step * 2) : w;
  const cropH = maxY >= minY ? Math.min(h - cropY, maxY - minY + step * 2) : h;

  const out = document.createElement('canvas');
  out.width = targetW;
  out.height = targetH;
  const oCtx = out.getContext('2d');
  if (!oCtx) throw new Error('تعذّر إنشاء الصورة النهائية.');
  oCtx.fillStyle = '#FFFFFF';
  oCtx.fillRect(0, 0, targetW, targetH);

  const maxDrawW = targetW * 0.85;
  const maxDrawH = targetH * 0.85;
  const ratio = Math.min(maxDrawW / Math.max(cropW, 1), maxDrawH / Math.max(cropH, 1));
  const drawW = Math.round(cropW * ratio);
  const drawH = Math.round(cropH * ratio);
  const offsetX = Math.round((targetW - drawW) / 2);
  const offsetY = Math.round((targetH - drawH) / 2);

  oCtx.imageSmoothingEnabled = true;
  oCtx.imageSmoothingQuality = 'high';
  oCtx.drawImage(probe, cropX, cropY, cropW, cropH, offsetX, offsetY, drawW, drawH);
  return out.toDataURL('image/png');
}

function severityBadge(severity: CheckSeverity) {
  if (severity === 'pass') {
    return {
      label: 'مطابق',
      cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
    };
  }
  if (severity === 'warn') {
    return {
      label: 'تحذير',
      cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200'
    };
  }
  return {
    label: 'غير مطابق',
    cls: 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200'
  };
}

export default function PhotoStudioPage() {
  const { data: boot } = useBootstrap();
  const [products, setProducts] = useState<Product[]>([]);
  const [loadingProducts, setLoadingProducts] = useState(false);

  const [marketplace, setMarketplace] = useState<TargetMarketplace>('amazon');
  const [preset, setPreset] = useState<StudioPresetId>('amazon_main_white');
  const [aspectRatio, setAspectRatio] = useState<ApiAspectRatio>('1:1');
  const [productId, setProductId] = useState('');
  const [productName, setProductName] = useState('');
  const [setAsMain, setSetAsMain] = useState(false);
  const [customHint, setCustomHint] = useState('');

  const [sourceDataUrl, setSourceDataUrl] = useState<string | null>(null);
  const [sourceFileInfo, setSourceFileInfo] = useState<{ name: string; sizeKb: number } | null>(null);
  const [compliance, setCompliance] = useState<ComplianceReport | null>(null);
  const [auditing, setAuditing] = useState(false);

  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [resultMeta, setResultMeta] = useState<{ source: string; model?: string; savedToProduct: boolean } | null>(null);
  const [resultCompliance, setResultCompliance] = useState<ComplianceReport | null>(null);

  const [generating, setGenerating] = useState(false);
  const [fixingLocal, setFixingLocal] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const isReadOnly = Boolean(boot?.me?.readOnly || boot?.me?.impersonatedBy);

  useEffect(() => {
    if (!boot?.me) return;
    let active = true;
    setLoadingProducts(true);
    api
      .get<{ products?: Product[] }>('/api/products')
      .then((res) => {
        if (active) setProducts(res.products || []);
      })
      .catch(() => {
        if (active) setProducts(boot.products || []);
      })
      .finally(() => {
        if (active) setLoadingProducts(false);
      });
    return () => {
      active = false;
    };
  }, [boot?.me, boot?.products]);

  useEffect(() => {
    if (!sourceDataUrl) {
      setCompliance(null);
      return;
    }
    let cancelled = false;
    setAuditing(true);
    auditImageCompliance(sourceDataUrl, marketplace)
      .then((rep) => {
        if (!cancelled) setCompliance(rep);
      })
      .catch((err) => {
        if (!cancelled) {
          setCompliance(null);
          setError(err instanceof Error ? err.message : 'تعذّر فحص مطابقة الصورة.');
        }
      })
      .finally(() => {
        if (!cancelled) setAuditing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sourceDataUrl, marketplace]);

  useEffect(() => {
    const safe = isSafeImageSrc(resultUrl);
    if (!safe || safe.startsWith('https://')) {
      setResultCompliance(null);
      return;
    }
    let cancelled = false;
    auditImageCompliance(safe, marketplace)
      .then((rep) => {
        if (!cancelled) setResultCompliance(rep);
      })
      .catch(() => {
        if (!cancelled) setResultCompliance(null);
      });
    return () => {
      cancelled = true;
    };
  }, [resultUrl, marketplace]);

  function handleMarketplaceChange(next: TargetMarketplace) {
    setMarketplace(next);
    const spec = MARKETPLACE_TARGETS.find((m) => m.id === next);
    if (spec) {
      setAspectRatio(spec.defaultApiRatio);
    }
  }

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    setError('');
    setNotice('');
    setResultUrl(null);
    setResultMeta(null);
    setResultCompliance(null);

    const file = e.target.files?.[0];
    if (!file) return;

    const mime = (file.type || '').toLowerCase();
    const lowerName = file.name.toLowerCase();
    if (mime === 'image/svg+xml' || lowerName.endsWith('.svg')) {
      setError('ملفات SVG غير مسموحة لأسباب أمنية. ارفع صورة PNG أو JPEG أو WEBP فقط.');
      e.target.value = '';
      return;
    }
    if (!ALLOWED_MIME_TYPES.has(mime)) {
      setError('صيغة الملف غير مدعومة. يُسمح فقط بصور PNG أو JPEG أو WEBP.');
      e.target.value = '';
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      setError('حجم الصورة يتجاوز الحد الأقصى المسموح (٤ ميجابايت). يرجى ضغطها والمحاولة مجددًا.');
      e.target.value = '';
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const value = typeof reader.result === 'string' ? reader.result : '';
      const safe = isSafeImageSrc(value);
      if (!safe) {
        setError('تعذّر التحقق من صيغة الصورة المختارة. يُسمح بـ PNG أو JPEG أو WEBP فقط.');
        return;
      }
      setSourceDataUrl(safe);
      setSourceFileInfo({ name: file.name, sizeKb: Math.max(1, Math.round(file.size / 1024)) });
    };
    reader.onerror = () => {
      setError('حدث خطأ أثناء قراءة ملف الصورة.');
    };
    reader.readAsDataURL(file);
  }

  async function handleGenerate(e: React.FormEvent) {
    e.preventDefault();
    if (!sourceDataUrl) {
      setError('ارفع صورة منتج أولًا قبل بدء المعالجة.');
      return;
    }
    setGenerating(true);
    setError('');
    setNotice('');
    try {
      const payload: Record<string, unknown> = {
        dataUrl: sourceDataUrl,
        preset,
        aspectRatio,
        customHint: customHint.trim()
      };
      if (productId) {
        payload.productId = Number(productId);
        payload.setAsMain = setAsMain;
      } else if (productName.trim()) {
        payload.productName = productName.trim();
      }
      if (compliance) {
        payload.complianceScore = compliance.score;
        payload.compliance = compliance;
      }

      const res = await api.post<PhotoStudioResponse>('/api/ai/photo-studio', payload);

      if (res.source === 'client-studio-fallback') {
        setNotice(
          res.notice ||
            'مفتاح Gemini للصور غير مضبوط حاليًا على الخادم — يمكنك استخدام زر «تجهيز محلي فوري» لتوسيط الصورة على خلفية بيضاء نقية.'
        );
        return;
      }

      const candidate = res.imageUrl || res.image?.url || '';
      const safeUrl = isSafeImageSrc(candidate);
      if (!safeUrl) {
        setError('رابط الصورة المُعادة من الخادم غير صالح أو غير مدعوم.');
        return;
      }

      setResultUrl(safeUrl);
      setResultMeta({
        source: res.source || 'gemini-image',
        model: res.model,
        savedToProduct: Boolean(productId)
      });
      setNotice(
        productId
          ? setAsMain
            ? 'تم توليد الصورة بالذكاء الاصطناعي وتعيينها كصورة رئيسية للمنتج بنجاح.'
            : 'تم توليد الصورة بالذكاء الاصطناعي وإضافتها إلى معرض المنتج بنجاح.'
          : 'تم توليد صورة الاستوديو بالذكاء الاصطناعي بنجاح.'
      );
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 403 &&
        (err.code === 'DEMO_RESTRICTED' || boot?.me?.isDemo)
      ) {
        setError(
          'توليد وحفظ الصور بالذكاء الاصطناعي غير متاح في الحساب التجريبي (DEMO_RESTRICTED). سجّل حساب تاجر مجاني لتفعيل الميزة، أو استخدم فاحص المطابقة والتجهيز المحلي الفوري.'
        );
      } else {
        setError(err instanceof ApiError ? err.message : 'تعذّرت معالجة الصورة عبر استوديو الذكاء الاصطناعي.');
      }
    } finally {
      setGenerating(false);
    }
  }

  async function handleLocalWhiteFix() {
    if (!sourceDataUrl) return;
    setFixingLocal(true);
    setError('');
    setNotice('');
    try {
      const target = MARKETPLACE_TARGETS.find((m) => m.id === marketplace) || MARKETPLACE_TARGETS[0];
      const fixed = await buildLocalWhiteFramedImage(sourceDataUrl, target.targetWidth, target.targetHeight);
      const safe = isSafeImageSrc(fixed);
      if (!safe) throw new Error('فشل إنتاج الصورة المحلية.');
      setResultUrl(safe);
      setResultMeta({ source: 'local-canvas', savedToProduct: false });
      setNotice(
        `تم تجهيز الصورة محليًا على خلفية بيضاء نقية #FFFFFF بمقاس ${target.targetWidth}×${target.targetHeight} بكسل.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تجهيز الصورة محليًا.');
    } finally {
      setFixingLocal(false);
    }
  }

  async function handleDownloadResult() {
    const safe = isSafeImageSrc(resultUrl);
    if (!safe) return;
    setDownloading(true);
    setError('');
    try {
      const filename = `orderflow-studio-${marketplace}-${preset}.png`;
      if (safe.startsWith('data:')) {
        const a = document.createElement('a');
        a.href = safe;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        return;
      }
      const res = await fetch(safe, {
        credentials: safe.startsWith('/') ? 'include' : 'omit',
        cache: 'no-store'
      });
      if (!res.ok) throw new Error('تعذّر تنزيل الصورة المُولّدة.');
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تنزيل الصورة.');
    } finally {
      setDownloading(false);
    }
  }

  const safeBeforeSrc = isSafeImageSrc(sourceDataUrl);
  const safeAfterSrc = isSafeImageSrc(resultUrl);
  const activeTarget = MARKETPLACE_TARGETS.find((m) => m.id === marketplace) || MARKETPLACE_TARGETS[0];

  return (
    <AppShell
      title="استوديو الصور الذكي وفاحص المطابقة"
      subtitle="فحص دقة الصور ونقاء الخلفية #FFFFFF ونسبة الامتلاء محليًا، ثم تحسينها بالذكاء الاصطناعي"
      user={boot?.me}
    >
      <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-[var(--muted)]">
          الصيغ المدعومة: PNG وJPEG وWEBP بحد أقصى ٤ ميجابايت (تُرفض ملفات SVG تلقائيًا).
        </p>
        <Link
          href="/dashboard/ai"
          className="text-xs font-bold text-[var(--primary)] hover:underline"
        >
          ← العودة إلى أدوات الذكاء الاصطناعي
        </Link>
      </div>

      {notice && (
        <div
          role="status"
          aria-live="polite"
          className="mb-4 rounded-xl border border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/30 px-4 py-3 text-sm font-bold text-emerald-800 dark:text-emerald-200"
        >
          {notice}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="mb-4 rounded-xl border border-rose-500/30 bg-rose-50 dark:bg-rose-950/30 px-4 py-3 text-sm font-bold text-[var(--danger)]"
        >
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Controls Column */}
        <form onSubmit={(e) => void handleGenerate(e)} className="lg:col-span-5 of-card p-5 space-y-5 h-fit">
          <div>
            <label htmlFor="studio-file" className="text-xs font-bold block mb-1.5">
              1. ارفع صورة المنتج
            </label>
            <input
              id="studio-file"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={handleFileChange}
              className="of-input text-xs file:ml-3 file:rounded-lg file:border-0 file:bg-[#0C5CA4] file:px-3 file:py-1.5 file:text-xs file:font-bold file:text-white file:cursor-pointer"
            />
            {sourceFileInfo && (
              <p className="mt-1.5 text-[11px] text-[var(--muted)] truncate">
                {sourceFileInfo.name} · <span className="font-mono-num">{fmtNum(sourceFileInfo.sizeKb)} KB</span>
              </p>
            )}
          </div>

          <div>
            <label htmlFor="studio-marketplace" className="text-xs font-bold block mb-1.5">
              2. المنصة المستهدفة لفحص المطابقة
            </label>
            <select
              id="studio-marketplace"
              className="of-input text-xs"
              value={marketplace}
              onChange={(e) => handleMarketplaceChange(e.target.value as TargetMarketplace)}
            >
              {MARKETPLACE_TARGETS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} ({m.specLabel})
                </option>
              ))}
            </select>
          </div>

          <fieldset className="space-y-2">
            <legend className="text-xs font-bold mb-1.5">3. نمط التصوير (Studio Preset)</legend>
            {STUDIO_PRESETS.map((p) => {
              const inputId = `preset-${p.id}`;
              const checked = preset === p.id;
              return (
                <label
                  key={p.id}
                  htmlFor={inputId}
                  className={`flex items-start gap-2.5 rounded-xl border p-3 cursor-pointer transition-colors ${
                    checked
                      ? 'border-[#0C5CA4] bg-[#0C5CA4]/5'
                      : 'border-[var(--border)] hover:bg-[var(--surface-alt)]/50'
                  }`}
                >
                  <input
                    id={inputId}
                    type="radio"
                    name="studio-preset"
                    value={p.id}
                    checked={checked}
                    onChange={() => setPreset(p.id)}
                    className="mt-0.5 accent-[#0C5CA4]"
                  />
                  <span className="space-y-0.5">
                    <span className="block text-xs font-extrabold">{p.labelAr}</span>
                    <span className="block text-[11px] text-[var(--muted)] leading-relaxed">
                      {p.descriptionAr}
                    </span>
                  </span>
                </label>
              );
            })}
          </fieldset>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="studio-ratio" className="text-xs font-bold block mb-1">
                نسبة التوليد بالذكاء
              </label>
              <select
                id="studio-ratio"
                className="of-input text-xs"
                value={aspectRatio}
                onChange={(e) => setAspectRatio(e.target.value as ApiAspectRatio)}
              >
                <option value="1:1">مربع 1:1 (1600×1600)</option>
                <option value="4:5">رأسي 4:5 (1280×1600)</option>
              </select>
            </div>
            <div>
              <label htmlFor="studio-product" className="text-xs font-bold block mb-1">
                ربط بمنتج (اختياري)
              </label>
              <select
                id="studio-product"
                className="of-input text-xs"
                disabled={loadingProducts}
                value={productId}
                onChange={(e) => setProductId(e.target.value)}
              >
                <option value="">بدون ربط بمنتج محدد</option>
                {products.map((pr) => (
                  <option key={pr.id} value={String(pr.id)}>
                    {pr.name} ({pr.sku})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {productId ? (
            <div className="flex items-center gap-2">
              <input
                id="studio-set-main"
                type="checkbox"
                checked={setAsMain}
                onChange={(e) => setSetAsMain(e.target.checked)}
                className="h-4 w-4 accent-[#0C5CA4]"
              />
              <label htmlFor="studio-set-main" className="text-xs font-semibold cursor-pointer">
                تعيين الصورة المُولّدة كصورة رئيسية للمنتج
              </label>
            </div>
          ) : (
            <div>
              <label htmlFor="studio-product-name" className="text-xs font-bold block mb-1">
                اسم المنتج (اختياري لتحسين التوليد)
              </label>
              <input
                id="studio-product-name"
                className="of-input text-xs"
                maxLength={140}
                placeholder="مثال: سماعة بلوتوث لاسلكية عازلة للضوضاء"
                value={productName}
                onChange={(e) => setProductName(e.target.value)}
              />
            </div>
          )}

          <div>
            <label htmlFor="studio-hint" className="text-xs font-bold block mb-1">
              تعليمات إضافية (اختياري — حتى ٢٢٠ حرفًا)
            </label>
            <textarea
              id="studio-hint"
              rows={2}
              maxLength={220}
              className="of-input text-xs"
              placeholder="مثال: إضاءة ناعمة من اليمين مع الحفاظ على شعار العبوة واضحًا..."
              value={customHint}
              onChange={(e) => setCustomHint(e.target.value)}
            />
          </div>

          <div className="space-y-2 pt-1">
            <button
              type="submit"
              disabled={!safeBeforeSrc || generating || isReadOnly}
              className="w-full rounded-xl bg-[#0C5CA4] hover:bg-[#094a85] py-2.5 text-sm font-bold text-white disabled:opacity-50 transition-colors cursor-pointer"
            >
              {generating ? 'جارٍ المعالجة بالذكاء الاصطناعي…' : '✨ تحسين الصورة بالذكاء الاصطناعي'}
            </button>
            <button
              type="button"
              disabled={!safeBeforeSrc || fixingLocal}
              onClick={() => void handleLocalWhiteFix()}
              className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-alt)] py-2 text-xs font-bold disabled:opacity-50 transition-colors cursor-pointer"
            >
              {fixingLocal
                ? 'جارٍ التجهيز المحلي…'
                : `تجهيز محلي فوري على خلفية بيضاء (${activeTarget.specLabel})`}
            </button>
          </div>
        </form>

        {/* Audit & Before/After Preview Column */}
        <div className="lg:col-span-7 space-y-6">
          {/* Before / After Preview */}
          <section className="of-card p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-extrabold text-sm">معاينة قبل وبعد المعالجة</h2>
              {safeAfterSrc && (
                <button
                  type="button"
                  disabled={downloading}
                  onClick={() => void handleDownloadResult()}
                  className="rounded-xl bg-emerald-600 hover:bg-emerald-700 px-3.5 py-1.5 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
                >
                  {downloading ? 'جارٍ التنزيل…' : '📥 تحميل الصورة النهائية'}
                </button>
              )}
            </div>

            {!safeBeforeSrc ? (
              <div className="rounded-2xl border border-dashed border-[var(--border)] bg-[var(--surface-alt)]/50 p-12 text-center space-y-2">
                <div className="text-3xl" aria-hidden="true">🖼️</div>
                <p className="text-sm font-bold">لم يتم اختيار صورة بعد</p>
                <p className="text-xs text-[var(--muted)]">
                  اختر صورة المنتج من القائمة الجانبية لعرض المعاينة وتشغيل فاحص مطابقة البكسلات تلقائيًا.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <figure className="space-y-2">
                  <figcaption className="flex items-center justify-between text-xs font-bold">
                    <span>قبل المعالجة</span>
                    {compliance && (
                      <span className="font-mono-num text-[var(--muted)]">
                        {compliance.score}/100
                      </span>
                    )}
                  </figcaption>
                  <div className="aspect-square rounded-xl border border-[var(--border)] bg-[var(--surface-alt)] overflow-hidden flex items-center justify-center p-2">
                    <img
                      src={safeBeforeSrc}
                      alt="صورة المنتج الأصلية قبل المعالجة"
                      className="max-h-full max-w-full object-contain"
                    />
                  </div>
                </figure>

                <figure className="space-y-2">
                  <figcaption className="flex items-center justify-between text-xs font-bold">
                    <span>بعد المعالجة</span>
                    {resultCompliance && (
                      <span className="font-mono-num text-emerald-600 dark:text-emerald-400">
                        {resultCompliance.score}/100
                      </span>
                    )}
                  </figcaption>
                  <div className="aspect-square rounded-xl border border-[var(--border)] bg-white overflow-hidden flex items-center justify-center p-2">
                    {generating || fixingLocal ? (
                      <div role="status" className="text-center space-y-2 text-slate-600">
                        <div
                          aria-hidden="true"
                          className="h-8 w-8 mx-auto rounded-full border-4 border-slate-200 border-t-[#0C5CA4] animate-spin"
                        />
                        <p className="text-xs font-bold">جارٍ تجهيز الصورة…</p>
                      </div>
                    ) : safeAfterSrc ? (
                      <img
                        src={safeAfterSrc}
                        alt="صورة المنتج بعد المعالجة في الاستوديو"
                        className="max-h-full max-w-full object-contain"
                      />
                    ) : (
                      <p className="text-xs text-slate-500 text-center px-4">
                        ستظهر النتيجة هنا فور الانتهاء من المعالجة.
                      </p>
                    )}
                  </div>
                  {resultMeta && (
                    <p className="text-[11px] text-[var(--muted)]">
                      المصدر:{' '}
                      {resultMeta.source === 'local-canvas'
                        ? 'معالج Canvas المحلي'
                        : `ذكاء اصطناعي (${resultMeta.model || 'Gemini Image'})`}
                      {resultMeta.savedToProduct ? ' · تم الحفظ في المنتج' : ''}
                    </p>
                  )}
                </figure>
              </div>
            )}
          </section>

          {/* Pixel-level Compliance Audit Card */}
          <section className="of-card p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="font-extrabold text-sm">
                  تقرير مطابقة البكسلات — {activeTarget.label}
                </h2>
                <p className="text-[11px] text-[var(--muted)]">
                  المواصفة المستهدفة: <span className="font-mono-num" dir="ltr">{activeTarget.specLabel}</span>
                </p>
              </div>

              {compliance && (
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded-full px-3 py-1 text-xs font-extrabold ${
                      compliance.passed
                        ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
                        : compliance.score >= 65
                          ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200'
                          : 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200'
                    }`}
                  >
                    {compliance.passed ? 'مطابق تمامًا' : compliance.score >= 65 ? 'يحتاج تحسين' : 'غير مطابق'} ·{' '}
                    <span className="font-mono-num">{compliance.score}/100</span>
                  </span>
                </div>
              )}
            </div>

            {auditing ? (
              <div role="status" className="py-6 text-center text-xs text-[var(--muted)]">
                جارٍ تحليل أبعاد الصورة وحواف الخلفية ونسبة الامتلاء…
              </div>
            ) : !compliance ? (
              <p className="text-xs text-[var(--muted)] py-4 text-center">
                ارفع صورة منتج لعرض نتيجة فحص الدقة، نسبة الأبعاد، نقاء الخلفية البيضاء، ونسبة الامتلاء.
              </p>
            ) : (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
                  <div className="rounded-xl bg-[var(--surface-alt)] p-3">
                    <div className="text-[11px] text-[var(--muted)]">الأبعاد</div>
                    <div className="font-mono-num text-xs font-extrabold mt-0.5" dir="ltr">
                      {compliance.metrics.width}×{compliance.metrics.height}
                    </div>
                  </div>
                  <div className="rounded-xl bg-[var(--surface-alt)] p-3">
                    <div className="text-[11px] text-[var(--muted)]">نسبة الأبعاد</div>
                    <div className="font-mono-num text-xs font-extrabold mt-0.5" dir="ltr">
                      {compliance.metrics.aspectRatio}
                    </div>
                  </div>
                  <div className="rounded-xl bg-[var(--surface-alt)] p-3">
                    <div className="text-[11px] text-[var(--muted)]">نقاء أبيض الحواف</div>
                    <div className="font-mono-num text-xs font-extrabold mt-0.5 flex items-center justify-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className="inline-block h-3 w-3 rounded border border-[var(--border)]"
                        style={{ backgroundColor: compliance.metrics.borderHex }}
                      />
                      <span>{compliance.metrics.borderWhitePct}%</span>
                    </div>
                  </div>
                  <div className="rounded-xl bg-[var(--surface-alt)] p-3">
                    <div className="text-[11px] text-[var(--muted)]">امتلاء المنتج</div>
                    <div className="font-mono-num text-xs font-extrabold mt-0.5">
                      {compliance.metrics.fillPct}%
                    </div>
                  </div>
                </div>

                <ul className="space-y-2.5">
                  {compliance.checks.map((chk) => {
                    const badge = severityBadge(chk.severity);
                    return (
                      <li
                        key={chk.code}
                        className="rounded-xl border border-[var(--border)] p-3 flex items-start justify-between gap-3"
                      >
                        <div className="space-y-0.5">
                          <div className="text-xs font-bold">{chk.titleAr}</div>
                          <div className="text-[11px] text-[var(--muted)]">{chk.fixHintAr}</div>
                        </div>
                        <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${badge.cls}`}>
                          {badge.label}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </section>
        </div>
      </div>
    </AppShell>
  );
}
