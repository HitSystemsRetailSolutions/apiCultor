import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import axios from 'axios';
import { getTokenService } from '../connection/getToken.service';
import { helpersService } from '../helpers/helpers.service';

export const BANK_TEST_COMPANY = '6e9b8155-dee8-f111-84e4-7ced8d46214b';
const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const importKey = /^[0-9a-f]{64}$/i;

function vendorTaxIdForMatch(value: string | undefined) {
  const normalized = (value ?? '').trim().toUpperCase().replace(/[\s.\/-]/g, '');
  return /^[A-Z0-9]{3,30}$/.test(normalized) && /[0-9]/.test(normalized) ? normalized : null;
}

type Allocation = {
  kind: 'account' | 'customer' | 'vendor';
  amount: number;
  account?: string;
  invoiceId?: string;
  creditMemo?: boolean;
  invoiceNumber?: string;
  taxId?: string;
  vendorTaxId?: string;
};
type Statement = {
  lines: Array<{ allocations: Allocation[] } & Record<string, unknown>>;
} & Record<string, unknown>;
type Command = {
  companyId: string;
  operation: 'preview' | 'prepare' | 'register' | 'movement' | 'statuses';
  importKey: string;
  statement?: Statement;
  externalIds?: string[];
};
type ImportResult = { bankAccountNo: string; statementNo: string; registered: boolean };

@Injectable()
export class BankReconciliationService {
  private readonly logger = new Logger(BankReconciliationService.name);
  constructor(private readonly tokens: getTokenService, private readonly helpers: helpersService) {}

