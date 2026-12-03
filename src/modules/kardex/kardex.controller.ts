import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
  Query,
} from '@nestjs/common';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { CrudController } from '../../common/crud/crud.controller';
import { buildCrudRequestDtos } from '../../common/dto/crud-request.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { shouldIncludeAnnulledRecords } from '../../common/http/annulled-records.util';
import { getSucursalScopeId } from '../../common/http/sucursal-scope.util';
import {
  canRoleSetIncomeUnitCost,
  canRoleSaveUnpricedIncome,
  canRoleViewMaterialCosts,
} from '../../common/interceptors/material-cost-visibility.interceptor';
import { Kardex } from '../entities/kardex.entity';
import { KardexService } from './kardex.service';

const { CreateDto: CreateKardexDto, UpdateDto: UpdateKardexDto } =
  buildCrudRequestDtos(Kardex);

function getRequestActor(req?: any) {
  return String(
    req?.headers?.['x-user-display-name'] ||
      req?.headers?.['x-user-name'] ||
      req?.user?.nameSurname ||
      req?.user?.nameUser ||
      req?.user?.username ||
      'SYSTEM',
  ).trim();
}

@ApiTags('kardex')
@Controller('kardex')
export class KardexController extends CrudController<Kardex> {
  constructor(protected readonly service: KardexService) {
    super(service);
  }

  @Get()
  @ApiOperation({ summary: 'Listar movimientos de kardex con alcance por sucursal' })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  @ApiQuery({ name: 'search', required: false, type: String })
  findAll(@Query() query: PaginationQueryDto, @Req() req?: any) {
    return this.service.findAllPaginated(
      query.page,
      query.limit,
      query.search,
      getSucursalScopeId(req),
      shouldIncludeAnnulledRecords(req, query.include_annulled),
    );
  }

  @Get('precios-ingreso')
  @ApiOperation({ summary: 'Consultar el precio sugerido para un ingreso de bodega' })
  @ApiQuery({ name: 'producto_id', required: true, type: String })
  @ApiQuery({ name: 'bodega_id', required: true, type: String })
  @ApiQuery({ name: 'fecha', required: false, type: String })
  async getIncomePriceReference(
    @Query('producto_id', new ParseUUIDPipe()) productoId: string,
    @Query('bodega_id', new ParseUUIDPipe()) bodegaId: string,
    @Query('fecha') fecha?: string,
    @Req() req?: any,
  ) {
    if (!canRoleSetIncomeUnitCost(req?.headers?.['x-role-name'])) {
      throw new ForbiddenException('No puedes consultar precios para ingresos de bodega.');
    }
    return {
      data: await this.service.getIncomePriceReference(
        productoId, bodegaId, fecha, getSucursalScopeId(req),
      ),
    };
  }

  @Get('rotacion-inventario')
  @ApiOperation({ summary: 'Indicadores de rotación de materiales por bodega' })
  @ApiQuery({ name: 'desde', required: false, type: String, example: '2026-11-01' })
  @ApiQuery({ name: 'hasta', required: false, type: String, example: '2026-11-30' })
  @ApiQuery({ name: 'detalle', required: false, type: Boolean })
  async getInventoryRotation(
    @Req() req: any,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
    @Query('detalle') detalle?: string,
  ) {
    return {
      data: await this.service.getInventoryRotation(
        desde, hasta, getSucursalScopeId(req), detalle === 'true',
      ),
    };
  }

  @Get('resumen-material')
  @ApiOperation({
    summary: 'Obtener resumen de kardex agrupado por material y rango de fechas',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  @ApiQuery({ name: 'desde', required: false, type: String, example: '2026-04-01' })
  @ApiQuery({ name: 'hasta', required: false, type: String, example: '2026-04-15' })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'bodega_id', required: false, type: String })
  @ApiQuery({ name: 'producto_id', required: false, type: String })
  @ApiQuery({ name: 'linea_id', required: false, type: String })
  @ApiQuery({ name: 'categoria_id', required: false, type: String })
  @ApiQuery({
    name: 'equipment_id',
    required: false,
    type: String,
    description:
      'Limita el kardex a los movimientos originados por ordenes de trabajo del equipo indicado.',
  })
  @ApiQuery({ name: 'tipo_movimiento', required: false, type: String, example: 'INGRESO' })
  async getMaterialSummary(
    @Query() query: PaginationQueryDto,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
    @Query('search') search?: string,
    @Query('bodega_id') bodegaId?: string,
    @Query('producto_id') productoId?: string,
    @Query('linea_id') lineaId?: string,
    @Query('categoria_id') categoriaId?: string,
    @Query('equipment_id') equipmentId?: string,
    @Query('tipo_movimiento') tipoMovimiento?: string,
    @Req() req?: any,
  ) {
    const summary = await this.service.getMaterialSummary(
      {
        desde,
        hasta,
        search,
        bodega_id: bodegaId,
        producto_id: productoId,
        linea_id: lineaId,
        categoria_id: categoriaId,
        equipment_id: equipmentId,
        tipo_movimiento: tipoMovimiento,
        page: query.page,
        limit: query.limit,
        include_annulled: shouldIncludeAnnulledRecords(
          req,
          query.include_annulled,
        ),
      },
      getSucursalScopeId(req),
    );
    return {
      message: 'Resumen de kardex obtenido correctamente.',
      data: summary,
    };
  }

