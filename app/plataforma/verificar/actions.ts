"use server";

import { createHash, timingSafeEqual } from "node:crypto";
import { supabaseServidor } from "@/lib/supabase/server";
import { supabaseAdmin, problemaClaveSecreta } from "@/lib/supabase/admin";

const MAX_FALLOS = 5;
const BLOQUEO_MIN = 30;
const huella = (t: string) => createHash("sha256").update(t.normalize("NFC")).digest();

/**
 * Registrar otro celular (cambio de teléfono): con la sesión de clave ya abierta y la frase de registro
 * que el dueño guardó en Vercel (PLATAFORMA_FRASE_REGISTRO, Sensitive), se quita la app de autenticación anterior
 * para que la pantalla vuelva a mostrar el QR. 5 intentos fallidos bloquean 30 minutos.
 */
export async function registrarOtroCelular(frase: string): Promise<{ ok: boolean; error?: string }> {
  const secreta = (process.env.PLATAFORMA_FRASE_REGISTRO ?? "").trim();
  if (!secreta) return { ok: false, error: "La frase de registro no está configurada. Agrégala en Vercel como PLATAFORMA_FRASE_REGISTRO." };
  { const p = problemaClaveSecreta(); if (p) return { ok: false, error: p }; }

  const supabase = await supabaseServidor();
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) return { ok: false, error: "Vuelve a entrar con tu correo y tu clave." };
  const { data: miembro } = await supabase.rpc("plataforma_miembro");
  if (!miembro) return { ok: false, error: "Esta cuenta no es de la Plataforma de Prezcio." };

  const admin = supabaseAdmin();
  const { data: u } = await admin.auth.admin.getUserById(auth.user.id);
  const meta = (u.user?.app_metadata ?? {}) as Record<string, unknown>;
  const fallos = Number(meta.frase_fallos ?? 0), desde = Number(meta.frase_bloqueo ?? 0);
  if (fallos >= MAX_FALLOS && Date.now() - desde < BLOQUEO_MIN * 60_000) {
    return { ok: false, error: `Demasiados intentos. Espera ${BLOQUEO_MIN} minutos.` };
  }

  await new Promise((r) => setTimeout(r, 800)); // frena los intentos seguidos
  if (!timingSafeEqual(huella(frase.trim()), huella(secreta))) {
    const n = fallos >= MAX_FALLOS ? 1 : fallos + 1;
    await admin.auth.admin.updateUserById(auth.user.id, { app_metadata: { ...meta, frase_fallos: n, frase_bloqueo: Date.now() } });
    return { ok: false, error: n >= MAX_FALLOS ? `Frase incorrecta. Bloqueado ${BLOQUEO_MIN} minutos.` : `Frase incorrecta. Te quedan ${MAX_FALLOS - n} intentos.` };
  }

  const { data: f, error } = await admin.auth.admin.mfa.listFactors({ userId: auth.user.id });
  if (error) return { ok: false, error: "No se pudo revisar la verificación: " + error.message };
  for (const x of f?.factors ?? []) {
    const { error: e } = await admin.auth.admin.mfa.deleteFactor({ id: x.id, userId: auth.user.id });
    if (e) return { ok: false, error: "No se pudo quitar el celular anterior: " + e.message };
  }
  await admin.auth.admin.updateUserById(auth.user.id, { app_metadata: { ...meta, frase_fallos: 0, frase_bloqueo: 0 } });
  return { ok: true };
}
