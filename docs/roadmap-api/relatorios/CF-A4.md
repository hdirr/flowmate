# CF-A · A4 — Reconciliação por linha (código atrás da chave)

**Status:** código no ar, **testado com a Evolution real em 30/12/2026** (só na empresa do Agadir, 5 critérios de 5) e **chave
`reconcile` desligada** (nenhuma empresa). Liberada para ligar só na empresa do Agadir; a decisão é dele.
O SQL (`supabase_cf_a.sql`, partes 3, 4 e 7) já está aplicado, e o agendador roda desde 30/12/2026. **Plano:** `PLANO-CONFIABILIDADE.md`, A4.

## O que mudou
- **`api/_lib/reconcile.js` (novo):**
  - **Quando roda:** a cada execução do processador (`/api/whatsapp/jobs`), para cada empresa
    com a chave `reconcile` e instância conectada.
  - **Janela:**
    - pede à Evolution as mensagens de uma janela de **30 min**, começando **10 min antes**
      do marcador (sobreposição);
    - nunca mais perto de agora que **2 min** (o webhook normal tem a vez) e nunca antes de
      7 dias;
    - na primeira vez, começa 24 h atrás.
  - **Gravação:**
    - grava só as que faltam, com a conversa vinculada;
    - upsert em `(company_id, message_id)`: idempotente.
  - **Marcador:** `line_sync_state.reconciled_until` só avança quando a janela inteira foi
    conferida. Em erro ou sem tempo, não avança e o erro fica registrado. **Nunca pula
    buraco.**
  - **Só grava:**
    - não muda o estado da conversa;
    - **não** dispara `message.received`: uma mensagem recuperada horas depois não deve gerar
      resposta automática atrasada;
    - conta as recuperadas (`last_recovered`, `recovered_total`) para a tela de saúde (A5).
  - **Pede as páginas por `offset`** (a Evolution 2.3.7 ignora `limit`; ver o diagnóstico).
  - **Freio:** se a Evolution ignorar o filtro de data, para quando a página trouxer mensagem
    anterior ao início da janela (a prova de que o filtro foi ignorado), **só se a página
    estiver em ordem decrescente**. Em ordem crescente ou misturada, segue paginando: mais
    caro, mas não pula buraco.
  - **Chave única global de `message_id` (de hoje):** se ela barrar o lote (mensagem de outra
    empresa, ex.: mesmo grupo), grava linha a linha e conta as "ocupadas" (log), sem travar a
    janela.
  - **Marcador ilegível:** se a leitura do marcador falhar, pula a linha nesta rodada (não
    recomeça do zero nem zera o total). Erro ao gravar o marcador fica registrado.
  - **Conversa nova:** quando a mensagem recuperada é de um número sem conversa, a conversa é
    criada em `automation`, como o webhook faria. Nada é disparado.
  - Ignora `@broadcast`/`@newsletter` e mensagens sem conteúdo (reações etc.), como o sync.
- **`/api/whatsapp/jobs`:** chama a reconciliação depois da caixa de entrada. Prazo total de
  8 s: a caixa de entrada passou a ter **5 s** (antes 8 s), o que reduz a vazão quando houver
  fila. O JSON de resposta ganhou o campo `reconcile`.

## Correção de 30/12/2026: a última janela se repetia
- **Defeito:** com a linha em dia, a sobreposição de 10 min fazia a próxima janela terminar onde a anterior já tinha
  terminado. A rodada pedia a mesma janela à Evolution até acabar o prazo de 8 s, a cada minuto. E a primeira empresa
  gastava o tempo de todas: a segunda nunca era conferida.
- **Correção:** janela que não passa do marcador não é pedida (`nextWindow`), e o marcador não recua dentro da rodada (duas
  rodadas ao mesmo tempo podem, no pior caso, reconferir um trecho). Em dia, é **um
  pedido por minuto e por linha**, cobrindo de ~13 a 2 min atrás; mensagem que a Evolution gravar com até ~10 min de atraso
  ainda é recuperada.
- **Teste local, versão antiga × nova, mesmos 20 casos:** a antiga falha em 9; a nova passa em todos (em dia, 10 rodadas,
  mensagem atrasada, sem duplicar, primeira vez sem buraco, duas empresas, troca de número).
