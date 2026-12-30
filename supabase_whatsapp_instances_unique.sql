-- ============================================================================
-- FlowMate — whatsapp_instances: fechar a política da tela e criar a chave única (2026-12-30)
-- 1. A política "company_own" (ALL) deixa um usuário logado alterar o registro da própria empresa.
--    Só o servidor usa esta tabela (service_role, que ignora RLS): sem política, a tela fica de fora,
--    como já é em conversations.
-- 2. O código grava o estado da conexão com upsert por company_id. Sem chave única nessa coluna o
--    Postgres recusa sempre (42P10) e a tabela fica vazia: reconciliação e alertas não rodam.
-- Rode uma consulta por vez, na ordem. Pode rodar de novo. Não depende das PARTES das linhas.
-- ============================================================================

-- 1. ANTES (só leitura). COPIE "para_recriar" antes de seguir: é o rollback exato da política. Sem
--    ele guardado, não rode a 2 (e não rode o arquivo inteiro de uma vez: só o último resultado aparece).
--    Esperado: rls true, repetidas 0 e uma linha por política (hoje, só company_own).
select (select relrowsecurity from pg_class where oid = 'public.whatsapp_instances'::regclass) as rls,
       (select count(*) from (select 1 from public.whatsapp_instances where company_id is not null group by company_id having count(*) > 1) x) as repetidas,
       p.policyname, p.cmd,
       case when p.policyname is not null then format('create policy %I on public.whatsapp_instances as %s for %s to %s%s%s;', p.policyname, p.permissive, p.cmd,
              (select string_agg(quote_ident(r), ', ') from unnest(p.roles) r),
              ' using (' || p.qual || ')', ' with check (' || p.with_check || ')') end as para_recriar
  from (select 1) um left join pg_policies p on p.schemaname = 'public' and p.tablename = 'whatsapp_instances';

-- 2. Fecha a política. Se a RLS estiver desligada, não mexe em nada e avisa.
do $$ begin
  if not (select relrowsecurity from pg_class where oid = 'public.whatsapp_instances'::regclass) then
    raise exception 'RLS desligada em whatsapp_instances: tirar a política não fecharia nada. Nada foi alterado; me avise.';
  end if;
  drop policy if exists company_own on public.whatsapp_instances;
end $$;

-- 3. A chave
create unique index if not exists whatsapp_instances_company_uniq on public.whatsapp_instances (company_id);

-- 4. DEPOIS: abra Configurações → WhatsApp no CRM e rode.
--    Esperado: rls true, politicas 0, chave 1, linhas 1, estado "<empresa> connected".
--    Se politicas vier > 0, sobrou outra política: me avise.
select (select relrowsecurity from pg_class where oid = 'public.whatsapp_instances'::regclass) as rls,
       (select count(*) from pg_policies where schemaname = 'public' and tablename = 'whatsapp_instances') as politicas,
       (select count(*) from pg_indexes where schemaname = 'public' and indexname = 'whatsapp_instances_company_uniq') as chave,
       (select count(*) from public.whatsapp_instances) as linhas,
       (select string_agg(left(company_id::text, 8) || ' ' || status, ', ') from public.whatsapp_instances) as estado;

-- ROLLBACK
-- Da política: rode o texto de "para_recriar" guardado na consulta 1.
-- Da chave (o código segue funcionando, sem gravar, e o último estado fica parado na tabela). NÃO usar
-- com a chave inbound_inbox ligada: todo evento de conexão falharia.
-- drop index if exists public.whatsapp_instances_company_uniq;
