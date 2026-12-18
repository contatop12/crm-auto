import { describe, test, expect } from 'vitest';
import { montarCanal } from '../../src/domain/canal';

describe('montarCanal', () => {
  test('clique no anuncio do Google', () => {
    expect(montarCanal({ origem: 'mensagem', plataforma: 'google' })).toBe(
      'Campanha de Mensagem - Google',
    );
  });

  test('formulario na Meta', () => {
    expect(montarCanal({ origem: 'formulario', plataforma: 'meta' })).toBe(
      'Campanha de Formulário - Meta',
    );
  });

  test('quiz vence formulario no rotulo', () => {
    // o quiz E um formulario, mas o cliente reconhece pelo nome "Quiz"
    expect(montarCanal({ origem: 'formulario', plataforma: 'google', quizVersion: 'v2' })).toBe(
      'Campanha de Quiz - Google',
    );
  });

  test('plataforma desconhecida vira Direto', () => {
    expect(montarCanal({ origem: 'mensagem', plataforma: 'outro' })).toBe(
      'Campanha de Mensagem - Direto',
    );
  });

  test('quiz na Meta', () => {
    expect(montarCanal({ origem: 'formulario', plataforma: 'meta', quizVersion: 'v1' })).toBe(
      'Campanha de Quiz - Meta',
    );
  });

  test('sem nada identificado ainda produz um rotulo legivel', () => {
    expect(montarCanal({})).toBe('Campanha de Mensagem - Direto');
  });
});

describe('montarCanal do Perfil da Empresa no Google', () => {
  test('nao e campanha, e o perfil; e leva "Mensagem" para a rota do aviso', () => {
    expect(montarCanal({ origem: 'mensagem', plataforma: 'gmn' })).toBe('GMN - Mensagem');
    expect(montarCanal({ origem: 'formulario', plataforma: 'gmn' })).toBe('GMN - Formulário');
  });
});

describe('montarCanal da extensao de mensagem do Google Ads', () => {
  const EXTENSAO = 'Campanha de Mensagem - Google Ads Mensagem (extensão)';

  test('lead que nasceu da frase do anuncio diz que veio da extensao', () => {
    expect(montarCanal({ origem: 'mensagem', plataforma: 'google', evento: 'frase_entrada' })).toBe(EXTENSAO);
  });

  test('mantem "Campanha de Mensagem", que a Pulseboard usa para reconhecer o aviso do CRM', () => {
    expect(EXTENSAO.toLowerCase()).toContain('campanha de mensagem');
  });

  test('clique do site continua "Google"', () => {
    expect(montarCanal({ origem: 'mensagem', plataforma: 'google', evento: 'whatsapp_click' })).toBe(
      'Campanha de Mensagem - Google',
    );
  });

  test('frase do Meta e do perfil nao viram extensao do Google', () => {
    expect(montarCanal({ origem: 'mensagem', plataforma: 'meta', evento: 'frase_entrada' })).toBe(
      'Campanha de Mensagem - Meta',
    );
    expect(montarCanal({ origem: 'mensagem', plataforma: 'gmn', evento: 'frase_entrada' })).toBe('GMN - Mensagem');
  });
});
