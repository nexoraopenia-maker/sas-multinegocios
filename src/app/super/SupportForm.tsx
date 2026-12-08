'use client';
import { startTransition, useActionState, useEffect } from 'react';
import { supportAction } from './actions';

/** Botón «Soporte»: entra al negocio como SuperAdmin y abre su aplicación con el banner de Modo Soporte. */
export function SupportForm({ tenantId, name, compact = false }: { tenantId: string; name: string; compact?: boolean }) {
  const [state, run, pending] = useActionState(supportAction, {});
  useEffect(() => { if (state.ok) location.assign('/app'); }, [state.ok]);
  return (
    <form className="support-form" onSubmit={(e) => { e.preventDefault(); const data = new FormData(e.currentTarget); startTransition(() => run(data)); }}>
      <input type="hidden" name="tenantId" value={tenantId} />
      <button className={`btn ${compact ? '' : 'primary'}`} disabled={pending || !!state.ok} title={`Entrar como soporte a ${name}`} aria-label={`Entrar como soporte a ${name}`}>
        {pending || state.ok ? 'Entrando…' : '🛠️ Soporte'}
      </button>
      {state.error && <small className="warn-text" role="alert">{state.error}</small>}
    </form>
  );
}
