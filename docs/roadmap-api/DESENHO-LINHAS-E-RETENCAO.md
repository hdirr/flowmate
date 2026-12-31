# Desenho — linha (número) como entidade, troca de número e retenção

> **Status (2026-12-30):** desenho e SQL prontos (`supabase_cf_b_lines.sql`, **PARTES 0 a 3 rodadas**). PARTE 1 e 1.9
> em 30/12: 1 linha, nada sem linha, nenhuma sem número. **Código da linha escrito** (`api/_lib/lines.js`, `src/lib/lines.js`):
> funciona antes e depois da PARTE 2. **No ar (`011e125`) e PARTES 1, 2 e 3 rodadas pelo
> Agadir em 30/12.** PARTE 3: número atual com 3 conversas, 1 grupo e 32 mensagens; arquivado
> com 269 conversas, 40 grupos e 7.249 mensagens; as quatro conferências em 0; contatos 9, leads 9, notas 6. A `/v1` bate. Alerta de disco (`disk.js`) **ligado em 30/12**; camada fria (`coldArchive.js`) escrita e **desligada**. Decisões respondidas em 30/12 (fim do documento).

## É a CF-B1 + B2
O `PLANO-CONFIABILIDADE` já prevê linha como entidade (B1) e `line_id` em conversa e mensagem, com
conversa única por `(empresa, linha, telefone)` (B2). Troca de número é o caso de duas linhas em
sequência na mesma instância. Então é esse desenho, não algo provisório; multi-linha (B3+) aproveita.

## Como marca a linha
- **`whatsapp_lines`:** uma por número da empresa. `ended_at` nulo = ativa; preenchido = arquivada.
- **`line_id`** em conversas, mensagens e grupos, gravado na entrada e nunca recalculado.
- **Arquivar = encerrar a linha: 1 registro**, com 100 ou 10 milhões de mensagens. Por isso não há coluna
  "arquivado" em cada conversa: filtrar pela linha ativa já a exclui, no mesmo índice.
- **Conversa do mesmo cliente no número novo:** conversa nova, ligada ao mesmo contato.
- **Quando troca:** ao **conectar** um número diferente, não ao clicar em desconectar. Reconectar o mesmo
  não muda nada, e um número antigo que volta reabre a linha dele. Vale também para troca fora do botão.
- **Critério para nunca voltar o antigo:**
  - webhook: o evento traz o número dono da sessão (`sender`, v2.3.7). Evento atrasado do número antigo
    vai para a linha antiga;
  - importar, reconciliação e histórico: só mensagens a partir de `started_at` da linha (quando o antigo
    saiu). A Evolution não guarda o dono em cada mensagem, então a data é o critério possível ali. Conversa
    que o chip novo já tinha **antes** da troca fica de fora, ou aparece como do número anterior;
  - tela: a política de acesso (RLS) esconde linha arquivada de quem não é admin, até em aba antiga.

## Contatos: nenhum seria arquivado
Pela `/v1` (empresa do Agadir): **9 contatos, 9 com lead. Ficam 9, arquivados 0.**
- **Nenhum caminho do código cria contato pelo WhatsApp:** só tela, importação, `/v1` e formulário
  público. Todo contato já é "salvo no CRM", então não criei marca de arquivado em contato. A 0.2
  confere isso em todas as empresas; se `sem_nenhuma_marca` vier maior que 0, revemos.
- O que parecia contato misturado são conversas, grupos e "Novos contatos chegando", que sai das
  mensagens e passa a olhar só a linha ativa.
- Hoje no banco: 303 conversas (269 individuais, 34 grupos) e ~7,3 mil mensagens de ~9 dias. A divisão
  entre os números sai na 0.3.

## Filtro "Número anterior" (só admin)
- Em Chats, um seletor: "Número atual" (padrão) e "Número anterior · final 1234 · até 30/12".
- Mostra conversas, grupos e mensagens daquele número, **só leitura**: sem campo de envio.
- Fora de Início, sino, "Novos contatos" e filtros de etiqueta.

## Efeito na `/v1` e no n8n
| Onde | Mudança |
| --- | --- |
| `GET /v1/conversations`, histórico por telefone, `POST /v1/messages` | só a linha ativa |
| `GET /v1/conversations?archived=true` | as do número anterior |
| `GET /v1/conversations/{id}` de uma arquivada | responde, com `archived: true` |
| Enviar para conversa arquivada | `409 conversation_archived` (sairia pelo número novo sem o n8n saber) |
| Eventos | só da linha ativa; ganham `line_id` (campo a mais). Arquivar não dispara evento por conversa |
| Contatos, leads, notas, etiquetas | nada muda |