  @Get('resumen-material/:productoId/detalle')
  @ApiOperation({
    summary: 'Obtener movimientos de kardex por material y rango de fechas',
  })
  @ApiParam({
    name: 'productoId',
    type: String,
    description: 'UUID del material a consultar',
  })
  @ApiQuery({ name: 'desde', required: false, type: String, example: '2026-04-01' })
  @ApiQuery({ name: 'hasta', required: false, type: String, example: '2026-04-15' })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'bodega_id', required: false, type: String })
  @ApiQuery({ name: 'equipment_id', required: false, type: String })
  @ApiQuery({ name: 'tipo_movimiento', required: false, type: String, example: 'INGRESO' })
  async getMaterialMovements(
    @Param('productoId') productoId: string,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
    @Query('search') search?: string,
    @Query('bodega_id') bodegaId?: string,
    @Query('equipment_id') equipmentId?: string,
    @Query('tipo_movimiento') tipoMovimiento?: string,
    @Query('include_annulled') includeAnnulled?: string,
    @Req() req?: any,
  ) {
    return {
      message: 'Detalle de kardex por material obtenido correctamente.',
      data: await this.service.getMaterialMovements(
        productoId,
        {
          desde,
          hasta,
          search,
          bodega_id: bodegaId,
          equipment_id: equipmentId,
          tipo_movimiento: tipoMovimiento,
          include_annulled: shouldIncludeAnnulledRecords(
            req,
            includeAnnulled,
          ),
        },
        getSucursalScopeId(req),
      ),
    };
  }

  @Get('documentos/lista')
  @ApiOperation({
    summary: 'Listar documentos de ingreso y egreso de bodega con detalle',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 10 })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({
    name: 'tipo_movimiento',
    required: false,
    type: String,
    example: 'INGRESO',
  })
  @ApiQuery({ name: 'desde', required: false, type: String })
  @ApiQuery({ name: 'hasta', required: false, type: String })
  @ApiQuery({ name: 'bodega_id', required: false, type: String })
  @ApiQuery({ name: 'producto_id', required: false, type: String })
  @ApiQuery({ name: 'equipo_tipo_id', required: false, type: String })
  @ApiQuery({ name: 'equipment_id', required: false, type: String })
  @ApiQuery({
    name: 'origen',
    required: false,
    type: String,
    description:
      'MANUAL, ORDEN_COMPRA, TRANSFERENCIA_BODEGA u ORDEN_TRABAJO: de donde nace el documento.',
  })
  async getMovementDocuments(
    @Query() query: PaginationQueryDto,
    @Query('tipo_movimiento') tipoMovimiento?: string,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
    @Query('bodega_id') bodegaId?: string,
    @Query('producto_id') productoId?: string,
    @Query('equipo_tipo_id') equipoTipoId?: string,
    @Query('equipment_id') equipmentId?: string,
    @Query('origen') origen?: string,
    @Req() req?: any,
  ) {
    return {
      message: 'Documentos de bodega obtenidos correctamente.',
      data: await this.service.getMovementDocuments(
        query.page,
        query.limit,
        query.search,
        tipoMovimiento,
        getSucursalScopeId(req),
        shouldIncludeAnnulledRecords(req, query.include_annulled),
        {
          desde,
          hasta,
          bodega_id: bodegaId,
          producto_id: productoId,
          equipo_tipo_id: equipoTipoId,
          equipment_id: equipmentId,
          origen,
        },
      ),
    };
  }

  @Get('documentos/:id')
  @ApiOperation({
    summary: 'Obtener un documento de ingreso o egreso de bodega por ID',
  })
  @ApiParam({
    name: 'id',
    type: String,
    description: 'UUID del documento de bodega',
  })
  async getMovementDocument(
    @Param('id') id: string,
    @Query('include_annulled') includeAnnulled?: string,
    @Req() req?: any,
  ) {
    return {
      message: 'Documento de bodega obtenido correctamente.',
      data: await this.service.getMovementDocument(
        id,
        getSucursalScopeId(req),
        shouldIncludeAnnulledRecords(req, includeAnnulled),
      ),
    };
  }

  @Post('documentos')
  @ApiOperation({
    summary: 'Crear documento de ingreso o egreso de bodega con cabecera y detalle',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['tipo_movimiento', 'bodega_id', 'detalles'],
      properties: {
        tipo_movimiento: { type: 'string', example: 'INGRESO' },
        fecha_movimiento: { type: 'string', example: '2026-04-16' },
        bodega_id: { type: 'string', format: 'uuid' },
        referencia: { type: 'string', nullable: true },
        observacion: { type: 'string', nullable: true },
        created_by: { type: 'string', nullable: true },
        updated_by: { type: 'string', nullable: true },
        detalles: {
          type: 'array',
          items: {
            type: 'object',
            required: ['producto_id', 'cantidad'],
            properties: {
              producto_id: { type: 'string', format: 'uuid' },
              cantidad: { type: 'number', example: 3 },
              condicion_material: {
                type: 'string',
                enum: ['NUEVO', 'USADO'],
                nullable: true,
                description:
                  'Condicion del stock. En ingresos, si se omite se usa NUEVO. En egresos con stock usado habilitado debe indicarse.',
              },
              costo_unitario: {
                type: 'number',
                nullable: true,
                description:
                  'Precio del ingreso. Si se omite, se usa el promedio o último costo del material, luego la última IB u OC válida y finalmente el costo de la bodega. Solo Bodega puede guardar sin precio cuando no existe ninguna referencia.',
              },
              descuento: {
                type: 'number',
                nullable: true,
                description:
                  'Importe de descuento de la linea. Mismas reglas de permiso que costo_unitario; si viene junto a porcentaje_descuento manda el importe. Nunca puede pasarse del bruto de la linea.',
              },
              porcentaje_descuento: {
                type: 'number',
                nullable: true,
                description:
                  'Descuento en porcentaje (0 a 100), para no calcular el importe a mano. Solo se usa cuando no viene descuento.',
              },
              iva_porcentaje: {
                type: 'number',
                nullable: true,
                description:
                  'IVA de la linea en porcentaje (0 a 100). Se calcula sobre el neto de descuento y NO entra al costo del inventario: es credito tributario, no lo que costo el material.',
              },
              observacion: { type: 'string', nullable: true },
            },
          },
        },
      },
    },
  })
  async createMovementDocument(
    @Body() payload: Record<string, unknown>,
    @Req() req?: any,
  ) {
    return {
      message: 'Documento de bodega registrado correctamente.',
      data: await this.service.createMovementDocument(payload, {
        // El precio de entrada lo fija quien recibe la mercaderia (bodega) o
        // quien corrige una entrada mal costeada (administracion y gerencia);
        // el servicio necesita saber quien pide para no aceptarlo de
        // cualquiera.
        canSetUnitCost: canRoleSetIncomeUnitCost(
          req?.headers?.['x-role-name'],
        ),
        allowUnpricedIncome: canRoleSaveUnpricedIncome(req?.headers?.['x-role-name']),
      }),
    };
  }

  @Get('fifo/estado')
  @ApiOperation({
    summary:
      'Estado del costeo FIFO: fecha de corte, meses cerrados y materiales en cola',
  })
  async getFifoStatus(@Req() req?: any) {
    if (!canRoleViewMaterialCosts(req?.headers?.['x-role-name'])) {
      throw new ForbiddenException(
        'Solo Administracion, Super Administracion o Gerencia pueden consultar el costeo FIFO.',
      );
    }
    return { data: await this.service.getFifoStatus() };
  }

  @Post('fifo/cierres')
  @ApiOperation({
    summary:
      'Cierra un mes de inventario (AAAA-MM): ya no se aceptan movimientos con fecha dentro de el',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['periodo'],
      properties: { periodo: { type: 'string', example: '2026-09' } },
    },
  })
  async closeFifoMonth(@Body() body: { periodo?: string }, @Req() req?: any) {
    if (!canRoleViewMaterialCosts(req?.headers?.['x-role-name'])) {
      throw new ForbiddenException(
        'Solo Administracion, Super Administracion o Gerencia pueden cerrar un mes de inventario.',
      );
    }
    return {
      message: 'Mes de inventario cerrado correctamente.',
      data: await this.service.closeFifoMonth(
        String(body?.periodo ?? ''),
        getRequestActor(req),
      ),
    };
  }

  @Patch('documentos/:id/anular')
  @ApiOperation({ summary: 'Anular un documento manual de Kardex y revertir su stock' })
  async annulMovementDocument(@Param('id') id: string, @Req() req?: any) {
    return {
      message: 'Documento manual de Kardex anulado correctamente.',
      data: await this.service.annulMovementDocument(
        id,
        getRequestActor(req),
        getSucursalScopeId(req),
      ),
    };
  }

  @Post()
  @ApiOperation({ summary: 'Crear registro' })
  @ApiBody({
    type: CreateKardexDto,
    description: 'Body con los campos permitidos para crear el recurso',
  })
  @ApiResponse({ status: 201, description: 'Registro creado correctamente' })
  create(@Body() payload: Record<string, unknown>) {
    return super.create(payload);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Actualizar registro por ID' })
  @ApiParam({ name: 'id', type: String, description: 'UUID del recurso' })
  @ApiBody({
    type: UpdateKardexDto,
    description: 'Body parcial con los campos permitidos para actualizar',
  })
  @ApiResponse({
    status: 200,
    description: 'Registro actualizado correctamente',
  })
  @ApiResponse({ status: 404, description: 'Registro no encontrado' })
  update(@Param('id') id: string, @Body() payload: Record<string, unknown>) {
    return super.update(id, payload);
  }

  @Post('movimiento-manual')
  @ApiOperation({
    summary: 'Registrar ingreso o salida manual y generar stock/kardex',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['tipo_movimiento', 'bodega_id', 'producto_id', 'cantidad'],
      properties: {
        tipo_movimiento: { type: 'string', example: 'INGRESO' },
        bodega_id: { type: 'string', format: 'uuid' },
        producto_id: { type: 'string', format: 'uuid' },
        cantidad: { type: 'number', example: 5 },
        condicion_material: {
          type: 'string',
          enum: ['NUEVO', 'USADO'],
          nullable: true,
        },
        observacion: { type: 'string', nullable: true },
        created_by: { type: 'string', nullable: true },
        updated_by: { type: 'string', nullable: true },
      },
    },
  })
  registerManualMovement(@Body() payload: Record<string, unknown>) {
    return this.service.registerManualMovement(payload);
  }

  @Post('import/upload')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({
    summary: 'Importar inventario desde CSV/Excel y ajustar stock por diferencia',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: { type: 'string', format: 'binary' },
        requested_by: { type: 'string' },
      },
    },
  })
  async uploadInventoryWorkbook(
    @UploadedFile() file?: {
      buffer?: Buffer;
      originalname?: string;
      mimetype?: string;
    },
    @Body('requested_by') requestedBy?: string,
    @Req() req?: any,
  ) {
    if (!canRoleViewMaterialCosts(req?.headers?.['x-role-name'])) {
      throw new ForbiddenException(
        'Solo gerencia general y administradores pueden cargar inventario valorizado.',
      );
    }
    if (!file?.buffer?.length) {
      throw new BadRequestException(
        'Debes adjuntar un archivo CSV o Excel válido.',
      );
    }

    const job = await this.service.startInventoryImport(file, {
      requestedBy,
    });

    return {
      message:
        'Carga de inventario recibida. El procesamiento continúa en segundo plano.',
      data: job,
    };
  }

  @Get('import/active/summary')
  @ApiOperation({
    summary: 'Consultar si existe una carga masiva de inventario en proceso',
  })
  getActiveInventoryImportSummary() {
    return {
      message: 'Estado global de cargas obtenido correctamente.',
      data: this.service.getActiveInventoryImportSummary(),
    };
  }

  @Get('import/:jobId')
  @ApiOperation({
    summary: 'Consultar el estado de una carga masiva de inventario',
  })
  @ApiParam({
    name: 'jobId',
    type: String,
    description: 'Identificador del job de importación',
  })
  getInventoryImportJob(@Param('jobId') jobId: string) {
    return {
      message: 'Estado de la carga obtenido correctamente.',
      data: this.service.getInventoryImportJob(jobId),
    };
  }

  @Post('import/template')
  @ApiOperation({ summary: 'Descargar formato de Excel para carga de inventario' })
  async downloadTemplate(@Req() req: any, @Res() res: Response) {
    if (!canRoleViewMaterialCosts(req?.headers?.['x-role-name'])) {
      throw new ForbiddenException(
        'Solo gerencia general y administradores pueden descargar el formato valorizado.',
      );
    }
    const buffer = this.service.getImportTemplateBuffer();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="FORMATO_CARGA_MASIVA_INVENTARIO.xlsx"',
    );
    res.send(buffer);
  }
}
