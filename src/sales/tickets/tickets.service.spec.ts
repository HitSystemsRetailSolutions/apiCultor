import axios from 'axios';
import { ticketsService } from './tickets.service';

jest.mock('axios');
jest.mock('mqtt', () => ({ connect: () => ({ publish: jest.fn() }) }));
jest.mock('src/connection/getToken.service', () => ({}), { virtual: true });
jest.mock('src/connection/sqlConnection.service', () => ({}), { virtual: true });
jest.mock('src/connection/azureSASToken.service', () => ({}), { virtual: true });
jest.mock('src/maestros/locations/locations.service', () => ({}), { virtual: true });
jest.mock('src/maestros/customers/customers.service', () => ({}), { virtual: true });
jest.mock('src/maestros/items/items.service', () => ({}), { virtual: true });
jest.mock('src/sales/invoices/invoices.service', () => ({}), { virtual: true });
jest.mock('src/helpers/helpers.service', () => ({}), { virtual: true });

const baseURL = process.env.baseURL;
const invoice = 'VENTAS_51_20261127';

function createService(runSql = jest.fn()) {
  return new ticketsService(...[
    { getToken2: jest.fn().mockResolvedValue('token-test') },
    { runSql },
    { getLocationFromAPI: jest.fn().mockResolvedValue('location') },
    null,
    null,
    null,
    null,
    null,
  ] as unknown as ConstructorParameters<typeof ticketsService>);
}

beforeEach(() => {
  jest.resetAllMocks();
  process.env.baseURL = 'https://bc.example';
});

afterEach(() => {
  if (baseURL === undefined) delete process.env.baseURL;
  else process.env.baseURL = baseURL;
  jest.restoreAllMocks();
});

it('acota la consulta de facturas y conserva las variantes de referencia en páginas posteriores', async () => {
  const nextLink = 'https://bc.example/salesInvoices?$skiptoken=next';
  jest.mocked(axios.get)
    .mockResolvedValueOnce({ data: {
      value: [
        { id: 'cash', externalDocumentNumber: `${invoice}_Efectivo` },
        { id: 'other-store', externalDocumentNumber: 'VENTAS_510_20261127' },
        { id: 'other-day', externalDocumentNumber: 'VENTAS_51_20261128' },
      ],
      '@odata.nextLink': nextLink,
    } })
    .mockResolvedValueOnce({ data: { value: [
      { id: 'card', externalDocumentNumber: 'VENTAS_Paytef_51_20261127' },
    ] } });

  await expect(createService().getInvoiceID('company', invoice, 'client', 'secret', 'tenant', 'Sandbox'))
    .resolves.toEqual(['cash', 'card']);

  const [[requestUrl], [nextUrl]] = jest.mocked(axios.get).mock.calls;
  expect(new URL(requestUrl).searchParams.get('$filter')).toBe(
    "startswith(externalDocumentNumber, 'VENTAS_') and contains(externalDocumentNumber, '_51') and contains(externalDocumentNumber, '20261127')",
  );
  expect(nextUrl).toBe(nextLink);
});

it('deja pendiente el día si Business Central cancela la consulta antes de importar', async () => {
  const runSql = jest.fn()
    .mockResolvedValueOnce({ recordset: [{ TimeStamp: new Date('2026-11-26T12:00:00Z') }] })
    .mockResolvedValueOnce({ recordset: [
      { Data: new Date('2026-11-27T12:00:00Z') },
      { Data: new Date('2026-11-28T12:00:00Z') },
    ] })
    .mockResolvedValueOnce({ recordset: [] })
    .mockResolvedValue({ recordset: [{ import: 1 }] });
  const service = createService(runSql);
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  const error = { error: { code: 'RequestTimeout', message: 'CorrelationId: example' } };
  jest.mocked(axios.get).mockRejectedValue({ response: { data: error } });

  await expect(service.syncTickets('company', 'database', 'client', 'secret', 'tenant', 'Sandbox', ['51']))
    .resolves.toBe(false);

  expect(log).toHaveBeenCalledWith(expect.stringContaining('2026-11-27 en la tienda 51 al limpiar'), error);
  expect(axios.get).toHaveBeenCalledTimes(1);
  expect(axios.post).not.toHaveBeenCalled();
  expect(runSql.mock.calls.some(([sql]) => sql.includes('UPDATE records'))).toBe(false);
});

describe('limpieza de borradores antes de importar', () => {
  const draft = { id: 'draft-id', externalDocumentNumber: `${invoice}_EFECT`, status: 'Draft', '@odata.etag': 'W/"v1"' };
  const posted = { ...draft, id: 'posted-id', status: 'Open' };

  it.each([
    { result: 'el borrador ya no existe', remaining: [], canImport: true },
    { result: 'el borrador sigue existiendo', remaining: [draft], canImport: false },
    { result: 'la factura está registrada con otro ID', remaining: [posted], canImport: false },
  ])('comprueba el resultado del DELETE tras un timeout cuando $result', async ({ remaining, canImport }) => {
    const runSql = jest.fn()
      .mockResolvedValueOnce({ recordset: [{ TimeStamp: new Date('2026-11-26T12:00:00Z') }] })
      .mockResolvedValueOnce({ recordset: [{ Data: new Date('2026-11-27T12:00:00Z') }] })
      .mockResolvedValueOnce({ recordset: [] })
      .mockResolvedValue({ recordset: [{ import: 1 }] });
    const service = createService(runSql);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const exportCsv = jest.spyOn(service, 'exportTicketsToCsv').mockRejectedValue(new Error('Fin de la prueba'));
    jest.mocked(axios.get)
      .mockResolvedValueOnce({ data: { value: [draft] } })
      .mockResolvedValueOnce({ data: { value: remaining } });
    jest.mocked(axios.isAxiosError).mockReturnValue(true);
    jest.mocked(axios.delete).mockRejectedValue({ response: { data: { error: { code: 'RequestTimeout' } } } });

    await service.syncTickets('company', 'database', 'client', 'secret', 'tenant', 'Sandbox', ['51'], '2026-11-27');

    expect(axios.delete).toHaveBeenCalledTimes(1);
    expect(axios.delete).toHaveBeenCalledWith(expect.stringContaining('(draft-id)'), {
      headers: expect.objectContaining({ 'If-Match': draft['@odata.etag'] }),
    });
    expect(exportCsv).toHaveBeenCalledTimes(canImport ? 1 : 0);
  });
});
