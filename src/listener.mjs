// Listener: recebe mensagens, grava no SQLite e baixa a mídia. Não marca "online" e não lê (sem visto azul).
// Só envia o que estiver na fila "outbox", que é preenchida exclusivamente por "wa enviar" (comando explícito do usuário).
import makeWASocket, * as B from '@whiskeysockets/baileys';
import { versaoWhatsApp } from './conector/versao.mjs';
import pino from 'pino';
import { writeFileSync, appendFileSync, mkdirSync, unlinkSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PATHS, MAX_MIDIA_MB, garantirPastas, pidDeOutroBoot } from './config.mjs';
import { abrirDb, normEtiqueta } from './armazenamento/db.mjs';
import { lerAusencia, deveResponder, criarRegistro } from './regras/ausencia.mjs';
import { classificar, jidChat, extensao, statusCitado, citadoTexto } from './conector/mensagens.mjs';
import { avaliarItem, planoEnvio } from './canais/fila.mjs';
import { decifrarVoto, opcoesVotadas } from './conector/enquete.mjs';
import { processoVivo } from './sistema.mjs';
import { limparMidia } from './regras/limpeza.mjs';
import { avaliarVigia, novoEstadoVigia, textoVigia } from './regras/vigia.mjs';
import { execFile } from 'node:child_process';
import { LIMITES, avaliarConexao, destinoDoPreso, novoEstadoConexao, textoConexao, urlDoSinal } from './regras/conexao.mjs';
import { lerConfigStatus, verificarStatusDoDia, audienciaDoBanco, AUDIENCIA_PADRAO } from './canais/status.mjs';

const { useMultiFileAuthState, DisconnectReason, downloadMediaMessage, Browsers, jidNormalizedUser } = B;

garantirPastas();
const db = abrirDb();
const logger = pino({ level: 'warn' }, pino.destination({ dest: PATHS.log, sync: false }));
const log = (...a) => logger.warn(a.join(' '));

// ---------- liga/desliga ----------
// Instância única: duas conexões com a mesma sessão se derrubam (erro 440). Se já há um listener vivo, sai.
try {
  const outro = Number(readFileSync(PATHS.pid, 'utf8'));
  if (outro && outro !== process.pid && !pidDeOutroBoot() && processoVivo(outro)) {
    console.error(`Já existe um listener rodando (PID ${outro}); este foi encerrado.`);
    process.exit(0);
  }
} catch {}
writeFileSync(PATHS.pid, String(process.pid));
const sair = (cod = 0) => {
  try { if (readFileSync(PATHS.pid, 'utf8') === String(process.pid)) unlinkSync(PATHS.pid); } catch {}
  process.exit(cod);
};
process.on('SIGTERM', () => sair(0));
// reinício sem precisar de administrador: quem cria <dados>/reiniciar-leitor faz o leitor sair;
// a tarefa agendada (ou o vigia do agente) sobe de novo em ~1 min com o programa atualizado
const ARQ_REINICIAR = join(PATHS.data, 'reiniciar-leitor');
try { unlinkSync(ARQ_REINICIAR); } catch {}
setInterval(() => {
  if (!existsSync(ARQ_REINICIAR)) return;
  try { unlinkSync(ARQ_REINICIAR); } catch {}
  log('reinício pedido (reiniciar-leitor)');
  sair(0);
}, 10_000);
process.on('SIGINT', () => sair(0));
const autoOffMin = Number(process.env.WA_AUTO_OFF_MIN || 0);
const pendentesFila = db.prepare(`SELECT COUNT(*) n FROM outbox WHERE status IN ('pendente','enviando')`);
function agendarAutoOff(ms) {
  setTimeout(() => {
    // não desliga enquanto houver envio programado esperando a hora
    if (pendentesFila.get().n > 0) { log('auto-desligar adiado: há envio na fila'); agendarAutoOff(5 * 60_000); return; }
    log(`auto-desligar após ${autoOffMin} min`); sair(0);
  }, ms);
}
if (autoOffMin > 0) agendarAutoOff(autoOffMin * 60_000);

// ---------- helpers ----------
const num = (v) => (v == null ? 0 : typeof v === 'number' ? v : typeof v.toNumber === 'function' ? v.toNumber() : Number(v));
const seguro = (s) => String(s).replace(/[^\w.-]+/g, '_').slice(0, 60);

const upChat = db.prepare(`INSERT INTO chats (jid, nome, grupo, ultima_ts) VALUES (?, ?, ?, ?)
  ON CONFLICT(jid) DO UPDATE SET nome = COALESCE(excluded.nome, nome), ultima_ts = MAX(ultima_ts, excluded.ultima_ts)`);
