import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  Bodega,
  OrdenCompra,
  OrdenCompraDet,
  Producto,
  Tercero,
  TransferenciaBodega,
} from '../entities';
import { TransferenciaBodegaModule } from '../transferencia-bodega/transferencia-bodega.module';
import { OrdenCompraController } from './orden-compra.controller';
import { OrdenCompraBorradorController } from './orden-compra-borrador.controller';
import { OrdenCompraBorradorGuard } from './orden-compra-borrador.guard';
import { OrdenCompraBorradorService } from './orden-compra-borrador.service';
import { OrdenCompraService } from './orden-compra.service';

@Module({
  imports: [
    TransferenciaBodegaModule,
    TypeOrmModule.forFeature([
      OrdenCompra,
      OrdenCompraDet,
      Producto,
      Tercero,
      Bodega,
      TransferenciaBodega,
    ]),
  ],
  // Registrar /borradores antes del segmento dinámico /:id.
  controllers: [OrdenCompraBorradorController, OrdenCompraController],
  providers: [
    OrdenCompraService,
    OrdenCompraBorradorGuard,
    OrdenCompraBorradorService,
  ],
  exports: [OrdenCompraService],
})
export class OrdenCompraModule {}
