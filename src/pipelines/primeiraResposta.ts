import type { Env } from '../env';
import { ChatwootClient } from '../clients/chatwoot';
import { medirPrimeiraResposta } from '../domain/primeiraResposta';

/**
 * Conversa criada ha' mais que isto e sem linha ja' estava em andamento quando a
 * medicao comecou: a mensagem de agora nao e' o lead chegando.
 */
const CONVERSA_NOVA_S = 2 * 86400;

/**
 * Anota em `primeiras_respostas` quando o lead chegou e quando a equipe respondeu.
 *
 * Quase toda mensagem para na primeira consulta (pela chave): so' pergunta ao
 * Chatwoot na primeira mensagem de uma conversa nova e nas enviadas enquanto o
 * lead ainda espera. Le a conversa do comeco em vez de confiar no evento, entao
 * evento fora de ordem ou perdido se acerta na mensagem seguinte.
 *
 * E' so' estatistica: toda falha vira log e nunca derruba a atribuicao.
 */
export async function medirResposta(env: Env, tenantId: number, payload: string): Promise<void> {
  let conversa: number | null = null;
  try {
    const p = obj(JSON.parse(payload));
    if (!p || p.private === true) return;
    const chegou = p.message_type === 'incoming';
    if (!chegou && p.message_type !== 'outgoing') return;

    const conv = obj(p.conversation);
    conversa = num(conv?.id);
    if (!conversa) return;

    const linha = await env.DB.prepare(
      'SELECT lead_em, resposta_em FROM primeiras_respostas WHERE tenant_id = ? AND cw_conversation_id = ?',
    )
      .bind(tenantId, conversa)
      .first<{ lead_em: number | null; resposta_em: number | null }>();
    if (linha) {
      // aberta pela equipe, ja' respondida, ou o lead insistindo: nada a medir
      if (linha.lead_em === null || linha.resposta_em !== null || chegou) return;
    } else {
      if (!chegou) return;
      const criada = num(conv?.created_at);
      const em = Date.parse(String(p.created_at ?? '')) / 1000;
      if (!criada || !Number.isFinite(em) || em - criada > CONVERSA_NOVA_S) return;
    }

    const cfg = await env.DB.prepare(
      'SELECT cw_account_id, tem_mensagem_automatica FROM tenant_config WHERE tenant_id = ?',
    )
      .bind(tenantId)
      .first<{ cw_account_id: number | null; tem_mensagem_automatica: number }>();
    if (!cfg?.cw_account_id) return;
    const { results: frases } = await env.DB.prepare('SELECT frase FROM respostas_automaticas WHERE tenant_id = ?')
      .bind(tenantId)
      .all<{ frase: string }>();

    const mensagens = await ChatwootClient.fromEnv(env).primeirasMensagens(cfg.cw_account_id, conversa);
    const m = medirPrimeiraResposta(mensagens, { frases, temAutomatica: !!cfg.tem_mensagem_automatica });

    await env.DB.prepare(
      `INSERT INTO primeiras_respostas (tenant_id, cw_conversation_id, cw_inbox_id, lead_em, resposta_em)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, cw_conversation_id) DO UPDATE SET
         lead_em = excluded.lead_em, resposta_em = COALESCE(excluded.resposta_em, resposta_em)`,
    )
      .bind(tenantId, conversa, num(obj(p.inbox)?.id) ?? num(conv?.inbox_id), m.leadEm, m.respostaEm)
      .run();
  } catch (e) {
    console.log(JSON.stringify({ acao: 'primeira_resposta_falhou', conversa, erro: (e as Error).message.slice(0, 200) }));
  }
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