const setNome = db.prepare(`UPDATE chats SET nome = ? WHERE jid = ?`);
const getChat = db.prepare(`SELECT nome FROM chats WHERE jid = ?`);
const insMsg = db.prepare(`INSERT OR IGNORE INTO msgs (chat, id, ts, meu, de, tipo, texto, arquivo, mime, dur, status_resp, status_texto) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
const jaTem = db.prepare(`SELECT 1 FROM msgs WHERE chat = ? AND id = ?`);

function desembrulhar(m) {
  if (!m) return null;
  return (B.normalizeMessageContent ? B.normalizeMessageContent(m) : m) || m;
}

let sock;
async function nomeGrupo(jid) {
  const r = getChat.get(jid);
  if (r?.nome) return r.nome;
  try { const g = await sock.groupMetadata(jid); setNome.run(g.subject, jid); return g.subject; } catch { return null; }
}

function guardarContato(ct) {
  const n = ct.name || ct.notify;
  if (n && ct.id && !ct.id.endsWith('@g.us')) { upChat.run(ct.id, n, 0, 0); setNome.run(n, ct.id); }
  if (ct.name && ct.id) db.prepare('UPDATE chats SET salvo = 1 WHERE jid = ?').run(ct.id); // "name" só vem da agenda
}

// ---------- etiquetas (WhatsApp Business) ----------
// LID → número, para casar com os chats gravados (que usam o número quando o protocolo informa).
async function paraNumero(jid) {
  if (!jid?.endsWith('@lid')) return jid;
  try { const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(jid); return pn ? B.jidNormalizedUser(pn) : jid; } catch { return jid; }
}
function guardarEtiqueta(l) {
  if (l.deleted) { db.prepare('DELETE FROM etiquetas WHERE id = ?').run(l.id); db.prepare('DELETE FROM etiqueta_chat WHERE etiqueta = ?').run(l.id); return; }
  db.prepare('INSERT INTO etiquetas (id, nome, cor) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET nome = excluded.nome, cor = excluded.cor').run(l.id, l.name || '', l.color ?? null);
}
async function guardarAssociacao({ type, association: a }) {
  if (!a?.chatId || a.messageId) return; // só etiqueta de conversa
  const chat = await paraNumero(a.chatId);
  if (type === 'add') db.prepare('INSERT OR IGNORE INTO etiqueta_chat (chat, etiqueta) VALUES (?, ?)').run(chat, a.labelId);
  else db.prepare('DELETE FROM etiqueta_chat WHERE chat = ? AND etiqueta = ?').run(chat, a.labelId);
}
// Fila "acoes": pôr/tirar etiqueta pelo nome (cria a etiqueta se ela ainda não existir).
let processandoAcoes = false;
async function processarAcoes() {
  if (!conectado || processandoAcoes) return;
  processandoAcoes = true;
  try { await rodarAcoes(); } finally { processandoAcoes = false; }
}
async function rodarAcoes() {
  for (const ac of db.prepare("SELECT * FROM acoes WHERE status = 'pendente' ORDER BY id LIMIT 5").all()) {
    try {
      if (ac.tipo === 'status') { // "wa status-postar": status avulso (por padrão só para o próprio número)
        // reserva antes de enviar: o envio pode passar do intervalo de 5 s e o mesmo pedido nunca pode sair duas vezes
        if (db.prepare("UPDATE acoes SET status = 'enviando' WHERE id = ? AND status = 'pendente'").run(ac.id).changes !== 1) continue;
        await postarStatusManual(JSON.parse(ac.valor));
        db.prepare("UPDATE acoes SET status = 'feita' WHERE id = ?").run(ac.id);
        log(`ação #${ac.id} status postado`);
        continue;
      }
      if (ac.tipo === 'grupo') { // "wa grupo-criar": cria o grupo, adiciona os membros e põe a foto
        if (db.prepare("UPDATE acoes SET status = 'enviando' WHERE id = ? AND status = 'pendente'").run(ac.id).changes !== 1) continue;
        const v = JSON.parse(ac.valor);
        const achados = await sock.onWhatsApp(...v.membros.map((n) => `${n}@s.whatsapp.net`));
        const jids = (achados || []).filter((r) => r.exists).map((r) => r.jid);
        if (jids.length !== v.membros.length) throw new Error(`só ${jids.length} de ${v.membros.length} número(s) têm WhatsApp`);
        const g = await sock.groupCreate(v.nome, jids);
        upChat.run(g.id, v.nome, 1, Math.floor(Date.now() / 1000));
        db.prepare("UPDATE acoes SET chat = ? WHERE id = ?").run(g.id, ac.id); // devolve o endereço do grupo ao comando
        if (v.foto) { try { await sock.updateProfilePicture(g.id, { url: v.foto }); } catch (e) { log(`ação #${ac.id}: grupo criado, mas a foto falhou: ${e.message}`); } }
        db.prepare("UPDATE acoes SET status = 'feita' WHERE id = ?").run(ac.id);
        log(`ação #${ac.id} grupo "${v.nome}" criado (${g.id})`);
        continue;
      }
      if (ac.tipo === 'grupo+') { // "wa grupo-adicionar": põe mais gente num grupo que já existe
        if (db.prepare("UPDATE acoes SET status = 'enviando' WHERE id = ? AND status = 'pendente'").run(ac.id).changes !== 1) continue;
        const v = JSON.parse(ac.valor);
        const achados = await sock.onWhatsApp(...v.membros.map((n) => `${n}@s.whatsapp.net`));
        const jids = (achados || []).filter((r) => r.exists).map((r) => r.jid);
        if (jids.length !== v.membros.length) throw new Error(`só ${jids.length} de ${v.membros.length} número(s) têm WhatsApp`);
        const rs = await sock.groupParticipantsUpdate(ac.chat, jids, 'add');
        const ruim = (rs || []).filter((r) => String(r.status) !== '200');
        if (ruim.length) throw new Error(`o WhatsApp não adicionou ${ruim.map((r) => `${r.jid} (${r.status})`).join(', ')}`);
        db.prepare("UPDATE acoes SET status = 'feita' WHERE id = ?").run(ac.id);
        log(`ação #${ac.id} ${jids.length} pessoa(s) adicionada(s) em ${ac.chat}`);
        continue;
      }
      let et = db.prepare('SELECT * FROM etiquetas').all().find((e) => normEtiqueta(e.nome) === normEtiqueta(ac.valor));
      if (ac.tipo === 'etiqueta+') {
        if (!et) {
          const id = String(Math.max(0, ...db.prepare('SELECT id FROM etiquetas').all().map((r) => Number(r.id) || 0)) + 1);
          await sock.addLabel('', { id, name: ac.valor, color: id % 20, deleted: false });
          guardarEtiqueta({ id, name: ac.valor, color: id % 20 });
          et = { id };
        }
        await sock.addChatLabel(ac.chat, et.id);
        db.prepare('INSERT OR IGNORE INTO etiqueta_chat (chat, etiqueta) VALUES (?, ?)').run(ac.chat, et.id);
      } else if (ac.tipo === 'etiqueta-' && et) {
        await sock.removeChatLabel(ac.chat, et.id);
        db.prepare('DELETE FROM etiqueta_chat WHERE chat = ? AND etiqueta = ?').run(ac.chat, et.id);
      }
      db.prepare("UPDATE acoes SET status = 'feita' WHERE id = ?").run(ac.id);
      log(`ação #${ac.id} ${ac.tipo} "${ac.valor}" ${ac.chat}`);
    } catch (e) { db.prepare("UPDATE acoes SET status = 'falhou', erro = ? WHERE id = ?").run(e.message, ac.id); log(`ação #${ac.id} falhou: ${e.message}`); }
  }
}
setInterval(() => processarAcoes().catch((e) => log('erro nas ações', e.message)), 5000);

