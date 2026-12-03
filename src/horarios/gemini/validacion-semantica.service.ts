import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DiaSemana, Jornada } from '../entidades/enums.js';
import { evaluar, indexar } from '../motor/aptitud.js';
import type {
  Asignacion,
  Evaluacion,
  InstanciaMotor,
  Violacion,
} from '../motor/tipos.js';
import {
  CLIENTE_GEMINI,
  type ClienteGemini,
  type SolicitudGemini,
} from './cliente-gemini.js';
import {
  construirMensaje,
  type ContextoGemini,
  ESQUEMA_RESPUESTA,
  INSTRUCCIONES_SISTEMA,
  type ObservacionGemini,
  type RespuestaGemini,
  validarRespuesta,
} from './prompt.js';

export const NOMBRES_DIA: Record<DiaSemana, string> = {
  [DiaSemana.LUN]: 'Lunes',
  [DiaSemana.MAR]: 'Martes',
  [DiaSemana.MIE]: 'Miércoles',
  [DiaSemana.JUE]: 'Jueves',
  [DiaSemana.VIE]: 'Viernes',
  [DiaSemana.SAB]: 'Sábado',
};
/** Días de una franja en texto: "Martes, Miércoles y Jueves". */
export function nombreDias(dias: readonly DiaSemana[]): string {
  const nombres = dias.map((d) => NOMBRES_DIA[d]);
  return nombres.length > 1
    ? `${nombres.slice(0, -1).join(', ')} y ${nombres.at(-1)}`
    : (nombres[0] ?? '');
}

const NOMBRES_JORNADA: Record<Jornada, string> = {
  [Jornada.MANANA]: 'Mañana',
  [Jornada.TARDE]: 'Tarde',
  [Jornada.NOCHE]: 'Noche',
};

/** Datos del horario que se envía a validar, ya cargados de PostgreSQL. */
export interface DatosValidacion {
  periodo: string;
  docentes: Array<{
    id: string;
    nombre: string;
    especialidad: string;
    cargaMaximaSemanal: number;
  }>;
  aulas: Array<{ id: string; codigo: string; capacidad: number; tipo: string }>;
  grupos: Array<{
    id: string;
    codigo: string;
    curso: string;
    idioma: string;
    nivel: string;
    jornada: Jornada;
    cupoMaximo: number;
    intensidadHoraria: number;
  }>;
  franjas: Array<{
    id: string;
    dias: DiaSemana[];
    horaInicio: string;
    horaFin: string;
  }>;
  /** La misma instancia que recibió el motor, para volver a verificar las restricciones duras. */
  instancia: InstanciaMotor;
  /** Horario factible del AG + Búsqueda Tabú. */
  asignaciones: Asignacion[];
}

/**
 * Resultado de la validación (Figuras 6.4 y 6.5). Solo APROBADO y APROBADO_CON_AJUSTES
 * dejan validadoGemini = true; los demás conservan el horario del AG + BT (RNF-18).
 */
export type EstadoValidacion =
  | 'APROBADO'
  | 'APROBADO_CON_AJUSTES'
  | 'RECHAZADO'
  | 'RESPUESTA_INVALIDA'
  | 'AJUSTES_INVALIDOS'
  | 'TIEMPO_AGOTADO'
  | 'CUOTA_AGOTADA'
  | 'ERROR'
  | 'SIN_CONFIGURAR';

export interface ObservacionHorario {
  tipo: ObservacionGemini['tipo'];
  severidad: ObservacionGemini['severidad'];
  descripcion: string;
  /** Posiciones de las asignaciones afectadas en el horario. */
  asignaciones: number[];
}

export interface AjusteAplicado {
  posicion: number;
  motivo: string;
}

