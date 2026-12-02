import { casarRespostaAutomatica, JANELA_AUTOMATICA_S } from './respostasAutomaticas';

/**
 * Quanto o lead esperou pela primeira resposta DE GENTE.
 *
 * O numero do Chatwoot (`avg_first_response_time`) nao serve para isso, por dois
 * motivos medidos em 30 dias (02/12/2026): qualquer mensagem enviada conta, e a
 * saudacao automatica deixava a mediana de tres clientes em 0 min; e e' uma
 * media corrida, em que poucos leads de sexta a noite respondidos na segunda
 * levavam a Vita para 12 h. Aqui a automatica fica de fora e o resumo e' a
 * mediana, com o expediente separado do resto.
 */

/**
 * Ate quantos segundos depois do lead a mensagem e' da maquina em QUALQUER
 * cliente. A automacao sai de 0 a 3 s e a atendente mais rapida levou 11 s (ver
 * `JANELA_AUTOMATICA_S`). Quem tem o botao de mensagem automatica ligado usa a
 * janela maior.
 */
export const JANELA_DE_MAQUINA_S = 5;

/** Expediente unico para todos os clientes: segunda a sexta, das 8h as 18h. */
const ABRE = 8;
const FECHA = 18;

/** "Respondido rapido": a faixa que a pagina mostra ao lado da mediana. */
const RAPIDO_S = 900;

export interface MensagemMedida {
  id: number;
  /** 0 = do lead, 1 = enviada, 2 = atividade, 3 = modelo */
  message_type: number;
  created_at: number;
  private?: boolean;
  content?: string | null;
  sender?: { type?: string } | null;
  content_attributes?: { automation_rule_id?: unknown } | null;
}

export interface Medicao {
  /** Primeira mensagem do lead; null = ele nao escreveu, ou a equipe abriu a conversa. */
  leadEm: number | null;
  respostaEm: number | null;
}

/** Le a conversa desde o comeco e acha quando o lead chegou e quando alguem respondeu. */
export function medirPrimeiraResposta(
  mensagens: MensagemMedida[],
  cliente: { frases: Array<{ frase: string }>; temAutomatica: boolean },
): Medicao {
  const janela = cliente.temAutomatica ? JANELA_AUTOMATICA_S : JANELA_DE_MAQUINA_S;
  const ordem = mensagens.filter((m) => !m.private).sort((a, b) => a.created_at - b.created_at || a.id - b.id);
  let leadEm: number | null = null;
  // Enquanto o lead nao escreve, o relogio da automacao parte da abertura da conversa.
  let gatilho = ordem[0]?.created_at ?? 0;

  for (const m of ordem) {
    if (m.message_type === 0) {
      leadEm ??= m.created_at;
      gatilho = m.created_at;
      continue;
    }
    if (m.message_type !== 1) continue;
    const daMaquina =
      m.created_at - gatilho <= janela ||
      m.sender?.type === 'agent_bot' ||
      !!m.content_attributes?.automation_rule_id ||
      casarRespostaAutomatica(m.content, cliente.frases) !== null;
    if (daMaquina) continue;
    // Alguem da equipe escreveu antes do lead: nao ha' espera a medir.
    return leadEm === null ? { leadEm: null, respostaEm: null } : { leadEm, respostaEm: m.created_at };
  }
  return { leadEm, respostaEm: null };
}

/** O lead chegou de segunda a sexta, das 8h as 18h, no fuso do cliente? */
export function noExpediente(quando: number, tzHoras: number): boolean {
  const d = new Date((quando + tzHoras * 3600) * 1000);
  const dia = d.getUTCDay();
  const hora = d.getUTCHours();
  return dia >= 1 && dia <= 5 && hora >= ABRE && hora < FECHA;
}

export interface LinhaDeResposta {
  lead_em: number;
  resposta_em: number | null;
}

export interface FaixaDeResposta {
  leads: number;
  semResposta: number;
  /** Segundos em que METADE dos leads ja' tinha resposta; null = nem metade teve. */
  mediana: number | null;
  /** De 0 a 1; null = nenhum lead na faixa. */
  ate15min: number | null;
}

export interface ResumoDeRespostas {
  todos: FaixaDeResposta;
  expediente: FaixaDeResposta;
  fora: FaixaDeResposta;
}

function faixa(linhas: LinhaDeResposta[]): FaixaDeResposta {
  const total = linhas.length;
  if (!total) return { leads: 0, semResposta: 0, mediana: null, ate15min: null };
  const esperas = linhas
    .filter((l) => l.resposta_em !== null)
    .map((l) => l.resposta_em! - l.lead_em)
    .sort((a, b) => a - b);
  return {
    leads: total,
    semResposta: total - esperas.length,
    // O meio e' contado sobre TODOS os leads: quem ficou sem resposta vai para o
    // fim da fila. Tira-lo da conta premiaria quem nao responde.
    mediana: esperas[Math.floor((total - 1) / 2)] ?? null,
    ate15min: esperas.filter((s) => s <= RAPIDO_S).length / total,
  };
}

export function resumirRespostas(linhas: LinhaDeResposta[], o: { tz: number; agora: number }): ResumoDeRespostas {
  // O lead que acabou de chegar ainda esta' dentro do prazo: nao e' "sem resposta".
  const valem = linhas.filter((l) => l.resposta_em !== null || o.agora - l.lead_em >= RAPIDO_S);
  return {
    todos: faixa(valem),
    expediente: faixa(valem.filter((l) => noExpediente(l.lead_em, o.tz))),
    fora: faixa(valem.filter((l) => !noExpediente(l.lead_em, o.tz))),
  };
}
