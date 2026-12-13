-- Corrección de datos de caja (13/12/2026) — PROPUESTA, correr DESPUÉS de la migración.
-- 1) Respaldo cerrado de los cierres de caja desde 01/12/2026.
create table oimira_caja._backup_caja_saldo_20261213 as
  select * from oimira_caja.caja_saldo where fecha >= '2026-12-01';
alter table oimira_caja._backup_caja_saldo_20261213 enable row level security;
revoke all on oimira_caja._backup_caja_saldo_20261213 from anon, authenticated;
comment on table oimira_caja._backup_caja_saldo_20261213 is
  'Respaldo de caja_saldo desde 01/12/2026 antes de corregir gastos dobles del 11/12 y retiros no arrastrados (13/12/2026).';

-- 2) 11/12/2026: el efectivo ya venía neto (7.545 = 11.080 − 3.535); los gastos van en 0.
--    El trigger sube +3.535 el saldo_ant de los días siguientes.
update oimira_caja.caja_saldo set gastos_efectivo_hoy = 0, updated_at = now()
 where fecha = '2026-12-11' and gastos_efectivo_hoy = 3535 and efectivo_hoy = 7545;

-- 3) Retiros cargados después que no se arrastraron:
--    04/12: saldo_ant 18.100 → total del 01/12 (17.020): falta el friso de 1.080.
--    06/12: saldo_ant debe ser el total del 04/12: faltan obra 3.800 + Paola 500.
--    Cada update arrastra su diferencia a los días siguientes (trigger).
update oimira_caja.caja_saldo s set efectivo_saldo_ant = r.efectivo_saldo_total, updated_at = now()
  from oimira_caja.caja_saldo_resumen r
 where s.fecha = '2026-12-04' and r.fecha = '2026-12-01';
update oimira_caja.caja_saldo s set efectivo_saldo_ant = r.efectivo_saldo_total, updated_at = now()
  from oimira_caja.caja_saldo_resumen r
 where s.fecha = '2026-12-06' and r.fecha = '2026-12-04';

-- Resultado esperado: efectivo total del 12/12/2026 = 15.721 + 3.535 − 5.380 = 13.876.
-- NO se tocan los días sin cierre de caja (02, 03, 05 y 10/12): esperan la decisión de Polley.