export interface ResultadoValidacion {
  validadoGemini: boolean;
  estado: EstadoValidacion;
  asignaciones: Asignacion[];
  evaluacion: Evaluacion;
  observaciones: ObservacionHorario[];
  ajustesAplicados: AjusteAplicado[];
  modelo: string;
  tiempoMs: number;
  /** Motivo del respaldo, para el Administrador. Nunca incluye la clave. */
  detalle: string | null;
  /** Rondas con Gemini: 2 si hizo falta corregir los ajustes. */
  rondas?: number;
}

/** RNF-02 da 3 minutos al proceso completo; el AG y la BT tardan pocos segundos (TKT-019). */
/**
 * Espera máxima por horario, sumando reintentos y modelos de respaldo. Con 120 s el
 * Administrador esperaba dos minutos para enterarse de un fallo; si Gemini no alcanza,
 * el horario del motor se guarda igual (RNF-18).
 */
export const TIMEOUT_POR_DEFECTO_MS = 45_000;
/** Esperas antes de reintentar el mismo modelo ante un error temporal (500, 502, 503, 504). */
export const ESPERAS_REINTENTO_MS = [2_000, 5_000];
/**
 * Tiempo máximo del modelo principal cuando hay respaldo, para que al respaldo le quede
 * margen si el principal se queda sin responder.
 */
export const MAXIMO_PRINCIPAL_MS = 30_000;

/** Fallo de la llamada a Gemini ya clasificado para elegir el estado del respaldo. */
class FalloGemini extends Error {
  constructor(
    readonly estado: 'TIEMPO_AGOTADO' | 'CUOTA_AGOTADA' | 'ERROR',
    readonly modelo: string,
    readonly codigo: number | undefined,
  ) {
    super(estado);
  }
}

type ErrorApi = { name?: string; status?: number; message?: string };
const esTiempoAgotado = (e: ErrorApi) =>
  e?.name === 'TimeoutError' || e?.name === 'AbortError';
const esCuota = (e: ErrorApi) =>
  e?.status === 429 || /RESOURCE_EXHAUSTED/.test(e?.message ?? '');
/** Errores del lado de Google que suelen pasar en segundos: alta demanda o caída breve. */
const esTemporal = (e: ErrorApi) =>
  [500, 502, 503, 504].includes(e?.status ?? 0) ||
  /UNAVAILABLE|overloaded|fetch failed|ECONNRESET/i.test(e?.message ?? '');
/** El modelo no existe para esta clave: se pasa al siguiente sin reintentar. */
const esModeloNoDisponible = (e: ErrorApi) => e?.status === 404;
/** Mensaje para el registro: corto y sin nada parecido a una clave de API (RNF-23). */
const resumirError = (e: ErrorApi) =>
  `${e?.status ?? e?.name ?? 'sin código'}: ${(e?.message ?? '')
    .replace(/AIza[0-9A-Za-z_-]+/g, '[clave]')
    .slice(0, 160)}`;
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Ids cortos que ve Gemini y su traducción a los ids reales. */
interface Traduccion {
  contexto: ContextoGemini;
  docentePorEtiqueta: Map<string, string>;
  aulaPorEtiqueta: Map<string, string>;
  franjas: DatosValidacion['franjas'];
}

/**
 * Validación semántica con Gemini AI (RF-17, RNF-18, Figura 6.5). Si Gemini aprueba,
 * aplica sus ajustes solo cuando siguen cumpliendo las restricciones duras de RF-18; si
 * no las cumplen, le explica a Gemini qué restricción rompe cada uno y le pide una corrección.
 * Ante rechazo, respuesta inválida, error o tiempo agotado conserva el horario del
 * AG + Búsqueda Tabú con validadoGemini = false.
 */
@Injectable()
export class ValidacionSemanticaService {
  private readonly logger = new Logger(ValidacionSemanticaService.name);
  readonly timeoutMs: number;
  /** Esperas entre reintentos; las pruebas las ponen en cero. */
  esperasReintento = ESPERAS_REINTENTO_MS;

