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
