import { describe, test, expect, beforeEach, vi, afterEach } from 'vitest';
import { fakeD1 } from '../helpers/fakeD1';
import { avisarLeadNoGrupo } from '../../src/pipelines/kanbanTask';
import type { Env } from '../../src/env';

const BOARD_ADS = 13;
const BOARD_ORGANICO = 14;

function cenario() {
  const { d1, exec, consultar } = fakeD1();
  exec(`INSERT INTO tenants (id, slug, nome, ativo) VALUES (1, 'persianas', 'Persianas', 1)`);
  // quem identifica o cliente e' a URL; o codi_id ficou opcional
  exec(`INSERT INTO tenant_config (tenant_id, cw_account_id, cw_board_funil_id, cw_board_organico_id,
          pulseboard_url, ingest_key)
        VALUES (1, 7, ${BOARD_ADS}, ${BOARD_ORGANICO}, 'https://pulseboard.teste/persianas', 'k')`);
  return { env: { DB: d1, CHATWOOT_BASE_URL: 'https://cw.teste' } as unknown as Env, consultar, exec };
}

function task(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    id: 719,
    board_id: BOARD_ADS,
    board_step_id: 50,
    title: 'Conversa #28 - Carol Nunes',
    custom_attributes: { protocolo: 'PERS-1720000000000-ABC' },
    conversations: [{ id: 754, display_id: 28 }],
    contacts: [{ name: 'Carol Nunes', phone_number: '+5511996316799' }],
    ...over,
  });
}

let enviados: Array<Record<string, unknown>>;
let urls: string[];