  constructor(
    @Inject(CLIENTE_GEMINI) private readonly cliente: ClienteGemini,
    config: ConfigService,
  ) {
    const valor = Number(config.get<string>('GEMINI_TIMEOUT_MS'));
    this.timeoutMs =
      Number.isInteger(valor) && valor > 0 ? valor : TIMEOUT_POR_DEFECTO_MS;
  }

  async validar(datos: DatosValidacion): Promise<ResultadoValidacion> {
    const inicio = performance.now();
    const indices = indexar(datos.instancia);
    const original = evaluar(datos.asignaciones, indices);
    let modeloUsado = this.cliente.modelo;
    const respaldo = (
      estado: EstadoValidacion,
      detalle: string,
      observaciones: ObservacionHorario[] = [],
    ): ResultadoValidacion => {
      this.logger.warn(
        `Horario sin validar por Gemini (${estado}): ${detalle}`,
      );
      return {
        validadoGemini: false,
        estado,
        asignaciones: datos.asignaciones,
        evaluacion: original,
        observaciones,
        ajustesAplicados: [],
        modelo: modeloUsado,
        tiempoMs: Math.round(performance.now() - inicio),
        detalle,
      };
    };

    if (!this.cliente.configurado) {
      return respaldo(
        'SIN_CONFIGURAR',
        'Falta GEMINI_API_KEY en el servidor; el horario se guardó sin validación semántica.',
      );
    }

    const traduccion = traducir(datos);
    let mensaje = construirMensaje(traduccion.contexto);
    let ultimoMotivo = '';
    let ultimasObservaciones: ObservacionHorario[] = [];

    // Hasta MAX_RONDAS: si los ajustes rompen RF-18, se le explica a Gemini por qué y corrige.
    for (let ronda = 1; ronda <= MAX_RONDAS; ronda++) {
      const restante = this.timeoutMs - (performance.now() - inicio);
      if (ronda > 1 && restante < MINIMO_RONDA_MS) break;

      let texto: string;
      try {
        // En la corrección se usa el modelo que respondió la primera ronda.
        const modelos =
          ronda === 1
            ? [this.cliente.modelo, ...this.cliente.modelosRespaldo]
            : [modeloUsado];
        ({ texto, modelo: modeloUsado } = await this.llamar(
          {
            instrucciones: INSTRUCCIONES_SISTEMA,
            mensaje,
            esquema: ESQUEMA_RESPUESTA,
          },
          modelos,
          inicio + this.timeoutMs,
        ));
      } catch (error) {
        const fallo =
          error instanceof FalloGemini
            ? error
            : new FalloGemini('ERROR', modeloUsado, undefined);
        modeloUsado = fallo.modelo;
        if (fallo.estado === 'TIEMPO_AGOTADO') {
          return respaldo(
            'TIEMPO_AGOTADO',
            `Gemini no respondió en ${Math.round(this.timeoutMs / 1000)} s.`,
            ultimasObservaciones,
          );
        }
        if (fallo.estado === 'CUOTA_AGOTADA') {
          return respaldo(
            'CUOTA_AGOTADA',
            `Se agotó la cuota de la API de Gemini para el modelo ${fallo.modelo}.`,
            ultimasObservaciones,
          );
        }
        return respaldo(
          'ERROR',
          `La API de Gemini devolvió un error${fallo.codigo ? ` (${fallo.codigo})` : ''}.`,
          ultimasObservaciones,
        );
      }

      let respuesta: RespuestaGemini;
      try {
        respuesta = JSON.parse(texto) as RespuestaGemini;
      } catch {
        return respaldo(
          'RESPUESTA_INVALIDA',
          'La respuesta de Gemini no es JSON.',
        );
      }
      const errores = validarRespuesta(respuesta, traduccion.contexto);
      if (errores.length) {
        return respaldo(
          'RESPUESTA_INVALIDA',
          `La respuesta de Gemini no tiene el formato esperado: ${errores.slice(0, 3).join('; ')}.`,
        );
      }

      const observaciones = respuesta.observaciones.map((o) => ({
        tipo: o.tipo,
        severidad: o.severidad,
        descripcion: o.descripcion,
        asignaciones: o.asignaciones
          .map(posicionDe)
          .filter((p) => p >= 0 && p < datos.asignaciones.length),
      }));
      ultimasObservaciones = observaciones;
      const exito = (
        estado: EstadoValidacion,
        asignaciones: Asignacion[],
        evaluacion: Evaluacion,
      ): ResultadoValidacion => ({
        validadoGemini: true,
        estado,
        asignaciones,
        evaluacion,
        observaciones,
        ajustesAplicados: respuesta.ajustes.map((a) => ({
          posicion: posicionDe(a.asignacion),
          motivo: a.motivo,
        })),
        modelo: modeloUsado,
        tiempoMs: Math.round(performance.now() - inicio),
        detalle: null,
        rondas: ronda,
      });

      if (!respuesta.aprobado) {
        return respaldo(
          'RECHAZADO',
          'Gemini rechazó la propuesta; se conserva el horario del AG + Búsqueda Tabú.',
          observaciones,
        );
      }
      if (respuesta.ajustes.length === 0) {
        return exito('APROBADO', datos.asignaciones, original);
      }

      const ajustado = aplicarAjustes(
        datos.asignaciones,
        respuesta,
        traduccion,
      );
      let problemas: string[];
      let evaluacion: Evaluacion | null = null;
      if (typeof ajustado === 'string') {
        ultimoMotivo = ajustado;
        problemas = [ajustado];
      } else {
        evaluacion = evaluar(ajustado, indices);
        problemas = describirProblemas(
          evaluacion,
          original,
          datos.asignaciones,
        );
        if (!problemas.length) {
          return exito('APROBADO_CON_AJUSTES', ajustado, evaluacion);
        }
        ultimoMotivo =
          evaluacion.violacionesDuras > 0
            ? 'Los ajustes de Gemini rompían restricciones duras de RF-18; no se aplicaron.'
            : 'Los ajustes de Gemini superaban la carga máxima de un docente; no se aplicaron.';
      }
      mensaje = mensajeDeCorreccion(traduccion.contexto, texto, problemas);
    }

    return respaldo(
      'AJUSTES_INVALIDOS',
      `${ultimoMotivo} Gemini no logró corregirlos en ${MAX_RONDAS} intentos.`,
      ultimasObservaciones,
    );
  }

