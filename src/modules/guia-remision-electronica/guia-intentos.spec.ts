import { GuiaRemisionElectronicaService } from './guia-remision-electronica.service';

function fixture() {
  const row: any = { id: 'g', info_adicional: { sri_envio_controlado: true }, clave_acceso: 'clave', ambiente: '1', estado_emision: 'FIRMADA', xml_signed: '<xml/>' };
  const history: any[] = [];
  const manager = {
    findOne: async () => row,
    save: async (_: unknown, value: any) => value,
    query: async (sql: string, args: any[]) => {
      if (sql.includes('INSERT INTO')) history.unshift({ id: args[0], estado: 'EN_CURSO', reciente: true });
      if (sql.includes('UPDATE kpi')) Object.assign(history.find(r => r.id === args[0]), { estado: args[1], raw: args[2] });
      return history;
    },
  };
  const service: any = Object.assign(Object.create(GuiaRemisionElectronicaService.prototype), {
    dataSource: { transaction: (fn: any) => fn(manager) },
    getSriWsUrl: () => 'https://sri.invalid',
    toGuideResponse: (g: any) => g, emitGuideStatusUpdate: jest.fn(),
    scheduleGuideStatusTracking: jest.fn(), clearGuideStatusTracking: jest.fn(),
  });
  return { service, history, row };
}

describe('Seguimiento de guías', () => {
  afterEach(() => { jest.restoreAllMocks(); });
  it('persiste la reserva antes de enviar y consulta por clave tras un corte', async () => {
    const { service, history } = fixture();
    const call = jest.spyOn(global, 'fetch').mockImplementationOnce(async () => {
      expect(history[0].estado).toBe('EN_CURSO');
      throw new TypeError('timeout');
    }).mockResolvedValueOnce(new Response('<estado>AUTORIZADO</estado>'));
    expect((await service.authorizeGuide('g')).estado_emision).toBe('SIN_RESPUESTA');
    expect(history[0].estado).toBe('SIN_RESPUESTA');
    expect((await service.authorizeGuide('g')).estado_emision).toBe('AUTORIZADA');
    expect(call.mock.calls[1][1]?.body).toContain('claveAccesoComprobante');
    await service.authorizeGuide('g');
    expect(call).toHaveBeenCalledTimes(2);
  });
  it('verifica una guía antigua por clave antes de emitir y evita duplicarla', async () => {
    const { service, row } = fixture();
    row.info_adicional = null;
    const call = jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response('<estado>AUTORIZADO</estado>'));
    expect((await service.authorizeGuide('g')).estado_emision).toBe('AUTORIZADA');
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][1]?.body).toContain('claveAccesoComprobante');
  });
  it('una guía antigua solo se envía si la consulta devuelve cero comprobantes', async () => {
    const { service, row } = fixture();
    row.info_adicional = null;
    const call = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('<numeroComprobantes>0</numeroComprobantes>'))
      .mockResolvedValueOnce(new Response('<estado>DEVUELTA</estado>'));
    await service.authorizeGuide('g');
    expect(call.mock.calls[0][1]?.body).toContain('claveAccesoComprobante');
    expect(call.mock.calls[1][1]?.body).toContain('validarComprobante');
  });
  it('guarda RECIBIDA aunque falle el segundo servicio', async () => {
    const { service, history } = fixture();
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response('<estado>RECIBIDA</estado>'))
      .mockResolvedValueOnce(new Response('', { status: 503 }));
    expect((await service.authorizeGuide('g')).estado_emision).toBe('SIN_RESPUESTA');
    expect(history.map(r => r.estado)).toEqual(['SIN_RESPUESTA', 'RECIBIDA']);
    expect(history[1].raw).toContain('RECIBIDA');
  });
  it('una devolución real es final y no inicia sondeo', async () => {
    const { service } = fixture();
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response('<estado>DEVUELTA</estado>'));
    expect((await service.authorizeGuide('g')).estado_emision).toBe('DEVUELTA');
    expect(service.scheduleGuideStatusTracking).not.toHaveBeenCalled();
  });
  it('no duplica el XML al recibir dos confirmaciones', async () => {
    const { service, history } = fixture();
    history.push({ estado: 'EN_CURSO', reciente: true });
    const call = jest.spyOn(global, 'fetch');
    await service.authorizeGuide('g');
    expect(call).not.toHaveBeenCalled();
  });
});
