-- Migración caja_saldo_propagar_cadena (13/12/2026) — PROPUESTA, no aplicada.
-- Problema: un retiro cargado con fecha de un día SIN cierre de caja se pega al cierre
-- anterior (trigger retiro_vincular_saldo) y la app no recalculaba los días siguientes;
-- borrar un retiro o editar un cierre viejo tampoco. El saldo actual quedaba mal.
-- Solución: la base arrastra la diferencia a TODOS los cierres posteriores (sumando el
-- cambio al saldo_ant de cada uno), así sirve igual para la admin, OiMira Pagos y SQL.

-- Suma diferencias a los saldo_ant de todos los cierres posteriores a p_fecha.
create or replace function oimira_caja.saldo_propagar(
  p_fecha date, d_ef numeric, d_pix numeric, d_pb numeric, d_pm numeric,
  d_bp numeric, d_bse numeric, d_usd numeric)
returns integer language plpgsql security definer
set search_path = oimira_caja, public as $f$
declare n integer;
begin
  if coalesce(d_ef,0)=0 and coalesce(d_pix,0)=0 and coalesce(d_pb,0)=0 and coalesce(d_pm,0)=0
     and coalesce(d_bp,0)=0 and coalesce(d_bse,0)=0 and coalesce(d_usd,0)=0 then
    return 0;
  end if;
  perform set_config('oimira.propagando', 'si', true);
  update oimira_caja.caja_saldo set
    efectivo_saldo_ant    = coalesce(efectivo_saldo_ant,0)    + coalesce(d_ef,0),
    pix_saldo_ant         = coalesce(pix_saldo_ant,0)         + coalesce(d_pix,0),
    punto_br_saldo_ant    = coalesce(punto_br_saldo_ant,0)    + coalesce(d_pb,0),
    pago_movil_saldo_ant  = coalesce(pago_movil_saldo_ant,0)  + coalesce(d_pm,0),
    banesco_pos_saldo_ant = coalesce(banesco_pos_saldo_ant,0) + coalesce(d_bp,0),
    bs_efectivo_saldo_ant = coalesce(bs_efectivo_saldo_ant,0) + coalesce(d_bse,0),
    usd_saldo_ant         = coalesce(usd_saldo_ant,0)         + coalesce(d_usd,0),
    updated_at = now()
  where fecha > p_fecha;
  get diagnostics n = row_count;
  perform set_config('oimira.propagando', '', true);
  return n;
end $f$;

-- Un retiro de d en un canal (mismo mapeo que la vista caja_saldo_resumen).
create or replace function oimira_caja._retiro_delta(p_fecha date, p_canal text, d numeric)
returns void language plpgsql security definer
set search_path = oimira_caja, public as $f$
begin
  perform oimira_caja.saldo_propagar(p_fecha,
    case when p_canal = 'Efectivo' then d else 0 end,
    case when p_canal = 'PIX' then d else 0 end,
    case when p_canal = 'PuntoBr' then d else 0 end,
    case when p_canal in ('PagoMovil','Punto') then d else 0 end,
    case when p_canal = 'BanescoPos' then d else 0 end,
    case when p_canal = 'BsEfectivo' then d else 0 end,
    case when p_canal = 'USD' then d else 0 end);
end $f$;

create or replace function oimira_caja.retiro_propagar()
returns trigger language plpgsql security definer
set search_path = oimira_caja, public as $f$
declare f date;
begin
  if tg_op = 'UPDATE' and old.caja_saldo_id is not distinct from new.caja_saldo_id
     and old.canal is not distinct from new.canal and old.monto is not distinct from new.monto then
    return null;
  end if;
  if tg_op in ('UPDATE','DELETE') and old.caja_saldo_id is not null then
    select fecha into f from oimira_caja.caja_saldo where id = old.caja_saldo_id;
    if f is not null then perform oimira_caja._retiro_delta(f, old.canal, coalesce(old.monto,0)); end if;
  end if;
  if tg_op in ('INSERT','UPDATE') and new.caja_saldo_id is not null then
    select fecha into f from oimira_caja.caja_saldo where id = new.caja_saldo_id;
    if f is not null then perform oimira_caja._retiro_delta(f, new.canal, -coalesce(new.monto,0)); end if;
  end if;
  return null;
end $f$;