beforeEach(() => {
  enviados = [];
  urls = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    urls.push(String(url));
    enviados.push(JSON.parse(String(init.body)));
    return new Response('ok', { status: 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('avisarLeadNoGrupo', () => {
  test('avisa o grupo quando o card entra no board de Ads', async () => {
    const { env } = cenario();
    const r = await avisarLeadNoGrupo(env, 1, task());

    expect(r.status).toBe('ok');
    expect(enviados).toHaveLength(1);
    expect(enviados[0]!.nome).toBe('Carol Nunes');
    // sem codi_id no cadastro, o campo nao vai no corpo: mandar vazio faria o
    // Pulseboard tentar rotear por um campo em branco em vez de pela URL
    expect(enviados[0]).not.toHaveProperty('codi_id');
  });

  test('vai para o webhook do cliente, nao para o padrao', async () => {
    const { env } = cenario();
    await avisarLeadNoGrupo(env, 1, task());
    expect(urls[0]).toBe('https://pulseboard.teste/persianas');
  });

  test('codi_id nao sobe nem quando sobrou um no cadastro', async () => {
    // o roteamento por codi_id saiu de uso; mandar um antigo faria o Pulseboard
    // rotear por ele e devolver `rota_nao_mapeada` de novo
    const { env, exec } = cenario();
    exec(`UPDATE tenant_config SET pulseboard_codi_id = 'CODI-123' WHERE tenant_id = 1`);
    await avisarLeadNoGrupo(env, 1, task());
    expect(enviados[0]).not.toHaveProperty('codi_id');
  });

  test('manda o telefone so com digitos, com DDI e sem mais', async () => {
    const { env } = cenario();
    await avisarLeadNoGrupo(env, 1, task());
    expect(enviados[0]!.telefone).toBe('5511996316799');
  });

  test('nao avisa card do board Organico', async () => {
    const { env } = cenario();
    const r = await avisarLeadNoGrupo(env, 1, task({ board_id: BOARD_ORGANICO }));

    expect(r.status).toBe('ignorado');
    expect(r.motivo).toContain('nao no de Ads');
    expect(enviados).toHaveLength(0);
  });

  test('nao avisa duas vezes o mesmo lead', async () => {
    const { env } = cenario();
    await avisarLeadNoGrupo(env, 1, task());
    const segunda = await avisarLeadNoGrupo(env, 1, task());

    expect(segunda.status).toBe('ignorado');
    expect(segunda.motivo).toContain('ja avisado');
    expect(enviados).toHaveLength(1);
  });

  test('card que sai e volta do board nao avisa de novo', async () => {
    const { env } = cenario();
    await avisarLeadNoGrupo(env, 1, task());
    await avisarLeadNoGrupo(env, 1, task({ board_id: BOARD_ORGANICO }));
    await avisarLeadNoGrupo(env, 1, task());

    expect(enviados).toHaveLength(1);
  });

  test('depois de uma falha, a retentativa envia', async () => {
    const { env } = cenario();
    vi.stubGlobal('fetch', async () => new Response('cai', { status: 500 }));

    const primeira = await avisarLeadNoGrupo(env, 1, task());
    expect(primeira.status).toBe('erro');

    // a fila retenta: agora o Pulseboard responde
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => {
      enviados.push(JSON.parse(String(init.body)));
      return new Response('ok', { status: 200 });
    });

    const segunda = await avisarLeadNoGrupo(env, 1, task());
    expect(segunda.status).toBe('ok');
    expect(enviados).toHaveLength(1);
  });

  test('monta o canal a partir dos dados do clique', async () => {
    const { env, exec } = cenario();
    exec(`INSERT INTO leads (tenant_id, protocol, nome, origem, evento, gclid, page_url)
          VALUES (1, 'PERS-1720000000000-ABC', 'Carol Nunes', 'clique', 'whatsapp_click', 'Cj0KC',
                  'https://x.com.br/cortinas?a=1')`);

    await avisarLeadNoGrupo(env, 1, task());

    expect(enviados[0]!.Canal).toBe('Campanha de Mensagem - Google');
    expect(enviados[0]!.nome).toBe('Carol Nunes');
    expect(enviados[0]!.URL).toBe('https://x.com.br/cortinas');
  });

  // 18/12/2026: os 14 leads da extensao (Locadora e Martinelli) sairam no grupo
  // como "Campanha de Mensagem - Google", igual ao clique do site.
  test('lead da extensao de mensagem do Google Ads diz isso no grupo', async () => {
    const { env, exec, consultar } = cenario();
    exec(`INSERT INTO leads (tenant_id, protocol, nome, origem, evento, utm_source)
          VALUES (1, 'PERS-MSG-28', 'Carol Nunes', 'mensagem', 'frase_entrada', 'google')`);

    await avisarLeadNoGrupo(env, 1, task({ custom_attributes: { protocolo: 'PERS-MSG-28' } }));

    const esperado = 'Campanha de Mensagem - Google Ads Mensagem (extensão)';
    expect(enviados[0]!.Canal).toBe(esperado);
    expect(consultar<{ canal: string }>('SELECT canal FROM group_notifications WHERE tenant_id = 1')[0]!.canal)
      .toBe(esperado);
  });

  // Locadora, 23/09/2026: o lead do formulario da LP foi avisado pelo fluxo do
  // formulario, com o endereco e o titulo certos, e de novo pelo CRM dois dias
  // depois, quando a vendedora abriu a conversa. Formulario e quiz tem cada um
  // o seu aviso; o CRM avisa quem chegou por mensagem.
  test('nao avisa lead de formulario: quem avisa e o fluxo do formulario', async () => {
    const { env, exec, consultar } = cenario();
    exec(`INSERT INTO leads (tenant_id, protocol, nome, origem, evento, gclid, page_url)
          VALUES (1, 'PERS-1720000000000-ABC', 'Waldira Ferreira', 'formulario', 'form_submit', 'Cj0KC',
                  'https://andaime.x.com.br/itaquera?a=1')`);

    const r = await avisarLeadNoGrupo(env, 1, task());

    expect(r.status).toBe('ignorado');
    expect(r.motivo).toContain('formulário');
    // so' a conversa vai a Pulseboard (corpo com `conversa`), nunca o aviso completo
    expect(enviados.filter((e) => !('conversa' in e))).toHaveLength(0);
    const linha = consultar<{ status: string; canal: string }>(
      'SELECT status, canal FROM group_notifications WHERE tenant_id = 1',
    )[0]!;
    expect(linha.status).toBe('ignorado');
    expect(linha.canal).toBe('Campanha de Formulário - Google');
  });

  describe('link da conversa no aviso do formulario/quiz', () => {
    const insereFormulario = (exec: (sql: string) => void) =>
      exec(`INSERT INTO leads (tenant_id, protocol, nome, origem, evento, gclid, page_url)
            VALUES (1, 'PERS-1720000000000-ABC', 'Waldira Ferreira', 'formulario', 'form_submit', 'Cj0KC',
                    'https://andaime.x.com.br/itaquera?a=1')`);

    test('entrega a conversa a Pulseboard e continua ignorando o aviso completo', async () => {
      const { env, exec, consultar } = cenario();
      insereFormulario(exec);
      const chamadas: Array<{ url: string; corpo: Record<string, unknown> }> = [];
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        chamadas.push({ url: String(url), corpo: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify({ ok: true, acao: 'anexada' }), { status: 200 });
      });

      const r = await avisarLeadNoGrupo(env, 1, task());

      expect(r.status).toBe('ignorado');
      expect(chamadas).toHaveLength(1);
      expect(chamadas[0]!.url).toBe('https://pulseboard.teste/persianas/conversa');
      expect(chamadas[0]!.corpo.telefone).toBe('5511996316799');
      expect(chamadas[0]!.corpo.conversa).toBe('https://cw.teste/app/accounts/7/conversations/28');
      expect(consultar<{ status: string }>('SELECT status FROM group_notifications WHERE tenant_id = 1')[0]!.status)
        .toBe('ignorado');
    });

    test('Pulseboard fora do ar nao quebra o pipeline', async () => {
      const { env, exec } = cenario();
      insereFormulario(exec);
      vi.stubGlobal('fetch', async () => new Response('bad gateway', { status: 502 }));
      const r = await avisarLeadNoGrupo(env, 1, task());
      expect(r.status).toBe('ignorado');

      const { env: env2, exec: exec2 } = cenario();
      insereFormulario(exec2);
      vi.stubGlobal('fetch', async () => { throw new Error('rede'); });
      expect((await avisarLeadNoGrupo(env2, 1, task())).status).toBe('ignorado');
    });

    test('cliente com o aviso desligado nao chama a Pulseboard', async () => {
      const { env, exec } = cenario();
      insereFormulario(exec);
      exec(`UPDATE tenant_config SET pulseboard_ativo = 0 WHERE tenant_id = 1`);
      const r = await avisarLeadNoGrupo(env, 1, task());
      expect(r.status).toBe('ignorado');
      expect(enviados).toHaveLength(0);
    });
  });

  test('nao avisa lead de quiz: quem avisa e o fluxo do quiz', async () => {
    const { env, exec, consultar } = cenario();
    exec(`INSERT INTO leads (tenant_id, protocol, nome, quiz_version, gclid, page_url)
          VALUES (1, 'PERS-1720000000000-ABC', 'Carol do Quiz', 'v2', 'Cj0KC', 'https://x.com.br/quiz/v2?a=1')`);

    const r = await avisarLeadNoGrupo(env, 1, task());

    expect(r.status).toBe('ignorado');
    // so' a conversa vai a Pulseboard (corpo com `conversa`), nunca o aviso completo
    expect(enviados.filter((e) => !('conversa' in e))).toHaveLength(0);
    expect(consultar<{ canal: string }>('SELECT canal FROM group_notifications WHERE tenant_id = 1')[0]!.canal)
      .toBe('Campanha de Quiz - Google');
  });

  test('lead sem clique registrado ainda avisa, com canal generico', async () => {
    const { env } = cenario();
    await avisarLeadNoGrupo(env, 1, task());
    expect(enviados[0]!.Canal).toBe('Campanha de Mensagem - Direto');
  });

  test('cliente sem webhook proprio registra erro em vez de avisar errado', async () => {
    const { env, exec, consultar } = cenario();
    exec('UPDATE tenant_config SET pulseboard_url = NULL WHERE tenant_id = 1');

    const r = await avisarLeadNoGrupo(env, 1, task());

    expect(r.status).toBe('erro');
    expect(enviados).toHaveLength(0);
    expect(consultar<{ erro: string }>('SELECT erro FROM group_notifications')[0]!.erro).toContain(
      'webhook',
    );
  });

  test('sem protocolo, deduplica pelo id da task', async () => {
    // tentativa 3: ja' esperou a atribuicao e o protocolo nao veio
    const { env, consultar } = cenario();
    await avisarLeadNoGrupo(env, 1, task({ custom_attributes: {} }), { tentativa: 3 });
    await avisarLeadNoGrupo(env, 1, task({ custom_attributes: {} }), { tentativa: 3 });

    expect(enviados).toHaveLength(1);
    expect(consultar<{ chave: string }>('SELECT chave FROM group_notifications')[0]!.chave).toBe(
      'task:719',
    );
  });

  test('registra o que foi enviado, para a tela mostrar', async () => {
    const { env, consultar } = cenario();
    await avisarLeadNoGrupo(env, 1, task());

    const [linha] = consultar<{ status: string; canal: string; lead_nome: string }>(
      'SELECT status, canal, lead_nome FROM group_notifications',
    );
    expect(linha!.status).toBe('enviado');
    expect(linha!.lead_nome).toBe('Carol Nunes');
    expect(linha!.canal).toContain('Campanha de');
  });
});

describe('o que vai na mensagem do grupo', () => {
  test('manda a etapa e o link da conversa', async () => {
    const { env } = cenario();
    await avisarLeadNoGrupo(env, 1, task({
      board_step: { id: 50, name: 'Novo Lead' },
      conversations: [{ id: 1609, display_id: 28 }],
    }));
    expect(enviados[0]!.Etapa).toBe('Novo Lead');
    expect(enviados[0]!.Conversa).toBe('https://cw.teste/app/accounts/7/conversations/28');
  });

  test('campo sem valor nao vai, para nao virar linha vazia no grupo', async () => {
    // o primeiro aviso da Amanda saiu com `*URL:*` e nada depois
    const { env } = cenario();
    await avisarLeadNoGrupo(env, 1, task({ board_step: null, conversations: [] }));
    expect(enviados[0]).not.toHaveProperty('Etapa');
    expect(enviados[0]).not.toHaveProperty('Conversa');
  });

  test('Data/Hora do grupo e a hora do clique, a mesma da linha da Geral', async () => {
    // Martinelli 06/11/2026: Marcia clicou 04/11 20:56 (BRT) e o grupo mostrou
    // 06/11 16:40, a hora em que o aviso chegou a Pulseboard.
    const { env, exec } = cenario();
    exec(`INSERT INTO leads (tenant_id, protocol, nome, gclid, page_url, created_at)
          VALUES (1, 'PERS-1720000000000-ABC', 'Carol Nunes', 'Cj0KC', 'https://x.com.br/', '2026-11-04 23:56:32')`);
    await avisarLeadNoGrupo(env, 1, task());
    expect(enviados[0]!.data_evento).toBe('2026-11-04T23:56:32Z');
  });

  test('sem clique registrado nao inventa hora', async () => {
    const { env } = cenario();
    await avisarLeadNoGrupo(env, 1, task());
    expect(enviados[0]).not.toHaveProperty('data_evento');
  });
});

describe('a mesma task nao avisa duas vezes', () => {
  test('o card que dispara antes e depois do protocolo avisa uma vez so', async () => {
    // O `kanban_task_updated` chega antes de `leadMessage` carimbar o
    // protocolo, e de novo depois. A chave de dedupe muda de `task:<id>` para
    // o protocolo no meio — a identidade do lead troca, e sem olhar o task_id
    // as duas passam. Foi o que aconteceu com a Amanda da Persianas: dois
    // avisos no grupo, o primeiro sem URL porque o clique ainda nao casara.
    const { env, consultar } = cenario();

    // tentativa 3: o card esperou e avisou sem protocolo mesmo
    const semProtocolo = await avisarLeadNoGrupo(env, 1, task({ custom_attributes: {} }), { tentativa: 3 });
    expect(semProtocolo.status).toBe('ok');

    const comProtocolo = await avisarLeadNoGrupo(env, 1, task());
    expect(comProtocolo.status).toBe('ignorado');
    expect(comProtocolo.motivo).toMatch(/ja avisado/);

    expect(enviados).toHaveLength(1);
    expect(consultar('SELECT * FROM group_notifications')).toHaveLength(1);
  });

  test('tasks diferentes continuam avisando cada uma', async () => {
    const { env } = cenario();
    await avisarLeadNoGrupo(env, 1, task());
    await avisarLeadNoGrupo(env, 1, task({ id: 720, custom_attributes: { protocolo: 'PERS-OUTRO' } }));
    expect(enviados).toHaveLength(2);
  });
});

describe('aviso desligado por cliente', () => {
  test('cliente com o aviso desligado nao chama o Pulseboard', async () => {
    const { env, exec } = cenario();
    exec(`UPDATE tenant_config SET pulseboard_ativo = 0 WHERE tenant_id = 1`);
    const r = await avisarLeadNoGrupo(env, 1, task());
    expect(r.status).toBe('ignorado');
    expect(r.motivo).toContain('desligado');
    expect(enviados).toHaveLength(0);
  });

  test('sem webhook proprio e erro de cadastro: visivel, mas fora da fila', async () => {
    const { env, exec } = cenario();
    exec(`UPDATE tenant_config SET pulseboard_url = NULL WHERE tenant_id = 1`);
    const r = await avisarLeadNoGrupo(env, 1, task());
    expect(r.status).toBe('erro');
    expect(r.retentar).toBe(false);
    expect(enviados).toHaveLength(0);
  });

  test('rota nao mapeada nao volta para a fila', async () => {
    const { env } = cenario();
    vi.stubGlobal('fetch', async () => new Response(
      '{"ok":true,"sent":0,"skipped":["lead_index_0: rota_nao_mapeada (page_id=vazio; codi_id=000)"]}',
      { status: 200 },
    ));
    const r = await avisarLeadNoGrupo(env, 1, task());
    expect(r.status).toBe('erro');
    expect(r.retentar).toBe(false);
    expect(r.motivo).toContain('nao tem rota');
  });

  test('Pulseboard fora do ar volta para a fila', async () => {
    const { env } = cenario();
    vi.stubGlobal('fetch', async () => new Response('bad gateway', { status: 502 }));
    const r = await avisarLeadNoGrupo(env, 1, task());
    expect(r.status).toBe('erro');
    expect(r.retentar).not.toBe(false);
  });
});

describe('aviso barrado pela Pulseboard porque outro caminho ja avisou', () => {
  const DUPLICADO = '{"ok":true,"sent":0,"skipped":["lead_index_0: duplicado (Persianas Paulista - Mensagem)"]}';

  test('lead que o quiz ja avisou fica ignorado, sem voltar para a fila', async () => {
    // Persianas, 22/09/2026: 8 leads do quiz/formulario do Meta chamaram no
    // WhatsApp horas depois. A Pulseboard barrou a repeticao (de proposito) e o
    // painel mostrou 8 erros, cada um retentado 6 vezes.
    const { env, consultar } = cenario();
    vi.stubGlobal('fetch', async () => new Response(DUPLICADO, { status: 200 }));

    const r = await avisarLeadNoGrupo(env, 1, task());
    expect(r.status).toBe('ignorado');
    expect(r.motivo).toContain('outro caminho');

    const linha = consultar<{ status: string; erro: string }>(
      'SELECT status, erro FROM group_notifications WHERE tenant_id = 1',
    )[0]!;
    expect(linha.status).toBe('ignorado');
    expect(linha.erro).toContain('outro caminho');
  });

  test('a barra nao se desfaz: o mesmo card nao tenta de novo', async () => {
    const { env } = cenario();
    let chamadas = 0;
    vi.stubGlobal('fetch', async () => {
      chamadas++;
      return new Response(DUPLICADO, { status: 200 });
    });
    await avisarLeadNoGrupo(env, 1, task());
    const r = await avisarLeadNoGrupo(env, 1, task());
    expect(r.status).toBe('ignorado');
    expect(chamadas).toBe(1);
  });

  test('aviso segurado esperando a sequencia da planilha conta como enviado', async () => {
    const { env, consultar } = cenario();
    vi.stubGlobal('fetch', async () => new Response(
      '{"ok":true,"sent":0,"skipped":[],"aguardando_sequencia":1}', { status: 200 },
    ));
    const r = await avisarLeadNoGrupo(env, 1, task());
    expect(r.status).toBe('ok');
    expect(consultar<{ status: string }>('SELECT status FROM group_notifications WHERE tenant_id = 1')[0]!.status)
      .toBe('enviado');
  });
});

describe('card sem protocolo ainda (Vita, setembro: 8 de 10 avisos sairam "Direto")', () => {
  test('primeiras entregas esperam a atribuicao em vez de avisar como Direto', async () => {
    const { env, consultar } = cenario();
    const r = await avisarLeadNoGrupo(env, 1, task({ custom_attributes: {} }), { tentativa: 1 });

    expect(r.status).toBe('erro');
    expect(r.adiar).toBe(true);
    expect(enviados).toHaveLength(0);
    // nada reservado: a proxima entrega ainda pode avisar
    expect(consultar('SELECT * FROM group_notifications')).toHaveLength(0);
  });

  test('acha o protocolo pela conversa e avisa com canal Google e URL', async () => {
    const { env, exec, consultar } = cenario();
    exec(`INSERT INTO leads (tenant_id, protocol, nome, phone_e164, gclid, page_url)
          VALUES (1, 'VITA-MU5I8BRH4IZJ', 'Marcia Ribeiro De Souza', '+5542999063333', 'Cj0KC',
                  'https://audicao.vitaaudio.com.br/aparelho-auditivo?gclid=x')`);
    // a atribuicao grava a conversa (display 28) antes de mexer no Chatwoot
    exec(`INSERT INTO conversations (tenant_id, cw_conversation_id, protocol) VALUES (1, 28, 'VITA-MU5I8BRH4IZJ')`);

    const r = await avisarLeadNoGrupo(env, 1, task({ custom_attributes: {} }), { tentativa: 1 });

    expect(r.status).toBe('ok');
    expect(enviados[0]!.Canal).toBe('Campanha de Mensagem - Google');
    expect(enviados[0]!.URL).toBe('https://audicao.vitaaudio.com.br/aparelho-auditivo');
    expect(enviados[0]!.nome).toBe('Marcia Ribeiro De Souza');
    expect(consultar<{ chave: string }>('SELECT chave FROM group_notifications')[0]!.chave).toBe('VITA-MU5I8BRH4IZJ');
  });

  test('o id interno da conversa nao se confunde com o numero da tela', async () => {
    const { env, exec } = cenario();
    // conversa de OUTRO lead cujo numero de tela coincide com o id interno do card
    exec(`INSERT INTO conversations (tenant_id, cw_conversation_id, protocol) VALUES (1, 754, 'VITA-OUTRO')`);
    const r = await avisarLeadNoGrupo(env, 1, task({ custom_attributes: {} }), { tentativa: 1 });
    expect(r.adiar).toBe(true);
  });
});

describe('card que entra no funil sem os atributos do lead', () => {
  // Persianas, 07/10/2026 (conversa 910): a atribuicao rodou no mesmo segundo
  // em que a conversa nasceu, e o card so' foi criado meio segundo depois. O
  // webhook da mensagem veio sem `kanban_task`, a atribuicao nao teve card onde
  // gravar, e o card ficou sem protocolo e sem UTM. Em 08/10 eram 130 cards
  // assim nos cinco funis.
  let chamadas: Array<{ url: string; metodo: string; corpo: Record<string, unknown> | null }>;

  function stub(atributosDaConversa: Record<string, string>) {
    chamadas = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const u = String(url);
      const metodo = init.method ?? 'GET';
      const corpo = init.body ? JSON.parse(String(init.body)) : null;
      chamadas.push({ url: u, metodo, corpo });
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
      if (u.includes('/conversations/28/messages')) return json({ payload: [] });
      if (u.includes('/conversations/28')) return json({ id: 28, custom_attributes: atributosDaConversa });
      if (u.includes('/kanban/tasks/719')) return json({ id: 719, board_step_id: 50, custom_attributes: {} });
      return new Response('ok', { status: 200 });
    });
  }

  function comChatwoot() {
    const c = cenario();
    (c.env as unknown as Record<string, string>).CHATWOOT_API_TOKEN = 't';
    c.exec(`INSERT INTO conversations (tenant_id, cw_conversation_id, protocol) VALUES (1, 28, 'PERSI-MUYIE0GC6DMJ')`);
    return c;
  }

  const gravacoesNoCard = () =>
    chamadas.filter((c) => c.metodo === 'PUT' && c.url.endsWith('/kanban/tasks/719'));

  test('copia protocolo e UTM da conversa para o card', async () => {
    stub({ protocolo: 'PERSI-MUYIE0GC6DMJ', gclid: 'Cj0KC', utm_source: 'google', utm_campaign: '[Search] Rolo', funil: 'Lead' });
    const { env } = comChatwoot();

    await avisarLeadNoGrupo(env, 1, task({ custom_attributes: {} }), { tentativa: 1 });

    const [put] = gravacoesNoCard();
    expect(put).toBeDefined();
    const attrs = (put!.corpo!.task as { custom_attributes: Record<string, string> }).custom_attributes;
    expect(attrs).toMatchObject({
      protocolo: 'PERSI-MUYIE0GC6DMJ', gclid: 'Cj0KC', utm_source: 'google', utm_campaign: '[Search] Rolo',
    });
    // `funil` e' da conversa (o atuador da promocao), nao do card
    expect(attrs).not.toHaveProperty('funil');
  });

  test('conversa sem os atributos ainda leva o protocolo achado no banco', async () => {
    stub({});
    const { env } = comChatwoot();

    await avisarLeadNoGrupo(env, 1, task({ custom_attributes: {} }), { tentativa: 1 });

    const attrs = (gravacoesNoCard()[0]!.corpo!.task as { custom_attributes: Record<string, string> }).custom_attributes;
    expect(attrs).toEqual({ protocolo: 'PERSI-MUYIE0GC6DMJ' });
  });

  test('card que ja tem protocolo nao e regravado', async () => {
    stub({ protocolo: 'PERS-1720000000000-ABC' });
    const { env } = comChatwoot();

    await avisarLeadNoGrupo(env, 1, task());

    expect(gravacoesNoCard()).toHaveLength(0);
  });

  test('completa o card mesmo quando o grupo ja foi avisado', async () => {
    stub({ protocolo: 'PERSI-MUYIE0GC6DMJ' });
    const { env, exec } = comChatwoot();
    exec(`INSERT INTO group_notifications (tenant_id, chave, task_id, protocolo, status)
          VALUES (1, 'PERSI-MUYIE0GC6DMJ', 719, 'PERSI-MUYIE0GC6DMJ', 'enviado')`);

    const r = await avisarLeadNoGrupo(env, 1, task({ custom_attributes: {} }), { tentativa: 1 });

    expect(r.motivo).toContain('ja avisado');
    expect(gravacoesNoCard()).toHaveLength(1);
  });

  test('falha ao gravar no card nao impede o aviso', async () => {
    chamadas = [];
    const pulseboard: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (String(url).startsWith('https://cw.teste')) return new Response('fora', { status: 500 });
      pulseboard.push(JSON.parse(String(init.body)));
      return new Response('ok', { status: 200 });
    });
    const { env } = comChatwoot();

    const r = await avisarLeadNoGrupo(env, 1, task({ custom_attributes: {} }), { tentativa: 1 });

    expect(r.status).toBe('ok');
    expect(pulseboard).toHaveLength(1);
  });

  describe('card antigo de uma volta: nunca herda o ciclo novo pela conversa', () => {
    // A volta #1 do card 719 abriu o card 800 com PERSI-MUYIE0GC6DMJ-R1, e a
    // conversa 28 ja' e' do ciclo novo, no banco e nos atributos. O card 719
    // perdeu o atributo `protocolo` e alguem o mexe depois da volta.
    const NOVO = 'PERSI-MUYIE0GC6DMJ-R1';

    function comVolta(protocoloAnterior: string | null) {
      stub({ protocolo: NOVO, gclid: 'Cj0KC', utm_source: 'google' });
      const c = comChatwoot();
      c.exec(`UPDATE conversations SET protocol = '${NOVO}', task_id = 800 WHERE cw_conversation_id = 28`);
      c.exec(`INSERT INTO retornos (tenant_id, cw_conversation_id, n, task_anterior, task_novo, protocolo_anterior, protocolo_novo, status)
              VALUES (1, 28, 1, '719', '800', ${protocoloAnterior ? `'${protocoloAnterior}'` : 'NULL'}, '${NOVO}', 'feito')`);
      // o grupo ja' soube do ciclo antigo por este card
      c.exec(`INSERT INTO group_notifications (tenant_id, chave, task_id, protocolo, status)
              VALUES (1, 'PERSI-MUYIE0GC6DMJ', 719, 'PERSI-MUYIE0GC6DMJ', 'enviado')`);
      return c;
    }

    test('sem o atributo, vale o protocolo do ciclo dele, e nada e gravado no card', async () => {
      const { env } = comVolta('PERSI-MUYIE0GC6DMJ');

      const r = await avisarLeadNoGrupo(env, 1, task({ custom_attributes: {} }), { tentativa: 1 });

      expect(r).toEqual({ status: 'ignorado', motivo: 'grupo ja avisado sobre PERSI-MUYIE0GC6DMJ' });
      expect(gravacoesNoCard()).toEqual([]);
      expect(JSON.stringify(chamadas.map((c) => c.corpo))).not.toContain(NOVO);
    });

    test('o ciclo dele nao tinha protocolo: sem protocolo, sem esperar e sem gravar no card', async () => {
      const { env, consultar } = comVolta(null);

      const r = await avisarLeadNoGrupo(env, 1, task({ custom_attributes: {} }), { tentativa: 1 });

      expect(r.adiar).toBeUndefined();
      expect(gravacoesNoCard()).toEqual([]);
      expect(JSON.stringify(chamadas.map((c) => c.corpo))).not.toContain(NOVO);
      expect(consultar<{ chave: string }>('SELECT chave FROM group_notifications ORDER BY chave')
        .map((g) => g.chave)).not.toContain(NOVO);
    });
  });
});

