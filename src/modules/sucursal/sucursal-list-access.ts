import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { DataSource } from 'typeorm';

type MenuNode = {
  status?: string;
  urlComponent?: string;
  permissions?: { isReaded?: boolean };
  children?: MenuNode[];
};

function canReadSucursales(nodes: MenuNode[]): boolean {
  return nodes.some((node) => {
    if (node.status?.trim() && node.status.toUpperCase() !== 'ACTIVE') return false;
    const route = node.urlComponent?.trim().toLowerCase().replace(/^\/+/, '').replace(/^app\//, '');
    if (['sucursales', 'sucursal'].includes(route ?? '') && node.permissions?.isReaded === true) return true;
    return Array.isArray(node.children) && canReadSucursales(node.children);
  });
}

async function securityGet(path: string, authorization: string) {
  const base = process.env.SECURITY_SERVICE_URL || process.env.KPI_SECURITY_URL;
  if (!base) throw new ServiceUnavailableException('Security no está disponible.');
  try {
    const response = await fetch(base.replace(/\/$/, '') + path, {
      headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if ([401, 403].includes(response.status)) throw new ForbiddenException();
    if (response.ok) return await response.json();
  } catch (error) {
    if (error instanceof ForbiddenException) throw error;
  }
  throw new ServiceUnavailableException('No se pudo verificar el acceso a Sucursales.');
}

export async function getHistoricalSucursalScope(db: DataSource, authorization?: string): Promise<string[]> {
  if (!authorization || !/^Bearer \S+$/i.test(authorization)) throw new ForbiddenException();
  const session = await securityGet('/users/session/validate', authorization);
  const userId = session?.user?.userId;
  if (session?.valid !== true || session.internal !== false || !isUUID(userId)) throw new ForbiddenException();

  const [account] = await db.query(
    `SELECT r.nombre AS role,
            ARRAY(SELECT us.sucursal_id::text FROM kpi_security.tb_user_sucursal us
                  WHERE us.user_id = u.id AND NOT us.is_deleted) AS assigned
     FROM kpi_security.tb_user u JOIN kpi_security.tb_role r ON r.id = u.role_id
     WHERE u.id = $1 AND NOT u.is_deleted AND u.status = 'ACTIVE'
       AND NOT r.is_deleted AND r.status = 'ACTIVE'`, [userId],
  );
  if (!account || !Array.isArray(account.assigned)) throw new ForbiddenException();
  const role = String(account.role).trim().toUpperCase().replace(/_/g, ' ');
  if (!['SUPER ADMINISTRADOR', 'SUPERADMINISTRADOR', 'SUPER ADMIN'].includes(role)) {
    const tree = await securityGet('/menu-users/tree/by-user/' + userId, authorization);
    if (!Array.isArray(tree) || !canReadSucursales(tree)) throw new ForbiddenException();
  }
  // Security uses an empty explicit assignment set for access to all branches.
  return account.assigned;
}
