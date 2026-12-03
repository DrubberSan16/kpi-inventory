import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { QueryFailedError } from 'typeorm';
import { Sucursal } from '../src/modules/entities/sucursal.entity';
import { SucursalController } from '../src/modules/sucursal/sucursal.controller';
import { SucursalService } from '../src/modules/sucursal/sucursal.service';

describe('Sucursales (HTTP)', () => {
  let app: INestApplication;
  const route = '/kpi_inventory/sucursales';
  const input = { codigo: 'PRUEBA', nombre: 'Sucursal de prueba' };
  const saved = { id: 'a93a90c0-f188-4a23-972e-07f9477cfa07', ...input };
  const deleted = { ...saved, is_deleted: true, status: 'ACTIVE' };
  const db = { query: jest.fn() };
  const qb = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(), addOrderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(), take: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn(),
  };
  const repository = {
    createQueryBuilder: () => qb,
    metadata: { columns: [] },
    create: (values: Partial<Sucursal>) => values,
    findOne: jest.fn(),
    merge: Object.assign,
    save: jest.fn(),
  };

  function uniqueViolation(constraint: string) {
    return new QueryFailedError('', [], Object.assign(new Error(), { code: '23505', constraint }));
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [SucursalController],
      providers: [
        SucursalService,
        { provide: getRepositoryToken(Sucursal), useValue: repository },
        { provide: getDataSourceToken(), useValue: db },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('kpi_inventory');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
  });

  afterAll(() => app.close());

  describe('listado', () => {
    const previousUrl = process.env.SECURITY_SERVICE_URL;
    const session = { valid: true, internal: false, user: { userId: saved.id } };
    const menu = { status: 'ACTIVE', urlComponent: '/app/sucursales', permissions: { isReaded: true } };
    beforeEach(() => {
      jest.clearAllMocks();
      process.env.SECURITY_SERVICE_URL = 'http://security.test';
    });
    afterEach(() => {
      jest.restoreAllMocks();
      if (previousUrl === undefined) delete process.env.SECURITY_SERVICE_URL;
      else process.env.SECURITY_SERVICE_URL = previousUrl;
    });
    function grant(role: string, assigned: string[], tree: unknown[]) {
      const get = jest.spyOn(global, 'fetch')
        .mockResolvedValueOnce(Response.json(session))
        .mockResolvedValueOnce(Response.json(tree));
      db.query.mockResolvedValueOnce([{ role, assigned }]);
      return get;
    }
    it.each(['', '?includeDeleted=false'])('mantiene el contrato habitual %s', async (query) => {
      qb.getManyAndCount.mockResolvedValueOnce([[saved], 1]);
      await request(app.getHttpServer()).get(route + query).expect(200);
      expect(qb.where).toHaveBeenCalledWith('sucursal.is_deleted = false');
      expect(db.query).not.toHaveBeenCalled();
    });
    it('exige una sesión para consultar eliminadas', async () => {
      await request(app.getHttpServer()).get(route + '?includeDeleted=true').expect(403);
      expect(qb.getManyAndCount).not.toHaveBeenCalled();
    });
    it.each([
      { reason: 'sin menú', tree: [] },
      { reason: 'sin permiso', tree: [{ ...menu, permissions: { isReaded: false } }] },
      { reason: 'menú padre inactivo', tree: [{ status: 'INACTIVE', children: [menu] }] },
    ])('deniega la consulta: $reason', async ({ tree }) => {
      grant('LECTOR', [], tree);
      await request(app.getHttpServer()).get(route + '?includeDeleted=true')
        .set('Authorization', 'Bearer fixture').expect(403);
      expect(qb.getManyAndCount).not.toHaveBeenCalled();
    });
    it('interseca asignaciones y selección antes del conteo y la paginación', async () => {
      grant('LECTOR', [saved.id], [{ children: [menu] }]);
      qb.getManyAndCount.mockResolvedValueOnce([[deleted], 3]);
      const { body } = await request(app.getHttpServer()).get(route)
        .query({ includeDeleted: 'true', search: 'PRUEBA', page: 2, limit: 1 })
        .set('Authorization', 'Bearer fixture').set('x-sucursal-id', saved.id).expect(200);
      expect(qb.andWhere).toHaveBeenCalledWith('sucursal.id IN (:...assigned)', { assigned: [saved.id] });
      expect(qb.andWhere).toHaveBeenCalledWith('sucursal.id = :sucursalId', { sucursalId: saved.id });
      expect(qb.skip).toHaveBeenCalledWith(1);
      expect(body.data).toEqual([deleted]);
      expect(body.pagination).toEqual({ page: 2, limit: 1, total: 3, totalPages: 3 });
    });
    it('respeta el alcance global de un superadministrador sin asignaciones', async () => {
      const get = grant('SUPER ADMINISTRADOR', [], []);
      qb.getManyAndCount.mockResolvedValueOnce([[saved, deleted], 2]);
      await request(app.getHttpServer()).get(route + '?includeDeleted=true')
        .set('Authorization', 'Bearer fixture').expect(200);
      expect(get).toHaveBeenCalledTimes(1);
      expect(qb.andWhere).not.toHaveBeenCalled();
    });
  });

  it('crea una sucursal con un código disponible', async () => {
    repository.save.mockResolvedValueOnce(saved);
    await request(app.getHttpServer()).post(route).send(input).expect(201, saved);
  });

  it('explica el conflicto al crear con un código existente', async () => {
    repository.save.mockRejectedValueOnce(uniqueViolation('tb_sucursal_codigo_key'));
    const response = await request(app.getHttpServer()).post(route).send(input).expect(409);
    expect(response.body.message).toBe('El código de sucursal ya está en uso. Ingresa otro código.');
  });

  it('explica el mismo conflicto al editar', async () => {
    repository.findOne.mockResolvedValueOnce({ ...saved });
    repository.save.mockRejectedValueOnce(uniqueViolation('tb_sucursal_codigo_key'));
    await request(app.getHttpServer()).patch(route + '/' + saved.id).send(input).expect(409);
  });

  it('conserva el error de servidor para otras restricciones', async () => {
    repository.save.mockRejectedValueOnce(uniqueViolation('tb_sucursal_pkey'));
    await request(app.getHttpServer()).post(route).send(input).expect(500);
  });
});
