import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { getTokenService } from '../../connection/getToken.service';
import { runSqlService } from '../../connection/sqlConnection.service';
import { helpersService } from '../../helpers/helpers.service';

type MandateCompany = {
  id: string;
  tenant: string;
  clientId: string;
  secret: string;
  environment: string;
  matches: number;
};
type ActiveMandatesPage = {
  value: { customerNumber: string; iban: string }[];
  '@odata.nextLink'?: string;
};

function accountKey(customerNumber: string, value: string) {
  const iban = value.toUpperCase().replace(/[-\s]/g, '');
  return /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban) ? `${customerNumber}:${iban}` : null;
}

@Injectable()
export class SepaMandateStatusesService {
  private readonly logger = new Logger(SepaMandateStatusesService.name);

  constructor(
    private readonly sql: runSqlService,
    private readonly tokens: getTokenService,
    private readonly helpers: helpersService,
  ) {}

  async findAll(database: string) {
    // The controller restricts database to a SQL identifier before passing it here.
    const [companyResult, clientResult] = await Promise.all([
      this.sql.runSql(`
        SELECT LOWER(RTRIM(CONVERT(nvarchar(max), BC_CompanyID))) AS id,
          BC_Tenant AS tenant, BC_Client_id AS clientId, BC_Client_secret AS secret,
          BC_Entorno AS environment, COUNT(*) OVER (PARTITION BY BC_CompanyID) AS matches
        FROM dbo.BC_PARAMS
        WHERE HIT_EmpresaDB = N'${database}' AND HIT_EmpresaID IS NOT NULL AND BC_CompanyID IS NOT NULL;
      `, 'Hit'),
      this.sql.runSql(`
        SELECT c.Codi AS code, c.Nif AS nif,
          MAX(CASE WHEN UPPER(LTRIM(RTRIM(p.Variable))) = 'COMPTECORRENT' THEN LTRIM(RTRIM(p.Valor)) END) AS iban
        FROM dbo.Clients c JOIN dbo.ConstantsClient p ON p.Codi = c.Codi
        GROUP BY c.Codi, c.Nif
        HAVING MAX(CASE WHEN UPPER(LTRIM(RTRIM(p.Variable))) = 'FORMAPAGOLLISTA' THEN LTRIM(RTRIM(p.Valor)) END) = '1';
      `, database),
    ]);
    const clients = clientResult.recordset as { code: number; nif: string | null; iban: string | null }[];
    const companies = companyResult.recordset as MandateCompany[];
    if (clients.length === 0) return { complete: true, validClientCodes: [] };

    const results = await Promise.allSettled(companies.map((company) => this.readActiveAccounts(company)));
    const activeAccounts = new Set(results.flatMap((result, index) => {
      if (result.status === 'fulfilled') return result.value;
      const status = axios.isAxiosError(result.reason) ? result.reason.response?.status : undefined;
      this.logger.error(`SEPA status lookup failed for configured company ${index + 1}, upstream status ${status ?? 'unknown'}`);
      return [];
    }));
    const validClientCodes = clients.flatMap(({ code, nif, iban }) => {
      if (!Number.isSafeInteger(code) || code <= 0 || !nif || !iban) return [];
      let customerNumber: string;
      try {
        customerNumber = this.helpers.normalizeNIF(nif);
      } catch {
        // A NIF outside the supported customer number formats cannot match this API.
        return [];
      }
      const account = accountKey(customerNumber, iban);
      return account && activeAccounts.has(account) ? [code] : [];
    });
    return {
      complete: results.length > 0 && results.every(({ status }) => status === 'fulfilled'),
      validClientCodes,
    };
  }

  private async readActiveAccounts(company: MandateCompany) {
    if (company.matches !== 1 || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(company.id) ||
      !company.tenant || !company.environment || !company.clientId || !company.secret) {
      throw new Error('Invalid Business Central company configuration');
    }
    const token = await this.tokens.getToken2(company.clientId, company.secret, company.tenant);
    const root = `https://api.businesscentral.dynamics.com/v2.0/${encodeURIComponent(company.tenant)}/${encodeURIComponent(company.environment)}/api`;
    const endpoint = new URL(`${root}/HitSystems/HitSystems/v2.0/companies(${company.id})/sepaMandateStatuses`);
    const url = new URL(endpoint);
    url.searchParams.set('$select', 'customerNumber,iban');

    const accounts: string[] = [];
    const seen = new Set<string>();
    let pageUrl = url;
    while (!seen.has(pageUrl.href)) {
      seen.add(pageUrl.href);
      const { data } = await axios.get<ActiveMandatesPage>(pageUrl.href, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 8_000,
        maxRedirects: 0,
      });
      if (!Array.isArray(data.value)) throw new Error('Invalid SEPA status response');
      for (const { customerNumber, iban } of data.value) {
        if (typeof customerNumber !== 'string' || typeof iban !== 'string')
          throw new Error('Invalid SEPA account response');
        const account = accountKey(customerNumber, iban);
        if (account) accounts.push(account);
      }

      const next = data['@odata.nextLink'];
      if (!next) return accounts;
      pageUrl = new URL(next, endpoint);
      if (pageUrl.origin !== endpoint.origin || pageUrl.username || pageUrl.password || pageUrl.pathname !== endpoint.pathname)
        throw new Error('Invalid Business Central paging link');
    }
    throw new Error('Repeated Business Central paging link');
  }
}
