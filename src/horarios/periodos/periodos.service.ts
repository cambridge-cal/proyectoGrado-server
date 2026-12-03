import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import type { Actor } from '../../compartido/actor.js';
import { conRestricciones } from '../../compartido/errores-bd.js';
import { desplazamiento, Pagina } from '../../compartido/paginacion.js';
import { AuditoriaService } from '../../seguridad/auditoria/auditoria.service.js';
import { restablecerDisponibilidadCompleta } from '../docentes/disponibilidad-completa.js';
import { PeriodoAcademico } from '../entidades/periodo-academico.entity.js';
import {
  ActualizarPeriodoDto,
  CrearPeriodoDto,
  FiltrosPeriodosDto,
} from './periodo.dto.js';

const MENSAJES = {
  unico: 'Ya existe un período con ese nombre.',
  enUso:
    'El período tiene horarios o evaluaciones asociados y no se puede eliminar.',
};

/**
 * Períodos académicos (RF-09). Solo uno activo a la vez. Cuando el período activo
 * termina (se desactiva, otro toma su lugar o se elimina), la disponibilidad de los
 * docentes vuelve a quedar completa para el período siguiente (RF-16).
 */
@Injectable()
export class PeriodosService {
  constructor(
    @InjectDataSource() private readonly fuente: DataSource,
    private readonly auditoria: AuditoriaService,
  ) {}

  async listar(filtros: FiltrosPeriodosDto): Promise<Pagina<PeriodoAcademico>> {
    const { skip, take } = desplazamiento(filtros);
    const [datos, total] = await this.fuente
      .getRepository(PeriodoAcademico)
      .findAndCount({
        where: filtros.activo === undefined ? {} : { activo: filtros.activo },
        order: { fechaInicio: 'DESC' },
        skip,
        take,
      });
    return { datos, total, page: filtros.page, size: filtros.size };
  }

  /** El período activo, que usan el motor de horarios y las evaluaciones. */
  async activo(): Promise<PeriodoAcademico | null> {
    return this.fuente
      .getRepository(PeriodoAcademico)
      .findOneBy({ activo: true });
  }

  async obtener(id: string): Promise<PeriodoAcademico> {
    return this.buscar(this.fuente.manager, id);
  }

  async crear(datos: CrearPeriodoDto, actor: Actor): Promise<PeriodoAcademico> {
    validarFechas(datos.fechaInicio, datos.fechaFin);
    let docentesRestablecidos = 0;
    const periodo = await conRestricciones(
      () =>
        this.fuente.transaction(async (tx) => {
          if (datos.activo) {
            docentesRestablecidos = await this.terminarActivo(tx);
          }
          return tx.save(
            tx.create(PeriodoAcademico, {
              ...datos,
              activo: datos.activo ?? false,
            }),
          );
        }),
      MENSAJES,
    );
    await this.registrar(actor, 'CREAR_PERIODO', {
      periodoId: periodo.id,
      nombre: periodo.nombre,
      activo: periodo.activo,
    });
    await this.registrarRestablecimiento(actor, docentesRestablecidos);
    return periodo;
  }

  async actualizar(
    id: string,
    datos: ActualizarPeriodoDto,
    actor: Actor,
  ): Promise<PeriodoAcademico> {
    let docentesRestablecidos = 0;
    const periodo = await conRestricciones(
      () =>
        this.fuente.transaction(async (tx) => {
          const actual = await this.buscar(tx, id);
          validarFechas(
            datos.fechaInicio ?? actual.fechaInicio,
            datos.fechaFin ?? actual.fechaFin,
          );
          const estabaActivo = actual.activo;
          if (datos.activo && !estabaActivo) {
            docentesRestablecidos = await this.terminarActivo(tx);
          }
          Object.assign(actual, datos);
          const guardado = await tx.save(actual);
          // Se desactiva el período en curso: termina y la disponibilidad se restablece.
          if (estabaActivo && datos.activo === false) {
            docentesRestablecidos = await restablecerDisponibilidadCompleta(tx);
          }
          return guardado;
        }),
      MENSAJES,
    );
    await this.registrar(actor, 'ACTUALIZAR_PERIODO', {
      periodoId: id,
      campos: Object.keys(datos),
    });
    await this.registrarRestablecimiento(actor, docentesRestablecidos);
    return periodo;
  }

  async eliminar(id: string, actor: Actor): Promise<void> {
    const periodo = await this.buscar(this.fuente.manager, id);
    let docentesRestablecidos = 0;
    await conRestricciones(
      () =>
        this.fuente.transaction(async (tx) => {
          await tx.delete(PeriodoAcademico, { id });
          // Eliminar el período en curso también lo termina.
          if (periodo.activo) {
            docentesRestablecidos = await restablecerDisponibilidadCompleta(tx);
          }
        }),
      MENSAJES,
    );
    await this.registrar(actor, 'ELIMINAR_PERIODO', {
      periodoId: id,
      nombre: periodo.nombre,
    });
    await this.registrarRestablecimiento(actor, docentesRestablecidos);
  }

  private async buscar(
    manager: EntityManager,
    id: string,
  ): Promise<PeriodoAcademico> {
    const periodo = await manager.findOneBy(PeriodoAcademico, { id });
    if (!periodo) throw new NotFoundException('El período no existe.');
    return periodo;
  }

  /**
   * Desactiva el período en curso, si lo hay, y restablece la disponibilidad completa.
   * Devuelve cuántos docentes se restablecieron (0 si no había período activo).
   */
  private async terminarActivo(tx: EntityManager): Promise<number> {
    const resultado = await tx.update(
      PeriodoAcademico,
      { activo: true },
      { activo: false },
    );
    if (!resultado.affected) return 0;
    return restablecerDisponibilidadCompleta(tx);
  }

  private async registrarRestablecimiento(actor: Actor, docentes: number) {
    if (!docentes) return;
    await this.registrar(actor, 'RESTABLECER_DISPONIBILIDAD', { docentes });
  }

  private registrar(actor: Actor, accion: string, detalle: object) {
    return this.auditoria.registrar({
      usuarioId: actor.id,
      modulo: 'HORARIOS',
      accion,
      detalle: JSON.stringify(detalle),
      ip: actor.ip,
    });
  }
}

function validarFechas(inicio: string, fin: string): void {
  if (fin.slice(0, 10) <= inicio.slice(0, 10)) {
    throw new BadRequestException(
      'La fecha de fin debe ser posterior a la de inicio.',
    );
  }
}
