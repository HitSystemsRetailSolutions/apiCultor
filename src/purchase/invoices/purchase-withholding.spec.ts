import { hasZeroVatOnWithholding, PURCHASE_WITHHOLDING_ACCOUNT_FILTER, purchaseWithholdingLine, resolvePurchaseWithholding } from './purchase-withholding';

const rental = { Nombre: 'Alquiler de ejemplo', UnitPrice: 500, Servit: 1, Tornat: 0, Iva: 21, Descuento: 0 };
const irpf = { Nombre: 'IRPF', UnitPrice: 19, Servit: 1, Tornat: 0, Iva: 0, Descuento: 0 };

it('looks up eligible 4751 accounts without requiring a company or a fixed account number', () => {
  expect(PURCHASE_WITHHOLDING_ACCOUNT_FILTER).toBe(
    "startswith(number,'4751') and directPosting eq true and blocked eq false",
  );
});

it('takes a 19 percent withholding out of the purchase lines while keeping VAT and payable correct', () => {
  expect(resolvePurchaseWithholding([irpf, rental], 510, false)).toEqual({
    lines: [rental],
    withholding: { amountCents: 9500, vatCents: 10500, payableCents: 51000 },
  });
  expect(purchaseWithholdingLine('4751099', 9500)).toMatchObject({
    lineType: 'Account', lineObjectNumber: '4751099', quantity: 1, unitCost: -95, taxCode: 'IVA0',
  });
});

it('requires Business Central to confirm the explicit zero VAT code on the withholding line', () => {
  expect(hasZeroVatOnWithholding({ taxCode: 'IVA0', taxPercent: 0 })).toBe(true);
  expect(hasZeroVatOnWithholding({ taxCode: '', taxPercent: 0 })).toBe(false);
  expect(hasZeroVatOnWithholding({ taxCode: 'IVA21', taxPercent: 21 })).toBe(false);
  expect(hasZeroVatOnWithholding({ taxCode: 'IVA0', taxPercent: null })).toBe(false);
});

it('rejects mismatched totals and ambiguous withholding markers', () => {
  expect(() => resolvePurchaseWithholding([rental, irpf], 624, false)).toThrow('no cuadran');
  expect(() => resolvePurchaseWithholding([rental, irpf, irpf], 510, false)).toThrow('Revisa el detalle');
});

it('leaves ordinary purchase lines in the existing flow', () => {
  expect(resolvePurchaseWithholding([rental], 605, false)).toEqual({
    lines: [rental],
    withholding: undefined,
  });
});

it('uses signed quantities to calculate withholding when a purchase includes a return', () => {
  const purchase = { ...rental, Nombre: 'Material de prueba', UnitPrice: 10, Servit: 4 };
  const returned = { ...purchase, Servit: -4 };
  const lines = [rental, purchase, returned];
  expect(resolvePurchaseWithholding([...lines, irpf], 510, false)).toEqual({
    lines,
    withholding: { amountCents: 9500, vatCents: 10500, payableCents: 51000 },
  });
});