// ---------- vigia do agente (Dante) ----------
// O agente regrava agente.pid a cada ciclo. Se o sinal de vida para (agente caído ou travado), o dono recebe aviso no WhatsApp,
// e outro quando ele volta. O leitor é um processo separado, por isso consegue avisar mesmo com o agente fora do ar.
const vigiaEstado = novoEstadoVigia();
let vigiaUltimoTick = Date.now();
let vigiaCarencia = Date.now() + 6 * 60_000; // logo após ligar (ou acordar o PC) o agente ainda não teve tempo de dar sinal
async function vigiarAgente() {
  const agora = Date.now();
  if (agora - vigiaUltimoTick > 3 * 60_000) vigiaCarencia = agora + 6 * 60_000; // PC dormiu: nada vale até todo mundo reacordar
  vigiaUltimoTick = agora;
  if (!conectado || agora < vigiaCarencia) return;
  let cfg;
  try { cfg = JSON.parse(readFileSync(join(PATHS.data, 'agente.json'), 'utf8')); } catch { return; }
  if (!cfg?.ativo || !/^\d{10,15}$/.test(String(cfg.davi || ''))) return;
  let batida = 0;
  try { batida = statSync(join(PATHS.data, 'agente.pid')).mtimeMs; } catch { return; }
  const r = avaliarVigia(vigiaEstado, { agoraMs: agora, batidaMs: batida });
  if (!r) return;
  await sock.sendMessage(`${cfg.davi}@s.whatsapp.net`, { text: textoVigia(cfg.nome || 'O agente', r) });
  log(`vigia do agente: ${r.acao} (${r.min} min)`);
}
setInterval(() => vigiarAgente().catch((e) => log('erro na vigia do agente', e.message)), 60_000);

