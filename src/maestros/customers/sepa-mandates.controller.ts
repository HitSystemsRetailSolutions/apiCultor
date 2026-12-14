import { timingSafeEqual } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Headers,
  HttpCode,
  Logger,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import axios from 'axios';
import { getTokenService } from '../../connection/getToken.service';
import { runSqlService } from '../../connection/sqlConnection.service';
import { customersService } from './customers.service';
import { SepaMandateStatusesService } from './sepa-mandate-statuses.service';

type BusinessCentralError = { error?: { code?: string; message?: string } };

const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

@Controller('internal/sepa-mandates')
export class SepaMandatesController {
  private readonly logger = new Logger(SepaMandatesController.name);

  constructor(
    private readonly customers: customersService,
    private readonly sql: runSqlService,
    private readonly tokens: getTokenService,
    private readonly statusesService: SepaMandateStatusesService,
  ) {}

  @Post('statuses')
  @HttpCode(200)
  statuses(@Headers('authorization') authorization: string, @Body() input: unknown) {
    this.assertAuthorized(authorization);
    const { database } = (input ?? {}) as { database?: unknown };
    if (typeof database !== 'string' || !/^[a-zA-Z0-9_]{1,128}$/.test(database))
      throw new BadRequestException('Identificador de base de datos inválido.');
    return this.statusesService.findAll(database);
  }
  @Post()
  @HttpCode(200)
  async activate(@Headers('authorization') authorization: string, @Body() input: unknown) {
    this.assertAuthorized(authorization);

    const { database, company, code, iban, signatureDate } = (input ?? {}) as Record<string, unknown>;
    if (typeof database !== 'string' || !/^[a-zA-Z0-9_]{1,128}$/.test(database) ||
      typeof company !== 'string' || !guid.test(company) ||
      typeof code !== 'number' || !Number.isSafeInteger(code) || code <= 0 || code > 2147483647 ||
      typeof iban !== 'string' || !/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban) ||
      typeof signatureDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(signatureDate)) {
      throw new BadRequestException('Solicitud de mandato inválida.');
    }

    let stage = 'lookup';
    try {
      // database, company and code are restricted to SQL identifiers, GUIDs and integers above.
      const mappings = await this.sql.runSql(`
        SELECT BC_Tenant AS tenant, BC_Client_id AS clientId, BC_Client_secret AS secret, BC_Entorno AS environment
        FROM dbo.BC_PARAMS
        WHERE HIT_EmpresaDB = N'${database}' AND HIT_EmpresaID IS NOT NULL AND BC_CompanyID = N'${company}';
      `, 'Hit');
      const target = mappings.recordset.length === 1 ? mappings.recordset[0] : null;
      if (!target?.clientId || !target.secret || !target.tenant || !target.environment) {
        throw new ConflictException('No hay una empresa acreedora configurada para este mandato.');
      }
      const result = await this.sql.runSql(`
        SELECT Nif AS nif FROM dbo.Clients WHERE Codi = ${code};
      `, database);
      const nif = result.recordset[0]?.nif?.trim();
      if (!nif || !/^[0-9a-zA-Z .\/-]{9,30}$/.test(nif)) {
        throw new ConflictException('Revisa el NIF del cliente en la ficha.');
      }
      const { clientId, secret: clientSecret, tenant, environment } = target;
      stage = 'customer-sync';
      const customer = await this.customers.syncCustomers(company, database, clientId, clientSecret, tenant, environment, nif, String(code));
      if (!customer || typeof customer === 'boolean' || !guid.test(customer.customerId)) {
        throw new BadGatewayException('No se ha podido sincronizar el cliente.');
      }
      stage = 'oauth';
      const token = await this.tokens.getToken2(clientId, clientSecret, tenant);
      const root = `https://api.businesscentral.dynamics.com/v2.0/${encodeURIComponent(tenant)}/${encodeURIComponent(environment)}/api`;
      const resource = `${root}/HitSystems/HitSystems/v2.0/companies(${company})/customers(${customer.customerId})`;
      stage = 'activate';
      await axios.post(`${resource}/Microsoft.NAV.activateSepaMandate`, { iban, signatureDate }, {
        headers: { Authorization: `Bearer ${token}`, 'Accept-Language': 'en-US' },
        timeout: 20_000,
        maxRedirects: 0,
        validateStatus: (status) => status === 204,
      });
      return { active: true };
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      const upstream = axios.isAxiosError<BusinessCentralError>(error) ? error.response : undefined;
      const upstreamError = upstream?.data?.error;
      const rawCode = upstreamError?.code;
      const errorCode = typeof rawCode === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(rawCode) ? rawCode : 'unknown';
      const message = typeof upstreamError?.message === 'string' ? upstreamError.message : '';
      const correlation = /CorrelationId:\s*([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i.exec(message)?.[1];
      this.logger.error(`SEPA activation failed for client ${code}, company ${company}, stage ${stage}, upstream status ${upstream?.status ?? 'unknown'}, code ${errorCode}, correlation ${correlation ?? 'unknown'}`);

      if (stage === 'activate' && upstream?.status === 400 &&
        errorCode === 'Application_FieldValidationException' &&
        /Direct Debit Mandate Nos\. must have a value in Sales & Receivables Setup/i.test(message)) {
        throw new ConflictException({
          code: 'BC_SEPA_MANDATE_NUMBER_SERIES_REQUIRED',
          message: 'En Business Central falta la serie de numeración de mandatos de adeudo directo.',
        });
      }
      throw new BadGatewayException('No se ha podido activar el mandato en Business Central.');
    }
  }

  private assertAuthorized(authorization: string) {
    const secret = process.env.BC_SEPA_BRIDGE_TOKEN;
    if (!secret || secret.length < 32 || !authorization) throw new UnauthorizedException();
    const expected = Buffer.from(`Bearer ${secret}`);
    const supplied = Buffer.from(authorization);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw new UnauthorizedException();
  }
}
