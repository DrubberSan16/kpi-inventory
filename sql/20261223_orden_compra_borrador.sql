-- Ejecutar antes de publicar el servicio de inventario.
-- Un borrador es privado. No reserva numeración ni afecta a la OC o al stock.
CREATE TABLE IF NOT EXISTS kpi_inventory.tb_orden_compra_borrador (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  sucursal_id uuid,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  data jsonb CHECK (jsonb_typeof(data) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- data NULL conserva el identificador retirado. Una petición tardía con
-- revisión cero no puede volver a crear un borrador descartado o ya emitido.
CREATE INDEX IF NOT EXISTS idx_oc_borrador_propietario
  ON kpi_inventory.tb_orden_compra_borrador (user_id, sucursal_id, updated_at DESC)
  WHERE data IS NOT NULL;
