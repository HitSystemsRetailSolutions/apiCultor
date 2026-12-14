import { Module } from '@nestjs/common';
import { customersController } from './customers.controller';
import { SepaMandateStatusesService } from './sepa-mandate-statuses.service';
import { SepaMandatesController } from './sepa-mandates.controller';
import { customersService } from './customers.service';
import { ConnectionModule } from 'src/connection/connection.module';
import { HelpersModule } from 'src/helpers/helpers.module';

@Module({
    imports: [ConnectionModule, HelpersModule],
    controllers: [customersController, SepaMandatesController],
    providers: [customersService, SepaMandateStatusesService],
    exports: [customersService],
})
export class CustomersModule { }
