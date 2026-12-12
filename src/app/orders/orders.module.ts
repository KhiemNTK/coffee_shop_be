import { Module } from '@nestjs/common';
import { OrdersService } from './orders.service';
import { TakeawayService } from './takeaway.service';
import { OrdersController } from './orders.controller';
import { OrderPolicyService } from './order-policy.service';
import { InventoryModule } from '../inventory/inventory.module';
import { CashierShiftsModule } from '../cashier-shifts/cashier-shifts.module';
import { KitchenModule } from '../kitchen/kitchen.module';
import { PrintingModule } from '../printing/printing.module';
import { PaginationUtilModule } from '../../common/utils/pagination-util/pagination-util.module';

@Module({
  imports: [
    CashierShiftsModule,
    InventoryModule,
    KitchenModule,
    PrintingModule,
    PaginationUtilModule,
  ],
  controllers: [OrdersController],
  providers: [OrdersService, OrderPolicyService, TakeawayService],
  exports: [OrdersService, OrderPolicyService, TakeawayService],
})
export class OrdersModule {}