**Para o n8n:** depois da troca, o mesmo cliente tem outro `conversation_id`. Fluxo que guarda o id deve
usar o `contact_id` ou o telefone.

## Desempenho (Postgres local, 60 mil mensagens; produção: 0.7, 0.8, 3.3 e 3.4)
| Lista | Antes | Depois |
| --- | --- | --- |
| Chats | baixa todas as mensagens de 7 dias (27 mil, em páginas de mil; 107 blocos cada) | 50 conversas com a última mensagem: 206 blocos no total, 0,5 ms |
| `GET /v1/conversations` | lê e ordena a empresa toda: 144 blocos | 3 blocos, 0,04 ms |
| Mensagens de uma conversa | 2.429 blocos, 12,7 ms | 5 blocos, 0,02 ms |

O "depois" não cresce com o arquivado. A tela de Chats passa a listar conversas e a carregar mensagens só
da conversa aberta. Isso corrige também um **defeito de hoje:** o id da mensagem é UUID, mas a busca de
novidades do Chats trata o id como número e nunca encontra nada.

## Resultado da PARTE 0 (produção, 2026-12-30)
| Consulta | Resultado |
| --- | --- |
| 0.1 trocas | 1, `connected`; o antigo saiu às 14:34 UTC e o novo entrou às 18:42 UTC |
| 0.2 contatos | 9, todos salvos no CRM; `sem_nenhuma_marca` 0: **nenhum contato arquivado** |
| 0.3 mensagens | 7.249 do antigo, 22 do novo; 303 conversas (4 com mensagem do novo); 41 grupos |
| 0.4 e 0.5 tamanho | mensagens: 22 MB + 15 MB de índices (**~5,3 KB por mensagem**); banco 51 MB; ~802 mensagens/dia |
| 0.6 e 0.6b | chaves únicas como previsto; 0 conversas sem registro |
| 0.7 Chats hoje | 447 blocos e ~4 ms **por página de mil** mensagens; a tela baixa todas as páginas dos 7 dias |
| 0.8 `/v1/conversations` hoje | lê a tabela inteira: 12 blocos, ~0,3 ms (pequeno porque são 303 conversas; cresce com elas) |
| 0.9 `whatsapp_instances` | sem chave única em `company_id`; 0 linhas |
| 0.10 peso das mensagens | 7.273 vivas, 1.209 mortas; linha viva de 305 bytes |
| 0.11 empresas | 2: a do Agadir e a IVE (sem mensagens, nenhuma chave ligada) |

- **`whatsapp_instances` vazia, causa confirmada (RESOLVIDO em 30/12: SQL rodado, política fechada, chave criada, 1 registro):** o código grava com upsert por `company_id`, a coluna não tem chave
  única e o Postgres recusa sempre (`42P10`, reproduzido localmente); o erro era ignorado. A tela funciona porque
  pergunta o estado à Evolution. **Sem a tabela, a reconciliação pula a empresa e os alertas de linha caída e
  silenciosa não disparam**, mesmo com as chaves ligadas. Correção em duas partes: o código (erro no log; `/status`
  segue a Evolution em vez do último estado gravado) e depois `supabase_whatsapp_instances_unique.sql`.
  A PARTE 1 não depende disso: parte das empresas com dados de WhatsApp.
  Antes de ligar `reconcile`: corrigir a repetição da última janela (**feito em 30/12**) e fechar a política `company_own`, que
  deixava um usuário logado alterar o registro da própria empresa (**fechada em 30/12**, consulta 2 do mesmo SQL). A reconciliação e os alertas já montam o nome da instância pelo id da empresa.
- **`conversations` sem política: intencional** (`supabase_rls.sql`, seção 6): só o servidor lê. A lista nova do
  Chats vai pelo servidor, sem abrir a tabela. A política da PARTE 1 é restritiva e não libera nada.

