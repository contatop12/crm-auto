import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { fakeD1 } from '../helpers/fakeD1';
import { medirResposta } from '../../src/pipelines/primeiraResposta';
import type { Env } from '../../src/env';

const T0 = Date.parse('2026-12-02T13:00:00Z') / 1000;

function cenario(automatica = 0) {
  const { d1, exec, consultar } = fakeD1();
  exec(`INSERT INTO tenants (id, slug, nome, ativo) VALUES (3, 'vita', 'Vita', 1)`);
  exec(
    `INSERT INTO tenant_config (tenant_id, cw_account_id, cw_board_funil_id, ingest_key, tem_mensagem_automatica)
     VALUES (3, 2, 7, 'k', ${automatica})`,
  );
  return {
    env: { DB: d1, CHATWOOT_BASE_URL: 'https://cw.teste', CHATWOOT_API_TOKEN: 'tok' } as unknown as Env,
    exec,
    linhas: () => consultar('SELECT cw_conversation_id AS c, cw_inbox_id AS i, lead_em AS l, resposta_em AS r FROM primeiras_respostas'),
  };
}

const msg = (o: { tipo?: 'incoming' | 'outgoing'; em?: number; criada?: number; privada?: boolean } = {}) =>
  JSON.stringify({
    id: 1,
    message_type: o.tipo ?? 'incoming',
    private: o.privada ?? false,
    created_at: new Date((o.em ?? T0) * 1000).toISOString(),
    inbox: { id: 11 },
    conversation: { id: 900, inbox_id: 11, created_at: o.criada ?? T0 },
  });

let conversa: unknown[];
let pedidos: string[];
beforeEach(() => {
  conversa = [];
  pedidos = [];
  vi.stubGlobal('fetch', async (url: string) => {
    pedidos.push(String(url));
    return Response.json({ payload: conversa });
  });
});
afterEach(() => vi.unstubAllGlobals());

const lead = (id: number, em: number) => ({ id, message_type: 0, created_at: em, content: 'oi' });
const saiu = (id: number, em: number) => ({ id, message_type: 1, created_at: em, content: 'Bom dia!' });

describe('medirResposta', () => {
  test('lead escreve, equipe responde: uma linha com os dois horarios', async () => {
    const { env, linhas } = cenario();
    conversa = [lead(1, T0)];
    await medirResposta(env, 3, msg());
    expect(linhas()).toEqual([{ c: 900, i: 11, l: T0, r: null }]);
    conversa = [lead(1, T0), saiu(2, T0 + 400)];
    await medirResposta(env, 3, msg({ tipo: 'outgoing', em: T0 + 400 }));
    expect(linhas()).toEqual([{ c: 900, i: 11, l: T0, r: T0 + 400 }]);
    expect(pedidos[0]).toBe('https://cw.teste/api/v1/accounts/2/conversations/900/messages?after=0');
  });

  test('a saudacao automatica deixa o lead esperando', async () => {
    const { env, linhas } = cenario();
    conversa = [lead(1, T0), saiu(2, T0 + 1)];
    await medirResposta(env, 3, msg());
    await medirResposta(env, 3, msg({ tipo: 'outgoing', em: T0 + 1 }));
    expect(linhas()).toEqual([{ c: 900, i: 11, l: T0, r: null }]);
  });

  test('respondida, nao pergunta mais nada ao Chatwoot', async () => {
    const { env, exec } = cenario();
    exec(`INSERT INTO primeiras_respostas VALUES (3, 900, 11, ${T0}, ${T0 + 60})`);
    await medirResposta(env, 3, msg({ tipo: 'outgoing', em: T0 + 900 }));
    await medirResposta(env, 3, msg({ em: T0 + 950 }));
    expect(pedidos).toEqual([]);
  });

  test('lead insistindo enquanto espera nao gera consulta', async () => {
    const { env, exec } = cenario();
    exec(`INSERT INTO primeiras_respostas VALUES (3, 900, 11, ${T0}, NULL)`);
    await medirResposta(env, 3, msg({ em: T0 + 50 }));
    expect(pedidos).toEqual([]);
  });

  test('conversa antiga sem linha nao vira lead novo', async () => {
    const { env, linhas } = cenario();
    await medirResposta(env, 3, msg({ criada: T0 - 10 * 86400 }));
    expect(linhas()).toEqual([]);
    expect(pedidos).toEqual([]);
  });

  test('conversa aberta pela equipe fica marcada e nao e consultada de novo', async () => {
    const { env, linhas } = cenario();
    conversa = [saiu(1, T0), saiu(2, T0 + 60), lead(3, T0 + 90)];
    await medirResposta(env, 3, msg({ em: T0 + 90 }));
    expect(linhas()).toEqual([{ c: 900, i: 11, l: null, r: null }]);
    await medirResposta(env, 3, msg({ em: T0 + 99 }));
    await medirResposta(env, 3, msg({ tipo: 'outgoing', em: T0 + 120 }));
    expect(pedidos).toHaveLength(1);
  });

  test('a resposta que chega a fila antes da mensagem do lead nao se perde', async () => {
    const { env, linhas } = cenario();
    conversa = [lead(1, T0), saiu(2, T0 + 400)];
    await medirResposta(env, 3, msg({ tipo: 'outgoing', em: T0 + 400 }));
    expect(linhas()).toEqual([]);
    await medirResposta(env, 3, msg());
    expect(linhas()).toEqual([{ c: 900, i: 11, l: T0, r: T0 + 400 }]);
  });

  test('nota interna, corpo ruim e Chatwoot fora do ar nao derrubam a fila', async () => {
    const { env, linhas } = cenario();
    await medirResposta(env, 3, msg({ privada: true }));
    await medirResposta(env, 3, 'nao e json');
    vi.stubGlobal('fetch', async () => new Response('', { status: 500 }));
    await medirResposta(env, 3, msg());
    expect(linhas()).toEqual([]);
  });
});
