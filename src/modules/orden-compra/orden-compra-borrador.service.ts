import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  PayloadTooLargeException,
} from '@nestjs/common';
import { isObject, isUUID } from 'class-validator';
import { DataSource, EntityManager } from 'typeorm';
import type { OrdenCompra } from '../entities';
import type { DraftOwner } from './orden-compra-borrador.guard';
import type {
  GuardarBorradorDto,
  ReferenciaBorradorDto,
} from './orden-compra.dto';

const TABLE = 'kpi_inventory.tb_orden_compra_borrador';
const FIELDS = 'id, revision, updated_at AS "updatedAt", data';
const OWNED = `user_id=$1 AND sucursal_id IS NOT DISTINCT FROM $2::uuid AND data IS NOT NULL`;
const CONFLICT =
  'El borrador cambió, se descartó o ya se emitió. Revisa las órdenes y los borradores antes de continuar.';

function assertPermission(owner: DraftOwner, editing: boolean) {
  if (!(editing ? owner.canEdit : owner.canCreate))
    throw new ForbiddenException();
}

export function assertDraftWarehouse(owner: DraftOwner, sucursalId?: string) {
  if (
    !sucursalId ||
    (owner.sucursalId && owner.sucursalId !== sucursalId) ||
    (owner.assigned.length && !owner.assigned.includes(sucursalId))
  ) {
    throw new ForbiddenException(
      'La bodega no corresponde al alcance del borrador.',
    );
  }
}

// Tanto el descarte como la emisión dejan el identificador retirado. En la
// emisión se usa el manager de la OC: un fallo revierte también este cambio.
async function retire(
  manager: EntityManager,
  owner: DraftOwner,
  ref: ReferenciaBorradorDto,
  target?: { editingId: string | null; originalUpdatedAt: string | null },
) {
  const params = [
    owner.userId,
    owner.sucursalId,
    ref.id,
    ref.revision,
    owner.canCreate,
    owner.canEdit,
  ];
  const match = target
    ? `AND (data->>'editingId') IS NOT DISTINCT FROM $7::text
       AND (data->>'originalUpdatedAt') IS NOT DISTINCT FROM $8::text`
    : '';
  if (target) params.push(target.editingId, target.originalUpdatedAt);
  const [row] = await manager.query(
    `WITH retired AS (
       UPDATE ${TABLE} SET data=NULL, revision=revision+1, updated_at=now()
       WHERE ${OWNED} AND id=$3 AND revision=$4
         AND (CASE WHEN data->>'editingId' IS NULL THEN $5::boolean ELSE $6::boolean END)
         ${match}
       RETURNING id
     ) SELECT id FROM retired`,
    params,
  );
  if (!row) throw new ConflictException(CONFLICT);
  return row;
}

export async function consumeDraft(
  manager: EntityManager,
  owner: DraftOwner | undefined,
  ref: ReferenciaBorradorDto,
  current?: OrdenCompra,
) {
  if (!owner) throw new ForbiddenException();
  assertPermission(owner, !!current);
  await retire(manager, owner, ref, {
    editingId: current?.id ?? null,
    originalUpdatedAt: current ? String(current.updated_at.getTime()) : null,
  });
}

@Injectable()
export class OrdenCompraBorradorService {
  constructor(private readonly db: DataSource) {}

  list(owner: DraftOwner) {
    return this.db.query(
      `SELECT ${FIELDS} FROM ${TABLE}
       WHERE ${OWNED}
         AND (CASE WHEN data->>'editingId' IS NULL THEN $3::boolean ELSE $4::boolean END)
       ORDER BY updated_at DESC, id`,
      [owner.userId, owner.sucursalId, owner.canCreate, owner.canEdit],
    );
  }

  async save(owner: DraftOwner, id: string, dto: GuardarBorradorDto) {
    const { revision, data } = dto;
    const { editingId, originalUpdatedAt, form } = data;
    if (
      (editingId !== null && !isUUID(editingId)) ||
      (editingId === null
        ? originalUpdatedAt !== null
        : !originalUpdatedAt || typeof originalUpdatedAt !== 'string') ||
      !isObject(form) ||
      !Array.isArray(form.detalles) ||
      !form.detalles.every(isObject)
    ) {
      throw new BadRequestException('El formato del borrador no es válido.');
    }
    assertPermission(owner, !!editingId);
    const json = JSON.stringify(data);
    if (Buffer.byteLength(json) > 2 * 1024 * 1024)
      throw new PayloadTooLargeException();
    const params = [owner.userId, owner.sucursalId, id, json];
    const [row] =
      revision === 0
        ? await this.db.query(
            `INSERT INTO ${TABLE} (user_id, sucursal_id, id, data) VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (id) DO NOTHING RETURNING ${FIELDS}`,
            params,
          )
        : await this.db.query(
            `WITH saved AS (
             UPDATE ${TABLE} SET data=$4::jsonb, revision=revision+1, updated_at=now()
             WHERE ${OWNED} AND id=$3 AND revision=$5
               AND (data->>'editingId') IS NOT DISTINCT FROM ($4::jsonb->>'editingId')
               AND (data->>'originalUpdatedAt') IS NOT DISTINCT FROM ($4::jsonb->>'originalUpdatedAt')
             RETURNING ${FIELDS}
           ) SELECT * FROM saved`,
            [...params, revision],
          );
    if (!row) throw new ConflictException(CONFLICT);
    return row;
  }

  discard(owner: DraftOwner, id: string, revision: number) {
    if (!Number.isInteger(revision) || revision < 1 || revision >= 2147483647) {
      throw new BadRequestException('La revisión del borrador no es válida.');
    }
    return retire(this.db.manager, owner, { id, revision });
  }
}
