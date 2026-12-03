import https from 'https';
import { SriMessage, SriWsEndpointsConfig } from '../types.js';

export const DEFAULT_SRI_WS_ENDPOINTS: SriWsEndpointsConfig = {
  recepcionPruebas: 'https://celcer.sri.gob.ec/comprobantes-electronicos-ws/RecepcionComprobantesOffline?wsdl',
  autorizacionPruebas: 'https://celcer.sri.gob.ec/comprobantes-electronicos-ws/AutorizacionComprobantesOffline?wsdl',
  recepcionProduccion: 'https://cel.sri.gob.ec/comprobantes-electronicos-ws/RecepcionComprobantesOffline?wsdl',
  autorizacionProduccion: 'https://cel.sri.gob.ec/comprobantes-electronicos-ws/AutorizacionComprobantesOffline?wsdl',
};

// Mutable runtime endpoints cache for server processes
let currentWsEndpoints: SriWsEndpointsConfig = { ...DEFAULT_SRI_WS_ENDPOINTS };

export function setGlobalSriWsEndpoints(endpoints: Partial<SriWsEndpointsConfig>) {
  currentWsEndpoints = {
    ...currentWsEndpoints,
    ...endpoints
  };
}

export function getGlobalSriWsEndpoints(): SriWsEndpointsConfig {
  return { ...currentWsEndpoints };
}

// SSL options for supporting legacy renegotiation on the SRI servers (required with OpenSSL 3 / Node.js 18+)
const SSL_OP_LEGACY_SERVER_CONNECT = 0x00000004;
const SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION = 0x00040000;

/**
 * Realiza una petición SOAP al SRI utilizando TLS v1.0/1.2 compatible con sus servidores legacy (resuelve ECONNRESET y fallos de fetch).
 * Incluye reintentos automáticos para lidiar con la inestabilidad de los servidores del SRI.
 */
export async function soapRequest(urlStr: string, xmlBody: string, retriesRemaining = 2): Promise<string> {
  // If running in browser client environment without Node https module
  if (typeof window !== 'undefined' || !(https as any)?.request) {
    try {
      const response = await fetch(urlStr, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml;charset=UTF-8' },
        body: xmlBody
      });
      if (!response.ok) {
        throw new Error(`HTTP Error ${response.status} desde el servidor SRI.`);
      }
      return await response.text();
    } catch (err: any) {
      const isCorsOrNetwork = String(err.message || err).toLowerCase().includes('failed to fetch') || 
                              String(err.message || err).toLowerCase().includes('networkerror') ||
                              String(err.message || err).toLowerCase().includes('cors');
      
      if (isCorsOrNetwork) {
        throw new Error(`El Web Service del SRI (${urlStr.includes('celcer') ? 'Ambiente Pruebas celcer' : 'Ambiente Producción cel'}) no respondió o rechazó la conexión. Los servidores de prueba del SRI presentan frecuente mantenimiento. Puede activar el "Modo Simulador (Recomendado)" en Configuración para emitir y validar comprobantes de inmediato.`);
      }
      throw err;
    }
  }

  try {
    return await new Promise<string>((resolve, reject) => {
      try {
        const parsedUrl = new URL(urlStr);
        const options: https.RequestOptions = {
          method: 'POST',
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || 443,
          path: parsedUrl.pathname + parsedUrl.search,
          headers: {
            'Content-Type': 'text/xml;charset=UTF-8',
            'SOAPAction': '""',
            'Content-Length': Buffer.byteLength(xmlBody, 'utf-8'),
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.1'
          },
          agent: new https.Agent({
            rejectUnauthorized: false,
            keepAlive: false, // Disabling keepAlive avoids using stale/reset sockets by SRI's load balancers
            minVersion: 'TLSv1',
            ciphers: 'DEFAULT:@SECLEVEL=1',
            secureOptions: SSL_OP_LEGACY_SERVER_CONNECT | SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION
          }),
          timeout: 20000
        };

        const req = https.request(options, (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('end', () => {
            resolve(data);
          });
        });

        req.on('error', (err) => {
          reject(err);
        });

        req.on('timeout', () => {
          req.destroy(new Error('Timeout de conexión de 20 segundos superado al conectar con los servidores del SRI'));
        });

        req.write(xmlBody);
        req.end();
      } catch (e) {
        reject(e);
      }
    });
  } catch (err: any) {
    if (retriesRemaining > 0) {
      console.warn(`soapRequest falló (${err.message || err}). Reintentando en 1.5s... (${retriesRemaining} intentos restantes).`);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return soapRequest(urlStr, xmlBody, retriesRemaining - 1);
    }
    throw err;
  }
}

