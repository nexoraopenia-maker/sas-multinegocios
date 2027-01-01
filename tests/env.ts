/** Las pruebas usan exclusivamente la base de datos de pruebas. */
const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Define TEST_DATABASE_URL y TEST_DIRECT_URL (ver .env.example)');
process.env.DATABASE_URL = url;
// La conexión de propietario también: .env.local puede traer la de otro entorno.
process.env.DIRECT_URL = process.env.TEST_DIRECT_URL;
// Las pruebas fijan los modelos de IA: no dependen de .env.local ni llaman a ninguna API.
for (const name of ['AI_MODEL', 'OPENAI_MODEL', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) delete process.env[name];
// El envío a SUNAT lo fija cada prueba; nunca se hereda de .env.local.
for (const name of ['SUNAT_MODE', 'SUNAT_ALLOW_PRODUCTION', 'SUNAT_ALLOW_SIMULATION', 'SUNAT_SOAP_URL', 'SUNAT_CONSULT_URL', 'SUNAT_HTTP_URL', 'SUNAT_HTTP_TOKEN', 'SUNAT_SIGNATURE_ALGORITHM', 'CRON_SECRET', 'RUC_LOOKUP_URL', 'RUC_LOOKUP_TOKEN', 'DNI_LOOKUP_URL', 'DNI_LOOKUP_TOKEN', 'MAIL_HTTP_URL', 'MAIL_HTTP_TOKEN', 'MAIL_FROM', 'CONFIRM_REMOTE_DB']) delete process.env[name];
// Clave fija de pruebas: no depende de lo que haya en .env.local.
process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