create or replace function oimira_caja.saldo_propagar_trg()
returns trigger language plpgsql security definer
set search_path = oimira_caja, public as $f$
declare cur record; prev record;
begin
  if current_setting('oimira.propagando', true) = 'si' then return null; end if;
  if tg_op = 'UPDATE' then
    if new.fecha is distinct from old.fecha then return null; end if;
    perform oimira_caja.saldo_propagar(new.fecha,
      (coalesce(new.efectivo_saldo_ant,0) + coalesce(new.efectivo_hoy,0) - coalesce(new.gastos_efectivo_hoy,0))
        - (coalesce(old.efectivo_saldo_ant,0) + coalesce(old.efectivo_hoy,0) - coalesce(old.gastos_efectivo_hoy,0)),
      (coalesce(new.pix_saldo_ant,0) + coalesce(new.pix_hoy,0)) - (coalesce(old.pix_saldo_ant,0) + coalesce(old.pix_hoy,0)),
      (coalesce(new.punto_br_saldo_ant,0) + coalesce(new.punto_br_hoy,0)) - (coalesce(old.punto_br_saldo_ant,0) + coalesce(old.punto_br_hoy,0)),
      (coalesce(new.pago_movil_saldo_ant,0) + coalesce(new.pago_movil_hoy,0)) - (coalesce(old.pago_movil_saldo_ant,0) + coalesce(old.pago_movil_hoy,0)),
      (coalesce(new.banesco_pos_saldo_ant,0) + coalesce(new.banesco_pos_hoy,0)) - (coalesce(old.banesco_pos_saldo_ant,0) + coalesce(old.banesco_pos_hoy,0)),
      (coalesce(new.bs_efectivo_saldo_ant,0) + coalesce(new.bs_efectivo_hoy,0)) - (coalesce(old.bs_efectivo_saldo_ant,0) + coalesce(old.bs_efectivo_hoy,0)),
      (coalesce(new.usd_saldo_ant,0) + coalesce(new.usd_hoy,0)) - (coalesce(old.usd_saldo_ant,0) + coalesce(old.usd_hoy,0)));
  elsif tg_op = 'INSERT' then
    -- Cierre cargado atrasado (hay días posteriores): los posteriores suben lo que este día agrega.
    if exists (select 1 from oimira_caja.caja_saldo where fecha > new.fecha) then
      select * into prev from oimira_caja.caja_saldo_resumen where fecha < new.fecha order by fecha desc limit 1;
      select * into cur  from oimira_caja.caja_saldo_resumen where id = new.id;
      -- (ojo: "record is not null" exige TODOS los campos no nulos; por eso se mira el id)
      if prev.id is not null and cur.id is not null then
        perform oimira_caja.saldo_propagar(new.fecha,
          cur.efectivo_saldo_total    - prev.efectivo_saldo_total,
          cur.pix_saldo_total         - prev.pix_saldo_total,
          cur.punto_br_saldo_total    - prev.punto_br_saldo_total,
          cur.pago_movil_saldo_total  - prev.pago_movil_saldo_total,
          cur.banesco_pos_saldo_total - prev.banesco_pos_saldo_total,
          cur.bs_efectivo_saldo_total - prev.bs_efectivo_saldo_total,
          cur.usd_saldo_total         - prev.usd_saldo_total);
      end if;
    end if;
  end if;
  return null;
end $f$;

revoke all on function oimira_caja.saldo_propagar(date,numeric,numeric,numeric,numeric,numeric,numeric,numeric) from public, anon, authenticated;
revoke all on function oimira_caja._retiro_delta(date,text,numeric) from public, anon, authenticated;
revoke all on function oimira_caja.retiro_propagar() from public, anon, authenticated;
revoke all on function oimira_caja.saldo_propagar_trg() from public, anon, authenticated;

drop trigger if exists trg_retiro_propagar on oimira_caja.caja_retiro;
create trigger trg_retiro_propagar after insert or update or delete on oimira_caja.caja_retiro
  for each row execute function oimira_caja.retiro_propagar();

drop trigger if exists trg_saldo_propagar on oimira_caja.caja_saldo;
create trigger trg_saldo_propagar after insert or update on oimira_caja.caja_saldo
  for each row execute function oimira_caja.saldo_propagar_trg();
