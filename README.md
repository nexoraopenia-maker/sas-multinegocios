# SaaS multinegocio de inventario y ventas

PWA para tiendas físicas (joyerías, ropa, zapatillas, tiendas mixtas): inventario con kárdex, punto de venta que funciona sin internet, multisucursal, alertas, panel SuperAdmin, escaneo de comprobantes con IA y asistente de IA de solo lectura.

## Inicio rápido (desarrollo)

Requisitos: Node 20.12+ y PostgreSQL (Neon o local).

```bash
npm install
cp .env.example .env.local        # completa DATABASE_URL y DIRECT_URL
npm run db:migrate                # crea tablas, RLS y el rol saas_app
npm run db:role                   # asigna al rol la contraseña de DATABASE_URL
# Con una base no local, estos comandos piden CONFIRM_REMOTE_DB=<servidor> (docs/DESPLIEGUE.md)
npm run superadmin:create         # usa SUPERADMIN_EMAIL / SUPERADMIN_PASSWORD
npm run dev                       # http://localhost:3000
```

### Cuenta de demostración

Después de que el SuperAdmin haya ingresado una vez y cambiado su contraseña:

```bash
npm run db:seed:demo              # lee .env.local
```

Crea «Tienda Demo» con productos, stock, lotes y casos de alerta. Muestra el usuario y, solo al crearla, la contraseña temporal. Se puede repetir sin duplicar datos. Escribe en la base de `DATABASE_URL`: revisa el host que imprime.

El modo sin conexión (service worker) solo se activa en producción: `npm run build:next && npm start` (con Node) o `npm run preview` (como en Cloudflare Workers).

## Documentación

- [Guía de despliegue](docs/DESPLIEGUE.md)
- [Manual de usuario](docs/MANUAL.md) (SuperAdmin, administrador, supervisor y vendedor)
- [Decisiones de arquitectura](DECISIONES.md)
- [Especificación y hoja de ruta](CLAUDEsas.md)