  /**
   * Envía la solicitud probando los modelos en orden, sin pasar del límite. Un error
   * temporal (alta demanda, caída breve) se reintenta en el mismo modelo con una espera
   * corta; la cuota agotada, el modelo inexistente o la falta de respuesta pasan al
   * siguiente modelo. Cada fallo queda en el registro con su código real.
   */
  private async llamar(
    base: Omit<SolicitudGemini, 'modelo' | 'timeoutMs'>,
    modelos: string[],
    limite: number,
  ): Promise<{ texto: string; modelo: string }> {
    let ultimo: FalloGemini | null = null;
    for (const [i, modelo] of modelos.entries()) {
      const hayRespaldo = i < modelos.length - 1;
      for (let intento = 0; ; intento++) {
        const restante = limite - performance.now();
        if (restante < MINIMO_INTENTO_MS) {
          throw ultimo ?? new FalloGemini('TIEMPO_AGOTADO', modelo, undefined);
        }
        try {
          const texto = await this.cliente.generar({
            ...base,
            modelo,
            timeoutMs: Math.round(
              hayRespaldo ? Math.min(restante, MAXIMO_PRINCIPAL_MS) : restante,
            ),
          });
          if (i > 0 || intento > 0) {
            this.logger.log(
              `Gemini respondió con ${modelo} (intento ${intento + 1}).`,
            );
          }
          return { texto, modelo };
        } catch (error) {
          const e = error as ErrorApi;
          this.logger.warn(
            `Gemini ${modelo}, intento ${intento + 1}: ${resumirError(e)}`,
          );
          const espera = this.esperasReintento[intento];
          if (esTemporal(e) && espera !== undefined) {
            if (limite - performance.now() - espera < MINIMO_INTENTO_MS) {
              ultimo = new FalloGemini('ERROR', modelo, e?.status);
              break;
            }
            await dormir(espera);
            continue;
          }
          if (esTiempoAgotado(e)) {
            ultimo = new FalloGemini('TIEMPO_AGOTADO', modelo, undefined);
          } else if (esCuota(e)) {
            ultimo = new FalloGemini('CUOTA_AGOTADA', modelo, 429);
          } else if (esTemporal(e) || esModeloNoDisponible(e)) {
            ultimo = new FalloGemini('ERROR', modelo, e?.status);
          } else {
            // Clave inválida, solicitud mal formada: otro modelo no lo arregla.
            throw new FalloGemini('ERROR', modelo, e?.status);
          }
          break;
        }
      }
    }
    throw ultimo ?? new FalloGemini('ERROR', modelos[0], undefined);
  }
}

