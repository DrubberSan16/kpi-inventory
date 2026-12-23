import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ValidationPipe,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  OrdenCompraBorradorGuard,
  type DraftOwner,
} from './orden-compra-borrador.guard';
import {
  OrdenCompraBorradorService,
  assertDraftWarehouse,
  consumeDraft,
} from './orden-compra-borrador.service';
import { CreateOrdenCompraDto, GuardarBorradorDto } from './orden-compra.dto';
import { OrdenCompraService } from './orden-compra.service';

const owner: DraftOwner = {
  userId: randomUUID(),
  sucursalId: randomUUID(),
  assigned: [],
  canCreate: true,
  canEdit: false,
};
const id = randomUUID();
const data = {
  editingId: null,
  originalUpdatedAt: null,
  form: {
    observacion: ' 2026-12-23T14:00:00Z ',
    detalles: Array.from({ length: 95 }, (_, n) => ({
      producto_id: randomUUID(),
      cantidad: n || '',
      costo_unitario: '0.',
    })),
  },
};

describe('Autorización de borradores de compra', () => {
  const base = process.env.SECURITY_SERVICE_URL;
  const account = {
    role: 'ADMINISTRADOR',
    assigned: [],
    create_allowed: true,
    edit_allowed: false,
  };
  const query = jest.fn();
  const guard = new OrdenCompraBorradorGuard({ query } as any);
  const context = (request: unknown) =>
    ({ switchToHttp: () => ({ getRequest: () => request }) }) as any;
  const headers = {
    authorization: 'Bearer session',
    'x-user-id': randomUUID(),
    'x-role-name': 'SUPER ADMINISTRADOR',
    'x-sucursal-id': owner.sucursalId,
  };

  beforeEach(() => {
    process.env.SECURITY_SERVICE_URL = 'https://security.invalid';
    jest.spyOn(global, 'fetch').mockResolvedValue(
      Response.json({
        valid: true,
        internal: false,
        user: { userId: owner.userId },
      }),
    );
    query.mockReset();
  });
  afterEach(() => {
    if (base === undefined) delete process.env.SECURITY_SERVICE_URL;
    else process.env.SECURITY_SERVICE_URL = base;
    jest.restoreAllMocks();
  });

  it('obtiene la identidad de Security y los permisos de la base', async () => {
    query.mockResolvedValue([account]);
    const req = { headers: { ...headers }, method: 'GET' };
    await guard.canActivate(context(req));
    expect(req).toMatchObject({ draftOwner: owner });
    expect(query).toHaveBeenCalledWith(expect.any(String), [
      owner.userId,
      owner.sucursalId,
    ]);
    expect(req.headers['x-role-name']).toBe('ADMINISTRADOR');
    expect(req.headers['x-user-id']).toBe(owner.userId);
  });

  it.each([
    [],
    [{ ...account, role: 'SUPERVISOR' }],
    [{ ...account, create_allowed: false }],
    [{ ...account, assigned: [randomUUID()] }],
  ])('no eleva permisos con cabeceras del cliente (%#)', async (...rows) => {
    query.mockResolvedValue(rows);
    await expect(
      guard.canActivate(context({ headers, method: 'PUT' })),
    ).rejects.toThrow(ForbiddenException);
  });

  it('solo mantiene la compatibilidad de emisión sin borrador', async () => {
    const req = { method: 'POST', headers: {}, body: {} };
    expect(await guard.canActivate(context(req))).toBe(true);
    await expect(
      guard.canActivate(
        context({ ...req, body: { borrador: { id, revision: 1 } } }),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(query).not.toHaveBeenCalled();
  });

  it('rechaza sesiones de servicio incluso si incluyen userId', async () => {
    jest.mocked(global.fetch).mockResolvedValueOnce(
      Response.json({
        valid: true,
        internal: true,
        user: { userId: owner.userId },
      }),
    );
    await expect(
      guard.canActivate(context({ headers, method: 'GET' })),
    ).rejects.toThrow(ForbiddenException);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('Borradores de compra', () => {
  const query = jest.fn();
  const db: any = { query, manager: { query } };
  const service = new OrdenCompraBorradorService(db);
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  beforeEach(() => {
    query.mockReset();
  });

  it('mantiene 95 ítems con edición incompleta y no requiere campos de emisión', async () => {
    const dto = await pipe.transform(
      { revision: 0, data },
      { type: 'body', metatype: GuardarBorradorDto },
    );
    query.mockResolvedValue([{ id, data, revision: 1 }]);
    await expect(service.save(owner, id, dto)).resolves.toEqual({
      id,
      data,
      revision: 1,
    });
    const [, params] = query.mock.calls[0];
    expect(params.slice(0, 3)).toEqual([owner.userId, owner.sucursalId, id]);
    expect(JSON.parse(params[3])).toEqual(data);
  });

  it('no permite usar el permiso de creación para editar', async () => {
    const edit = {
      ...data,
      editingId: randomUUID(),
      originalUpdatedAt: '2026-12-23T11:00:00',
    };
    await expect(
      service.save(owner, id, { revision: 0, data: edit }),
    ).rejects.toThrow(ForbiddenException);
    expect(query).not.toHaveBeenCalled();
  });

  it('valida las revisiones tanto al guardar como al emitir o descartar', async () => {
    await expect(
      pipe.transform(
        { revision: -1, data },
        { type: 'body', metatype: GuardarBorradorDto },
      ),
    ).rejects.toThrow(BadRequestException);
    await expect(
      pipe.transform(
        { borrador: { id, revision: 0 }, detalles: [] },
        { type: 'body', metatype: CreateOrdenCompraDto },
      ),
    ).rejects.toThrow(BadRequestException);
    expect(() => service.discard(owner, id, -1)).toThrow(BadRequestException);
    expect(query).not.toHaveBeenCalled();
  });

  it('informa un conflicto en lugar de sobrescribir o resucitar el borrador', async () => {
    query.mockResolvedValue([]);
    await expect(
      service.save(owner, id, { revision: 0, data }),
    ).rejects.toThrow(ConflictException);
    await expect(
      service.save(owner, id, { revision: 2, data }),
    ).rejects.toThrow(ConflictException);
    await expect(service.discard(owner, id, 2)).rejects.toThrow(
      ConflictException,
    );
    await expect(
      consumeDraft(db.manager, owner, { id, revision: 2 }),
    ).rejects.toThrow(ConflictException);
  });

  it('comprueba la OC bloqueada y su fecha antes de sustituir detalles', async () => {
    const orderId = randomUUID();
    const manager = {
      query: query.mockResolvedValue([]),
      findOne: jest
        .fn()
        .mockResolvedValueOnce({
          id: orderId,
          bodega_destino_id: randomUUID(),
          estado: 'EMITIDA',
          updated_at: new Date('2026-12-23T16:00:00.700Z'),
        })
        .mockResolvedValueOnce({ sucursal_id: owner.sucursalId }),
      save: jest.fn(),
    };
    const orders: any = Object.create(OrdenCompraService.prototype);
    orders.dataSource = { transaction: (work: any) => work(manager) };
    orders.queueTransactionLog = jest.fn();
    const payload = { borrador: { id, revision: 4 }, detalles: [] };
    await expect(
      orders.update(orderId, payload, { ...owner, canEdit: true }),
    ).rejects.toThrow(ConflictException);
    expect(query.mock.calls.at(-1)?.[1]).toEqual([
      owner.userId,
      owner.sucursalId,
      id,
      4,
      true,
      true,
      orderId,
      String(Date.parse('2026-12-23T16:00:00.700Z')),
    ]);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('rechaza una bodega fuera de alcance incluso desde la vista global', () => {
    const branch = randomUUID();
    const global = { ...owner, assigned: [branch], sucursalId: null };
    expect(() => assertDraftWarehouse(owner, branch)).toThrow(
      ForbiddenException,
    );
    expect(() => assertDraftWarehouse(global, randomUUID())).toThrow(
      ForbiddenException,
    );
    expect(() => assertDraftWarehouse(global, branch)).not.toThrow();
    expect(() =>
      assertDraftWarehouse({ ...global, assigned: [] }, randomUUID()),
    ).not.toThrow();
  });

  it('publica la versión en milisegundos independiente del formato de fecha', async () => {
    const order = { id, updated_at: new Date('2026-12-23T16:00:00.700Z') };
    const orders: any = Object.create(OrdenCompraService.prototype);
    orders.ordenRepo = { findOne: async () => order };
    orders.hydrateOrders = async () => [order];
    await expect(orders.findOne(id)).resolves.toMatchObject({
      draftVersion: String(order.updated_at.getTime()),
    });
  });

  it('no guarda una segunda OC si la revisión ya fue consumida', async () => {
    const orderService: any = Object.create(OrdenCompraService.prototype);
    orderService.dataSource = { transaction: (work: any) => work(db.manager) };
    orderService.queueTransactionLog = jest.fn();
    orderService.saveOrder = jest.fn().mockResolvedValue({ codigo: 'OC-01' });
    const payload = { borrador: { id, revision: 1 }, detalles: [] };
    query.mockResolvedValueOnce([{ id }]).mockResolvedValueOnce([]);
    await orderService.create(payload, owner);
    await expect(orderService.create(payload, owner)).rejects.toThrow(
      ConflictException,
    );
    expect(orderService.saveOrder).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual([
      owner.userId,
      owner.sucursalId,
      id,
      1,
      true,
      false,
      null,
      null,
    ]);
  });
});
