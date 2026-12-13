import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  Inject,
  Logger,
} from '@nestjs/common';
import { ReservationStatus, TableStatus, SessionStatus } from '@prisma/client';
import { reservationCheckInWindow } from '../../common/consts/reservation';
import { runSerializableTransaction } from '../../common/prisma/transaction.util';
import {
  PRISMA_SERVICE_TOKEN,
  type ExtendedPrismaClient,
} from '../../common/prisma/prisma.service';
import {
  CreateDiningTableDto,
  UpdateDiningTableDto,
} from './dto/create-dining-table.dto';

@Injectable()
export class DiningTablesService {
  private readonly logger = new Logger(DiningTablesService.name);

  constructor(
    @Inject(PRISMA_SERVICE_TOKEN)
    private readonly prisma: ExtendedPrismaClient,
  ) {}

  async createTable(createDto: CreateDiningTableDto) {
    const { name } = createDto;

    const existingTable = await this.prisma.diningTable.findFirst({
      where: {
        deletedAt: null,
        name: { equals: name, mode: 'insensitive' },
      },
    });

    if (existingTable) {
      throw new ConflictException(
        `A dining table with the name '${name}' already exists.`,
      );
    }

    return this.prisma.diningTable.create({
      data: {
        name,
        status: TableStatus.EMPTY,
      },
    });
  }

  async updateTable(id: string, updateDto: UpdateDiningTableDto) {
    const { name } = updateDto;

    const table = await this.prisma.diningTable.findFirst({
      where: { id, deletedAt: null },
    });

    if (!table) {
      throw new NotFoundException(`Dining table with ID ${id} not found.`);
    }

    if (name && name.toLowerCase() !== table.name.toLowerCase()) {
      const duplicateName = await this.prisma.diningTable.findFirst({
        where: {
          id: { not: id },
          deletedAt: null,
          name: { equals: name, mode: 'insensitive' },
        },
      });

      if (duplicateName) {
        throw new ConflictException(
          `A dining table with the name '${name}' already exists.`,
        );
      }
    }

    return this.prisma.diningTable.update({
      where: { id },
      data: {
        name,
      },
    });
  }

  async deleteTable(id: string) {
    return runSerializableTransaction(this.prisma, async (tx) => {
      const table = await tx.diningTable.findFirst({
        where: { id, deletedAt: null },
      });

      if (!table) {
        throw new NotFoundException(`Dining table with ID ${id} not found.`);
      }

      if (table.status !== TableStatus.EMPTY) {
        throw new BadRequestException(
          `Cannot delete table '${table.name}' because its current status is ${table.status}. Please finalize operations or clear the table first.`,
        );
      }

      const deleted = await tx.diningTable.updateMany({
        where: {
          id,
          deletedAt: null,
          status: TableStatus.EMPTY,
          orderSessions: { none: { sessionStatus: SessionStatus.ACTIVE } },
          reservations: {
            none: {
              status: {
                in: [ReservationStatus.PENDING, ReservationStatus.ARRIVED],
              },
              endsAt: { gt: new Date() },
            },
          },
        },
        data: { deletedAt: new Date() },
      });
      if (deleted.count !== 1)
        throw new ConflictException({
          code: 'DINING_TABLE_DELETE_BLOCKED',
          message:
            'The table changed, has an active session, or has an upcoming reservation.',
        });

      this.logger.log(
        `Table '${table.name}' (${id}) has been successfully soft-deleted.`,
      );
      return { success: true, message: 'Table successfully deleted.' };
    });
  }

  async getTables() {
    const tables = await this.prisma.diningTable.findMany({
      where: { deletedAt: null },
      include: {
        reservations: {
          where: reservationCheckInWindow(new Date()),
          take: 1,
          select: { id: true },
        },
        orderSessions: {
          where: { sessionStatus: SessionStatus.ACTIVE },
          take: 1,
          select: {
            id: true,
            sessionStatus: true,
            guestCount: true,
            createdAt: true,
            orderItems: {
              select: {
                id: true,
                quantity: true,
                serveStatus: true,
                isPaid: true,
                invoiceId: true,
              },
            },
          },
        },
      },
      orderBy: { name: 'asc' },
    });
    return tables.map(({ reservations, ...table }) => ({
      ...table,
      status:
        table.status === TableStatus.EMPTY && reservations.length
          ? TableStatus.RESERVED
          : table.status,
      orderSessions: table.orderSessions.map(({ orderItems, ...session }) => ({
        ...session,
        mergeBlocked: orderItems.some(
          (item) => item.isPaid || item.invoiceId !== null,
        ),
        orderItems: orderItems.map(({ id, quantity, serveStatus, isPaid }) => ({
          id,
          quantity,
          serveStatus,
          isPaid,
        })),
      })),
    }));
  }
}
