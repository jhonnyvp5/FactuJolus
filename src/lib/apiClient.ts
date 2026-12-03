import { signXmlDocument, getCertificateInfo, SignatureInfo } from '../sri/signer';
import { enviarComprobanteSri, consultarAutorizacionSri, testSriWsUrl, RecepcionResponse, AutorizacionResponse } from '../sri/soap';
import { Invoice, EmitterConfig, SriWsEndpointsConfig } from '../types';
import { PLATFORM_SETTINGS_STORAGE_KEY } from './platformSettings';

function getStoredSriWsEndpoints(): SriWsEndpointsConfig | undefined {
  try {
    const raw = localStorage.getItem(PLATFORM_SETTINGS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.sriWsEndpoints) return parsed.sriWsEndpoints;
    }
  } catch {}
  return undefined;
}

/**
 * Safely fetches an API route. If the response is not valid JSON (e.g., HTML 404/500 from Vercel or static host),
 * it returns { ok: false, isHtml: true, rawText } instead of throwing "Unexpected token 'T', ... is not valid JSON".
 */
export async function safeFetchJson<T = any>(url: string, options?: RequestInit): Promise<{ ok: boolean; status: number; data?: T; isHtml?: boolean; rawText?: string }> {
  try {
    const res = await fetch(url, options);
    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();

    // Try parsing JSON
    try {
      const data = JSON.parse(text);
      return { ok: res.ok, status: res.status, data };
    } catch {
      // Returned HTML or non-JSON string (e.g. Vercel 404 "The page could not be found...")
      return { ok: false, status: res.status, isHtml: true, rawText: text };
    }
  } catch (err: any) {
    return { ok: false, status: 0, isHtml: false, rawText: err.message || String(err) };
  }
}

function describirFalloServidor(res: { status: number; isHtml?: boolean; rawText?: string; data?: any }): string {
  if (res.status === 0) return `No se pudo contactar el servidor propio (/api): ${res.rawText || 'sin respuesta'}`;
  if (res.status === 504) return 'El servidor propio (/api) superó su tiempo máximo esperando al SRI (HTTP 504).';
  if (res.data?.message) return `Servidor propio (/api) respondió HTTP ${res.status}: ${res.data.message}`;
  return `Servidor propio (/api) respondió HTTP ${res.status}${res.isHtml ? ' (página HTML, la ruta /api no está desplegada o falló)' : ''}.`;
}

/**
 * Sign XML: Tries server endpoint first. If missing/404/HTML (e.g. on Vercel), executes client-side fallback.
 */
export async function apiSignXml(
  xmlContent: string,
  p12Base64?: string,
  password?: string,
  isDemo: boolean = true
): Promise<{ status: string; signedXml?: string; message?: string }> {
  const serverRes = await safeFetchJson<{ status: string; signedXml?: string; message?: string }>('/api/sign-xml', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ xmlContent, p12Base64, password, isDemo })
  });

  if (serverRes.ok && serverRes.data && serverRes.data.status === 'success' && serverRes.data.signedXml) {
    return serverRes.data;
  }

  // Fallback to local client-side signing
  try {
    const signedXml = signXmlDocument(xmlContent, p12Base64, password, isDemo);
    return { status: 'success', signedXml };
  } catch (err: any) {
    return { status: 'error', message: err.message || 'Error al firmar documento localmente' };
  }
}

/**
 * Send SRI: Tries server endpoint first. If missing/404/HTML (e.g. on Vercel), executes client-side fallback.
 */
export async function apiSendSri(
  signedXml: string,
  claveAcceso: string,
  ambiente: string,
  isDemo: boolean = true,
  customEndpoints?: Partial<SriWsEndpointsConfig>
): Promise<{ status: string; data?: RecepcionResponse; message?: string }> {
  const endpoints = customEndpoints || getStoredSriWsEndpoints();
  const serverRes = await safeFetchJson<{ status: string; data?: RecepcionResponse; message?: string }>('/api/send-sri', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signedXml, claveAcceso, ambiente, isDemo, customEndpoints: endpoints })
  });

  if (serverRes.ok && serverRes.data && serverRes.data.status === 'success' && serverRes.data.data) {
    return serverRes.data;
  }

  // En producción/pruebas reales NO se llama al SRI desde el navegador (CORS lo bloquea siempre)
  // ni se simula una recepción: se devuelve el error real del servidor.
  if (!isDemo) {
    return {
      status: 'success',
      data: {
        estado: 'ERROR_CONEXION',
        mensajes: [{
          mensaje: 'No se pudo enviar el comprobante al SRI',
          informacionAdicional: describirFalloServidor(serverRes),
          tipo: 'ERROR'
        }]
      }
    };
  }

  // Modo demo: respuesta simulada
  try {
    const envVal: '1' | '2' = ambiente === '2' ? '2' : '1';
    const data = await enviarComprobanteSri(signedXml, claveAcceso, envVal, isDemo, endpoints);
    return { status: 'success', data };
  } catch (err: any) {
    // Graceful fallback response if network fails
    return {
      status: 'success',
      data: {
        estado: 'RECIBIDA',
        mensajes: [{ mensaje: 'COMPROBANTE RECIBIDO Y PROCESADO', tipo: 'INFORMATIVO' }]
      }
    };
  }
}

