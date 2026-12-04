import "server-only";

import nodemailer from "nodemailer";

import { ativo, configGeral, type Valores } from "@/lib/config";
import { db } from "@/lib/db";

export class EmailIndisponivel extends Error {}

type Mensagem = { de: string; para: string; assunto: string; html: string };

async function viaResend(v: Valores, m: Mensagem) {
  if (!v.apiKey) throw new EmailIndisponivel("Resend sem API key (Conexões → E-mail).");
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${v.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ from: m.de, to: [m.para], subject: m.assunto, html: m.html }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`Resend respondeu ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
}

async function viaSmtp(v: Valores, m: Mensagem) {
  const host = String(v.host || "").trim();
  if (!host) throw new EmailIndisponivel("SMTP sem servidor (Conexões → E-mail).");
  const porta = Number(v.porta) || 587;
  const usuario = String(v.usuario || "").trim();
  const t = nodemailer.createTransport({
    host,
    port: porta,
    // 465 é SSL desde o início; nas outras portas o nodemailer sobe para TLS (STARTTLS) quando o servidor oferece.
    secure: porta === 465,
    auth: usuario ? { user: usuario, pass: String(v.senha || "") } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  try {
    await t.sendMail({ from: m.de, to: m.para, subject: m.assunto, html: m.html });
  } catch (e) {
    throw new Error(`SMTP ${host}:${porta} recusou: ${e instanceof Error ? e.message : e}`);
  } finally {
    t.close();
  }
}

export async function enviarEmail(para: string, assunto: string, html: string) {
  const r = await ativo("email");
  if (!r) throw new EmailIndisponivel("E-mail não configurado (Conexões → E-mail).");
  const { nomeSistema } = await configGeral();
  const corpo = `<div style="font:15px/1.6 -apple-system,Segoe UI,sans-serif;color:#151515;max-width:520px">${html}<p style="color:#777;font-size:13px;margin-top:32px">${nomeSistema}</p></div>`;
  if (r.id === "smtp") {
    const de = String(r.valores.remetente || "").trim() || (r.valores.usuario ? `${nomeSistema} <${String(r.valores.usuario).trim()}>` : "");
    if (!de) throw new EmailIndisponivel("SMTP sem usuário e sem remetente salvos. Em Conexões → E-mail → SMTP, preencha e clique em \"Salvar e testar\" (o \"Só testar\" não salva).");
    return viaSmtp(r.valores, { de, para, assunto, html: corpo });
  }
  return viaResend(r.valores, { de: String(r.valores.remetente || `${nomeSistema} <onboarding@resend.dev>`), para, assunto, html: corpo });
}

/** Aviso para todos os usuários do painel (pagamento recebido etc.). */
export async function enviarEmailAdmin(assunto: string, html: string) {
  const usuarios = await db.usuario.findMany({ select: { email: true } });
  for (const u of usuarios) await enviarEmail(u.email, assunto, html);
}
