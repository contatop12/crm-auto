import type { Env, QueueMessage } from '../env';
import { eventoPorId, marcarEvento } from '../db/queries';
import { avisarLeadNoGrupo } from '../pipelines/kanbanTask';
import { atribuirLead } from '../pipelines/leadMessage';
import { registrarLeadGoogle, EVENTO_GOOGLE_LEAD_FORM } from '../pipelines/googleLead';
import { registrarClique } from '../pipelines/click';
import { moverPelaResposta } from '../pipelines/sellerMessage';
import { enviarConversao } from '../pipelines/stageChanged';
import { registrarLeadMeta } from '../pipelines/metaLead';
import { enviarEventoMeta } from '../pipelines/metaCapi';
import { espelharEtapaNaGeral } from '../pipelines/etapaPlanilha';
import { telefoneNoTituloDoCard } from '../pipelines/tituloCard';
import { voltarDoPendente } from '../pipelines/pendente';
import { medirResposta } from '../pipelines/primeiraResposta';
import { atribuirEmRodizio } from '../pipelines/rodizio';
import { alertarContatoDuplicado } from '../pipelines/contatoDuplicado';
import { abrirRetorno } from '../pipelines/retorno';
import {
  agendarCliquePeloHorario,
  ligarCliquePeloHorario,
  EVENTO_CLIQUE_PELO_HORARIO,
} from '../pipelines/cliquePeloHorario';
import {
  agendarLinkDaConversa,
  entregarLinkDaConversa,
  EVENTO_CONVERSA_DO_FORMULARIO,
} from '../pipelines/conversaDoFormulario';

/**
 * Consumidor da fila — onde o trabalho real acontece.
 *
 * Substitui o `Wait 25s` do n8n: quando o card do board de entrada ainda nao
 * existe, a mensagem e' devolvida a fila com `retry()` e o backoff cuida do
 * resto, em vez de dormir um tempo fixo torcendo para dar certo.
 *
 * ESTADO: falta so' `conversationCreated`, que registra o evento como
 * `ignorado` com o motivo explicito — a tela de Eventos mostra o que chegou e
 * o que ainda nao tem tratamento.
 */

type Resultado = {
  status: 'ok' | 'ignorado' | 'erro';
  motivo: string;
  /** `false` = erro que nao melhora sozinho; fica visivel, mas sai da fila. */
  retentar?: boolean;
  /** Ainda nao da' para decidir (ex.: card sem protocolo): espera e volta. */
  adiar?: boolean;
};

/** Espera de quem pediu `adiar` — o tempo de a atribuicao da conversa gravar. */
const ESPERA_ADIADA_S = 20;

