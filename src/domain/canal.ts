import type { Origem, Plataforma } from './platform';

/**
 * Rotulo do canal enviado ao Pulseboard, que e' o que o cliente le no grupo.
 *
 * Portado do node "HTTP Request4" dos workflows. Os fluxos atuais montam esse
 * texto de dois jeitos diferentes: o do Vita e' fixo em
 * "Campanha de Mensagem - Google" e o da Persianas deduz "Quiz" pela presenca
 * de /quiz na page_url e "Google" pela presenca de gclid. Aqui a decisao vem
 * dos mesmos sinais que ja alimentam as etiquetas, em um lugar so.
 *
 * O quiz vence "Formulário" no rotulo: tecnicamente e' um formulario, mas o
 * cliente reconhece a campanha pelo nome "Quiz".
 */

export interface CanalInput {
  origem?: Origem | null;
  plataforma?: Plataforma | null;
  quizVersion?: string | null;
  /** `leads.evento`: 'frase_entrada' e' o lead sem clique, achado pelo texto do anuncio. */
  evento?: string | null;
}

const PLATAFORMA: Record<string, string> = {
  google: 'Google',
  meta: 'Meta',
};

/** Como o lead chegou: pelo quiz, por um formulario, ou chamando no WhatsApp. */
export type TipoDeCanal = 'Quiz' | 'Formulário' | 'Mensagem';

export function tipoDoCanal(i: CanalInput): TipoDeCanal {
  return i.quizVersion ? 'Quiz' : i.origem === 'formulario' ? 'Formulário' : 'Mensagem';
}

/**
 * O lead da extensao de mensagem do Google Ads: foi do anuncio direto para o
 * WhatsApp, sem passar pelo site. So' o texto pronto da extensao prova isso, e
 * e' a mesma regra da etiqueta `msg-nat`.
 *
 * Ate' 18/12/2026 saia "Campanha de Mensagem - Google", igual ao clique do
 * site. O comeco "Campanha de Mensagem" nao pode mudar: e' por ele que a
 * Pulseboard reconhece o aviso do CRM (`_CANAIS_DO_CRM`) e barra a repeticao.
 */
const CANAL_EXTENSAO_GOOGLE = 'Campanha de Mensagem - Google Ads Mensagem (extensão)';

export function montarCanal(i: CanalInput): string {
  // O perfil nao e' campanha. "Mensagem" no rotulo e' o que a rota do aviso
  // procura (`canal_contem: Mensagem` na Pulseboard). "GMN" (Google Meu
  // Negocio) e' o nome curto que o usuario pediu no grupo em 18/11/2026; a
  // Pulseboard reconhece "GMN - Mensagem" como aviso do CRM.
  if (i.plataforma === 'gmn') return `GMN - ${tipoDoCanal(i)}`;
  if (i.plataforma === 'google' && i.evento === 'frase_entrada' && tipoDoCanal(i) === 'Mensagem') {
    return CANAL_EXTENSAO_GOOGLE;
  }
  const onde = PLATAFORMA[String(i.plataforma ?? '')] ?? 'Direto';
  return `Campanha de ${tipoDoCanal(i)} - ${onde}`;
}
