import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { PreserveForm } from '../../common/interceptors/timezone.interceptor';
import {
  OrdenCompraBorradorGuard,
  type DraftRequest,
} from './orden-compra-borrador.guard';
import { OrdenCompraBorradorService } from './orden-compra-borrador.service';
import { GuardarBorradorDto } from './orden-compra.dto';

@ApiTags('ordenes-compra')
@UseGuards(OrdenCompraBorradorGuard)
@PreserveForm()
@Controller('ordenes-compra/borradores')
export class OrdenCompraBorradorController {
  constructor(private readonly drafts: OrdenCompraBorradorService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Req() req: DraftRequest) {
    return this.drafts.list(req.draftOwner);
  }

  @Put(':id')
  save(
    @Req() req: DraftRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: GuardarBorradorDto,
  ) {
    return this.drafts.save(req.draftOwner, id, dto);
  }

  @Delete(':id')
  discard(
    @Req() req: DraftRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('revision', ParseIntPipe) revision: number,
  ) {
    return this.drafts.discard(req.draftOwner, id, revision);
  }
}