async function salvar(msg, { baixar }) {
  const key = msg.key;
  if (!key?.remoteJid || key.remoteJid === 'status@broadcast' || key.remoteJid.endsWith('@newsletter')) return;
  const jid = jidChat(key);
  const grupo = jid.endsWith('@g.us') ? 1 : 0;
  const ts = num(msg.messageTimestamp) || Math.floor(Date.now() / 1000);
  const conteudo = desembrulhar(msg.message);
  const c = conteudo && classificar(conteudo);
  if (!c) return;
  if (jaTem.get(jid, key.id)) return;

  const nome = grupo ? await nomeGrupo(jid) : (!key.fromMe && msg.pushName ? msg.pushName : null);
  upChat.run(jid, nome, grupo, ts);

  let arquivo = null;
  const mime = c.media?.mimetype || null;
  if (c.media && baixar) {
    const bytes = num(c.media.fileLength);
    if (bytes && bytes > MAX_MIDIA_MB * 1024 * 1024) {
      log(`mídia ${key.id} ignorada (${Math.round(bytes / 1048576)} MB > ${MAX_MIDIA_MB} MB)`);
    } else {
      try {
        const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
        const pasta = join(PATHS.midia, seguro(jid));
        mkdirSync(pasta, { recursive: true });
        arquivo = join(pasta, `${ts}_${seguro(key.id)}.${extensao(mime)}`);
        writeFileSync(arquivo, buf);
      } catch (e) { log(`falha ao baixar mídia ${key.id}: ${e.message}`); }
    }
  }
  const de = key.fromMe ? 'eu' : (msg.pushName || key.participantAlt || key.participant || jid);
  const citado = statusCitado(conteudo);
  const status = citado !== null ? 1 : 0;
  insMsg.run(jid, key.id, ts, key.fromMe ? 1 : 0, de, c.tipo, c.texto ?? null, arquivo, mime, c.dur ? num(c.dur) : null, status, citado);
  const resp = key.fromMe ? null : citadoTexto(conteudo);
  if (resp) db.prepare('UPDATE msgs SET citado_msg = ? WHERE chat = ? AND id = ?').run(resp, jid, key.id);
  return { jid, grupo, ts, meu: !!key.fromMe, nome: nome || msg.pushName || null, status };
}

// ---------- mensagem de ausência (só mensagens ao vivo, 1 aviso por chat por período) ----------
const registrarAusencia = criarRegistro(db);
function verificarAusencia(nova) {
  const a = lerAusencia();
  const meuNumero = (sock?.user?.id || '').split(':')[0].split('@')[0];
  if (nova.status) return; // reação/resposta a um status nosso não é atendimento
  if (!deveResponder(a, { ...nova, meuNumero })) return;
  // conversa com a etiqueta pessoal ou alguma de "etiquetasIgnorar" não recebe o aviso
  const fora = [a.etiquetaPessoal || 'Pessoal', ...(a.etiquetasIgnorar || [])].map(normEtiqueta);
  const pessoal = db.prepare('SELECT e.nome FROM etiqueta_chat ec JOIN etiquetas e ON e.id = ec.etiqueta WHERE ec.chat = ?').all(nova.jid)
    .some((e) => fora.includes(normEtiqueta(e.nome)));
  if (pessoal) return;
  const r = registrarAusencia(a, nova.jid, nova.nome);
  log(`ausência: ${nova.jid} -> ${r}`);
}

// ---------- envio (fila "outbox", preenchida só por "wa enviar", comando explícito do usuário) ----------
const ATRASO_MAX_S = Number(process.env.WA_ATRASO_MAX_MIN || 30) * 60; // envio programado vencido há mais que isso NÃO sai
const venceu = db.prepare(`SELECT * FROM outbox WHERE status = 'pendente' AND enviar_em <= ? ORDER BY enviar_em, id LIMIT 5`);
const marcar = db.prepare(`UPDATE outbox SET status = ?, enviado_em = ?, erro = ? WHERE id = ?`);
const travar = db.prepare(`UPDATE outbox SET status = 'enviando' WHERE id = ? AND status = 'pendente'`);
let conectado = false;
let enviando = false;
let enviandoDesde = 0;

// ---------- digitando ----------
// Assinar a presença de um contato não deixa o número "online" (o celular continua com as notificações);
// o WhatsApp passa a avisar quando ele está digitando ("composing"), gravando ("recording") ou parou ("available").
const insPresenca = db.prepare('INSERT OR REPLACE INTO presenca (chat, estado, ts) VALUES (?, ?, ?)');
const assinados = new Map();
function assinarPresenca(jid) {
  if (!sock || !conectado || jid.endsWith('@g.us') || Date.now() - (assinados.get(jid) || 0) < 3_600_000) return;
  assinados.set(jid, Date.now());
  sock.presenceSubscribe(jid).catch((e) => log(`presença ${jid}: ${e.message}`));
}
async function guardarPresenca({ id, presences }) {
  if (!id || id.endsWith('@g.us')) return;
  let chat = id;
  if (chat.endsWith('@lid')) { try { chat = (await sock.signalRepository?.lidMapping?.getPNForLID?.(chat)) || chat; } catch {} }
  chat = jidNormalizedUser(chat);
  for (const p of Object.values(presences || {})) insPresenca.run(chat, p.lastKnownPresence || '', Math.floor(Date.now() / 1000));
}

