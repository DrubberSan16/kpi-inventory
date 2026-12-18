-- Ejecutar antes de publicar Inventario. No modifica guías ni movimientos.
CREATE TABLE IF NOT EXISTS kpi_inventory.tb_guia_sri_intento (
  id uuid PRIMARY KEY,
  guia_id uuid NOT NULL REFERENCES kpi_inventory.tb_guia_remision_electronica(id),
  clave_acceso text NOT NULL,
  operacion text NOT NULL CHECK (operacion IN ('recepcion','consulta')),
  usuario text NOT NULL,
  inicio timestamptz NOT NULL DEFAULT clock_timestamp(),
  fin timestamptz,
  estado text NOT NULL DEFAULT 'EN_CURSO',
  respuesta jsonb
);
CREATE INDEX IF NOT EXISTS ix_guia_sri_intento_clave
  ON kpi_inventory.tb_guia_sri_intento (guia_id, clave_acceso, inicio DESC);
