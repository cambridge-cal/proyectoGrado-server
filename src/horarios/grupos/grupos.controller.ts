import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { actorDe } from '../../compartido/actor.js';
import type { PayloadAccess } from '../../seguridad/autenticacion/tokens.js';
import {
  Roles,
  UsuarioActual,
} from '../../seguridad/autorizacion/decoradores.js';
import { Rol } from '../../seguridad/entidades/rol.enum.js';
import {
  ActualizarGrupoDto,
  CrearGrupoDto,
  FiltrosGruposDto,
} from './grupo.dto.js';
import { GruposService } from './grupos.service.js';

/** Grupos (RF-12). Solo el Administrador. */
@ApiTags('Configuración académica')
@ApiBearerAuth()
@Roles(Rol.ADMIN)
@Controller('grupos')
export class GruposController {
  constructor(private readonly servicio: GruposService) {}

  @Get()
  @ApiOperation({ summary: 'Lista paginada de grupos' })
  listar(@Query() filtros: FiltrosGruposDto) {
    return this.servicio.listar(filtros);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Consulta un grupo por su identificador' })
  obtener(@Param('id', ParseUUIDPipe) id: string) {
    return this.servicio.obtener(id);
  }

  @Post()
  @ApiOperation({
    summary: 'Crea un período; si llega activo, desactiva el anterior',
  })
  @ApiConflictResponse({ description: 'Dato único repetido.' })
  crear(
    @Body() datos: CrearGrupoDto,
    @UsuarioActual() u: PayloadAccess,
    @Req() r: Request,
  ) {
    return this.servicio.crear(datos, actorDe(u, r));
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Actualiza un grupo' })
  actualizar(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() datos: ActualizarGrupoDto,
    @UsuarioActual() u: PayloadAccess,
    @Req() r: Request,
  ) {
    return this.servicio.actualizar(id, datos, actorDe(u, r));
  }

  @Get(':id/impacto-eliminacion')
  @ApiOperation({
    summary:
      'Estudiantes inscritos y presencia en el horario vigente, para avisar antes de eliminar',
  })
  impactoEliminacion(@Param('id', ParseUUIDPipe) id: string) {
    return this.servicio.impactoEliminacion(id);
  }

  @Post(':id/regenerar-codigo')
  @ApiOperation({
    summary: 'Genera un código de acceso nuevo; el anterior deja de servir',
  })
  regenerarCodigo(
    @Param('id', ParseUUIDPipe) id: string,
    @UsuarioActual() u: PayloadAccess,
    @Req() r: Request,
  ) {
    return this.servicio.regenerarCodigo(id, actorDe(u, r));
  }

  @Delete(':id')
  @ApiOperation({
    summary:
      'Elimina un grupo y sus inscripciones; las cuentas y las evaluaciones se conservan',
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiConflictResponse({ description: 'El grupo está en uso.' })
  async eliminar(
    @Param('id', ParseUUIDPipe) id: string,
    @UsuarioActual() u: PayloadAccess,
    @Req() r: Request,
  ) {
    await this.servicio.eliminar(id, actorDe(u, r));
  }
}
