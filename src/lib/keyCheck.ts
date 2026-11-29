// Quick checks on integration keys before saving, so a wrong paste (or the browser's autofill) never gets stored.
export function keyProblem(name: string, value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  if (name === "MP_ACCESS_TOKEN" && !/^(APP_USR|TEST)-[A-Za-z0-9_-]{10,}$/.test(v)) return "El access token de Mercado Pago empieza con APP_USR- o TEST-.";
  if (name === "MP_COLLECTOR_ID" && !/^\d{4,20}$/.test(v)) return "El Collector ID / User ID es solo un número (ej. 123456789), no un e-mail.";
  if (name === "MP_WEBHOOK_SECRET" && /@/.test(v)) return "La clave secreta del webhook no es un e-mail: copiala de la página de Webhooks de Mercado Pago.";
  return null;
}
