import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import type { Env } from '../env';
import { avisarScriptQuebrado } from '../pipelines/avisosChatwoot';
import type { ProblemaDoScript } from '../domain/versaoChatwoot';
import { agregarOrigem, type LinhaDeLead } from '../domain/relatorioOrigem';
import { resumirRespostas, type LinhaDeResposta } from '../domain/primeiraResposta';

/**
 * Categorias de etiquetas do Chatwoot, consumidas pelo script injetado no painel
 * (`panel/chatwoot-categorias.js`). Fica sob /ingest porque o Access libera esse
 * prefixo, e o navegador do atendente nao tem sessao do Access.
 *
 * Quem entra prova a sessao do Chatwoot. O script manda os cabecalhos da sessao
 * dentro do `Authorization`, em base64, e aqui eles sao repassados ao Chatwoot.
 * `Authorization` porque os logs do Cloudflare ocultam esse cabecalho; `access-token`
 * cru apareceria neles. Nada disso e' gravado nem logado.
 */
export const categorias = new Hono<{ Bindings: Env }>();

type Ctx = Context<{ Bindings: Env }>;
type Agente = { id: number; admin: boolean };

const origemDoChatwoot = (env: Env) => new URL(env.CHATWOOT_BASE_URL).origin;

// O script nao precisa de CORS: <script src> nao passa por ele.
// Dois arquivos num so': o DASHBOARD_SCRIPTS do Chatwoot aponta para este endereco, e
// script novo entra aqui sem ninguem precisar mexer no Chatwoot. A marca vai na
// frente porque e' ela que pinta a tela; se faltar, as categorias seguem sozinhas.
categorias.get('/script.js', async (c) => {
  const arquivo = (nome: string) => c.env.ASSETS.fetch(new Request(new URL(nome, c.req.url)));
  const [rede, marca, r, ...extras] = await Promise.all(
    ['/chatwoot-rede.js', '/chatwoot-marca.js', '/chatwoot-categorias.js', '/chatwoot-ordem.js', '/chatwoot-funil.js', '/chatwoot-relatorios.js'].map(arquivo),
  );
  if (!r || !r.ok) return c.text('', 404);
  // Cada arquivo e' um bloco fechado: o que faltar fica de fora sem derrubar os outros.
  // A rede vem antes de todos: a ordem ja' a usa assim que carrega.
  const partes = [...(rede?.ok ? [await rede.text()] : []), marca?.ok ? await marca.text() : '', await r.text()];
  for (const e of extras) if (e.ok) partes.push(await e.text());
  const corpo = partes.join('\n;\n');
  return new Response(corpo, {
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      // Corrigir o script vale em minutos, sem mexer no Chatwoot.
      'Cache-Control': 'public, max-age=300',
    },
  });
});

