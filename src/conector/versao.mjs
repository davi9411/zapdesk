// Versão do WhatsApp Web que o leitor informa ao conectar. A lista publicada pela Baileys fica para trás e o
// WhatsApp passa a recusar a conexão com o erro 405 (aconteceu em 30/11/2026). Primeiro a versão que o próprio
// web.whatsapp.com serve; a da Baileys só se essa consulta falhar.
export async function versaoWhatsApp(B) {
  for (const consultar of [B.fetchLatestWaWebVersion, B.fetchLatestBaileysVersion]) {
    if (!consultar) continue;
    try {
      const r = await consultar({});
      // isLatest falso = a consulta falhou e veio a versão embutida: tenta a próxima fonte
      if (r?.version && r.isLatest !== false) return r.version;
    } catch {}
  }
  return undefined; // a biblioteca usa a versão embutida
}