const insEnquete = db.prepare('INSERT OR REPLACE INTO enquetes (id, chat, ts, nome, opcoes, segredo) VALUES (?, ?, ?, ?, ?, ?)');
async function enviarItem(it) {
  for (const conteudo of planoEnvio(it)) {
    const r = await sock.sendMessage(it.chat, conteudo);
    // enquete: guarda o segredo para decifrar os votos que chegarem
    const segredo = r?.message?.messageContextInfo?.messageSecret;
    if (conteudo.poll && r?.key?.id && segredo) insEnquete.run(r.key.id, it.chat, Math.floor(Date.now() / 1000), conteudo.poll.name, JSON.stringify(conteudo.poll.values), Buffer.from(segredo).toString('base64'));
  }
}

// voto numa enquete nossa: decifra e grava como mensagem "voto" (texto = opção escolhida) para o agente ler
function salvarVoto(msg, pu) {
  const enq = db.prepare('SELECT * FROM enquetes WHERE id = ?').get(pu.pollCreationMessageKey?.id);
  if (!enq || msg.key.fromMe) return false;
  const eu = sock?.user || {};
  const k = msg.key;
  const voto = decifrarVoto(pu.vote, { idEnquete: enq.id, segredo: enq.segredo,
    criadores: [eu.id && jidNormalizedUser(eu.id), eu.lid && jidNormalizedUser(eu.lid)],
    eleitores: [k.participant, k.participantAlt, k.remoteJid, k.remoteJidAlt].map((j) => j && jidNormalizedUser(j)) });
  if (!voto) { log(`voto na enquete ${enq.id} não decifrado`); return true; }
  const [opcao] = opcoesVotadas(voto.selectedOptions, JSON.parse(enq.opcoes));
  if (!opcao) return true; // voto retirado
  const ts = num(msg.messageTimestamp) || Math.floor(Date.now() / 1000);
  upChat.run(enq.chat, msg.pushName || null, 0, ts);
  insMsg.run(enq.chat, k.id, ts, 0, msg.pushName || enq.chat, 'voto', opcao, null, null, null, 0, null);
  log(`voto ${enq.chat}: ${opcao}`);
  return true;
}

async function processarFila() {
  if (!conectado || enviando) return;
  enviando = true;
  try {
    const agora = Math.floor(Date.now() / 1000);
    for (const it of venceu.all(agora)) {
      const av = avaliarItem(it, agora, ATRASO_MAX_S);
      if (av.acao === 'atrasada') { marcar.run('atrasada', null, av.erro, it.id); continue; }
      if (travar.run(it.id).changes !== 1) continue;
      enviandoDesde = Date.now();
      try { await enviarItem(it); marcar.run('enviada', Math.floor(Date.now() / 1000), null, it.id); log(`enviado #${it.id}`); }
      catch (e) { marcar.run('falhou', null, e.message, it.id); log(`falha ao enviar #${it.id}: ${e.message}`); }
    }
  } finally { enviando = false; enviandoDesde = 0; }
}
setInterval(() => processarFila().catch((e) => log('erro na fila', e.message)), 5000);

// ---------- status do WhatsApp (brief do dia) ----------
// Só age com <dados>\status.json ativo (ver src/canais/status.mjs). Um status por dia, dentro da janela configurada.
const meuJid = () => (sock?.user?.id ? jidNormalizedUser(sock.user.id) : null);
const meuLid = () => (sock?.user?.lid ? jidNormalizedUser(sock.user.lid) : null);
const enviarStatus = async (buf, legenda, jids, extra = {}, video = false) => {
  const conteudo = video ? { video: buf, caption: legenda, mimetype: 'video/mp4' } : { image: buf, caption: legenda };
  const r = await sock.sendMessage('status@broadcast', conteudo, { statusJidList: jids, ...extra });
  log(`status entregue ao servidor do WhatsApp (id ${r?.key?.id}, ${jids.length} conta(s)${extra.additionalAttributes ? ', ' + JSON.stringify(extra.additionalAttributes) : ''})`);
  return r;
};
// Variantes de teste (sempre só para o próprio número): formato da lista de contas e modo de endereçamento do status.
const VARIANTES_STATUS = {
  B: () => [[meuJid()], { additionalAttributes: { addressing_mode: 'pn' } }],
  C: () => [[meuLid()], {}],
  D: () => [[meuJid(), meuLid()], {}],
  E: () => [[meuJid(), meuLid()], { additionalAttributes: { addressing_mode: 'pn' } }],
};
async function postarStatusManual({ arquivo, legenda, todos, variante, para }) {
  const buf = readFileSync(arquivo);
  const video = /\.mp4$/i.test(arquivo); // status em vídeo (até 60 s); o resto segue como imagem
  if (para?.length) { // teste: o próprio número + contas escolhidas (wa status-postar <arq> --para 55119...)
    if (!para.every((n) => /^\d{10,15}$/.test(n))) throw new Error('--para: use só números com DDI, ex.: 5511999999999');
    return enviarStatus(buf, legenda || 'TESTE P', [meuJid(), ...para.map((n) => `${n}@s.whatsapp.net`)], {}, video);
  }
  if (variante) {
    const v = VARIANTES_STATUS[variante];
    if (!v) throw new Error(`variante desconhecida: ${variante}`);
    const [jids, extra] = v();
    if (jids.some((j) => !j)) throw new Error('o leitor não conhece o próprio LID/número (ainda conectando?)');
    return enviarStatus(buf, `TESTE ${variante}`, jids, extra);
  }
  const jids = todos ? audienciaDoBanco(db, lerConfigStatus() || AUDIENCIA_PADRAO, meuJid()) : [meuJid()];
  await enviarStatus(buf, legenda || undefined, jids, {}, video);
}
let conferindoStatus = false;
async function conferirStatus() {
  if (!conectado || conferindoStatus) return;
  const cfg = lerConfigStatus();
  if (!cfg) return;
  conferindoStatus = true;
  try { await verificarStatusDoDia({ db, cfg, meuJid: meuJid(), log, enviar: enviarStatus }); }
  finally { conferindoStatus = false; }
}
setInterval(() => conferirStatus().catch((e) => log('erro no status', e.message)), 60_000);

