-- ============================================================================
-- FlowMate — chave única que falta em whatsapp_instances (2026-12-30)
-- O código grava o estado da conexão com upsert por company_id. Sem chave única nessa coluna o
-- Postgres recusa sempre (42P10) e a tabela fica vazia: reconciliação e alertas de linha não rodam.
-- Rode DEPOIS do deploy que corrige o /status (eu aviso). Pode rodar de novo.
-- ============================================================================

-- 1. ANTES (só leitura). Esperado: 0. Se vier > 0, pare e me avise.
select count(*) as empresas_repetidas from (
  select company_id from public.whatsapp_instances where company_id is not null group by 1 having count(*) > 1) x;

-- 1b. Políticas (só leitura). A tela não usa esta tabela; se aparecer "company_own", me avise: um
--     usuário logado pode alterar o registro da própria empresa, e eu mando o SQL que fecha isso.
select policyname, cmd from pg_policies where schemaname = 'public' and tablename = 'whatsapp_instances';

-- 2. A chave
create unique index if not exists whatsapp_instances_company_uniq on public.whatsapp_instances (company_id);

-- 3. DEPOIS: abra Configurações → WhatsApp no CRM e rode. Esperado: chave 1, linhas 1, connected.
select (select count(*) from pg_indexes where schemaname = 'public' and indexname = 'whatsapp_instances_company_uniq') as chave,
       (select count(*) from public.whatsapp_instances) as linhas,
       (select string_agg(left(company_id::text, 8) || ' ' || status, ', ') from public.whatsapp_instances) as estado;

-- ROLLBACK (volta ao estado de antes: o código segue funcionando, sem gravar, e o último estado fica
-- parado na tabela). NÃO usar com a chave inbound_inbox ligada: todo evento de conexão falharia.
-- drop index if exists public.whatsapp_instances_company_uniq;