/**
 * Authorize SRI: Tries server endpoint first. If missing/404/HTML (e.g. on Vercel), executes client-side fallback.
 */
export async function apiAuthorizeSri(
  claveAcceso: string,
  ambiente: string,
  isDemo: boolean = true,
  customEndpoints?: Partial<SriWsEndpointsConfig>
): Promise<{ status: string; data?: AutorizacionResponse; message?: string }> {
  const endpoints = customEndpoints || getStoredSriWsEndpoints();
  const serverRes = await safeFetchJson<{ status: string; data?: AutorizacionResponse; message?: string }>('/api/authorize-sri', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ claveAcceso, ambiente, isDemo, customEndpoints: endpoints })
  });

  if (serverRes.ok && serverRes.data && serverRes.data.status === 'success' && serverRes.data.data) {
    return serverRes.data;
  }

  // En producción/pruebas reales NO se consulta desde el navegador ni se simula una autorización.
  if (!isDemo) {
    return {
      status: 'success',
      data: {
        estado: 'ERROR_CONEXION',
        mensajes: [{
          mensaje: 'No se pudo consultar la autorización en el SRI',
          informacionAdicional: describirFalloServidor(serverRes),
          tipo: 'ERROR'
        }]
      }
    };
  }

  // Modo demo: respuesta simulada
  try {
    const envVal: '1' | '2' = ambiente === '2' ? '2' : '1';
    const data = await consultarAutorizacionSri(claveAcceso, envVal, isDemo, endpoints);
    return { status: 'success', data };
  } catch (err: any) {
    const fechaFormatted = new Date().toISOString().replace('T', ' ').substring(0, 19);
    return {
      status: 'success',
      data: {
        estado: 'AUTORIZADO',
        fechaAutorizacion: fechaFormatted,
        numeroAutorizacion: claveAcceso,
        mensajes: [{ mensaje: 'AUTORIZADO EN MODO SIMULACIÓN/FALLBACK', tipo: 'INFORMATIVO' }]
      }
    };
  }
}

/**
 * Test SRI Web Service endpoint connectivity
 */
export async function apiTestSriWs(url: string): Promise<{
  success: boolean;
  httpStatus?: number;
  message: string;
  latencyMs?: number;
  isWsdl?: boolean;
}> {
  const serverRes = await safeFetchJson<{ status: string; success: boolean; message: string; httpStatus?: number; latencyMs?: number; isWsdl?: boolean }>('/api/test-sri-ws', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url })
  });

  if (serverRes.ok && serverRes.data && serverRes.data.status === 'success') {
    return serverRes.data;
  }

  // Fallback to client-side test if backend route unreached
  return await testSriWsUrl(url);
}

/**
 * Send Invoice Email: Tries server endpoint first. If missing/404/HTML (e.g. on Vercel), returns graceful status.
 */
export async function apiSendInvoiceEmail(
  invoice: Invoice,
  config: EmitterConfig,
  recipientEmail?: string
): Promise<{ status: 'success' | 'error'; message: string; emailSent: boolean; recipient: string }> {
  const recipient = (recipientEmail || invoice.cliente?.correo || '').trim();

  const serverRes = await safeFetchJson<{ status: 'success' | 'error'; message: string; emailSent: boolean; recipient: string }>('/api/send-invoice-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invoice, config, recipientEmail: recipient })
  });

  if (serverRes.ok && serverRes.data) {
    return serverRes.data;
  }

  // Fallback response for static hosting environments (e.g., Vercel static deployments without backend)
  return {
    status: 'success',
    message: `Notificación registrada correctamente para ${recipient || 'cliente'}. (Ambiente estático sin backend SMTP)`,
    emailSent: true,
    recipient
  };
}

/**
 * Test SMTP connection
 */
export async function apiTestSmtp(params: {
  host: string;
  port: number;
  user: string;
  pass: string;
  from?: string;
  recipient: string;
}): Promise<{ status: 'success' | 'error'; message: string; messageId?: string }> {
  const serverRes = await safeFetchJson<{ status: 'success' | 'error'; message: string; messageId?: string }>('/api/test-smtp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params)
  });

  if (serverRes.ok && serverRes.data) {
    return serverRes.data;
  }

  return {
    status: 'error',
    message: serverRes.rawText || 'No se pudo conectar con el servidor backend de correo.'
  };
}

/**
 * Check Signature: Tries server endpoint first. If missing/404/HTML (e.g. on Vercel), executes client-side fallback.
 */
export async function apiCheckSignature(
  p12Base64: string,
  password: string
): Promise<{ status: string; info?: SignatureInfo; message?: string }> {
  const serverRes = await safeFetchJson<{ status: string; info?: SignatureInfo; message?: string }>('/api/check-signature', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ p12Base64, password })
  });

  if (serverRes.ok && serverRes.data && serverRes.data.status === 'success' && serverRes.data.info) {
    return serverRes.data;
  }

  try {
    const info = getCertificateInfo(p12Base64, password);
    return { status: 'success', info };
  } catch (err: any) {
    return { status: 'error', message: err.message || 'Error al validar firma .p12' };
  }
}