  async execute(input: unknown) {
    const command = input as Command;
    const { tenant, BC_BANK_ENVIRONMENT: environment, client_id: clientId, client_secret: secret } = process.env;
    if (!command || typeof command.importKey !== 'string' || !importKey.test(command.importKey) ||
      !['preview', 'prepare', 'register', 'movement', 'statuses'].includes(command.operation))
      throw new BadRequestException('Solicitud bancaria inválida.');
    // Pilot guard. An ordinary invoice integration configuration cannot redirect banking requests.
    if (command.companyId !== BANK_TEST_COMPANY ||
      process.env.BC_BANK_COMPANY_ID !== BANK_TEST_COMPANY)
      throw new ConflictException('La empresa bancaria de pruebas no coincide.');
    if (!tenant || !environment?.trim() || !clientId || !secret)
      throw new ServiceUnavailableException('Configura el entorno de pruebas de la conciliación bancaria.');
    const requestId = command.importKey;
    const base = `https://api.businesscentral.dynamics.com/v2.0/${encodeURIComponent(tenant)}/${encodeURIComponent(environment.trim())}/api`;
    const company = `companies(${BANK_TEST_COMPANY})`;
    const isMovement = command.operation === 'movement';
    const externalId = requestId.slice(0, 32).toUpperCase();
    const url = `${base}/hitsystems/banking/v1.0/${company}/${isMovement ? 'bankMovements' : 'bankImports'}`;
    const record = `${url}('${isMovement ? externalId : requestId.toUpperCase()}')`;
    let stage = 'oauth';
    try {
      const token = await this.tokens.getToken2(clientId, secret, tenant);
      const bc = axios.create({ timeout: 90_000, maxRedirects: 0, headers: { Authorization: `Bearer ${token}`, 'client-request-id': requestId.slice(0,32) } });
      stage = 'consulta de estado';
      if (command.operation === 'statuses') {
        const ids = command.externalIds;
        if (!Array.isArray(ids) || ids.length > 100 || ids.some((id) => typeof id !== 'string' || !/^[A-F0-9]{32}$/.test(id)))
          throw new BadRequestException('Referencias bancarias inválidas.');
        const resource = `${base}/hitsystems/banking/v1.0/${company}/bankMovements`;
        const chunks = [];
        for (let index = 0; index < ids.length; index += 20) chunks.push(ids.slice(index, index + 20));
        const results = await Promise.all(chunks.map((chunk) =>
          bc.get<{ value: { externalId: string }[] }>(resource, {
            timeout: 5_000,
            params: { $select: 'externalId', $filter: chunk.map((id) => `externalId eq '${id}'`).join(' or '), $top: chunk.length },
          }),
        ));
        return { status: 'statuses', sentIds: results.flatMap(({ data }) => data.value.map(({ externalId }) => externalId)) };
      }
      const status = await bc.get<ImportResult>(record, { validateStatus: (status) => status === 200 || status === 404 });
      if (isMovement && status.status === 200) return { status: 'sent' };
      if (command.operation === 'register') {
        if (status.status === 404) throw new ConflictException('Prepara el extracto en Business Central antes de registrarlo.');
        if (!status.data.registered) {
          stage = 'registro del extracto';
          await bc.post(`${record}/Microsoft.NAV.register`, {});
          stage = 'confirmación del registro';
          const confirmed = await bc.get<ImportResult>(record);
          if (!confirmed.data.registered) throw new BadGatewayException('Business Central no ha confirmado el registro.');
          return this.result(confirmed.data);
        }
        return this.result(status.data);
      }
      if (status.status === 200) return this.result(status.data);
      const statement = command.statement;
      if (!statement || !Array.isArray(statement.lines) || !statement.lines.length || statement.lines.length > 5000)
        throw new BadRequestException('El extracto no contiene movimientos válidos.');
      if (isMovement && (statement.lines.length !== 1 || statement.lines[0]?.externalId !== externalId))
        throw new BadRequestException('La referencia del movimiento bancario no coincide.');
      const known = new Map<string, { documentNo: string; partnerNo: string }>();
      stage = 'consulta de facturas y contrapartidas';
      const partners = new Map<string, string>();
      const missing = new Map<string,string>();
      const lines = [];
      for (const line of statement.lines) {
        if (!Array.isArray(line?.allocations) || !line.allocations.length) throw new BadRequestException('Falta una contrapartida en el extracto.');
        let precedingInvoiceResolved = false;
        const allocations: Array<Omit<Allocation, 'kind'> & { kind: Allocation['kind'] | 'vendorNet'; documentNo?: string; partnerNo?: string; offsetCreditDocumentNo?: string; offsetCreditAmount?: number }> = [];
        for (const allocation of line.allocations) {
          if (allocation.creditMemo && (allocation.kind !== 'vendor' || !allocation.invoiceNumber || !(allocation.amount > 0)))
            throw new BadRequestException('La rectificativa del extracto no es válida.');
          if (!allocation.creditMemo) precedingInvoiceResolved = false;
          if (allocation.kind === 'account') {
            allocations.push(allocation);
            continue;
          }
          if (!['customer','vendor'].includes(allocation.kind))
            throw new BadRequestException('La contrapartida del extracto no es válida.');
          if (allocation.taxId && !allocation.invoiceNumber) {
            let taxId: string;
            try {
              taxId = this.helpers.normalizeNIF(allocation.taxId);
            } catch {
              throw new ConflictException('Un cobro o pago a cuenta tiene un NIF que no se puede identificar en Business Central.');
            }
            const partnerKey = `${allocation.kind}:${taxId}`;
            let partnerNo = partners.get(partnerKey);
            if (!partnerNo) {
              const set = allocation.kind === 'customer' ? 'customers' : 'vendors';
              const lookup = await bc.get<{ value: { number: string }[] }>(`${base}/v2.0/${company}/${set}`, {
                params: { $filter: `taxRegistrationNumber eq '${taxId}'`, $select: 'number', $top: 2 },
              });
              if (lookup.data.value.length !== 1 || !lookup.data.value[0]?.number)
                throw new ConflictException('Un cliente o proveedor del extracto no tiene una ficha inequívoca en la empresa de pruebas de BC.');
              partnerNo = lookup.data.value[0].number;
              partners.set(partnerKey, partnerNo);
            }
            allocations.push({ kind: allocation.kind, amount: allocation.amount, partnerNo });
            continue;
          }
          if (!allocation.invoiceNumber)
            throw new BadRequestException('La contrapartida del extracto no es válida.');
          const key = JSON.stringify([allocation.kind, allocation.creditMemo, allocation.invoiceId, allocation.vendorTaxId, allocation.invoiceNumber]);
          let invoice = known.get(key);
          if (!invoice) {
            if (allocation.invoiceId && guid.test(allocation.invoiceId)) {
              const set = allocation.kind === 'customer' ? 'salesInvoices' : allocation.creditMemo ? 'purchaseCreditMemos' : 'purchaseInvoices';
              const lookup = await bc.get(`${base}/v2.0/${company}/${set}(${allocation.invoiceId})`, {
                validateStatus: (status) => status === 200 || status === 404,
              });
              const partnerNo = allocation.kind === 'customer' ? lookup.data?.customerNumber : (lookup.data?.payToVendorNumber || lookup.data?.vendorNumber);
              if (lookup.status === 200 && typeof lookup.data?.number === 'string' && typeof partnerNo === 'string' &&
                !['draft','inreview'].includes(String(lookup.data.status).toLowerCase().replace(/[^a-z]/g, '')))
                invoice = { documentNo: lookup.data.number, partnerNo };
            }
            if (!invoice && allocation.kind === 'vendor' && allocation.vendorTaxId)
              invoice = await this.findPostedPurchase(bc, `${base}/v2.0/${company}`, allocation.vendorTaxId, allocation.invoiceNumber, allocation.creditMemo);
            if (!invoice) {
              missing.set(allocation.invoiceNumber, allocation.kind);
              continue;
            }
            known.set(key, invoice);
          }
          if (allocation.creditMemo) {
            // HitHub persists the credit immediately after the invoice in the same operation.
            if (!precedingInvoiceResolved && missing.size) continue;
            const previous = allocations[allocations.length - 1];
            if (!precedingInvoiceResolved || !previous || previous.kind !== 'vendor' || !previous.documentNo || previous.partnerNo !== invoice.partnerNo ||
              previous.offsetCreditDocumentNo || Math.round(-previous.amount * 100) <= Math.round(allocation.amount * 100))
              throw new ConflictException('La rectificativa y la factura no se pueden aplicar al mismo proveedor de Business Central.');
            previous.amount = (Math.round(previous.amount * 100) + Math.round(allocation.amount * 100)) / 100;
            previous.kind = 'vendorNet';
            previous.offsetCreditDocumentNo = invoice.documentNo;
            previous.offsetCreditAmount = allocation.amount;
            precedingInvoiceResolved = false;
          } else {
            allocations.push({ kind: allocation.kind, amount: allocation.amount, ...invoice });
            precedingInvoiceResolved = allocation.kind === 'vendor';
          }
        }
        lines.push({ ...line, allocations });
      }
      if (missing.size)
        throw new ConflictException({
          code: 'BC_BANK_MISSING_INVOICES',
          message: [...missing].map(([number, kind]) =>
            `La factura ${number} no está registrada en Business Central. Envíala primero desde ${kind === 'customer' ? 'Emitidas' : 'Recibidas'} y vuelve a intentarlo.`).join(' '),
        });
      if (command.operation === 'preview') return { status: 'ready' };
      if (isMovement) {
        stage = 'registro del movimiento';
        const sent = await bc.post<{ externalId: string }>(url, { externalId, payload: JSON.stringify({ ...statement, lines }) });
        if (sent.data?.externalId !== externalId) {
          this.logger.error(`Conciliación BC ${requestId} [${stage}]: respuesta HTTP ${sent.status} sin la referencia esperada.`);
          throw new BadGatewayException('Business Central no ha confirmado el movimiento.');
        }
        return { status: 'sent' };
      }
      stage = 'preparación del extracto';
      const created = await bc.post<ImportResult>(url, { importKey: requestId, payload: JSON.stringify({ ...statement, lines }) });
      return this.result(created.data);
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof ConflictException || error instanceof BadGatewayException)
        throw error;
      if (axios.isAxiosError(error)) {
        const data = error.response?.data as { error?: { code?: unknown; message?: unknown } } | undefined;
        const message = typeof data?.error?.message === 'string' ? data.error.message : '';
        const bcCode = typeof data?.error?.code === 'string' && /^[\w.-]{1,80}$/.test(data.error.code) ? data.error.code : 'unknown';
        const status = error.response?.status;
        const correlationId = /CorrelationId:\s*([a-f0-9-]{36})/i.exec(message)?.[1];
        let detail = '';
        if (stage !== 'oauth' && (status === 400 || status === 403 || status === 422))
          detail = message.split(secret).join('[redacted]').replace(/\s+/g, ' ').slice(0, 700);
        this.logger.error(`Conciliación BC ${requestId} [${stage}]: HTTP ${status ?? 'sin respuesta'}, código ${bcCode}${correlationId ? `, correlación ${correlationId}` : ''}${detail ? `. ${detail}` : ''}`);
        const safe = new Map([
          ['HIT_BANK_OPENING_BALANCE', 'El saldo inicial del extracto no coincide con el último saldo registrado en BC.'],
          ['HIT_BANK_OPEN_STATEMENT', 'La cuenta ya tiene otro extracto abierto en BC.'],
          ['HIT_BANK_ACCOUNT_UNAVAILABLE', 'La cuenta del extracto debe existir una sola vez en BC con su código de banco, oficina y número de cuenta.'],
          ['HIT_BANK_LEDGER_ACCOUNT_SETUP', 'No se ha podido crear la cuenta contable. Comprueba que tenga nombre en Gestionar cuentas de HitHub y que el código de BC tenga siete dígitos y pertenezca a los grupos 1 a 7.'],
          ['HIT_BANK_DUPLICATE_MOVEMENT', 'Un movimiento ya pertenece a otro extracto de Business Central. Comprueba que los periodos no se solapen.'],
          ['HIT_BANK_SENT_MOVEMENT_UNAVAILABLE', 'BC ya recibió el movimiento, pero el asiento ya no está disponible para conciliarlo.'],
          ['HIT_BANK_AMBIGUOUS_MOVEMENT', 'BC tiene un movimiento que podría corresponder a una línea del extracto. Confirma el movimiento antes de crear otro.'],
          ['HIT_BANK_INVOICE_UNAVAILABLE', 'Una factura de BC no tiene saldo suficiente o su partida está cerrada. Revisa la factura antes de reintentar.'],
        ]);
        for (const [code, messageText] of safe)
          if (message.includes(code)) throw new ConflictException({ code, message: messageText });
        if (status === 403 || /permission/i.test(bcCode))
          throw new ConflictException({ code: 'BC_BANK_PERMISSION_DENIED', message: 'Business Central ha denegado la operación. Comprueba los permisos de registro de la aplicación de Entra en la empresa copia.' });
      } else {
        this.logger.error(`Conciliación BC ${requestId} [${stage}]: fallo de conexión o respuesta no válida.`);
      }
      throw new BadGatewayException('Business Central no ha confirmado la operación. Consulta de nuevo el mismo extracto antes de reintentar.');
    }
  }

  private async findPostedPurchase(bc: ReturnType<typeof axios.create>, companyUrl: string, vendorTaxId: string, invoiceNumber: string, creditMemo = false) {
    const taxId = vendorTaxIdForMatch(vendorTaxId);
    if (!taxId)
      throw new ConflictException('Comprueba el identificador fiscal del proveedor de la factura en HitHub.');
    const reference = invoiceNumber.replace(/'/g, "''");
    const referenceField = creditMemo ? 'vendorCreditMemoNumber' : 'vendorInvoiceNumber';
    const endpoint = creditMemo ? 'purchaseCreditMemos' : 'purchaseInvoices';
    const invoices = await bc.get<{ value: {
      number: string;
      vendorId: string;
      vendorNumber: string;
      payToVendorNumber?: string;
      vendorInvoiceNumber?: string;
      vendorCreditMemoNumber?: string;
      status: string;
    }[]; '@odata.nextLink'?: string }>(`${companyUrl}/${endpoint}`, {
      params: {
        $filter: `${referenceField} eq '${reference}'`,
        $select: `number,vendorId,vendorNumber,payToVendorNumber,${referenceField},status`,
        $top: 20,
      },
    });
    const duplicate = () => new ConflictException(`Hay varias coincidencias para la factura ${invoiceNumber} en Business Central. Revisa el vínculo antes de enviar el movimiento.`);
    if (invoices.data['@odata.nextLink'] || invoices.data.value.length >= 20)
      throw duplicate();
    const vendors = new Map<string, string | null>();
    let match: (typeof invoices.data.value)[number] | undefined;
    for (const row of invoices.data.value) {
      if (!row.number || !row.vendorNumber || !guid.test(row.vendorId) ||
        row[referenceField]?.trim().toUpperCase() !== invoiceNumber.toUpperCase() ||
        !['open', 'paid'].includes(row.status?.toLowerCase())) continue;
      let registeredTaxId = vendors.get(row.vendorId);
      if (registeredTaxId === undefined) {
        const vendor = await bc.get<{ taxRegistrationNumber?: string }>(`${companyUrl}/vendors(${row.vendorId})`, {
          params: { $select: 'taxRegistrationNumber' },
        });
        registeredTaxId = vendorTaxIdForMatch(vendor.data.taxRegistrationNumber);
        vendors.set(row.vendorId, registeredTaxId);
      }
      if (registeredTaxId !== taxId) continue;
      if (match)
        throw duplicate();
      match = row;
    }
    if (!match) return undefined;
    return { documentNo: match.number, partnerNo: match.payToVendorNumber || match.vendorNumber };
  }

  private result(result: ImportResult) {
    if (!result?.bankAccountNo || !result.statementNo || typeof result.registered !== 'boolean')
      throw new BadGatewayException('Business Central no ha confirmado el estado del extracto.');
    return {
      status: result.registered ? 'registered' : 'prepared',
      statementNo: result.statementNo,
      bankAccountNo: result.bankAccountNo,
    };
  }
}
