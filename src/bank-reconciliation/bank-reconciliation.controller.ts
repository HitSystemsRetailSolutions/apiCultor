import { timingSafeEqual } from 'node:crypto';
import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { BankReconciliationService } from './bank-reconciliation.service';

@Controller('internal/bank-reconciliation')
export class BankReconciliationController {
  constructor(private readonly service: BankReconciliationService) {}

  @Post()
  @HttpCode(200)
  execute(@Headers('authorization') authorization: string, @Body() body: unknown) {
    const token = process.env.BC_BANK_BRIDGE_TOKEN;
    if (!token || token.length < 32 || !authorization) throw new UnauthorizedException();
    const expected = Buffer.from(`Bearer ${token}`);
    const supplied = Buffer.from(authorization);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      throw new UnauthorizedException();
    return this.service.execute(body);
  }
}
