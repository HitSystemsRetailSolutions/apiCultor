import { Module } from '@nestjs/common';
import { ConnectionModule } from '../connection/connection.module';
import { HelpersModule } from '../helpers/helpers.module';
import { BankReconciliationController } from './bank-reconciliation.controller';
import { BankReconciliationService } from './bank-reconciliation.service';

@Module({
  imports: [ConnectionModule, HelpersModule],
  controllers: [BankReconciliationController],
  providers: [BankReconciliationService],
})
export class BankReconciliationModule {}
