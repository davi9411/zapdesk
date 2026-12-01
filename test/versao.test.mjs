import { test } from 'node:test';
import assert from 'node:assert/strict';
import { versaoWhatsApp } from '../src/conector/versao.mjs';

const ok = (v) => async () => ({ version: v, isLatest: true });

test('usa a versão do WhatsApp Web; cai para a da Baileys só se a consulta falhar', async () => {
  assert.deepEqual(await versaoWhatsApp({ fetchLatestWaWebVersion: ok([2, 3000, 9]), fetchLatestBaileysVersion: ok([2, 3000, 1]) }), [2, 3000, 9]);
  const falha = async () => ({ version: [2, 3000, 0], isLatest: false });
  assert.deepEqual(await versaoWhatsApp({ fetchLatestWaWebVersion: falha, fetchLatestBaileysVersion: ok([2, 3000, 1]) }), [2, 3000, 1]);
  const quebra = async () => { throw new Error('sem rede'); };
  assert.equal(await versaoWhatsApp({ fetchLatestWaWebVersion: quebra, fetchLatestBaileysVersion: quebra }), undefined);
});
