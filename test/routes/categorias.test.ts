import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import worker from '../../src/index';
import { fakeD1 } from '../helpers/fakeD1';
import type { Env } from '../../src/env';

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const ORIGEM = 'https://chatwoot.teste';
const SESSAO = 'Bearer ' + btoa(JSON.stringify({ 'access-token': 'tok', client: 'cli', uid: 'a@b.c', expiry: '1', 'token-type': 'Bearer', 'x-lixo': 'nao vai' }));

let papel: string | null;
let perfilPedidos: Array<Record<string, string>>;
let envios: Array<{ url: string; corpo: { number: string; text: string } }>;

function ambiente() {
  const f = fakeD1();
  const env = {
    DB: f.d1,
    CHATWOOT_BASE_URL: `${ORIGEM}/`,
    CHATWOOT_API_TOKEN: 'global',
    EVOLUTION_SERVER_URL: 'https://evo.teste',
    EVOLUTION_API_KEY: 'k',
    EVOLUTION_ALERT_INSTANCE: 'alerta',
    EVOLUTION_ALERT_GROUP_ID: 'grupo@g.us',
    ASSETS: {
      fetch: async (r: Request) => {
        const caminho = new URL(r.url).pathname;
        if (caminho === '/chatwoot-marca.js') return new Response('/* marca */');
        if (caminho === '/chatwoot-categorias.js') return new Response('/* script */');
        if (caminho === '/chatwoot-funil.js') return new Response('/* funil */');
        if (caminho === '/marca/logo.svg') return new Response('<svg/>');
        return new Response('', { status: 404 });
      },
    },
  } as unknown as Env;
  return { ...f, env };
}