## Retenção em camadas
1. **Ativo:** número atual. Continua a janela de 7 dias (+2) do FlowMate; o resto fica na Evolution.
2. **Arquivado:** número anterior, fora das buscas, por 6 meses (configurável por empresa).
3. **Frio (pronto, desligado):** exporta para o bucket **privado** `line-archive`, um pacote por linha
   (partes comprimidas + manifesto com contagem e soma de verificação), relê e confere, e só então apaga
   em lotes pequenos. `line_exports` guarda cada passo. Sem `verified`, não apaga.
   - **Duas chaves na Vercel:** `COLD_ARCHIVE=on` copia e confere, sem apagar nada; `COLD_ARCHIVE_PURGE=on` apaga, e
     não vale sem a primeira. Prazo por empresa: `features.archive_months` (padrão 6).
   - **Só saem mensagens**, e só as que estão numa parte com a soma do manifesto e continuam iguais no banco na hora
     de apagar. Conversas, etiquetas e grupos são copiados, mas ficam no banco.
   - `verified` só depois de reler todas as partes e a contagem bater com a do banco.
   - Diferença em qualquer conferência → `failed` + alerta `cold_archive_failed`, a exclusão para, e nova cópia só 24 h
     depois. Falha de rede → continua de onde parou.
   - **Nunca apagar a pasta de uma exportação, nem `failed`:** se a exclusão já tinha começado, é a única cópia do que saiu.
   - **Antes de ligar a exclusão:** ensaio só com `COLD_ARCHIVE=on` no bucket real (nunca testado), e uma função SQL que
     trave a linha, confira e apague na mesma transação. Hoje, se o número voltar entre as duas consultas, sai do banco
     um lote de até 100 mensagens (que está no arquivo).
   - Depois de apagada, a linha (`cold_at`) sai do filtro "Número anterior". **Não há tela para reabrir o arquivo**; a
     mídia do bucket `whatsapp-media` não é copiada nem apagada.

## Proteção até a linha existir (deploy pequeno, 2026-12-30, sem SQL)
**Problema:** a importação de conversas rodava sozinha a cada 10 min com o Chats aberto por um admin (o id da
mensagem é UUID e a busca de novidades o tratava como número, então a tela achava que tinha parado de receber).
Ela trazia de volta mensagens e grupos do número antigo e apagava as com mais de 9 dias da instância toda.

**O que mudou** (corte = saída do número antigo, em `whatsapp_number_changes`; `currentNumberSince`):
- **Importar conversas:** só mensagens a partir do corte; grupos só os que o número atual participa; **em empresa
  que trocou de número, nada é apagado**. Sem troca, igual a antes.
- **Reconciliação:** a janela nunca começa antes do corte.
- **Falha ao ler a troca:** não importa, não apaga e não reconcilia (na dúvida, não mexe).
- **Chats:** novidades pela hora de gravação. Mensagem nova aparece em ~3 s, sem tirar do lugar quem está lendo, e a importação automática volta a
  ser só o que era para ser: 5 min sem nada chegar.

**Depende do registro da troca:** só vale se ela estiver em `whatsapp_number_changes` (feita pelo botão, com o
número conectado). Troca feita só pelo celular ou pela Evolution não é vista por esta proteção. Conferir em
Configurações → WhatsApp a linha "Última troca", ou na consulta 0.1.
**O que ainda não resolve:** o que já está misturado na tela continua misturado, e rolar uma conversa para cima
(ou abrir uma sem mensagens recentes) ainda busca na Evolution mensagens do número antigo, só para exibir. Isso é
das PARTES 1 e 2 e do código novo.
**Provisório:** sem a limpeza por idade, o banco da empresa que trocou cresce até ~24 MB por mês, reusando antes o espaço livre da tabela (ver Estimativas), até a política nova.
**Pendência antiga encontrada (CORRIGIDA em 30/12, `relatorios/CF-A4.md`; testada na Evolution real em 30/12, segue desligada):** em dia, a reconciliação repete a última janela até o
prazo da rodada acabar.
**Testes:** servidor 21/21 e a tela real de Chats num servidor local, tudo com dados simulados.

## Proteção do disco
- **Supabase:** `database_size_bytes()` a cada 15 min, sobre `SUPABASE_DB_LIMIT_MB` (padrão 500). 70 % → alerta
  `disk_high`; 85 % → `disk_critical` e a camada fria, se ligada, antecipa a linha mais antiga. Com a exclusão ligada, **no máximo uma por
  semana**: apagar não encolhe o arquivo do Postgres, só libera espaço dentro dele, e a medida continua alta. Fecha 3
  pontos abaixo do limite.
- **Evolution:** ela não informa o disco. Vem do Railway (`RAILWAY_PROJECT_TOKEN`, decisão 3): volumes do ambiente do
  token, com os mesmos dois níveis. Sem o token, não mede. Falha ao medir não abre nem fecha alerta.
- **Ligado em 30/12:** Supabase 11%, volumes do Railway 10% e 20%, nenhum alerta aberto.
- **O que precisa existir** (passo a passo em `relatorios/ROTEIRO-SESSAO-TUTOR-2.md`): `OPS_ALERTS=on`, o agendador (`JOBS_SECRET` + PARTE 7 da CF-A) e, para o e-mail,
  `RESEND_API_KEY` e `OPS_ALERT_EMAIL`. Sem os dois últimos, o alerta só fica gravado em `ops_alerts`.

