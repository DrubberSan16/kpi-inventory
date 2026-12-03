import { INestApplication } from '@nestjs/common';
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
  const repository = {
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
        { provide: getDataSourceToken(), useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('kpi_inventory');
    await app.init();
  });

  afterAll(() => app.close());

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