const pedir = (env: Env, metodo: string, caminho: string, corpo?: unknown, headers: Record<string, string> = { Authorization: SESSAO }) =>
  worker.fetch(
    new Request(`https://crm.teste/ingest/categorias${caminho}`, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', Origin: ORIGEM, ...headers },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    }),
    env,
    ctx,
  );

beforeEach(() => {
  papel = 'administrator';
  perfilPedidos = [];
  envios = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const u = String(url);
    if (u === `${ORIGEM}/api/v1/profile`) {
      perfilPedidos.push(init.headers as Record<string, string>);
      if (papel === null) return new Response('{}', { status: 401 });
      return Response.json({ id: 7, accounts: [{ id: 5, role: papel }] });
    }
    if (u === `${ORIGEM}/api`) return Response.json({ version: '4.19.0-fazer-ai-pro.157' });
    if (u.includes('/message/sendText/')) {
      envios.push({ url: u, corpo: JSON.parse(String(init.body)) });
      return Response.json({});
    }
    return new Response('nao esperado: ' + u, { status: 500 });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('sessao', () => {
  test('sem sessao: 401, e nem chama o Chatwoot', async () => {
    const { env } = ambiente();
    const r = await pedir(env, 'GET', '/5', undefined, {});
    expect(r.status).toBe(401);
    expect(perfilPedidos).toEqual([]);
  });

  test('sessao recusada pelo Chatwoot: 401', async () => {
    const { env } = ambiente();
    papel = null;
    expect((await pedir(env, 'GET', '/5')).status).toBe(401);
  });

  test('so repassa os cabecalhos da sessao ao Chatwoot', async () => {
    const { env } = ambiente();
    await pedir(env, 'GET', '/5');
    expect(perfilPedidos).toEqual([{ 'access-token': 'tok', client: 'cli', uid: 'a@b.c', expiry: '1', 'token-type': 'Bearer' }]);
  });

  test('membro de outra conta nao entra nesta', async () => {
    const { env } = ambiente();
    expect((await pedir(env, 'GET', '/6')).status).toBe(401);
  });

  test('atendente le, mas nao grava, nem chamando a rota direto', async () => {
    const { env, consultar } = ambiente();
    papel = 'agent';
    const lido = await pedir(env, 'GET', '/5');
    expect(lido.status).toBe(200);
    expect(await lido.json()).toEqual({ admin: false, categorias: [] });

    expect((await pedir(env, 'POST', '/5', { nome: 'X' })).status).toBe(403);
    expect((await pedir(env, 'PUT', '/5/etiquetas/113', { categoria: 1 })).status).toBe(403);
    expect((await pedir(env, 'PUT', '/5/ordem', { ids: [1] })).status).toBe(403);
    expect((await pedir(env, 'PATCH', '/5/1', { nome: 'Y' })).status).toBe(403);
    expect((await pedir(env, 'DELETE', '/5/1')).status).toBe(403);
    expect(consultar('SELECT * FROM etiqueta_categorias')).toEqual([]);
  });
});

describe('CORS', () => {
  test('so a origem do Chatwoot passa, e o preflight responde', async () => {
    const { env } = ambiente();
    const pre = await worker.fetch(
      new Request('https://crm.teste/ingest/categorias/5/ordem', {
        method: 'OPTIONS',
        headers: { Origin: ORIGEM, 'Access-Control-Request-Method': 'PUT' },
      }),
      env,
      ctx,
    );
    expect(pre.status).toBeLessThan(300);
    expect(pre.headers.get('Access-Control-Allow-Origin')).toBe(ORIGEM);

    // a leitura e a criacao batem em `/5`, sem nada depois da conta
    const preLeitura = await worker.fetch(
      new Request('https://crm.teste/ingest/categorias/5', {
        method: 'OPTIONS',
        headers: { Origin: ORIGEM, 'Access-Control-Request-Method': 'GET' },
      }),
      env,
      ctx,
    );
    expect(preLeitura.status).toBeLessThan(300);
    expect((await pedir(env, 'GET', '/5')).headers.get('Access-Control-Allow-Origin')).toBe(ORIGEM);

    const fora = await pedir(env, 'GET', '/5', undefined, { Authorization: SESSAO, Origin: 'https://mal.teste' });
    expect(fora.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

describe('categorias', () => {
  async function criar(env: Env, nome: string) {
    const r = await pedir(env, 'POST', '/5', { nome });
    expect(r.status).toBe(201);
    return (await r.json()) as { id: number; posicao: number };
  }

  test('cria em ordem e recusa nome repetido, sem diferenciar maiuscula', async () => {
    const { env } = ambiente();
    const a = await criar(env, 'Motivo de perda');
    const b = await criar(env, 'Equipamento');
    expect([a.posicao, b.posicao]).toEqual([1, 2]);
    expect((await pedir(env, 'POST', '/5', { nome: 'motivo de PERDA' })).status).toBe(409);
    expect((await pedir(env, 'POST', '/5', { nome: '   ' })).status).toBe(400);
  });

  test('etiqueta fica em uma categoria so, e volta para sem categoria com null', async () => {
    const { env, consultar } = ambiente();
    const a = await criar(env, 'A');
    const b = await criar(env, 'B');
    await pedir(env, 'PUT', '/5/etiquetas/113', { categoria: a.id });
    await pedir(env, 'PUT', '/5/etiquetas/113', { categoria: b.id });
    expect(consultar('SELECT label_id, categoria_id FROM etiqueta_categoria_itens')).toEqual([{ label_id: 113, categoria_id: b.id }]);

    const lido = (await (await pedir(env, 'GET', '/5')).json()) as { categorias: Array<{ etiquetas: number[] }> };
    expect(lido.categorias.map((c) => c.etiquetas)).toEqual([[], [113]]);

    await pedir(env, 'PUT', '/5/etiquetas/113', { categoria: null });
    expect(consultar('SELECT * FROM etiqueta_categoria_itens')).toEqual([]);
  });

  test('nao aceita categoria de outra conta', async () => {
    const { env, exec } = ambiente();
    exec(`INSERT INTO etiqueta_categorias (id, cw_account_id, nome) VALUES (99, 8, 'De outro')`);
    expect((await pedir(env, 'PUT', '/5/etiquetas/113', { categoria: 99 })).status).toBe(404);
    expect((await pedir(env, 'PATCH', '/5/99', { nome: 'Roubada' })).status).toBe(404);
    expect((await pedir(env, 'DELETE', '/5/99')).status).toBe(404);
  });

  test('ordem muda a leitura e nao toca outra conta', async () => {
    const { env, exec, consultar } = ambiente();
    exec(`INSERT INTO etiqueta_categorias (id, cw_account_id, nome, posicao) VALUES (99, 8, 'De outro', 7)`);
    const a = await criar(env, 'A');
    const b = await criar(env, 'B');
    await pedir(env, 'PUT', '/5/ordem', { ids: [b.id, a.id, 99] });
    const lido = (await (await pedir(env, 'GET', '/5')).json()) as { categorias: Array<{ nome: string }> };
    expect(lido.categorias.map((c) => c.nome)).toEqual(['B', 'A']);
    expect(consultar('SELECT posicao FROM etiqueta_categorias WHERE id = 99')).toEqual([{ posicao: 7 }]);
  });

  test('renomear mantem as etiquetas; nome repetido e recusado', async () => {
    const { env } = ambiente();
    const a = await criar(env, 'A');
    await criar(env, 'B');
    await pedir(env, 'PUT', '/5/etiquetas/113', { categoria: a.id });
    expect((await pedir(env, 'PATCH', `/5/${a.id}`, { nome: 'b' })).status).toBe(409);
    expect((await pedir(env, 'PATCH', `/5/${a.id}`, { nome: 'Novo' })).status).toBe(200);
    const lido = (await (await pedir(env, 'GET', '/5')).json()) as { categorias: Array<{ nome: string; etiquetas: number[] }> };
    expect(lido.categorias[0]).toMatchObject({ nome: 'Novo', etiquetas: [113] });
  });

  test('excluir devolve as etiquetas para sem categoria', async () => {
    const { env, consultar } = ambiente();
    const a = await criar(env, 'A');
    await pedir(env, 'PUT', '/5/etiquetas/113', { categoria: a.id });
    expect((await pedir(env, 'DELETE', `/5/${a.id}`)).status).toBe(200);
    expect(consultar('SELECT * FROM etiqueta_categorias')).toEqual([]);
    expect(consultar('SELECT * FROM etiqueta_categoria_itens')).toEqual([]);
  });
});

describe('script e sinal', () => {
  test('o script e publico e servido como JavaScript', async () => {
    const { env } = ambiente();
    const r = await pedir(env, 'GET', '/script.js', undefined, {});
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toContain('javascript');
    // a marca vai na frente, separada por ';' para um arquivo nao emendar no outro;
    // o arquivo que falta (aqui, o da ordem do kanban) fica de fora sem derrubar os demais
    expect(await r.text()).toBe(['/* marca */', ';', '/* script */', ';', '/* funil */'].join('\n'));
  });

  test('a logo e publica, e so os arquivos da lista saem', async () => {
    const { env } = ambiente();
    const pegar = (nome: string) => worker.fetch(new Request(`https://crm.teste/ingest/marca/${nome}`), env, ctx);
    const logo = await pegar('logo.svg');
    expect(logo.status).toBe(200);
    expect(logo.headers.get('Content-Type')).toContain('image/svg+xml');
    expect(await logo.text()).toBe('<svg/>');
    expect((await pegar('index.html')).status).toBe(404);
    expect((await pegar('logo_dark.svg')).status).toBe(404); // esta' na lista, mas o asset nao existe aqui
  });

  test('sinal avisa o grupo uma vez por versao e problema', async () => {
    const { env } = ambiente();
    await pedir(env, 'POST', '/5/sinal', { problema: 'card' });
    await pedir(env, 'POST', '/5/sinal', { problema: 'card' });
    await pedir(env, 'POST', '/5/sinal', { problema: 'etiquetas' });
    expect(envios.map((e) => e.corpo.number)).toEqual(['grupo@g.us', 'grupo@g.us']);
    expect(envios[0]!.corpo.text).toContain('os cards do kanban');
    expect(envios[0]!.corpo.text).toContain('4.19.0-fazer-ai-pro.157');
    expect(envios[1]!.corpo.text).toContain('a tela de Etiquetas');
  });

  test('problema fora da lista e recusado, e sem sessao nao avisa', async () => {
    const { env } = ambiente();
    expect((await pedir(env, 'POST', '/5/sinal', { problema: 'qualquer' })).status).toBe(400);
    expect((await pedir(env, 'POST', '/5/sinal', { problema: 'card' }, {})).status).toBe(401);
    expect(envios).toEqual([]);
  });
});

describe('primeira resposta (relatorios)', () => {
  // segunda 30/11/2026, 10h de Brasilia
  const SEG = Date.parse('2026-11-30T13:00:00Z') / 1000;
  const DIA = Date.parse('2026-11-30T03:00:00Z') / 1000;
  const periodo = `since=${DIA}&until=${DIA + 86399}`;

  function comRespostas(maisAntiga = DIA - 86400) {
    const a = ambiente();
    a.exec(`INSERT INTO tenants (id, slug, nome) VALUES (1, 'p', 'P'), (2, 'o', 'Outro')`);
    a.exec(`INSERT INTO tenant_config (tenant_id, cw_account_id, cw_board_funil_id, ingest_key) VALUES (1, 5, 9, 'k'), (2, 8, 9, 'k2')`);
    a.exec(`INSERT INTO primeiras_respostas VALUES
      (1, 10, 11, ${SEG}, ${SEG + 300}),
      (1, 11, 12, ${SEG + 60}, ${SEG + 60 + 7200}),
      (1, 12, 11, NULL, NULL),
      (1, 13, 11, ${maisAntiga}, ${maisAntiga + 50}),
      (2, 14, 11, ${SEG}, ${SEG + 1})`);
    return a;
  }

  type Corpo = { cliente: boolean; atual: { todos: { leads: number; mediana: number } }; anterior: { todos: { leads: number } } | null };
  const ler = async (env: Env, q = '') => (await (await pedir(env, 'GET', `/5/resposta?${periodo}${q}`)).json()) as Corpo;

  test('so o cliente da conta, sem a conversa que a equipe abriu, com o periodo anterior', async () => {
    const r = await ler(comRespostas().env);
    expect(r.atual.todos).toMatchObject({ leads: 2, mediana: 300 });
    expect(r.anterior?.todos.leads).toBe(1);
  });

  test('filtra pela caixa', async () => {
    expect((await ler(comRespostas().env, '&caixa=12')).atual.todos).toMatchObject({ leads: 1, mediana: 7200 });
  });

  test('medicao que comecou no meio do periodo anterior nao compara', async () => {
    const { env } = comRespostas(DIA);
    expect((await ler(env)).anterior).toBeNull();
  });

  test('conta fora do CRM, pedido ruim e sem sessao', async () => {
    expect(await (await pedir(ambiente().env, 'GET', `/5/resposta?${periodo}`)).json()).toEqual({ cliente: false });
    const { env } = comRespostas();
    expect((await pedir(env, 'GET', '/5/resposta?since=10&until=5')).status).toBe(400);
    expect((await pedir(env, 'GET', `/5/resposta?${periodo}&caixa=x`)).status).toBe(400);
    expect((await pedir(env, 'GET', `/5/resposta?${periodo}`, undefined, {})).status).toBe(401);
  });
});

describe('origem dos leads (relatorios)', () => {
  const T0 = Date.parse('2026-11-10T00:00:00Z') / 1000;
  const periodo = `since=${T0}&until=${T0 + 86400 * 5}`;

  function comCliente() {
    const a = ambiente();
    a.exec(`INSERT INTO tenants (id, slug, nome) VALUES (1, 'p', 'P'), (2, 'o', 'Outro')`);
    a.exec(`INSERT INTO tenant_config (tenant_id, cw_account_id, cw_board_funil_id, ingest_key) VALUES (1, 5, 9, 'k'), (2, 8, 9, 'k2')`);
    a.exec(`INSERT INTO leads (tenant_id, protocol, nome, phone_raw, gclid, utm_campaign, created_at) VALUES
      (1, 'a', 'Ana Secreta', '5511999990000', 'g', 'Persianas', '2026-11-11 15:00:00'),
      (1, 'b', 'Bia', '5511999990001', NULL, NULL, '2026-11-12 15:00:00'),
      (1, 'velho', 'Velho', NULL, 'g', 'Persianas', '2026-10-01 15:00:00'),
      (2, 'c', 'Outro cliente', NULL, 'g', 'X', '2026-11-11 15:00:00')`);
    return a;
  }

  test('conta os leads do periodo so do cliente desta conta, sem dado pessoal', async () => {
    const { env } = comCliente();
    const r = await pedir(env, 'GET', `/5/origem?${periodo}&tz=-3`);
    expect(r.status).toBe(200);
    const corpo = (await r.json()) as { cliente: boolean; total: number; porDia: unknown[] };
    expect(corpo.cliente).toBe(true);
    expect(corpo.total).toBe(2);
    expect(corpo.porDia).toHaveLength(2);
    const texto = JSON.stringify(corpo);
    expect(texto).not.toMatch(/Ana|Bia|5511|Outro/);
  });

  test('conta sem cliente no CRM responde cliente:false', async () => {
    const { env } = ambiente();
    expect(await (await pedir(env, 'GET', `/5/origem?${periodo}`)).json()).toEqual({ cliente: false });
  });

  test('periodo ou fuso invalido: 400; sem sessao: 401', async () => {
    const { env } = comCliente();
    expect((await pedir(env, 'GET', '/5/origem?since=10&until=5')).status).toBe(400);
    expect((await pedir(env, 'GET', `/5/origem?${periodo}&tz=40`)).status).toBe(400);
    expect((await pedir(env, 'GET', `/5/origem?${periodo}`, undefined, {})).status).toBe(401);
  });
});
