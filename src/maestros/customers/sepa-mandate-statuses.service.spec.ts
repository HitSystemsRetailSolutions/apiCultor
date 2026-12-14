import axios from 'axios';
import type { getTokenService } from '../../connection/getToken.service';
import type { runSqlService } from '../../connection/sqlConnection.service';
import { helpersService } from '../../helpers/helpers.service';
import { SepaMandateStatusesService } from './sepa-mandate-statuses.service';

jest.mock('axios');

const company = '11111111-2222-4333-8444-555555555555';
const secondCompany = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const iban = 'ES9121000418450200051332';
const target = { id: company, tenant: 'tenant', environment: 'Sandbox', clientId: 'client', secret: 'example', matches: 1 };

function service(companies = [target]) {
  const runSql = jest.fn()
    .mockResolvedValueOnce({ recordset: companies })
    .mockResolvedValueOnce({ recordset: [
      { code: 123, nif: 'b12345678', iban: 'ES91 2100 0418 4502 0005 1332' },
      { code: 124, nif: 'B12345678', iban: 'ES7921000813610123456789' },
      { code: 125, nif: 'A87654321', iban },
    ] });
  return new SepaMandateStatusesService(
    { runSql } as unknown as runSqlService,
    { getToken2: jest.fn().mockResolvedValue('token-test') } as unknown as getTokenService,
    new helpersService(),
  );
}

describe('validez de mandatos en el listado', () => {
  beforeEach(() => jest.resetAllMocks());

  it('solo confirma clientes cuyo NIF e IBAN coinciden con la cuenta del mandato vigente', async () => {
    jest.mocked(axios.get)
      .mockResolvedValueOnce({ data: { value: [], '@odata.nextLink': '?%24skiptoken=next' } })
      .mockResolvedValueOnce({ data: { value: [{ customerNumber: 'B12345678', iban }] } });

    await expect(service().findAll('ERP_TEST')).resolves.toEqual({
      complete: true,
      validClientCodes: [123],
    });
    expect(jest.mocked(axios.get).mock.calls[1][0]).toContain('/sepaMandateStatuses?%24skiptoken=next');
  });

  it('conserva las confirmaciones y marca la consulta incompleta si falla una empresa', async () => {
    jest.mocked(axios.get)
      .mockResolvedValueOnce({ data: { value: [{ customerNumber: 'B12345678', iban }] } })
      .mockRejectedValueOnce(new Error('Business Central unavailable'));

    await expect(service([target, { ...target, id: secondCompany }]).findAll('ERP_TEST')).resolves.toEqual({
      complete: false,
      validClientCodes: [123],
    });
  });
});
