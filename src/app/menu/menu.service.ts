import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  type MessageEvent,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Prisma, ServeStatus, SessionStatus } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import {
  BehaviorSubject,
  interval,
  map,
  merge,
  ReplaySubject,
  takeUntil,
} from 'rxjs';
import {
  PRISMA_SERVICE_TOKEN,
  type ExtendedPrismaClient,
} from '../../common/prisma/prisma.service';
import { assertActiveEmployee } from '../../common/prisma/employee.util';
import { runSerializableTransaction } from '../../common/prisma/transaction.util';
import type { ExtendedPrismaTransactionClient } from '../../common/types';
import { PaginationUtilService } from '../../common/utils/pagination-util/pagination-util.service';
import { PUBLIC_MENU_SELECT, PUBLIC_MENU_WHERE } from './public-menu-query';
import { MenuImagesService } from './menu-images.service';
import {
  CreateMenuCategoryDto,
  CreateMenuItemDto,
  GetMenuCategoriesDto,
  GetMenuItemsDto,
  GetPublicMenuItemsDto,
  ReplaceMenuOptionsDto,
  ReplaceMenuRecipeDto,
  UpdateMenuCategoryDto,
  UpdateMenuItemAvailabilityDto,
  UpdateMenuItemDto,
} from './dto';

type MenuOptionGroupConfig = {
  name: string;
  minSelected: number;
  maxSelected: number;
  options: Array<{
    name: string;
    priceDelta: string | number | Prisma.Decimal;
    ingredients: Array<{
      inventoryItemId: string;
      quantity: string | number | Prisma.Decimal;
    }>;
  }>;
};

function optionConfigSnapshot(groups: MenuOptionGroupConfig[]) {
  return groups.map((group) => ({
    name: group.name,
    minSelected: group.minSelected,
    maxSelected: group.maxSelected,
    options: group.options.map((option) => ({
      name: option.name,
      priceDelta: new Prisma.Decimal(option.priceDelta).toFixed(2),
      ingredients: option.ingredients
        .map((ingredient) => ({
          inventoryItemId: ingredient.inventoryItemId,
          quantity: new Prisma.Decimal(ingredient.quantity).toFixed(4),
        }))
        .sort((left, right) =>
          left.inventoryItemId.localeCompare(right.inventoryItemId),
        ),
    })),
  }));
}

function recipeConfigSnapshot(
  ingredients: Array<{
    inventoryItemId: string;
    quantity: string | number | Prisma.Decimal;
  }>,
) {
  return ingredients
    .map(({ inventoryItemId, quantity }) => ({
      inventoryItemId,
      quantity: new Prisma.Decimal(quantity).toFixed(4),
    }))
    .sort((left, right) =>
      left.inventoryItemId.localeCompare(right.inventoryItemId),
    );
}

