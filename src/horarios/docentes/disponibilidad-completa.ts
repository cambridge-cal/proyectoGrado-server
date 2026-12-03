import type { EntityManager } from 'typeorm';
import { Docente } from '../../seguridad/entidades/docente.entity.js';
import { Disponibilidad } from '../entidades/disponibilidad.entity.js';
import { FranjaHoraria } from '../entidades/franja-horaria.entity.js';

/**
 * RF-16: al terminar un período académico, la disponibilidad que los docentes marcaron
 * para él deja de aplicar. Cada docente vuelve a quedar disponible en todas las franjas,
 * y desde ahí ajusta la del período siguiente. Devuelve cuántos docentes se restablecieron.
 */
export async function restablecerDisponibilidadCompleta(
  tx: EntityManager,
): Promise<number> {
  const [docentes, franjas] = await Promise.all([
    tx.find(Docente),
    tx.find(FranjaHoraria),
  ]);
  await tx.createQueryBuilder().delete().from(Disponibilidad).execute();
  if (docentes.length && franjas.length) {
    await tx.insert(
      Disponibilidad,
      docentes.flatMap((docente) =>
        franjas.map((franjaHoraria) => ({ docente, franjaHoraria })),
      ),
    );
  }
  return docentes.length;
}