// ---------- proteção contra queda (src/regras/conexao.mjs, proteção contra queda) ----------
// Só liga com WA_CONEXAO_VIGIA=1. Reiniciar = sair com erro: o Docker (restart: unless-stopped) sobe de novo.
const VIGIA_CONEXAO = process.env.WA_CONEXAO_VIGIA === '1';
const ARQ_CONEXAO = join(PATHS.data, 'conexao.json');
const NOME_AVISO = process.env.WA_ALERTA_NOME || 'WhatsApp';
const limites = { ...LIMITES };
for (const [chave, env] of [['presoMin', 'WA_PRESO_MIN'], ['desconectadoMin', 'WA_DESCONECTADO_MIN'], ['silencioMin', 'WA_SILENCIO_MIN'], ['carenciaMin', 'WA_CARENCIA_MIN']]) {
  if (Number(process.env[env]) > 0) limites[chave] = Number(process.env[env]);
}
let guardado = {};
try { guardado = JSON.parse(readFileSync(ARQ_CONEXAO, 'utf8')); } catch {}
const estadoConexao = { ...novoEstadoConexao(), ...guardado.estado };
let ultimoRecebido = guardado.ultimoRecebido || Date.now();
let deslogadoAvisadoEm = guardado.deslogadoAvisadoEm || 0;
let desconectadoDesde = Date.now();
let ultimoErroConexao = guardado.ultimoErro || null;
let ultimoSinal = 0;
const guardarConexao = () => {
  try { writeFileSync(ARQ_CONEXAO, JSON.stringify({ estado: estadoConexao, ultimoRecebido, deslogadoAvisadoEm, ultimoErro: ultimoErroConexao, conectado, verificadoEm: Date.now() })); }
  catch (e) { log('não consegui gravar conexao.json', e.message); }
};
// O aviso fica sempre em alertas.log; sai também por webhook (e-mail ou n8n, funciona com o WhatsApp fora) e por
// WhatsApp quando há conexão. Endereço e números só por variável de ambiente.
async function alertar(texto) {
  log(`alerta de conexão: ${texto}`);
  try { appendFileSync(join(PATHS.data, 'alertas.log'), `${new Date().toISOString()} ${texto}\n`); } catch {}
  const url = process.env.WA_ALERTA_WEBHOOK;
  if (url) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ texto }), signal: AbortSignal.timeout(10_000) });
      if (!r.ok) log(`alerta por webhook falhou: ${r.status}`);
    } catch (e) { log('alerta por webhook falhou', e.message); }
  }
  // no Windows, uma janela na tela do computador (vale mesmo com o WhatsApp fora)
  if (process.platform === 'win32') {
    try { execFile('msg', ['*', '/TIME:3600', texto], { windowsHide: true }, (e) => { if (e) log('alerta na tela falhou', e.message); }); }
    catch (e) { log('alerta na tela falhou', e.message); }
  }
  if (conectado) {
    let numeros = process.env.WA_ALERTA_NUMEROS || '';
    if (!numeros) { try { numeros = String(JSON.parse(readFileSync(join(PATHS.data, 'agente.json'), 'utf8')).davi || ''); } catch {} }
    for (const n of numeros.split(',').map((x) => x.replace(/\D/g, '')).filter(Boolean)) {
      try { await sock.sendMessage(`${n}@s.whatsapp.net`, { text: texto }); } catch (e) { log('alerta por WhatsApp falhou', e.message); }
    }
  }
}
// Quem estava em "enviando" quando o leitor parou: confere na conversa; nunca reenvia sozinho.
function resolverPresos() {
  const apareceu = db.prepare("SELECT 1 FROM msgs WHERE chat = ? AND meu = 1 AND ts >= ? AND TRIM(COALESCE(texto, '')) = TRIM(?) LIMIT 1");
  for (const it of db.prepare("SELECT id, chat, texto, criado FROM outbox WHERE status = 'enviando'").all()) {
    const d = destinoDoPreso(Boolean(it.texto && apareceu.get(it.chat, it.criado - 60, it.texto)));
    marcar.run(d.status, d.status === 'enviada' ? Math.floor(Date.now() / 1000) : null, d.erro, it.id);
    log(`envio #${it.id} estava preso: ${d.status}`);
  }
}
let vigiandoConexao = false;
async function vigiarConexao() {
  if (vigiandoConexao) return;
  vigiandoConexao = true;
  try {
    const r = avaliarConexao(estadoConexao, { agoraMs: Date.now(), conectado, desconectadoDesdeMs: desconectadoDesde, enviandoDesdeMs: enviandoDesde, ultimoRecebidoMs: ultimoRecebido }, limites);
    guardarConexao();
    if (r.aviso) await alertar(textoConexao(NOME_AVISO, { ...r, erro: r.aviso === 'voltou' ? null : ultimoErroConexao }));
    const sinal = urlDoSinal(process.env.WA_PING_URL, { conectado, motivo: r.motivo });
    if (sinal && Date.now() - ultimoSinal >= 300_000) {
      ultimoSinal = Date.now();
      try { await fetch(sinal, { signal: AbortSignal.timeout(10_000) }); } catch (e) { log('sinal ao vigia externo falhou', e.message); }
    }
    if (r.reiniciar) { log(`proteção de conexão: reiniciando (${r.motivo})`); setTimeout(() => sair(1), 500); }
  } finally { vigiandoConexao = false; }
}
if (VIGIA_CONEXAO) {
  resolverPresos();
  setInterval(() => vigiarConexao().catch((e) => log('erro na proteção de conexão', e.message)), 30_000);
}

