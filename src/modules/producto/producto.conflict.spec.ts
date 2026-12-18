import { ProductoService } from './producto.service';

describe('Colisión de código del catálogo', () => {
  it.each([true, false])('traduce alta y edición tras el rollback (retirado=%s)', async retired => {
    const error = { driverError: { code: '23505', constraint: 'tb_producto_codigo_key' } };
    const repository = { manager: { transaction: jest.fn().mockRejectedValue(error) },
      findOne: jest.fn().mockResolvedValue({ is_deleted: retired }) };
    const service = new ProductoService(repository as any, null as any, null as any);
    const expected = { status: 409, response: { codigo: '001',
      code: retired ? 'PRODUCT_RETIRED' : 'PRODUCT_CODE_CONFLICT' } };
    await expect(service.create({ codigo: '001' })).rejects.toMatchObject(expected);
    await expect(service.update('id', { codigo: '001' })).rejects.toMatchObject(expected);
    expect(repository.findOne).toHaveBeenCalledTimes(2);
  });
  it('conserva los errores ajenos a la restricción', async () => {
    const error = { code: '23505', constraint: 'otra' };
    const service = new ProductoService({manager: {transaction: jest.fn().mockRejectedValue(error)}} as any, null as any, null as any);
    await expect(service.create({})).rejects.toBe(error);
  });
});