async function processar(msg: QueueMessage, env: Env, payload: string, tentativa = 1): Promise<Resultado> {
  switch (msg.source) {
    case 'click': {
      // cabeca da corrente: sem a linha em `leads`, o protocolo que o lead
      // manda depois nao casa com nada
      const r = await registrarClique(env, msg.tenantId, payload);
      // Formulario/quiz: a conversa do Chatwoot nasce segundos depois, e o aviso
      // do grupo precisa do link dela. So' na primeira entrega; engole o proprio
      // erro, o clique ja' esta' gravado.
      if (r.status === 'ok' && tentativa === 1) await agendarLinkDaConversa(env, msg.tenantId, payload);
      return r;
    }

    case 'chatwoot':
      // Toda mensagem traz o telefone: o card troca o nome do perfil por ele.
      // So' na primeira entrega — a retentativa traz o mesmo retrato da conversa.
      if (tentativa === 1 && /^message_/.test(msg.eventType)) {
        await telefoneNoTituloDoCard(env, msg.tenantId, payload);
        // lead que respondeu sai de "Pendente"
        await voltarDoPendente(env, msg.tenantId, payload);
        // quanto o lead esperou por gente (Visao geral). Engole o proprio erro.
        await medirResposta(env, msg.tenantId, payload);
      }
      // Lead novo sem responsavel: rodizio entre os atendentes da caixa. Engole
      // o proprio erro: a atribuicao abaixo nao pode cair por ele.
      if (tentativa === 1 && msg.eventType === 'message_incoming') {
        await atribuirEmRodizio(env, msg.tenantId, payload);
      }
      // Resposta automatica do cliente abrindo uma conversa nova: a primeira
      // mensagem do lead pode ter se perdido, e com ela o protocolo. Agenda a
      // conferencia pelo horario do clique. Engole o proprio erro.
      if (tentativa === 1 && msg.eventType === 'message_outgoing') {
        await agendarCliquePeloHorario(env, msg.tenantId, payload);
      }
      switch (msg.eventType) {
        case EVENTO_CLIQUE_PELO_HORARIO:
          // agendado acima: liga a conversa que abriu so' com a resposta
          // automatica ao unico clique sem telefone do horario
          return ligarCliquePeloHorario(env, msg.tenantId, payload, { tentativa });
        case EVENTO_CONVERSA_DO_FORMULARIO:
          // agendado pelo clique de formulario/quiz: acha a conversa do lead e
          // entrega o link a Pulseboard
          return entregarLinkDaConversa(env, msg.tenantId, payload, { tentativa });
        case 'conversation_created':
          return {
            status: 'ignorado',
            motivo: 'pipeline conversationCreated ainda nao implementado (Fase 3)',
          };
        case 'message_created':
          // Onde a atribuicao acontece: le o protocolo da mensagem, acha o
          // clique e escreve origem, UTMs e etiquetas na conversa e no card.
          // `tentativa`: o lead da Meta sem clique espera a Evolution uma vez
          return atribuirLead(env, msg.tenantId, payload, { tentativa });
        case 'message_incoming': {
          // Lead que volta depois de Ganho/Perda (prazo em `retorno_dias`): card
          // novo e ciclo novo, ja' atribuido. Em toda entrega: a retentativa
          // retoma a volta de onde parou.
          const volta = await abrirRetorno(env, msg.tenantId, payload, { tentativa });
          const r = volta ?? (await atribuirLead(env, msg.tenantId, payload, { tentativa }));
          // Alerta de contato em dois numeros: so' lead do Google Ads, entao
          // depois da atribuicao (ela grava se a conversa veio de anuncio) e do
          // rodizio (o texto traz o responsavel). Adiado = origem ainda em
          // aberto; a volta da fila alerta. Repetir nao manda em dobro
          // (`alertas_duplicado`), e o alerta engole o proprio erro.
          if (!r.adiar) await alertarContatoDuplicado(env, msg.tenantId, payload);
          return r;
        }
        case 'message_outgoing':
          // move o card pela frase do vendedor e captura o valor da proposta
          return moverPelaResposta(env, msg.tenantId, payload);
        default:
          return { status: 'ignorado', motivo: `evento sem pipeline: ${msg.eventType}` };
      }

    case 'meta':
      // So' grava. O lead do formulario nao teve conversa nem card ainda; o
      // cruzamento acontece quando ele aparecer no WhatsApp.
      // o formulario do Google entra pela mesma origem; o tipo separa
      if (msg.eventType === EVENTO_GOOGLE_LEAD_FORM) return registrarLeadGoogle(env, msg.tenantId, payload);
      return registrarLeadMeta(env, msg.tenantId, payload);

    case 'kanban':
      // `conversao` vem das regras de etapa avancada (Qualificado, Compra).
      // Avisar o grupo aqui anunciaria como "lead novo" quem ja fechou.
      if (msg.eventType === 'kanban_conversao') {
        return enviarConversao(env, msg.tenantId, payload);
      }
      // Envio a Meta: criado pela etapa do funil, uma execucao por evento
      if (msg.eventType === 'meta_capi') {
        return enviarEventoMeta(env, msg.tenantId, payload);
      }
      // Regra generica do board: a etapa do card vai para a coluna Status da
      // Geral. Nada de aviso nem conversao — isso e' das outras regras.
      if (msg.eventType === 'kanban_etapa') {
        return espelharEtapaNaGeral(env, msg.tenantId, payload);
      }
      return avisarLeadNoGrupo(env, msg.tenantId, payload, { tentativa });

    default:
      return { status: 'ignorado', motivo: `origem desconhecida: ${msg.source}` };
  }
}

export async function consumir(batch: MessageBatch<QueueMessage>, env: Env): Promise<void> {
  for (const m of batch.messages) {
    try {
      const evento = await eventoPorId(env.DB, m.body.eventId);
      if (!evento) {
        // evento sumiu do banco: retentar nao ajuda
        m.ack();
        continue;
      }

      const r = await processar(m.body, env, evento.payload, m.attempts);

      // Adiado nao e' erro: fica 'processando' (nao pinta o painel de vermelho)
      // e volta para a fila daqui a pouco.
      if (r.adiar) {
        await marcarEvento(env.DB, m.body.eventId, 'processando', r.motivo);
        m.retry({ delaySeconds: ESPERA_ADIADA_S });
        continue;
      }

      await marcarEvento(env.DB, m.body.eventId, r.status, r.motivo);

      // 'erro' e' falha possivelmente transitoria (Pulseboard fora do ar, por
      // exemplo): devolve a fila para o backoff tentar de novo. 'ok' e
      // 'ignorado' sao definitivos.
      //
      // `retentar: false` e' o meio-termo que faltava: erro de CADASTRO, que
      // continua visivel no painel mas nao volta para a fila. Um webhook sem
      // rota nao se cadastra sozinho — retentar so' gastava tentativa e mantinha
      // o cliente vermelho sem caminho de saida.
      if (r.status === 'erro' && r.retentar !== false) m.retry();
      else m.ack();
    } catch (e) {
      // Erro transitorio (Chatwoot fora do ar, card ainda nao criado): devolve a
      // fila. Depois de `max_retries` a mensagem cai na DLQ e fica visivel.
      await marcarEvento(env.DB, m.body.eventId, 'erro', (e as Error).message).catch(() => {});
      m.retry();
    }
  }
}