/**
 * Tests connectivity and response from an SRI Web Service URL
 */
export async function testSriWsUrl(urlStr: string): Promise<{
  success: boolean;
  httpStatus?: number;
  message: string;
  latencyMs: number;
  isWsdl?: boolean;
}> {
  const startTime = Date.now();
  try {
    const parsed = new URL(urlStr);
    
    // Test GET / WSDL or HEAD
    if (typeof window !== 'undefined' || !(https as any)?.request) {
      const resp = await fetch(urlStr, { method: 'GET' });
      const latency = Date.now() - startTime;
      const text = await resp.text();
      const isWsdl = text.includes('wsdl:definitions') || text.includes('definitions') || text.includes('schema');
      return {
        success: resp.ok || isWsdl || resp.status === 405 || resp.status === 500, // SOAP endpoints may return 405 on GET if no ?wsdl
        httpStatus: resp.status,
        message: resp.ok || isWsdl ? 'Servidor SRI accesible y respondiendo correctamente.' : `Servidor respondió con código HTTP ${resp.status}`,
        latencyMs: latency,
        isWsdl
      };
    }

    return await new Promise((resolve) => {
      const options: https.RequestOptions = {
        method: 'GET',
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        agent: new https.Agent({
          rejectUnauthorized: false,
          keepAlive: false,
          minVersion: 'TLSv1',
          ciphers: 'DEFAULT:@SECLEVEL=1',
          secureOptions: SSL_OP_LEGACY_SERVER_CONNECT | SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION
        }),
        timeout: 10000
      };

      const req = https.request(options, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          const latency = Date.now() - startTime;
          const isWsdl = body.includes('wsdl:definitions') || body.includes('definitions') || body.includes('schema');
          const isOk = res.statusCode ? (res.statusCode >= 200 && res.statusCode < 400) || isWsdl : false;
          resolve({
            success: isOk,
            httpStatus: res.statusCode,
            message: isOk ? `Servidor SRI accesible (${res.statusCode} OK). WSDL verificado.` : `El servidor respondió con código HTTP ${res.statusCode}.`,
            latencyMs: latency,
            isWsdl
          });
        });
      });

      req.on('error', (err) => {
        const latency = Date.now() - startTime;
        resolve({
          success: false,
          message: `Fallo de conexión de red al endpoint: ${err.message || String(err)}`,
          latencyMs: latency
        });
      });

      req.on('timeout', () => {
        req.destroy();
        resolve({
          success: false,
          message: 'Timeout al conectar con el servidor SRI (10s superado).',
          latencyMs: 10000
        });
      });

      req.end();
    });
  } catch (err: any) {
    return {
      success: false,
      message: `URL inválida o error: ${err.message || String(err)}`,
      latencyMs: Date.now() - startTime
    };
  }
}

/**
 * SRI SOAP Client for communicating with Ecuador's tax authority web services.
 * Features both fully simulated mode (Demo) and real SOAP requests to SRI testing / production environments.
 */

const RECEPCION_URL_SANDBOX = 'https://celcer.sri.gob.ec/comprobantes-electronicos-ws/RecepcionComprobantesOffline?wsdl';
const RECEPCION_URL_PRODUCTION = 'https://cel.sri.gob.ec/comprobantes-electronicos-ws/RecepcionComprobantesOffline?wsdl';

const AUTORIZACION_URL_SANDBOX = 'https://celcer.sri.gob.ec/comprobantes-electronicos-ws/AutorizacionComprobantesOffline?wsdl';
const AUTORIZACION_URL_PRODUCTION = 'https://cel.sri.gob.ec/comprobantes-electronicos-ws/AutorizacionComprobantesOffline?wsdl';

export interface RecepcionResponse {
  estado: 'RECIBIDA' | 'DEVUELTA' | 'ERROR_CONEXION';
  mensajes: SriMessage[];
}

