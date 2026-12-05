/** Importe en letras para la leyenda 1000 de los comprobantes: «SON CIENTO DIECIOCHO CON 50/100 SOLES». */
const UNITS = ['', 'UNO', 'DOS', 'TRES', 'CUATRO', 'CINCO', 'SEIS', 'SIETE', 'OCHO', 'NUEVE', 'DIEZ', 'ONCE', 'DOCE', 'TRECE', 'CATORCE', 'QUINCE',
  'DIECISÉIS', 'DIECISIETE', 'DIECIOCHO', 'DIECINUEVE', 'VEINTE', 'VEINTIUNO', 'VEINTIDÓS', 'VEINTITRÉS', 'VEINTICUATRO', 'VEINTICINCO',
  'VEINTISÉIS', 'VEINTISIETE', 'VEINTIOCHO', 'VEINTINUEVE'];
const TENS = ['', '', '', 'TREINTA', 'CUARENTA', 'CINCUENTA', 'SESENTA', 'SETENTA', 'OCHENTA', 'NOVENTA'];
const HUNDREDS = ['', 'CIENTO', 'DOSCIENTOS', 'TRESCIENTOS', 'CUATROCIENTOS', 'QUINIENTOS', 'SEISCIENTOS', 'SETECIENTOS', 'OCHOCIENTOS', 'NOVECIENTOS'];

function below1000(n: number): string {
  if (n === 100) return 'CIEN';
  const rest = n % 100;
  const tens = rest < 30 ? UNITS[rest] : `${TENS[Math.floor(rest / 10)]}${rest % 10 ? ` Y ${UNITS[rest % 10]}` : ''}`;
  return [HUNDREDS[Math.floor(n / 100)], tens].filter(Boolean).join(' ');
}

/** «UNO» se acorta delante de «MIL» y «MILLONES»: veintiún mil, un millón. */
const shorten = (words: string) => words.replace(/VEINTIUNO$/, 'VEINTIÚN').replace(/UNO$/, 'UN');

function integerWords(n: number): string {
  if (n === 0) return 'CERO';
  const millions = Math.floor(n / 1_000_000);
  const thousands = Math.floor((n % 1_000_000) / 1000);
  const rest = n % 1000;
  return [
    millions === 1 ? 'UN MILLÓN' : millions > 1 ? `${shorten(integerWords(millions))} MILLONES` : '',
    thousands === 1 ? 'MIL' : thousands > 1 ? `${shorten(below1000(thousands))} MIL` : '',
    rest ? below1000(rest) : '',
  ].filter(Boolean).join(' ');
}

export function amountInWords(amount: number, currency = 'PEN'): string {
  const cents = Math.round(amount * 100);
  const unit = currency === 'PEN' ? 'SOLES' : currency;
  return `SON ${integerWords(Math.floor(cents / 100))} CON ${String(cents % 100).padStart(2, '0')}/100 ${unit}`;
}