## Estimativas
Base: ~800 mensagens/dia nesta linha (34 grupos incluídos) e ~720 bytes por mensagem com os índices novos
(medido localmente; uso 1 KB por folga).

**Conferido com a produção (0.10, 30/12):** a linha viva tem 305 bytes e o conteúdo todo soma ~2 MB. Com índices sem
sobra dá ~0,75 KB por mensagem, então **a base de 1 KB desta tabela vale**. Os ~5,3 KB medidos são espaço de linhas
já apagadas que o Postgres guarda para reusar, não crescimento.
- **Sem a limpeza por idade** (situação atual): ~18 MB por mês de dados novos (24 MB com a folga). Primeiro eles ocupam
  os ~19 MB já livres dentro da tabela (~60 mil mensagens, ~2 meses); os índices podem crescer antes.
- **Recuperar o espaço** é opcional e só depois da PARTE 2, que regrava as mensagens: `vacuum full` levaria os
  ~37 MB a ~6 MB, travando a tabela por alguns segundos. Com 51 MB de 500 MB, não há pressa.

| Cenário por linha | Ocupa | Supabase grátis (500 MB) | Pro (8 GB) |
| --- | --- | --- | --- |
| **Política proposta** (7–9 dias no banco) | ~8 MB estáveis | ~35 linhas | ~700 linhas |
| Proposta + caixa de entrada durável (evento cru, 7 dias) | ~25 MB | ~12 | ~230 |
| Guardar tudo do número atual, 6 meses | ~24 MB/mês → ~145 MB | ~2 | ~40 |

Contas a 70 % do limite (o ponto do alerta). Cada número arquivado soma ~8 MB por até 6 meses. No grátis, o
projeto pausa sem uso, e o tráfego do Chats atual pesa antes do disco; no Pro, com centenas de linhas, o
limite passa a ser processamento e a Evolution, não o banco.

## Ordem segura
1. PARTE 0 (leitura) e decisões. 2. PARTE 1 (aditiva; o código de hoje segue igual). 3. Eu faço o código e
o deploy. 4. PARTE 1 de novo (preenche quem entrou no intervalo) e PARTE 2 (separa a troca de 30/12), **só com o meu
aviso**. 5. PARTE 3 (conferência). **Do passo 2 ao 4, não trocar de número.** Depois da PARTE 2, o código liga
ao CRM as conversas criadas a partir de mensagens importadas (elas nascem sem contato).

## Decisões do Agadir (respondidas em 2026-12-30: **sim nas três**)
0. ~~Deploy pequeno de proteção agora?~~ **Sim** (30/12); ver "Proteção até a linha existir".
1. **Atendente na conversa na hora da troca:** a conversa nova começa com "Atendimento humano" também?
   **Sim:** evita a automação responder por cima. (O SQL já faz assim para a troca de 30/12.)
2. **Histórico do número antigo além dos ~9 dias:** só existe na Evolution (~318 mil mensagens). "Número
   anterior" deve ler de lá ao rolar para cima? **Sim**, só admin, e não podar a Evolution antes.
3. **Alerta do volume do Railway:** **Sim**, com token de **PROJETO** (um projeto, ambiente production),
   **nunca de conta**. Criado pelo Agadir, no cofre e na Vercel como `RAILWAY_PROJECT_TOKEN` desde 30/12.
   Header `Project-Access-Token` (não `Authorization: Bearer`).
   - A documentação do Railway **não diz que esse token é só de leitura**: tratar como capaz de alterar o
     ambiente. O código só faz a consulta do volume, no servidor, e nunca escreve o token em log.
   - Os campos `currentSizeMB` e `sizeMB` existem no esquema público (conferido em 30/12).
   - **Confirmado em 30/12 com o token real:** o token de projeto lê o uso dos volumes. Não trocar por token de conta.

## Teste do SQL
42/42 num Postgres 17 local (7 deles no estado de produção: `whatsapp_instances` vazia, `conversations` sem política) com dados fictícios: as quatro partes, reexecução, código de hoje e código novo
gravando entre as PARTES 1 e 2, várias trocas no mesmo dia, empresa sem troca, mensagem sem conversa ou sem
data, etiquetas, grupo nos dois números, acesso de vendedor e admin, troca futura, evento atrasado, número
que volta, recusas da PARTE 2 e o rollback das PARTES 1 e 2 (com outra empresa que trocou depois).
**Não testado:** no banco real.