categorias.use(
  '/:conta{[0-9]+}/*',
  cors({
    origin: (o, c) => (o === origemDoChatwoot((c as Ctx).env) ? o : null),
    allowHeaders: ['Authorization', 'Content-Type'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    maxAge: 600,
  }),
);

const CABECALHOS_DA_SESSAO = ['access-token', 'client', 'uid', 'expiry', 'token-type'];

/** Quem e' este atendente nesta conta, segundo o proprio Chatwoot. */
async function agenteDaConta(c: Ctx, conta: number): Promise<Agente | null> {
  const bruto = /^Bearer (.+)$/.exec(c.req.header('Authorization') ?? '')?.[1];
  if (!bruto) return null;
  let sessao: Record<string, unknown>;
  try {
    sessao = JSON.parse(atob(bruto)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const headers: Record<string, string> = {};
  for (const nome of CABECALHOS_DA_SESSAO) {
    if (typeof sessao[nome] === 'string') headers[nome] = sessao[nome] as string;
  }
  if (!headers['access-token'] || !headers.client || !headers.uid) return null;

  const r = await fetch(`${c.env.CHATWOOT_BASE_URL.replace(/\/+$/, '')}/api/v1/profile`, { headers });
  if (!r.ok) return null;
  const perfil = (await r.json()) as { id?: number; accounts?: Array<{ id?: number; role?: string }> };
  const membro = perfil.accounts?.find((a) => a.id === conta);
  if (!perfil.id || !membro) return null;
  return { id: perfil.id, admin: membro.role === 'administrator' };
}

/** Exige sessao valida na conta; com `admin`, exige tambem ser administrador. */
async function exigir(c: Ctx, conta: number, admin = false): Promise<{ agente: Agente } | { erro: Response }> {
  const agente = await agenteDaConta(c, conta);
  if (!agente) return { erro: c.json({ erro: 'sem_sessao' }, 401) };
  if (admin && !agente.admin) return { erro: c.json({ erro: 'so_administrador' }, 403) };
  return { agente };
}

const contaDe = (c: Ctx) => Number(c.req.param('conta'));

async function corpo(c: Ctx): Promise<Record<string, unknown>> {
  const j = (await c.req.json().catch(() => null)) as unknown;
  return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : {};
}

function nomeValido(v: unknown): string | null {
  const nome = typeof v === 'string' ? v.trim() : '';
  return nome && nome.length <= 60 ? nome : null;
}

// Leads do cliente desta conta por origem, campanha e dia, para a pagina de Relatorios.
// Qualquer atendente da conta pode ler; so' numeros agregados saem daqui.
const MAX_LEADS_DO_PERIODO = 20000;
const MAX_DIAS = 400;

/** since/until (segundos) e fuso do pedido, ou a resposta de erro. */
function periodoDoPedido(c: Ctx): { since: number; until: number; tz: number } | { erro: Response } {
  const since = Number(c.req.query('since'));
  const until = Number(c.req.query('until'));
  const tzBruto = c.req.query('tz');
  const tz = tzBruto === undefined ? -3 : Number(tzBruto);
  if (!Number.isInteger(since) || !Number.isInteger(until) || since <= 0 || until <= since || until - since > MAX_DIAS * 86400) {
    return { erro: c.json({ erro: 'periodo_invalido' }, 400) };
  }
  if (!Number.isInteger(tz) || tz < -14 || tz > 14) return { erro: c.json({ erro: 'fuso_invalido' }, 400) };
  return { since, until, tz };
}

// Quanto os leads esperaram pela primeira resposta de gente, no periodo e no
// anterior de mesmo tamanho. So' numeros; ver src/domain/primeiraResposta.ts.
categorias.get('/:conta{[0-9]+}/resposta', async (c) => {
  const conta = contaDe(c);
  const r = await exigir(c, conta);
  if ('erro' in r) return r.erro;
  const per = periodoDoPedido(c);
  if ('erro' in per) return per.erro;
  const caixaBruta = c.req.query('caixa');
  const caixa = caixaBruta ? Number(caixaBruta) : null;
  if (caixa !== null && !Number.isInteger(caixa)) return c.json({ erro: 'caixa_invalida' }, 400);

  const donos = await c.env.DB.prepare('SELECT tenant_id AS id FROM tenant_config WHERE cw_account_id = ?')
    .bind(conta)
    .all<{ id: number }>();
  if (!donos.results.length) return c.json({ cliente: false });
  const marcas = donos.results.map(() => '?').join(',');
  const ids = donos.results.map((d) => d.id);

  const inicioAnt = per.since - (per.until - per.since + 1);
  const { results } = await c.env.DB.prepare(
    `SELECT lead_em, resposta_em FROM primeiras_respostas
      WHERE tenant_id IN (${marcas}) AND lead_em >= ? AND lead_em <= ?${caixa === null ? '' : ' AND cw_inbox_id = ?'}
      LIMIT ${MAX_LEADS_DO_PERIODO}`,
  )
    .bind(...ids, inicioAnt, per.until, ...(caixa === null ? [] : [caixa]))
    .all<LinhaDeResposta>();
  // Desde quando ha' medicao: periodo anterior pela metade compararia errado.
  const desde = await c.env.DB.prepare(`SELECT MIN(lead_em) AS em FROM primeiras_respostas WHERE tenant_id IN (${marcas})`)
    .bind(...ids)
    .first<{ em: number | null }>();

  const o = { tz: per.tz, agora: Math.floor(Date.now() / 1000) };
  const folga = Math.min(2 * 86400, (per.until - per.since) / 10);
  const temAnterior = !!desde?.em && desde.em <= inicioAnt + folga;
  return c.json({
    cliente: true,
    desde: desde?.em ?? null,
    atual: resumirRespostas(results.filter((l) => l.lead_em >= per.since), o),
    anterior: temAnterior ? resumirRespostas(results.filter((l) => l.lead_em < per.since), o) : null,
  });
});

categorias.get('/:conta{[0-9]+}/origem', async (c) => {
  const conta = contaDe(c);
  const r = await exigir(c, conta);
  if ('erro' in r) return r.erro;

  const per = periodoDoPedido(c);
  if ('erro' in per) return per.erro;
  const { since, until, tz } = per;

  const donos = await c.env.DB.prepare('SELECT tenant_id AS id FROM tenant_config WHERE cw_account_id = ?')
    .bind(conta)
    .all<{ id: number }>();
  if (!donos.results.length) return c.json({ cliente: false });

  const marcas = donos.results.map(() => '?').join(',');
  const ids = donos.results.map((d) => d.id);
  const leads = await c.env.DB.prepare(
    `SELECT created_at, utm_source, utm_medium, utm_campaign, utm_campaign_nome, gclid, gbraid, wbraid, ctwa_clid, fbc,
            evento, origem, quiz_version
       FROM leads
      WHERE tenant_id IN (${marcas}) AND created_at >= datetime(?, 'unixepoch') AND created_at < datetime(?, 'unixepoch')
      LIMIT ${MAX_LEADS_DO_PERIODO}`,
  )
    .bind(...ids, since, until + 1)
    .all<LinhaDeLead>();
  const diretos = await c.env.DB.prepare(
    `SELECT created_at AS quando FROM leads_diretos
      WHERE tenant_id IN (${marcas}) AND created_at >= datetime(?, 'unixepoch') AND created_at < datetime(?, 'unixepoch')
      LIMIT ${MAX_LEADS_DO_PERIODO}`,
  )
    .bind(...ids, since, until + 1)
    .all<{ quando: string }>();

  return c.json({ cliente: true, ...agregarOrigem(leads.results, diretos.results.map((d) => d.quando), tz) });
});

categorias.get('/:conta{[0-9]+}', async (c) => {
  const conta = contaDe(c);
  const r = await exigir(c, conta);
  if ('erro' in r) return r.erro;

  const cats = await c.env.DB.prepare(
    'SELECT id, nome, posicao FROM etiqueta_categorias WHERE cw_account_id = ? ORDER BY posicao, id',
  )
    .bind(conta)
    .all<{ id: number; nome: string; posicao: number }>();
  const itens = await c.env.DB.prepare(
    'SELECT label_id, categoria_id FROM etiqueta_categoria_itens WHERE cw_account_id = ?',
  )
    .bind(conta)
    .all<{ label_id: number; categoria_id: number }>();

  return c.json({
    admin: r.agente.admin,
    categorias: cats.results.map((cat) => ({
      ...cat,
      etiquetas: itens.results.filter((i) => i.categoria_id === cat.id).map((i) => i.label_id),
    })),
  });
});

categorias.post('/:conta{[0-9]+}', async (c) => {
  const conta = contaDe(c);
  const r = await exigir(c, conta, true);
  if ('erro' in r) return r.erro;
  const nome = nomeValido((await corpo(c)).nome);
  if (!nome) return c.json({ erro: 'nome_invalido' }, 400);

  const ins = await c.env.DB.prepare(
    `INSERT OR IGNORE INTO etiqueta_categorias (cw_account_id, nome, posicao)
     VALUES (?1, ?2, (SELECT COALESCE(MAX(posicao), 0) + 1 FROM etiqueta_categorias WHERE cw_account_id = ?1))`,
  )
    .bind(conta, nome)
    .run();
  if (!ins.meta.changes) return c.json({ erro: 'ja_existe' }, 409);
  const nova = await c.env.DB.prepare('SELECT id, nome, posicao FROM etiqueta_categorias WHERE cw_account_id = ? AND nome = ?')
    .bind(conta, nome)
    .first();
  return c.json(nova, 201);
});

// Vem antes de `/:id`: mesmo com o id so' de digitos, a ordem fica explicita.
categorias.put('/:conta{[0-9]+}/ordem', async (c) => {
  const conta = contaDe(c);
  const r = await exigir(c, conta, true);
  if ('erro' in r) return r.erro;
  const ids = (await corpo(c)).ids;
  if (!Array.isArray(ids) || !ids.every((i) => Number.isInteger(i))) return c.json({ erro: 'ids_invalidos' }, 400);

  for (const [i, id] of (ids as number[]).entries()) {
    await c.env.DB.prepare('UPDATE etiqueta_categorias SET posicao = ? WHERE id = ? AND cw_account_id = ?')
      .bind(i + 1, id, conta)
      .run();
  }
  return c.json({ ok: true });
});

categorias.put('/:conta{[0-9]+}/etiquetas/:label{[0-9]+}', async (c) => {
  const conta = contaDe(c);
  const r = await exigir(c, conta, true);
  if ('erro' in r) return r.erro;
  const label = Number(c.req.param('label'));
  const categoria = (await corpo(c)).categoria;

  if (categoria === null) {
    await c.env.DB.prepare('DELETE FROM etiqueta_categoria_itens WHERE cw_account_id = ? AND label_id = ?')
      .bind(conta, label)
      .run();
    return c.json({ ok: true });
  }
  if (!Number.isInteger(categoria)) return c.json({ erro: 'categoria_invalida' }, 400);
  const existe = await c.env.DB.prepare('SELECT 1 AS ok FROM etiqueta_categorias WHERE id = ? AND cw_account_id = ?')
    .bind(categoria, conta)
    .first();
  if (!existe) return c.json({ erro: 'categoria_nao_existe' }, 404);

  await c.env.DB.prepare(
    `INSERT INTO etiqueta_categoria_itens (cw_account_id, label_id, categoria_id) VALUES (?, ?, ?)
     ON CONFLICT (cw_account_id, label_id) DO UPDATE SET categoria_id = excluded.categoria_id`,
  )
    .bind(conta, label, categoria)
    .run();
  return c.json({ ok: true });
});

categorias.patch('/:conta{[0-9]+}/:id{[0-9]+}', async (c) => {
  const conta = contaDe(c);
  const r = await exigir(c, conta, true);
  if ('erro' in r) return r.erro;
  const nome = nomeValido((await corpo(c)).nome);
  if (!nome) return c.json({ erro: 'nome_invalido' }, 400);

  const repetida = await c.env.DB.prepare('SELECT id FROM etiqueta_categorias WHERE cw_account_id = ? AND nome = ? AND id <> ?')
    .bind(conta, nome, Number(c.req.param('id')))
    .first();
  if (repetida) return c.json({ erro: 'ja_existe' }, 409);

  const u = await c.env.DB.prepare('UPDATE etiqueta_categorias SET nome = ? WHERE id = ? AND cw_account_id = ?')
    .bind(nome, Number(c.req.param('id')), conta)
    .run();
  if (!u.meta.changes) return c.json({ erro: 'categoria_nao_existe' }, 404);
  return c.json({ ok: true });
});

// Excluir a categoria devolve as etiquetas para "Sem categoria". Nada muda no Chatwoot.
categorias.delete('/:conta{[0-9]+}/:id{[0-9]+}', async (c) => {
  const conta = contaDe(c);
  const r = await exigir(c, conta, true);
  if ('erro' in r) return r.erro;
  const id = Number(c.req.param('id'));

  const existe = await c.env.DB.prepare('SELECT 1 AS ok FROM etiqueta_categorias WHERE id = ? AND cw_account_id = ?')
    .bind(id, conta)
    .first();
  if (!existe) return c.json({ erro: 'categoria_nao_existe' }, 404);

  await c.env.DB.prepare('DELETE FROM etiqueta_categoria_itens WHERE cw_account_id = ? AND categoria_id = ?').bind(conta, id).run();
  await c.env.DB.prepare('DELETE FROM etiqueta_categorias WHERE id = ? AND cw_account_id = ?').bind(id, conta).run();
  return c.json({ ok: true });
});

const PROBLEMAS: readonly ProblemaDoScript[] = ['card', 'etiquetas'];

categorias.post('/:conta{[0-9]+}/sinal', async (c) => {
  const conta = contaDe(c);
  const r = await exigir(c, conta);
  if ('erro' in r) return r.erro;
  const problema = (await corpo(c)).problema as ProblemaDoScript;
  if (!PROBLEMAS.includes(problema)) return c.json({ erro: 'problema_invalido' }, 400);

  await avisarScriptQuebrado(c.env, problema, conta).catch((e) =>
    console.log(JSON.stringify({ acao: 'categorias_sinal_erro', erro: String((e as Error).message).slice(0, 200) })),
  );
  return c.json({ ok: true });
});