export interface AutorizacionResponse {
  estado: 'AUTORIZADO' | 'NO AUTORIZADO' | 'PENDIENTE' | 'ERROR_CONEXION';
  fechaAutorizacion?: string;
  numeroAutorizacion?: string;
  mensajes: SriMessage[];
}

/**
 * Extracts string content inside a specific XML tag using regex
 */
function extractTagContent(xml: string, tagName: string): string {
  const regex = new RegExp(`<(?:[\\w-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\/(?:[\\w-]+:)?${tagName}>`, 'i');
  const match = xml.match(regex);
  return match ? match[1].trim() : '';
}

/**
 * Extracts multiple identical tags
 */
function extractAllTags(xml: string, tagName: string): string[] {
  const regex = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\/${tagName}>`, 'gi');
  const matches = xml.match(regex) || [];
  return matches.map(m => {
    const innerRegex = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\/${tagName}>`, 'i');
    const innerMatch = m.match(innerRegex);
    return innerMatch ? innerMatch[1].trim() : '';
  });
}

/**
 * Sends a signed XML electronic document to the SRI Recepción web service
 */
export async function enviarComprobanteSri(
  signedXml: string,
  claveAcceso: string,
  ambiente: '1' | '2',
  isDemo: boolean = true,
  customEndpoints?: Partial<SriWsEndpointsConfig>
): Promise<RecepcionResponse> {
  if (isDemo) {
    // Simular recepción exitosa o lanzar un error controlado si falta algún campo crítico
    await new Promise(resolve => setTimeout(resolve, 800));
    
    // Simulate natural valid check
    if (!claveAcceso || claveAcceso.length !== 49) {
      return {
        estado: 'DEVUELTA',
        mensajes: [
          {
            mensaje: 'CLAVE DE ACCESO CON TAMAÑO INCORRECTO',
            informacionAdicional: 'La clave de acceso del comprobante debe tener exactamente 49 caracteres numéricos.',
            tipo: 'ERROR',
            identificador: '35'
          }
        ]
      };
    }
    
    // Default success simulation
    return {
      estado: 'RECIBIDA',
      mensajes: []
    };
  }

  // Real SOAP Request to SRI with dynamic URL support
  const endpoints = { ...currentWsEndpoints, ...customEndpoints };
  const url = ambiente === '1' 
    ? (endpoints.recepcionPruebas || DEFAULT_SRI_WS_ENDPOINTS.recepcionPruebas) 
    : (endpoints.recepcionProduccion || DEFAULT_SRI_WS_ENDPOINTS.recepcionProduccion);

  const base64Xml = Buffer.from(signedXml, 'utf-8').toString('base64');
  
  const soapEnvelope = `<?xml version="1.0" encoding="utf-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ec="http://ec.gob.sri.ws.recepcion">
   <soapenv:Header/>
   <soapenv:Body>
      <ec:validarComprobante>
         <xml>${base64Xml}</xml>
      </ec:validarComprobante>
   </soapenv:Body>
</soapenv:Envelope>`;

  try {
    const xmlText = await soapRequest(url, soapEnvelope);
    const estado = extractTagContent(xmlText, 'estado') as 'RECIBIDA' | 'DEVUELTA';
    
    const mensajes: SriMessage[] = [];
    if (estado === 'DEVUELTA') {
      const normalizedXml = xmlText.replace(/<mensaje[^>]*>([^<]*?)<\/mensaje>/gi, '<textoMensaje>$1</textoMensaje>');
      const mensajeNodes = extractAllTags(normalizedXml, 'mensaje');
      for (const node of mensajeNodes) {
        mensajes.push({
          mensaje: extractTagContent(node, 'textoMensaje') || 'Error en validación',
          informacionAdicional: extractTagContent(node, 'informacionAdicional') || undefined,
          tipo: 'ERROR',
          identificador: extractTagContent(node, 'identificador') || undefined
        });
      }
    }

    return {
      estado: estado || 'DEVUELTA',
      mensajes
    };
  } catch (err: any) {
    console.error('SOAP Recepcion error:', err);
    return {
      estado: 'ERROR_CONEXION',
      mensajes: [
        {
          mensaje: 'Error de Red con el Web Service del SRI',
          informacionAdicional: `No se pudo establecer conexión con el SRI (${url}). Detalle: ${err.message || err}`,
          tipo: 'ERROR'
        }
      ]
    };
  }
}

/**
 * Consults the SRI Autorización web service for the status of an electronic document
 */
