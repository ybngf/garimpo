import { createHmac } from "node:crypto";

import { after } from "next/server";

import { integracao } from "@/lib/config";
import { receberMensagem } from "@/lib/conversa";
import { iguais } from "@/lib/cripto";
import { baixarMidia, dadosMidia } from "@/lib/whatsapp/midia";
import { marcaValida } from "@/lib/webhooks";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Assinatura aceita até 5 minutos depois de emitida (o Ementai Zap tenta 3 vezes, com espera curta). */
const JANELA_SEG = 300;

type Info = { ID?: string; Chat?: string; Sender?: string; SenderAlt?: string; RecipientAlt?: string; IsFromMe?: boolean; IsGroup?: boolean; PushName?: string; Timestamp?: string };
type Mensagem = {
  conversation?: string;
  extendedTextMessage?: { text?: string };
  imageMessage?: { caption?: string };
  videoMessage?: { caption?: string };
  documentMessage?: { caption?: string; fileName?: string };
  buttonsResponseMessage?: { selectedDisplayText?: string };
  listResponseMessage?: { title?: string };
  audioMessage?: unknown;
};
type Envelope = { event?: string; instanceId?: string; createdAt?: string; data?: { event?: string; data?: { Info?: Info; Message?: Mensagem }; Info?: Info; Message?: Mensagem } };

/** Só dígitos de um JID de telefone (…@s.whatsapp.net); JIDs anônimos (@lid) não servem para responder. */
function telefoneDe(...jids: (string | undefined)[]): string | null {
  for (const j of jids) {
    if (!j || j.includes("@lid") || j.includes("@g.us") || j.includes("broadcast")) continue;
    const d = j.split("@")[0].split(":")[0].replace(/\D/g, "");
    if (d.length >= 10 && d.length <= 15) return d;
  }
  return null;
}

/**
 * Webhook do Ementai Zap. O envelope é {event, instanceId, createdAt, data}, com o evento do
 * Evolution Go dentro de `data` (a mensagem fica em data.data.Info / data.data.Message).
 */
export async function POST(req: Request) {
  if (!(await marcaValida("ementaizap", new URL(req.url).searchParams.get("t")))) return Response.json({ ok: false }, { status: 401 });
  const bruto = await req.text();

  const v = await integracao("whatsapp", "ementaizap");
  if (v?.webhookSecret) {
    const ts = req.headers.get("x-ementai-timestamp") ?? "";
    const esperado = `sha256=${createHmac("sha256", String(v.webhookSecret)).update(`${ts}.${bruto}`).digest("hex")}`;
    const recente = Math.abs(Date.now() / 1000 - Number(ts)) <= JANELA_SEG;
    if (!recente || !iguais(req.headers.get("x-ementai-signature") ?? "", esperado)) return Response.json({ ok: false }, { status: 401 });
  }

  const e = JSON.parse(bruto || "{}") as Envelope;
  const evento = e.data?.data ?? e.data;
  const info = evento?.Info;
  const msg = evento?.Message;
  // Recibos, presença e reações chegam sem mensagem: não são erro, só não interessam.
  if (!info?.ID || !msg || info.IsGroup) return Response.json({ ok: true });

  const texto =
    msg.conversation ??
    msg.extendedTextMessage?.text ??
    msg.buttonsResponseMessage?.selectedDisplayText ??
    msg.listResponseMessage?.title ??
    msg.imageMessage?.caption ??
    msg.videoMessage?.caption ??
    msg.documentMessage?.caption ??
    (msg.audioMessage ? "[áudio]" : null);
  if (!texto) return Response.json({ ok: true });

  // O outro lado da conversa: quem mandou (recebida) ou para quem foi (enviada pelo celular).
  const telefone = info.IsFromMe ? telefoneDe(info.Chat, info.RecipientAlt) : telefoneDe(info.Sender, info.SenderAlt, info.Chat);
  if (!telefone) return Response.json({ ok: true });

  // O áudio vem cifrado pelo WhatsApp (link + mediaKey), sem o arquivo: o Garimpo baixa e abre.
  const midia = msg.audioMessage ? dadosMidia(msg.audioMessage) : null;
  if (msg.audioMessage && !midia) console.error("[ementaizap] áudio sem mediaKey/URL; campos:", Object.keys(msg.audioMessage as object).join(","));
  const m = {
    id: info.ID,
    destino: telefone,
    telefone,
    deMim: !!info.IsFromMe,
    texto,
    em: info.Timestamp ? new Date(info.Timestamp) : new Date(),
    nome: info.IsFromMe ? null : (info.PushName ?? null),
    audio: midia ? { buscar: () => baixarMidia(midia, "audio"), mime: midia.mime } : null,
  };

  // O Ementai Zap espera a resposta por só 10 s e reenvia depois. Baixar e transcrever áudio
  // (e a IA responder) passa disso, então responde já e processa logo em seguida.
  after(() => receberMensagem(m).catch((err) => console.error("[ementaizap] mensagem não processou:", err instanceof Error ? err.message : err)));
  return Response.json({ ok: true });
}