describe('nome no aviso', () => {
  test('nome de perfil sem letra vira o aviso claro', async () => {
    const { env } = cenario();
    await avisarLeadNoGrupo(env, 1, task({ contacts: [{ name: '😊', phone_number: '+5511954687762' }], title: '' }));
    expect(enviados[0]!.nome).toBe('Sem nome no WhatsApp');
  });

  test('telefone no lugar do nome vira o aviso claro', async () => {
    const { env } = cenario();
    await avisarLeadNoGrupo(env, 1, task({ contacts: [{ name: '5519999360206', phone_number: '+5519999360206' }], title: '' }));
    expect(enviados[0]!.nome).toBe('Sem nome no WhatsApp');
  });

  test('numero da propria empresa nao avisa', async () => {
    const { env, exec } = cenario();
    exec(`UPDATE tenant_config SET numeros_proprios = '["5519990177608"]' WHERE tenant_id = 1`);
    const r = await avisarLeadNoGrupo(env, 1, task({ contacts: [{ name: 'Vita Audio Aparelhos Auditivos', phone_number: '+5519990177608' }] }));
    expect(r.status).toBe('ignorado');
    expect(enviados).toHaveLength(0);
  });
});

describe('mensagem que chegou muito depois do clique (Martinelli, 06 a 09/11/2026)', () => {
  test('avisa o grupo com a hora do clique, nao com a de chegada', async () => {
    // 07 e 08/11: 11 leads reais com a entrega atrasada ficaram sem aviso porque
    // eram descartados. O lead e' real; o que estava errado era so' a hora.
    const { env, exec } = cenario();
    exec(`INSERT INTO leads (tenant_id, protocol, nome, gclid, page_url, created_at)
          VALUES (1, 'PERS-1720000000000-ABC', 'Carol Nunes', 'Cj0KC', 'https://x.com.br/',
                  datetime('now', '-44 hours'))`);

    const r = await avisarLeadNoGrupo(env, 1, task());

    expect(r.status).toBe('ok');
    expect(enviados).toHaveLength(1);
    const atraso = Date.now() - Date.parse(String(enviados[0]!.data_evento));
    expect(Math.round(atraso / 3600_000)).toBe(44);
  });

  test('linha antiga gravada como ignorada continua barrando o card (sem aviso duplicado)', async () => {
    const { env, exec, consultar } = cenario();
    exec(`INSERT INTO group_notifications (tenant_id, chave, protocolo, status, erro)
          VALUES (1, 'PERS-1720000000000-ABC', 'PERS-1720000000000-ABC', 'ignorado',
                  'mensagem chegou 44 h depois do clique: entrega atrasada, nao e'' lead novo para o grupo')`);

    const r = await avisarLeadNoGrupo(env, 1, task());

    expect(r.status).toBe('ignorado');
    expect(r.motivo).toContain('44 h depois do clique');
    expect(enviados).toHaveLength(0);
    const [linha] = consultar<{ status: string }>('SELECT status FROM group_notifications');
    expect(linha!.status).toBe('ignorado');
  });
});
