import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource, In } from 'typeorm';
import {
  Disponibilidad,
  FranjaHoraria,
  Horario,
  PeriodoAcademico,
} from '../src/horarios/entidades/index.js';
import { Docente, Rol } from '../src/seguridad/entidades/index.js';
import { borrarUsuarios, crearApp, usuarioConSesion } from './utilidades.js';

// Requiere la base de datos de docker compose en ejecución y un archivo .env.
describe('Docentes y disponibilidades (e2e)', () => {
  let app: INestApplication;
  let fuente: DataSource;
  const marca = `e2ed${Date.now()}`;
  let admin: { id: string; token: string };
  let profe: { id: string; token: string };
  let otroProfe: { id: string; token: string };
  let estudiante: { id: string; token: string };
  let docenteId: string;
  const franjas: string[] = [];

  beforeAll(async () => {
    ({ app, fuente } = await crearApp());
    admin = await usuarioConSesion(app, fuente, marca, Rol.ADMIN);
    profe = await usuarioConSesion(app, fuente, marca, Rol.DOCENTE);
    otroProfe = await usuarioConSesion(app, fuente, `${marca}b`, Rol.DOCENTE);
    estudiante = await usuarioConSesion(app, fuente, marca, Rol.ESTUDIANTE);
    for (const bloque of [27, 28]) {
      const franja = await fuente.getRepository(FranjaHoraria).save({
        dias: ['SAB'] as FranjaHoraria['dias'],
        horaInicio: bloque === 27 ? '05:00' : '05:30',
        horaFin: bloque === 27 ? '05:30' : '06:00',
        bloque,
      });
      franjas.push(franja.id);
    }
  });

  afterAll(async () => {
    const docentes = await fuente
      .getRepository(Docente)
      .findBy({ usuario: { id: In([profe.id, otroProfe.id]) } });
    if (docentes.length) {
      await fuente
        .getRepository(Disponibilidad)
        .delete({ docente: { id: In(docentes.map((d) => d.id)) } });
      await fuente
        .getRepository(Docente)
        .delete({ id: In(docentes.map((d) => d.id)) });
    }
    await fuente.getRepository(FranjaHoraria).delete({ id: In(franjas) });
    await borrarUsuarios(fuente, [
      admin.id,
      profe.id,
      otroProfe.id,
      estudiante.id,
    ]);
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const comoAdmin = () => ({ Authorization: `Bearer ${admin.token}` });

  it('el Administrador crea el perfil de docente con carga de 40 horas por defecto (RF-15)', async () => {
    const creado = await http()
      .post('/api/docentes')
      .set(comoAdmin())
      .send({ usuarioId: profe.id, especialidad: 'Inglés' })
      .expect(201);
    expect(creado.body).toMatchObject({
      especialidad: 'Inglés',
      cargaMaximaSemanal: 40,
      franjasDisponibles: 0,
    });
    docenteId = creado.body.id;

    await http()
      .post('/api/docentes')
      .set(comoAdmin())
      .send({ usuarioId: profe.id, especialidad: 'Inglés' })
      .expect(409);
    await http()
      .post('/api/docentes')
      .set(comoAdmin())
      .send({ usuarioId: estudiante.id, especialidad: 'Inglés' })
      .expect(400);

    const editado = await http()
      .patch(`/api/docentes/${docenteId}`)
      .set(comoAdmin())
      .send({ cargaMaximaSemanal: 24 })
      .expect(200);
    expect(editado.body.cargaMaximaSemanal).toBe(24);
  });

  it('el Administrador y el propio docente registran la disponibilidad (RF-16)', async () => {
    await http()
      .put(`/api/docentes/${docenteId}/disponibilidad`)
      .set(comoAdmin())
      .send({ franjaIds: [franjas[0]] })
      .expect(200);

    const mia = await http()
      .put('/api/docentes/yo/disponibilidad')
      .set('Authorization', `Bearer ${profe.token}`)
      .send({ franjaIds: franjas })
      .expect(200);
    expect(mia.body.map((f: { id: string }) => f.id).sort()).toEqual(
      [...franjas].sort(),
    );

    const lista = await http()
      .get('/api/docentes')
      .query({ busqueda: marca })
      .set(comoAdmin())
      .expect(200);
    expect(
      lista.body.datos.find((d: { id: string }) => d.id === docenteId)
        .franjasDisponibles,
    ).toBe(2);
  });

  it('muestra las franjas en las que el docente tiene clase en el horario vigente', async () => {
    const periodos = fuente.getRepository(PeriodoAcademico);
    let periodo = await periodos.findOneBy({ activo: true });
    const periodoPropio = !periodo;
    periodo ??= await periodos.save({
      nombre: `${marca}-p`,
      fechaInicio: '2032-01-20',
      fechaFin: '2032-06-10',
      activo: true,
    });
    const sinGrupo = '00000000-0000-4000-8000-000000000001';
    const horario = await fuente.getRepository(Horario).save({
      periodo,
      asignaciones: [
        {
          grupoId: sinGrupo,
          docenteId,
          aulaId: sinGrupo,
          franjaId: franjas[1],
        },
        // De otro docente: no debe aparecer.
        {
          grupoId: sinGrupo,
          docenteId: sinGrupo,
          aulaId: sinGrupo,
          franjaId: franjas[0],
        },
      ],
      fitness: 1,
      generaciones: 1,
      tiempoEjecucionMs: 1,
      validacion: {} as Horario['validacion'],
      archivado: false,
    });
    try {
      const esperado = [{ franjaId: franjas[1], grupos: ['Grupo eliminado'] }];
      const admin = await http()
        .get(`/api/docentes/${docenteId}/asignaciones-vigentes`)
        .set(comoAdmin())
        .expect(200);
      expect(admin.body).toEqual(esperado);
      const propio = await http()
        .get('/api/docentes/yo/asignaciones-vigentes')
        .set('Authorization', `Bearer ${profe.token}`)
        .expect(200);
      expect(propio.body).toEqual(esperado);

      // Archivado deja de ser el horario vigente.
      await fuente
        .getRepository(Horario)
        .update({ id: horario.id }, { archivado: true });
      const archivado = await http()
        .get(`/api/docentes/${docenteId}/asignaciones-vigentes`)
        .set(comoAdmin())
        .expect(200);
      expect(archivado.body).toEqual([]);
    } finally {
      await fuente.getRepository(Horario).delete({ id: horario.id });
      if (periodoPropio) await periodos.delete({ id: periodo.id });
    }
  });

  it('un docente sin perfil no puede registrar disponibilidad y un estudiante no entra', async () => {
    await http()
      .get('/api/docentes/yo/disponibilidad')
      .set('Authorization', `Bearer ${otroProfe.token}`)
      .expect(403);
    await http()
      .get('/api/docentes/yo/disponibilidad')
      .set('Authorization', `Bearer ${estudiante.token}`)
      .expect(403);
    await http()
      .get('/api/docentes')
      .set('Authorization', `Bearer ${profe.token}`)
      .expect(403);
  });

  it('no acepta franjas inexistentes', async () => {
    await http()
      .put(`/api/docentes/${docenteId}/disponibilidad`)
      .set(comoAdmin())
      .send({ franjaIds: ['00000000-0000-4000-8000-000000000000'] })
      .expect(400);
  });
});
