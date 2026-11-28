import crypto from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { sitio } from "@/lib/util";

/**
 * Venta hecha en la web de Onetech (PayPal). Onetech la avisa con la clave compartida ONETECH_VENTAS_SECRETO.
 *  · alta: si el comprador ya tiene su negocio en prueba, pasa al plan pagado; si no, se crea su negocio y se le
 *    envía la invitación por correo para elegir su clave.
 *  · renovacion: cada cobro de la suscripción mueve «pagado hasta».
 * Sin ONETECH_VENTAS_SECRETO responde 503.
 */
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const PLANES = new Set(["basico", "negocio", "profesional"]);
const responder = (d: unknown, status = 200) => Response.json(d, { status });

function autorizado(req: Request) {
  const secreto = process.env.ONETECH_VENTAS_SECRETO?.trim();
  const dado = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  return !!secreto && dado.length === secreto.length && crypto.timingSafeEqual(Buffer.from(dado), Buffer.from(secreto));
}

export async function POST(req: Request) {
  if (!process.env.ONETECH_VENTAS_SECRETO?.trim()) return responder({ error: "Ventas de Onetech no configuradas" }, 503);
  if (!autorizado(req)) return responder({ error: "No autorizado" }, 401);
  const admin = supabaseAdmin();
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const ref = String(b.referencia ?? "").slice(0, 60);
  if (ref.length < 6) return responder({ error: "Referencia inválida" }, 400);

  if (b.tipo === "renovacion") {
    if (!FECHA.test(String(b.hasta ?? ""))) return responder({ error: "Fecha inválida" }, 400);
    const { data, error } = await admin.rpc("onetech_renovar", { p_ref: ref, p_hasta: `${b.hasta}T23:59:59-04:00` });
    if (error) return responder({ error: error.message }, 404);
    return responder({ entrega: { tipo: "pendiente", mensaje: `Licencia renovada hasta el ${String(data).slice(0, 10)}.` } });
  }
  if (b.tipo !== "alta") return responder({ error: "Tipo inválido" }, 400);

  const c = (b.cliente ?? {}) as Record<string, string | null>;
  const correo = String(c.correo ?? "").trim().toLowerCase();
  const negocio = String(c.negocio ?? "").trim();
  const nivel = String(b.nivel ?? "basico");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo) || negocio.length < 2) return responder({ error: "Faltan datos del cliente" }, 400);
  if (!PLANES.has(nivel)) return responder({ error: "Ese plan se cotiza a la medida" }, 400);

  // La cuenta del dueño: la que ya tiene (por ejemplo, de su prueba) o una invitación nueva por correo
  let invitado = false;
  const { data: existe } = await admin.rpc("onetech_cuenta", { p_correo: correo });
  let cuenta = existe ? String(existe) : "";
  if (!cuenta) {
    const { data, error } = await admin.auth.admin.inviteUserByEmail(correo, {
      redirectTo: `${sitio() || "https://prezcio.app"}/auth/sesion?siguiente=${encodeURIComponent("/negocios")}`,
      data: { nombre: c.nombre ?? "" },
    });
    if (error || !data.user) return responder({ error: `No se pudo crear la cuenta: ${error?.message ?? "sin usuario"}` }, 500);
    cuenta = data.user.id;
    invitado = true;
  }

  const periodo = String(b.periodo ?? "mensual");
  const extras = (b.extras ?? {}) as Record<string, number>;
  const { data, error } = await admin.rpc("onetech_alta", {
    p_ref: ref, p_nombre: negocio, p_cuenta: cuenta, p_dueno: c.nombre ?? null, p_plan: nivel,
    p_hasta: FECHA.test(String(b.hasta ?? "")) ? `${b.hasta}T23:59:59-04:00` : null,
    p_meses: periodo === "anual" ? 12 : 1, p_movil: Number(extras.movil ?? 0) > 0,
    p_nota: `Venta en Onetech (${periodo}). Ref. PayPal ${ref}${Number(extras.lector ?? 0) > 0 ? ` · ${extras.lector} lector(es) adicional(es)` : ""}`,
    p_monto: Number(b.montoUsd ?? 0) || null,
  });
  if (error || !data) return responder({ error: error?.message ?? "No se pudo activar" }, 500);
  const r = data as { slug: string; nuevo: boolean; ya: boolean };
  const enlace = `${sitio() || "https://prezcio.app"}/n/${r.slug}`;
  return responder({
    entrega: {
      tipo: "invitacion", valor: enlace,
      mensaje: r.ya ? "Esta compra ya estaba activada."
        : invitado ? `Te enviamos un correo a ${correo}: abre el enlace, elige tu clave y entra a tu negocio. Luego instala los verificadores desde las descargas.`
        : r.nuevo ? `Entra con tu correo ${correo} y tu clave de siempre: tu negocio ya está activo. Luego instala los verificadores desde las descargas.`
        : `Tu negocio en prueba ya pasó al plan pagado. Entra con tu correo ${correo} como siempre.`,
    },
  }, 201);
}
