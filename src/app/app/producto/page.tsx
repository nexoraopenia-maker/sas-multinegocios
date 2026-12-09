'use client';
import { useStore } from '@/client/store';
import { Page, useQueryParam } from '@/client/ui/kit';
import { ProductForm } from '@/client/ui/ProductForm';

export default function ProductPage() {
  const id = useQueryParam('id');
  const { view } = useStore();
  if (id === undefined) return null;
  if (id && !view!.products.some((p) => p.id === id)) return <Page title="Producto"><p className="empty">Producto no encontrado.</p></Page>;
  return (
    <Page title={id ? 'Editar producto' : 'Nuevo producto'} actions={<><a className="btn" href="/app/inventario">Volver</a>{id && <a className="btn" href={`/app/etiquetas?p=${id}`}>Etiquetas</a>}</>}>
      <ProductForm key={id ?? 'new'} id={id} view={view!} onSaved={(saved) => { location.href = `/app/producto?id=${saved}`; }} onDeleted={() => { location.href = '/app/inventario'; }} />
    </Page>
  );
}
