import { describe, test, expect } from 'vitest';
import { medirPrimeiraResposta, noExpediente, resumirRespostas } from '../../src/domain/primeiraResposta';

// message_type do Chatwoot: 0 = do lead, 1 = enviada, 2 = atividade
const lead = (id: number, created_at: number, content = 'oi') => ({ id, message_type: 0, created_at, content });
const saiu = (id: number, created_at: number, content: string | null = 'Bom dia, tudo bem?', mais = {}) => ({
  id, message_type: 1, created_at, content, ...mais,
});
const semAutomacao = { frases: [], temAutomatica: false };

describe('medirPrimeiraResposta', () => {
  test('conta da primeira mensagem do lead ate a primeira da equipe', () => {
    expect(medirPrimeiraResposta([lead(1, 1000), lead(2, 1100), saiu(3, 1900)], semAutomacao)).toEqual({ leadEm: 1000, respostaEm: 1900 });
  });

  test('saudacao que sai em ate 5 s nao e resposta, mesmo sem nada cadastrado', () => {
    // Martinelli: saudacao do WhatsApp Business em 1 s, sem trecho e sem o botao ligado
    const conversa = [lead(1, 1000), saiu(2, 1001, 'Olá! É um prazer te atender!'), saiu(3, 1400)];
    expect(medirPrimeiraResposta(conversa, semAutomacao)).toEqual({ leadEm: 1000, respostaEm: 1400 });
  });

  test('6 s sem o botao ligado ja e gente; com ele, a janela e de 15 s', () => {
    const conversa = [lead(1, 1000), saiu(2, 1006), saiu(3, 1400)];
    expect(medirPrimeiraResposta(conversa, semAutomacao).respostaEm).toBe(1006);
    expect(medirPrimeiraResposta(conversa, { frases: [], temAutomatica: true }).respostaEm).toBe(1400);
  });

  test('trecho cadastrado nao e resposta, por mais que demore', () => {
    const frases = [{ frase: 'Nosso atendimento acontece de segunda a sexta' }];
    const conversa = [lead(1, 1000), saiu(2, 1300, 'Olá! *Nosso atendimento* acontece de segunda a sexta.'), saiu(3, 9000)];
    expect(medirPrimeiraResposta(conversa, { frases, temAutomatica: false }).respostaEm).toBe(9000);
  });

  test('audio sem texto e resposta de gente', () => {
    expect(medirPrimeiraResposta([lead(1, 1000), saiu(2, 1200, null)], semAutomacao).respostaEm).toBe(1200);
  });

  test('nota interna, atividade, robo e regra de automacao nao contam', () => {
    const conversa = [
      lead(1, 1000),
      saiu(2, 1100, 'nota', { private: true }),
      { id: 3, message_type: 2, created_at: 1200, content: 'atribuida' },
      saiu(4, 1300, 'robo', { sender: { type: 'agent_bot' } }),
      saiu(5, 1400, 'regra', { content_attributes: { automation_rule_id: 9 } }),
    ];
    expect(medirPrimeiraResposta(conversa, semAutomacao)).toEqual({ leadEm: 1000, respostaEm: null });
  });

  test('conversa que a equipe abriu nao tem lead esperando', () => {
    const conversa = [saiu(1, 1000), saiu(2, 1300), lead(3, 1500), saiu(4, 1600)];
    expect(medirPrimeiraResposta(conversa, semAutomacao)).toEqual({ leadEm: null, respostaEm: null });
  });

  test('a automacao que abre a conversa nao vira "aberta pela equipe"', () => {
    const conversa = [saiu(1, 1000, 'fluxo do formulario'), lead(2, 1500), saiu(3, 1800)];
    expect(medirPrimeiraResposta(conversa, semAutomacao)).toEqual({ leadEm: 1500, respostaEm: 1800 });
  });

  test('fora de ordem, e conversa vazia', () => {
    expect(medirPrimeiraResposta([saiu(2, 1900), lead(1, 1000)], semAutomacao)).toEqual({ leadEm: 1000, respostaEm: 1900 });
    expect(medirPrimeiraResposta([], semAutomacao)).toEqual({ leadEm: null, respostaEm: null });
  });
});

const t = (iso: string) => Date.parse(iso) / 1000;

describe('noExpediente', () => {
  test('segunda a sexta, das 8h as 18h no fuso do cliente', () => {
    expect(noExpediente(t('2026-11-30T08:00:00-03:00'), -3)).toBe(true); // segunda
    expect(noExpediente(t('2026-11-30T07:59:59-03:00'), -3)).toBe(false);
    expect(noExpediente(t('2026-11-27T17:59:59-03:00'), -3)).toBe(true); // sexta
    expect(noExpediente(t('2026-11-27T18:00:00-03:00'), -3)).toBe(false);
    expect(noExpediente(t('2026-11-28T10:00:00-03:00'), -3)).toBe(false); // sabado
  });
});

describe('resumirRespostas', () => {
  const agora = t('2026-12-02T12:00:00-03:00');
  const l = (iso: string, espera: number | null) => ({ lead_em: t(iso), resposta_em: espera === null ? null : t(iso) + espera });

  test('separa o expediente do resto: o fim de semana nao contamina', () => {
    const r = resumirRespostas(
      [
        l('2026-11-30T09:00:00-03:00', 300),
        l('2026-11-30T10:00:00-03:00', 600),
        l('2026-11-30T11:00:00-03:00', 7200),
        l('2026-11-28T10:00:00-03:00', 170000),
      ],
      { tz: -3, agora },
    );
    expect(r.expediente).toEqual({ leads: 3, semResposta: 0, mediana: 600, ate15min: 2 / 3 });
    expect(r.fora).toEqual({ leads: 1, semResposta: 0, mediana: 170000, ate15min: 0 });
    expect(r.todos).toMatchObject({ leads: 4, mediana: 600 });
  });

  test('lead sem resposta pesa: com mais da metade sem resposta nao ha mediana', () => {
    const r = resumirRespostas(
      [l('2026-11-30T09:00:00-03:00', 60), l('2026-11-30T10:00:00-03:00', null), l('2026-11-30T11:00:00-03:00', null)],
      { tz: -3, agora },
    );
    expect(r.expediente).toEqual({ leads: 3, semResposta: 2, mediana: null, ate15min: 1 / 3 });
  });

  test('quem chegou ha menos de 15 min e ainda espera fica de fora', () => {
    const r = resumirRespostas([l('2026-12-02T11:50:00-03:00', null), l('2026-12-02T11:50:00-03:00', 60)], { tz: -3, agora });
    expect(r.todos).toEqual({ leads: 1, semResposta: 0, mediana: 60, ate15min: 1 });
  });

  test('sem lead nenhum', () => {
    expect(resumirRespostas([], { tz: -3, agora }).todos).toEqual({ leads: 0, semResposta: 0, mediana: null, ate15min: null });
  });
});
