import "server-only";

import { createDecipheriv, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

/**
 * Baixa e abre uma mídia do WhatsApp a partir dos dados que vêm na própria mensagem
 * (url/directPath + mediaKey). Serve para gateways que repassam o evento cru do
 * whatsmeow/Evolution Go sem o arquivo, como o Ementai Zap.
 */

const INFO: Record<string, string> = {
  audio: "WhatsApp Audio Keys",
  imagem: "WhatsApp Image Keys",
  video: "WhatsApp Video Keys",
  documento: "WhatsApp Document Keys",
};

type Campos = Record<string, unknown>;

/** O JSON do whatsmeow usa ora "URL", ora "url"; aceita os dois jeitos. */
function campo(o: Campos, ...nomes: string[]): unknown {
  for (const n of nomes) if (o[n] != null && o[n] !== "") return o[n];
  return undefined;
}

function bytes(v: unknown): Buffer | null {
  if (typeof v === "string" && v) return Buffer.from(v, "base64");
  if (Array.isArray(v)) return Buffer.from(v as number[]);
  return null;
}

export type MidiaWhatsapp = { url?: string; directPath?: string; mediaKey: Buffer; mime: string };

/** Lê os campos da mídia de uma mensagem (audioMessage, imageMessage…). null se faltar a chave. */
export function dadosMidia(m: unknown, mimePadrao = "audio/ogg"): MidiaWhatsapp | null {
  if (!m || typeof m !== "object") return null;
  const o = m as Campos;
  const mediaKey = bytes(campo(o, "mediaKey", "MediaKey", "media_key"));
  const url = campo(o, "URL", "url", "Url");
  const directPath = campo(o, "directPath", "DirectPath", "direct_path");
  if (!mediaKey || mediaKey.length !== 32 || (!url && !directPath)) return null;
  const mime = String(campo(o, "mimetype", "Mimetype", "mimeType") ?? mimePadrao);
  return { url: typeof url === "string" ? url : undefined, directPath: typeof directPath === "string" ? directPath : undefined, mediaKey, mime };
}

export async function baixarMidia(m: MidiaWhatsapp, tipo: keyof typeof INFO = "audio"): Promise<Buffer> {
  const chaves = Buffer.from(hkdfSync("sha256", m.mediaKey, Buffer.alloc(32), INFO[tipo], 112));
  const iv = chaves.subarray(0, 16);
  const cifra = chaves.subarray(16, 48);
  const mac = chaves.subarray(48, 80);

  const enderecos = [m.url, m.directPath ? `https://mmg.whatsapp.net${m.directPath}` : undefined].filter((x): x is string => !!x && x.startsWith("https://"));
  let ultimoErro = "sem endereço";
  for (const endereco of enderecos) {
    let r: Response;
    try {
      r = await fetch(endereco, { signal: AbortSignal.timeout(30_000), cache: "no-store" });
    } catch (e) {
      ultimoErro = e instanceof Error ? e.message : String(e);
      continue;
    }
    if (!r.ok) {
      ultimoErro = `HTTP ${r.status}`;
      continue;
    }
    const enc = Buffer.from(await r.arrayBuffer());
    if (enc.length <= 10) {
      ultimoErro = "arquivo vazio";
      continue;
    }
    const corpo = enc.subarray(0, -10);
    const conferir = createHmac("sha256", mac).update(iv).update(corpo).digest().subarray(0, 10);
    if (!timingSafeEqual(conferir, enc.subarray(-10))) {
      ultimoErro = "assinatura da mídia não confere";
      continue;
    }
    const d = createDecipheriv("aes-256-cbc", cifra, iv);
    return Buffer.concat([d.update(corpo), d.final()]);
  }
  throw new Error(`Mídia do WhatsApp não baixou: ${ultimoErro}`);
}
