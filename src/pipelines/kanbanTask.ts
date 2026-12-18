import type { Env } from '../env';
import { parseKanbanTask } from '../domain/kanbanTask';
import { recuperarRespostasAnteriores } from './sellerMessage';
import { montarCanal, tipoDoCanal } from '../domain/canal';
import { detectOrigin, detectPlatform } from '../domain/platform';
import { normFone } from '../domain/phone';
import { PulseboardClient, ErroPulseboard, type ResultadoAviso } from '../clients/pulseboard';
import { nomeParaExibir, lerNumerosProprios, ehNumeroProprio } from '../domain/nomeLead';
import { ChatwootClient } from '../clients/chatwoot';
import { utmsDoCard } from '../domain/padroes';
import { cicloDoCardAntigo } from '../db/retornos';

/**
 * Quantas entregas do webhook do card esperam o protocolo antes de avisar sem
 * ele. A fila devolve a mensagem em ~20 s; duas esperas cobrem com folga a
 * atribuicao da conversa, que leva poucos segundos.
 */
export const TENTATIVAS_ESPERANDO_PROTOCOLO = 3;

/**
 * Avisa o grupo do cliente quando um lead entra no funil de Ads.
 *
 * Gatilho: webhook da task do Kanban. So conta o board de Ads — o Organico
 * guarda quem ja estava em conversa e quem nao veio de anuncio, entao avisar
 * dali encheria o grupo de ruido.
 *
 * A duplicata e' barrada por `group_notifications`: o webhook dispara em
 * QUALQUER alteracao da task, e um card que sai e volta avisaria de novo.
 */

export interface Resultado {
  status: 'ok' | 'ignorado' | 'erro';
  motivo: string;
  /** `false` = erro de cadastro; fica visivel no painel, mas sai da fila. */
  retentar?: boolean;
  /** Ainda nao da' para decidir: volta para a fila sem virar erro no painel. */
  adiar?: boolean;
}

interface ConfigTenant {
  cw_account_id: number | null;
  cw_board_funil_id: number | null;
  pulseboard_url: string | null;
  pulseboard_ativo: number;
  numeros_proprios: string | null;
  cliente: string | null;
}

interface LinhaLead {
  nome: string | null;
  phone_e164: string | null;
  page_url: string | null;
  origem: string | null;
  evento: string | null;
  quiz_version: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  gclid: string | null;
  gbraid: string | null;
  wbraid: string | null;
  fbc: string | null;
  /** Hora do clique (UTC): a mesma DATA/HORA da linha da Geral. */
  created_at: string | null;
}

