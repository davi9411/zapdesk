import { test } from 'node:test';
import assert from 'node:assert/strict';
import { avaliarConexao, destinoDoPreso, inicioDoExpediente, novoEstadoConexao, problemaDe, textoConexao, urlDoSinal } from '../src/regras/conexao.mjs';

const sp = (iso) => Date.parse(`${iso}-03:00`);
const MIN = 60_000;
const SEG = sp('2026-11-30T11:00:00'); // segunda-feira
const base = (agoraMs, extra = {}) => ({ agoraMs, conectado: true, desconectadoDesdeMs: 0, enviandoDesdeMs: 0, ultimoRecebidoMs: agoraMs - MIN, ...extra });

test('expediente: seg a sex das 8h às 18h de São Paulo', () => {
  assert.equal(inicioDoExpediente(SEG), sp('2026-11-30T08:00:00'));
  assert.equal(inicioDoExpediente(sp('2026-11-30T07:59:00')), null);
  assert.equal(inicioDoExpediente(sp('2026-11-30T18:00:00')), null);
  assert.equal(inicioDoExpediente(sp('2026-11-28T11:00:00')), null); // sábado
});

test('os três problemas e os limites', () => {
  assert.equal(problemaDe(base(SEG)), null);
  assert.equal(problemaDe(base(SEG, { conectado: false, desconectadoDesdeMs: SEG - 4 * MIN })), null);
  assert.equal(problemaDe(base(SEG, { conectado: false, desconectadoDesdeMs: SEG - 5 * MIN })), 'desconectado');
  assert.equal(problemaDe(base(SEG, { enviandoDesdeMs: SEG - 2 * MIN })), null);
  assert.equal(problemaDe(base(SEG, { enviandoDesdeMs: SEG - 3 * MIN })), 'preso');
  assert.equal(problemaDe(base(SEG, { ultimoRecebidoMs: SEG - 119 * MIN })), null);
  assert.equal(problemaDe(base(SEG, { ultimoRecebidoMs: SEG - 120 * MIN })), 'silencio');
});

test('silêncio da noite não vale: só contam os minutos desde as 8h', () => {
  const sexta = sp('2026-11-27T23:38:00');
  assert.equal(problemaDe(base(sp('2026-11-30T09:59:00'), { ultimoRecebidoMs: sexta })), null);
  assert.equal(problemaDe(base(sp('2026-11-30T10:00:00'), { ultimoRecebidoMs: sexta })), 'silencio');
  assert.equal(problemaDe(base(sp('2026-11-30T10:00:00'), { ultimoRecebidoMs: sexta })), 'silencio');
  assert.equal(problemaDe(base(sp('2026-11-28T15:00:00'), { ultimoRecebidoMs: sexta })), null);
});

test('reinicia uma vez, avisa depois da carência, lembra a cada hora e avisa quando volta', () => {
  const e = novoEstadoConexao();
  const caido = (t) => base(t, { conectado: false, desconectadoDesdeMs: SEG - 5 * MIN });
  assert.deepEqual(avaliarConexao(e, caido(SEG)), { reiniciar: true, aviso: null, motivo: 'desconectado', min: 0 });
  assert.equal(avaliarConexao(e, caido(SEG + 9 * MIN)).aviso, null);
  assert.equal(avaliarConexao(e, caido(SEG + 10 * MIN)).aviso, 'caiu');
  const quieto = avaliarConexao(e, caido(SEG + 30 * MIN));
  assert.equal(quieto.reiniciar, false);
  assert.equal(quieto.aviso, null);
  assert.deepEqual(avaliarConexao(e, caido(SEG + 60 * MIN)), { reiniciar: true, aviso: 'lembrete', motivo: 'desconectado', min: 60 });
  assert.deepEqual(avaliarConexao(e, base(SEG + 70 * MIN)), { reiniciar: false, aviso: 'voltou', motivo: 'desconectado', min: 70 });
  assert.deepEqual(e, novoEstadoConexao());
});

test('voltou antes da carência: não avisa nada', () => {
  const e = novoEstadoConexao();
  assert.equal(avaliarConexao(e, base(SEG, { enviandoDesdeMs: SEG - 3 * MIN })).reiniciar, true);
  assert.equal(avaliarConexao(e, base(SEG + MIN)).aviso, null);
  assert.deepEqual(e, novoEstadoConexao());
});

test('silêncio só se resolve com mensagem recebida depois do reinício', () => {
  const e = novoEstadoConexao();
  const antigo = SEG - 125 * MIN;
  assert.equal(avaliarConexao(e, base(SEG, { ultimoRecebidoMs: antigo })).reiniciar, true);
  assert.equal(avaliarConexao(e, base(SEG + 10 * MIN, { ultimoRecebidoMs: antigo })).aviso, 'caiu');
  assert.equal(avaliarConexao(e, base(SEG + 12 * MIN, { ultimoRecebidoMs: SEG + 11 * MIN })).aviso, 'voltou');
});

test('mensagem presa nunca é reenviada sozinha; textos dos avisos', () => {
  assert.equal(destinoDoPreso(true).status, 'enviada');
  assert.equal(destinoDoPreso(false).status, 'falhou');
  assert.match(textoConexao('WhatsApp da Teca', { aviso: 'caiu', motivo: 'silencio', min: 10 }), /sem receber/);
  assert.match(textoConexao('WhatsApp da Teca', { aviso: 'caiu', motivo: 'silencio', min: 10 }), /pareie de novo/);
  assert.doesNotMatch(textoConexao('X', { aviso: 'caiu', motivo: 'desconectado', min: 10 }), /pareie/);
  assert.match(textoConexao('WhatsApp da Teca', { aviso: 'caiu', motivo: 'deslogado', min: 0 }), /parear/);
});

test('vigia externo: sinal enquanto está bem, "/fail" com problema, nada numa queda curta; erro aparece no aviso', () => {
  assert.equal(urlDoSinal('', { conectado: true, motivo: null }), null);
  assert.equal(urlDoSinal('https://x/abc', { conectado: true, motivo: null }), 'https://x/abc');
  assert.equal(urlDoSinal('https://x/abc/', { conectado: false, motivo: 'desconectado' }), 'https://x/abc/fail');
  assert.equal(urlDoSinal('https://x/abc', { conectado: false, motivo: null }), null);
  assert.match(textoConexao('W', { aviso: 'caiu', motivo: 'desconectado', min: 10, erro: 405 }), /último erro: 405/);
});
