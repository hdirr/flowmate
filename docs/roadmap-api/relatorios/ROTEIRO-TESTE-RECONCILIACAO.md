# Roteiro — teste da reconciliação em uma empresa só

**RODADO em 30/12/2026, das 23:10 às 23:20: passou nos 5 critérios.** Resultados no fim.

Quem roda é o tutor, no **SQL Editor** do Supabase, com o ok do Agadir. Duração: uns 30 minutos.
Trocar `INICIO_DO_ID` pelos 8 primeiros caracteres do id da empresa (o Agadir tem a cópia já preenchida).

**A ideia.** Se a mensagem já está no banco, o job responde `recovered: 0`, igual a quando a Evolution devolve uma lista
vazia. Então mandar uma mensagem não basta. Por isso o passo 3 troca o identificador da mensagem de teste no banco, **sem
apagar nada**: para o job ela passa a faltar, e só reaparece se a Evolution a devolver com o filtro de data. O passo 6 volta
tudo ao original.

**Regras**
- Um bloco por vez, na ordem. Resultado diferente do esperado: **parar, desligar (abaixo) e me mandar o resultado**.
- **CRM fechado do passo 2 ao 8, em todos os computadores e celulares, de todos os usuários.** A tela Chats importa mensagens
  sozinha depois de 5 minutos parada, e gravaria a mensagem no lugar do job. Também não trocar o número nem desconectar.
- Me mandar só as colunas pedidas. A resposta inteira do job contém o id completo da empresa.

**Desligar a qualquer momento** (vale a partir do minuto seguinte, sem deploy):
```sql
update public.companies set features = features - 'reconcile' where id::text like 'INICIO_DO_ID%'
returning left(id::text, 8) as empresa, features;
```
Se o passo 3 já foi feito, rodar também o passo 6.2.

**Recomeçar depois de parar:** desligar, rodar o 6.2 (se o 3.1 foi feito) e só então apagar a foto (9.3). Mandar uma mensagem
nova com o texto terminando em **2** e trocar o texto também no 3.1. No passo 0, `marcadores` 1 está certo; no 5.1, a primeira rodada pode ter uma janela só.

---

## 0. Conferir o ponto de partida
```sql
select left(c.id::text, 8) as empresa,
       coalesce(c.features ->> 'reconcile', 'desligada') as reconcile,
       (select count(*) from public.companies x where x.features ->> 'reconcile' = 'true') as empresas_ligadas,
       (select i.status from public.whatsapp_instances i where i.company_id = c.id) as whatsapp,
       (select count(*) from public.whatsapp_lines l where l.company_id = c.id and l.ended_at is null) as linhas_ativas,
       (select count(*) from public.line_sync_state s where s.company_id = c.id) as marcadores,
       (select count(*) from net._http_response r where r.status_code = 200 and r.created > now() - interval '5 minutes') as jobs_ok_5min
  from public.companies c where c.id::text like 'INICIO_DO_ID%';
```
→ **1 linha**: `reconcile` desligada, `empresas_ligadas` 0, `whatsapp` connected, `linhas_ativas` 1, `marcadores` 0, `jobs_ok_5min` 4 ou 5.

## 1. Mandar a mensagem de teste
1. O Agadir, **de outro WhatsApp**, manda para o número da empresa este texto exato (copiar e colar), **uma vez só**:
   ```text
   TESTE RECONCILIACAO 1
   ```
   Ela entra como mensagem normal: se houver automação ligada, pode vir uma resposta automática.
2. Conferir que ela chegou no celular da empresa. (No Chats ela só aparece se quem mandou for contato cadastrado; quem
   confirma que está no banco é o 3.1.)
3. **Fechar todas as abas do CRM**, de todos os usuários.
4. **Esperar 3 minutos**: o job só confere o que tem mais de 2 minutos.

## 2. Consulta "antes"
**2.1** Guardar uma foto das mensagens (sem o texto: só um resumo dele, para comparar):
```sql
begin;
create table public._reconc_antes as
select m.id, m.message_id, m.line_id, m.conversation_id, md5(coalesce(m.content, '')) as resumo, now() as foto_em
  from public.whatsapp_messages m
 where m.company_id = (select id from public.companies where id::text like 'INICIO_DO_ID%');
alter table public._reconc_antes enable row level security;
revoke all on public._reconc_antes from anon, authenticated;
commit;
```
O editor pode avisar "tabela sem RLS": pode seguir, o próprio comando liga a RLS.