/** Rondas con Gemini: la propuesta inicial y una corrección si los ajustes rompen RF-18. */
export const MAX_RONDAS = 2;
/** Si queda menos de este tiempo de espera, no se intenta la corrección. */
const MINIMO_RONDA_MS = 15_000;
/** Si queda menos de este tiempo, no vale la pena otra llamada a Gemini. */
const MINIMO_INTENTO_MS = 3_000;

const NOMBRE_VIOLACION: Record<Violacion['tipo'], string> = {
  CRUCE_DOCENTE: 'el docente queda con dos clases en la misma franja',
  CRUCE_AULA: 'el aula queda con dos grupos en la misma franja',
  CRUCE_GRUPO: 'el grupo queda con dos clases en la misma franja',
  SIN_DISPONIBILIDAD: 'el docente no tiene disponibilidad en esa franja',
  CAPACIDAD_AULA: 'el aula no tiene capacidad para el grupo',
  FRANJA_NO_PERMITIDA:
    'la franja no corresponde a la jornada o a la intensidad semanal del grupo',
};

/** Explica en texto qué restricciones rompen los ajustes, con los ids que ve Gemini. */
function describirProblemas(
  evaluacion: Evaluacion,
  original: Evaluacion,
  asignaciones: Asignacion[],
): string[] {
  const problemas = evaluacion.violaciones
    .filter((v) => v.asignaciones.every((p) => p < asignaciones.length))
    .slice(0, 10)
    .map(
      (v) =>
        `${v.asignaciones.map(etiquetaAsignacion).join(' y ')}: ${NOMBRE_VIOLACION[v.tipo]}`,
    );
  if (evaluacion.horasSobrecarga > original.horasSobrecarga) {
    problemas.push('algún docente supera su carga máxima semanal');
  }
  return problemas;
}

function mensajeDeCorreccion(
  contexto: ContextoGemini,
  respuestaAnterior: string,
  problemas: string[],
): string {
  return `${construirMensaje(contexto)}

Tu respuesta anterior fue:
${respuestaAnterior}

Esos ajustes no se pueden aplicar porque rompen restricciones duras:
- ${problemas.join('\n- ')}

Corrige los ajustes usando solo franjas en las que el docente esté disponible y en las que ni el docente, ni el aula, ni el grupo tengan otra clase. Si no puedes corregirlos, responde aprobado = true sin ajustes y deja los problemas como observaciones.`;
}

const etiquetaAsignacion = (posicion: number) => `S${posicion + 1}`;
function posicionDe(etiqueta: string): number {
  const n = /^S(\d+)$/.exec(etiqueta);
  return n ? Number(n[1]) - 1 : -1;
}

