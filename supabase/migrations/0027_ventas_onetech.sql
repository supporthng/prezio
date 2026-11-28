-- =====================================================================
-- 0027 · Ventas desde Onetech (www.onetechrd.com)
--   Cuando alguien paga Prezcio en la web de Onetech, Onetech llama a POST /api/onetech/venta y aquí:
--   · si el comprador ya tiene un negocio en prueba (es su dueño), ese negocio pasa al plan pagado;
--   · si no, se crea el negocio con su sucursal Principal y el comprador queda de dueño.
--   onetech_ref guarda la orden o suscripción de PayPal: no se activa dos veces y se encuentra en cada cobro.
--   Las funciones solo las puede llamar la clave de servicio (la API de Prezcio), nunca un usuario.
-- =====================================================================
alter table public.negocios add column if not exists onetech_ref text;
create unique index if not exists negocios_onetech_ref on public.negocios (onetech_ref) where onetech_ref is not null;

-- Cuenta de Prezcio con ese correo (null si no existe)
create or replace function public.onetech_cuenta(p_correo text)
returns uuid language sql stable security definer set search_path = '' as $$
    select id from auth.users where lower(email) = lower(btrim(p_correo)) limit 1
$$;

create or replace function public.onetech_alta(p_ref text, p_nombre text, p_cuenta uuid, p_dueno text, p_plan text,
                                               p_hasta timestamptz, p_meses integer, p_movil boolean, p_nota text, p_monto numeric)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_id uuid;
    v_slug text;
    v_base text;
    v_n integer := 1;
    v_nuevo boolean := false;
    v_hasta timestamptz := coalesce(p_hasta, '2099-12-31'::timestamptz);
begin
    if not exists (select 1 from public.planes where codigo = p_plan) then
        raise exception 'Plan no válido' using errcode = '22023';
    end if;
    select id, slug into v_id, v_slug from public.negocios where onetech_ref = p_ref;
    if v_id is not null then
        return jsonb_build_object('id', v_id, 'slug', v_slug, 'nuevo', false, 'ya', true);
    end if;
    -- ¿Ya tiene un negocio (en prueba o vencido) del que es dueño? Pasa al plan pagado.
    select n.id, n.slug into v_id, v_slug from public.negocios n join public.miembros m on m.negocio_id = n.id
     where m.user_id = p_cuenta and m.rol = 'dueno' and n.onetech_ref is null
     order by (n.plan = 'prueba') desc, n.creado desc limit 1;
    if v_id is null then
        v_base := trim(both '-' from regexp_replace(lower(translate(btrim(p_nombre), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')), '[^a-z0-9]+', '-', 'g'));
        v_base := left(coalesce(nullif(v_base, ''), 'negocio'), 32);
        if length(v_base) < 3 then v_base := v_base || '-negocio'; end if;
        v_slug := v_base;
        while exists (select 1 from public.negocios where slug = v_slug) loop
            v_n := v_n + 1; v_slug := v_base || '-' || v_n;
        end loop;
        insert into public.negocios (nombre, slug, plan, prueba_hasta, creado_por)
        values (left(btrim(p_nombre), 80), v_slug, p_plan, now(), p_cuenta) returning id into v_id;
        insert into public.sucursales (negocio_id, codigo, nombre, es_principal) values (v_id, 'principal', 'Principal', true);
        insert into public.miembros (negocio_id, user_id, rol, usuario, permisos, sucursales)
        values (v_id, p_cuenta, 'dueno', null, public.permisos_de_rol('dueno'), null)
        on conflict (negocio_id, user_id) do update set rol = 'dueno', permisos = public.permisos_de_rol('dueno'), sucursales = null;
        if nullif(btrim(coalesce(p_dueno, '')), '') is not null then
            update public.perfiles set nombre = left(btrim(p_dueno), 80) where id = p_cuenta and coalesce(nombre, '') = '';
        end if;
        v_nuevo := true;
    end if;
    update public.negocios set plan = p_plan, plan_antes = null, pagado_hasta = v_hasta, onetech_ref = p_ref,
           movil_contratada = movil_contratada or coalesce(p_movil, false)
     where id = v_id;
    insert into public.licencia_pagos (negocio_id, plan, meses, hasta, nota, monto)
    values (v_id, p_plan, greatest(coalesce(p_meses, 1), 1), v_hasta, left(p_nota, 200), p_monto);
    insert into public.licencia_eventos (negocio_id, tipo, detalle)
    values (v_id, 'pago', jsonb_build_object('origen', 'onetech', 'plan', p_plan, 'hasta', v_hasta, 'referencia', p_ref));
    return jsonb_build_object('id', v_id, 'slug', v_slug, 'nuevo', v_nuevo, 'ya', false);
end $$;

create or replace function public.onetech_renovar(p_ref text, p_hasta timestamptz)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare v timestamptz; v_id uuid;
begin
    update public.negocios set pagado_hasta = greatest(coalesce(pagado_hasta, now()), p_hasta),
           plan = case when plan = 'suspendido' then coalesce(plan_antes, plan) else plan end
     where onetech_ref = p_ref returning id, pagado_hasta into v_id, v;
    if v_id is null then
        raise exception 'No hay negocio con esa referencia' using errcode = '22023';
    end if;
    insert into public.licencia_eventos (negocio_id, tipo, detalle)
    values (v_id, 'pago', jsonb_build_object('origen', 'onetech', 'renovacion', true, 'hasta', v, 'referencia', p_ref));
    return v;
end $$;

revoke all on function public.onetech_cuenta(text) from public, anon, authenticated;
revoke all on function public.onetech_alta(text, text, uuid, text, text, timestamptz, integer, boolean, text, numeric) from public, anon, authenticated;
revoke all on function public.onetech_renovar(text, timestamptz) from public, anon, authenticated;
grant execute on function public.onetech_cuenta(text) to service_role;
grant execute on function public.onetech_alta(text, text, uuid, text, text, timestamptz, integer, boolean, text, numeric) to service_role;
grant execute on function public.onetech_renovar(text, timestamptz) to service_role;
