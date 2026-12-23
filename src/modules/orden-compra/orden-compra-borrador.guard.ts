import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import { getSucursalScopeId } from '../../common/http/sucursal-scope.util';
import {
  canRoleViewMaterialCosts,
  normalizeMaterialCostRole,
} from '../../common/interceptors/material-cost-visibility.interceptor';

export type DraftOwner = {
  userId: string;
  sucursalId: string | null;
  assigned: string[];
  canCreate: boolean;
  canEdit: boolean;
};

export type DraftRequest = Request & { draftOwner: DraftOwner };

async function sessionUserId(authorization?: string): Promise<string> {
  if (!authorization || !/^Bearer \S+$/i.test(authorization)) {
    throw new ForbiddenException();
  }
  const base = process.env.SECURITY_SERVICE_URL || process.env.KPI_SECURITY_URL;
  if (!base) throw new ServiceUnavailableException('Security no disponible.');
  try {
    const response = await fetch(
      base.replace(/\/$/, '') + '/users/session/validate',
      {
        headers: { authorization },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      },
    );
    if ([401, 403].includes(response.status)) throw new ForbiddenException();
    if (response.ok) {
      const session = await response.json();
      const userId = session?.user?.userId;
      if (
        session?.valid !== true ||
        session.internal !== false ||
        !isUUID(userId)
      ) {
        throw new ForbiddenException();
      }
      return userId;
    }
  } catch (error) {
    if (error instanceof ForbiddenException) throw error;
  }
  throw new ServiceUnavailableException(
    'No se pudo validar la sesión para el borrador.',
  );
}

@Injectable()
export class OrdenCompraBorradorGuard implements CanActivate {
  constructor(private readonly db: DataSource) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<DraftRequest>();
    // Las versiones anteriores del cliente emiten sin un borrador.
    if (
      ['POST', 'PATCH'].includes(request.method) &&
      request.body?.borrador === undefined
    ) {
      return true;
    }
    const userId = await sessionUserId(request.headers.authorization);
    const sucursalId = getSucursalScopeId(request);
    if (sucursalId !== null && !isUUID(sucursalId))
      throw new ForbiddenException();
    // La sucursal es una selección del cliente, nunca una concesión de acceso.
    // Sin asignaciones explícitas Security permite todas las sucursales.
    const [account] = await this.db.query(
      `SELECT r.nombre AS role,
              ARRAY(SELECT us.sucursal_id::text FROM kpi_security.tb_user_sucursal us
                    WHERE us.user_id=u.id AND NOT us.is_deleted) AS assigned,
              bool_or(mu.is_created) AS create_allowed, bool_or(mu.is_edited) AS edit_allowed
       FROM kpi_security.tb_user u
       JOIN kpi_security.tb_role r ON r.id=u.role_id AND NOT r.is_deleted AND r.status='ACTIVE'
       LEFT JOIN kpi_security.tb_menu_user mu ON mu.user_id=u.id
         AND NOT mu.is_delete AND mu.status='ACTIVE' AND mu.is_readed
         AND mu.menu_id IN (SELECT id FROM kpi_security.tb_menu
           WHERE NOT is_deleted AND status='ACTIVE' AND url_component='ordenes-compra')
       WHERE u.id=$1 AND NOT u.is_deleted AND u.status='ACTIVE'
         AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM kpi_inventory.tb_sucursal s
                   WHERE s.id=$2 AND NOT s.is_deleted AND s.status='ACTIVE'))
       GROUP BY r.nombre, u.id`,
      [userId, sucursalId],
    );
    if (
      !account ||
      !canRoleViewMaterialCosts(account.role) ||
      !Array.isArray(account.assigned)
    )
      throw new ForbiddenException();
    const assigned: string[] = account.assigned;
    if (sucursalId && assigned.length && !assigned.includes(sucursalId))
      throw new ForbiddenException();
    const role = normalizeMaterialCostRole(account.role).replace(/_/g, ' ');
    const superAdmin = [
      'SUPER ADMINISTRADOR',
      'SUPERADMINISTRADOR',
      'SUPER ADMIN',
    ].includes(role);
    const canCreate = superAdmin || account.create_allowed === true;
    const canEdit = superAdmin || account.edit_allowed === true;
    if (!canCreate && !canEdit) throw new ForbiddenException();
    request.draftOwner = { userId, sucursalId, assigned, canCreate, canEdit };
    // El interceptor global de importes debe usar la identidad verificada.
    request.headers['x-user-id'] = userId;
    request.headers['x-role-name'] = role;
    return true;
  }
}
