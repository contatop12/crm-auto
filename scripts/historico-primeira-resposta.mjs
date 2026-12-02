#!/usr/bin/env node
/**
 * Monta o historico de `primeiras_respostas` para as conversas de antes da medicao.
 *
 * So' LE (Chatwoot e duas tabelas pequenas do D1) e escreve um arquivo .sql com
 * ids e horarios; quem grava e' o comando que ele imprime no fim. A regra e' a
 * mesma do Worker: importa src/domain/primeiraResposta.ts.
 *
 * Rodar DEPOIS do deploy: quem foi respondido entre a leitura e o deploy ficaria
 * como "sem resposta". Pode rodar de novo, so' completa o que falta.
 *
 * Uso:
 *   node scripts/historico-primeira-resposta.mjs --desde 2026-10-01 --saida historico.sql
 *   node scripts/historico-primeira-resposta.mjs --desde 2026-10-01 --saida h.sql --clientes 3,6
 *
 * .env: CHATWOOT_DOMAIN, CHATWOOT_TOKEN_ACCESS (--env aponta outro arquivo)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const arg = (nome, padrao) => {
  const i = process.argv.indexOf(`--${nome}`);
  return i >= 0 ? process.argv[i + 1] : padrao;
};
const desde = Date.parse(`${arg('desde', '')}T00:00:00-03:00`) / 1000;
const saida = arg('saida');
const so = new Set(String(arg('clientes', '')).split(',').filter(Boolean).map(Number));
if (!Number.isFinite(desde) || !saida) {
  console.error('faltou --desde AAAA-MM-DD ou --saida arquivo.sql');
  process.exit(1);
}

const raiz = fileURLToPath(new URL('..', import.meta.url));
const env = Object.fromEntries(
  readFileSync(arg('env', `${raiz}.env`), 'utf8')
    .split(/\r?\n/)
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')]),
);
const base = (/^https?:/.test(env.CHATWOOT_DOMAIN) ? env.CHATWOOT_DOMAIN : `https://${env.CHATWOOT_DOMAIN}`).replace(/\/$/, '');

const pacote = await build({
  entryPoints: [`${raiz}src/domain/primeiraResposta.ts`],
  bundle: true,
  format: 'esm',
  write: false,
});
const { medirPrimeiraResposta, resumirRespostas } = await import(
  `data:text/javascript;base64,${Buffer.from(pacote.outputFiles[0].text).toString('base64')}`
);

const d1 = (sql) => {
  const s = execSync(`npx wrangler d1 execute crm_auto --remote --json --command "${sql}"`, {
    cwd: raiz,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return JSON.parse(s.slice(s.indexOf('['), s.lastIndexOf(']') + 1))[0].results;
};

async function cw(caminho) {
  for (let vez = 1; ; vez++) {
    const r = await fetch(base + caminho, { headers: { api_access_token: env.CHATWOOT_TOKEN_ACCESS } });
    if (r.ok) return r.json();
    if (vez === 4) throw new Error(`Chatwoot ${caminho} -> ${r.status}`);
    await new Promise((ok) => setTimeout(ok, vez * 5000));
  }
}

const clientes = d1(
  'SELECT c.tenant_id, t.slug, c.cw_account_id, c.tem_mensagem_automatica FROM tenant_config c JOIN tenants t ON t.id = c.tenant_id WHERE c.cw_account_id IS NOT NULL',
).filter((c) => !so.size || so.has(c.tenant_id));
const frases = d1('SELECT tenant_id, frase FROM respostas_automaticas');

const linhas = [];
for (const c of clientes) {
  const conversas = new Map();
  for (let p = 1; p < 1000; p++) {
    // ordenada pela ultima atividade: passou da data, nada mais recente vem depois
    const l = (await cw(`/api/v1/accounts/${c.cw_account_id}/conversations?status=all&assignee_type=all&page=${p}`)).data.payload;
    for (const x of l) if (x.created_at >= desde) conversas.set(x.id, x.inbox_id);
    if (l.length < 25 || l.at(-1).last_activity_at < desde) break;
  }
  const fila = [...conversas];
  const regra = { frases: frases.filter((f) => f.tenant_id === c.tenant_id), temAutomatica: !!c.tem_mensagem_automatica };
  const medidas = [];
  // duas por vez: o servidor do Chatwoot e' o mesmo em que a equipe trabalha
  const braco = async () => {
    for (let item = fila.shift(); item; item = fila.shift()) {
      const [id, caixa] = item;
      const r = await cw(`/api/v1/accounts/${c.cw_account_id}/conversations/${id}/messages?after=0`);
      const m = medirPrimeiraResposta(r.payload ?? [], regra);
      medidas.push({ id, caixa, lead_em: m.leadEm, resposta_em: m.respostaEm });
    }
  };
  await Promise.all([braco(), braco()]);
  medidas.sort((a, b) => a.id - b.id);
  for (const m of medidas) linhas.push([c.tenant_id, m.id, m.caixa ?? null, m.lead_em, m.resposta_em]);

  const agora = Math.floor(Date.now() / 1000);
  const r = resumirRespostas(medidas.filter((m) => m.lead_em !== null && m.lead_em >= agora - 30 * 86400), { tz: -3, agora });
  const min = (s) => (s === null ? 'nunca' : `${Math.round(s / 60)} min`);
  console.log(
    `${c.slug}: ${medidas.length} conversas; 30 dias: expediente ${r.expediente.leads} leads, ${min(r.expediente.mediana)}, ` +
      `${Math.round((r.expediente.ate15min ?? 0) * 100)}% em 15 min; fora ${r.fora.leads}, ${min(r.fora.mediana)}; sem resposta ${r.todos.semResposta}`,
  );
}

const sql = [];
for (let i = 0; i < linhas.length; i += 100) {
  const valores = linhas.slice(i, i + 100).map((l) => `(${l.map((v) => (v === null ? 'NULL' : Number(v))).join(',')})`);
  sql.push(
    `INSERT INTO primeiras_respostas (tenant_id, cw_conversation_id, cw_inbox_id, lead_em, resposta_em) VALUES\n${valores.join(',\n')}\n` +
      // linha que o Worker ja' fez vale mais; so' completa a resposta que faltou
      'ON CONFLICT (tenant_id, cw_conversation_id) DO UPDATE SET resposta_em = excluded.resposta_em ' +
      'WHERE primeiras_respostas.resposta_em IS NULL AND primeiras_respostas.lead_em IS NOT NULL;',
  );
}
writeFileSync(saida, sql.join('\n') + '\n');
console.log(`\n${linhas.length} linhas em ${saida}. Para gravar:\n  npx wrangler d1 execute crm_auto --remote --file "${saida}"`);
