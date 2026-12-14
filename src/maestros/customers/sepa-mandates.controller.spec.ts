import axios from 'axios';
import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { getTokenService } from '../../connection/getToken.service';
import type { runSqlService } from '../../connection/sqlConnection.service';
import type { customersService } from './customers.service';
import type { SepaMandateStatusesService } from './sepa-mandate-statuses.service';
import { SepaMandatesController } from './sepa-mandates.controller';

jest.mock('axios');

const token = 'token-sepa-solo-para-pruebas-de-integracion';
const company = '11111111-2222-4333-8444-555555555555';
const customerId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const command = {
  database: 'ERP_TEST',
  company,
  code: 123,
  iban: 'ES9121000418450200051332',
  signatureDate: '2024-06-05',
};

function setup() {
  const runSql = jest.fn<() => Promise<{ recordset: object[] }>>()
    .mockResolvedValueOnce({ recordset: [{ tenant: 'tenant-test', clientId: 'example', secret: 'example', environment: 'Sandbox' }] })
    .mockResolvedValueOnce({ recordset: [{ nif: 'B12345678' }] });
  const syncCustomers = jest.fn(async () => ({ customerId }));
  const getToken2 = jest.fn(async () => 'token-bc-pruebas');
  const statuses = { findAll: jest.fn(async () => ({ complete: true, validClientCodes: [123] })) };
  const controller = new SepaMandatesController(
    { syncCustomers } as unknown as customersService,
    { runSql } as unknown as runSqlService,
    { getToken2 } as unknown as getTokenService,
    statuses as unknown as SepaMandateStatusesService,
  );
  return { controller, runSql, syncCustomers, statuses };
}

describe('puente SEPA', () => {
  const previous = process.env.BC_SEPA_BRIDGE_TOKEN;
  beforeEach(() => {
    jest.resetAllMocks();
    process.env.BC_SEPA_BRIDGE_TOKEN = token;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.BC_SEPA_BRIDGE_TOKEN;
    else process.env.BC_SEPA_BRIDGE_TOKEN = previous;
  });

  it('solo acepta solicitudes autorizadas y restringe los parámetros de destino', async () => {
    const { controller, runSql } = setup();
    await expect(controller.activate('Bearer incorrecto', command)).rejects.toMatchObject({ status: 401 });
    await expect(controller.activate(`Bearer ${token}`, { ...command, database: 'ERP; SELECT 1' }))
      .rejects.toMatchObject({ status: 400 });
    expect(runSql).not.toHaveBeenCalled();
  });

  it('reserva las consultas de validez al puente autenticado', async () => {
    const { controller, statuses } = setup();
    expect(() => controller.statuses('Bearer incorrecto', { database: 'ERP_TEST' })).toThrow();
    expect(() => controller.statuses(`Bearer ${token}`, { database: 'ERP; SELECT 1' })).toThrow();
    expect(statuses.findAll).not.toHaveBeenCalled();
    await expect(controller.statuses(`Bearer ${token}`, { database: 'ERP_TEST' })).resolves.toEqual({
      complete: true,
      validClientCodes: [123],
    });
  });
  it('activa el mandato del cliente de la empresa acreedora con la fecha del documento', async () => {
    const { controller, syncCustomers } = setup();
    jest.mocked(axios.post).mockResolvedValueOnce({ status: 204 });
    await expect(controller.activate(`Bearer ${token}`, command)).resolves.toEqual({ active: true });
    expect(syncCustomers).toHaveBeenCalledWith(company, 'ERP_TEST', 'example', 'example', 'tenant-test', 'Sandbox', 'B12345678', '123');
    expect(axios.post).toHaveBeenCalledWith(
      expect.stringContaining(`/companies(${company})/customers(${customerId})/Microsoft.NAV.activateSepaMandate`),
      { iban: command.iban, signatureDate: command.signatureDate },
      expect.objectContaining({ headers: { Authorization: 'Bearer token-bc-pruebas', 'Accept-Language': 'en-US' } }),
    );
  });

  it('identifica la serie de mandatos ausente en la empresa de Business Central', async () => {
    const { controller } = setup();
    jest.mocked(axios.isAxiosError).mockReturnValueOnce(true);
    jest.mocked(axios.post).mockRejectedValueOnce({
      response: {
        status: 400,
        data: {
          error: {
            code: 'Application_FieldValidationException',
            message: 'Direct Debit Mandate Nos. must have a value in Sales & Receivables Setup: Primary Key=. It cannot be zero or empty. CorrelationId: 11111111-2222-4333-8444-555555555555.',
          },
        },
      },
    });

    await expect(controller.activate(`Bearer ${token}`, command)).rejects.toMatchObject({
      status: 409,
      response: { code: 'BC_SEPA_MANDATE_NUMBER_SERIES_REQUIRED' },
    });
  });
});
