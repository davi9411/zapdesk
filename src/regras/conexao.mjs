// Proteção contra queda do WhatsApp (proteção contra queda). Regras puras: o leitor mede e executa.
// "Ligado" não basta: em 27/11/2026 o leitor ficou 2 dias aparentemente conectado sem receber nada.
export const LIMITES = {
  presoMin: 3,        // mensagem em "enviando"
  desconectadoMin: 5, // sem conexão
  silencioMin: 60,    // sem receber mensagem de ninguém (o eco dos nossos envios não conta), em horário comercial
  carenciaMin: 10,    // depois de reiniciar, tempo para voltar antes de avisar
  repetirMin: 60,     // novo reinício e lembrete enquanto continuar fora
};

export const novoEstadoConexao = () => ({ motivo: null, desde: 0, reiniciadoEm: 0, avisadoEm: 0 });

// Segunda a sexta, das 8h às 18h de São Paulo (UTC-3, sem horário de verão). Devolve o instante (ms) em que a janela
// de hoje abriu, ou null fora dela.
export function inicioDoExpediente(agoraMs) {
  const sp = new Date(agoraMs - 3 * 3_600_000);
  const dia = sp.getUTCDay();
  const hora = sp.getUTCHours();
  if (dia === 0 || dia === 6 || hora < 8 || hora >= 18) return null;
  return Date.UTC(sp.getUTCFullYear(), sp.getUTCMonth(), sp.getUTCDate(), 11);
}

// m: { agoraMs, conectado, desconectadoDesdeMs, enviandoDesdeMs, ultimoRecebidoMs }
export function problemaDe(m, limites = LIMITES) {
  const passou = (desde, min) => desde > 0 && m.agoraMs - desde >= min * 60_000;
  if (!m.conectado) return passou(m.desconectadoDesdeMs, limites.desconectadoMin) ? 'desconectado' : null;
  if (passou(m.enviandoDesdeMs, limites.presoMin)) return 'preso';
  const abriu = inicioDoExpediente(m.agoraMs);
  // o silêncio só conta dentro do expediente: a noite e o fim de semana não valem
  if (abriu !== null && passou(Math.max(m.ultimoRecebidoMs || 0, abriu), limites.silencioMin)) return 'silencio';
  return null;
}

// estado é alterado aqui. Devolve { reiniciar, aviso: null | 'caiu' | 'lembrete' | 'voltou', motivo, min }
export function avaliarConexao(estado, m, limites = LIMITES) {
  const nada = { reiniciar: false, aviso: null, motivo: estado.motivo, min: 0 };
  const motivo = problemaDe(m, limites);
  const minutos = () => Math.floor((m.agoraMs - estado.desde) / 60_000);
  if (motivo) {
    const desdeReinicio = estado.reiniciadoEm ? m.agoraMs - estado.reiniciadoEm : Infinity;
    if (desdeReinicio >= limites.repetirMin * 60_000) {
      const primeira = !estado.reiniciadoEm;
      if (primeira) estado.desde = m.agoraMs;
      estado.motivo = motivo;
      estado.reiniciadoEm = m.agoraMs;
      if (!primeira) estado.avisadoEm = m.agoraMs;
      return { reiniciar: true, aviso: primeira ? null : 'lembrete', motivo, min: minutos() };
    }
    estado.motivo = motivo;
    if (desdeReinicio >= limites.carenciaMin * 60_000 && !estado.avisadoEm) {
      estado.avisadoEm = m.agoraMs;
      return { reiniciar: false, aviso: 'caiu', motivo, min: minutos() };
    }
    return { ...nada, motivo };
  }
  if (!estado.reiniciadoEm) return nada;
  // Só dá por resolvido com prova: conectado e, no caso do silêncio, algo recebido depois do reinício.
  const voltou = m.conectado && (estado.motivo !== 'silencio' || m.ultimoRecebidoMs > estado.reiniciadoEm);
  if (!voltou) return nada;
  const r = { reiniciar: false, aviso: estado.avisadoEm ? 'voltou' : null, motivo: estado.motivo, min: minutos() };
  Object.assign(estado, novoEstadoConexao());
  return r;
}

const DESCRICAO = {
  desconectado: 'sem conexão com o WhatsApp',
  preso: 'com mensagem presa no envio',
  silencio: 'conectado mas sem receber mensagem nenhuma',
  deslogado: 'desconectado pelo celular (precisa parear de novo)',
};

// Vigia externo (healthchecks.io ou parecido): recebe um sinal enquanto está tudo bem e "/fail" quando há problema.
// Se os sinais param (máquina desligada, sem internet), o próprio serviço avisa por e-mail, sem depender do WhatsApp.
// null = não mandar nada agora (queda curta, ainda dentro do limite).
export function urlDoSinal(base, { conectado, motivo }) {
  if (!base) return null;
  if (motivo) return `${base.replace(/\/+$/, '')}/fail`;
  return conectado ? base : null;
}

export function textoConexao(nome, { aviso, motivo, min, erro }) {
  const codigo = erro ? ` (último erro: ${erro})` : '';
  if (aviso === 'voltou') return `✅ ${nome}: o WhatsApp voltou (problema por cerca de ${min} min). Confira no celular o que chegou nesse intervalo.`;
  if (motivo === 'deslogado') return `🚨 ${nome}: o WhatsApp foi ${DESCRICAO.deslogado}.`;
  // Silêncio que não passa com reinício (07/12/2026): o celular parou de reconhecer o aparelho. Só parear de novo resolve.
  const dica = motivo === 'silencio'
    ? ' Se o celular mostra o último acesso do aparelho parado, remova-o em Dispositivos conectados e pareie de novo (wa parear).'
    : '';
  return `🚨 ${nome}: o leitor está ${DESCRICAO[motivo] || motivo} há cerca de ${min} min e o reinício automático não resolveu${codigo}.${dica}${aviso === 'lembrete' ? ' Continua assim.' : ''}`;
}

// Itens que ficaram em "enviando" quando o leitor parou: só viram "enviada" se a mensagem aparece na conversa.
// Nunca reenvia sozinho: pode ter saído.
export function destinoDoPreso(apareceNaConversa) {
  return apareceNaConversa
    ? { status: 'enviada', erro: null }
    : { status: 'falhou', erro: 'ficou presa em "enviando" e o leitor reiniciou: confira no celular antes de reenviar' };
}