export async function avisarLeadNoGrupo(
  env: Env,
  tenantId: number,
  payload: string,
  opcoes: { tentativa?: number } = {},
): Promise<Resultado> {
  const cfg = await env.DB.prepare(
    `SELECT c.cw_account_id, c.cw_board_funil_id, c.pulseboard_url, c.pulseboard_ativo,
            c.numeros_proprios, t.nome AS cliente
     FROM tenant_config c JOIN tenants t ON t.id = c.tenant_id WHERE c.tenant_id = ?`,
  )
    .bind(tenantId)
    .first<ConfigTenant>();

  if (!cfg) return { status: 'ignorado', motivo: 'cliente sem configuracao' };

  let cru: unknown;
  try {
    cru = JSON.parse(payload);
  } catch {
    return { status: 'ignorado', motivo: 'payload do Kanban nao e json' };
  }

  const t = parseKanbanTask(cru);
  if (!t.taskId) return { status: 'ignorado', motivo: 'payload sem task' };

  if (!cfg.cw_board_funil_id) {
    return { status: 'ignorado', motivo: 'board de Ads nao configurado para este cliente' };
  }
  if (t.boardId !== cfg.cw_board_funil_id) {
    return {
      status: 'ignorado',
      motivo: `card no board ${t.boardId}, nao no de Ads (${cfg.cw_board_funil_id})`,
    };
  }

  // Numero da propria empresa nao e' lead: nao avisa.
  const proprios = lerNumerosProprios(cfg.numeros_proprios);
  if (ehNumeroProprio(t.telefone, proprios)) {
    return { status: 'ignorado', motivo: `card ${t.taskId} e' de um numero da propria empresa` };
  }

  // Respostas dadas enquanto o card estava no Organico passam a contar agora
  // que ele entrou no funil. Falhar aqui nao pode impedir o aviso no grupo.
  if (cfg.cw_account_id) {
    try {
      const recuperado = await recuperarRespostasAnteriores(
        env, tenantId, cfg.cw_account_id, t.taskId, t.conversaDisplay,
      );
      if (recuperado) console.log(JSON.stringify({ acao: 'respostas_recuperadas', task: t.taskId, recuperado }));
    } catch (e) {
      console.log(JSON.stringify({ acao: 'recuperar_respostas_falhou', task: t.taskId, erro: (e as Error).message }));
    }
  }

  /**
   * O protocolo decide o canal e a URL do aviso. O webhook do card costuma
   * chegar ANTES de o card ganhar o atributo — o aviso saia como
   * "Campanha de Mensagem - Direto", sem URL, para lead do Google (8 de 10 na
   * Vita em setembro). A conversa ja' tem o protocolo em `conversations` (a
   * atribuicao grava antes de mexer no Chatwoot); sem ele ainda, espera a
   * atribuicao algumas vezes antes de avisar como direto.
   */
  let protocolo = t.protocolo;
  // Card antigo de uma volta sem o proprio atributo: a conversa ja' e' do ciclo
  // novo, entao nem o protocolo nem os atributos dela servem para ele. Vale o
  // do ciclo dele (ou nenhum), sem esperar a atribuicao, que foi ha' muito.
  const antigo = protocolo ? null : await cicloDoCardAntigo(env.DB, tenantId, t.taskId);
  if (antigo) {
    protocolo = antigo.protocolo ?? '';
  } else if (!protocolo) {
    protocolo = (await protocoloDaConversa(env, tenantId, t.conversaDisplay, t.taskId)) ?? '';
    if (!protocolo && (opcoes.tentativa ?? 1) < TENTATIVAS_ESPERANDO_PROTOCOLO) {
      return {
        status: 'erro',
        motivo: `card ${t.taskId} ainda sem protocolo: esperando a atribuicao da conversa`,
        adiar: true,
      };
    }
  }
  const chaveDedupe = protocolo || `task:${t.taskId}`;

  // Antes de qualquer saida por duplicata: o card precisa do protocolo mesmo
  // quando o grupo ja' soube do lead. O card antigo de uma volta nao: o que
  // `completarCard` copia vem da conversa, que ja' e' do ciclo novo.
  if (!t.protocolo && protocolo && cfg.cw_account_id && !antigo) {
    await completarCard(env, cfg.cw_account_id, t.taskId, t.conversaDisplay, protocolo);
  }

  /**
   * O MESMO card avisa uma vez, mesmo trocando de nome no meio.
   *
   * `chaveDedupe` e' o protocolo quando existe e `task:<id>` quando nao. So'
   * que o webhook chega ANTES de `leadMessage` carimbar o protocolo, e de novo
   * depois: a chave muda de `task:1555` para `PERSI-...` entre um e outro, a
   * UNIQUE nao ve conflito, e o grupo recebe dois avisos do mesmo lead — o
   * primeiro sem URL, porque o clique ainda nao tinha casado.
   *
   * O card e' a identidade estavel. Se ja' avisamos por ele, acabou.
   */
  if (t.taskId) {
    const mesmaTask = await env.DB.prepare(
      `SELECT chave, status FROM group_notifications
       WHERE tenant_id = ? AND task_id = ? AND chave != ?`,
    )
      .bind(tenantId, t.taskId, chaveDedupe)
      .first<{ chave: string; status: string }>();

    if (mesmaTask && mesmaTask.status !== 'erro') {
      return {
        status: 'ignorado',
        motivo: `grupo ja avisado sobre o card ${t.taskId} (como ${mesmaTask.chave})`,
      };
    }
  }

  // Trava de duplicata: a UNIQUE decide, sem leitura antes da escrita.
  const reserva = await env.DB.prepare(
    `INSERT OR IGNORE INTO group_notifications (tenant_id, chave, task_id, protocolo)
     VALUES (?, ?, ?, ?)`,
  )
    .bind(tenantId, chaveDedupe, t.taskId, protocolo || null)
    .run();

  if ((reserva.meta.changes ?? 0) === 0) {
    // Ja existe linha. Se a tentativa anterior falhou, esta e' a retentativa da
    // fila e deve seguir: parar aqui deixaria o grupo sem aviso para sempre.
    // 'pendente' significa que outra invocacao esta cuidando agora.
    const antes = await env.DB.prepare(
      'SELECT status, erro FROM group_notifications WHERE tenant_id = ? AND chave = ?',
    )
      .bind(tenantId, chaveDedupe)
      .first<{ status: string; erro: string | null }>();

    // 'ignorado' gravado antes do card (mensagem atrasada, em leadMessage) traz
    // o proprio motivo: "grupo ja avisado" mentiria na tela.
    if (antes?.status === 'ignorado' && antes.erro) {
      return { status: 'ignorado', motivo: antes.erro };
    }
    if (antes?.status !== 'erro') {
      return { status: 'ignorado', motivo: `grupo ja avisado sobre ${chaveDedupe}` };
    }
  }

  // Dados do clique para montar o canal. Lead que nunca passou pela ingestao
  // ainda e' avisado — so com menos precisao no rotulo.
  const lead = protocolo
    ? await env.DB.prepare(
        `SELECT nome, phone_e164, page_url, origem, evento, quiz_version,
                utm_source, utm_medium, utm_campaign, gclid, gbraid, wbraid, fbc, created_at
         FROM leads WHERE tenant_id = ? AND protocol = ?`,
      )
        .bind(tenantId, protocolo)
        .first<LinhaLead>()
    : null;

  const sinais = {
    utmSource: lead?.utm_source,
    utmMedium: lead?.utm_medium,
    utmCampaign: lead?.utm_campaign,
    gclid: lead?.gclid,
    gbraid: lead?.gbraid,
    wbraid: lead?.wbraid,
    fbc: lead?.fbc,
    origemClick: lead?.origem,
    eventClick: lead?.evento,
    quizVersion: lead?.quiz_version ?? t.quizVersion,
  };

  const entrada = {
    origem: detectOrigin(sinais),
    plataforma: detectPlatform(sinais),
    quizVersion: sinais.quizVersion,
    evento: lead?.evento,
  };
  const canal = montarCanal(entrada);
  const tipo = tipoDoCanal(entrada);

  // o Pulseboard espera so digitos, com DDI e sem '+'
  const telefone = (normFone(lead?.phone_e164 ?? t.telefone) || '').replace('+', '');
  // nome de perfil do WhatsApp: "😊", "." ou o telefone viram o aviso claro
  const nome = nomeParaExibir(lead?.nome || t.nome, { telefone, nomesProprios: [cfg.cliente] });
  const url = String(lead?.page_url ?? '').split('?')[0] ?? '';

  const marcar = (status: string, erro?: string) =>
    env.DB.prepare(
      `UPDATE group_notifications
       SET status = ?, erro = ?, canal = ?, lead_nome = ?, telefone = ?, enviado_em = datetime('now')
       WHERE tenant_id = ? AND chave = ?`,
    )
      .bind(status, erro ?? null, canal, nome, telefone, tenantId, chaveDedupe)
      .run();

  /**
   * Formulario e quiz ja' tem quem avise: o fluxo do proprio formulario, que
   * manda para o endereco daquele canal — e' de la' que sai o titulo certo no
   * grupo ("- LP Andaime", "- Quiz"). O CRM so' tem um endereco por cliente, o
   * de mensagem, entao o aviso dele saia com o titulo errado.
   *
   * Sem isto o mesmo lead era avisado duas vezes. Na Locadora (23/09/2026) o
   * formulario avisou no dia 21 e o CRM de novo no dia 23, quando a vendedora
   * abriu conversa e o telefone casou com o clique — parecendo lead novo.
   * Quando os dois avisos caem juntos, quem barra e' a Pulseboard; com dias de
   * diferenca, nao.
   */
  if (tipo !== 'Mensagem') {
    const msg = `lead de ${tipo.toLowerCase()}: quem avisa o grupo e' o fluxo do ${tipo.toLowerCase()}`;
    await marcar('ignorado', msg);
    // O aviso do formulario nao conhece a conversa: a Pulseboard poe o link nele
    // (ou manda um complemento). Falhar aqui so' deixa o grupo sem o link.
    if (cfg.pulseboard_ativo === 1 && cfg.pulseboard_url && cfg.cw_account_id && t.conversaDisplay && telefone) {
      try {
        const acao = await new PulseboardClient(cfg.pulseboard_url).avisarConversa({
          telefone,
          nome,
          conversa: `${env.CHATWOOT_BASE_URL}/app/accounts/${cfg.cw_account_id}/conversations/${t.conversaDisplay}`,
        });
        console.log(JSON.stringify({ acao: 'conversa_no_aviso', task: t.taskId, resultado: acao }));
      } catch (e) {
        console.log(JSON.stringify({ acao: 'conversa_no_aviso_falhou', task: t.taskId, erro: (e as Error).message }));
      }
    }
    return { status: 'ignorado', motivo: `${msg} · ${nome} · ${canal}` };
  }

  // Cliente que nao usa o aviso no grupo. Sem isto, cada lead novo virava um
  // erro e a fila retentava um cadastro inexistente.
  if (cfg.pulseboard_ativo !== 1) {
    await marcar('ignorado', 'aviso no grupo desligado para este cliente');
    return { status: 'ignorado', motivo: `aviso no grupo desligado · ${nome} · ${canal}` };
  }

  // Quem identifica o cliente agora e' a URL. Sem uma propria, o aviso cairia no
  // webhook padrao e o Pulseboard nao teria como saber de que grupo se trata.
  if (!cfg.pulseboard_url) {
    const msg = 'cliente sem webhook do Pulseboard — preencha no perfil ou desligue o aviso';
    await marcar('erro', msg);
    // cadastro faltando nao melhora com retentativa
    return { status: 'erro', motivo: msg, retentar: false };
  }

  let resultado: ResultadoAviso;
  try {
    resultado = await new PulseboardClient(cfg.pulseboard_url).avisarLeadNovo({
      canal,
      nome,
      telefone,
      url,
      // "Data/Hora" do grupo = hora do clique, igual a linha da Geral. Entrega
      // atrasada (Evolution, Martinelli 04 a 08/11/2026) nao muda o dia do lead.
      quando: lead?.created_at ?? null,
      etapa: t.etapa || null,
      conversa: t.conversaDisplay && cfg.cw_account_id
        ? `${env.CHATWOOT_BASE_URL}/app/accounts/${cfg.cw_account_id}/conversations/${t.conversaDisplay}`
        : null,
    });
  } catch (e) {
    const msg = (e as Error).message;
    await marcar('erro', msg);
    // Grupo sem aviso e' perda de lead, entao a falha transitoria volta para a
    // fila. A de cadastro nao: fica visivel e para de tentar.
    const permanente = e instanceof ErroPulseboard && e.permanente;
    return { status: 'erro', motivo: `Pulseboard falhou: ${msg}`, retentar: !permanente };
  }

  // O lead do quiz (ou do formulario do Meta) que chama no WhatsApp horas
  // depois: o grupo ja' soube dele pelo outro caminho, e a Pulseboard barra a
  // repeticao. Fica registrado como ignorado — nao e' erro e nao volta a fila.
  if (resultado === 'ja_avisado') {
    const msg = 'grupo ja avisado deste lead por outro caminho (quiz ou formulario): a Pulseboard barrou a repeticao';
    await marcar('ignorado', msg);
    return { status: 'ignorado', motivo: `${msg} · ${nome} · ${canal}` };
  }

  await marcar('enviado');
  return { status: 'ok', motivo: `grupo avisado: ${nome} · ${canal}` };
}