function configurationRevision(config: unknown) {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

function assertConfigurationRevision(expected: string, config: unknown) {
  if (expected !== configurationRevision(config)) {
    throw new ConflictException({
      code: 'MENU_CONFIGURATION_CHANGED',
      message: 'Menu configuration changed. Reload before saving.',
    });
  }
}

@Injectable()
export class MenuService implements OnModuleDestroy {
  private readonly publicRevision = new BehaviorSubject(randomUUID());
  private readonly publicStreamsClosed = new ReplaySubject<void>(1);

  publicChanges() {
    return merge(
      this.publicRevision.pipe(
        map(
          (revision): MessageEvent => ({
            type: 'menu.changed',
            data: revision,
          }),
        ),
      ),
      interval(15_000).pipe(
        map((): MessageEvent => ({ type: 'menu.heartbeat', data: {} })),
      ),
    ).pipe(takeUntil(this.publicStreamsClosed));
  }

  closePublicStreams() {
    this.publicStreamsClosed.next();
    this.publicStreamsClosed.complete();
  }

  onModuleDestroy() {
    this.closePublicStreams();
    this.publicRevision.complete();
  }

  constructor(
    @Inject(PRISMA_SERVICE_TOKEN)
    private readonly prisma: ExtendedPrismaClient,
    private readonly paginationUtil: PaginationUtilService,
    private readonly images: MenuImagesService,
  ) {}

  async createCategory(employeeId: string, dto: CreateMenuCategoryDto) {
    return this.runSerializable(async (tx) => {
      await assertActiveEmployee(tx, employeeId);

      const category = await tx.menuCategory.create({
        data: dto,
      });

      await this.logAction(tx, employeeId, 'MENU_CATEGORY_CREATED', {
        categoryId: category.id,
        name: category.name,
      });
      return category;
    });
  }

  async getCategories(query: GetMenuCategoriesDto) {
    const where: Prisma.MenuCategoryWhereInput = {
      deletedAt: null,
      ...(query.keyword
        ? {
            OR: [
              {
                name: {
                  contains: query.keyword,
                  mode: Prisma.QueryMode.insensitive,
                },
              },
              {
                description: {
                  contains: query.keyword,
                  mode: Prisma.QueryMode.insensitive,
                },
              },
            ],
          }
        : {}),
    };
    const paging = this.paginationUtil.paging(query);
    const [totalItems, list] = await Promise.all([
      this.prisma.menuCategory.count({ where }),
      this.prisma.menuCategory.findMany({
        where,
        skip: paging.skip,
        take: paging.itemPerPage,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        include: {
          _count: {
            select: {
              menuItems: { where: { deletedAt: null } },
            },
          },
        },
      }),
    ]);

    return this.paginationUtil.paging({ ...query, totalItems }).format(list);
  }

  async getCategoryById(id: string) {
    const category = await this.prisma.menuCategory.findFirst({
      where: { id, deletedAt: null },
      include: {
        _count: {
          select: {
            menuItems: { where: { deletedAt: null } },
          },
        },
      },
    });

    if (!category) {
      throw new NotFoundException(`Menu category with ID ${id} not found.`);
    }
    return category;
  }

  async updateCategory(
    id: string,
    employeeId: string,
    dto: UpdateMenuCategoryDto,
  ) {
    return this.runSerializable(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      await this.findActiveCategory(tx, id);

      const category = await tx.menuCategory.update({
        where: { id },
        data: dto,
      });
      await this.logAction(tx, employeeId, 'MENU_CATEGORY_UPDATED', {
        categoryId: id,
        changes: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description }
            : {}),
        },
      });
      return category;
    });
  }

  async deleteCategory(id: string, employeeId: string) {
    await this.runSerializable(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      await this.findActiveCategory(tx, id);

      const activeItemCount = await tx.menuItem.count({
        where: { categoryId: id, deletedAt: null },
      });
      if (activeItemCount > 0) {
        throw new ConflictException(
          'Cannot delete a menu category while active menu items reference it.',
        );
      }

      await tx.menuCategory.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
      await this.logAction(tx, employeeId, 'MENU_CATEGORY_DELETED', {
        categoryId: id,
      });
    });

    return {
      success: true,
      message: `Menu category #${id} has been deleted successfully`,
    };
  }

  async createItem(employeeId: string, dto: CreateMenuItemDto) {
    return this.runSerializable(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      await this.findActiveCategory(tx, dto.categoryId);
      if (dto.kitchenStationId) {
        await this.findActiveKitchenStation(tx, dto.kitchenStationId);
      }

      const item = await tx.menuItem.create({
        data: {
          name: dto.name,
          price: this.toPrice(dto.price),
          description: dto.description,
          imageUrl: dto.imageUrl,
          categoryId: dto.categoryId,
          kitchenStationId: dto.kitchenStationId,
        },
        include: this.itemInclude,
      });

      if (dto.imageUrl)
        await this.images.syncReference(tx, employeeId, item.id, dto.imageUrl);

      await this.logAction(tx, employeeId, 'MENU_ITEM_CREATED', {
        menuItemId: item.id,
        name: item.name,
        price: item.price.toString(),
        categoryId: item.categoryId,
        kitchenStationId: item.kitchenStationId,
      });
      return item;
    });
  }

  async getItems(query: GetMenuItemsDto) {
    const where: Prisma.MenuItemWhereInput = {
      deletedAt: null,
      category: { deletedAt: null },
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.isAvailable !== undefined
        ? { isAvailable: query.isAvailable }
        : {}),
      ...(query.keyword
        ? {
            name: {
              contains: query.keyword,
              mode: Prisma.QueryMode.insensitive,
            },
          }
        : {}),
    };
    const paging = this.paginationUtil.paging(query);
    const [totalItems, list] = await Promise.all([
      this.prisma.menuItem.count({ where }),
      this.prisma.menuItem.findMany({
        where,
        skip: paging.skip,
        take: paging.itemPerPage,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        include: this.itemInclude,
      }),
    ]);

    return this.paginationUtil.paging({ ...query, totalItems }).format(list);
  }

  getPublicCategories() {
    return this.prisma.menuCategory.findMany({
      where: {
        deletedAt: null,
        menuItems: {
          some: {
            deletedAt: null,
            isAvailable: true,
            OR: [
              { kitchenStationId: null },
              { kitchenStation: { is: { isActive: true, deletedAt: null } } },
            ],
          },
        },
      },
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  async getPublicItems(query: GetPublicMenuItemsDto) {
    const where: Prisma.MenuItemWhereInput = {
      ...PUBLIC_MENU_WHERE,
      ...(query.ids ? { id: { in: query.ids } } : {}),
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.keyword
        ? {
            name: {
              contains: query.keyword,
              mode: Prisma.QueryMode.insensitive,
            },
          }
        : {}),
    };
    const paging = this.paginationUtil.paging(query);
    const [totalItems, list] = await Promise.all([
      this.prisma.menuItem.count({ where }),
      this.prisma.menuItem.findMany({
        where,
        skip: paging.skip,
        take: paging.itemPerPage,
        orderBy: [{ [query.sortBy]: query.sortOrder }, { id: 'asc' }],
        select: PUBLIC_MENU_SELECT,
      }),
    ]);
    return this.paginationUtil.paging({ ...query, totalItems }).format(list);
  }

  async getItemStockStatus(query: GetMenuItemsDto) {
    const where: Prisma.MenuItemWhereInput = {
      deletedAt: null,
      category: { deletedAt: null },
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.isAvailable !== undefined
        ? { isAvailable: query.isAvailable }
        : {}),
      ...(query.keyword
        ? {
            name: {
              contains: query.keyword,
              mode: Prisma.QueryMode.insensitive,
            },
          }
        : {}),
    };
    const paging = this.paginationUtil.paging(query);
    const [totalItems, items] = await Promise.all([
      this.prisma.menuItem.count({ where }),
      this.prisma.menuItem.findMany({
        where,
        skip: paging.skip,
        take: paging.itemPerPage,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          name: true,
          isAvailable: true,
          ingredients: {
            select: {
              quantity: true,
              inventoryItem: {
                select: {
                  id: true,
                  name: true,
                  stock: true,
                  reorderPoint: true,
                  deletedAt: true,
                },
              },
            },
          },
        },
      }),
    ]);

    return this.paginationUtil.paging({ ...query, totalItems }).format(
      items.map((item) => {
        const insufficient = item.ingredients.filter(
          ({ quantity, inventoryItem }) =>
            inventoryItem.deletedAt || inventoryItem.stock.lt(quantity),
        );
        const low = item.ingredients.filter(
          ({ inventoryItem }) =>
            !inventoryItem.deletedAt &&
            inventoryItem.stock.lte(inventoryItem.reorderPoint),
        );
        return {
          id: item.id,
          name: item.name,
          isAvailable: item.isAvailable,
          stockStatus:
            item.ingredients.length === 0
              ? 'UNTRACKED'
              : insufficient.length > 0
                ? 'INSUFFICIENT'
                : low.length > 0
                  ? 'LOW'
                  : 'OK',
          atRiskIngredients: (insufficient.length > 0 ? insufficient : low).map(
            ({ inventoryItem }) => ({
              id: inventoryItem.id,
              name: inventoryItem.name,
            }),
          ),
        };
      }),
    );
  }

  async getItemById(id: string) {
    const item = await this.prisma.menuItem.findFirst({
      where: { id, deletedAt: null, category: { deletedAt: null } },
      include: this.itemInclude,
    });

    if (!item) {
      throw new NotFoundException(`Menu item with ID ${id} not found.`);
    }
    return item;
  }

  async updateItem(id: string, employeeId: string, dto: UpdateMenuItemDto) {
    return this.runSerializable(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      const existing = await this.findActiveItem(tx, id);

      if (dto.categoryId) {
        await this.findActiveCategory(tx, dto.categoryId);
      }
      if (dto.kitchenStationId) {
        await this.findActiveKitchenStation(tx, dto.kitchenStationId);
      }

      const item = await tx.menuItem.update({
        where: { id },
        data: {
          name: dto.name,
          categoryId: dto.categoryId,
          description: dto.description,
          imageUrl: dto.imageUrl,
          kitchenStationId: dto.kitchenStationId,
          price: dto.price === undefined ? undefined : this.toPrice(dto.price),
        },
        include: this.itemInclude,
      });
      await this.logAction(tx, employeeId, 'MENU_ITEM_UPDATED', {
        menuItemId: id,
        changes: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description }
            : {}),
          ...(dto.imageUrl !== undefined ? { imageUrl: dto.imageUrl } : {}),
          ...(dto.categoryId !== undefined
            ? { categoryId: dto.categoryId }
            : {}),
          ...(dto.price !== undefined ? { price: item.price.toString() } : {}),
          ...(dto.kitchenStationId !== undefined
            ? { kitchenStationId: dto.kitchenStationId }
            : {}),
        },
      });
      if (dto.imageUrl !== undefined && dto.imageUrl !== existing.imageUrl) {
        await this.images.syncReference(tx, employeeId, id, dto.imageUrl);
      }
      return item;
    });
  }

  async updateItemAvailability(
    id: string,
    employeeId: string,
    dto: UpdateMenuItemAvailabilityDto,
  ) {
    return this.runSerializable(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      const existing = await this.findActiveItem(tx, id);

      if (existing.isAvailable === dto.isAvailable) {
        return existing;
      }

      const item = await tx.menuItem.update({
        where: { id },
        data: { isAvailable: dto.isAvailable },
        include: this.itemInclude,
      });
      await this.logAction(tx, employeeId, 'MENU_ITEM_AVAILABILITY_UPDATED', {
        menuItemId: id,
        before: existing.isAvailable,
        after: item.isAvailable,
      });
      return item;
    });
  }

  async getItemRecipe(id: string) {
    const item = await this.prisma.menuItem.findFirst({
      where: { id, deletedAt: null, category: { deletedAt: null } },
      select: {
        id: true,
        name: true,
        ingredients: {
          orderBy: { inventoryItemId: 'asc' },
          select: this.recipeIngredientSelect,
        },
      },
    });

    if (!item) {
      throw new NotFoundException(`Menu item with ID ${id} not found.`);
    }
    return {
      ...item,
      revision: configurationRevision(recipeConfigSnapshot(item.ingredients)),
      ingredients: item.ingredients.filter(
        ({ inventoryItem }) => !inventoryItem.deletedAt,
      ),
    };
  }

  async replaceItemRecipe(
    id: string,
    employeeId: string,
    dto: ReplaceMenuRecipeDto,
  ) {
    return this.runSerializable(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      const item = await this.findActiveItem(tx, id);
      const ingredientIds = dto.ingredients.map(
        (ingredient) => ingredient.inventoryItemId,
      );

      if (new Set(ingredientIds).size !== ingredientIds.length) {
        throw new ConflictException(
          'Duplicate inventory items are not allowed in a recipe.',
        );
      }

      const inventoryItems = await tx.inventoryItem.findMany({
        where: { id: { in: ingredientIds }, deletedAt: null },
        select: { id: true },
      });
      if (inventoryItems.length !== ingredientIds.length) {
        throw new NotFoundException(
          'One or more inventory items were not found or are inactive.',
        );
      }

      const nextIngredients = dto.ingredients
        .map((ingredient) => ({
          inventoryItemId: ingredient.inventoryItemId,
          quantity: this.toQuantity(ingredient.quantity),
        }))
        .sort((a, b) => a.inventoryItemId.localeCompare(b.inventoryItemId));
      const currentIngredients = await tx.menuItemIngredient.findMany({
        where: { menuItemId: id },
        orderBy: { inventoryItemId: 'asc' },
        select: { inventoryItemId: true, quantity: true },
      });

      assertConfigurationRevision(
        dto.expectedRevision,
        recipeConfigSnapshot(currentIngredients),
      );

      const isUnchanged =
        currentIngredients.length === nextIngredients.length &&
        currentIngredients.every(
          (ingredient, index) =>
            ingredient.inventoryItemId ===
              nextIngredients[index].inventoryItemId &&
            ingredient.quantity.equals(nextIngredients[index].quantity),
        );

      if (!isUnchanged) {
        await tx.menuItemIngredient.deleteMany({
          where: { menuItemId: id },
        });
        if (nextIngredients.length > 0) {
          await tx.menuItemIngredient.createMany({
            data: nextIngredients.map((ingredient) => ({
              menuItemId: id,
              ...ingredient,
            })),
          });
        }

        await this.logAction(tx, employeeId, 'MENU_RECIPE_REPLACED', {
          menuItemId: id,
          before: currentIngredients.map((ingredient) => ({
            inventoryItemId: ingredient.inventoryItemId,
            quantity: ingredient.quantity.toString(),
          })),
          after: nextIngredients.map((ingredient) => ({
            inventoryItemId: ingredient.inventoryItemId,
            quantity: ingredient.quantity.toString(),
          })),
        });
      }

      const ingredients = await tx.menuItemIngredient.findMany({
        where: {
          menuItemId: id,
          inventoryItem: { deletedAt: null },
        },
        orderBy: { inventoryItemId: 'asc' },
        select: this.recipeIngredientSelect,
      });

      return {
        id: item.id,
        name: item.name,
        ingredients,
        revision: configurationRevision(recipeConfigSnapshot(ingredients)),
      };
    }, true);
  }

  async getItemOptions(id: string) {
    const item = await this.prisma.menuItem.findFirst({
      where: { id, deletedAt: null, category: { deletedAt: null } },
      select: {
        id: true,
        name: true,
        optionGroups: {
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
          include: {
            options: {
              orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
              include: { ingredients: { select: this.recipeIngredientSelect } },
            },
          },
        },
      },
    });
    if (!item)
      throw new NotFoundException(`Menu item with ID ${id} not found.`);
    return {
      ...item,
      revision: configurationRevision(optionConfigSnapshot(item.optionGroups)),
    };
  }

  async replaceItemOptions(
    id: string,
    employeeId: string,
    dto: ReplaceMenuOptionsDto,
  ) {
    return this.runSerializable(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      await this.findActiveItem(tx, id);
      const ingredientIds = [
        ...new Set(
          dto.groups.flatMap((group) =>
            group.options.flatMap((option) =>
              option.ingredients.map(
                (ingredient) => ingredient.inventoryItemId,
              ),
            ),
          ),
        ),
      ];
      const inventoryItems = await tx.inventoryItem.findMany({
        where: { id: { in: ingredientIds }, deletedAt: null },
        select: { id: true },
      });
      if (inventoryItems.length !== ingredientIds.length) {
        throw new NotFoundException(
          'One or more inventory items were not found or are inactive.',
        );
      }

      const previousGroups = await tx.menuItemOptionGroup.findMany({
        where: { menuItemId: id },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        include: {
          options: {
            orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
            include: { ingredients: true },
          },
        },
      });
      const before = optionConfigSnapshot(previousGroups);
      const after = optionConfigSnapshot(dto.groups);
      assertConfigurationRevision(dto.expectedRevision, before);
      const getOptions = async () => {
        const updated = await tx.menuItem.findFirstOrThrow({
          where: { id },
          select: {
            id: true,
            name: true,
            optionGroups: {
              orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
              include: {
                options: {
                  orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
                  include: {
                    ingredients: { select: this.recipeIngredientSelect },
                  },
                },
              },
            },
          },
        });
        return {
          ...updated,
          revision: configurationRevision(
            optionConfigSnapshot(updated.optionGroups),
          ),
        };
      };
      if (JSON.stringify(before) === JSON.stringify(after)) {
        return getOptions();
      }
      await tx.menuItemOptionGroup.deleteMany({ where: { menuItemId: id } });
      for (const [groupIndex, group] of dto.groups.entries()) {
        await tx.menuItemOptionGroup.create({
          data: {
            menuItemId: id,
            name: group.name,
            minSelected: group.minSelected,
            maxSelected: group.maxSelected,
            sortOrder: groupIndex,
            options: {
              create: group.options.map((option, optionIndex) => ({
                name: option.name,
                priceDelta: this.toPrice(option.priceDelta),
                sortOrder: optionIndex,
                ingredients: {
                  create: option.ingredients.map((ingredient) => ({
                    inventoryItemId: ingredient.inventoryItemId,
                    quantity: this.toQuantity(ingredient.quantity),
                  })),
                },
              })),
            },
          },
        });
      }
      await this.logAction(tx, employeeId, 'MENU_OPTIONS_REPLACED', {
        menuItemId: id,
        before,
        after,
      });
      return getOptions();
    }, true);
  }

  async deleteItem(id: string, employeeId: string) {
    await this.runSerializable(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      await this.findActiveItem(tx, id);

      const activeOrderItemCount = await tx.orderItem.count({
        where: {
          menuItemId: id,
          serveStatus: { in: [ServeStatus.PENDING, ServeStatus.COOKING] },
          orderSession: { sessionStatus: SessionStatus.ACTIVE },
        },
      });
      if (activeOrderItemCount > 0) {
        throw new ConflictException(
          'Cannot delete a menu item while it has pending or cooking orders. Mark it unavailable instead.',
        );
      }

      const recipe = await tx.menuItemIngredient.findMany({
        where: { menuItemId: id },
        select: { inventoryItemId: true, quantity: true },
      });

      await tx.menuItem.update({
        where: { id },
        data: { deletedAt: new Date(), isAvailable: false },
      });
      await this.images.syncReference(tx, employeeId, id, null);
      await tx.menuItemIngredient.deleteMany({
        where: { menuItemId: id },
      });
      await this.logAction(tx, employeeId, 'MENU_ITEM_DELETED', {
        menuItemId: id,
        removedRecipe: recipe.map((ingredient) => ({
          inventoryItemId: ingredient.inventoryItemId,
          quantity: ingredient.quantity.toString(),
        })),
      });
    });

    return {
      success: true,
      message: `Menu item #${id} has been deleted successfully`,
    };
  }

  private readonly itemInclude = {
    category: { select: { id: true, name: true } },
    kitchenStation: { select: { id: true, code: true, name: true } },
  } as const;

  private readonly recipeIngredientSelect = {
    inventoryItemId: true,
    quantity: true,
    inventoryItem: {
      select: {
        id: true,
        name: true,
        stock: true,
        deletedAt: true,
        unit: { select: { id: true, name: true } },
        category: { select: { id: true, name: true } },
      },
    },
  } as const;

  private async findActiveCategory(
    tx: ExtendedPrismaTransactionClient,
    id: string,
  ) {
    const category = await tx.menuCategory.findFirst({
      where: { id, deletedAt: null },
    });
    if (!category) {
      throw new NotFoundException(`Menu category with ID ${id} not found.`);
    }
    return category;
  }

  private async findActiveItem(
    tx: ExtendedPrismaTransactionClient,
    id: string,
  ) {
    const item = await tx.menuItem.findFirst({
      where: { id, deletedAt: null, category: { deletedAt: null } },
      include: this.itemInclude,
    });
    if (!item) {
      throw new NotFoundException(`Menu item with ID ${id} not found.`);
    }
    return item;
  }

  private async findActiveKitchenStation(
    tx: ExtendedPrismaTransactionClient,
    id: string,
  ) {
    const station = await tx.kitchenStation.findFirst({
      where: { id, isActive: true, deletedAt: null },
      select: { id: true },
    });
    if (!station) {
      throw new NotFoundException(
        `Active kitchen station with ID ${id} not found.`,
      );
    }
  }

  private toPrice(value: string | number) {
    const price = new Prisma.Decimal(value);
    if (!price.isFinite() || price.isNegative() || price.decimalPlaces() > 2) {
      throw new BadRequestException(
        'Price must be a non-negative decimal with at most 2 decimal places.',
      );
    }
    return price;
  }

  private toQuantity(value: string | number) {
    const quantity = new Prisma.Decimal(value);
    if (
      !quantity.isFinite() ||
      !quantity.isPositive() ||
      quantity.decimalPlaces() > 4
    ) {
      throw new BadRequestException(
        'Quantity must be greater than 0 with at most 4 decimal places.',
      );
    }
    return quantity;
  }

  private async logAction(
    tx: ExtendedPrismaTransactionClient,
    employeeId: string,
    actionType: string,
    details: Prisma.InputJsonObject,
  ) {
    await tx.actionLog.create({
      data: { employeeId, actionType, details },
    });
  }

  private async runSerializable<T>(
    callback: (tx: ExtendedPrismaTransactionClient) => Promise<T>,
    retryUniqueViolations = false,
  ): Promise<T> {
    const result = await runSerializableTransaction(this.prisma, callback, {
      loggerContext: MenuService.name,
      retryUniqueViolations,
    });
    this.publicRevision.next(randomUUID());
    return result;
  }
}
