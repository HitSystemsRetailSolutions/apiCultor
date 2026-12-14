import axios from 'axios';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { getTokenService } from '../../connection/getToken.service';
import type { runSqlService } from '../../connection/sqlConnection.service';
import type { helpersService } from '../../helpers/helpers.service';
import { customersService } from './customers.service';

jest.mock('axios');
jest.mock('mqtt', () => ({ connect: () => ({ publish: jest.fn() }) }));

const destination = ['company', 'Fac_HitRs', 'client', 'secret', 'tenant', 'environment'] as const;
const nif = '12345678Z';
const iban = 'ES9121000418450200051332';
const get = jest.mocked(axios.get);
const post = jest.mocked(axios.post);

function setup(paymentMethod: string, sourceIban: string | null) {
  const tokens = { getToken2: jest.fn(async () => 'token') };
  const sql = {
    runSql: jest.fn(async () => ({
      recordset: [{ CODIGO: '1', NIF: nif, NOMBREFISCAL: 'Cliente de prueba', FORMAPAGO: paymentMethod, IBAN: sourceIban }],
    })),
  };
  const helpers = { normalizeNIF: (value: string) => value };
  const service = new customersService(
    tokens as unknown as getTokenService,
    sql as unknown as runSqlService,
    helpers as helpersService,
  );
  jest.spyOn(service, 'getPaymentMethodId').mockResolvedValue('payment-method');
  jest.spyOn(service, 'getTaxAreaId').mockResolvedValue('tax-area');
  jest.spyOn(service, 'getPaymentTermId').mockResolvedValue('payment-term');
  jest.spyOn(service, 'getBankAccountCode').mockResolvedValue('1');
  return service;
}

describe('Mandato SEPA al dar de alta un cliente', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it.each([
    ['DOM.', iban],
    ['TRANSF.', undefined],
  ])('envía los datos de domiciliación correspondientes al método %s', async (method, expectedIban) => {
    get.mockResolvedValueOnce({ data: { value: [] } });
    post.mockResolvedValueOnce({ data: { id: 'customer', '@odata.etag': 'etag' } });

    await expect(setup(method, 'es91 2100-0418 4502 0005 1332').syncCustomers(...destination, nif))
      .resolves.toMatchObject({ customerNumber: nif, customerId: 'customer' });

    expect(post).toHaveBeenCalledTimes(1);
    const [url, payload] = post.mock.calls[0];
    expect(url).toMatch(/\/customers$/);
    if (expectedIban) {
      expect(payload).toHaveProperty('directDebitIban', expectedIban);
      expect(payload).toMatchObject({ type: 'Company', partnerType: 'Person' });
    } else {
      expect(payload).not.toHaveProperty('directDebitIban');
      expect(payload).not.toHaveProperty('partnerType');
    }
  });

  it('rechaza el alta DOM. si falta el IBAN', async () => {
    get.mockResolvedValueOnce({ data: { value: [] } });

    await expect(setup('DOM.', null).syncCustomers(...destination, nif)).rejects.toThrow('requiere un IBAN');
    expect(post).not.toHaveBeenCalled();
  });

  it('permite dar de alta clientes DOM. fuera de Fac_HitRs sin pedir un mandato', async () => {
    get.mockResolvedValueOnce({ data: { value: [] } });
    post.mockResolvedValueOnce({ data: { id: 'customer', '@odata.etag': 'etag' } });
    const [company, , ...connection] = destination;

    await expect(setup('DOM.', null).syncCustomers(company, 'Fac_Otra', ...connection, nif))
      .resolves.toMatchObject({ customerNumber: nif, customerId: 'customer' });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).not.toHaveProperty('directDebitIban');
  });

  it('corrige el tipo de socio de un cliente DOM. existente sin crear otro mandato', async () => {
    get.mockResolvedValueOnce({ data: { value: [{ id: 'customer' }] } });
    get.mockResolvedValueOnce({ data: { id: 'customer', partnerType: 'Company', '@odata.etag': 'etag' } });

    await expect(setup('DOM.', iban).syncCustomers(...destination, nif))
      .resolves.toMatchObject({ customerNumber: nif, customerId: 'customer' });
    expect(post).not.toHaveBeenCalled();
    const payload = jest.mocked(axios.patch).mock.calls[0][1];
    expect(payload).toHaveProperty('partnerType', 'Person');
    expect(payload).not.toHaveProperty('directDebitIban');
  });
});

describe('SWIFT en cuentas bancarias de clientes', () => {
  const patch = jest.mocked(axios.patch);
  const [company, , clientId, secret, tenant, environment] = destination;
  const account = {
    id: 'bank-account',
    code: '1',
    '@odata.etag': 'etag',
    bankBranchNo: '0418',
    bankAccountNo: '0200051332',
  };

  beforeEach(() => {
    jest.resetAllMocks();
  });

  function syncBankAccount(sourceIban: string, storedAccount: typeof account & { swiftCode: string }) {
    const service = setup('DOM.', sourceIban);
    jest.mocked(service.getBankAccountCode).mockRestore();
    get.mockResolvedValueOnce({ data: { value: [storedAccount] } });
    return service.getBankAccountCode(sourceIban, nif, company, clientId, secret, tenant, environment);
  }

  it('conserva el SWIFT si el código de entidad no está en el catálogo', async () => {
    const unknownBankIban = iban.replace('2100', '9999');

    await expect(syncBankAccount(unknownBankIban, { ...account, swiftCode: 'TESTESMMXXX' })).resolves.toBe('1');
    expect(patch).not.toHaveBeenCalled();
  });

  it('conserva el SWIFT registrado al actualizar otros campos de la cuenta', async () => {
    await expect(syncBankAccount(iban, { ...account, bankBranchNo: '', swiftCode: 'TESTESMM123' })).resolves.toBe('1');
    expect(patch).toHaveBeenCalledWith(
      expect.stringContaining('/CustomerBankAccount(bank-account)'),
      { bankBranchNo: '0418' },
      expect.objectContaining({ headers: expect.objectContaining({ 'If-Match': 'etag' }) }),
    );
  });

  it('completa un SWIFT vacío para un banco identificado', async () => {
    await expect(syncBankAccount(iban, { ...account, swiftCode: '' })).resolves.toBe('1');
    expect(patch).toHaveBeenCalledWith(
      expect.stringContaining('/CustomerBankAccount(bank-account)'),
      { swiftCode: 'CAIXESBBXXX' },
      expect.any(Object),
    );
  });

  it('reconoce el banco 2038 en una cuenta registrada como CCC', async () => {
    const ccc = '20380418450200051332';

    await expect(syncBankAccount(ccc, { ...account, swiftCode: '' })).resolves.toBe('1');
    expect(get).toHaveBeenCalledWith(
      expect.stringContaining(`IBAN eq '${ccc}'`),
      expect.any(Object),
    );
    expect(patch).toHaveBeenCalledWith(
      expect.stringContaining('/CustomerBankAccount(bank-account)'),
      { swiftCode: 'CAIXESBBXXX' },
      expect.any(Object),
    );
  });
});
