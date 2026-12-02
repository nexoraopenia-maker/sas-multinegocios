'use client';
import { api } from '@/client/api';
import { Page, useLoad } from '@/client/ui/kit';

export default function Imports() {
  const { data, error } = useLoad(() => api<{ message: string }>('imports/status'), []);
  return (
    <Page title="Importaciones / Aduanas">
      {error && <p className="msg info">{error}</p>}
      {data && <p className="msg info">{data.message}</p>}
    </Page>
  );
}