**2.2** Contagens por linha. **Guardar o resultado:**
```sql
select case when l.id is null then 'sem linha' when l.ended_at is null then 'atual' else 'anterior' end as linha,
       count(*) as mensagens,
       count(distinct m.message_id) as ids_distintos,
       count(*) filter (where m.message_id is null) as sem_id,
       count(distinct m.conversation_id) as conversas,
       to_char(to_timestamp(max(m.timestamp)) at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI') as ultima
  from public.whatsapp_messages m left join public.whatsapp_lines l on l.id = m.line_id
 where m.company_id = (select id from public.companies where id::text like 'INICIO_DO_ID%')
 group by 1 order by 1;
```
→ `mensagens` = `ids_distintos` + `sem_id` (nada repetido) e nenhuma linha "sem linha".
**Se `sem_id` da linha `atual` não for 0, parar:** o job não reconheceria essas mensagens e gravaria cópias.

## 3. Fazer a mensagem de teste "faltar"
**3.1**
```sql
do $$
declare
  v_emp uuid := (select id from public.companies where id::text like 'INICIO_DO_ID%');
  n int;
begin
  update public.whatsapp_messages set message_id = 'TESTE-RECONC:' || message_id
   where company_id = v_emp and trim(content) = 'TESTE RECONCILIACAO 1' and not from_me
     and message_id not like 'TESTE-RECONC:%'
     and timestamp > extract(epoch from now() - interval '6 hours');
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'Esperava 1 mensagem de teste, achei %. Nada foi alterado.', n; end if;
end $$;
```
→ Success. Com erro, nada mudou: 0 = o texto não bate ou ela não chegou; 2 = foi mandada duas vezes.

**3.2**
```sql
select to_char(to_timestamp(m.timestamp) at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI:SS') as enviada,
       now() - to_timestamp(m.timestamp) > interval '3 minutes' as pode_seguir
  from public.whatsapp_messages m
 where m.company_id = (select id from public.companies where id::text like 'INICIO_DO_ID%') and m.message_id like 'TESTE-RECONC:%';
```
→ **1 linha**, `pode_seguir` true. **Este é o horário que a Evolution tem de devolver.**

## 4. Ligar a chave, só nesta empresa
```sql
update public.companies set features = coalesce(features, '{}'::jsonb) || '{"reconcile": true}'::jsonb
 where id::text like 'INICIO_DO_ID%'
returning left(id::text, 8) as empresa, features,
  (select count(*) from public.companies x where x.features ->> 'reconcile' = 'true' and x.id::text not like 'INICIO_DO_ID%') as outras_ligadas;
```
→ **1 linha**, `reconcile` true, as outras chaves intactas, `outras_ligadas` 0.

## 5. Observar os primeiros minutos
**5.1** Repetir a cada minuto, por uns 5 minutos:
```sql
select to_char(r.created at time zone 'America/Sao_Paulo', 'HH24:MI:SS') as hora, r.status_code, r.timed_out,
       jsonb_array_length(case when r.status_code = 200 then r.content::jsonb #> '{reconcile,lines}' end) as empresas,
       case when r.status_code = 200 then r.content::jsonb #>> '{reconcile,lines,0,windows}' end as janelas,
       case when r.status_code = 200 then r.content::jsonb #>> '{reconcile,lines,0,recovered}' end as recuperadas,
       case when r.status_code = 200 then r.content::jsonb #>> '{reconcile,lines,0,skipped}' end as pulada,
       case when r.status_code = 200 then coalesce(r.content::jsonb #>> '{reconcile,lines,0,error}', r.content::jsonb #>> '{reconcile,error}') end as erro
  from net._http_response r where r.created > now() - interval '10 minutes' order by r.created desc;
```
**5.2** Até onde já conferiu:
```sql
select to_char(to_timestamp(s.reconciled_until) at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI:SS') as conferido_ate,
       now() - to_timestamp(s.reconciled_until) < interval '5 minutes' as em_dia,
       s.last_recovered, s.recovered_total, s.last_error
  from public.line_sync_state s where s.company_id = (select id from public.companies where id::text like 'INICIO_DO_ID%');
```

