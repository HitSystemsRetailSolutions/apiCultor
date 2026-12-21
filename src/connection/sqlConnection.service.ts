import { Injectable } from '@nestjs/common';
import * as sql from 'mssql';
let pool = undefined;

@Injectable()
export class runSqlService {
  async PoolCreation() {
    const config = {
      user: process.env.user,
      password: process.env.password,
      server: process.env.server,
      database: 'hit',
      options: {
        encrypt: false,
        trustServerCertificate: true,
      },
      pool: {
        max: 10,
        min: 0,
        idleTimeoutMillis: 125000,
      },
      requestTimeout: 120000,
    };
    pool = await new sql.ConnectionPool(config).connect();
  }

  async runSql(req: string, db: string, params: Record<string, string | number> = {}) {
    if (!pool) await this.PoolCreation();
    const request = pool.request();
    for (const [name, value] of Object.entries(params)) {
      request.input(name, value);
    }
    return request.query(`use ${db}; ${req}`);
  }
}