// ---------- conexão ----------
let tentativas = 0;
async function conectar() {
  const { state, saveCreds } = await useMultiFileAuthState(PATHS.auth);
  const version = await versaoWhatsApp(B);
  sock = makeWASocket({
    version, auth: state, logger,
    browser: Browsers.windows('Chrome'),
    markOnlineOnConnect: false,   // o celular continua recebendo as notificações
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
  });
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      tentativas = 0; conectado = true; desconectadoDesde = 0; log('conectado');
      // Primeira vez com etiquetas (ou arquivo "resync-etiquetas"): baixa do zero as coleções onde ficam
      // etiquetas e contatos da agenda. Sem a versão salva, o WhatsApp manda o retrato completo (snapshot).
      const ARQ_RESYNC = join(PATHS.data, 'resync-etiquetas');
      if (!db.prepare('SELECT 1 FROM etiquetas LIMIT 1').get() || existsSync(ARQ_RESYNC)) {
        setTimeout(async () => {
          try {
            try { unlinkSync(ARQ_RESYNC); } catch {}
            const cols = ['regular', 'critical_unblock_low'];
            await state.keys.set({ 'app-state-sync-version': Object.fromEntries(cols.map((c) => [c, null])) });
            await sock.resyncAppState(cols, false);
            log(`etiquetas sincronizadas: ${db.prepare('SELECT COUNT(*) n FROM etiquetas').get().n}`);
          } catch (e) { log('falha ao sincronizar etiquetas', e.message); }
        }, 15_000);
      }
    }
    if (connection === 'close') {
      conectado = false;
      desconectadoDesde ||= Date.now();
      const cod = lastDisconnect?.error?.output?.statusCode;
      ultimoErroConexao = cod || null;
      if (cod === DisconnectReason.loggedOut) {
        log('sessão desconectada pelo celular. Rode "wa parear" de novo.');
        // avisa na hora, no máximo uma vez por hora (o Docker reinicia o leitor em seguida)
        if (VIGIA_CONEXAO && Date.now() - deslogadoAvisadoEm >= 3_600_000) {
          deslogadoAvisadoEm = Date.now(); guardarConexao();
          alertar(textoConexao(NOME_AVISO, { aviso: 'caiu', motivo: 'deslogado', min: 0 })).finally(() => sair(1));
        } else sair(1);
        return;
      }
      const espera = Math.min(60, 2 ** Math.min(tentativas++, 6));
      log(`conexão caiu (${cod}); tentando em ${espera}s`);
      setTimeout(() => conectar().catch((e) => log('erro ao reconectar', e.message)), espera * 1000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // Só conta como "recebido" o que veio de outra pessoa. O eco dos nossos envios também chega aqui, e contá-lo
    // escondeu da proteção, em 07/12/2026, um leitor que enviava normalmente mas não recebia nada havia 16 h.
    if (messages.some((m) => m.key && !m.key.fromMe && m.key.remoteJid !== 'status@broadcast')) ultimoRecebido = Date.now();
    for (const m of messages) {
      try {
        if (m.key?.remoteJid === 'status@broadcast' && m.key.fromMe) log(`status nosso recebido de volta (id ${m.key.id})`); // diagnóstico
        const pu = desembrulhar(m.message)?.pollUpdateMessage;
        if (pu) { salvarVoto(m, pu); continue; }
        const nova = await salvar(m, { baixar: true });
        if (nova && type === 'notify') verificarAusencia(nova);
        if (nova && type === 'notify' && !nova.meu && !nova.grupo) assinarPresenca(nova.jid);
      } catch (e) { log('erro ao salvar', e.message); }
    }
  });

  // Histórico inicial (só texto e metadados; mídia antiga já não está disponível).
  // Histórico pedido de propósito ("pedir-historico.json", sync ON_DEMAND = 6) baixa a mídia também,
  // porque é de mensagens recentes que o leitor perdeu enquanto estava desligado.
  sock.ev.on('messaging-history.set', async ({ messages = [], contacts = [], syncType }) => {
    contacts.forEach(guardarContato);
    const baixar = syncType === 6;
    if (baixar) log(`histórico sob demanda recebido: ${messages.length} mensagem(ns)`);
    for (const m of messages) { try { await salvar(m, { baixar }); } catch {} }
  });
  // confirmações do WhatsApp para os status que postamos (diagnóstico: mostra se o servidor aceitou ou recusou)
  sock.ev.on('messages.update', (ups) => {
    for (const u of ups) if (u.key?.remoteJid === 'status@broadcast' && u.key.fromMe) log(`status ${u.key.id}: ${JSON.stringify(u.update)}`);
  });
  sock.ev.on('message-receipt.update', (rs) => {
    for (const r of rs) if (r.key?.remoteJid === 'status@broadcast' && r.key.fromMe) log(`status ${r.key.id}: recibo ${JSON.stringify(r.receipt)}`);
  });
  sock.ev.on('presence.update', (p) => guardarPresenca(p).catch((e) => log('erro presença', e.message)));
  sock.ev.on('contacts.upsert', (cs) => cs.forEach(guardarContato));
  sock.ev.on('contacts.update', (cs) => cs.forEach((c) => c.name && guardarContato(c)));
  sock.ev.on('labels.edit', (l) => { try { guardarEtiqueta(l); } catch (e) { log('erro etiqueta', e.message); } });
  sock.ev.on('labels.association', (a) => guardarAssociacao(a).catch((e) => log('erro etiqueta/chat', e.message)));
}