| O que aparece em 5.1 | Significa |
| --- | --- |
| 1ª e talvez 2ª e 3ª rodadas: várias `janelas` | normal: na primeira vez ele confere as últimas 24 h, ou desde a troca de número |
| `recuperadas` 1 ou mais, em uma delas | a Evolution respondeu ao filtro de data; o 6.1 confirma que foi a mensagem de teste |
| depois, `janelas` 1 e `recuperadas` 0 a cada minuto | em dia (é também a prova da correção de 30/12) |
| `empresas` 0 | a chave não pegou: repetir o passo 4 |
| `pulada` "desconectada" | a linha não está conectada: desligar e me avisar |
| `erro` preenchido, `timed_out` true ou `status_code` diferente de 200 | desligar, passo 6.2, e me mandar |
| `janelas` 0 por 3 minutos, sem erro | uma janela não cabe na rodada: desligar, passo 6.2, e me mandar |

**Seguir quando 5.2 der `em_dia` true.** Quem decide é o 6.1.

## 6. Conferir a mensagem recuperada e voltar ao original
**6.1**
```sql
select count(c.id) as copias,
       bool_and(c.line_id = t.line_id) as mesma_linha,
       bool_and(c.conversation_id is not distinct from t.conversation_id) as mesma_conversa,
       bool_and(c.timestamp = t.timestamp and trim(c.content) = trim(t.content) and c.from_me = t.from_me) as mesmo_conteudo
  from public.whatsapp_messages t
  left join public.whatsapp_messages c on c.company_id = t.company_id and c.message_id = replace(t.message_id, 'TESTE-RECONC:', '')
 where t.company_id = (select id from public.companies where id::text like 'INICIO_DO_ID%') and t.message_id like 'TESTE-RECONC:%';
```
| `copias` | `recuperadas` (soma do 5.1) | Conclusão |
| --- | --- | --- |
| 1, e os três `true` | 1 ou mais | **passou**: a Evolution devolveu a mensagem de teste |
| 0 | qualquer | **reprovou**: a Evolution não a devolveu. Rodar 6.2, desligar e me mandar |
| 1 | 0 | **inválido**: outra gravação chegou antes do job (CRM aberto?). Rodar 6.2, desligar e recomeçar |
| 1, com algum `false` | qualquer | rodar 6.2, desligar e me mandar |

**6.2** Tirar a cópia e devolver o identificador da original, tudo ou nada. **Rodar também se o teste reprovou:**
```sql
do $$
declare
  v_emp uuid := (select id from public.companies where id::text like 'INICIO_DO_ID%');
  v_id uuid; v_msg text; n int;
begin
  select count(*) into n from public.whatsapp_messages where company_id = v_emp and message_id like 'TESTE-RECONC:%';
  if n <> 1 then raise exception 'Esperava 1 mensagem marcada, achei %. Nada foi alterado.', n; end if;
  select id, replace(message_id, 'TESTE-RECONC:', '') into v_id, v_msg
    from public.whatsapp_messages where company_id = v_emp and message_id like 'TESTE-RECONC:%';
  delete from public.whatsapp_messages where company_id = v_emp and message_id = v_msg and id <> v_id;
  update public.whatsapp_messages set message_id = v_msg where id = v_id;
end $$;
```
→ Success. Rodar o 6.1 de novo: `copias` 0 e o resto vazio (não há mais mensagem marcada). Se der erro de chave repetida, o
job gravou no mesmo instante: nada mudou, rodar de novo.

## 7. Segunda passada: não falta mais nada
Voltar o marcador, para o job conferir de novo as mesmas horas. Só mexe no marcador, em nenhuma mensagem.

**7.1** Rodar entre o segundo **20 e 50** do minuto, para não cruzar com o job. **Anotar o `total_antes`:**
```sql
update public.line_sync_state set reconciled_until = null
 where company_id = (select id from public.companies where id::text like 'INICIO_DO_ID%')
returning recovered_total as total_antes;
```
**7.2** Esperar 2 minutos e repetir 5.1 e 5.2 até `em_dia` true.
→ a primeira rodada volta a ter **várias `janelas`**, todas com `recuperadas` **0**, e `recovered_total` igual ao
`total_antes`. Ou seja: tudo o que a Evolution devolveu nesse período já está no banco. Se a primeira rodada vier com só 1
janela, o job cruzou com o comando: repetir o 7.1.

