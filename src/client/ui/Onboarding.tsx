'use client';
import { useEffect, useState } from 'react';
import { api } from '@/client/api';
import { useStore } from '@/client/store';
import { onboardingDone, onboardingSteps } from '@/shared/onboarding';

/** Checklist breve de puesta en marcha por rubro. Se oculta al completarlo o al descartarlo (queda en este dispositivo). */
export function Onboarding() {
  const { user, view, can, online, lastSync } = useStore();
  const key = `onboarding:${user.tenantId}:${user.id}`;
  const [hidden, setHidden] = useState(true);
  const [sales, setSales] = useState<number | null>(null);
  useEffect(() => { setHidden(localStorage.getItem(key) === 'off'); }, [key]);
  useEffect(() => {
    if (hidden || !online || !can('settings.manage')) return;
    api<{ sales: number }>('onboarding').then((r) => setSales(r.sales), () => setSales(null));
  }, [hidden, online, can, lastSync]);
  if (hidden || !view || !can('settings.manage') || user.support) return null;
  const steps = onboardingSteps(user.businessType, { legalName: view.settings.legalName, taxId: view.settings.taxId, categories: view.categories.length, products: view.products.length, sales });
  if (onboardingDone(steps)) return null;
  const dismiss = () => { localStorage.setItem(key, 'off'); setHidden(true); };
  return (
    <section className="card stack onboarding" aria-label="Puesta en marcha">
      <div className="row between"><h2>Puesta en marcha ({steps.filter((s) => s.done).length}/{steps.length})</h2><button type="button" className="btn ghost" onClick={dismiss}>Ocultar</button></div>
      <ol>{steps.map((s) => (
        <li key={s.key} className={s.done ? 'done' : ''}><span aria-hidden>{s.done ? '✅' : '⬜'}</span> <a href={s.href}><b>{s.title}</b></a><small>{s.detail}</small></li>
      ))}</ol>
    </section>
  );
}