function traducir(datos: DatosValidacion): Traduccion {
  const etiquetaDocente = new Map(
    datos.docentes.map((d, i) => [d.id, `D${i + 1}`]),
  );
  const aula = new Map(datos.aulas.map((a) => [a.id, a]));
  const grupo = new Map(datos.grupos.map((g) => [g.id, g]));
  const franja = new Map(datos.franjas.map((f) => [f.id, f]));
  const contexto: ContextoGemini = {
    periodo: datos.periodo,
    docentes: datos.docentes.map((d) => ({
      id: etiquetaDocente.get(d.id)!,
      nombre: d.nombre,
      especialidad: d.especialidad,
      cargaMaximaSemanal: d.cargaMaximaSemanal,
      disponibilidad: datos.franjas
        .filter((f) =>
          datos.instancia.docentes
            .find((x) => x.id === d.id)
            ?.franjasDisponibles.has(f.id),
        )
        .map((f) => `${nombreDias(f.dias)} ${f.horaInicio}`),
    })),
    aulas: datos.aulas.map((a) => ({
      id: a.codigo,
      capacidad: a.capacidad,
      tipo: a.tipo,
    })),
    grupos: datos.grupos.map((g) => ({
      id: g.codigo,
      curso: g.curso,
      idioma: g.idioma,
      nivel: g.nivel,
      jornada: NOMBRES_JORNADA[g.jornada],
      cupoMaximo: g.cupoMaximo,
      intensidadHorariaSemanal: g.intensidadHoraria,
    })),
    franjas: datos.franjas.map((f) => ({
      dia: nombreDias(f.dias),
      inicio: f.horaInicio,
      fin: f.horaFin,
    })),
    asignaciones: datos.asignaciones.map((a, i) => {
      const f = franja.get(a.franjaId);
      return {
        id: etiquetaAsignacion(i),
        grupo: grupo.get(a.grupoId)?.codigo ?? a.grupoId,
        docente: etiquetaDocente.get(a.docenteId) ?? a.docenteId,
        aula: aula.get(a.aulaId)?.codigo ?? a.aulaId,
        dia: f ? nombreDias(f.dias) : '',
        inicio: f?.horaInicio ?? '',
        fin: f?.horaFin ?? '',
      };
    }),
  };
  return {
    contexto,
    docentePorEtiqueta: new Map(
      [...etiquetaDocente].map(([id, etiqueta]) => [etiqueta, id]),
    ),
    aulaPorEtiqueta: new Map(datos.aulas.map((a) => [a.codigo, a.id])),
    franjas: datos.franjas,
  };
}

/** Aplica los ajustes sobre una copia. Devuelve un mensaje si alguno no se puede traducir. */
function aplicarAjustes(
  asignaciones: Asignacion[],
  respuesta: RespuestaGemini,
  t: Traduccion,
): Asignacion[] | string {
  const copia = asignaciones.map((a) => ({ ...a }));
  const franja = new Map(t.franjas.map((f) => [f.id, f]));
  for (const ajuste of respuesta.ajustes) {
    const gen = copia[posicionDe(ajuste.asignacion)];
    if (ajuste.docente)
      gen.docenteId = t.docentePorEtiqueta.get(ajuste.docente)!;
    if (ajuste.aula) gen.aulaId = t.aulaPorEtiqueta.get(ajuste.aula)!;
    if (ajuste.dia || ajuste.inicio || ajuste.fin) {
      const actual = franja.get(gen.franjaId)!;
      const dia = ajuste.dia ?? nombreDias(actual.dias);
      const inicio =
        ajuste.inicio ?? (ajuste.fin ? undefined : actual.horaInicio);
      const destino = t.franjas.find(
        (f) =>
          nombreDias(f.dias) === dia &&
          (inicio === undefined || f.horaInicio === inicio) &&
          (ajuste.fin === undefined || f.horaFin === ajuste.fin),
      );
      if (!destino) {
        return `El ajuste de ${ajuste.asignacion} pide una franja que no existe (${dia} ${ajuste.inicio ?? ''}).`;
      }
      gen.franjaId = destino.id;
    }
  }
  return copia;
}
