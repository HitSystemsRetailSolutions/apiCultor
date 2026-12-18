import { BadGatewayException, Controller, Get, Query } from '@nestjs/common';
import { ticketsService } from './tickets.service';

// POST --> CON LA PETICIÓN ENVIAS DATOS, I ESPERAS RESPUESTA (EL PRECIO DE CIERTO PRODUCTO)
// GET ---> SOLO ESPERAS RESPUESTA (LA HORA)
@Controller()
export class ticketsController {
  constructor(private readonly ticketsService: ticketsService) { }

  @Get('syncTickets')
  async tickets(
    @Query('companyID') companyID: string,
    @Query('database') database: string,
    @Query('client_id') client_id: string,
    @Query('client_secret') client_secret: string,
    @Query('tenant') tenant: string,
    @Query('entorno') entorno: string,
    @Query('botiga') botiga: string | string[],
    @Query('dia') dia?: string,
  ) {
    const tiendas = typeof botiga === 'string' ? [botiga] : botiga;
    const success = await this.ticketsService.syncTickets(companyID, database, client_id, client_secret, tenant, entorno, tiendas, dia);
    if (!success) throw new BadGatewayException('La sincronización de tickets ha quedado incompleta');
    return { message: 'Se han sincronizado los tickets correctamente' };
  }

  @Get('automateTicketSync')
  async automateTicketSync(
    @Query('tenant') tenant: string,
    @Query('entorno') entorno: string,
  ) {
    return await this.ticketsService.automateTicketSync(tenant, entorno);
  }
}
