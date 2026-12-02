-- Uma linha por conversa nova: quando o lead escreveu e quando ALGUEM respondeu.
--
-- A pagina "Visao geral" mostrava a media do Chatwoot, que conta a saudacao
-- automatica como resposta e soma noite e fim de semana (Vita, 02/12/2026:
-- 12 h 31 min). Ver src/domain/primeiraResposta.ts.
--
-- Tabela propria, e nao leitura de `events`: o corpo dos eventos e' esvaziado
-- aos 30 dias, e ler 30 dias de json derruba o D1. So' ids e horarios.
CREATE TABLE primeiras_respostas (
  tenant_id          INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  cw_conversation_id INTEGER NOT NULL,
  cw_inbox_id        INTEGER,
  lead_em            INTEGER,   -- segundos; NULL = a equipe abriu a conversa, nao entra na conta
  resposta_em        INTEGER,   -- segundos; NULL = ninguem respondeu ainda
  PRIMARY KEY (tenant_id, cw_conversation_id)
);
CREATE INDEX idx_primeiras_respostas_lead ON primeiras_respostas(tenant_id, lead_em);
