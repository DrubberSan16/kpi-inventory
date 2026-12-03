export const HIGH_ROTATION = 1;
export const MEDIUM_ROTATION = 0.5;

// Use the ledger's visibility rules and weight each stock movement by the
// fraction of the selected period remaining after it took place.
export function inventoryRotationSql(visibleKardex: string, withRows: boolean) {
  return `
    WITH period AS (
      SELECT $1::date::timestamp AS start_at, ($2::date + 1)::timestamp AS end_at,
        $2::date - INTERVAL '1 year' AS inactivity_since
    ), warehouses AS (
      SELECT id, codigo, nombre, es_chatarra
      FROM kpi_inventory.tb_bodega
      WHERE NOT is_deleted AND ($3::uuid IS NULL OR sucursal_id = $3)
    ), stock AS (
      SELECT s.bodega_id, s.producto_id, SUM(s.stock_actual) AS stock_actual,
        MIN(s.created_at) AS first_stock,
        SUM(s.stock_actual * s.costo_promedio_bodega) FILTER (
          WHERE s.stock_actual > 0 AND s.costo_promedio_bodega > 0
        ) AS costo_inventario,
        BOOL_OR(s.stock_actual > 0 AND COALESCE(s.costo_promedio_bodega, 0) <= 0)
          AS sin_costo
      FROM kpi_inventory.tb_stock_bodega s
      JOIN warehouses b ON b.id = s.bodega_id
      WHERE NOT s.is_deleted
      GROUP BY s.bodega_id, s.producto_id
    ), movements AS (
      SELECT k.bodega_id, k.producto_id,
        MAX(k.fecha) FILTER (WHERE k.fecha < period.end_at) AS ultimo_movimiento,
        COUNT(*) FILTER (WHERE k.fecha >= period.start_at AND k.fecha < period.end_at) AS movimientos,
        SUM(k.entrada_cantidad - k.salida_cantidad) FILTER (
          WHERE k.fecha >= period.start_at
        ) AS net_from_start,
        SUM(k.entrada_cantidad - k.salida_cantidad) FILTER (
          WHERE k.fecha >= period.end_at
        ) AS net_after_period,
        SUM((k.entrada_cantidad - k.salida_cantidad)
          * EXTRACT(EPOCH FROM (period.end_at - k.fecha))
          / EXTRACT(EPOCH FROM (period.end_at - period.start_at))) FILTER (
          WHERE k.fecha >= period.start_at AND k.fecha < period.end_at
        ) AS weighted_net,
        SUM(k.salida_cantidad) FILTER (
          WHERE k.fecha >= period.start_at AND k.fecha < period.end_at
            AND k.salida_cantidad > 0 AND NOT b.es_chatarra
            AND UPPER(TRIM(m.tipo_documento)) = 'EGRESO_BODEGA'
            AND TRIM(COALESCE(m.referencia, '')) !~* '^TB-[0-9]+$'
            AND NOT EXISTS (
              SELECT 1 FROM kpi_inventory.tb_transferencia_bodega t
              WHERE t.movimiento_salida_id = k.movimiento_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM kpi_inventory.tb_transferencia_bodega_det d
              WHERE d.kardex_salida_id = k.id
            )
        ) AS unidades_consumidas
      FROM (${visibleKardex}) k
      JOIN warehouses b ON b.id = k.bodega_id
      CROSS JOIN period
      LEFT JOIN kpi_inventory.tb_movimiento_inventario m ON m.id = k.movimiento_id
      WHERE k.entrada_cantidad <> 0 OR k.salida_cantidad <> 0
      GROUP BY k.bodega_id, k.producto_id
    ), balances AS (
      SELECT COALESCE(s.bodega_id, m.bodega_id) AS bodega_id,
        COALESCE(s.producto_id, m.producto_id) AS producto_id,
        COALESCE(s.stock_actual, 0) AS stock_actual,
        COALESCE(s.stock_actual, 0) - COALESCE(m.net_from_start, 0) AS stock_inicial,
        COALESCE(s.stock_actual, 0) - COALESCE(m.net_after_period, 0) AS stock_final,
        COALESCE(s.stock_actual, 0) - COALESCE(m.net_from_start, 0)
          + COALESCE(m.weighted_net, 0) AS stock_promedio,
        m.ultimo_movimiento, s.first_stock, COALESCE(m.movimientos, 0) AS movimientos,
        COALESCE(m.unidades_consumidas, 0) AS unidades_consumidas,
        COALESCE(s.costo_inventario, 0) AS costo_inventario,
        COALESCE(s.sin_costo, false) AS sin_costo
      FROM stock s FULL JOIN movements m USING (bodega_id, producto_id)
    ), indicators AS (
      SELECT b.*, p.codigo AS codigo_producto, p.nombre AS producto,
        COALESCE(l.id::text, 'sin-familia') AS familia_id,
        COALESCE(l.nombre, 'Sin familia') AS familia,
        COALESCE(u.codigo, '') AS unidad,
        CASE WHEN b.stock_promedio > 0
          THEN b.unidades_consumidas / b.stock_promedio
          WHEN b.unidades_consumidas = 0 THEN 0
        END AS rotacion
      FROM balances b
      JOIN kpi_inventory.tb_producto p ON p.id = b.producto_id
      LEFT JOIN kpi_inventory.tb_linea l ON l.id = p.linea_id AND NOT l.is_deleted
      LEFT JOIN kpi_inventory.tb_unidad_medida u ON u.id = p.unidad_medida_id
      WHERE NOT p.is_deleted AND NOT p.es_servicio
        AND (b.stock_actual <> 0 OR b.stock_inicial > 0 OR b.stock_final > 0 OR b.movimientos > 0)
    ), classified AS (
      SELECT i.*,
        CASE
          WHEN COALESCE(i.ultimo_movimiento, i.first_stock) <= period.inactivity_since THEN 'SIN_MOVIMIENTO'
          WHEN i.rotacion IS NULL THEN 'SIN_BASE'
          WHEN i.rotacion >= $4 THEN 'ALTA'
          WHEN i.rotacion >= $5 THEN 'MEDIA'
          ELSE 'BAJA'
        END AS nivel
      FROM indicators i CROSS JOIN period
    ), totals AS (
      SELECT b.id AS bodega_id, b.codigo, b.nombre, b.es_chatarra,
        COUNT(c.producto_id) AS materiales, COUNT(*) FILTER (WHERE c.nivel = 'ALTA') AS alta_rotacion,
        COUNT(*) FILTER (WHERE c.nivel = 'SIN_MOVIMIENTO') AS sin_movimiento,
        COALESCE(SUM(c.costo_inventario), 0) AS costo_inventario,
        COUNT(*) FILTER (WHERE c.sin_costo) AS referencias_sin_costo
      FROM warehouses b LEFT JOIN classified c ON c.bodega_id = b.id
      GROUP BY b.id, b.codigo, b.nombre, b.es_chatarra
    )
    SELECT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'America/Guayaquil', 'YYYY-MM-DD') AS fecha_stock,
      COALESCE((SELECT jsonb_agg(to_jsonb(t) ORDER BY es_chatarra, codigo) FROM totals t), '[]') AS bodegas
      ${withRows ? `,
      COALESCE((
        SELECT jsonb_agg(to_jsonb(d) ORDER BY rotacion DESC NULLS LAST, codigo_producto, bodega_id)
        FROM (
          SELECT bodega_id, producto_id, codigo_producto, producto, familia_id, familia, unidad,
            stock_actual, stock_inicial, stock_final, stock_promedio, unidades_consumidas,
            TO_CHAR(ultimo_movimiento, 'YYYY-MM-DD') AS ultimo_movimiento,
            rotacion, nivel, costo_inventario, sin_costo
          FROM classified
        ) d
      ), '[]') AS materiales` : ''}
  `;
}
