import { jobsEnabled, whenActive } from '../../deployment';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { CrudService } from '../../common/crud/crud.service';
import {
  ANNULLED_STATES,
  buildAnnulmentInfo,
  isAnnulledState,
} from '../../common/http/annulled-records.util';
import { FifoCostEngine } from '../../common/pricing/fifo-cost.engine';
import { MaterialPriceTimeline } from '../../common/pricing/material-price-history.util';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import {
  Brackets,
  DataSource,
  EntityManager,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import * as XLSX from 'xlsx';
import { Kardex } from '../entities/kardex.entity';
import { StockBodega } from '../entities/stock-bodega.entity';
import { MovimientoInventario } from '../entities/movimiento-inventario.entity';
import { MovimientoInventarioDet } from '../entities/movimiento-inventario-det.entity';
import { Producto } from '../entities/producto.entity';
import { Bodega } from '../entities/bodega.entity';
import { Sucursal } from '../entities/sucursal.entity';
import { Linea } from '../entities/linea.entity';
import { Categoria } from '../entities/categoria.entity';
import { Marca } from '../entities/marca.entity';
import { UnidadMedida } from '../entities/unidad-medida.entity';
import { OrdenCompra } from '../entities/orden-compra.entity';
import { TransferenciaBodega } from '../entities/transferencia-bodega.entity';
import { TransferenciaBodegaDet } from '../entities/transferencia-bodega-det.entity';
import { getPendingTransferStock } from '../../common/utils/transfer-pending-stock.util';
import { HIGH_ROTATION, inventoryRotationSql, MEDIUM_ROTATION } from './inventory-rotation';

type MovementType = 'INGRESO' | 'SALIDA';

type KardexWarehouseBalance = {
  bodega_id: string;
  bodega: string;
  es_chatarra: boolean;
  stock_inicial: number;
  entradas: number;
  salidas: number;
  stock_final: number;
};

/** De donde nace un documento de bodega. Ver `normalizeMovementOrigin`. */
type MovementOrigin =
  | 'MANUAL'
  | 'ORDEN_COMPRA'
  | 'TRANSFERENCIA_BODEGA'
  | 'ORDEN_TRABAJO';

export type MovementDocumentFilters = {
  desde?: string | null;
  hasta?: string | null;
  bodega_id?: string | null;
  producto_id?: string | null;
  equipo_tipo_id?: string | null;
  equipment_id?: string | null;
  origen?: string | null;
};

type ManualMovementPayload = {
  tipo_movimiento?: string;
  bodega_id?: string;
  producto_id?: string;
  cantidad?: string | number;
  condicion_material?: string | null;
  observacion?: string | null;
  created_by?: string | null;
  updated_by?: string | null;
};

/**
 * Orden que pone el ingreso antes de la salida cuando comparten instante.
 * Ascendente = ingreso primero (cronologico); descendente = salida primero,
 * que es como se lee una lista del mas reciente al mas antiguo.
 */
const KARDEX_ENTRY_FIRST_ORDER =
  "CASE WHEN UPPER(TRIM(COALESCE(kardex.tipo_movimiento, ''))) = 'INGRESO' THEN 0 ELSE 1 END";

// Los ingresos de apertura de CPT se cargaron antes de dar de baja la BOD-003 duplicada.
const CPT_WAREHOUSE_HISTORY = {
  archived: '6fc9e230-af5e-423c-90e1-617f27eba4ff',
  active: '6c451936-73d4-4d35-9ee4-0f1b70c0ade5',
};
const MATERIAL_REPORT_WAREHOUSE_ID = 'COALESCE(bodega.id, kardex.bodega_id)';

type MovementDocumentDetailPayload = {
  producto_id?: string;
  cantidad?: string | number;
  condicion_material?: string | null;
  /** Precio de entrada tecleado por bodega. Solo se honra en INGRESO. */
  costo_unitario?: string | number | null;
  /** Importe de descuento de la linea. Manda sobre el porcentaje. */
  descuento?: string | number | null;
  /** Descuento en porcentaje, para no obligar a calcular el importe a mano. */
  porcentaje_descuento?: string | number | null;
  /** IVA de la linea en porcentaje. No entra al costo del inventario. */
  iva_porcentaje?: string | number | null;
  observacion?: string | null;
};

/** Desglose economico de una linea, con el mismo orden que una orden de compra. */
type MovementLineAmounts = {
  costoUnitarioBruto: number;
  descuento: number;
  porcentajeDescuento: number;
  /** Costo de la mercaderia, neto de descuento y SIN IVA. */
  subtotal: number;
  costoUnitarioNeto: number;
  ivaPorcentaje: number;
  iva: number;
  /** Lo que se paga por la linea: subtotal + IVA. */
  total: number;
};

type MovementDocumentPayload = {
  tipo_movimiento?: string;
  fecha_movimiento?: string | Date | null;
  bodega_id?: string;
  referencia?: string | null;
  observacion?: string | null;
  created_by?: string | null;
  updated_by?: string | null;
  detalles?: MovementDocumentDetailPayload[];
};

type ImportInventorySummary = {
  procesados: number;
  omitidos: number;
  creados: number;
  actualizados: number;
  ingresos: number;
  salidas: number;
  errores: string[];
  stock_ids?: string[];
};

type InventoryImportProgress = {
  currentIndex: number;
  totalRows: number;
  currentStep: string;
};

type InventoryImportResult = ImportInventorySummary & {
  hoja: string;
  total_filas: number;
};

type InventoryImportJobStatus =
  | 'QUEUED'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'FAILED';

type InventoryImportJobState = {
  id: string;
  status: InventoryImportJobStatus;
  progress: number;
  source_file_name: string | null;
  stored_file_name: string | null;
  requested_by: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  current_step: string | null;
  current_index: number;
  total_rows: number;
  summary: InventoryImportResult | null;
  error_message: string | null;
};

@Injectable()
export class KardexService
  extends CrudService<Kardex>
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(KardexService.name);
  private readonly closedWorkOrderStatuses = [
    'CANCELLED',
    'CANCELED',
    'ANULADA',
    'ANULADO',
    'VOID',
    'VOIDED',
    'CLOSED',
    'CERRADA',
    'CERRADO',
    'DONE',
    'COMPLETED',
  ];
  private readonly importJobs = new Map<string, InventoryImportJobState>();
  private readonly importRoot: string;
  private readonly visibleProductJoinCondition = [
    'producto.id = kardex.producto_id',
    'producto.is_deleted = false',
    "NULLIF(BTRIM(producto.codigo), '') IS NOT NULL",
    "NULLIF(BTRIM(producto.nombre), '') IS NOT NULL",
  ].join(' AND ');

  constructor(
    @InjectRepository(Kardex)
    repository: Repository<Kardex>,
    @InjectRepository(StockBodega)
    private readonly stockRepo: Repository<StockBodega>,
    @InjectRepository(MovimientoInventario)
    private readonly movimientoRepo: Repository<MovimientoInventario>,
    @InjectRepository(MovimientoInventarioDet)
    private readonly movimientoDetRepo: Repository<MovimientoInventarioDet>,
    @InjectRepository(Producto)
    private readonly productoRepo: Repository<Producto>,
    @InjectRepository(Bodega)
    private readonly bodegaRepo: Repository<Bodega>,
    @InjectRepository(Sucursal)
    private readonly sucursalRepo: Repository<Sucursal>,
    @InjectRepository(Linea)
    private readonly lineaRepo: Repository<Linea>,
    @InjectRepository(Categoria)
    private readonly categoriaRepo: Repository<Categoria>,
    @InjectRepository(UnidadMedida)
    private readonly unidadRepo: Repository<UnidadMedida>,
    private readonly configService: ConfigService,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {
    super(repository);
    const configuredImportRoot = String(
      this.configService.get('INVENTORY_IMPORT_DIR') || '',
    ).trim();
    this.importRoot =
      configuredImportRoot ||
      join(process.cwd(), 'storage', 'inventory-imports');
  }

  private fifoSweepTimer: NodeJS.Timeout | null = null;
  private fifoMismatchTimer: NodeJS.Timeout | null = null;
  private fifoMismatchFirstRun: NodeJS.Timeout | null = null;
  private fifoSweepRunning = false;

  private mismatchJobs = 0;

  onModuleInit() {
    return whenActive(() => this.startTimers(), () => this.fifoSweepRunning || this.mismatchJobs > 0);
  }

  private runMismatchJob() {
    if (!jobsEnabled()) return;
    this.mismatchJobs++;
    void this.detectFifoMismatches().finally(() => this.mismatchJobs--);
  }

  private startTimers() {
    // Quien escribe kardex costea en su propia transaccion; este barrido
    // recoge lo que quedo en cola por otro camino (un script SQL, el codigo
    // viejo durante un despliegue) o por un error que ya se corrigio.
    if (process.env.NODE_ENV === 'test') return;
    this.fifoSweepTimer = setInterval(() => {
      if (jobsEnabled()) void this.sweepFifoQueue();
    }, 60_000);
    this.fifoSweepTimer.unref?.();
    // Y cada hora (y poco despues de arrancar, porque el arranque ajusta el
    // stock por SQL) busca stock que cambio sin kardex.
    this.fifoMismatchFirstRun = setTimeout(() => {
      this.runMismatchJob();
    }, 120_000);
    this.fifoMismatchFirstRun.unref?.();
    this.fifoMismatchTimer = setInterval(() => {
      this.runMismatchJob();
    }, 3_600_000);
    this.fifoMismatchTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.fifoSweepTimer) clearInterval(this.fifoSweepTimer);
    if (this.fifoMismatchTimer) clearInterval(this.fifoMismatchTimer);
    if (this.fifoMismatchFirstRun) clearTimeout(this.fifoMismatchFirstRun);
    this.fifoSweepTimer = null;
    this.fifoMismatchTimer = null;
    this.fifoMismatchFirstRun = null;
  }

  async detectFifoMismatches() {
    try {
      const encolados = await FifoCostEngine.enqueueStockMismatches(this.dataSource);
      if (encolados > 0) {
        this.logger.warn(
          `FIFO: ${encolados} material(es) con stock distinto de sus capas; quedan en cola para revisar.`,
        );
      }
      return encolados;
    } catch (error: any) {
      this.logger.error(`FIFO: no se pudo revisar el cuadre de capas: ${error?.message}`);
      return 0;
    }
  }

  /**
   * Costea lo que quedo en cola, un par por transaccion para no retener mas
   * de una fila de stock a la vez. Lo que un par arrastra a otros vuelve a la
   * cola y se recoge en la siguiente vuelta del mismo barrido.
   */
  async sweepFifoQueue(limite = 500) {
    if (this.fifoSweepRunning) return { pares: 0, errores: 0 };
    this.fifoSweepRunning = true;
    let pares = 0;
    let errores = 0;
    const fallidos = new Set<string>();
    try {
      while (pares + errores < limite) {
        const pending = (
          await FifoCostEngine.listCommittedPending(this.dataSource, 50)
        ).filter((pair) => !fallidos.has(`${pair.bodegaId}:${pair.productoId}`));
        if (!pending.length) break;
        for (const pair of pending) {
          try {
            const result = await this.dataSource.transaction((manager) =>
              FifoCostEngine.syncPair(manager, pair),
            );
            pares += 1;
            for (const warning of result.descuadres) {
              this.logger.warn(`FIFO: revisar ${warning}`);
            }
          } catch (error: any) {
            errores += 1;
            fallidos.add(`${pair.bodegaId}:${pair.productoId}`);
            const message = error?.message ?? String(error);
            this.logger.error(
              `FIFO: no se pudo costear ${pair.bodegaId}/${pair.productoId}: ${message}`,
            );
            await FifoCostEngine.markError(this.dataSource, pair, message).catch(
              () => undefined,
            );
          }
        }
      }
    } catch (error: any) {
      this.logger.error(`FIFO: fallo el barrido de la cola: ${error?.message}`);
    } finally {
      this.fifoSweepRunning = false;
    }
    return { pares, errores };
  }

  async getFifoStatus() {
    return FifoCostEngine.listCierres(this.dataSource);
  }

  async closeFifoMonth(periodo: string, userName: string) {
    // El mes se congela con todo costeado: primero se vacia la cola.
    await this.sweepFifoQueue(5000);
    return this.dataSource.transaction((manager) =>
      FifoCostEngine.closeMonth(manager, periodo, userName),
    );
  }

  private isKardexPurgeSuperAdministratorRoleName(roleName?: string): boolean {
    const normalized = String(roleName || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim()
      .toUpperCase();
    return [
      'SUPER ADMINISTRADOR',
      'SUPERADMINISTRADOR',
      'SUPER_ADMINISTRADOR',
      'SUPER ADMIN',
    ].includes(normalized);
  }

  private assertCanPurgeKardex(roleName?: string) {
    if (this.isKardexPurgeSuperAdministratorRoleName(roleName)) return;
    throw new ForbiddenException(
      'Solo el Super Administrador puede ejecutar eliminacion real masiva.',
    );
  }

  async purgeAll(roleName?: string) {
    this.assertCanPurgeKardex(roleName);

    const details = await this.dataSource.transaction(async (manager) => {
      const transferDetailRefs = await manager
        .createQueryBuilder()
        .update(TransferenciaBodegaDet)
        .set({
          kardex_salida_id: null,
          kardex_ingreso_id: null,
          movimiento_salida_det_id: null,
          movimiento_ingreso_det_id: null,
        })
        .where(
          'kardex_salida_id IS NOT NULL OR kardex_ingreso_id IS NOT NULL OR movimiento_salida_det_id IS NOT NULL OR movimiento_ingreso_det_id IS NOT NULL',
        )
        .execute();

      const transferRefs = await manager
        .createQueryBuilder()
        .update(TransferenciaBodega)
        .set({
          movimiento_salida_id: null,
          movimiento_ingreso_id: null,
        })
        .where(
          'movimiento_salida_id IS NOT NULL OR movimiento_ingreso_id IS NOT NULL',
        )
        .execute();

      const kardexDeleted = await manager
        .createQueryBuilder()
        .delete()
        .from(Kardex)
        .execute();

      const movementDetailsDeleted = await manager
        .createQueryBuilder()
        .delete()
        .from(MovimientoInventarioDet)
        .execute();

      const movementsDeleted = await manager
        .createQueryBuilder()
        .delete()
        .from(MovimientoInventario)
        .execute();

      const stockReset = await manager
        .createQueryBuilder()
        .update(StockBodega)
        .set({
          stock_actual: '0.000000',
          stock_nuevo: '0.000000',
          stock_usado: '0.000000',
          stock_critico: '0.000000',
          stock_fisico: '0.000000',
          costo_promedio_bodega: '0.0000',
        })
        .where(
          'COALESCE(stock_actual, 0) <> 0 OR COALESCE(stock_nuevo, 0) <> 0 OR COALESCE(stock_usado, 0) <> 0 OR COALESCE(stock_critico, 0) <> 0 OR COALESCE(stock_fisico, 0) <> 0 OR COALESCE(costo_promedio_bodega, 0) <> 0',
        )
        .execute();

      return {
        transferencias_referencias_limpiadas: Number(
          transferRefs.affected || 0,
        ),
        transferencias_detalle_referencias_limpiadas: Number(
          transferDetailRefs.affected || 0,
        ),
        kardex: Number(kardexDeleted.affected || 0),
        movimientos_detalle: Number(movementDetailsDeleted.affected || 0),
        movimientos: Number(movementsDeleted.affected || 0),
        stock_reseteado: Number(stockReset.affected || 0),
      };
    });

    const affected =
      details.kardex + details.movimientos_detalle + details.movimientos;

    return {
      message: `Eliminacion real masiva de kardex ejecutada correctamente (${affected} registros de movimiento).`,
      affected,
      details,
    };
  }

  async findAllPaginated(
    page = 1,
    limit = 10,
    search?: string,
    sucursalId?: string | null,
    includeAnnulled = false,
  ) {
    const safePage = Number.isFinite(+page) && +page > 0 ? +page : 1;
    const safeLimit =
      Number.isFinite(+limit) && +limit > 0 ? Math.min(+limit, 1000) : 10;
    const normalizedSearch = String(search ?? '').trim();

    const qb = this.repository
      .createQueryBuilder('kardex')
      .leftJoin(
        Bodega,
        'bodega',
        'bodega.id = kardex.bodega_id AND bodega.is_deleted = false',
      )
      .innerJoin(Producto, 'producto', this.visibleProductJoinCondition);

    this.applyKardexRecordVisibility(qb, includeAnnulled);

    if (sucursalId) {
      qb.andWhere('bodega.sucursal_id = :sucursalId', { sucursalId });
    }

    if (normalizedSearch) {
      qb.andWhere(
        new Brackets((searchQb) => {
          searchQb
            .where('producto.nombre ILIKE :search', {
              search: `%${normalizedSearch}%`,
            })
            .orWhere('producto.codigo ILIKE :search', {
              search: `%${normalizedSearch}%`,
            })
            .orWhere('bodega.nombre ILIKE :search', {
              search: `%${normalizedSearch}%`,
            })
            .orWhere('bodega.codigo ILIKE :search', {
              search: `%${normalizedSearch}%`,
            })
            .orWhere('kardex.tipo_movimiento ILIKE :search', {
              search: `%${normalizedSearch}%`,
            })
            .orWhere("COALESCE(kardex.observacion, '') ILIKE :search", {
              search: `%${normalizedSearch}%`,
            });
        }),
      );
    }

    const [data, total] = await qb
      .orderBy('kardex.created_at', 'DESC')
      .addOrderBy('kardex.fecha', 'DESC')
      // Mismo criterio que el detalle por material: a igual instante, primero
      // el ingreso. Ver KARDEX_ENTRY_FIRST_ORDER.
      .addOrderBy(KARDEX_ENTRY_FIRST_ORDER, 'DESC')
      .addOrderBy('kardex.id', 'DESC')
      // offset/limit y no skip/take: con skip/take TypeORM arma una
      // subconsulta que no admite la expresion del orden y respondia 500. Las
      // uniones son a una sola bodega y un solo material, asi que no duplican
      // filas y la pagina sale igual.
      .offset((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .getManyAndCount();

    return {
      data,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  private createMaterialKardexQuery() {
    return this.repository
      .createQueryBuilder('kardex')
      .leftJoin(
        Bodega,
        'bodega_historica',
        `bodega_historica.id = kardex.bodega_id
          AND bodega_historica.id = :archivedCptWarehouse
          AND bodega_historica.is_deleted = true
          AND kardex.fecha < bodega_historica.deleted_at
          AND kardex.tipo_movimiento = 'INGRESO'
          AND kardex.fifo_origen = 'SALDO_INICIAL'`,
        { archivedCptWarehouse: CPT_WAREHOUSE_HISTORY.archived },
      )
      .leftJoin(
        Bodega,
        'bodega',
        `bodega.id = CASE WHEN bodega_historica.id IS NULL THEN kardex.bodega_id ELSE :activeCptWarehouse END
          AND bodega.is_deleted = false
          AND (bodega_historica.id IS NULL OR bodega.sucursal_id = bodega_historica.sucursal_id)`,
        { activeCptWarehouse: CPT_WAREHOUSE_HISTORY.active },
      );
  }

  async getMaterialSummary(
    params?: {
      desde?: string | null;
      hasta?: string | null;
      search?: string | null;
      bodega_id?: string | null;
      producto_id?: string | null;
      linea_id?: string | null;
      categoria_id?: string | null;
      equipment_id?: string | null;
      tipo_movimiento?: string | null;
      page?: number | null;
      limit?: number | null;
      include_annulled?: boolean;
    },
    sucursalId?: string | null,
  ) {
    const range = this.resolveSummaryRange(params?.desde, params?.hasta);
    const search = this.toText(params?.search);
    const warehouseId = this.toText(params?.bodega_id);
    const productId = this.toText(params?.producto_id);
    const lineId = this.toText(params?.linea_id);
    const categoryId = this.toText(params?.categoria_id);
    const safePage =
      Number.isFinite(Number(params?.page)) && Number(params?.page) > 0
        ? Number(params?.page)
        : 1;
    const safeLimit =
      Number.isFinite(Number(params?.limit)) && Number(params?.limit) > 0
        ? Math.min(Number(params?.limit), 1000)
        : 10;

    const baseQb = this.createMaterialKardexQuery()
      .innerJoin(Producto, 'producto', this.visibleProductJoinCondition)
      .leftJoin(
        Linea,
        'linea',
        'linea.id = producto.linea_id AND linea.is_deleted = false',
      )
      .leftJoin(
        Categoria,
        'categoria',
        'categoria.id = producto.categoria_id AND categoria.is_deleted = false',
      )
      .leftJoin(
        UnidadMedida,
        'unidad',
        'unidad.id = producto.unidad_medida_id AND unidad.is_deleted = false',
      )
      .leftJoin(
        MovimientoInventario,
        'movimiento',
        'movimiento.id = kardex.movimiento_id AND movimiento.is_deleted = false',
      )
      .leftJoin(
        TransferenciaBodegaDet,
        'transfer_det',
        '(transfer_det.kardex_ingreso_id = kardex.id OR transfer_det.kardex_salida_id = kardex.id) AND transfer_det.is_deleted = false',
      )
      .leftJoin(
        TransferenciaBodega,
        'transferencia',
        'transferencia.id = transfer_det.transferencia_bodega_id AND transferencia.is_deleted = false',
      )
      .where('kardex.fecha BETWEEN :fromDate AND :toDate', {
        fromDate: range.from,
        toDate: range.to,
      });

    this.applyKardexRecordVisibility(
      baseQb,
      params?.include_annulled === true,
    );

    if (sucursalId) {
      baseQb.andWhere('bodega.sucursal_id = :sucursalId', { sucursalId });
    }

    if (warehouseId) {
      baseQb.andWhere(`${MATERIAL_REPORT_WAREHOUSE_ID} = :warehouseId`, { warehouseId });
    }
    if (productId) {
      baseQb.andWhere('kardex.producto_id = :productId', { productId });
    }
    if (lineId) {
      baseQb.andWhere('producto.linea_id = :lineId', { lineId });
    }
    if (categoryId) {
      baseQb.andWhere('producto.categoria_id = :categoryId', { categoryId });
    }
    this.applyEquipmentWorkOrderFilter(baseQb, params?.equipment_id);

    const normalizedType = this.normalizeMovementType(params?.tipo_movimiento);
    if (normalizedType) {
      baseQb.andWhere('kardex.tipo_movimiento = :normalizedType', {
        normalizedType,
      });
    }

    this.applyMaterialSearchFilter(baseQb, search);

    const totalsRow = await baseQb
      .clone()
      .select('COUNT(DISTINCT kardex.producto_id)', 'materiales')
      .addSelect('COUNT(kardex.id)', 'movimientos')
      .addSelect(
        'COALESCE(SUM(CASE WHEN kardex.is_deleted = false THEN kardex.entrada_cantidad ELSE 0 END), 0)',
        'entradas',
      )
      .addSelect(
        'COALESCE(SUM(CASE WHEN kardex.is_deleted = false THEN kardex.salida_cantidad ELSE 0 END), 0)',
        'salidas',
      )
      .getRawOne<Record<string, unknown>>();

    // Los importes no se suman en SQL: cada movimiento se valoriza con el
    // precio que regia en SU fecha, y ese precio vive en la linea de tiempo
    // de compras e ingresos, no en la fila del kardex.
    const valuation = await this.valueKardexMovements(baseQb.clone());

    const groupedQb = baseQb
      .clone()
      .select([
        'kardex.producto_id AS producto_id',
        'producto.codigo AS producto_codigo',
        'producto.nombre AS producto_nombre',
        'producto.descripcion AS producto_descripcion',
        'linea.codigo AS linea_codigo',
        'linea.nombre AS linea_nombre',
        'categoria.nombre AS categoria_nombre',
        'unidad.nombre AS unidad_nombre',
        'COALESCE(SUM(CASE WHEN kardex.is_deleted = false THEN kardex.entrada_cantidad ELSE 0 END), 0) AS entradas',
        'COALESCE(SUM(CASE WHEN kardex.is_deleted = false THEN kardex.salida_cantidad ELSE 0 END), 0) AS salidas',
        'COUNT(kardex.id) AS movimientos_count',
      ])
      .groupBy('kardex.producto_id')
      .addGroupBy('producto.codigo')
      .addGroupBy('producto.nombre')
      .addGroupBy('producto.descripcion')
      .addGroupBy('linea.codigo')
      .addGroupBy('linea.nombre')
      .addGroupBy('categoria.nombre')
      .addGroupBy('unidad.nombre')
      .orderBy("COALESCE(producto.nombre, '')", 'ASC')
      .addOrderBy("COALESCE(producto.codigo, '')", 'ASC');

    const totalGroupsRaw = await this.dataSource
      .createQueryBuilder()
      .select('COUNT(1)', 'total')
      .from(`(${groupedQb.getQuery()})`, 'material_summary')
      .setParameters(groupedQb.getParameters())
      .getRawOne<Record<string, unknown>>();

    const totalGroups = this.toNumber(totalGroupsRaw?.total, 0);
    const totalPages = Math.max(1, Math.ceil(totalGroups / safeLimit));

    const rows = await groupedQb
      .offset((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .getRawMany<Record<string, unknown>>();

    const totalEntradas = this.toNumber(totalsRow?.entradas, 0);
    const totalSalidas = this.toNumber(totalsRow?.salidas, 0);
    const totalMovimientos = this.toNumber(totalsRow?.movimientos, 0);
    const totalMateriales = this.toNumber(totalsRow?.materiales, 0);
    const totalCostoEntradas = valuation.totals.costoEntradas;
    const totalCostoSalidas = valuation.totals.costoSalidas;

    if (!rows.length) {
      return {
        range: {
          desde: this.formatDateOnly(range.from),
          hasta: this.formatDateOnly(range.to),
        },
        totals: {
          materiales: totalMateriales,
          movimientos: totalMovimientos,
          entradas: totalEntradas,
          salidas: totalSalidas,
          costo_entradas: totalCostoEntradas,
          costo_salidas: totalCostoSalidas,
          costo_total: totalCostoEntradas + totalCostoSalidas,
        },
        groups: [],
        pagination: {
          page: safePage,
          limit: safeLimit,
          total: totalGroups,
          totalPages,
        },
      };
    }

    const productIds = [
      ...new Set(
        rows.map((row) => this.toText(row.producto_id)).filter(Boolean),
      ),
    ];
    const [balancesByProduct, periodRows] = await Promise.all([
      this.getOpeningBalancesByWarehouse(productIds, range.from, sucursalId, warehouseId),
      baseQb.clone()
        .andWhere('kardex.producto_id IN (:...balanceProductIds)', { balanceProductIds: productIds })
        .select([
          'kardex.producto_id AS producto_id',
          `${MATERIAL_REPORT_WAREHOUSE_ID} AS bodega_id`,
          'bodega.codigo AS bodega_codigo',
          'bodega.nombre AS bodega_nombre',
          'bodega.es_chatarra AS bodega_es_chatarra',
          'COALESCE(SUM(CASE WHEN kardex.is_deleted = false THEN kardex.entrada_cantidad ELSE 0 END), 0) AS entradas',
          'COALESCE(SUM(CASE WHEN kardex.is_deleted = false THEN kardex.salida_cantidad ELSE 0 END), 0) AS salidas',
        ])
        .groupBy(`kardex.producto_id, ${MATERIAL_REPORT_WAREHOUSE_ID}, bodega.codigo, bodega.nombre, bodega.es_chatarra`)
        .getRawMany<Record<string, unknown>>(),
    ]);
    for (const row of periodRows) {
      const balance = this.getWarehouseBalance(balancesByProduct, row);
      balance.entradas = this.toNumber(row.entradas, 0);
      balance.salidas = this.toNumber(row.salidas, 0);
      balance.stock_final = Math.max(balance.stock_inicial + balance.entradas - balance.salidas, 0);
    }

    const groups = rows
      .map((row) => {
        const productoId = this.toText(row.producto_id);
        const entradas = this.toNumber(row.entradas, 0);
        const salidas = this.toNumber(row.salidas, 0);
        const saldosPorBodega = [...(balancesByProduct.get(productoId)?.values() ?? [])];
        const stockInicial = saldosPorBodega.reduce((total, bodega) => total + bodega.stock_inicial, 0);
        const movimientosCount = this.toNumber(row.movimientos_count, 0);
        const costeo = valuation.byProduct.get(productoId);

        return {
          producto_id: productoId,
          producto_codigo: this.toText(row.producto_codigo),
          producto_nombre: this.toText(row.producto_nombre),
          producto_descripcion: this.toText(row.producto_descripcion),
          linea_label: [
            this.toText(row.linea_codigo),
            this.toText(row.linea_nombre),
          ]
            .filter(Boolean)
            .join(' - '),
          categoria_label: this.toText(row.categoria_nombre),
          unidad_label: this.toText(row.unidad_nombre),
          stock_inicial: stockInicial,
          entradas,
          salidas,
          // El saldo del rango no puede quedar bajo cero: el stock inicial
          // ya sale del stock real de la bodega, no de un contador en cero.
          stock_final: saldosPorBodega.reduce((total, bodega) => total + bodega.stock_final, 0),
          saldos_por_bodega: saldosPorBodega,
          costo_unitario: costeo?.costoUnitario ?? 0,
          costo_entradas: costeo?.costoEntradas ?? 0,
          costo_salidas: costeo?.costoSalidas ?? 0,
          costo_total: (costeo?.costoEntradas ?? 0) + (costeo?.costoSalidas ?? 0),
          movimientos_count: movimientosCount,
        };
      })
      .sort((a, b) =>
        `${this.toText(a.producto_codigo)}|${this.toText(a.producto_nombre)}`.localeCompare(
          `${this.toText(b.producto_codigo)}|${this.toText(b.producto_nombre)}`,
        ),
      );

    return {
      range: {
        desde: this.formatDateOnly(range.from),
        hasta: this.formatDateOnly(range.to),
      },
      totals: {
        materiales: totalMateriales,
        movimientos: totalMovimientos,
        entradas: totalEntradas,
        salidas: totalSalidas,
        costo_entradas: totalCostoEntradas,
        costo_salidas: totalCostoSalidas,
        costo_total: totalCostoEntradas + totalCostoSalidas,
      },
      groups,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: totalGroups,
        totalPages,
      },
    };
  }

  async getMaterialMovements(
    productoId: string,
    params?: {
      desde?: string | null;
      hasta?: string | null;
      search?: string | null;
      bodega_id?: string | null;
      equipment_id?: string | null;
      tipo_movimiento?: string | null;
      include_annulled?: boolean;
    },
    sucursalId?: string | null,
  ) {
    const normalizedProductId = this.toText(productoId);
    if (!normalizedProductId) {
      throw new BadRequestException('El material es obligatorio.');
    }

    const range = this.resolveSummaryRange(params?.desde, params?.hasta);
    const search = this.toText(params?.search);
    const warehouseId = this.toText(params?.bodega_id);
    const includeAnnulled = params?.include_annulled === true;

    const qb = this.createMaterialKardexQuery()
      .innerJoin(Producto, 'producto', this.visibleProductJoinCondition)
      .leftJoin(
        Linea,
        'linea',
        'linea.id = producto.linea_id AND linea.is_deleted = false',
      )
      .leftJoin(
        Categoria,
        'categoria',
        'categoria.id = producto.categoria_id AND categoria.is_deleted = false',
      )
      .leftJoin(
        UnidadMedida,
        'unidad',
        'unidad.id = producto.unidad_medida_id AND unidad.is_deleted = false',
      )
      .leftJoin(
        MovimientoInventario,
        'movimiento',
        includeAnnulled
          ? 'movimiento.id = kardex.movimiento_id'
          : 'movimiento.id = kardex.movimiento_id AND movimiento.is_deleted = false',
      )
      .leftJoin(
        TransferenciaBodegaDet,
        'transfer_det',
        includeAnnulled
          ? '(transfer_det.kardex_ingreso_id = kardex.id OR transfer_det.kardex_salida_id = kardex.id)'
          : '(transfer_det.kardex_ingreso_id = kardex.id OR transfer_det.kardex_salida_id = kardex.id) AND transfer_det.is_deleted = false',
      )
      .leftJoin(
        TransferenciaBodega,
        'transferencia',
        includeAnnulled
          ? 'transferencia.id = transfer_det.transferencia_bodega_id'
          : 'transferencia.id = transfer_det.transferencia_bodega_id AND transferencia.is_deleted = false',
      )
      .where('kardex.producto_id = :productoId', {
        productoId: normalizedProductId,
      })
      .andWhere('kardex.fecha BETWEEN :fromDate AND :toDate', {
        fromDate: range.from,
        toDate: range.to,
      });

    this.applyKardexRecordVisibility(qb, includeAnnulled);

    if (sucursalId) {
      qb.andWhere('bodega.sucursal_id = :sucursalId', { sucursalId });
    }

    if (warehouseId) {
      qb.andWhere(`${MATERIAL_REPORT_WAREHOUSE_ID} = :warehouseId`, { warehouseId });
    }
    this.applyEquipmentWorkOrderFilter(qb, params?.equipment_id);

    const normalizedType = this.normalizeMovementType(params?.tipo_movimiento);
    if (normalizedType) {
      qb.andWhere('kardex.tipo_movimiento = :normalizedType', {
        normalizedType,
      });
    }

    this.applyMaterialSearchFilter(qb, search);

    const rows = await qb
      .select([
        'kardex.id AS kardex_id',
        'kardex.fecha AS fecha',
        'kardex.created_at AS created_at',
        'kardex.producto_id AS producto_id',
        `${MATERIAL_REPORT_WAREHOUSE_ID} AS bodega_id`,
        'kardex.entrada_cantidad AS entrada_cantidad',
        'kardex.salida_cantidad AS salida_cantidad',
        'kardex.saldo_cantidad AS saldo_cantidad',
        'kardex.tipo_movimiento AS tipo_movimiento',
        'kardex.observacion AS kardex_observacion',
        'kardex.created_by AS kardex_created_by',
        'kardex.updated_by AS kardex_updated_by',
        'kardex.updated_at AS kardex_updated_at',
        'kardex.is_deleted AS kardex_is_deleted',
        'kardex.deleted_by AS kardex_deleted_by',
        'kardex.deleted_at AS kardex_deleted_at',
        'producto.codigo AS producto_codigo',
        'producto.nombre AS producto_nombre',
        'linea.codigo AS linea_codigo',
        'linea.nombre AS linea_nombre',
        'categoria.nombre AS categoria_nombre',
        'unidad.nombre AS unidad_nombre',
        'bodega.codigo AS bodega_codigo',
        'bodega.nombre AS bodega_nombre',
        'bodega.es_chatarra AS bodega_es_chatarra',
        'movimiento.id AS movimiento_id',
        'movimiento.numero_documento AS movimiento_numero_documento',
        'movimiento.referencia AS movimiento_referencia',
        'movimiento.tipo_documento AS movimiento_tipo_documento',
        'movimiento.work_order_id AS movimiento_work_order_id',
        'movimiento.observacion AS movimiento_observacion',
        'movimiento.created_by AS movimiento_created_by',
        'movimiento.updated_by AS movimiento_updated_by',
        'movimiento.updated_at AS movimiento_updated_at',
        'movimiento.is_deleted AS movimiento_is_deleted',
        'movimiento.estado AS movimiento_estado',
        'movimiento.deleted_by AS movimiento_deleted_by',
        'movimiento.deleted_at AS movimiento_deleted_at',
        'transferencia.codigo AS transferencia_codigo',
        'transferencia.estado AS transferencia_estado',
        'transferencia.deleted_by AS transferencia_deleted_by',
        'transferencia.deleted_at AS transferencia_deleted_at',
        'transferencia.updated_by AS transferencia_updated_by',
        'transferencia.updated_at AS transferencia_updated_at',
      ])
      // El detalle por material va en orden CRONOLOGICO, del mas antiguo al mas
      // reciente: es como se lee un kardex, cada linea partiendo del saldo que
      // dejo la anterior.
      .orderBy('kardex.created_at', 'ASC')
      .addOrderBy('kardex.fecha', 'ASC')
      // Desempate por tipo cuando dos movimientos caen en el MISMO instante.
      //
      // Pasa constantemente: el ingreso preaprobado de una orden de compra y
      // la salida de la transferencia que lo consume se graban en el mismo
      // segundo. Sin este criterio el desempate quedaba en el `id`, que es un
      // uuid aleatorio, y la salida podia aparecer antes que su ingreso: un
      // material con existencia inicial cero abriendo con una salida de 36,
      // que no puede ser. No se saca lo que todavia no entro, asi que a igual
      // instante el ingreso va primero.
      .addOrderBy(KARDEX_ENTRY_FIRST_ORDER, 'ASC')
      .addOrderBy('kardex.id', 'ASC')
      .getRawMany<Record<string, unknown>>();

    if (!rows.length) {
      return {
        range: {
          desde: this.formatDateOnly(range.from),
          hasta: this.formatDateOnly(range.to),
        },
        totals: {
          materiales: 0,
          movimientos: 0,
          entradas: 0,
          salidas: 0,
        },
        product: null,
        movements: [],
      };
    }

    const balancesByProduct = await this.getOpeningBalancesByWarehouse(
      [normalizedProductId],
      range.from,
      sucursalId,
      warehouseId,
    );
    let totalEntradas = 0;
    let totalSalidas = 0;
    const firstRow = rows[0];
    const movements = rows.map((row) => {
      const entrada = this.toNumber(row.entrada_cantidad, 0);
      const salida = this.toNumber(row.salida_cantidad, 0);
      const annulled =
        row.kardex_is_deleted === true ||
        ['true', 't', '1'].includes(
          this.toText(row.kardex_is_deleted).toLowerCase(),
        ) ||
        isAnnulledState(row.movimiento_estado) ||
        isAnnulledState(row.transferencia_estado);
      const warehouseBalance = this.getWarehouseBalance(balancesByProduct, row);
      const stockInicialBodega = warehouseBalance.stock_inicial + warehouseBalance.entradas - warehouseBalance.salidas;
      if (!annulled) {
        totalEntradas += entrada;
        totalSalidas += salida;
        warehouseBalance.entradas += entrada;
        warehouseBalance.salidas += salida;
      }
      const stockFinalBodega = annulled ? stockInicialBodega : stockInicialBodega + entrada - salida;
      warehouseBalance.stock_final = Math.max(stockFinalBodega, 0);

      const movementUpdatedAt = new Date(
        this.toText(row.movimiento_updated_at),
      ).getTime();
      const kardexUpdatedAt = new Date(
        this.toText(row.kardex_updated_at),
      ).getTime();
      const movementHasLatestUpdate =
        Number.isFinite(movementUpdatedAt) &&
        (!Number.isFinite(kardexUpdatedAt) ||
          movementUpdatedAt >= kardexUpdatedAt);
      const latestUpdateValue = movementHasLatestUpdate
        ? row.movimiento_updated_at
        : row.kardex_updated_at || row.created_at;
      const latestUpdateUser = movementHasLatestUpdate
        ? this.toText(row.movimiento_updated_by) ||
          this.toText(row.movimiento_created_by)
        : this.toText(row.kardex_updated_by) ||
          this.toText(row.kardex_created_by);

      const bodegaLabel = [
        this.toText(row.bodega_codigo),
        this.toText(row.bodega_nombre),
      ]
        .filter(Boolean)
        .join(' - ');

      return {
        id: this.toText(row.kardex_id),
        anulado: annulled,
        anulado_por: annulled
          ? this.toText(row.kardex_deleted_by) ||
            this.toText(row.movimiento_deleted_by) ||
            this.toText(row.transferencia_deleted_by) ||
            this.toText(row.movimiento_updated_by) ||
            this.toText(row.transferencia_updated_by) ||
            this.toText(row.kardex_updated_by) ||
            'SYSTEM'
          : null,
        anulado_at: annulled
          ? this.formatDateTimeForClient(
              row.kardex_deleted_at ||
                row.movimiento_deleted_at ||
                row.transferencia_deleted_at ||
                row.movimiento_updated_at ||
                row.transferencia_updated_at ||
                row.kardex_updated_at,
            )
          : null,
        documento_id: this.toText(row.movimiento_id) || null,
        fecha_emision: this.formatDateTimeForClient(row.fecha),
        fecha_creacion: this.formatDateTimeForClient(row.created_at),
        fecha_actualizacion: this.formatDateTimeForClient(latestUpdateValue),
        documento: this.resolveDocumentCode(row),
        referencia:
          this.toText(row.movimiento_referencia) ||
          this.toText(row.transferencia_codigo),
        concepto: this.resolveMovementConcept(row),
        descripcion:
          this.stripAggregatedDocumentList(row.movimiento_observacion) ||
          this.toText(row.kardex_observacion) ||
          bodegaLabel ||
          'Movimiento de inventario',
        bodega: bodegaLabel || 'Sin bodega',
        bodega_id: warehouseBalance.bodega_id,
        bodega_es_chatarra: warehouseBalance.es_chatarra,
        stock_inicial_bodega: stockInicialBodega,
        stock_final_bodega: stockFinalBodega,
        tipo_movimiento:
          this.normalizeMovementType(row.tipo_movimiento) ||
          (entrada > 0 ? 'INGRESO' : 'SALIDA'),
        usuario_responsable:
          this.toText(row.movimiento_created_by) ||
          this.toText(row.kardex_created_by) ||
          'SYSTEM',
        usuario_actualizacion:
          latestUpdateUser ||
          this.toText(row.movimiento_created_by) ||
          this.toText(row.kardex_created_by) ||
          'SYSTEM',
        entrada,
        salida,
        stock: this.toNumber(row.saldo_cantidad, 0),
      };
    });

    const saldosPorBodega = [...(balancesByProduct.get(normalizedProductId)?.values() ?? [])];
    const stockInicial = saldosPorBodega.reduce((total, bodega) => total + bodega.stock_inicial, 0);
    this.applyRunningBalanceToMovements(movements, stockInicial);

    return {
      range: {
        desde: this.formatDateOnly(range.from),
        hasta: this.formatDateOnly(range.to),
      },
      totals: {
        materiales: 1,
        movimientos: movements.length,
        entradas: totalEntradas,
        salidas: totalSalidas,
      },
      product: {
        producto_id: normalizedProductId,
        producto_codigo: this.toText(firstRow.producto_codigo),
        producto_nombre: this.toText(firstRow.producto_nombre),
        linea_label: [
          this.toText(firstRow.linea_codigo),
          this.toText(firstRow.linea_nombre),
        ]
          .filter(Boolean)
          .join(' - '),
        categoria_label: this.toText(firstRow.categoria_nombre),
        unidad_label: this.toText(firstRow.unidad_nombre),
        stock_inicial: stockInicial,
        entradas: totalEntradas,
        salidas: totalSalidas,
        stock_final: saldosPorBodega.reduce((total, bodega) => total + bodega.stock_final, 0),
        saldos_por_bodega: saldosPorBodega,
        movimientos_count: movements.length,
      },
      movements,
    };
  }

  async getMovementDocuments(
    page = 1,
    limit = 10,
    search?: string | null,
    tipoMovimiento?: string | null,
    sucursalId?: string | null,
    includeAnnulled = false,
    filters?: MovementDocumentFilters,
  ) {
    const safePage = Number.isFinite(+page) && +page > 0 ? +page : 1;
    const safeLimit =
      Number.isFinite(+limit) && +limit > 0 ? Math.min(+limit, 1000) : 10;
    const normalizedSearch = this.toText(search);
    const normalizedType = this.normalizeMovementType(tipoMovimiento);
    const fromDate = this.parseDateBoundary(filters?.desde, 'start');
    const toDate = this.parseDateBoundary(filters?.hasta, 'end');
    const warehouseId = this.toText(filters?.bodega_id);
    const productId = this.toText(filters?.producto_id);
    const equipmentTypeId = this.toText(filters?.equipo_tipo_id);
    const equipmentId = this.toText(filters?.equipment_id);
    const origin = this.normalizeMovementOrigin(filters?.origen);

    const qb = this.movimientoRepo
      .createQueryBuilder('movimiento')
      .leftJoin(
        Bodega,
        'bodega_origen',
        'bodega_origen.id = movimiento.bodega_origen_id AND bodega_origen.is_deleted = false',
      )
      .leftJoin(
        Bodega,
        'bodega_destino',
        'bodega_destino.id = movimiento.bodega_destino_id AND bodega_destino.is_deleted = false',
      )
      .where('movimiento.tipo_movimiento IN (:...movementTypes)', {
        movementTypes: ['INGRESO', 'SALIDA'],
      })
      .andWhere(
        "(COALESCE(movimiento.numero_documento, '') <> '' OR COALESCE(movimiento.referencia, '') <> '')",
      );

    if (includeAnnulled) {
      // El contra-documento que genera una anulacion no es un movimiento del
      // usuario, se sigue ocultando aunque se pidan los anulados.
      qb.andWhere(
        "UPPER(TRIM(COALESCE(movimiento.tipo_documento, ''))) NOT LIKE 'ANULACION_TRANSFERENCIA%'",
      );
    } else {
      qb.andWhere('movimiento.is_deleted = false');
      this.applyVisibleMovementDocumentFilter(qb);
    }

    if (sucursalId) {
      qb.andWhere(
        new Brackets((scopeQb) => {
          scopeQb
            .where('bodega_origen.sucursal_id = :sucursalId', { sucursalId })
            .orWhere('bodega_destino.sucursal_id = :sucursalId', {
              sucursalId,
            });
        }),
      );
    }

    if (normalizedType) {
      qb.andWhere('movimiento.tipo_movimiento = :normalizedType', {
        normalizedType,
      });
    }

    if (fromDate) {
      qb.andWhere('movimiento.fecha_movimiento >= :movementFrom', {
        movementFrom: fromDate,
      });
    }
    if (toDate) {
      qb.andWhere('movimiento.fecha_movimiento <= :movementTo', {
        movementTo: toDate,
      });
    }

    if (warehouseId) {
      // Un ingreso llega a la bodega destino y un egreso sale de la origen:
      // filtrar por una sola de las dos dejaria fuera la mitad de la lista.
      qb.andWhere(
        new Brackets((warehouseQb) => {
          warehouseQb
            .where('movimiento.bodega_origen_id = :movementWarehouseId', {
              movementWarehouseId: warehouseId,
            })
            .orWhere('movimiento.bodega_destino_id = :movementWarehouseId', {
              movementWarehouseId: warehouseId,
            });
        }),
      );
    }

    if (productId) {
      qb.andWhere(
        `EXISTS (
          SELECT 1
          FROM kpi_inventory.tb_movimiento_inventario_det det_producto
          WHERE det_producto.movimiento_id = movimiento.id
            AND det_producto.producto_id = :movementProductId
        )`,
        { movementProductId: productId },
      );
    }

    this.applyMovementOriginFilter(qb, origin);
    this.applyMovementEquipmentFilter(qb, equipmentTypeId, equipmentId);

    if (normalizedSearch) {
      qb.andWhere(
        new Brackets((searchQb) => {
          searchQb
            .where("COALESCE(movimiento.numero_documento, '') ILIKE :search", {
              search: `%${normalizedSearch}%`,
            })
            .orWhere("COALESCE(movimiento.referencia, '') ILIKE :search", {
              search: `%${normalizedSearch}%`,
            })
            .orWhere("COALESCE(movimiento.observacion, '') ILIKE :search", {
              search: `%${normalizedSearch}%`,
            })
            .orWhere("COALESCE(bodega_origen.nombre, '') ILIKE :search", {
              search: `%${normalizedSearch}%`,
            })
            .orWhere("COALESCE(bodega_origen.codigo, '') ILIKE :search", {
              search: `%${normalizedSearch}%`,
            })
            .orWhere("COALESCE(bodega_destino.nombre, '') ILIKE :search", {
              search: `%${normalizedSearch}%`,
            })
            .orWhere("COALESCE(bodega_destino.codigo, '') ILIKE :search", {
              search: `%${normalizedSearch}%`,
            })
            .orWhere(
              `EXISTS (
                SELECT 1
                FROM kpi_inventory.tb_movimiento_inventario_det det
                LEFT JOIN kpi_inventory.tb_producto prod
                  ON prod.id = det.producto_id
                 AND prod.is_deleted = false
                WHERE det.movimiento_id = movimiento.id
                  AND det.is_deleted = false
                  AND (
                    COALESCE(prod.nombre, '') ILIKE :search
                    OR COALESCE(prod.codigo, '') ILIKE :search
                    OR COALESCE(prod.descripcion, '') ILIKE :search
                  )
              )`,
              { search: `%${normalizedSearch}%` },
            );
        }),
      );
    }

    const [rows, total] = await qb
      .orderBy('movimiento.created_at', 'DESC')
      .addOrderBy('movimiento.fecha_movimiento', 'DESC')
      .addOrderBy('movimiento.id', 'DESC')
      .skip((safePage - 1) * safeLimit)
      .take(safeLimit)
      .getManyAndCount();

    return {
      data: await this.hydrateMovementDocuments(rows, includeAnnulled),
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      },
    };
  }

  async getMovementDocument(
    id: string,
    sucursalId?: string | null,
    includeAnnulled = false,
  ) {
    const movement = await this.movimientoRepo.findOne({
      where: includeAnnulled ? { id } : { id, is_deleted: false },
    });
    if (!movement) {
      throw new NotFoundException('El documento de bodega no existe.');
    }

    let isHistoricalCptIncome = false;
    if (
      movement.bodega_destino_id === CPT_WAREHOUSE_HISTORY.archived &&
      movement.tipo_documento === 'INGRESO_BODEGA'
    ) {
      const historical = this.createMaterialKardexQuery()
        .where('kardex.movimiento_id = :id', { id })
        .andWhere('bodega_historica.id IS NOT NULL AND bodega.id = :activeCptWarehouse');
      this.applyKardexRecordVisibility(historical, includeAnnulled);
      isHistoricalCptIncome = await historical.getExists();
    }

    const warehouses = [
      this.toText(movement.bodega_origen_id),
      isHistoricalCptIncome ? CPT_WAREHOUSE_HISTORY.active : this.toText(movement.bodega_destino_id),
    ].filter(Boolean);

    if (sucursalId && warehouses.length) {
      const scoped = await this.bodegaRepo.find({
        where: warehouses.map((warehouseId) => ({
          id: warehouseId,
          sucursal_id: sucursalId,
          is_deleted: false,
        })),
      });
      if (!scoped.length) {
        throw new NotFoundException('El documento de bodega no existe.');
      }
    }

    const [hydrated] = await this.hydrateMovementDocuments(
      [movement],
      includeAnnulled,
      isHistoricalCptIncome ? CPT_WAREHOUSE_HISTORY.archived : undefined,
    );
    if (!hydrated) return null;
    return {
      ...hydrated,
      // Un documento ya anulado no vuelve a anularse.
      anulable_desde_kardex:
        !isHistoricalCptIncome &&
        hydrated.anulado !== true &&
        (await this.isKardexManualMovement(this.dataSource, movement)),
    };
  }

  /** La precarga y el guardado comparten la misma referencia de precio. */
  async getIncomePriceReference(
    productoId: string,
    bodegaId: string,
    fecha?: string,
    sucursalId?: string | null,
  ) {
    const manager = this.dataSource.manager;
    const bodega = await manager.findOne(Bodega, {
      where: { id: bodegaId, is_deleted: false, ...(sucursalId ? { sucursal_id: sucursalId } : {}) },
    });
    if (!bodega) throw new NotFoundException('La bodega seleccionada no existe.');
    const producto = await manager.findOne(Producto, { where: { id: productoId, is_deleted: false } });
    if (!producto) throw new NotFoundException('El material seleccionado no existe.');
    const stock = await manager.findOne(StockBodega, {
      where: { producto_id: productoId, bodega_id: bodegaId, is_deleted: false },
    });
    return this.resolveIncomePriceReference(manager, producto, stock, bodegaId, fecha);
  }

  private async resolveIncomePriceReference(
    manager: EntityManager,
    producto: Producto,
    stock: StockBodega | null,
    bodegaId: string,
    fecha?: string,
  ) {
    const hasta = fecha ? this.parseDateBoundary(fecha, 'end') : new Date();
    if (!hasta) throw new BadRequestException('La fecha del ingreso no es válida.');
    const average = this.toNumber(producto.costo_promedio, 0);
    if (average > 0) return { costo_unitario: average, fuente: 'PROMEDIO_MATERIAL', documento: null };
    const last = this.toNumber(producto.ultimo_costo, 0);
    if (last > 0) return { costo_unitario: last, fuente: 'ULTIMO_COSTO_MATERIAL', documento: null };
    const timeline = await MaterialPriceTimeline.load(manager, [producto.id], { hasta });
    const historical = timeline.lookup(producto.id, hasta, bodegaId);
    if (historical) return {
      costo_unitario: historical.costo,
      fuente: historical.fuente,
      documento: historical.documento,
    };
    const warehouse = this.toNumber(stock?.costo_promedio_bodega, 0);
    return {
      costo_unitario: warehouse > 0 ? warehouse : null,
      fuente: warehouse > 0 ? 'COSTO_BODEGA' : 'SIN_PRECIO',
      documento: null,
    };
  }

  /** Los permisos de precio los decide el controlador a partir del rol. */
  async createMovementDocument(
    payload: MovementDocumentPayload,
    options?: { canSetUnitCost?: boolean; allowUnpricedIncome?: boolean },
  ) {
    const tipo = this.normalizeMovementType(payload.tipo_movimiento);
    const bodegaId = this.toText(payload.bodega_id);
    const detalles = Array.isArray(payload.detalles) ? payload.detalles : [];
    const userName =
      this.toText(payload.updated_by) ||
      this.toText(payload.created_by) ||
      'SYSTEM';

    if (!tipo) {
      throw new BadRequestException(
        'El tipo de movimiento debe ser INGRESO o SALIDA.',
      );
    }
    if (!bodegaId) {
      throw new BadRequestException('La bodega es obligatoria.');
    }
    if (!detalles.length) {
      throw new BadRequestException(
        'Debes agregar al menos un material al documento.',
      );
    }

    const fechaMovimiento =
      this.parseDateBoundary(this.toText(payload.fecha_movimiento), 'start') ??
      new Date();
    // El precio de entrada solo tiene sentido cuando entra mercaderia: en un
    // egreso el costo lo manda el inventario, no quien lo saca.
    const acceptsUnitCost =
      tipo === 'INGRESO' && options?.canSetUnitCost === true;

    const changedStockIds = new Set<string>();
    const result = await this.dataSource.transaction(async (manager) => {
      const bodega = await manager.findOne(Bodega, {
        where: { id: bodegaId, is_deleted: false },
      });
      if (!bodega) {
        throw new NotFoundException('La bodega seleccionada no existe.');
      }

      const numeroDocumento = await this.generateMovementDocumentCode(
        manager,
        tipo === 'INGRESO' ? 'IB' : 'EB',
      );
      const movimiento = await manager.save(
        MovimientoInventario,
        manager.create(MovimientoInventario, {
          status: 'ACTIVE',
          tipo_movimiento: tipo,
          fecha_movimiento: fechaMovimiento,
          tipo_documento:
            tipo === 'INGRESO' ? 'INGRESO_BODEGA' : 'EGRESO_BODEGA',
          numero_documento: numeroDocumento,
          referencia: this.toText(payload.referencia) || null,
          observacion: this.toText(payload.observacion) || null,
          bodega_origen_id: tipo === 'SALIDA' ? bodega.id : null,
          bodega_destino_id: tipo === 'INGRESO' ? bodega.id : null,
          tipo_cambio: '1',
          total_costos: '0.0000',
          estado: 'CONFIRMADO',
          created_by: userName,
          updated_by: userName,
        }),
      );

      let totalCost = 0;
      for (const detail of detalles) {
        const productoId = this.toText(detail?.producto_id);
        const cantidad = this.toNumber(detail?.cantidad, 0);
        if (!productoId) {
          throw new BadRequestException(
            'Todos los materiales del detalle deben estar seleccionados.',
          );
        }
        if (!(cantidad > 0)) {
          throw new BadRequestException(
            'La cantidad de cada material debe ser mayor a cero.',
          );
        }

        const producto = await this.getOrReactivateMovementProduct(
          manager,
          productoId,
          userName,
        );
        if (!producto) {
          throw new NotFoundException('Uno de los materiales no existe.');
        }

        const stockRow = await this.getOrCreateStockRow(manager, {
          bodegaId: bodega.id,
          productoId: producto.id,
          costoPromedio: this.resolveMaterialDefaultCost(producto),
          userName,
        });
        const stockAnterior = this.toNumber(stockRow.stock_actual, 0);
        const condition = this.resolveManualMovementCondition(
          stockRow,
          tipo,
          detail?.condicion_material,
        );
        if (tipo === 'SALIDA') {
          const reservedQuantity = await this.getActiveReservedQuantity(
            manager,
            bodega.id,
            producto.id,
          );
          const pendingTransfer = await getPendingTransferStock(manager, bodega.id, producto.id);
          const availableForCondition = this.getAvailableStockByCondition(
            stockRow,
            condition,
            reservedQuantity,
            pendingTransfer,
          );
          if (availableForCondition + 0.000001 < cantidad) {
            throw new BadRequestException(
              `Stock ${condition.toLowerCase()} insuficiente para ${producto.nombre}. Disponible para egreso ${availableForCondition.toFixed(
                2,
              )}, reservado en ordenes de trabajo ${reservedQuantity.toFixed(
                2,
              )}, pendiente de recepción ${pendingTransfer.total.toFixed(2)}, requerido ${cantidad.toFixed(2)}.`,
            );
          }
        }

        // El precio tecleado es el de esta bodega y no toca el del
        // material: el mismo repuesto puede costar distinto en cada una. Se
        // guarda mas abajo en costo_promedio_bodega, que es de donde saldra la
        // valorizacion de los siguientes movimientos de esta bodega.
        const precioIngresado = acceptsUnitCost
          ? this.resolveIncomeUnitCost(detail?.costo_unitario)
          : null;
        const costoUnitarioBruto = precioIngresado ?? (
          tipo === 'INGRESO'
            ? (await this.resolveIncomePriceReference(manager, producto, stockRow, bodega.id,
                this.toText(payload.fecha_movimiento) || undefined)).costo_unitario ?? 0
            : this.resolveWarehouseUnitCost(producto, stockRow)
        );
        if (tipo === 'INGRESO' && !(costoUnitarioBruto > 0) &&
            !(acceptsUnitCost && options?.allowUnpricedIncome === true)) {
          throw new BadRequestException(
            acceptsUnitCost
              ? `Ingresa el precio unitario de ${producto.nombre}: el ingreso de bodega necesita un precio mayor a cero.`
              : `${producto.nombre} no tiene precio en esta bodega. El ingreso lo debe registrar Bodega, Administracion o Gerencia indicando el precio unitario.`,
          );
        }
        const linea = this.resolveMovementLineAmounts(
          cantidad,
          costoUnitarioBruto,
          detail,
          acceptsUnitCost,
        );
        // Lo que entra al inventario es el NETO: valorizar la salida de dentro
        // de seis meses con el precio de lista de hoy, descuento incluido,
        // daria un costo que nadie pago.
        const costoUnitario = linea.costoUnitarioNeto;
        const subtotal = linea.subtotal;
        const stockAdjustment = {
          total: this.applyStockDeltaByCondition(
            stockRow,
            tipo === 'INGRESO' ? cantidad : -cantidad,
            condition,
          ),
          condition,
        };
        const stockFisicoAnterior = this.toNumber(
          stockRow.stock_fisico,
          stockAnterior,
        );
        const stockFisicoNuevo =
          tipo === 'INGRESO'
            ? stockFisicoAnterior + cantidad
            : stockFisicoAnterior - cantidad;

        stockRow.stock_fisico = this.toFixedText(stockFisicoNuevo, 6);
        stockRow.costo_promedio_bodega = this.toFixedText(costoUnitario, 4);
        stockRow.updated_by = userName;
        const savedStockRow = await manager.save(StockBodega, stockRow);
        changedStockIds.add(savedStockRow.id);

        const movimientoDet = await manager.save(
          MovimientoInventarioDet,
          manager.create(MovimientoInventarioDet, {
            status: 'ACTIVE',
            movimiento_id: movimiento.id,
            producto_id: producto.id,
            unidad_medida_id: producto.unidad_medida_id ?? null,
            cantidad: this.toFixedText(cantidad, 6),
            // En el detalle queda el bruto tecleado y su descuento, como en la
            // orden de compra; `subtotal_costo` es ya el neto de la linea.
            costo_unitario: this.toFixedText(linea.costoUnitarioBruto, 4),
            descuento: this.toFixedText(linea.descuento, 4),
            porcentaje_descuento: this.toFixedText(linea.porcentajeDescuento, 4),
            subtotal_costo: this.toFixedText(subtotal, 4),
            iva_porcentaje: this.toFixedText(linea.ivaPorcentaje, 4),
            iva_total: this.toFixedText(linea.iva, 4),
            condicion_material: stockAdjustment.condition,
            observacion: this.toText(detail?.observacion) || null,
            created_by: userName,
            updated_by: userName,
          }),
        );

        await manager.save(
          Kardex,
          manager.create(Kardex, {
            status: 'ACTIVE',
            fecha: fechaMovimiento,
            bodega_id: bodega.id,
            producto_id: producto.id,
            movimiento_id: movimiento.id,
            movimiento_det_id: movimientoDet.id,
            tipo_movimiento: tipo,
            entrada_cantidad: this.toFixedText(
              tipo === 'INGRESO' ? cantidad : 0,
              6,
            ),
            salida_cantidad: this.toFixedText(
              tipo === 'SALIDA' ? cantidad : 0,
              6,
            ),
            costo_unitario: this.toFixedText(costoUnitario, 4),
            costo_total: this.toFixedText(subtotal, 4),
            saldo_cantidad: this.toFixedText(stockAdjustment.total, 6),
            condicion_material: stockAdjustment.condition,
            saldo_costo_promedio: this.toFixedText(costoUnitario, 4),
            saldo_valorizado: this.toFixedText(
              stockAdjustment.total * costoUnitario,
              4,
            ),
            observacion:
              this.toText(detail?.observacion) ||
              this.toText(payload.observacion) ||
              `${tipo} de bodega`,
            created_by: userName,
            updated_by: userName,
          }),
        );

        totalCost += subtotal;
      }

      movimiento.total_costos = this.toFixedText(totalCost, 4);
      movimiento.updated_by = userName;
      await manager.save(MovimientoInventario, movimiento);

      // Un egreso sale al costo de las capas que consume, no al precio que se
      // calculo arriba: el motor lo reescribe en la misma transaccion.
      await FifoCostEngine.syncPending(manager);
      const costeado =
        (await manager.findOne(MovimientoInventario, {
          where: { id: movimiento.id },
        })) ?? movimiento;

      const [hydrated] = await this.hydrateMovementDocuments([costeado]);
      return hydrated ?? null;
    });
    await this.notifyMaintenanceRecalculationForStocks(
      changedStockIds,
      'document',
      {
        movementDirection: tipo === 'SALIDA' ? 'decrease' : 'increase',
        actorUsername: userName,
      },
    );
    return result;
  }

  async annulMovementDocument(
    id: string,
    annulledBy = 'SYSTEM',
    sucursalId?: string | null,
  ) {
    const changedStockIds = new Set<string>();
    const result = await this.dataSource.transaction(async (manager) => {
      const movement = await manager.findOne(MovimientoInventario, {
        where: { id, is_deleted: false },
        lock: { mode: 'pessimistic_write' },
      });
      if (!movement) throw new NotFoundException('El documento de bodega no existe.');
      if (!(await this.isKardexManualMovement(manager, movement))) {
        throw new BadRequestException('Solo se pueden anular documentos registrados desde el módulo de Kardex.');
      }
      const warehouseId = this.toText(
        movement.tipo_movimiento === 'INGRESO'
          ? movement.bodega_destino_id
          : movement.bodega_origen_id,
      );
      if (!warehouseId) throw new BadRequestException('El documento no tiene una bodega válida.');
      if (sucursalId) {
        const warehouse = await manager.findOne(Bodega, { where: { id: warehouseId, sucursal_id: sucursalId, is_deleted: false } });
        if (!warehouse) throw new NotFoundException('El documento de bodega no existe.');
      }
      const details = await manager.find(MovimientoInventarioDet, {
        where: { movimiento_id: movement.id, is_deleted: false },
        order: { created_at: 'ASC' },
      });
      if (!details.length) throw new BadRequestException('El documento no tiene detalles para revertir.');

      for (const detail of details) {
        const quantity = this.toNumber(detail.cantidad, 0);
        const condition =
          String(detail.condicion_material || 'NUEVO').trim().toUpperCase() ===
          'USADO'
            ? 'USADO'
            : String(detail.condicion_material || 'NUEVO')
                  .trim()
                  .toUpperCase() === 'CRITICO'
              ? 'CRITICO'
              : 'NUEVO';
        const stock = await manager.findOne(StockBodega, {
          where: { bodega_id: warehouseId, producto_id: detail.producto_id, is_deleted: false },
          lock: { mode: 'pessimistic_write' },
        });
        if (!stock) throw new BadRequestException('No se encontró el stock a revertir.');
        const delta = movement.tipo_movimiento === 'INGRESO' ? -quantity : quantity;
        if (delta < 0) {
          await this.assertTransferStockFloor(manager, stock, {
            nuevo: this.getStockNuevoAmount(stock) - (condition === 'NUEVO' ? quantity : 0),
            usado: this.getStockUsadoAmount(stock) - (condition === 'USADO' ? quantity : 0),
            critico: this.getStockCriticoAmount(stock) - (condition === 'CRITICO' ? quantity : 0),
          });
        }
        const total = this.applyStockDeltaByCondition(stock, delta, condition);
        stock.stock_fisico = this.toFixedText(this.toNumber(stock.stock_fisico, total - delta) + delta, 6);
        stock.updated_by = annulledBy;
        await manager.save(StockBodega, stock);
        changedStockIds.add(stock.id);
      }

      const now = new Date();
      await manager.createQueryBuilder().update(MovimientoInventarioDet).set({ status: 'INACTIVE', is_deleted: true, deleted_at: now, deleted_by: annulledBy, updated_by: annulledBy }).where('movimiento_id = :id', { id: movement.id }).execute();
      await manager.createQueryBuilder().update(Kardex).set({ status: 'INACTIVE', is_deleted: true, deleted_at: now, deleted_by: annulledBy, updated_by: annulledBy }).where('movimiento_id = :id', { id: movement.id }).execute();
      movement.estado = 'ANULADO';
      movement.status = 'INACTIVE';
      movement.is_deleted = true;
      movement.deleted_at = now;
      movement.deleted_by = annulledBy;
      movement.updated_by = annulledBy;
      await manager.save(MovimientoInventario, movement);
      await FifoCostEngine.syncPending(manager);
      return { id: movement.id, numero_documento: movement.numero_documento, estado: movement.estado };
    });
    await this.notifyMaintenanceRecalculationForStocks([...changedStockIds], 'document-annulment', { actorUsername: annulledBy });
    return result;
  }

  private async isKardexManualMovement(
    queryExecutor: {
      query(query: string, parameters?: unknown[]): Promise<unknown>;
    },
    movement: MovimientoInventario,
  ) {
    const documentType = this.toText(movement.tipo_documento).toUpperCase();
    const reference = this.toText(movement.referencia).toUpperCase();
    if (
      !['INGRESO_BODEGA', 'EGRESO_BODEGA'].includes(documentType) ||
      this.toText(movement.work_order_id) ||
      reference.startsWith('TB-') ||
      reference.startsWith('OC-') ||
      reference.startsWith('OT-')
    ) {
      return false;
    }

    const rows = (await queryExecutor.query(
      `
        SELECT
          EXISTS (
            SELECT 1
            FROM kpi_inventory.tb_transferencia_bodega transferencia
            WHERE transferencia.movimiento_salida_id = $1
               OR transferencia.movimiento_ingreso_id = $1
               OR (
                 NULLIF(TRIM(COALESCE($2, '')), '') IS NOT NULL
                 AND UPPER(TRIM(COALESCE(transferencia.codigo, '')))
                     = UPPER(TRIM(COALESCE($2, '')))
               )
          ) AS es_transferencia,
          EXISTS (
            SELECT 1
            FROM kpi_inventory.tb_orden_compra orden_compra
            WHERE NULLIF(TRIM(COALESCE($2, '')), '') IS NOT NULL
              AND (
                UPPER(TRIM(COALESCE(orden_compra.codigo, '')))
                  = UPPER(TRIM(COALESCE($2, '')))
                OR UPPER(TRIM(COALESCE(orden_compra.referencia, '')))
                  = UPPER(TRIM(COALESCE($2, '')))
              )
          ) AS es_compra
      `,
      [movement.id, movement.referencia ?? ''],
    )) as Array<Record<string, unknown>>;
    const relation = rows?.[0] ?? {};
    const isExternal = (value: unknown) =>
      value === true || ['true', 't', '1'].includes(this.toText(value).toLowerCase());
    return !isExternal(relation.es_transferencia) && !isExternal(relation.es_compra);
  }

  /**
   * Oculta los movimientos anulados salvo que un perfil administrativo haya
   * activado el filtro para verlos.
   */
  private applyKardexRecordVisibility(
    qb: SelectQueryBuilder<Kardex>,
    includeAnnulled = false,
  ) {
    if (includeAnnulled) {
      // El contra-movimiento que genera una anulacion nunca se lista: el
      // movimiento original ya aparece marcado como anulado y contarlo dos
      // veces descuadraria entradas y salidas.
      qb.andWhere(`
        NOT EXISTS (
          SELECT 1
          FROM kpi_inventory.tb_movimiento_inventario movimiento_reverso
          WHERE movimiento_reverso.id = kardex.movimiento_id
            AND UPPER(TRIM(COALESCE(movimiento_reverso.tipo_documento, ''))) LIKE 'ANULACION_TRANSFERENCIA%'
        )
      `);
      return;
    }
    qb.andWhere('kardex.is_deleted = false');
    this.applyVisibleKardexTransactionFilter(qb);
  }

  private applyVisibleKardexTransactionFilter(qb: SelectQueryBuilder<Kardex>) {
    qb.andWhere(`
      NOT EXISTS (
        SELECT 1
        FROM kpi_inventory.tb_movimiento_inventario movimiento_anulado
        WHERE movimiento_anulado.id = kardex.movimiento_id
          AND (
            movimiento_anulado.is_deleted = true
            OR UPPER(TRIM(COALESCE(movimiento_anulado.tipo_documento, ''))) LIKE 'ANULACION_TRANSFERENCIA%'
            OR UPPER(TRIM(COALESCE(movimiento_anulado.estado, ''))) IN ('ANULADA', 'ANULADO', 'CANCELADA', 'CANCELADO', 'VOID', 'VOIDED')
            OR UPPER(TRIM(COALESCE(movimiento_anulado.status, ''))) IN ('ANULADA', 'ANULADO', 'CANCELADA', 'CANCELADO', 'VOID', 'VOIDED', 'INACTIVE')
          )
      )
    `);
    qb.andWhere(`
      NOT EXISTS (
        SELECT 1
        FROM kpi_inventory.tb_transferencia_bodega transferencia_anulada
        LEFT JOIN kpi_inventory.tb_transferencia_bodega_det transferencia_det_anulada
          ON transferencia_det_anulada.transferencia_bodega_id = transferencia_anulada.id
        WHERE (
            transferencia_anulada.movimiento_salida_id = kardex.movimiento_id
            OR transferencia_anulada.movimiento_ingreso_id = kardex.movimiento_id
            OR transferencia_det_anulada.kardex_salida_id = kardex.id
            OR transferencia_det_anulada.kardex_ingreso_id = kardex.id
          )
          AND (
            transferencia_anulada.is_deleted = true
            OR UPPER(TRIM(COALESCE(transferencia_anulada.estado, ''))) IN ('ANULADA', 'ANULADO', 'CANCELADA', 'CANCELADO', 'VOID', 'VOIDED')
            OR UPPER(TRIM(COALESCE(transferencia_anulada.status, ''))) IN ('ANULADA', 'ANULADO', 'CANCELADA', 'CANCELADO', 'VOID', 'VOIDED', 'INACTIVE')
          )
      )
    `);
  }

  private applyVisibleMovementDocumentFilter(
    qb: SelectQueryBuilder<MovimientoInventario>,
  ) {
    qb.andWhere(`
      UPPER(TRIM(COALESCE(movimiento.tipo_documento, ''))) NOT LIKE 'ANULACION_TRANSFERENCIA%'
    `);
    qb.andWhere(`
      UPPER(TRIM(COALESCE(movimiento.estado, ''))) NOT IN ('ANULADA', 'ANULADO', 'CANCELADA', 'CANCELADO', 'VOID', 'VOIDED')
    `);
    qb.andWhere(`
      UPPER(TRIM(COALESCE(movimiento.status, ''))) NOT IN ('ANULADA', 'ANULADO', 'CANCELADA', 'CANCELADO', 'VOID', 'VOIDED', 'INACTIVE')
    `);
    qb.andWhere(`
      NOT EXISTS (
        SELECT 1
        FROM kpi_inventory.tb_transferencia_bodega transferencia_anulada
        WHERE (
            transferencia_anulada.movimiento_salida_id = movimiento.id
            OR transferencia_anulada.movimiento_ingreso_id = movimiento.id
          )
          AND (
            transferencia_anulada.is_deleted = true
            OR UPPER(TRIM(COALESCE(transferencia_anulada.estado, ''))) IN ('ANULADA', 'ANULADO', 'CANCELADA', 'CANCELADO', 'VOID', 'VOIDED')
            OR UPPER(TRIM(COALESCE(transferencia_anulada.status, ''))) IN ('ANULADA', 'ANULADO', 'CANCELADA', 'CANCELADO', 'VOID', 'VOIDED', 'INACTIVE')
          )
      )
    `);
  }

  /**
   * Deja solo los movimientos originados por ordenes de trabajo de un equipo.
   *
   * El vinculo fuerte es `movimiento.work_order_id`, pero los egresos mas
   * antiguos solo dejaron el codigo de la OT en `referencia`, asi que se
   * aceptan ambos: filtrar unicamente por el identificador escondia kardex que
   * si pertenece al equipo.
   */
  /**
   * De donde nace el movimiento. No es una columna: se deduce del documento
   * que lo respalda, porque un ingreso de bodega y la recepcion de una compra
   * comparten `tipo_documento` y solo se distinguen por lo que los referencia.
   */
  private normalizeMovementOrigin(value: unknown): MovementOrigin | null {
    const raw = this.toText(value).toUpperCase().replace(/[\s-]+/g, '_');
    if (!raw) return null;
    if (raw === 'MANUAL') return 'MANUAL';
    if (raw === 'ORDEN_COMPRA' || raw === 'COMPRA') return 'ORDEN_COMPRA';
    if (raw === 'TRANSFERENCIA_BODEGA' || raw === 'TRANSFERENCIA') {
      return 'TRANSFERENCIA_BODEGA';
    }
    if (raw === 'ORDEN_TRABAJO' || raw === 'OT') return 'ORDEN_TRABAJO';
    return null;
  }

  private applyMovementOriginFilter(
    qb: SelectQueryBuilder<MovimientoInventario>,
    origin: MovementOrigin | null,
  ) {
    if (!origin) return;

    const transferJoin = `
      SELECT 1
      FROM kpi_inventory.tb_transferencia_bodega transferencia_origen
      WHERE (
          transferencia_origen.movimiento_ingreso_id = movimiento.id
          OR transferencia_origen.movimiento_salida_id = movimiento.id
        )
        AND transferencia_origen.is_deleted = false
    `;

    if (origin === 'ORDEN_TRABAJO') {
      qb.andWhere('movimiento.work_order_id IS NOT NULL');
      return;
    }
    // Una orden de compra tambien puede quedar citada a mano: bodega recibe la
    // mercaderia y teclea el codigo de la OC en la referencia sin pasar por la
    // transferencia. Para quien filtra siguen siendo ingresos por orden de
    // compra, asi que valen los dos caminos.
    const referencedPurchaseOrder = `
      EXISTS (
        SELECT 1
        FROM kpi_inventory.tb_orden_compra oc_referida
        WHERE oc_referida.is_deleted = false
          AND UPPER(TRIM(oc_referida.codigo)) = UPPER(TRIM(COALESCE(movimiento.referencia, '')))
      )
    `;

    if (origin === 'ORDEN_COMPRA') {
      qb.andWhere(
        new Brackets((originQb) => {
          originQb
            .where(
              `EXISTS (${transferJoin} AND transferencia_origen.orden_compra_id IS NOT NULL)`,
            )
            .orWhere(referencedPurchaseOrder);
        }),
      );
      return;
    }
    if (origin === 'TRANSFERENCIA_BODEGA') {
      qb.andWhere(
        `EXISTS (${transferJoin} AND transferencia_origen.orden_compra_id IS NULL)`,
      );
      return;
    }
    // Manual: lo tecleo bodega y no lo respalda ninguna OT, ninguna
    // transferencia y ninguna orden de compra citada en la referencia.
    qb.andWhere('movimiento.work_order_id IS NULL');
    qb.andWhere(`NOT EXISTS (${transferJoin})`);
    qb.andWhere(`NOT ${referencedPurchaseOrder}`);
  }

  /**
   * Movimientos que nacieron de una OT de cierto equipo o de cierto tipo de
   * equipo. El vinculo puede venir por identificador o por el codigo de la OT
   * en la referencia, asi que se miran los dos.
   */
  private applyMovementEquipmentFilter(
    qb: SelectQueryBuilder<MovimientoInventario>,
    equipmentTypeId?: string | null,
    equipmentId?: string | null,
  ) {
    const normalizedType = this.toText(equipmentTypeId);
    const normalizedEquipment = this.toText(equipmentId);
    if (!normalizedType && !normalizedEquipment) return;

    const conditions: string[] = ['COALESCE(wo.is_deleted, false) = false'];
    const params: Record<string, unknown> = {};

    if (normalizedEquipment) {
      conditions.push('wo.equipment_id = :movementEquipmentId');
      params.movementEquipmentId = normalizedEquipment;
    } else {
      conditions.push(`wo.equipment_id IN (
        SELECT equipo.id
        FROM kpi_maintenance.tb_equipo equipo
        WHERE equipo.equipo_tipo_id = :movementEquipmentTypeId
          AND COALESCE(equipo.is_deleted, false) = false
      )`);
      params.movementEquipmentTypeId = normalizedType;
    }

    const where = conditions.join(' AND ');
    qb.andWhere(
      new Brackets((equipmentQb) => {
        equipmentQb
          .where(
            `movimiento.work_order_id IN (
              SELECT wo.id FROM kpi_process.tb_work_order wo WHERE ${where}
            )`,
            params,
          )
          .orWhere(
            `UPPER(TRIM(COALESCE(movimiento.referencia, ''))) IN (
              SELECT UPPER(TRIM(wo.code))
              FROM kpi_process.tb_work_order wo
              WHERE ${where} AND COALESCE(wo.code, '') <> ''
            )`,
            params,
          );
      }),
    );
  }

  private applyEquipmentWorkOrderFilter(
    qb: SelectQueryBuilder<Kardex>,
    equipmentId?: string | null,
  ) {
    const normalizedEquipmentId = this.toText(equipmentId);
    if (!normalizedEquipmentId) return;
    qb.andWhere(
      new Brackets((equipmentQb) => {
        equipmentQb
          .where(
            `movimiento.work_order_id IN (
              SELECT wo.id
              FROM kpi_process.tb_work_order wo
              WHERE wo.equipment_id = :equipmentWorkOrderId
                AND COALESCE(wo.is_deleted, false) = false
            )`,
            { equipmentWorkOrderId: normalizedEquipmentId },
          )
          .orWhere(
            `UPPER(TRIM(COALESCE(movimiento.referencia, ''))) IN (
              SELECT UPPER(TRIM(wo.code))
              FROM kpi_process.tb_work_order wo
              WHERE wo.equipment_id = :equipmentWorkOrderId
                AND COALESCE(wo.is_deleted, false) = false
                AND COALESCE(wo.code, '') <> ''
            )`,
            { equipmentWorkOrderId: normalizedEquipmentId },
          );
      }),
    );
  }

  private applyMaterialSearchFilter(
    qb: SelectQueryBuilder<Kardex>,
    search?: string | null,
  ) {
    const normalizedSearch = this.toText(search);
    if (!normalizedSearch) return;
    qb.andWhere(
      new Brackets((searchQb) => {
        searchQb
          .where('producto.nombre ILIKE :search', {
            search: `%${normalizedSearch}%`,
          })
          .orWhere('producto.codigo ILIKE :search', {
            search: `%${normalizedSearch}%`,
          })
          .orWhere("COALESCE(producto.descripcion, '') ILIKE :search", {
            search: `%${normalizedSearch}%`,
          })
          .orWhere("COALESCE(bodega.nombre, '') ILIKE :search", {
            search: `%${normalizedSearch}%`,
          })
          .orWhere("COALESCE(bodega.codigo, '') ILIKE :search", {
            search: `%${normalizedSearch}%`,
          })
          .orWhere("COALESCE(movimiento.numero_documento, '') ILIKE :search", {
            search: `%${normalizedSearch}%`,
          })
          .orWhere("COALESCE(movimiento.referencia, '') ILIKE :search", {
            search: `%${normalizedSearch}%`,
          })
          .orWhere("COALESCE(transferencia.codigo, '') ILIKE :search", {
            search: `%${normalizedSearch}%`,
          })
          .orWhere("COALESCE(kardex.observacion, '') ILIKE :search", {
            search: `%${normalizedSearch}%`,
          });
      }),
    );
  }

  async getInventoryRotation(
    desde: string | undefined,
    hasta: string | undefined,
    sucursalId: string | null,
    withRows: boolean,
  ) {
    const { from, to } = this.resolveSummaryRange(desde, hasta);
    const start = this.formatDateOnly(from);
    const end = this.formatDateOnly(to);
    if ((desde && desde !== start) || (hasta && hasta !== end)) {
      throw new BadRequestException('Las fechas deben tener el formato AAAA-MM-DD.');
    }

    const kardex = this.repository.createQueryBuilder('kardex')
      .select([
        'kardex.id AS id',
        'kardex.producto_id AS producto_id',
        'kardex.bodega_id AS bodega_id',
        'kardex.movimiento_id AS movimiento_id',
        'kardex.fecha AS fecha',
        'kardex.entrada_cantidad AS entrada_cantidad',
        'kardex.salida_cantidad AS salida_cantidad',
      ]);
    this.applyKardexRecordVisibility(kardex);
    const [snapshot] = await this.dataSource.query(
      inventoryRotationSql(kardex.getQuery(), withRows),
      [start, end, sucursalId, HIGH_ROTATION, MEDIUM_ROTATION],
    );
    return {
      ...snapshot,
      desde: start,
      hasta: end,
      umbral_alta: HIGH_ROTATION,
      umbral_media: MEDIUM_ROTATION,
    };
  }

  private resolveSummaryRange(desde?: string | null, hasta?: string | null) {
    const now = new Date();
    const fallbackFrom = new Date(
      now.getFullYear(),
      now.getMonth(),
      1,
      0,
      0,
      0,
      0,
    );
    const fallbackTo = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      23,
      59,
      59,
      999,
    );
    const from = this.parseDateBoundary(desde, 'start') ?? fallbackFrom;
    const to = this.parseDateBoundary(hasta, 'end') ?? fallbackTo;
    if (from > to) {
      throw new BadRequestException(
        'La fecha desde no puede ser mayor a la fecha hasta.',
      );
    }
    return { from, to };
  }

  private parseDateBoundary(
    value: string | null | undefined,
    boundary: 'start' | 'end',
  ) {
    const raw = this.toText(value);
    if (!raw) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]) - 1;
      const day = Number(match[3]);
      return boundary === 'start'
        ? new Date(year, month, day, 0, 0, 0, 0)
        : new Date(year, month, day, 23, 59, 59, 999);
    }
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) return null;
    if (boundary === 'start') {
      parsed.setHours(0, 0, 0, 0);
    } else {
      parsed.setHours(23, 59, 59, 999);
    }
    return parsed;
  }

  private formatDateOnly(value: Date) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  private formatDateTimeForClient(value: unknown): string | null {
    if (!value) return null;

    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) return null;
      return this.formatGuayaquilDateTime(value);
    }

    const raw = this.toText(value);
    if (!raw) return null;

    const directMatch =
      /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(raw);
    if (directMatch) {
      const [, year, month, day, hour, minute, second = '00'] = directMatch;
      return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
    }

    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) return raw;
    return this.formatGuayaquilDateTime(parsed);
  }

  // Se reutiliza: el kardex formatea una fecha por movimiento y construir el
  // formateador cada vez cuesta unos 0,2 ms.
  private readonly guayaquilDateTimeFormatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Guayaquil',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  private formatGuayaquilDateTime(value: Date) {
    return this.guayaquilDateTimeFormatter
      .format(value)
      .replace('T', ' ')
      .replace(',', '');
  }

  /**
   * Valoriza los movimientos de un filtro ya armado con el precio vigente en
   * la fecha de cada uno.
   *
   * El importe guardado en el kardex se queda como respaldo para el material
   * que todavia no aparece en ninguna compra ni ingreso; en cuanto aparece,
   * manda la linea de tiempo para que la misma salida valga lo mismo en la
   * pantalla, en el PDF y en el Excel.
   *
   * Lo registrado desde el corte FIFO (`fifo_origen` nulo) ya trae en el
   * kardex el costo de las capas que consumio, y ese es el que se informa.
   */
  private async valueKardexMovements(qb: SelectQueryBuilder<Kardex>) {
    const rows = await qb
      .select([
        'kardex.producto_id AS producto_id',
        'kardex.bodega_id AS bodega_id',
        'kardex.fecha AS fecha',
        'kardex.entrada_cantidad AS entrada_cantidad',
        'kardex.salida_cantidad AS salida_cantidad',
        'kardex.costo_unitario AS costo_unitario',
        'kardex.costo_total AS costo_total',
        'kardex.is_deleted AS is_deleted',
        'kardex.fifo_origen AS fifo_origen',
      ])
      .getRawMany<Record<string, unknown>>();

    const byProduct = new Map<
      string,
      {
        costoEntradas: number;
        costoSalidas: number;
        cantidad: number;
        importe: number;
        costoUnitario: number;
      }
    >();
    const totals = { costoEntradas: 0, costoSalidas: 0 };

    if (!rows.length) return { byProduct, totals };

    const productIds = [
      ...new Set(rows.map((row) => this.toText(row.producto_id)).filter(Boolean)),
    ];
    const timeline = await MaterialPriceTimeline.load(
      this.dataSource,
      productIds,
    );

    for (const row of rows) {
      const productoId = this.toText(row.producto_id);
      if (!productoId) continue;
      const annulled =
        row.is_deleted === true ||
        ['true', 't', '1'].includes(this.toText(row.is_deleted).toLowerCase());
      if (annulled) continue;

      const entrada = this.toNumber(row.entrada_cantidad, 0);
      const salida = this.toNumber(row.salida_cantidad, 0);
      const cantidad = entrada + salida;
      if (cantidad <= 0) continue;

      const historico = timeline.priceAt(
        productoId,
        row.fecha as Date,
        this.toText(row.bodega_id) || null,
      );
      const almacenado = this.toNumber(row.costo_unitario, 0);
      const totalAlmacenado = Math.abs(this.toNumber(row.costo_total, 0));
      const respaldo =
        almacenado > 0
          ? almacenado
          : cantidad > 0 && totalAlmacenado > 0
            ? totalAlmacenado / cantidad
            : 0;
      // Desde el corte FIFO el kardex guarda el costo real de las capas que
      // salieron: ese manda. Lo anterior sigue valorizandose como antes.
      const costeadoFifo = row.fifo_origen === null || row.fifo_origen === undefined;
      const precio = costeadoFifo ? respaldo : historico ?? respaldo;

      const bucket = byProduct.get(productoId) ?? {
        costoEntradas: 0,
        costoSalidas: 0,
        cantidad: 0,
        importe: 0,
        costoUnitario: 0,
      };
      bucket.costoEntradas += entrada * precio;
      bucket.costoSalidas += salida * precio;
      bucket.cantidad += cantidad;
      bucket.importe += cantidad * precio;
      bucket.costoUnitario =
        bucket.cantidad > 0 ? bucket.importe / bucket.cantidad : precio;
      byProduct.set(productoId, bucket);

      totals.costoEntradas += entrada * precio;
      totals.costoSalidas += salida * precio;
    }

    return { byProduct, totals };
  }

  /**
   * Stock que tenia cada material justo antes del rango consultado.
   *
   * Antes se leia el `saldo_cantidad` del ultimo kardex anterior a la fecha.
   * Un material sin kardex previo -- porque su existencia se cargo por
   * inventario inicial o porque su historia empieza dentro del rango --
   * arrancaba en cero, y una sola salida lo dejaba en -1 mientras la bodega
   * seguia mostrando 5. El reporte contradecia al stock, y el que estaba bien
   * era el stock.
   *
   * Ahora se cuenta al reves: se parte del stock REAL de la bodega, que es el
   * dato autoritativo, y se deshacen los movimientos ocurridos desde la fecha
   * de corte hasta hoy. Da igual si el kardex tiene historia anterior o no.
   *
   *   stock_inicial = stock_hoy - entradas(desde la fecha) + salidas(desde la fecha)
   */
  private async getOpeningBalancesByWarehouse(
    productIds: string[],
    fromDate: Date,
    sucursalId?: string | null,
    warehouseId?: string | null,
  ) {
    const out = new Map<string, Map<string, KardexWarehouseBalance>>();
    if (!productIds.length) return out;

    const stockQb = this.stockRepo
      .createQueryBuilder('stock')
      .leftJoin(
        Bodega,
        'bodega',
        'bodega.id = stock.bodega_id AND bodega.is_deleted = false',
      )
      .where('stock.is_deleted = false')
      .andWhere('stock.producto_id IN (:...productIds)', { productIds });

    if (sucursalId) {
      stockQb.andWhere('bodega.sucursal_id = :sucursalId', { sucursalId });
    }
    if (warehouseId) {
      stockQb.andWhere('stock.bodega_id = :warehouseId', { warehouseId });
    }

    stockQb.select([
        'stock.producto_id AS producto_id',
        'stock.bodega_id AS bodega_id',
        'bodega.codigo AS bodega_codigo',
        'bodega.nombre AS bodega_nombre',
        'bodega.es_chatarra AS bodega_es_chatarra',
        'COALESCE(SUM(stock.stock_actual), 0) AS stock_actual',
      ])
      .groupBy('stock.producto_id, stock.bodega_id, bodega.codigo, bodega.nombre, bodega.es_chatarra');

    // Movimientos desde la fecha de corte hasta HOY, no solo hasta el fin del
    // rango: el stock de la bodega es de hoy, asi que hay que deshacer todo lo
    // que paso despues del corte para llegar al saldo de ese dia.
    const movementQb = this.createMaterialKardexQuery()
      .where('kardex.is_deleted = false')
      .andWhere('kardex.producto_id IN (:...productIds)', { productIds })
      .andWhere('kardex.fecha >= :fromDate', { fromDate });

    this.applyVisibleKardexTransactionFilter(movementQb);

    if (sucursalId) {
      movementQb.andWhere('bodega.sucursal_id = :sucursalId', { sucursalId });
    }
    if (warehouseId) {
      movementQb.andWhere(`${MATERIAL_REPORT_WAREHOUSE_ID} = :warehouseId`, { warehouseId });
    }

    movementQb.select([
        'kardex.producto_id AS producto_id',
        `${MATERIAL_REPORT_WAREHOUSE_ID} AS bodega_id`,
        'bodega.codigo AS bodega_codigo',
        'bodega.nombre AS bodega_nombre',
        'bodega.es_chatarra AS bodega_es_chatarra',
        'COALESCE(SUM(kardex.entrada_cantidad), 0) AS entradas',
        'COALESCE(SUM(kardex.salida_cantidad), 0) AS salidas',
      ])
      .groupBy(`kardex.producto_id, ${MATERIAL_REPORT_WAREHOUSE_ID}, bodega.codigo, bodega.nombre, bodega.es_chatarra`);

    const [stockRows, movementRows] = await Promise.all([
      stockQb.getRawMany<Record<string, unknown>>(),
      movementQb.getRawMany<Record<string, unknown>>(),
    ]);
    for (const row of stockRows) {
      this.getWarehouseBalance(out, row).stock_inicial = this.toNumber(row.stock_actual, 0);
    }
    for (const row of movementRows) {
      const balance = this.getWarehouseBalance(out, row);
      balance.stock_inicial += this.toNumber(row.salidas, 0) - this.toNumber(row.entradas, 0);
    }
    for (const warehouses of out.values()) {
      for (const balance of warehouses.values()) {
        balance.stock_inicial = Math.max(balance.stock_inicial, 0);
        balance.stock_final = balance.stock_inicial;
      }
    }

    return out;
  }

  private getWarehouseBalance(
    byProduct: Map<string, Map<string, KardexWarehouseBalance>>,
    row: Record<string, unknown>,
  ) {
    const productId = this.toText(row.producto_id);
    const warehouseId = this.toText(row.bodega_id);
    let warehouses = byProduct.get(productId);
    if (!warehouses) {
      warehouses = new Map();
      byProduct.set(productId, warehouses);
    }
    let balance = warehouses.get(warehouseId);
    if (!balance) {
      balance = {
        bodega_id: warehouseId,
        bodega: [this.toText(row.bodega_codigo), this.toText(row.bodega_nombre)]
          .filter(Boolean).join(' - ') || 'Sin bodega',
        es_chatarra: row.bodega_es_chatarra === true,
        stock_inicial: 0,
        entradas: 0,
        salidas: 0,
        stock_final: 0,
      };
      warehouses.set(warehouseId, balance);
    }
    return balance;
  }

  /**
   * Al consultar un documento anulado, sus lineas y los catalogos que
   * referencia tambien quedaron marcados como borrados: si se filtraran, el
   * documento se abriria vacio.
   */
  private async hydrateMovementDocuments(
    rows: MovimientoInventario[],
    includeAnnulled = false,
    historicalWarehouseId?: string,
  ) {
    if (!rows.length) return [];

    const movementIds = rows.map((item) => item.id);
    const warehouseIds = [
      ...new Set(
        rows
          .flatMap((item) => [item.bodega_origen_id, item.bodega_destino_id])
          .filter((value): value is string => Boolean(value)),
      ),
    ];

    const [details, warehouses] = await Promise.all([
      this.movimientoDetRepo.find({
        where: movementIds.map((movimientoId) =>
          includeAnnulled
            ? { movimiento_id: movimientoId }
            : { movimiento_id: movimientoId, is_deleted: false },
        ),
        order: { created_at: 'ASC' },
      }),
      warehouseIds.length
        ? this.bodegaRepo.find({
            where: warehouseIds.map((id) =>
              includeAnnulled || id === historicalWarehouseId ? { id } : { id, is_deleted: false },
            ),
          })
        : Promise.resolve([] as Bodega[]),
    ]);

    const productIds = [
      ...new Set(details.map((item) => item.producto_id).filter(Boolean)),
    ];
    const unitIds = [
      ...new Set(
        details
          .map((item) => item.unidad_medida_id)
          .filter((value): value is string => Boolean(value)),
      ),
    ];
    const [products, units] = await Promise.all([
      productIds.length
        ? this.productoRepo.find({
            where: productIds.map((id) =>
              includeAnnulled ? { id } : { id, is_deleted: false },
            ),
          })
        : Promise.resolve([] as Producto[]),
      unitIds.length
        ? this.unidadRepo.find({
            where: unitIds.map((id) =>
              includeAnnulled ? { id } : { id, is_deleted: false },
            ),
          })
        : Promise.resolve([] as UnidadMedida[]),
    ]);

    const detailMap = details.reduce(
      (acc, item) => {
        (acc[item.movimiento_id] ??= []).push(item);
        return acc;
      },
      {} as Record<string, MovimientoInventarioDet[]>,
    );
    const annulledTransferMap =
      await this.getAnnulledTransfersByMovement(movementIds);
    const warehouseMap = new Map(warehouses.map((item) => [item.id, item]));
    const productMap = new Map(products.map((item) => [item.id, item]));
    const unitMap = new Map(units.map((item) => [item.id, item]));

    return rows.map((item) => {
      const sourceWarehouse = item.bodega_origen_id
        ? warehouseMap.get(item.bodega_origen_id)
        : null;
      const destinationWarehouse = item.bodega_destino_id
        ? warehouseMap.get(item.bodega_destino_id)
        : null;
      const detailRows = (detailMap[item.id] ?? []).map((detail) => {
        const product = productMap.get(detail.producto_id);
        const unit = detail.unidad_medida_id
          ? unitMap.get(detail.unidad_medida_id)
          : null;
        return {
          id: detail.id,
          producto_id: detail.producto_id,
          producto_codigo: this.toText(product?.codigo),
          producto_nombre: this.toText(product?.nombre),
          unidad_label: this.toText(unit?.nombre),
          cantidad: this.toNumber(detail.cantidad, 0),
          costo_unitario: this.toNumber(detail.costo_unitario, 0),
          descuento: this.toNumber(detail.descuento, 0),
          porcentaje_descuento: this.toNumber(detail.porcentaje_descuento, 0),
          subtotal_costo: this.toNumber(detail.subtotal_costo, 0),
          iva_porcentaje: this.toNumber(detail.iva_porcentaje, 0),
          iva_total: this.toNumber(detail.iva_total, 0),
          total_linea:
            this.toNumber(detail.subtotal_costo, 0) +
            this.toNumber(detail.iva_total, 0),
          // El neto se calcula aqui para que la pantalla y el PDF no tengan
          // que repetir la division cada uno por su lado.
          costo_unitario_neto:
            this.toNumber(detail.cantidad, 0) > 0
              ? this.toNumber(detail.subtotal_costo, 0) /
                this.toNumber(detail.cantidad, 0)
              : 0,
          condicion_material: this.toText(detail.condicion_material) || 'NUEVO',
          lote: this.toText(detail.lote) || null,
          serie: this.toText(detail.serie) || null,
          fecha_vencimiento: this.toText(detail.fecha_vencimiento) || null,
          observacion: this.toText(detail.observacion) || null,
        };
      });
      return {
        ...item,
        ...this.resolveDocumentAnnulment(item, annulledTransferMap),
        // Misma limpieza que en el detalle del kardex: la lista de documentos
        // agregados se guarda pero no se muestra.
        observacion: this.stripAggregatedDocumentList(item.observacion) || null,
        fecha_movimiento: this.formatDateTimeForClient(item.fecha_movimiento),
        created_at: this.formatDateTimeForClient(item.created_at),
        updated_at: this.formatDateTimeForClient(item.updated_at),
        tipo_documento_label: this.resolveDocumentTypeLabel(item),
        bodega_label: this.resolveDocumentWarehouseLabel(
          item,
          sourceWarehouse,
          destinationWarehouse,
        ),
        total_items: detailRows.length,
        total_cantidad: detailRows.reduce(
          (sum, detail) => sum + this.toNumber(detail.cantidad, 0),
          0,
        ),
        // Pie del documento, con el mismo desglose que una orden de compra. Se
        // suma desde el detalle en vez de guardarse en la cabecera: son la
        // misma cifra y una copia acaba desviandose de la otra.
        //
        // `subtotal_neto` es lo que vale la mercaderia y es lo que cuadra con
        // `total_costos`; `total_documento` es lo que se paga, IVA incluido.
        subtotal_bruto: detailRows.reduce(
          (sum, detail) =>
            sum + this.toNumber(detail.subtotal_costo, 0) + this.toNumber(detail.descuento, 0),
          0,
        ),
        descuento_total: detailRows.reduce(
          (sum, detail) => sum + this.toNumber(detail.descuento, 0),
          0,
        ),
        subtotal_neto: detailRows.reduce(
          (sum, detail) => sum + this.toNumber(detail.subtotal_costo, 0),
          0,
        ),
        iva_total: detailRows.reduce(
          (sum, detail) => sum + this.toNumber(detail.iva_total, 0),
          0,
        ),
        total_documento: detailRows.reduce(
          (sum, detail) => sum + this.toNumber(detail.total_linea, 0),
          0,
        ),
        detalles: detailRows,
      };
    });
  }

  /**
   * Un documento de bodega tambien queda anulado cuando se anula la
   * transferencia que lo genero, aunque su propio registro siga activo.
   */
  private async getAnnulledTransfersByMovement(movementIds: string[]) {
    const map = new Map<string, TransferenciaBodega>();
    if (!movementIds.length) return map;

    const transfers = await this.dataSource
      .getRepository(TransferenciaBodega)
      .createQueryBuilder('transferencia')
      .where(
        '(transferencia.movimiento_salida_id IN (:...movementIds) OR transferencia.movimiento_ingreso_id IN (:...movementIds))',
        { movementIds },
      )
      .andWhere(
        `(
          transferencia.is_deleted = true
          OR UPPER(TRIM(COALESCE(transferencia.estado, ''))) IN (:...annulledStates)
        )`,
        { annulledStates: ANNULLED_STATES },
      )
      .getMany();

    for (const transfer of transfers) {
      for (const movementId of [
        transfer.movimiento_salida_id,
        transfer.movimiento_ingreso_id,
      ]) {
        if (movementId) map.set(movementId, transfer);
      }
    }

    return map;
  }

  private resolveDocumentAnnulment(
    item: MovimientoInventario,
    annulledTransferMap: Map<string, TransferenciaBodega>,
  ) {
    const own = buildAnnulmentInfo(item);
    if (own.anulado) return own;
    const transfer = annulledTransferMap.get(item.id);
    return transfer ? buildAnnulmentInfo(transfer) : own;
  }

  private resolveDocumentTypeLabel(item: MovimientoInventario) {
    if (
      String(item.tipo_movimiento || '').toUpperCase() === 'SALIDA' &&
      this.toText(item.work_order_id)
    ) {
      return 'Egreso por orden de trabajo';
    }
    const documentNumber = this.toText(item.numero_documento).toUpperCase();
    if (documentNumber.startsWith('IB-')) return 'Ingreso de bodega';
    if (documentNumber.startsWith('EB-')) return 'Egreso de bodega';
    if (String(item.tipo_movimiento || '').toUpperCase() === 'INGRESO') {
      return 'Ingreso de bodega';
    }
    if (String(item.tipo_movimiento || '').toUpperCase() === 'SALIDA') {
      return 'Egreso de bodega';
    }
    return 'Documento de bodega';
  }

  private resolveDocumentWarehouseLabel(
    item: MovimientoInventario,
    sourceWarehouse?: Bodega | null,
    destinationWarehouse?: Bodega | null,
  ) {
    const target =
      String(item.tipo_movimiento || '').toUpperCase() === 'INGRESO'
        ? destinationWarehouse
        : sourceWarehouse;
    if (!target) return 'Sin bodega';
    return [this.toText(target.codigo), this.toText(target.nombre)]
      .filter(Boolean)
      .join(' - ');
  }

  private async generateMovementDocumentCode(
    manager: EntityManager,
    prefix: 'IB' | 'EB',
  ) {
    const movementRows = await manager.find(MovimientoInventario, {
      where: { is_deleted: false },
      select: { numero_documento: true },
      take: 500,
      order: { created_at: 'DESC' },
    });
    const orderRows =
      prefix === 'IB'
        ? await manager.find(OrdenCompra, {
            where: { is_deleted: false },
            select: { referencia: true },
            take: 500,
            order: { created_at: 'DESC' },
          })
        : [];
    const values = [
      ...movementRows.map((item) => this.toText(item.numero_documento)),
      ...orderRows.map((item) => this.toText(item.referencia)),
    ];
    const maxNumber = values.reduce((max, current) => {
      const match = new RegExp(`^${prefix}-(\\d{8})$`, 'i').exec(current);
      const numeric = match ? Number(match[1]) : 0;
      return numeric > max ? numeric : max;
    }, 0);
    return `${prefix}-${String(maxNumber + 1).padStart(8, '0')}`;
  }

  private resolveDocumentCode(row: Record<string, unknown>) {
    const directDocument = this.toText(row.movimiento_numero_documento);
    if (directDocument) return directDocument;
    const tipo = this.normalizeMovementType(row.tipo_movimiento);
    if (tipo === 'INGRESO') return 'IB-SIN CODIGO';
    if (tipo === 'SALIDA') return 'EB-SIN CODIGO';
    return 'SIN CODIGO';
  }

  private resolveMovementConcept(row: Record<string, unknown>) {
    const tipoDocumento = this.toText(
      row.movimiento_tipo_documento,
    ).toUpperCase();
    const tipo = this.normalizeMovementType(row.tipo_movimiento);
    const referencia = this.toText(row.movimiento_referencia).toUpperCase();
    const workOrderId = this.toText(row.movimiento_work_order_id);
    if (tipoDocumento === 'INGRESO_BODEGA') {
      if (referencia.startsWith('TB-')) return 'IN-TRANSFERENCIAS';
      if (referencia.startsWith('OC-') || referencia.startsWith('IB-')) {
        return 'IN-BODEGA';
      }
      return 'IN-BODEGA';
    }
    if (tipoDocumento === 'EGRESO_BODEGA') {
      if (workOrderId || referencia.startsWith('OT-')) {
        return 'EG-ORDEN TRABAJO';
      }
      if (referencia.startsWith('TB-')) return 'EG-TRANSFERENCIAS';
      return 'EG-BODEGA';
    }
    if (tipoDocumento === 'TRANSFERENCIA_BODEGA') {
      return tipo === 'INGRESO' ? 'IN-TRANSFERENCIAS' : 'EG-TRANSFERENCIAS';
    }
    if (tipoDocumento === 'ORDEN_COMPRA') {
      return 'IN-ORDEN_COMPRA';
    }
    if (tipo === 'SALIDA' && (workOrderId || referencia.startsWith('OT-'))) {
      return 'EG-ORDEN TRABAJO';
    }
    if (tipo === 'INGRESO') return 'IN-MANUAL';
    if (tipo === 'SALIDA') return 'EG-MANUAL';
    return 'MOVIMIENTO';
  }

  async registerManualMovement(payload: ManualMovementPayload) {
    return this.createMovementDocument({
      tipo_movimiento: payload.tipo_movimiento,
      bodega_id: payload.bodega_id,
      observacion: payload.observacion,
      created_by: payload.created_by,
      updated_by: payload.updated_by,
      detalles: [
        {
          producto_id: payload.producto_id,
          cantidad: payload.cantidad,
          condicion_material: payload.condicion_material,
          observacion: payload.observacion,
        },
      ],
    });
  }

  async importInventoryWorkbook(
    buffer: Buffer,
    options?: {
      requestedBy?: string | null;
      originalName?: string | null;
      mimeType?: string | null;
      onProgress?: (progress: InventoryImportProgress) => Promise<void> | void;
    },
  ) {
    const workbook = this.readInventoryWorkbook(buffer, options);
    const firstSheetName =
      workbook.SheetNames.find(
        (name) =>
          this.normalizeHeader(name) ===
          this.normalizeHeader('INVENTARIO_CARGA'),
      ) ??
      workbook.SheetNames.find(
        (name) =>
          this.normalizeHeader(name) !== this.normalizeHeader('INSTRUCCIONES'),
      ) ??
      workbook.SheetNames[0];
    if (!firstSheetName) {
      throw new BadRequestException(
        'El archivo no contiene hojas válidas para importar.',
      );
    }

    const sheet = workbook.Sheets[firstSheetName];
    if (!sheet) {
      throw new BadRequestException(
        'No se pudo leer la hoja principal del Excel.',
      );
    }

    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
      defval: '',
    });

    if (!rows.length) {
      throw new BadRequestException('El archivo no contiene filas de datos.');
    }

    const summary: ImportInventorySummary = {
      procesados: 0,
      omitidos: 0,
      creados: 0,
      actualizados: 0,
      ingresos: 0,
      salidas: 0,
      errores: [],
    };

    const userName = this.toText(options?.requestedBy) || 'SYSTEM';
    const changedStockIds = new Set<string>();

    await options?.onProgress?.({
      currentIndex: 0,
      totalRows: rows.length,
      currentStep: `Preparando ${rows.length} fila(s) para importar.`,
    });

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];

      if (this.shouldSkipInventoryValidationRow(row)) {
        summary.omitidos += 1;
      } else {
        try {
          const processed = await this.importInventoryRowNormalized(
            row,
            userName,
            summary,
            changedStockIds,
          );
          if (processed) summary.procesados += 1;
          else summary.omitidos += 1;
        } catch (error: unknown) {
          const errorMessage =
            error instanceof Error ? error.message : 'No se pudo importar.';
          summary.errores.push(`Fila ${index + 2}: ${errorMessage}`);
        }
      }

      await options?.onProgress?.({
        currentIndex: index + 1,
        totalRows: rows.length,
        currentStep: `Procesando fila ${index + 2} de ${rows.length + 1}.`,
      });
    }

    return {
      ...summary,
      hoja: firstSheetName,
      total_filas: rows.length,
      stock_ids: [...changedStockIds],
    };
  }

  async startInventoryImport(
    file: {
      buffer?: Buffer;
      originalname?: string | null;
      mimetype?: string | null;
    },
    options?: {
      requestedBy?: string | null;
    },
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException(
        'Debes adjuntar un archivo CSV o Excel válido.',
      );
    }

    const jobId = randomUUID();
    const sourceFileName =
      this.toText(file.originalname) || `inventario-${jobId}.csv`;
    const storedFileName = sourceFileName.replace(/[\\/:*?"<>|]+/g, '_');
    const targetDir = join(this.importRoot, jobId);
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(targetDir, storedFileName), file.buffer);

    const job: InventoryImportJobState = {
      id: jobId,
      status: 'QUEUED',
      progress: 0,
      source_file_name: sourceFileName,
      stored_file_name: storedFileName,
      requested_by: this.toText(options?.requestedBy) || 'SYSTEM',
      created_at: new Date().toISOString(),
      started_at: null,
      finished_at: null,
      current_step: 'Archivo recibido. Esperando procesamiento.',
      current_index: 0,
      total_rows: 0,
      summary: null,
      error_message: null,
    };

    this.importJobs.set(jobId, job);
    void this.notifyMaintenanceImportLifecycle('started', jobId);

    setImmediate(() => {
      void this.runInventoryImportJob(jobId, file.buffer!, {
        requestedBy: options?.requestedBy,
        originalName: file.originalname,
        mimeType: file.mimetype,
      });
    });

    return job;
  }

  getInventoryImportJob(jobId: string) {
    const job = this.importJobs.get(jobId);
    if (!job) {
      throw new NotFoundException(
        'La carga de inventario solicitada no existe.',
      );
    }
    return job;
  }

  getActiveInventoryImportSummary() {
    const activeJobs = [...this.importJobs.values()]
      .filter((job) => ['QUEUED', 'PROCESSING'].includes(job.status))
      .sort(
        (a, b) =>
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
      );

    return {
      active: activeJobs.length > 0,
      total_jobs: activeJobs.length,
      jobs: activeJobs.map((job) => ({
        id: job.id,
        status: job.status,
        progress: job.progress,
        source_file_name: job.source_file_name,
        requested_by: job.requested_by,
        created_at: job.created_at,
        started_at: job.started_at,
        current_step: job.current_step,
        current_index: job.current_index,
        total_rows: job.total_rows,
      })),
    };
  }

  getImportTemplateBuffer() {
    const headers = [
      'Codigo Sucursal',
      'Sucursal',
      'Codigo Bodega',
      'Bodega',
      'Direccion Bodega',
      'Bodega Principal',
      'Bodega Default Compra',
      'Bodega Chatarra',
      'Codigo Linea',
      'Linea',
      'Codigo Categoria',
      'Categoria',
      'Descripcion Categoria',
      'Marca',
      'Codigo Unidad',
      'Unidad',
      'Abreviatura Unidad',
      'Codigo Material',
      'Material',
      'Descripcion Producto',
      'Registro Sanitario',
      'SKU',
      'Codigo Barras',
      'Tipo Producto',
      'Seccion',
      'Nivel',
      'Es Aceite',
      'Por Contenedores',
      'Es Servicio',
      'Requiere Lote',
      'Requiere Serie',
      'Ultimo Costo',
      'Costo Promedio',
      'Precio Referencial',
      'Porcentaje Utilidad',
      'Stock Actual',
      'Stock Nuevo',
      'Stock Usado',
      'Stock Critico',
      'Stock Fisico',
      'Stock Minimo Bodega',
      'Stock Maximo Bodega',
      'Stock Contenedores',
      'Stock Minimo Global',
    ];

    const sample = {
      'Codigo Sucursal': 'SUC-001',
      Sucursal: 'MATRIZ',
      'Codigo Bodega': 'BOD-001',
      Bodega: 'BODEGA PRINCIPAL',
      'Direccion Bodega': 'Km 1 Via Principal',
      'Bodega Principal': 'S',
      'Bodega Default Compra': 'S',
      'Bodega Chatarra': 'N',
      'Codigo Linea': 'MNT',
      Linea: 'MANTENIMIENTO',
      'Codigo Categoria': 'HER',
      Categoria: 'HERRAMIENTAS',
      'Descripcion Categoria': 'Herramientas y consumibles de mantenimiento',
      Marca: 'GULF',
      'Codigo Unidad': 'UND',
      Unidad: 'UNIDAD',
      'Abreviatura Unidad': 'UND',
      'Codigo Material': '175',
      Material: 'PROBADOR DE TIERRA DIGITAL',
      'Descripcion Producto': 'Probador de tierra digital para mantenimiento',
      'Registro Sanitario': '',
      SKU: 'SKU-175',
      'Codigo Barras': '7750000001750',
      'Tipo Producto': 'Mercaderia',
      Seccion: 'MATERIAL VARIOS',
      Nivel: 'GENERAL',
      'Es Aceite': 'N',
      'Por Contenedores': 'N',
      'Es Servicio': 'N',
      'Requiere Lote': 'N',
      'Requiere Serie': 'N',
      'Ultimo Costo': 25.5,
      'Costo Promedio': 25.5,
      'Precio Referencial': 35,
      'Porcentaje Utilidad': 37.25,
      'Stock Actual': 80,
      'Stock Nuevo': 80,
      'Stock Usado': 0,
      'Stock Critico': 0,
      'Stock Fisico': 80,
      'Stock Minimo Bodega': 2,
      'Stock Maximo Bodega': 10000,
      'Stock Contenedores': 0,
      'Stock Minimo Global': 2,
    };

    const instructions = XLSX.utils.aoa_to_sheet([
      ['FORMATO DE CARGA MASIVA DE INVENTARIO'],
      [
        'Usa la hoja INVENTARIO_CARGA. Codigo Sucursal, Codigo Bodega, Codigo Material y Material son obligatorios.',
      ],
      [
        'Si sucursal, bodega, linea, categoria, marca o unidad no existen, el sistema los crea automaticamente.',
      ],
      [
        'La bodega se valida por Codigo Sucursal + Codigo Bodega. Si la sucursal o la bodega ya existen, se reutilizan sin modificar sus datos; solo se crean cuando no existen.',
      ],
      [
        'Stock Minimo Bodega: si llega en 0 se normaliza a 2. Stock Maximo Bodega: si llega en 0 se normaliza a 10000.',
      ],
      [
        'El stock actual del archivo se compara con el stock vigente y el sistema genera el ajuste como ingreso o salida.',
      ],
    ]);

    const dictionary = XLSX.utils.aoa_to_sheet([
      ['Campo', 'Uso'],
      [
        'Codigo Sucursal',
        'Obligatorio. Crea la sucursal si no existe; si existe, la reutiliza sin editarla.',
      ],
      [
        'Codigo Bodega',
        'Obligatorio. Crea la bodega dentro de la sucursal si no existe; si existe, la reutiliza sin editarla.',
      ],
      [
        'Codigo Material',
        'Obligatorio. Identificador unico del producto/material.',
      ],
      ['Material', 'Obligatorio. Nombre del producto/material.'],
      ['Codigo Linea / Linea', 'Crea o actualiza la linea del producto.'],
      [
        'Codigo Categoria / Categoria',
        'Crea o actualiza la categoria del producto.',
      ],
      ['Marca', 'Crea o asigna la marca del producto.'],
      ['Codigo Unidad / Unidad', 'Crea o asigna la unidad de medida.'],
      ['SKU / Codigo Barras', 'Campos comerciales del producto.'],
      [
        'Es Aceite / Es Servicio / Requiere Lote / Requiere Serie',
        'Valores aceptados: S, SI, TRUE, 1, N, NO, FALSE, 0.',
      ],
      [
        'Stock Actual',
        'Stock objetivo total. Se compara contra el stock vigente y genera ingreso o egreso en Kardex.',
      ],
      [
        'Stock Nuevo / Stock Usado / Stock Critico',
        'Opcional. Definen el desglose del stock. El total debe ser la suma de los tres; el critico se utiliza cuando nuevo y usado estan en cero.',
      ],
      ['Stock Fisico', 'Opcional. Si se omite, toma el Stock Actual.'],
    ]);

    const worksheet = XLSX.utils.json_to_sheet([sample], {
      header: headers,
      skipHeader: false,
    });

    instructions['!cols'] = [{ wch: 140 }];
    dictionary['!cols'] = [{ wch: 34 }, { wch: 110 }];
    worksheet['!cols'] = headers.map((header) => ({
      wch: Math.max(header.length + 4, 20),
    }));

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, instructions, 'INSTRUCCIONES');
    XLSX.utils.book_append_sheet(workbook, dictionary, 'DICCIONARIO');
    XLSX.utils.book_append_sheet(workbook, worksheet, 'INVENTARIO_CARGA');

    return XLSX.write(workbook, {
      type: 'buffer',
      bookType: 'xlsx',
    }) as Buffer;
  }

  private normalizeMovementType(value: unknown): MovementType | null {
    const raw = this.toText(value).toUpperCase();
    if (raw === 'INGRESO') return 'INGRESO';
    if (raw === 'SALIDA') return 'SALIDA';
    return null;
  }

  private toNumber(value: unknown, fallback = 0) {
    if (value === null || value === undefined) return fallback;
    const normalizedText = this.toText(value).replace(/\s+/g, '');
    if (!normalizedText) return fallback;

    const hasComma = normalizedText.includes(',');
    const hasDot = normalizedText.includes('.');
    let raw = normalizedText;

    if (hasComma && hasDot) {
      const lastComma = normalizedText.lastIndexOf(',');
      const lastDot = normalizedText.lastIndexOf('.');
      raw =
        lastComma > lastDot
          ? normalizedText.replace(/\./g, '').replace(/,/g, '.')
          : normalizedText.replace(/,/g, '');
    } else if (hasComma) {
      raw = normalizedText.replace(/,/g, '.');
    }

    raw = raw.replace(/[^0-9.-]/g, '');
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  private toText(value: unknown) {
    if (value == null) return '';
    if (typeof value === 'string') return this.repairText(value);
    if (
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      typeof value === 'bigint'
    ) {
      return this.repairText(String(value));
    }
    if (value instanceof Date) return value.toISOString();
    return '';
  }

  private toFixedText(value: number, decimals: number) {
    return Number.isFinite(value) ? value.toFixed(decimals) : '0';
  }

  /**
   * Precio de entrada valido: un numero positivo. Vacio, cero o basura significa
   * "no lo fijo", y el costo se sigue resolviendo desde el material.
   */
  /**
   * Saldo antes y despues de cada movimiento.
   *
   * `kardex.saldo_cantidad` guarda el saldo que tenia la fila al escribirse,
   * por bodega y por condicion, asi que no cuadra con lo que se esta mirando
   * en cuanto la consulta filtra por bodega o por tipo: en pantalla se veia
   * saltar 36 -> 0 -> 12 -> 0 sin que las cifras se encadenaran.
   *
   * Aqui se recorre la lista en orden cronologico partiendo de la existencia
   * inicial del rango -- la misma que muestra el resumen -- y cada fila se
   * queda con el saldo con el que llego y con el que salio. Asi la columna
   * final de una fila es la inicial de la siguiente, que es lo que se espera
   * de un kardex.
   *
   * La lista llega en orden cronologico, asi que se recorre de principio a
   * fin.
   */
  private applyRunningBalanceToMovements(
    movements: Array<Record<string, unknown>>,
    stockInicial: number,
  ) {
    let saldo = this.toNumber(stockInicial, 0);
    for (const movement of movements) {
      if (!movement) continue;
      const entrada = this.toNumber(movement.entrada, 0);
      const salida = this.toNumber(movement.salida, 0);
      // Un movimiento anulado no movio existencias: se muestra con el saldo
      // intacto en vez de descuadrar todo lo que viene despues.
      const anulado = movement.anulado === true;
      const inicial = saldo;
      const final = anulado ? saldo : saldo + entrada - salida;
      movement.stock_inicial = inicial;
      movement.stock_final = final;
      // `stock` se conserva por compatibilidad y pasa a ser el saldo final,
      // que es lo que la columna decia representar.
      movement.stock = final;
      saldo = final;
    }
    return movements;
  }

  /**
   * Quita de un texto la coletilla "[Incluye EB-000..., EB-000...]".
   *
   * Cuando una orden de trabajo entrega material en varias tandas, el egreso
   * principal guarda en su observacion la lista de los demas documentos. Eso
   * sirve para rastrear, pero en pantalla se come la descripcion: una salida
   * con diez entregas arrastra diez codigos que nadie lee.
   *
   * Solo se recorta al PRESENTAR. El texto completo sigue en
   * `tb_movimiento_inventario.observacion`, que es donde se consulta cuando
   * hace falta seguir el rastro.
   */
  private stripAggregatedDocumentList(value: unknown): string {
    return this.toText(value)
      .replace(/\s*\[\s*Incluye[^\]]*\]/gi, '')
      .trim();
  }

  private resolveIncomeUnitCost(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const parsed = this.toNumber(value, NaN);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return parsed;
  }

  /**
   * Economia de una linea del documento, con el mismo desglose que una orden
   * de compra: precio unitario por cantidad, menos el descuento.
   *
   * El descuento se puede dar como importe o como porcentaje; si vienen los
   * dos manda el importe, igual que en la OC. Nunca puede pasarse del bruto:
   * una linea regalada vale cero, no menos.
   *
   * El NETO es lo que de verdad costo la mercaderia, asi que es el que va al
   * kardex y al costo promedio de la bodega; el bruto se conserva en el
   * detalle porque es lo que tecleo quien recibio.
   */
  private resolveMovementLineAmounts(
    cantidad: number,
    costoUnitarioBruto: number,
    detail: MovementDocumentDetailPayload | null | undefined,
    acceptsDiscount: boolean,
  ): MovementLineAmounts {
    const bruto = cantidad * costoUnitarioBruto;
    const importeSolicitado = acceptsDiscount
      ? Math.max(this.toNumber(detail?.descuento, 0), 0)
      : 0;
    const porcentajeSolicitado = acceptsDiscount
      ? Math.min(Math.max(this.toNumber(detail?.porcentaje_descuento, 0), 0), 100)
      : 0;
    const descuentoCalculado =
      importeSolicitado > 0
        ? importeSolicitado
        : (bruto * porcentajeSolicitado) / 100;
    const descuento = Math.min(Math.max(descuentoCalculado, 0), bruto);
    const subtotal = Math.max(bruto - descuento, 0);
    const ivaPorcentaje = acceptsDiscount
      ? Math.min(Math.max(this.toNumber(detail?.iva_porcentaje, 0), 0), 100)
      : 0;
    const iva = (subtotal * ivaPorcentaje) / 100;

    return {
      costoUnitarioBruto,
      descuento,
      // Se guarda el porcentaje que corresponde al descuento realmente
      // aplicado: si llego un importe, el porcentaje que representa; si llego
      // un porcentaje y hubo que recortarlo contra el bruto, el recortado.
      porcentajeDescuento: bruto > 0 ? (descuento / bruto) * 100 : 0,
      subtotal,
      costoUnitarioNeto: cantidad > 0 ? subtotal / cantidad : 0,
      ivaPorcentaje,
      iva,
      total: subtotal + iva,
    };
  }

  /**
   * Precio por defecto del material: el que se le asigno al crearlo. Es lo que
   * usa una bodega que todavia no tiene precio propio.
   *
   * Se miran los dos campos porque un material puede traer el importe en
   * cualquiera de ellos y el otro en cero; encadenarlos con ?? dejaba que un
   * cero tapara al valor bueno.
   */
  private resolveMaterialDefaultCost(producto?: Producto | null) {
    const averageCost = this.toNumber(producto?.costo_promedio, 0);
    if (averageCost > 0) return averageCost;

    const lastCost = this.toNumber(producto?.ultimo_costo, 0);
    return lastCost > 0 ? lastCost : 0;
  }

  /**
   * El mismo material puede costar distinto en cada bodega, asi que manda el
   * costo de la bodega y el del material queda de respaldo.
   */
  private resolveWarehouseUnitCost(
    producto: Producto,
    stock?: StockBodega | null,
  ) {
    const stockCost = this.toNumber(stock?.costo_promedio_bodega, 0);
    if (stockCost > 0) return stockCost;
    return this.resolveMaterialDefaultCost(producto);
  }

  private normalizeHeader(value: string) {
    return this.repairText(value)
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  private rowValue(row: Record<string, unknown>, headers: string[]) {
    const keys = Object.keys(row);
    for (const header of headers) {
      const match = keys.find(
        (key) => this.normalizeHeader(key) === this.normalizeHeader(header),
      );
      if (match) return row[match];
    }
    return null;
  }

  private rowHasValue(row: Record<string, unknown>, headers: string[]) {
    const value = this.rowValue(row, headers);
    return value !== null && value !== undefined && this.toText(value) !== '';
  }

  private shouldSkipInventoryValidationRow(row: Record<string, unknown>) {
    const status = this.normalizeHeader(
      this.toText(
        this.rowValue(row, [
          'Estado Validacion Kardex',
          'Estado validación Kardex',
        ]),
      ),
    );
    return status === 'incongruente';
  }

  private reconcileInventoryStockBreakdown(input: {
    hasStockActual: boolean;
    hasStockNuevo: boolean;
    hasStockUsado: boolean;
    hasStockCritico: boolean;
    stockActual: number;
    stockNuevo: number;
    stockUsado: number;
    stockCritico: number;
  }) {
    const stockActual = this.toNumber(input.stockActual, 0);
    const stockNuevo = this.toNumber(input.stockNuevo, 0);
    const stockUsado = this.toNumber(input.stockUsado, 0);
    const stockCritico = this.toNumber(input.stockCritico, 0);
    const hasStockCritico = Boolean(input.hasStockCritico);

    if (
      stockActual < 0 ||
      stockNuevo < 0 ||
      stockUsado < 0 ||
      stockCritico < 0
    ) {
      throw new BadRequestException(
        'Los valores de stock no pueden ser negativos.',
      );
    }

    if (!input.hasStockActual) {
      return {
        stockActual: stockNuevo + stockUsado + stockCritico,
        stockNuevo,
        stockUsado,
        stockCritico,
      };
    }

    if (!input.hasStockNuevo && !input.hasStockUsado && !hasStockCritico) {
      return {
        stockActual,
        stockNuevo: stockActual,
        stockUsado: 0,
        stockCritico: 0,
      };
    }

    const breakdownTotal = stockNuevo + stockUsado + stockCritico;
    if (Math.abs(breakdownTotal - stockActual) > 0.000001) {
      throw new BadRequestException(
        `Stock Actual (${stockActual}) debe coincidir con Stock Nuevo + Stock Usado + Stock Critico (${breakdownTotal}).`,
      );
    }
    return {
      stockActual,
      stockNuevo,
      stockUsado,
      stockCritico,
    };
  }

  private toBoolean(value: unknown, fallback = false) {
    const normalized = this.toText(value)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase();
    if (['S', 'SI', 'TRUE', '1', 'YES', 'Y', 'X'].includes(normalized)) {
      return true;
    }
    if (['N', 'NO', 'FALSE', '0'].includes(normalized)) {
      return false;
    }
    return fallback;
  }

  private buildCodeFromLabel(value: string, prefix: string) {
    const normalized = this.repairText(value)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');

    const compact = normalized.slice(0, 24) || 'GENERAL';
    return `${prefix}_${compact}`;
  }

  private isOilLikeProductName(value: unknown) {
    const normalized = this.toText(value)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    return /\baceite\b/.test(normalized);
  }

  private async resolveUnidadMedidaForProduct(
    manager: EntityManager,
    options: {
      codigoUnidad?: string | null;
      nombreUnidad?: string | null;
      abreviaturaUnidad?: string | null;
      tipoUnidad?: string | null;
      productName?: string | null;
      userName: string;
    },
  ) {
    const requestedCode = this.toText(options.codigoUnidad);
    const requestedName =
      this.toText(options.nombreUnidad) || this.toText(options.tipoUnidad);
    const requestedAbbreviation = this.toText(options.abreviaturaUnidad);
    const requestedUnit =
      requestedName || requestedCode || requestedAbbreviation;
    const requestedUnitTokens = [
      requestedCode,
      requestedName,
      requestedAbbreviation,
      this.toText(options.tipoUnidad),
    ]
      .map((value) => value.toUpperCase())
      .filter(Boolean);
    const explicitlyRequestsGallons = requestedUnitTokens.some((value) =>
      ['GALON', 'GALONES', 'GAL', 'GL'].includes(value),
    );
    const prefersGallons =
      explicitlyRequestsGallons ||
      (!requestedUnit && this.isOilLikeProductName(options.productName));

    if (prefersGallons) {
      return this.ensureGallonsUnit(manager, options.userName);
    }

    const unidadNombre = requestedName || requestedCode || 'UNIDAD';
    const unidadCodigo =
      requestedCode || this.buildCodeFromLabel(unidadNombre, 'UM');
    const matchingUnits = await manager.find(UnidadMedida, {
      where: [
        { codigo: unidadCodigo, is_deleted: false },
        { nombre: unidadNombre, is_deleted: false },
        ...(requestedAbbreviation
          ? [{ abreviatura: requestedAbbreviation, is_deleted: false }]
          : []),
      ],
    });
    const matchesValue = (current: unknown, requested: string) =>
      Boolean(requested) &&
      this.normalizeHeader(this.toText(current)) ===
        this.normalizeHeader(requested);
    let unidad =
      matchingUnits.find((item) => matchesValue(item.nombre, unidadNombre)) ??
      matchingUnits.find((item) =>
        matchesValue(item.abreviatura, requestedAbbreviation),
      ) ??
      matchingUnits.find((item) => matchesValue(item.codigo, unidadCodigo));
    if (!unidad) {
      unidad = await manager.save(
        UnidadMedida,
        manager.create(UnidadMedida, {
          status: 'ACTIVE',
          codigo: unidadCodigo,
          nombre: unidadNombre,
          abreviatura: requestedAbbreviation || unidadCodigo,
          es_base: true,
          created_by: options.userName,
          updated_by: options.userName,
        }),
      );
    }
    return unidad;
  }

  private async ensureGallonsUnit(manager: EntityManager, userName: string) {
    let unidad = await manager.findOne(UnidadMedida, {
      where: [
        { nombre: 'GALONES', is_deleted: false },
        { nombre: 'GALON', is_deleted: false },
        { codigo: 'GALONES', is_deleted: false },
        { codigo: 'GALON', is_deleted: false },
        { codigo: 'GAL', is_deleted: false },
        { abreviatura: 'GAL', is_deleted: false },
        { abreviatura: 'GL', is_deleted: false },
      ],
    });

    if (!unidad) {
      unidad = await manager.save(
        UnidadMedida,
        manager.create(UnidadMedida, {
          status: 'ACTIVE',
          codigo: 'GALONES',
          nombre: 'GALONES',
          abreviatura: 'GAL',
          es_base: true,
          created_by: userName,
          updated_by: userName,
        }),
      );
    }

    return unidad;
  }

  private mojibakeScore(value: string) {
    if (!value) return 0;
    const matches = value.match(/Ã.|Â.|â.|�/g);
    return matches?.length ?? 0;
  }

  private repairText(value: string) {
    const text = String(value ?? '')
      .replaceAll(String.fromCharCode(0), '')
      .replace(/^\uFEFF/, '')
      .trim();
    if (!text) return '';

    const candidates = [text];
    try {
      candidates.push(Buffer.from(text, 'latin1').toString('utf8').trim());
    } catch {
      /* noop */
    }

    const best = candidates
      .filter(Boolean)
      .sort((a, b) => this.mojibakeScore(a) - this.mojibakeScore(b))[0];

    return String(best || text).trim();
  }

  private decodeDelimitedText(buffer: Buffer) {
    const utf8 = this.repairText(buffer.toString('utf8'));
    const latin1 = this.repairText(buffer.toString('latin1'));
    return this.mojibakeScore(utf8) <= this.mojibakeScore(latin1)
      ? utf8
      : latin1;
  }

  private readInventoryWorkbook(
    buffer: Buffer,
    options?: { originalName?: string | null; mimeType?: string | null },
  ) {
    const originalName = this.toText(options?.originalName).toLowerCase();
    const mimeType = this.toText(options?.mimeType).toLowerCase();
    const isCsv =
      originalName.endsWith('.csv') ||
      mimeType.includes('csv') ||
      mimeType.includes('text/plain');

    if (isCsv) {
      const csvText = this.decodeDelimitedText(buffer);
      return XLSX.read(csvText, {
        type: 'string',
        raw: false,
      });
    }

    return XLSX.read(buffer, { type: 'buffer', raw: false });
  }

  private resolveInventoryUnitCost(args: {
    costoPromedio: number;
    ultimoCosto: number;
    costoTotal: number;
    stockObjetivo: number;
  }) {
    if (args.costoPromedio > 0) return args.costoPromedio;
    if (args.ultimoCosto > 0) return args.ultimoCosto;
    if (args.costoTotal > 0 && args.stockObjetivo > 0) {
      return args.costoTotal / args.stockObjetivo;
    }
    return 0;
  }

  private async runInventoryImportJob(
    jobId: string,
    buffer: Buffer,
    options?: {
      requestedBy?: string | null;
      originalName?: string | null;
      mimeType?: string | null;
    },
  ) {
    const job = this.importJobs.get(jobId);
    if (!job) return;

    job.status = 'PROCESSING';
    job.progress = 5;
    job.started_at = new Date().toISOString();
    job.current_step = 'Leyendo archivo y preparando importación.';
    job.error_message = null;

    try {
      const summary = await this.importInventoryWorkbook(buffer, {
        ...options,
        onProgress: ({ currentIndex, totalRows, currentStep }) => {
          const currentJob = this.importJobs.get(jobId);
          if (!currentJob) return;
          currentJob.current_index = currentIndex;
          currentJob.total_rows = totalRows;
          currentJob.current_step = currentStep;
          const completion =
            totalRows > 0 ? Math.round((currentIndex / totalRows) * 90) : 0;
          currentJob.progress = Math.min(95, Math.max(10, completion));
        },
      });

      job.status = 'COMPLETED';
      job.progress = 100;
      job.finished_at = new Date().toISOString();
      job.current_step = 'Importación finalizada correctamente.';
      job.summary = summary;
      job.current_index = summary.total_filas;
      job.total_rows = summary.total_filas;
      job.error_message = null;
      this.logger.log(
        `Carga de inventario completada. Job=${jobId} Archivo=${job.source_file_name} Procesados=${summary.procesados} Errores=${summary.errores.length}`,
      );
      await this.notifyMaintenanceRecalculationForStocks(
        summary.stock_ids ?? [],
        'import',
        {
          actorUsername: this.toText(options?.requestedBy) || 'SYSTEM',
          jobId,
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      job.status = 'FAILED';
      job.progress = 100;
      job.finished_at = new Date().toISOString();
      job.current_step = 'La importación finalizó con error.';
      job.error_message = message;
      this.logger.error(
        `Carga de inventario fallida. Job=${jobId} Archivo=${job.source_file_name}: ${message}`,
      );
      await this.notifyMaintenanceImportLifecycle('failed', jobId);
    }
  }

  private async getOrCreateStockRow(
    manager: EntityManager,
    args: {
      bodegaId: string;
      productoId: string;
      costoPromedio: number;
      userName: string;
    },
  ) {
    const existing = await manager.findOne(StockBodega, {
      where: {
        bodega_id: args.bodegaId,
        producto_id: args.productoId,
      },
      lock: { mode: 'pessimistic_write' },
    });

    if (existing) {
      if (
        existing.is_deleted ||
        this.toText(existing.status).toUpperCase() !== 'ACTIVE'
      ) {
        existing.is_deleted = false;
        existing.status = 'ACTIVE';
        existing.deleted_at = null;
        existing.deleted_by = null;
        existing.updated_by = args.userName;
        return manager.save(StockBodega, existing);
      }
      return existing;
    }

    return manager.create(StockBodega, {
      status: 'ACTIVE',
      bodega_id: args.bodegaId,
      producto_id: args.productoId,
      stock_actual: '0.000000',
      stock_nuevo: '0.000000',
      stock_usado: '0.000000',
      stock_critico: '0.000000',
      stock_fisico: '0.000000',
      stock_min_bodega: '0.000000',
      stock_max_bodega: '0.000000',
      stock_min_global: '0.000000',
      stock_contenedores: '0.000000',
      costo_promedio_bodega: this.toFixedText(args.costoPromedio, 4),
      created_by: args.userName,
      updated_by: args.userName,
    });
  }

  private async getOrReactivateMovementProduct(
    manager: EntityManager,
    productId: string,
    userName: string,
  ) {
    const product = await manager.findOne(Producto, {
      where: { id: productId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!product) return null;

    if (
      product.is_deleted ||
      this.toText(product.status).toUpperCase() !== 'ACTIVE'
    ) {
      product.is_deleted = false;
      product.status = 'ACTIVE';
      product.deleted_at = null;
      product.deleted_by = null;
      product.updated_by = userName;
      return manager.save(Producto, product);
    }

    return product;
  }

  private getStockNuevoAmount(stockRow: StockBodega) {
    const actual = this.toNumber(stockRow.stock_actual, 0);
    const usado = this.toNumber(stockRow.stock_usado, 0);
    const critico = this.toNumber(stockRow.stock_critico, 0);
    const nuevo = this.toNumber(stockRow.stock_nuevo, actual - usado - critico);
    if (nuevo > 0 || usado > 0 || critico > 0 || actual === 0) {
      return Math.max(nuevo, 0);
    }
    return Math.max(actual - usado - critico, 0);
  }

  private getStockCriticoAmount(stockRow: StockBodega) {
    return Math.max(this.toNumber(stockRow.stock_critico, 0), 0);
  }

  private setStockBreakdown(
    stockRow: StockBodega,
    stockNuevo: number,
    stockUsado = this.toNumber(stockRow.stock_usado, 0),
    stockCritico = this.toNumber(stockRow.stock_critico, 0),
  ) {
    const normalizedNuevo = Math.max(this.toNumber(stockNuevo, 0), 0);
    const normalizedUsado = Math.max(this.toNumber(stockUsado, 0), 0);
    const normalizedCritico = Math.max(this.toNumber(stockCritico, 0), 0);
    const total = normalizedNuevo + normalizedUsado + normalizedCritico;
    stockRow.stock_nuevo = this.toFixedText(normalizedNuevo, 6);
    stockRow.stock_usado = this.toFixedText(normalizedUsado, 6);
    stockRow.stock_critico = this.toFixedText(normalizedCritico, 6);
    stockRow.stock_actual = this.toFixedText(total, 6);
    return total;
  }

  private applyInventoryImportStockTarget(
    stockRow: StockBodega,
    target: {
      stockActual: number;
      stockNuevo: number;
      stockUsado: number;
      stockCritico: number;
      stockFisico: number;
      stockMinBodega: number;
      stockMaxBodega: number;
      stockMinGlobal: number;
      stockContenedores: number;
      costoPromedio: number;
      userName: string;
    },
  ) {
    const total = this.setStockBreakdown(
      stockRow,
      target.stockNuevo,
      target.stockUsado,
      target.stockCritico,
    );
    if (Math.abs(total - target.stockActual) > 0.000001) {
      throw new BadRequestException(
        `Stock Actual (${target.stockActual}) no coincide con Stock Nuevo + Stock Usado + Stock Critico (${total}).`,
      );
    }

    stockRow.stock_fisico = this.toFixedText(target.stockFisico, 6);
    stockRow.stock_min_bodega = this.toFixedText(target.stockMinBodega, 6);
    stockRow.stock_max_bodega = this.toFixedText(target.stockMaxBodega, 6);
    stockRow.stock_min_global = this.toFixedText(target.stockMinGlobal, 6);
    stockRow.stock_contenedores = this.toFixedText(target.stockContenedores, 6);
    stockRow.costo_promedio_bodega = this.toFixedText(target.costoPromedio, 4);
    stockRow.es_usado = target.stockUsado > 0;
    stockRow.updated_by = target.userName;

    return total;
  }

  private applyNewStockDelta(stockRow: StockBodega, delta: number) {
    const currentNuevo = this.getStockNuevoAmount(stockRow);
    const nextNuevo = currentNuevo + this.toNumber(delta, 0);
    if (nextNuevo < -0.000001) {
      throw new BadRequestException(
        `Stock nuevo insuficiente. Disponible ${currentNuevo.toFixed(2)}, requerido ${Math.abs(delta).toFixed(2)}.`,
      );
    }
    return this.setStockBreakdown(stockRow, nextNuevo);
  }

  private applyCriticalStockDelta(stockRow: StockBodega, delta: number) {
    const currentCritico = this.getStockCriticoAmount(stockRow);
    const nextCritico = currentCritico + this.toNumber(delta, 0);
    if (nextCritico < -0.000001) {
      throw new BadRequestException(
        `Stock critico insuficiente. Disponible ${currentCritico.toFixed(2)}, requerido ${Math.abs(delta).toFixed(2)}.`,
      );
    }
    return this.setStockBreakdown(
      stockRow,
      this.getStockNuevoAmount(stockRow),
      this.toNumber(stockRow.stock_usado, 0),
      nextCritico,
    );
  }

  private getStockUsadoAmount(stockRow: StockBodega) {
    return Math.max(this.toNumber(stockRow.stock_usado, 0), 0);
  }

  private getOperationalStockAmount(stockRow: StockBodega) {
    const primary =
      this.getStockNuevoAmount(stockRow) + this.getStockUsadoAmount(stockRow);
    return primary > 0.000001 ? primary : this.getStockCriticoAmount(stockRow);
  }

  private normalizeManualMaterialCondition(value: unknown): 'NUEVO' | 'USADO' {
    const normalized = this.toText(value).trim().toUpperCase();
    if (normalized === 'NUEVO') return 'NUEVO';
    if (normalized === 'USADO') return 'USADO';
    throw new BadRequestException(
      'La condicion del material debe ser NUEVO o USADO.',
    );
  }

  private resolveManualMovementCondition(
    stockRow: StockBodega,
    tipo: MovementType,
    requestedCondition: unknown,
  ): 'NUEVO' | 'USADO' | 'CRITICO' {
    const nuevo = this.getStockNuevoAmount(stockRow);
    const usado = this.getStockUsadoAmount(stockRow);
    const critico = this.getStockCriticoAmount(stockRow);

    if (
      tipo === 'SALIDA' &&
      nuevo <= 0.000001 &&
      usado <= 0.000001 &&
      critico > 0.000001
    ) {
      return 'CRITICO';
    }

    const raw = this.toText(requestedCondition).trim();
    if (tipo === 'INGRESO') {
      return raw ? this.normalizeManualMaterialCondition(raw) : 'NUEVO';
    }

    if (!stockRow.es_usado) return 'NUEVO';
    if (!raw) {
      throw new BadRequestException(
        'Debes indicar si el egreso se realiza desde stock NUEVO o USADO.',
      );
    }
    return this.normalizeManualMaterialCondition(raw);
  }

  private async getActiveReservedQuantity(
    manager: EntityManager,
    bodegaId: string,
    productoId: string,
  ) {
    const closedStatuses = this.closedWorkOrderStatuses
      .map((status) => `'${status.replace(/'/g, "''")}'`)
      .join(', ');
    const queryResult: unknown = await manager.query(
      `SELECT COALESCE(SUM(COALESCE(reserva.cantidad, 0)), 0) AS cantidad
       FROM kpi_inventory.tb_reserva_stock reserva
       INNER JOIN kpi_process.tb_work_order work_order
         ON work_order.id = reserva.work_order_id
        AND work_order.is_deleted = false
       WHERE reserva.is_deleted = false
         AND UPPER(TRIM(COALESCE(reserva.estado, ''))) = 'RESERVADO'
         AND reserva.producto_id = $1
         AND reserva.bodega_id = $2
         AND UPPER(TRIM(COALESCE(work_order.status_workflow, 'PLANNED'))) NOT IN (${closedStatuses})`,
      [productoId, bodegaId],
    );
    const firstRow: unknown = Array.isArray(queryResult)
      ? queryResult[0]
      : null;
    const quantity =
      firstRow && typeof firstRow === 'object' && 'cantidad' in firstRow
        ? firstRow.cantidad
        : 0;
    return Math.max(this.toNumber(quantity, 0), 0);
  }

  private getAvailableStockByCondition(
    stockRow: StockBodega,
    condition: 'NUEVO' | 'USADO' | 'CRITICO',
    reservedQuantity: number,
    pendingTransfer = { nuevo: 0, usado: 0, critico: 0, total: 0 },
  ) {
    const pendingOperational = this.getStockNuevoAmount(stockRow) + this.getStockUsadoAmount(stockRow) > 0.000001
      ? pendingTransfer.nuevo + pendingTransfer.usado : pendingTransfer.critico;
    const totalAvailable = Math.max(
      this.getOperationalStockAmount(stockRow) -
        Math.max(this.toNumber(reservedQuantity, 0), 0) - pendingOperational,
      0,
    );
    const conditionStock =
      condition === 'USADO'
        ? this.getStockUsadoAmount(stockRow)
        : condition === 'CRITICO'
          ? this.getStockCriticoAmount(stockRow)
          : this.getStockNuevoAmount(stockRow);
    const conditionPending = condition === 'USADO' ? pendingTransfer.usado
      : condition === 'CRITICO' ? pendingTransfer.critico : pendingTransfer.nuevo;
    return Math.max(Math.min(conditionStock - conditionPending, totalAvailable), 0);
  }

  private async assertTransferStockFloor(
    manager: EntityManager,
    stock: StockBodega,
    target: { nuevo: number; usado: number; critico: number },
  ) {
    const pending = await getPendingTransferStock(manager, stock.bodega_id, stock.producto_id);
    if (target.nuevo + 0.000001 < pending.nuevo || target.usado + 0.000001 < pending.usado || target.critico + 0.000001 < pending.critico) {
      throw new BadRequestException('El ajuste o anulación consumiría material pendiente de recepción en una transferencia. Resuelve primero la transferencia.');
    }
  }

  private applyUsedStockDelta(stockRow: StockBodega, delta: number) {
    const currentUsado = this.getStockUsadoAmount(stockRow);
    const nextUsado = currentUsado + this.toNumber(delta, 0);
    if (nextUsado < -0.000001) {
      throw new BadRequestException(
        `Stock usado insuficiente. Disponible ${currentUsado.toFixed(2)}, requerido ${Math.abs(delta).toFixed(2)}.`,
      );
    }
    if (delta > 0) stockRow.es_usado = true;
    return this.setStockBreakdown(
      stockRow,
      this.getStockNuevoAmount(stockRow),
      nextUsado,
      this.getStockCriticoAmount(stockRow),
    );
  }

  private applyStockDeltaByCondition(
    stockRow: StockBodega,
    delta: number,
    condition: 'NUEVO' | 'USADO' | 'CRITICO',
  ) {
    if (condition === 'USADO') return this.applyUsedStockDelta(stockRow, delta);
    if (condition === 'CRITICO')
      return this.applyCriticalStockDelta(stockRow, delta);
    return this.applyNewStockDelta(stockRow, delta);
  }

  /**
   * Un ajuste que cambia varias condiciones a la vez deja un movimiento por
   * cada una. Con FIFO cada condicion tiene sus propias capas, y un solo
   * movimiento por el total (o ninguno, si el total no cambia) haria que
   * dejaran de sumar lo mismo que el stock.
   */
  private async recordConditionAdjustments(
    manager: EntityManager,
    args: {
      bodegaId: string;
      productoId: string;
      costoUnitario: number;
      stockAnterior: number;
      deltas: Array<{ condition: 'NUEVO' | 'USADO' | 'CRITICO'; delta: number }>;
      observacion: string;
      userName: string;
    },
  ) {
    let saldo = args.stockAnterior;
    // Primero lo que sale y despues lo que entra.
    const ordered = args.deltas
      .map((item) => ({ ...item, delta: Number(item.delta.toFixed(6)) }))
      .filter((item) => Math.abs(item.delta) > 0.000001)
      .sort((left, right) => left.delta - right.delta);
    for (const item of ordered) {
      saldo += item.delta;
      await this.createMovementArtifacts(manager, {
        tipo: item.delta > 0 ? 'INGRESO' : 'SALIDA',
        bodegaId: args.bodegaId,
        productoId: args.productoId,
        cantidad: Math.abs(item.delta),
        costoUnitario: args.costoUnitario,
        stockNuevo: saldo,
        condicionMaterial: item.condition,
        observacion: args.observacion,
        userName: args.userName,
      });
    }
  }

  private async createMovementArtifacts(
    manager: EntityManager,
    args: {
      tipo: MovementType;
      bodegaId: string;
      productoId: string;
      cantidad: number;
      costoUnitario: number;
      stockNuevo: number;
      condicionMaterial?: string;
      observacion: string;
      userName: string;
    },
  ) {
    const subtotal = args.cantidad * args.costoUnitario;
    const now = new Date();
    const numeroDocumento = await this.generateMovementDocumentCode(
      manager,
      args.tipo === 'INGRESO' ? 'IB' : 'EB',
    );

    const movimiento = await manager.save(
      MovimientoInventario,
      manager.create(MovimientoInventario, {
        status: 'ACTIVE',
        tipo_movimiento: args.tipo,
        fecha_movimiento: now,
        tipo_documento:
          args.tipo === 'INGRESO' ? 'INGRESO_BODEGA' : 'EGRESO_BODEGA',
        numero_documento: numeroDocumento,
        tipo_cambio: '1',
        total_costos: this.toFixedText(subtotal, 4),
        estado: 'CONFIRMADO',
        observacion: args.observacion,
        bodega_origen_id: args.tipo === 'SALIDA' ? args.bodegaId : null,
        bodega_destino_id: args.tipo === 'INGRESO' ? args.bodegaId : null,
        created_by: args.userName,
        updated_by: args.userName,
      }),
    );

    const detalle = await manager.save(
      MovimientoInventarioDet,
      manager.create(MovimientoInventarioDet, {
        status: 'ACTIVE',
        movimiento_id: movimiento.id,
        producto_id: args.productoId,
        cantidad: this.toFixedText(args.cantidad, 6),
        costo_unitario: this.toFixedText(args.costoUnitario, 4),
        subtotal_costo: this.toFixedText(subtotal, 4),
        condicion_material: args.condicionMaterial || 'NUEVO',
        observacion: args.observacion,
        created_by: args.userName,
        updated_by: args.userName,
      }),
    );

    const kardex = await manager.save(
      Kardex,
      manager.create(Kardex, {
        status: 'ACTIVE',
        fecha: now,
        bodega_id: args.bodegaId,
        producto_id: args.productoId,
        movimiento_id: movimiento.id,
        movimiento_det_id: detalle.id,
        tipo_movimiento: args.tipo,
        entrada_cantidad: this.toFixedText(
          args.tipo === 'INGRESO' ? args.cantidad : 0,
          6,
        ),
        salida_cantidad: this.toFixedText(
          args.tipo === 'SALIDA' ? args.cantidad : 0,
          6,
        ),
        costo_unitario: this.toFixedText(args.costoUnitario, 4),
        costo_total: this.toFixedText(subtotal, 4),
        saldo_cantidad: this.toFixedText(args.stockNuevo, 6),
        condicion_material: args.condicionMaterial || 'NUEVO',
        saldo_costo_promedio: this.toFixedText(args.costoUnitario, 4),
        saldo_valorizado: this.toFixedText(
          args.stockNuevo * args.costoUnitario,
          4,
        ),
        observacion: args.observacion,
        created_by: args.userName,
        updated_by: args.userName,
      }),
    );

    return { movimiento, detalle, kardex };
  }

  private async findOrCreateInventoryImportSucursal(
    manager: EntityManager,
    input: {
      codigo: string;
      nombre: string;
      userName: string;
    },
  ) {
    const existing = await manager.findOne(Sucursal, {
      where: { codigo: input.codigo, is_deleted: false },
    });
    if (existing) return existing;

    return manager.save(
      Sucursal,
      manager.create(Sucursal, {
        status: 'ACTIVE',
        codigo: input.codigo,
        nombre: input.nombre || input.codigo,
        created_by: input.userName,
        updated_by: input.userName,
      }),
    );
  }

  private async findOrCreateInventoryImportBodega(
    manager: EntityManager,
    input: {
      sucursalId: string;
      codigo: string;
      nombre: string;
      direccion?: string | null;
      esPrincipal?: boolean;
      esDefaultCompra?: boolean;
      esChatarra?: boolean;
      userName: string;
    },
  ) {
    const existing = await manager.findOne(Bodega, {
      where: {
        codigo: input.codigo,
        sucursal_id: input.sucursalId,
        is_deleted: false,
      },
    });
    if (existing) return existing;

    return manager.save(
      Bodega,
      manager.create(Bodega, {
        status: 'ACTIVE',
        sucursal_id: input.sucursalId,
        codigo: input.codigo,
        nombre: input.nombre || input.codigo,
        direccion: input.direccion || null,
        es_principal: input.esPrincipal ?? false,
        es_default_compra: input.esDefaultCompra ?? false,
        es_chatarra: input.esChatarra ?? false,
        created_by: input.userName,
        updated_by: input.userName,
      }),
    );
  }

  private async importInventoryRow(
    row: Record<string, unknown>,
    userName: string,
    summary: ImportInventorySummary,
    changedStockIds: Set<string>,
  ) {
    const codSucursal = this.toText(this.rowValue(row, ['Cod. Sucursal']));
    const nomSucursal = this.toText(this.rowValue(row, ['Sucursal']));
    const codBodega = this.toText(this.rowValue(row, ['Cod. Bodega']));
    const nomBodega = this.toText(this.rowValue(row, ['Bodega']));
    const nomLinea = this.toText(this.rowValue(row, ['Linea']));
    const nomCategoria = this.toText(this.rowValue(row, ['Categoria']));
    const codItem = this.toText(this.rowValue(row, ['Cod. Item'])).replace(
      /^'+/,
      '',
    );
    const nomItem = this.toText(this.rowValue(row, ['Item']));
    const costoPromedio = this.toNumber(
      this.rowValue(row, ['Costo promedio', 'Costo']),
      0,
    );
    const precio = this.toNumber(this.rowValue(row, ['Precio']), 0);
    const utilidad = this.toNumber(
      this.rowValue(row, ['% UTILIDAD', '% utilidad', 'Utilidad']),
      0,
    );
    const tipoUnidad = this.toText(this.rowValue(row, ['Tipo de unidad']));
    const porContenedoresRaw = this.toText(
      this.rowValue(row, ['Por contenedores']),
    ).toUpperCase();
    const stockObjetivo = this.toNumber(this.rowValue(row, ['Stock']), 0);
    const stockMinBodega = this.toNumber(
      this.rowValue(row, ['Stock min. bodega', 'Stock min bodega']),
      0,
    );
    const stockMaxBodega = this.toNumber(
      this.rowValue(row, ['Stock max. bodega', 'Stock max bodega']),
      0,
    );
    const stockContenedores = this.toNumber(
      this.rowValue(row, ['Stock contenedores']),
      0,
    );
    const stockMinimo = this.toNumber(
      this.rowValue(row, ['Stock minimo', 'Stock mínimo']),
      0,
    );

    if (!codSucursal || !codBodega || !codItem || !nomItem) {
      return false;
    }

    const porContenedores = ['S', 'SI', 'TRUE', '1'].includes(
      porContenedoresRaw,
    );

    const result = await this.dataSource.transaction(async (manager) => {
      const sucursal = await this.findOrCreateInventoryImportSucursal(manager, {
        codigo: codSucursal,
        nombre: nomSucursal,
        userName,
      });

      const bodega = await this.findOrCreateInventoryImportBodega(manager, {
        sucursalId: sucursal.id,
        codigo: codBodega,
        nombre: nomBodega,
        esPrincipal: false,
        userName,
      });

      const lineaNombre = nomLinea || 'GENERAL';
      const lineaCodigo = this.buildCodeFromLabel(lineaNombre, 'LIN');
      let linea = await manager.findOne(Linea, {
        where: [
          { codigo: lineaCodigo, is_deleted: false },
          { nombre: lineaNombre, is_deleted: false },
        ],
      });
      if (!linea) {
        linea = await manager.save(
          Linea,
          manager.create(Linea, {
            status: 'ACTIVE',
            codigo: lineaCodigo,
            nombre: lineaNombre,
            created_by: userName,
            updated_by: userName,
          }),
        );
      }

      const categoriaNombre = nomCategoria || 'GENERAL';
      const categoriaCodigo = this.buildCodeFromLabel(categoriaNombre, 'CAT');
      let categoria = await manager.findOne(Categoria, {
        where: [
          { codigo: categoriaCodigo, is_deleted: false },
          { nombre: categoriaNombre, is_deleted: false },
        ],
      });
      if (!categoria) {
        categoria = await manager.save(
          Categoria,
          manager.create(Categoria, {
            status: 'ACTIVE',
            codigo: categoriaCodigo,
            nombre: categoriaNombre,
            created_by: userName,
            updated_by: userName,
          }),
        );
      }

      const esAceite = this.isOilLikeProductName(nomItem);
      const unidad = await this.resolveUnidadMedidaForProduct(manager, {
        tipoUnidad,
        productName: nomItem,
        userName,
      });

      let producto = await manager.findOne(Producto, {
        where: { codigo: codItem, is_deleted: false },
      });
      if (!producto) {
        producto = await manager.save(
          Producto,
          manager.create(Producto, {
            status: 'ACTIVE',
            codigo: codItem,
            nombre: nomItem,
            linea_id: linea.id,
            categoria_id: categoria.id,
            unidad_medida_id: unidad.id,
            es_aceite: esAceite,
            por_contenedores: porContenedores,
            es_servicio: false,
            requiere_lote: false,
            requiere_serie: false,
            ultimo_costo: this.toFixedText(costoPromedio, 4),
            costo_promedio: this.toFixedText(costoPromedio, 4),
            precio_venta: this.toFixedText(precio, 4),
            porcentaje_utilidad: this.toFixedText(utilidad, 4),
            created_by: userName,
            updated_by: userName,
          }),
        );
        summary.creados += 1;
      } else {
        producto.nombre = nomItem;
        producto.linea_id = linea.id;
        producto.categoria_id = categoria.id;
        producto.unidad_medida_id = unidad.id;
        producto.es_aceite = producto.es_aceite || esAceite;
        producto.por_contenedores = porContenedores;
        producto.ultimo_costo = this.toFixedText(costoPromedio, 4);
        producto.costo_promedio = this.toFixedText(costoPromedio, 4);
        producto.precio_venta = this.toFixedText(precio, 4);
        producto.porcentaje_utilidad = this.toFixedText(utilidad, 4);
        producto.updated_by = userName;
        await manager.save(Producto, producto);
        summary.actualizados += 1;
      }

      const stockRow = await this.getOrCreateStockRow(manager, {
        bodegaId: bodega.id,
        productoId: producto.id,
        costoPromedio,
        userName,
      });
      const stockAnterior = this.toNumber(stockRow.stock_actual, 0);
      const stockNuevoAnterior = this.getStockNuevoAmount(stockRow);
      const stockUsadoAnterior = this.toNumber(stockRow.stock_usado, 0);
      const stockCriticoAnterior = this.getStockCriticoAmount(stockRow);
      const delta = stockObjetivo - stockAnterior;
      await this.assertTransferStockFloor(manager, stockRow, { nuevo: stockObjetivo, usado: 0, critico: 0 });
      this.applyInventoryImportStockTarget(stockRow, {
        stockActual: stockObjetivo,
        stockNuevo: stockObjetivo,
        stockUsado: 0,
        stockCritico: 0,
        stockFisico: stockObjetivo,
        stockMinBodega,
        stockMaxBodega,
        stockMinGlobal: stockMinimo,
        stockContenedores,
        costoPromedio,
        userName,
      });
      const savedStockRow = await manager.save(StockBodega, stockRow);
      changedStockIds.add(savedStockRow.id);

      await this.recordConditionAdjustments(manager, {
        bodegaId: bodega.id,
        productoId: producto.id,
        costoUnitario: costoPromedio,
        stockAnterior,
        deltas: [
          { condition: 'NUEVO', delta: stockObjetivo - stockNuevoAnterior },
          { condition: 'USADO', delta: -stockUsadoAnterior },
          { condition: 'CRITICO', delta: -stockCriticoAnterior },
        ],
        observacion: 'Ajuste por carga masiva XLSX',
        userName,
      });
      if (delta > 0) summary.ingresos += 1;
      else if (delta < 0) summary.salidas += 1;

      await FifoCostEngine.syncPending(manager);
      return true;
    });

    return result;
  }

  private async importInventoryRowNormalized(
    row: Record<string, unknown>,
    userName: string,
    summary: ImportInventorySummary,
    changedStockIds: Set<string>,
  ) {
    const codSucursal = this.toText(
      this.rowValue(row, ['Codigo Sucursal', 'Cod. Sucursal']),
    );
    const nomSucursal = this.toText(this.rowValue(row, ['Sucursal']));
    const codBodega = this.toText(
      this.rowValue(row, ['Codigo Bodega', 'Cod. Bodega']),
    );
    const nomBodega = this.toText(this.rowValue(row, ['Bodega']));
    const direccionBodega = this.toText(
      this.rowValue(row, ['Direccion Bodega', 'Direccion']),
    );
    const bodegaPrincipal = this.toBoolean(
      this.rowValue(row, ['Bodega Principal', 'Es Principal']),
      false,
    );
    const bodegaDefaultCompra = this.toBoolean(
      this.rowValue(row, ['Bodega Default Compra', 'Default Compra']),
      false,
    );
    const bodegaChatarra = this.toBoolean(
      this.rowValue(row, ['Bodega Chatarra', 'Es Chatarra']),
      false,
    );
    const codLinea = this.toText(
      this.rowValue(row, ['Codigo Linea', 'Cod. Línea', 'Cod. Linea']),
    );
    const nomLinea = this.toText(
      this.rowValue(row, ['Linea', 'Línea', 'Linea']),
    );
    const codCategoria = this.toText(
      this.rowValue(row, ['Codigo Categoria', 'Cod. Categoria']),
    );
    const tipoProducto = this.toText(
      this.rowValue(row, ['Tipo Producto', 'Tipo']),
    );
    const nomCategoria = this.toText(
      this.rowValue(row, ['Categoria', 'Categoría', 'Categoria']),
    );
    const descripcionCategoria = this.toText(
      this.rowValue(row, ['Descripcion Categoria']),
    );
    const codUnidad = this.toText(
      this.rowValue(row, ['Codigo Unidad', 'Cod. Unidad']),
    );
    const nombreUnidad = this.toText(
      this.rowValue(row, ['Unidad', 'Tipo Unidad', 'Tipo de unidad']),
    );
    const abreviaturaUnidad = this.toText(
      this.rowValue(row, ['Abreviatura Unidad', 'Abreviatura']),
    );
    const registroSanitario = this.toText(
      this.rowValue(row, [
        'Registro Sanitario',
        'Reg. Sanitario',
        'Reg Sanitario',
        'Registro sanitario',
      ]),
    );
    const marcaNombre = this.toText(this.rowValue(row, ['Marca']));
    const codItem = this.toText(
      this.rowValue(row, [
        'Codigo Material',
        'Codigo Item',
        'Cod. Ítem',
        'Cod. Item',
      ]),
    ).replace(/^['"]+/, '');
    const nomItem = this.toText(
      this.rowValue(row, ['Material', 'Ítem', 'Item']),
    );
    const descripcionProducto = this.toText(
      this.rowValue(row, ['Descripcion Producto', 'Descripcion']),
    );
    const sku = this.toText(this.rowValue(row, ['SKU']));
    const codigoBarras = this.toText(
      this.rowValue(row, ['Codigo Barras', 'Codigo de Barras', 'Codigo Barra']),
    );
    const seccion = this.toText(
      this.rowValue(row, ['Seccion', 'Sección', 'Seccion']),
    );
    const nivel = this.toText(this.rowValue(row, ['Nivel']));
    const hasEsAceite = this.rowHasValue(row, ['Es Aceite']);
    const esAceite = hasEsAceite
      ? this.toBoolean(this.rowValue(row, ['Es Aceite']), false)
      : this.isOilLikeProductName(nomItem);
    const hasEsServicio = this.rowHasValue(row, ['Es Servicio']);
    const esServicio = this.toBoolean(
      this.rowValue(row, ['Es Servicio']),
      false,
    );
    const hasRequiereLote = this.rowHasValue(row, ['Requiere Lote']);
    const requiereLote = this.toBoolean(
      this.rowValue(row, ['Requiere Lote']),
      false,
    );
    const hasRequiereSerie = this.rowHasValue(row, ['Requiere Serie']);
    const requiereSerie = this.toBoolean(
      this.rowValue(row, ['Requiere Serie']),
      false,
    );
    const ultimoCosto = this.toNumber(
      this.rowValue(row, ['Ultimo Costo', 'Último costo', 'Ultimo costo']),
      0,
    );
    const costoPromedioOrigen = this.toNumber(
      this.rowValue(row, ['Costo Promedio', 'Costo promedio']),
      0,
    );
    const costoTotal = this.toNumber(this.rowValue(row, ['Costo']), 0);
    const precio = this.toNumber(
      this.rowValue(row, ['Precio Referencial', 'Precio']),
      0,
    );
    const utilidad = this.toNumber(
      this.rowValue(row, [
        'Porcentaje Utilidad',
        '% UTILIDAD',
        '% utilidad',
        'Utilidad',
      ]),
      0,
    );
    const tipoUnidad = this.toText(
      this.rowValue(row, ['Tipo Unidad', 'Tipo de unidad']),
    );
    const hasPorContenedores = this.rowHasValue(row, [
      'Por Contenedores',
      'Por contenedores',
    ]);
    const porContenedores = this.toBoolean(
      this.rowValue(row, ['Por Contenedores', 'Por contenedores']),
      false,
    );
    const hasStockActual = this.rowHasValue(row, ['Stock Actual', 'Stock']);
    const hasStockNuevo = this.rowHasValue(row, ['Stock Nuevo']);
    const hasStockUsado = this.rowHasValue(row, ['Stock Usado']);
    const hasStockCritico = this.rowHasValue(row, [
      'Stock Critico',
      'Stock Crítico',
    ]);
    const stockActual = this.toNumber(
      this.rowValue(row, ['Stock Actual', 'Stock']),
      0,
    );
    const stockUsadoInformado = hasStockUsado
      ? this.toNumber(this.rowValue(row, ['Stock Usado']), 0)
      : 0;
    const stockCriticoInformado = hasStockCritico
      ? this.toNumber(this.rowValue(row, ['Stock Critico', 'Stock Crítico']), 0)
      : 0;
    const stockNuevoInformado = hasStockNuevo
      ? this.toNumber(this.rowValue(row, ['Stock Nuevo']), 0)
      : Math.max(stockActual - stockUsadoInformado - stockCriticoInformado, 0);
    const stockTargets = this.reconcileInventoryStockBreakdown({
      hasStockActual,
      hasStockNuevo,
      hasStockUsado,
      hasStockCritico,
      stockActual,
      stockNuevo: stockNuevoInformado,
      stockUsado: stockUsadoInformado,
      stockCritico: stockCriticoInformado,
    });
    const stockObjetivo = stockTargets.stockActual;
    const stockNuevoObjetivo = stockTargets.stockNuevo;
    const stockUsadoObjetivo = stockTargets.stockUsado;
    const stockCriticoObjetivo = stockTargets.stockCritico;
    const stockFisicoObjetivo = this.rowHasValue(row, ['Stock Fisico'])
      ? this.toNumber(this.rowValue(row, ['Stock Fisico']), stockObjetivo)
      : stockObjetivo;
    if (
      stockObjetivo < 0 ||
      stockNuevoObjetivo < 0 ||
      stockUsadoObjetivo < 0 ||
      stockCriticoObjetivo < 0 ||
      stockFisicoObjetivo < 0
    ) {
      throw new BadRequestException(
        'Los valores de stock no pueden ser negativos.',
      );
    }
    const stockMinBodega = this.toNumber(
      this.rowValue(row, [
        'Stock Minimo Bodega',
        'Stock min. bodega',
        'Stock min bodega',
      ]),
      0,
    );
    const stockMaxBodega = this.toNumber(
      this.rowValue(row, [
        'Stock Maximo Bodega',
        'Stock max. bodega',
        'Stock max bodega',
      ]),
      0,
    );
    const stockContenedores = this.toNumber(
      this.rowValue(row, ['Stock Contenedores', 'Stock contenedores']),
      0,
    );
    const stockMinimo = this.toNumber(
      this.rowValue(row, [
        'Stock Minimo Global',
        'Stock minimo',
        'Stock mínimo',
      ]),
      0,
    );

    if (!codSucursal || !codBodega || !codItem || !nomItem) {
      return false;
    }

    const descripcion =
      descripcionProducto ||
      [tipoProducto, seccion, nivel].filter(Boolean).join(' / ') ||
      null;
    const costoUnitario = this.resolveInventoryUnitCost({
      costoPromedio: costoPromedioOrigen,
      ultimoCosto,
      costoTotal,
      stockObjetivo,
    });
    const normalizedStockMinGlobal = stockMinimo > 0 ? stockMinimo : 2;
    const normalizedStockMinBodega =
      stockMinBodega > 0 ? stockMinBodega : normalizedStockMinGlobal;
    const normalizedStockMaxBodega =
      stockMaxBodega > 0 ? stockMaxBodega : 10000;

    return this.dataSource.transaction(async (manager) => {
      const sucursal = await this.findOrCreateInventoryImportSucursal(manager, {
        codigo: codSucursal,
        nombre: nomSucursal,
        userName,
      });

      const bodega = await this.findOrCreateInventoryImportBodega(manager, {
        sucursalId: sucursal.id,
        codigo: codBodega,
        nombre: nomBodega,
        direccion: direccionBodega,
        esPrincipal: bodegaPrincipal,
        esDefaultCompra: bodegaDefaultCompra,
        esChatarra: bodegaChatarra,
        userName,
      });

      const lineaNombre = nomLinea || 'GENERAL';
      const lineaCodigo =
        codLinea || this.buildCodeFromLabel(lineaNombre, 'LIN');
      let linea = await manager.findOne(Linea, {
        where: [
          { codigo: lineaCodigo, is_deleted: false },
          { nombre: lineaNombre, is_deleted: false },
        ],
      });
      if (!linea) {
        linea = await manager.save(
          Linea,
          manager.create(Linea, {
            status: 'ACTIVE',
            codigo: lineaCodigo,
            nombre: lineaNombre,
            created_by: userName,
            updated_by: userName,
          }),
        );
      } else if (nomLinea && linea.nombre !== nomLinea) {
        linea.nombre = nomLinea;
        linea.updated_by = userName;
        await manager.save(Linea, linea);
      }

      const categoriaNombre = nomCategoria || 'GENERAL';
      const categoriaCodigo =
        codCategoria || this.buildCodeFromLabel(categoriaNombre, 'CAT');
      let categoria = await manager.findOne(Categoria, {
        where: [
          { codigo: categoriaCodigo, is_deleted: false },
          { nombre: categoriaNombre, is_deleted: false },
        ],
      });
      if (!categoria) {
        categoria = await manager.save(
          Categoria,
          manager.create(Categoria, {
            status: 'ACTIVE',
            codigo: categoriaCodigo,
            nombre: categoriaNombre,
            descripcion: descripcionCategoria || null,
            created_by: userName,
            updated_by: userName,
          }),
        );
      } else {
        categoria.nombre = categoriaNombre || categoria.nombre;
        categoria.codigo = categoria.codigo || categoriaCodigo;
        categoria.descripcion =
          descripcionCategoria || categoria.descripcion || null;
        categoria.updated_by = userName;
        await manager.save(Categoria, categoria);
      }

      let marca: Marca | null = null;
      if (marcaNombre) {
        marca =
          (await manager.findOne(Marca, {
            where: { nombre: marcaNombre, is_deleted: false },
          })) ?? null;
        if (!marca) {
          marca = await manager.save(
            Marca,
            manager.create(Marca, {
              status: 'ACTIVE',
              nombre: marcaNombre,
              created_by: userName,
              updated_by: userName,
            }),
          );
        }
      }

      const unidad = await this.resolveUnidadMedidaForProduct(manager, {
        codigoUnidad: codUnidad,
        nombreUnidad,
        abreviaturaUnidad,
        tipoUnidad,
        productName: nomItem,
        userName,
      });

      let producto = await manager.findOne(Producto, {
        where: { codigo: codItem, is_deleted: false },
      });
      if (!producto) {
        producto = await manager.save(
          Producto,
          manager.create(Producto, {
            status: 'ACTIVE',
            codigo: codItem,
            nombre: nomItem,
            descripcion,
            linea_id: linea.id,
            categoria_id: categoria.id,
            marca_id: marca?.id ?? null,
            registro_sanitario: registroSanitario || null,
            unidad_medida_id: unidad.id,
            es_aceite: esAceite,
            por_contenedores: porContenedores,
            sku: sku || null,
            codigo_barras: codigoBarras || null,
            es_servicio: esServicio,
            requiere_lote: requiereLote,
            requiere_serie: requiereSerie,
            ultimo_costo: this.toFixedText(ultimoCosto || costoUnitario, 4),
            costo_promedio: this.toFixedText(costoUnitario, 4),
            precio_venta: this.toFixedText(precio, 4),
            porcentaje_utilidad: this.toFixedText(utilidad, 4),
            created_by: userName,
            updated_by: userName,
          }),
        );
        summary.creados += 1;
      } else {
        producto.nombre = nomItem;
        producto.descripcion = descripcion ?? producto.descripcion ?? null;
        producto.linea_id = linea.id;
        producto.categoria_id = categoria.id;
        producto.marca_id = marca?.id ?? producto.marca_id ?? null;
        producto.registro_sanitario =
          registroSanitario || producto.registro_sanitario || null;
        producto.unidad_medida_id = unidad.id;
        producto.es_aceite = hasEsAceite
          ? esAceite
          : producto.es_aceite || esAceite;
        producto.por_contenedores = hasPorContenedores
          ? porContenedores
          : producto.por_contenedores;
        producto.sku = sku || producto.sku || null;
        producto.codigo_barras = codigoBarras || producto.codigo_barras || null;
        producto.es_servicio = hasEsServicio
          ? esServicio
          : producto.es_servicio;
        producto.requiere_lote = hasRequiereLote
          ? requiereLote
          : producto.requiere_lote;
        producto.requiere_serie = hasRequiereSerie
          ? requiereSerie
          : producto.requiere_serie;
        producto.ultimo_costo = this.toFixedText(
          ultimoCosto || costoUnitario,
          4,
        );
        producto.costo_promedio = this.toFixedText(costoUnitario, 4);
        producto.precio_venta = this.toFixedText(precio, 4);
        producto.porcentaje_utilidad = this.toFixedText(utilidad, 4);
        producto.updated_by = userName;
        await manager.save(Producto, producto);
        summary.actualizados += 1;
      }

      const stockRow = await this.getOrCreateStockRow(manager, {
        bodegaId: bodega.id,
        productoId: producto.id,
        costoPromedio: costoUnitario,
        userName,
      });
      const stockAnterior = this.toNumber(stockRow.stock_actual, 0);
      const stockNuevoAnterior = this.getStockNuevoAmount(stockRow);
      const stockUsadoAnterior = this.toNumber(stockRow.stock_usado, 0);
      const stockCriticoAnterior = this.getStockCriticoAmount(stockRow);
      const delta = stockObjetivo - stockAnterior;
      const deltaNuevo = stockNuevoObjetivo - stockNuevoAnterior;
      const deltaUsado = stockUsadoObjetivo - stockUsadoAnterior;
      const deltaCritico = stockCriticoObjetivo - stockCriticoAnterior;
      await this.assertTransferStockFloor(manager, stockRow, { nuevo: stockNuevoObjetivo, usado: stockUsadoObjetivo, critico: stockCriticoObjetivo });
      const stockTotal = this.applyInventoryImportStockTarget(stockRow, {
        stockActual: stockObjetivo,
        stockNuevo: stockNuevoObjetivo,
        stockUsado: stockUsadoObjetivo,
        stockCritico: stockCriticoObjetivo,
        stockFisico: stockFisicoObjetivo,
        stockMinBodega: normalizedStockMinBodega,
        stockMaxBodega: normalizedStockMaxBodega,
        stockMinGlobal: normalizedStockMinGlobal,
        stockContenedores,
        costoPromedio: costoUnitario,
        userName,
      });
      const savedStockRow = await manager.save(StockBodega, stockRow);
      changedStockIds.add(savedStockRow.id);

      await this.recordConditionAdjustments(manager, {
        bodegaId: bodega.id,
        productoId: producto.id,
        costoUnitario,
        stockAnterior,
        deltas: [
          { condition: 'NUEVO', delta: deltaNuevo },
          { condition: 'USADO', delta: deltaUsado },
          { condition: 'CRITICO', delta: deltaCritico },
        ],
        observacion: 'Ajuste por carga masiva CSV/XLSX',
        userName,
      });
      if (delta > 0) summary.ingresos += 1;
      else if (delta < 0) summary.salidas += 1;

      await FifoCostEngine.syncPending(manager);
      return true;
    });
  }

  private getMaintenanceRecalcUrl() {
    const baseUrl = String(
      this.configService.get('KPI_MAINTENANCE_URL') ||
        this.configService.get('MAINTENANCE_SERVICE_URL') ||
        this.configService.get('KPI_MAINTENANCE_INTERNAL_URL') ||
        '',
    )
      .trim()
      .replace(/\/$/, '');

    if (!baseUrl) return null;
    if (baseUrl.endsWith('/alertas/recalcular')) return baseUrl;
    return `${baseUrl}/alertas/recalcular`;
  }

  private async notifyMaintenanceRecalculationForStocks(
    stockIds: Iterable<string>,
    source: string,
    context?: {
      movementDirection?: 'increase' | 'decrease';
      actorUsername?: string | null;
      jobId?: string | null;
    },
  ) {
    const url = this.getMaintenanceRecalcUrl();
    if (!url) return;

    const stockIdList = [...new Set([...stockIds].filter(Boolean))];

    if (source === 'import') {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: 'inventory-kardex-import-completed',
            stock_count: stockIdList.length,
            stock_ids: stockIdList,
            actor_username: context?.actorUsername ?? null,
            job_id: context?.jobId ?? null,
          }),
        });

        if (!response.ok) {
          this.logger.warn(
            `No se pudo disparar el recálculo de alertas (import:bulk). HTTP ${response.status}`,
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Error notificando recálculo de alertas desde kardex (import:bulk): ${message}`,
        );
      }
      return;
    }

    if (!stockIdList.length) return;

    for (const stockId of stockIdList) {
      if (!stockId) continue;
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: `inventory-kardex-${source}`,
            stock_id: stockId,
            movement_direction: context?.movementDirection ?? null,
            actor_username: context?.actorUsername ?? null,
          }),
        });

        if (!response.ok) {
          this.logger.warn(
            `No se pudo disparar el recálculo de alertas (${source}:${stockId}). HTTP ${response.status}`,
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Error notificando recálculo de alertas desde kardex (${source}:${stockId}): ${message}`,
        );
      }
    }
  }

  private async notifyMaintenanceImportLifecycle(
    stage: 'started' | 'failed',
    jobId: string,
  ) {
    const url = this.getMaintenanceRecalcUrl();
    if (!url) return;

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: `inventory-kardex-import-${stage}`,
          job_id: jobId,
        }),
      });

      if (!response.ok) {
        this.logger.warn(
          `No se pudo notificar el ciclo de importación (${stage}:${jobId}). HTTP ${response.status}`,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Error notificando ciclo de importación (${stage}:${jobId}): ${message}`,
      );
    }
  }
}