/**
 * Grava no card o protocolo e as UTMs que a atribuicao deixou na conversa.
 *
 * A atribuicao grava no card quando o webhook da mensagem ja' traz o
 * `kanban_task`. Quando a conversa e' atribuida no mesmo segundo em que nasce,
 * o card ainda nao existe (Persianas, conversa 910: card criado 0,5 s depois)
 * e ficava sem nada — eram 130 cards assim nos cinco funis em 08/10/2026. Aqui
 * o card ja' esta' no funil, entao existe.
 *
 * Copia da conversa porque e' la' que esta' o nome da campanha ja' resolvido.
 * Falhar aqui nao pode impedir o aviso no grupo.
 */
async function completarCard(
  env: Env,
  acc: number,
  taskId: number,
  conversaDisplay: number,
  protocolo: string,
): Promise<void> {
  try {
    const cw = ChatwootClient.fromEnv(env);
    const conversa = conversaDisplay ? await cw.conversa(acc, conversaDisplay) : null;
    const ca = (conversa?.custom_attributes ?? {}) as Record<string, unknown>;
    const s = (v: unknown) => (typeof v === 'string' ? v : null);
    await cw.mesclarAtributosDoCard(acc, taskId, utmsDoCard({
      protocolo: s(ca.protocolo) ?? protocolo,
      gclid: s(ca.gclid),
      utmSource: s(ca.utm_source),
      utmMedium: s(ca.utm_medium),
      utmCampaign: s(ca.utm_campaign),
      utmId: s(ca.utm_id),
      utmTerm: s(ca.utm_term),
      utmContent: s(ca.utm_content),
    }));
    console.log(JSON.stringify({ acao: 'card_completado', task: taskId, protocolo }));
  } catch (e) {
    console.log(JSON.stringify({ acao: 'completar_card_falhou', task: taskId, erro: (e as Error).message.slice(0, 200) }));
  }
}

/** Protocolo que a atribuicao ja' gravou para a conversa (ou o card) do lead. */
async function protocoloDaConversa(
  env: Env,
  tenantId: number,
  /**
   * `conversations.cw_conversation_id` guarda o `conversation.id` do webhook de
   * mensagem, que e' o numero da tela (display) — o mesmo do link do aviso.
   * O id interno do card (`conversationId`) e' outro numero e nao serve.
   */
  conversaDisplay: number,
  taskId: number,
): Promise<string | null> {
  if (!conversaDisplay && !taskId) return null;
  const r = await env.DB.prepare(
    `SELECT protocol FROM conversations
     WHERE tenant_id = ? AND protocol IS NOT NULL AND protocol <> ''
       AND (cw_conversation_id = ? OR task_id = ?)
     ORDER BY updated_at DESC LIMIT 1`,
  )
    .bind(tenantId, conversaDisplay || -1, taskId || -1)
    .first<{ protocol: string }>()
    .catch(() => null);
  return r?.protocol ?? null;
}
