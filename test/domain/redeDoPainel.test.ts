import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/* eslint-disable @typescript-eslint/no-explicit-any */
function carregar(responder: () => { ok: boolean; status?: number; corpo?: unknown }) {
  const janela: Record<string, any> = {};
  const pedidos: string[] = [];
  const relogio = { agora: 1000 };
  vm.runInNewContext(readFileSync('panel/chatwoot-rede.js', 'utf8'), {
    window: janela,
    Date: { now: () => relogio.agora },
    fetch: async (u: string) => {
      pedidos.push(u);
      const r = responder();
      return { ok: r.ok, status: r.status ?? 200, json: async () => r.corpo };
    },
  });
  return { pegar: janela.__p12Rede.pegar as (c: string, h: object, ms: number) => Promise<unknown>, pedidos, relogio };
}

describe('pedido dividido entre os scripts do painel', () => {
  test('tres pedidos juntos viram um, e a resposta vale pelo prazo', async () => {
    const { pegar, pedidos, relogio } = carregar(() => ({ ok: true, corpo: { boards: [1] } }));
    const r = await Promise.all([pegar('/b', { uid: 'a' }, 30000), pegar('/b', { uid: 'a' }, 30000), pegar('/b', { uid: 'a' }, 30000)]);
    expect(r).toEqual([{ boards: [1] }, { boards: [1] }, { boards: [1] }]);
    await pegar('/b', { uid: 'a' }, 30000);
    expect(pedidos).toHaveLength(1);
    relogio.agora += 30001;
    await pegar('/b', { uid: 'a' }, 30000);
    expect(pedidos).toHaveLength(2);
  });

  test('outro usuario no mesmo navegador nao recebe a resposta do anterior', async () => {
    const { pegar, pedidos } = carregar(() => ({ ok: true, corpo: {} }));
    await pegar('/b', { uid: 'a' }, 30000);
    await pegar('/b', { uid: 'outro' }, 30000);
    expect(pedidos).toHaveLength(2);
  });

  test('erro nao fica guardado', async () => {
    let ok = false;
    const { pegar, pedidos } = carregar(() => ({ ok, status: 500, corpo: 1 }));
    await expect(pegar('/b', {}, 30000)).rejects.toThrow('HTTP 500');
    ok = true;
    expect(await pegar('/b', {}, 30000)).toBe(1);
    expect(pedidos).toHaveLength(2);
  });
});
