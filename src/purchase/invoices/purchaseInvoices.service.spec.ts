import { purchaseInvoicesService } from './purchaseInvoices.service';

jest.mock('mqtt', () => ({ connect: () => ({ publish: jest.fn() }) }));
jest.mock('src/connection/getToken.service', () => ({}), { virtual: true });
jest.mock('src/connection/sqlConnection.service', () => ({}), { virtual: true });
jest.mock('src/maestros/vendors/vendors.service', () => ({}), { virtual: true });
jest.mock('src/maestros/items/items.service', () => ({}), { virtual: true });
jest.mock('src/maestros/locations/locations.service', () => ({}), { virtual: true });
jest.mock('src/sales/noSerie/noSerie.service', () => ({}), { virtual: true });

it('preserves both purchase and return lines for the same item, with zero net amount and quantity', async () => {
  const deposit = { Plu: 'MP-42', Nombre: 'Envases de prueba', Tornat: 0, UnitPrice: 6, Descuento: 0, Iva: 0 };
  const runSql = jest.fn().mockResolvedValue({
    recordset: [
      { ...deposit, Servit: 4 },
      { ...deposit, Servit: -4 },
      { ...deposit, Plu: 'MP-43', Nombre: 'Material de prueba', Servit: 1, UnitPrice: 10, Iva: 21 },
    ],
  });
  const items = {
    getItemFromAPI: jest.fn().mockImplementation((_company, _database, item: string) => Promise.resolve(item)),
    getItemNumberFromAPI: jest.fn().mockResolvedValue('ART-FIXTURE'),
  };
  type Dependencies = ConstructorParameters<typeof purchaseInvoicesService>;
  const service = new purchaseInvoicesService(undefined, { runSql } as unknown as Dependencies[1],
    undefined, items as unknown as Dependencies[3], undefined, undefined, undefined);
  const { invoiceData } = await service.processInvoiceLines(
    { purchaseInvoiceLines: [] }, 'purchaseInvoiceLines', 'company-fixture',
    'fixture', '[ccFacturas_2026_DATA]', 'invoice-fixture', 'B12345678',
    'client-fixture', 'unused', 'tenant-fixture', 'test-fixture', 12.1,
  );

  expect(invoiceData.purchaseInvoiceLines).toMatchObject([
    { itemId: 'MP-42', quantity: 4, unitCost: 6, taxCode: 'IVA0' },
    { itemId: 'MP-42', quantity: -4, unitCost: 6, taxCode: 'IVA0' },
    { itemId: 'MP-43', quantity: 1, unitCost: 10, taxCode: 'IVA21' },
  ]);
  expect(runSql.mock.calls[0][0]).toMatch(/GROUP BY[\s\S]*CASE WHEN f\.Servit < 0 THEN 1 ELSE 0 END/i);
});

it.each([true, false])('saves tracking with the vendor-code column available: %s', async (hasVendorCode) => {
  const columns = ['HIT_ProveidorNom', 'HIT_NumFactura', 'HIT_SerieFactura', 'HIT_Total'];
  if (hasVendorCode) columns.push('HIT_ProveidorCodi');
  const runSql = jest.fn().mockResolvedValueOnce({ recordset: columns.map((name) => ({ name })) })
    .mockResolvedValueOnce({});
  type SqlService = ConstructorParameters<typeof purchaseInvoicesService>[1];
  const service = new purchaseInvoicesService(undefined, { runSql } as unknown as SqlService,
    undefined, undefined, undefined, undefined, undefined);
  jest.spyOn(service, 'getPurchaseFromAPI').mockResolvedValue({ data: {
    id: 'bc-invoice',
    number: 'DRAFT-1',
    postingDate: '2027-01-02',
    vendorId: 'bc-vendor',
    vendorName: "Proveedor d'Exemple",
    vendorNumber: 'P001',
    totalAmountIncludingTax: 12.1,
  } } as Awaited<ReturnType<typeof service.getPurchaseFromAPI>>);

  await service.updateSQLPurchase('company', 'bc-invoice', 'purchaseInvoices', 'client', 'unused',
    'tenant', 'environment', 'hit-invoice', 'hit-db', { number: 'F-001', total: 12.1 });

  expect(runSql).toHaveBeenNthCalledWith(1,
    expect.stringMatching(/IF OBJECT_ID\(N'BC_SyncPurchase_2027', N'U'\) IS NULL\s+BEGIN TRY\s+CREATE TABLE \[dbo\]\.\[BC_SyncPurchase_2027\]/),
    'hit-db');
  expect(runSql).toHaveBeenNthCalledWith(2,
    expect.stringMatching(/UPDATE \[BC_SyncPurchase_2027\][\s\S]*IF @@ROWCOUNT = 0\s+INSERT INTO \[BC_SyncPurchase_2027\]/),
    'hit-db', expect.objectContaining({ idPurchaseHit: 'hit-invoice', sourceNumber: 'F-001', sourceTotal: 12.1,
      vendorName: "Proveedor d'Exemple" }));
  const [writeSql] = runSql.mock.calls[1];
  expect(writeSql).toContain('HIT_NumFactura');
  expect(writeSql.includes('HIT_ProveidorCodi')).toBe(hasVendorCode);
  expect(writeSql.includes('@vendorNumber')).toBe(hasVendorCode);
});
