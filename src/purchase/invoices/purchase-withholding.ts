export type PurchaseSourceLine = {
  Nombre: string;
  UnitPrice: number;
  Servit: number;
  Tornat: number;
  Iva: number;
  Descuento: number;
};

export class PurchaseWithholdingError extends Error {}

export const PURCHASE_WITHHOLDING_ACCOUNT_FILTER =
  "startswith(number,'4751') and directPosting eq true and blocked eq false";

export const PURCHASE_WITHHOLDING_TAX_CODE = 'IVA0';

export function hasZeroVatOnWithholding(line?: { taxCode?: string; taxPercent?: number | string | null }): boolean {
  return line?.taxCode === PURCHASE_WITHHOLDING_TAX_CODE &&
    line.taxPercent != null && String(line.taxPercent).trim() !== '' && Number(line.taxPercent) === 0;
}

export function purchaseWithholdingLine(account: string, amountCents: number) {
  return {
    lineType: 'Account',
    lineObjectNumber: account,
    description: 'Retención IRPF',
    quantity: 1,
    unitCost: -amountCents / 100,
    taxCode: PURCHASE_WITHHOLDING_TAX_CODE,
  };
}

export function cents(amount: number) {
  return Math.sign(amount) * Math.round((Math.abs(amount) + Number.EPSILON) * 100);
}

export function resolvePurchaseWithholding<T extends PurchaseSourceLine>(lines: T[], payable: number, isCreditMemo: boolean) {
  const isWithholding = (line: T) => /^(?:RETENCI[ÓO]N?\s+)?I\.?R\.?P\.?F\.?$/i.test(line.Nombre?.trim());
  const markers = lines.filter(isWithholding);
  if (!markers.length) return { lines, withholding: undefined };
  const [marker] = markers;
  if (isCreditMemo || markers.length !== 1 || Number(marker.Servit) !== 1 ||
    Number(marker.Tornat ?? 0) !== 0 || Number(marker.Iva) !== 0 || Number(marker.Descuento ?? 0) !== 0)
    throw new PurchaseWithholdingError('Revisa el detalle de la retención IRPF en la factura de origen.');

  const purchases = lines.filter((line) => !isWithholding(line));
  const vatBases = new Map<number, number>();
  for (const line of purchases) {
    const quantity = Number(line.Servit ?? 0) - Math.abs(Number(line.Tornat ?? 0));
    const vatRate = Number(line.Iva);
    const amount = cents(quantity * Number(line.UnitPrice) * (1 - Number(line.Descuento ?? 0) / 100));
    if (!Number.isFinite(vatRate) || !Number.isSafeInteger(amount))
      throw new PurchaseWithholdingError('La base o el IVA del detalle de la factura no son válidos.');
    vatBases.set(vatRate, (vatBases.get(vatRate) ?? 0) + amount);
  }
  let baseCents = 0;
  let vatCents = 0;
  for (const [rate, amount] of vatBases) {
    baseCents += amount;
    vatCents += cents(amount * rate / 10000);
  }
  const amountCents = baseCents + vatCents - cents(payable);
  const rate = Number(marker.UnitPrice);
  if (!Number.isFinite(payable) || payable <= 0 || rate <= 0 || rate > 100 ||
    amountCents <= 0 || amountCents !== cents(baseCents * rate / 10000))
    throw new PurchaseWithholdingError('El porcentaje de IRPF y el total de la factura no cuadran con la base y el IVA.');
  return { lines: purchases, withholding: { amountCents, vatCents, payableCents: cents(payable) } };
}
