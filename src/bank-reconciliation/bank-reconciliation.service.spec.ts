import axios from 'axios';
import { Logger } from '@nestjs/common';
import type { getTokenService } from '../connection/getToken.service';
import { helpersService } from '../helpers/helpers.service';
import { BANK_TEST_COMPANY, BankReconciliationService } from './bank-reconciliation.service';

jest.mock('axios');

const key = 'a'.repeat(64);
const originalEnv = process.env;
const create = axios.create as jest.Mock;
const get = jest.fn();
const post = jest.fn();
const token = jest.fn().mockResolvedValue('sandbox-test-token');
const service = new BankReconciliationService({ getToken2: token } as unknown as getTokenService, new helpersService());

beforeEach(() => {
  process.env = { ...originalEnv, BC_BANK_COMPANY_ID: BANK_TEST_COMPANY, BC_BANK_ENVIRONMENT: 'sandbox-fixture', tenant: 'fictional', entorno: 'ambient-fixture', client_id: 'fictional', client_secret: 'fictional' };
  jest.clearAllMocks();
  get.mockReset();
  post.mockReset();
  create.mockReturnValue({ get, post });
});
afterEach(() => { process.env = originalEnv; });

it('rejects an unapproved destination before obtaining a token', async () => {
  await expect(service.execute({ operation: 'register', importKey: key, companyId: '11111111-1111-4111-8111-111111111111' })).rejects.toThrow('empresa bancaria de pruebas');
  expect(token).not.toHaveBeenCalled();
});

it('reports a missing invoice without sending it or preparing the statement', async () => {
  get.mockResolvedValueOnce({ status: 404 });
  await expect(service.execute({ operation: 'prepare', importKey: key, companyId: BANK_TEST_COMPANY, statement: {
    lines: [{ allocations: [{ kind: 'vendor', invoiceNumber: 'F-EJEMPLO', amount: -10 }] }],
  } })).rejects.toThrow(/F-EJEMPLO.*Recibidas/);
  expect(post).not.toHaveBeenCalled();
});

it.each([
  { taxId: 'B12345678', bcTaxId: 'B12345678', outcome: 'sent' },
  { taxId: 'B12345678', bcTaxId: 'B12345678', outcome: 'duplicate' },
  { taxId: 'ie 1234567 a', bcTaxId: 'IE1234567A', outcome: 'sent' },
  { taxId: 'IE1234567A', bcTaxId: 'IE1234567B', outcome: 'missing' },
])('matches a registered purchase by exact vendor and reference ($taxId, $outcome)', async ({ taxId, bcTaxId, outcome }) => {
  const externalId = key.slice(0, 32).toUpperCase();
  const registered = { number: 'BC-EJEMPLO', vendorId: '55555555-5555-4555-a555-555555555555', vendorNumber: 'P-EJEMPLO', vendorInvoiceNumber: "F'EJEMPLO", status: 'Open' };
  get.mockResolvedValueOnce({ status: 404 })
    .mockResolvedValueOnce({ data: { value: [registered, { ...registered, number: 'OTRO', status: outcome === 'duplicate' ? 'Open' : 'Draft' }] } })
    .mockResolvedValueOnce({ data: { taxRegistrationNumber: bcTaxId } });
  post.mockResolvedValueOnce({ data: { externalId } });
  const pending = service.execute({
    operation: 'movement', importKey: key, companyId: BANK_TEST_COMPANY,
    statement: { lines: [{ externalId, allocations: [{ kind: 'vendor', amount: -10, invoiceNumber: "F'EJEMPLO", vendorTaxId: taxId }] }] },
  });
  if (outcome !== 'sent') {
    await expect(pending).rejects.toThrow(outcome === 'duplicate' ? 'varias coincidencias' : 'Envíala primero desde Recibidas');
    expect(post).not.toHaveBeenCalled();
  } else {
    await expect(pending).resolves.toEqual({ status: 'sent' });
    expect(JSON.parse(post.mock.calls[0][1].payload).lines[0].allocations).toEqual([
      { kind: 'vendor', amount: -10, partnerNo: 'P-EJEMPLO', documentNo: 'BC-EJEMPLO' },
    ]);
  }
  expect(get.mock.calls[1][1].params.$filter).toBe("vendorInvoiceNumber eq 'F''EJEMPLO'");
  expect(get.mock.calls[2][0]).toContain(`/vendors(${registered.vendorId})`);
});