// ---------- limpeza automática de mídia (só se configurada: WA_LIMPEZA_DIAS e/ou WA_LIMPEZA_MAX_GB) ----------
// Roda 10 min depois de subir e depois a cada 24 h. Texto e transcrições ficam no banco.
const LIMPEZA_DIAS = Number(process.env.WA_LIMPEZA_DIAS || 0);
const LIMPEZA_MAX_GB = Number(process.env.WA_LIMPEZA_MAX_GB || 0);
if (LIMPEZA_DIAS || LIMPEZA_MAX_GB) {
  const limpar = () => {
    try {
      const r = limparMidia(db, PATHS.midia, { dias: LIMPEZA_DIAS || 36500, maxBytes: LIMPEZA_MAX_GB ? LIMPEZA_MAX_GB * 1024 ** 3 : Infinity });
      log(`limpeza: ${r.apagados} arquivo(s), ${(r.bytes / 1048576).toFixed(1)} MB; restam ${r.restantes}`);
    } catch (e) { log('falha na limpeza', e.message); }
  };
  setTimeout(() => { limpar(); setInterval(limpar, 86_400_000); }, 600_000);
}

// ---------- pedido de histórico (recupera o que chegou com o leitor desligado) ----------
// Gatilho: arquivo "pedir-historico.json" na pasta de dados: {"jid":"55DDDNUMERO@s.whatsapp.net","count":50}.
// Pede ao celular as últimas N mensagens daquele chat (âncora = agora); a resposta cai em 'messaging-history.set'.
const ARQ_PEDIDO = join(PATHS.data, 'pedir-historico.json');
setInterval(async () => {
  if (!conectado || !existsSync(ARQ_PEDIDO)) return;
  try {
    const p = JSON.parse(readFileSync(ARQ_PEDIDO, 'utf8'));
    unlinkSync(ARQ_PEDIDO);
    const count = Math.min(Number(p.count) || 50, 50);
    await sock.fetchMessageHistory(count, { remoteJid: p.jid, id: p.ancoraId || 'ANCORA-AGORA', fromMe: false }, Date.now());
    log(`histórico pedido ao celular: ${p.jid} (${count})`);
  } catch (e) { log('falha ao pedir histórico', e.message); try { unlinkSync(ARQ_PEDIDO); } catch {} }
}, 5000);

conectar().catch((e) => { log('falha fatal', e.stack || e.message); sair(1); });