## 8. Consulta "depois"
**8.1** Nada do que existia sumiu ou mudou:
```sql
select count(*) as na_foto,
       count(*) filter (where m.id is null) as sumiram,
       count(*) filter (where m.id is not null and (m.message_id is distinct from a.message_id or m.line_id is distinct from a.line_id
         or m.conversation_id is distinct from a.conversation_id or md5(coalesce(m.content, '')) <> a.resumo)) as mudaram
  from public._reconc_antes a left join public.whatsapp_messages m on m.id = a.id;
```
→ `sumiram` **0**, `mudaram` **0**.

**8.2** Repetir a consulta **2.2** e comparar.
→ `mensagens` = `ids_distintos` + `sem_id` nas duas linhas; `anterior` **idêntica**; `atual` igual ou maior.

**8.3** O que entrou depois da foto, por origem (o job só grava mensagem com 2 minutos ou mais; o webhook grava na hora):
```sql
with foto as (select min(foto_em) as em from public._reconc_antes),
novas as (
  select m.*, m.created_at - to_timestamp(m.timestamp) >= interval '115 seconds' as atrasada
    from public.whatsapp_messages m, foto
   where m.company_id = (select id from public.companies where id::text like 'INICIO_DO_ID%') and m.created_at > foto.em)
select case when n.atrasada then 'reconciliacao' else 'webhook' end as origem, count(*) as mensagens,
       count(*) filter (where n.conversation_id is null) as sem_conversa,
       count(*) filter (where l.id is null or l.ended_at is not null) as fora_da_linha_atual,
       count(*) filter (where exists (select 1 from public.whatsapp_messages o
         where n.message_type = 'text' and o.company_id = n.company_id and o.line_id = n.line_id and o.id <> n.id
           and o.remote_jid = n.remote_jid and o.participant_jid is not distinct from n.participant_jid
           and o.from_me = n.from_me and o.timestamp = n.timestamp and o.content = n.content)) as repetidas
  from novas n left join public.whatsapp_lines l on l.id = n.line_id
 group by 1 order by 1;
```
→ `sem_conversa`, `fora_da_linha_atual` e `repetidas` em **0**. Resultado vazio também está certo: nada entrou no período.
`reconciliacao` deve ser `recovered_total` **menos 1** (a cópia de teste, já retirada); se for 0, a linha não aparece.
Número diferente **não reprova**, mas me mande: um aviso da Evolution que chegou atrasado cai na mesma conta, e a mesma pessoa
pode ter mandado o mesmo texto duas vezes no mesmo segundo.

**8.4** Só se 8.3 trouxe `reconciliacao`: são mensagens **reais que o webhook tinha perdido**. Me mandar (sem telefone nem texto):
```sql
select to_char(to_timestamp(m.timestamp) at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI') as enviada,
       round(extract(epoch from m.created_at - to_timestamp(m.timestamp)) / 60) as atraso_min,
       m.message_type, m.from_me, m.remote_jid like '%@g.us' as grupo
  from public.whatsapp_messages m
 where m.company_id = (select id from public.companies where id::text like 'INICIO_DO_ID%')
   and m.created_at > (select min(foto_em) from public._reconc_antes)
   and m.created_at - to_timestamp(m.timestamp) >= interval '115 seconds'
 order by m.timestamp;
```

## Critério de sucesso (todos)
| # | Prova | Passo |
| --- | --- | --- |
| 1 | A Evolution devolve as mensagens da consulta com data: a de teste voltou (`copias` 1, três `true`, `recuperadas` 1 ou mais) | 5.1, 6.1 |
| 2 | Em dia, 1 janela por minuto, sem erro nem estouro de tempo | 5.1 |
| 3 | Nada perdido: a segunda passada tem várias janelas e `recovered_total` não muda | 7.2 |
| 4 | Nada sumiu nem mudou: `sumiram` 0, `mudaram` 0, número anterior idêntico | 8.1, 8.2 |
| 5 | Nada duplicado: `mensagens` = `ids_distintos` + `sem_id` (`repetidas` 0 reforça) | 8.2, 8.3 |

Recuperar mensagens além da de teste **não reprova**: é a reconciliação fazendo o trabalho dela.