- **Limite conhecido, "sessão surda":** se a linha ficar conectada sem receber, as janelas vazias passam como conferidas. Se
  as mensagens entrarem na Evolution horas depois, com a hora antiga, a reconciliação **não volta** para buscá-las: usar
  "Importar conversas". Quem avisa desse caso é o alerta `line_silent`.
- **Continua em aberto (antes de ligar em mais de uma empresa):** as empresas são conferidas em ordem fixa. Se uma tiver
  uma janela tão cheia ou lenta que não caiba na rodada, ela não avança e atrasa as seguintes.

## Como testei
- **Local:** 24/24, banco e Evolution falsos:
  - janelas (primeira vez, sobreposição, perto de agora, em dia, teto de 7 dias);
  - linha a partir do registro;
  - grava só o que falta e vincula a conversa;
  - página por `offset`;
  - idempotente;
  - 250 mensagens em 3 páginas;
  - filtro ignorado não grava fora da janela;
  - freio com 1000 mensagens para na 2ª página;
  - sem tempo não avança;
  - erro da Evolution;
  - só empresas com a chave;
  - marcador e total acumulado;
  - linha desconectada pula;
  - erro não avança o marcador;
  - chave global barra o lote → linha a linha (grava a que pode, conta a ocupada);
  - ordem crescente com filtro ignorado não freia;
  - marcador ilegível pula a linha sem zerar o total.
- **Produção** (`0886bb9`): `GET /jobs` 405; `POST /jobs` 503 `jobs_not_configured` (sem
  `JOBS_SECRET`, nada roda até o agendador existir); **smoke idêntico** à base nova da CF-A1.

## Teste com a Evolution real (30/12/2026)
Resultados completos no fim de `ROTEIRO-TESTE-RECONCILIACAO.md`. O que ficou provado:
- **A consulta com data em ISO funciona na Evolution 2.3.7:** devolveu a mensagem de teste que "faltava" no banco.
- **Nada duplicado, perdido ou alterado:** 7.307 mensagens na foto, 0 sumiram, 0 mudaram; a segunda passada recuperou 0.
- **Em dia, 1 janela por minuto:** a correção da última janela vale em produção.
- **Ritmo:** de 14 a 29 janelas nas rodadas que gastaram o prazo todo. Uma passada maior que isso se divide em rodadas e
  continua do marcador, sem buraco. O pior caso, 7 dias parada (~500 janelas), levaria de 17 a 36 minutos nesse ritmo.

**Não ficou provado:** se quem recorta a janela é o filtro da Evolution ou a defesa do código (com a lista em ordem
decrescente, os dois dão o mesmo resultado, só muda o custo), a ordem decrescente, janela com mais de 100
mensagens (mais de uma página) na Evolution real, e mais de uma empresa ligada.

## O que faltava confirmar antes do teste (histórico)
Roteiro: `ROTEIRO-TESTE-RECONCILIACAO.md`. `recovered: 0` não distingue "nada faltava" de "lista
vazia", então ele faz uma mensagem de teste "faltar" no banco, sem apagar, e confere que ela volta. Testado localmente com o
código real e quatro Evolutions simuladas: certa, certa com uma mensagem perdida, lista vazia e fuso errado (as duas
últimas reprovam, como devem).

- **Formato do filtro de data** aceito pela Evolution 2.3.7 em `where.messageTimestamp` (o
  código manda data ISO; a fonte converte data → segundos). **Risco de buraco silencioso:** se a
  Evolution entender errado e devolver lista vazia, a janela passa como conferida.
- **Primeiro teste** (empresa do Agadir): numa janela que sabidamente tem mensagens, a Evolution
  precisa devolver registros, e a contagem precisa bater com a de `whatsapp_messages` da mesma
  janela. Não basta ver `last_error` vazio.
- **Ordem decrescente** do `findMessages` na 2.3.7 (`orderBy messageTimestamp desc`, pela fonte).

## Fora desta etapa (registrado)
- O "Importar conversas" e a rolagem do histórico ainda mandam `limit`. Trocar para `offset`
  muda o número de mensagens que a tela recebe, então fica para uma etapa própria, com teste
  na tela.
