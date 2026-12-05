import { describe, expect, it } from 'vitest';
import { barcodeForms, cameraConstraints, cameraProblem, cleanScan, createRepeatGuard, isPlausibleScan, looksLikeBarcode, matchCode, normalizeCode } from '@/shared/scan';

const items = [
  { id: 'choco', barcode: '7750182000017', sku: 'CHO-000001' },
  { id: 'soda', barcode: '0036000291452', sku: 'BEB-000002' }, // guardado como EAN-13
  { id: 'chips', barcode: '012345678905', sku: 'SNK 7' }, // guardado como UPC-A
  { id: 'caja', barcode: '17750182000014', sku: 'CHO-CAJA' },
  { id: 'sinbarras', barcode: '', sku: 'granel-01' },
];
const find = (code: string) => {
  const m = matchCode(items, code, (i) => i);
  return m.kind === 'none' ? null : m.kind === 'ambiguous' ? m.items.map((i) => i.id) : `${m.kind}:${m.item.id}`;
};

describe('lectura de códigos y SKU', () => {
  it('limpia saltos de línea, separadores GS1 y el identificador de simbología', () => {
    expect(cleanScan('  7750182000017\r\n')).toBe('7750182000017');
    expect(cleanScan(']E07750182000017')).toBe('7750182000017');
    expect(cleanScan('\u001d7750182000017\t')).toBe('7750182000017');
    // El texto de un QR conserva mayúsculas y espacios internos.
    expect(cleanScan('20100070970|01|F001|5|Ab c')).toBe('20100070970|01|F001|5|Ab c');
    expect(normalizeCode(' cho - 000001 ')).toBe('CHO-000001');
  });

  it('encuentra por código de barras o por SKU sin importar espacios ni mayúsculas', () => {
    expect(find('7750182000017')).toBe('barcode:choco');
    expect(find(' 7750 182000017 ')).toBe('barcode:choco');
    expect(find('cho-000001')).toBe('sku:choco');
    expect(find('SNK7')).toBe('sku:chips');
    expect(find('Granel-01')).toBe('sku:sinbarras');
    expect(find('no-existe')).toBeNull();
    expect(find('   ')).toBeNull();
  });

  it('iguala UPC-A, EAN-13 y GTIN-14 de la misma unidad, pero no la caja con la unidad', () => {
    expect(find('036000291452')).toBe('barcode:soda'); // la cámara entrega UPC-A
    expect(find('0012345678905')).toBe('barcode:chips'); // la cámara entrega EAN-13
    expect(find('07750182000017')).toBe('barcode:choco'); // GTIN-14 con indicador 0
    expect(find('17750182000014')).toBe('barcode:caja');
    expect(barcodeForms('17750182000014')).toEqual(['17750182000014']);
    expect(find('27750182000011')).toBeNull();
  });

  it('un código parcial no coincide con otro más largo', () => {
    expect(find('775018200001')).toBeNull();
    expect(looksLikeBarcode('775018200001')).toBe(true);
    expect(looksLikeBarcode('CHO-000001')).toBe(false);
    expect(looksLikeBarcode('123')).toBe(false);
  });

  it('no elige por el usuario cuando hay varias coincidencias; gana la escritura exacta', () => {
    const twins = [{ barcode: '', sku: 'abc 1' }, { barcode: '', sku: 'ABC1' }];
    expect(matchCode(twins, 'Abc1', (i) => i).kind).toBe('ambiguous');
    expect(matchCode(twins, 'ABC1', (i) => i)).toMatchObject({ kind: 'sku', item: twins[1] });
    // El código de barras tiene prioridad sobre un SKU igual.
    const mixed = [{ barcode: '555', sku: 'X' }, { barcode: 'Y', sku: '555' }];
    expect(matchCode(mixed, '555', (i) => i)).toMatchObject({ kind: 'barcode', item: mixed[0] });
  });

  it('no cuenta dos veces un código que sigue delante de la cámara', () => {
    const accept = createRepeatGuard(1500);
    expect(accept('A', 0)).toBe(true);
    for (let t = 150; t <= 6000; t += 150) expect(accept('A', t)).toBe(false); // se mantiene visible 6 s
    expect(accept('B', 6100)).toBe(true);
    expect(accept('A', 7700)).toBe(true); // dejó de verse más de 1,5 s
    expect(accept('B', 7800)).toBe(true);
  });

  it('descarta lecturas ITF recortadas', () => {
    expect(isPlausibleScan('123456', 'ITF')).toBe(false);
    expect(isPlausibleScan('17750182000014', 'itf')).toBe(true);
    expect(isPlausibleScan('1234567', 'code_128')).toBe(true);
    expect(isPlausibleScan(' \n', 'ean_13')).toBe(false);
  });
});

describe('diagnóstico de la cámara', () => {
  const env = { secure: true, hasMediaDevices: true };
  it('explica cada fallo con una salida posible', () => {
    expect(cameraProblem('', { secure: false, hasMediaDevices: false })).toMatchObject({ problem: 'insecure', message: expect.stringContaining('https') });
    expect(cameraProblem('', { secure: true, hasMediaDevices: false }).problem).toBe('unsupported');
    expect(cameraProblem('NotAllowedError', env)).toMatchObject({ problem: 'denied', message: expect.stringContaining('permiso') });
    expect(cameraProblem('NotFoundError', env).problem).toBe('no-camera');
    expect(cameraProblem('NotReadableError', env).problem).toBe('busy');
    expect(cameraProblem('TypeError', env).problem).toBe('error');
  });

  it('pide la cámara trasera en alta resolución, o la elegida', () => {
    expect(cameraConstraints().video).toMatchObject({ facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } });
    const chosen = cameraConstraints('abc').video;
    expect(chosen).toMatchObject({ deviceId: { exact: 'abc' } });
    expect('facingMode' in chosen).toBe(false);
  });
});
