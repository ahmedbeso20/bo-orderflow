'use client';

import { useEffect, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import type { UserProfile, Product, SettingsData } from '@/lib/types';

export interface BootstrapData {
  me: UserProfile | null;
  settings?: SettingsData;
  products: Product[];
  plan?: { id: string; name: string; limit: number | null; used?: number; cycle?: string; expiresAt?: string | null; autoRenew?: boolean };
  counts?: { lowStock: number; pendingOrders: number; unreadNotifications: number; products?: number; orders?: number };
  maintenanceNotice?: string;
}

export function useBootstrap(requiredRole?: 'owner' | 'moderator') {
  const router = useRouter();
  const [data, setData] = useState<BootstrapData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.get<BootstrapData>('/api/bootstrap');
      if (!res.me) {
        router.replace('/login');
        return;
      }
      if (res.me.setup2faRequired) {
        router.replace('/setup-2fa');
        return;
      }
      if (requiredRole && res.me.role !== requiredRole) {
        router.replace(res.me.role === 'owner' ? '/owner' : res.me.role === 'moderator' ? '/moderator' : '/dashboard');
        return;
      }
      setData(res);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 403 && err.data?.code === '2FA_SETUP_REQUIRED') {
          router.replace('/setup-2fa');
          return;
        }
        if (err.status === 401) {
          router.replace('/login');
          return;
        }
        setError(err.message || 'تعذر تحميل بيانات الحساب حاليًا');
      } else {
        setError('تعذّر الاتصال بالخادم، يرجى المحاولة مجددًا');
      }
    } finally {
      setLoading(false);
    }
  }, [router, requiredRole]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { data, loading, error, reload };
}