**O que o teste não prova:** ele cobre as últimas 24 h, ou desde a troca de número, e "nada perdido" quer dizer nada do que
a **Evolution** guardou. O que a própria Evolution não recebeu, ninguém recupera por aqui.

**Risco pequeno:** se a Evolution reenviar o aviso da mensagem de teste entre o 3.1 e o 6.2, ela pode ir de novo para a
automação. A espera de 3 minutos torna isso improvável, e só atinge a mensagem de teste.

## 9. Fechar
**9.1** Rodar o **Desligar** do começo. Um minuto depois, 5.1 mostra `empresas` 0 na linha mais nova. Deixar ligada de vez é
decisão do Agadir, depois de eu ler os resultados.

**9.2** Me mandar: 0, 2.2, 3.2, 5.1, 5.2, 6.1, 7.2, 8.1 a 8.4.

**9.3** Só depois que eu confirmar, apagar a foto:
```sql
drop table if exists public._reconc_antes;
```

## Desfazer tudo (só se eu pedir)
Desligar e rodar o 6.2 já deixam o banco como antes, mais as mensagens reais recuperadas. Para tirar também essas, nesta ordem:
desligar, esperar 1 minuto, rodar o 6.2 e, com a foto ainda no banco, o bloco abaixo. Ele só apaga se a quantidade bater com a
que o job contou:
```sql
do $$
declare
  v_emp uuid := (select id from public.companies where id::text like 'INICIO_DO_ID%');
  v_foto timestamptz := (select min(foto_em) from public._reconc_antes);
  v_teste int := 1;  -- 0 se a mensagem de teste NÃO voltou no 6.1
  v_total int := (select recovered_total from public.line_sync_state where company_id = v_emp);
  n int;
begin
  if v_foto is null or v_total is null then raise exception 'Sem a foto ou sem o marcador. Nada foi alterado.'; end if;
  delete from public.whatsapp_messages m
   where m.company_id = v_emp and m.created_at > v_foto
     and m.created_at - to_timestamp(m.timestamp) >= interval '115 seconds'
     and not exists (select 1 from public._reconc_antes a where a.id = m.id);
  get diagnostics n = row_count;
  if n <> v_total - v_teste then raise exception 'O job contou %, achei %. Nada foi alterado.', v_total - v_teste, n; end if;
  delete from public.line_sync_state where company_id = v_emp;
end $$;
```
As conversas criadas para essas mensagens ficam, vazias.

## Resultados (30/12/2026, rodado pelo tutor)
| Passo | Resultado |
| --- | --- |
| 0 | desligada, 0 empresas, `connected`, 1 linha ativa, 0 marcadores, 5 rodadas ok |
| 2.2 antes | anterior: 7.249 mensagens, 7.249 ids, 59 conversas; atual: 58 mensagens, 58 ids, 4 conversas; `sem_id` 0 |
| 4 | ligada só nessa empresa (`outras_ligadas` 0) |
| 5.1 | 23:13: 29 janelas, 0 recuperadas; 23:14: 6 janelas, **1 recuperada**; 23:15: 1 janela, 0. Todas 200, sem erro |
| 5.2 | conferido até 23:13:01, em dia, `recovered_total` 1 |
| 6.1 e 6.2 | `copias` 1, os três `true`; cópia retirada, 0 marcadas |
| 7.2 | 23:16 e 23:17: 1 janela; 23:18: 14; 23:19: 21. Sempre 0 recuperadas; `recovered_total` continuou 1 |
| 8.1 | 7.307 na foto, **0 sumiram, 0 mudaram** |
| 8.2 | as duas linhas iguais ao "antes" |
| 8.3 | vazio: nada entrou depois da foto |
| 9 | `reconcile` removida |

**A segunda passada em duas rodadas (14 + 21) é esperada.** É o prazo de 8 s da rodada dividindo a passada, como na primeira
(29 + 6): as duas somam 35 janelas. Refazendo a conta com o `nextWindow` real e esses horários, as contagens fecham e os
marcadores batem ao segundo (23:13:01 e 23:17:00), sem trecho pulado. Entre as rodadas das 23:18 e das 23:19 o marcador
estava entre 16:17 e 16:32, então um `em_dia` true só podia ser de antes de zerar ou de depois das 23:19. O zerar
só apareceu às 23:18 porque o comando rodou depois da rodada das 23:17.