it.each(['Open', 'Draft'])('only sends the net payment for a posted supplier credit memo (%s)', async (status) => {
  const externalId = key.slice(0, 32).toUpperCase();
  const vendorId = '55555555-5555-4555-a555-555555555555';
  get.mockResolvedValueOnce({ status: 404 })
    .mockResolvedValueOnce({ data: { value: [
      { number: 'BC-FAC-10', vendorId, vendorNumber: 'P-EJEMPLO', vendorInvoiceNumber: 'FAC-10', status: 'Open' },
    ] } })
    .mockResolvedValueOnce({ data: { taxRegistrationNumber: 'B12345678' } })
    .mockResolvedValueOnce({ data: { value: [
      { number: 'BC-AB-10', vendorId, vendorNumber: 'P-EJEMPLO', vendorCreditMemoNumber: 'AB-10', status },
    ] } })
    .mockResolvedValueOnce({ data: { taxRegistrationNumber: 'B12345678' } });
  post.mockResolvedValueOnce({ data: { externalId } });
  const transfer = service.execute({
    operation: 'movement', importKey: key, companyId: BANK_TEST_COMPANY,
    statement: { lines: [{ externalId, allocations: [
      { kind: 'vendor', invoiceNumber: 'FAC-10', vendorTaxId: 'B12345678', amount: -130 },
      { kind: 'vendor', creditMemo: true, invoiceNumber: 'AB-10', vendorTaxId: 'B12345678', amount: 9 },
    ] }] },
  });
  if (status === 'Draft') {
    await expect(transfer).rejects.toThrow(/AB-10.*Recibidas/);
    expect(post).not.toHaveBeenCalled();
    return;
  }
  await expect(transfer).resolves.toEqual({ status: 'sent' });
  expect(get.mock.calls[3][0]).toMatch(/\/purchaseCreditMemos$/);
  expect(get.mock.calls[3][1].params.$filter).toBe("vendorCreditMemoNumber eq 'AB-10'");
  expect(JSON.parse(post.mock.calls[0][1].payload).lines[0].allocations).toEqual([
    { kind: 'vendorNet', amount: -121, partnerNo: 'P-EJEMPLO', documentNo: 'BC-FAC-10', offsetCreditDocumentNo: 'BC-AB-10', offsetCreditAmount: 9 },
  ]);
});

it('requires a banking environment even when the usual invoice environment is configured', async () => {
  delete process.env.BC_BANK_ENVIRONMENT;
  await expect(service.execute({ operation: 'register', importKey: key, companyId: BANK_TEST_COMPANY })).rejects.toThrow('entorno de pruebas');
  expect(token).not.toHaveBeenCalled();
});

it('allows the designated test company inside Production and keeps the company scoped in the URL', async () => {
  process.env.BC_BANK_ENVIRONMENT = ' Production ';
  const externalId = key.slice(0, 32).toUpperCase();
  get.mockResolvedValueOnce({ status: 200, data: { externalId } });
  await expect(service.execute({ operation: 'movement', importKey: key, companyId: BANK_TEST_COMPANY })).resolves.toEqual({ status: 'sent' });
  expect(get.mock.calls[0][0]).toContain(`/Production/api/hitsystems/banking/v1.0/companies(${BANK_TEST_COMPANY})/`);
  expect(post).not.toHaveBeenCalled();
});

it('does not register an extract that BC already reports as registered', async () => {
  get.mockResolvedValueOnce({ status: 200, data: { bankAccountNo: 'BANCO-EJEMPLO', statementNo: '12', registered: true } });
  await expect(service.execute({ operation: 'register', importKey: key, companyId: BANK_TEST_COMPANY })).resolves.toMatchObject({ status: 'registered', statementNo: '12' });
  expect(post).not.toHaveBeenCalled();
  expect(get.mock.calls[0][0]).toContain(`companies(${BANK_TEST_COMPANY})`);
  expect(get.mock.calls[0][0]).toContain('/sandbox-fixture/');
});

it('sends one approved movement and treats a repeated request as already sent', async () => {
  const externalId = key.slice(0, 32).toUpperCase();
  get.mockResolvedValueOnce({ status: 404 }).mockResolvedValueOnce({ status: 200, data: { externalId } });
  post.mockResolvedValueOnce({ data: { externalId } });
  const command = {
    operation: 'movement', importKey: key, companyId: BANK_TEST_COMPANY,
    statement: { lines: [{ externalId, allocations: [{ kind: 'account', amount: 10, account: '7590000', accountName: 'Ingresos de ejemplo' }] }] },
  };
  await expect(service.execute(command)).resolves.toEqual({ status: 'sent' });
  await expect(service.execute(command)).resolves.toEqual({ status: 'sent' });
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0][0]).toMatch(/\/bankMovements$/);
  expect(post.mock.calls[0][1]).toMatchObject({ externalId });
  expect(JSON.parse(post.mock.calls[0][1].payload)).toMatchObject(command.statement);
});

it('identifies a posting permission failure without exposing the internal BC error to callers', async () => {
  const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  try {
    const externalId = key.slice(0, 32).toUpperCase();
    get.mockResolvedValueOnce({ status: 404 });
    post.mockRejectedValueOnce({ response: { status: 403, data: { error: { code: 'Authorization_PermissionDenied', message: 'Internal fixture detail. CorrelationId: 11111111-1111-4111-8111-111111111111.' } } } });
    (axios.isAxiosError as unknown as jest.Mock).mockReturnValueOnce(true);
    await expect(service.execute({
      operation: 'movement', importKey: key, companyId: BANK_TEST_COMPANY,
      statement: { lines: [{ externalId, allocations: [{ kind: 'account', amount: 10, account: '75900000' }] }] },
    })).rejects.toThrow('Comprueba los permisos de registro');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[registro del movimiento]: HTTP 403, código Authorization_PermissionDenied'));
  } finally {
    log.mockRestore();
  }
});
