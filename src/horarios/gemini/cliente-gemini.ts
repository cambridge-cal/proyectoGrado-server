import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** Token de inyección: en las pruebas se reemplaza por un cliente simulado. */
export const CLIENTE_GEMINI = Symbol('CLIENTE_GEMINI');

export interface SolicitudGemini {
  /** Modelo que atiende esta solicitud: el principal o uno de respaldo. */
  modelo: string;
  instrucciones: string;
  mensaje: string;
  esquema: object;
  timeoutMs: number;
}

/** Lo único que el servidor necesita de la API: enviar un mensaje y recibir el texto JSON. */
export interface ClienteGemini {
  /** false si falta GEMINI_API_KEY: el horario se guarda sin validar (RNF-18). */
  readonly configurado: boolean;
  /** Modelo principal. */
  readonly modelo: string;
  /** Modelos que se prueban, en orden, si el principal está saturado o no responde. */
  readonly modelosRespaldo: string[];
  generar(solicitud: SolicitudGemini): Promise<string>;
}

/**
 * Gemini 3.5 Flash: disponible en el plan gratuito de la API. Desde noviembre de 2026 Google
 * no ofrece gemini-2.5-flash a claves nuevas, y los Flash más recientes (3.7 y 3.8) suelen
 * responder 503 por alta demanda. Otro modelo se elige con GEMINI_MODEL (RNF-30).
 */
export const MODELO_POR_DEFECTO = 'gemini-3.5-flash';

/** Tokens de razonamiento por defecto en los modelos 2.5: sin límite, Flash puede pasar de 60 s. */
export const PRESUPUESTO_RAZONAMIENTO_25 = 1024;

/**
 * Nivel de razonamiento por defecto en Gemini 3 y posteriores. Sin límite, el modelo razona
 * a fondo antes de responder y con un horario completo pasaba de 120 s. La validación
 * semántica no lo necesita: el motor ya garantiza las restricciones duras.
 */
export const NIVEL_RAZONAMIENTO_POR_DEFECTO = ThinkingLevel.LOW;

/**
 * Presupuesto de razonamiento ("thinking") para la petición. GEMINI_THINKING_BUDGET lo fija
 * (0 lo desactiva, -1 lo deja automático); si no está, se limita en los modelos 2.5 y los
 * demás usan el nivel de razonamiento.
 */
export function presupuestoRazonamiento(
  modelo: string,
  valor: string | undefined,
): number | undefined {
  const numero = Number(valor);
  if (valor?.trim() && Number.isInteger(numero) && numero >= -1) return numero;
  return modelo.startsWith('gemini-2.5')
    ? PRESUPUESTO_RAZONAMIENTO_25
    : undefined;
}

/**
 * Nivel de razonamiento para los modelos que no usan presupuesto en tokens. GEMINI_THINKING_LEVEL
 * acepta MINIMAL, LOW, MEDIUM o HIGH; cualquier otro valor deja el nivel por defecto.
 */
export function nivelRazonamiento(valor: string | undefined): ThinkingLevel {
  const nivel = valor?.trim().toUpperCase();
  const validos: string[] = [
    ThinkingLevel.MINIMAL,
    ThinkingLevel.LOW,
    ThinkingLevel.MEDIUM,
    ThinkingLevel.HIGH,
  ];
  return nivel && validos.includes(nivel)
    ? (nivel as ThinkingLevel)
    : NIVEL_RAZONAMIENTO_POR_DEFECTO;
}

/**
 * Respaldo por defecto: las versiones Lite responden en menos de un segundo con la misma
 * clave cuando gemini-3.5-flash está saturado (503 "high demand", diciembre de 2026).
 */
export const MODELOS_RESPALDO_POR_DEFECTO = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
];

/**
 * GEMINI_MODELOS_RESPALDO: lista separada por comas, sin repetir el modelo principal. Sin la
 * variable se usan los de por defecto; vacía, no hay respaldo.
 */
export function modelosDeRespaldo(
  valor: string | undefined,
  principal: string,
): string[] {
  return [
    ...new Set(
      (valor ?? MODELOS_RESPALDO_POR_DEFECTO.join(','))
        .split(',')
        .map((m) => m.trim())
        .filter((m) => m && m !== principal),
    ),
  ];
}

/**
 * Cliente real con el SDK oficial @google/genai (sección 6.6). La clave se lee de
 * GEMINI_API_KEY y nunca se escribe en el código ni en los registros (RNF-23).
 */
@Injectable()
export class GeminiApi implements ClienteGemini {
  readonly configurado: boolean;
  readonly modelo: string;
  readonly modelosRespaldo: string[];
  private readonly ai: GoogleGenAI | null;
  private readonly presupuestoConfigurado: string | undefined;
  private readonly nivel: ThinkingLevel;

  constructor(config: ConfigService) {
    const clave = config.get<string>('GEMINI_API_KEY')?.trim();
    this.modelo =
      config.get<string>('GEMINI_MODEL')?.trim() || MODELO_POR_DEFECTO;
    this.modelosRespaldo = modelosDeRespaldo(
      config.get<string>('GEMINI_MODELOS_RESPALDO'),
      this.modelo,
    );
    this.presupuestoConfigurado = config.get<string>('GEMINI_THINKING_BUDGET');
    this.nivel = nivelRazonamiento(config.get<string>('GEMINI_THINKING_LEVEL'));
    this.configurado = Boolean(clave);
    this.ai = clave ? new GoogleGenAI({ apiKey: clave }) : null;
  }

  /** Presupuesto en tokens si se configuró o el modelo es 2.5; si no, nivel de razonamiento. */
  private razonamiento(modelo: string) {
    const presupuesto = presupuestoRazonamiento(
      modelo,
      this.presupuestoConfigurado,
    );
    if (presupuesto !== undefined) return { thinkingBudget: presupuesto };
    return { thinkingLevel: this.nivel };
  }

  async generar(solicitud: SolicitudGemini): Promise<string> {
    if (!this.ai) throw new Error('GEMINI_API_KEY no está configurada.');
    const respuesta = await this.ai.models.generateContent({
      model: solicitud.modelo,
      contents: solicitud.mensaje,
      config: {
        systemInstruction: solicitud.instrucciones,
        responseMimeType: 'application/json',
        responseJsonSchema: solicitud.esquema,
        temperature: 0.2,
        thinkingConfig: this.razonamiento(solicitud.modelo),
        abortSignal: AbortSignal.timeout(solicitud.timeoutMs),
      },
    });
    return respuesta.text ?? '';
  }
}