export async function consultarAutorizacionSri(
  claveAcceso: string,
  ambiente: '1' | '2',
  isDemo: boolean = true,
  customEndpoints?: Partial<SriWsEndpointsConfig>
): Promise<AutorizacionResponse> {
  if (isDemo) {
    // Simular autorización exitosa
    await new Promise(resolve => setTimeout(resolve, 1000));
    
    const now = new Date();
    // Format timestamp in Ecuador timezone (GMT-5)
    const formattedDate = now.toISOString().replace('Z', '-05:00');

    // Simulate failure for specific demo situations if desired, but default to authorized
    return {
      estado: 'AUTORIZADO',
      fechaAutorizacion: formattedDate,
      numeroAutorizacion: claveAcceso,
      mensajes: [
        {
          mensaje: 'COMPROBANTE AUTORIZADO (MODO SIMULACION)',
          tipo: 'INFORMATIVO'
        }
      ]
    };
  }

  // Real SOAP Request to SRI with dynamic URL support
  const endpoints = { ...currentWsEndpoints, ...customEndpoints };
  const url = ambiente === '1' 
    ? (endpoints.autorizacionPruebas || DEFAULT_SRI_WS_ENDPOINTS.autorizacionPruebas) 
    : (endpoints.autorizacionProduccion || DEFAULT_SRI_WS_ENDPOINTS.autorizacionProduccion);
  
  const soapEnvelope = `<?xml version="1.0" encoding="utf-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ec="http://ec.gob.sri.ws.autorizacion">
   <soapenv:Header/>
   <soapenv:Body>
      <ec:autorizacionComprobante>
         <claveAccesoComprobante>${claveAcceso}</claveAccesoComprobante>
      </ec:autorizacionComprobante>
   </soapenv:Body>
</soapenv:Envelope>`;

  try {
    // El SRI procesa en lote: la autorización puede tardar unos segundos después de RECIBIDA.
    // Se consulta hasta 5 veces, esperando 3 s entre intentos.
    let autorizacionNode = '';
    for (let intento = 1; intento <= 5; intento++) {
      const xmlText = await soapRequest(url, soapEnvelope);
      autorizacionNode = extractTagContent(xmlText, 'autorizacion');
      if (autorizacionNode) break;
      if (intento < 5) await new Promise(resolve => setTimeout(resolve, 3000));
    }
    if (!autorizacionNode) {
      // If there are no authorizations yet, the invoice is probably still in queue
      return {
        estado: 'PENDIENTE',
        mensajes: [{ mensaje: 'El comprobante aún no ha sido procesado por el lote.', tipo: 'INFORMATIVO' }]
      };
    }

    const estado = extractTagContent(autorizacionNode, 'estado') as 'AUTORIZADO' | 'NO AUTORIZADO';
    const fechaAutorizacion = extractTagContent(autorizacionNode, 'fechaAutorizacion');
    const numeroAutorizacion = extractTagContent(autorizacionNode, 'numeroAutorizacion');

    const mensajes: SriMessage[] = [];
    const normalizedAutorizacionNode = autorizacionNode.replace(/<mensaje[^>]*>([^<]*?)<\/mensaje>/gi, '<textoMensaje>$1</textoMensaje>');
    const mensajeNodes = extractAllTags(normalizedAutorizacionNode, 'mensaje');
    for (const node of mensajeNodes) {
      mensajes.push({
        mensaje: extractTagContent(node, 'textoMensaje') || 'Aviso del SRI',
        informacionAdicional: extractTagContent(node, 'informacionAdicional') || undefined,
        tipo: extractTagContent(node, 'tipo') === 'INFORMATIVO' ? 'INFORMATIVO' : 'ERROR',
        identificador: extractTagContent(node, 'identificador') || undefined
      });
    }

    return {
      estado: estado || 'PENDIENTE',
      fechaAutorizacion,
      numeroAutorizacion,
      mensajes
    };
  } catch (err: any) {
    console.error('SOAP Autorizacion error:', err);
    return {
      estado: 'ERROR_CONEXION',
      mensajes: [
        {
          mensaje: 'Error de Red con el Web Service del SRI de Autorización',
          informacionAdicional: `No se pudo conectar con el SRI para consultar autorización: ${err.message || err}`,
          tipo: 'ERROR'
        }
      ]
    };
  }
}
