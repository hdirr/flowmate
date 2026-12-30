-- ============================================================================
-- FlowMate — histórico de troca do número de WhatsApp (2026-12-30)
-- Guarda qual número estava conectado, quando saiu, quem pediu e qual entrou no lugar.
-- Só o servidor lê e grava (RLS ligada, sem política). Nada existente é alterado.
--
-- Enquanto esta tabela não existir, o botão "Desconectar e conectar outro número" NÃO aparece
-- (o servidor também recusa): a troca nunca acontece sem registro.
--
-- ORDEM: PARTE 0 (só leitura) → PARTE 1 → PARTE 2 (só leitura). ROLLBACK no fim, comentado.
-- O SQL Editor mostra só o resultado da ÚLTIMA consulta: rode uma parte de cada vez.
-- ============================================================================

-- PARTE 0 — conferência ANTES (esperado: null)
select to_regclass('public.whatsapp_number_changes') as tabela;


-- PARTE 1 — cria a tabela (pode rodar de novo sem efeito)
begin;
create table if not exists public.whatsapp_number_changes (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies(id) on delete cascade,
  instance_name   text not null,
  old_phone       text,                      -- só dígitos; null = a Evolution não informou
  new_phone       text,                      -- preenchido quando o número novo conecta
  status          text not null default 'started'
                  check (status in ('started','disconnected','connected','failed')),
  error           text,
  requested_by    uuid references public.user_profiles(id) on delete set null,
  requested_at    timestamptz not null default now(),
  disconnected_at timestamptz,
  connected_at    timestamptz
);
create index if not exists whatsapp_number_changes_company
  on public.whatsapp_number_changes (company_id, requested_at desc);
alter table public.whatsapp_number_changes enable row level security;
commit;


-- PARTE 2 — conferência DEPOIS (esperado: rls = true, politicas = 0, colunas = 11, linhas = 0)
select c.relrowsecurity as rls,
       (select count(*) from pg_policies where schemaname = 'public' and tablename = 'whatsapp_number_changes') as politicas,
       (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'whatsapp_number_changes') as colunas,
       (select count(*) from public.whatsapp_number_changes) as linhas
  from pg_class c where c.oid = 'public.whatsapp_number_changes'::regclass;


-- CONSULTA DE SUPORTE (quando precisar)
-- select old_phone, new_phone, status, requested_at, disconnected_at, connected_at, error
--   from public.whatsapp_number_changes where company_id = '<id-da-empresa>' order by requested_at desc;


-- ROLLBACK (apaga o histórico de trocas; o botão some da tela)
-- drop table if exists public.whatsapp_number_changes;
