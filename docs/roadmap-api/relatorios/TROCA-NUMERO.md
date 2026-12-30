# Trocar o número de WhatsApp pela tela

**Status:** no ar (`7487af1`) e **SQL rodado em produção** (ver "Produção"). O botão já aparece na tela.
**Pendente:** o teste real da troca, quando o chip novo estiver ativo.

O botão depende da tabela do histórico (`supabase_whatsapp_number_changes.sql`). Sem ela, ele não
aparece e o servidor recusa a troca: nunca se desconecta sem registrar.

## O que faz
Configurações → WhatsApp, conectado, só admin: **"Desconectar e conectar outro número"**.
1. Confirmação com o texto combinado.
2. `POST /api/whatsapp/change-number` (rota nova no catch-all; continua com 7 funções):
   - lê o número atual **na Evolution** (`fetchInstances`), porque o `phone` do banco é zerado a cada
     evento `connecting`; se ela não informar, usa o do banco; se nenhum souber, registra nulo;
   - registra a troca **antes** do logout;
   - chama `instance/logout` e confirma pelo estado real da conexão, não só pela resposta.
3. A tela pede o QR pelo mesmo `POST /connect` de sempre, com `fresh: true`: a Evolution pode devolver
   o QR antigo que ficou em memória, então o servidor pede de novo 1,5 s depois. Aviso "Leia com o
   WhatsApp do novo número".
4. QR com mais de 40 s (na Evolution dura 45 s): a tela confere se já conectou e, se não, mostra
   "Este QR expirou" e **"Gerar novo QR"**.
5. Quando o número novo conecta, o webhook `connection.update` completa o registro (`new_phone`). Troca
   que ficou no meio (função interrompida, logout não confirmado) também é completada, desde que o
   número que entrou seja diferente do antigo.

**Nada é apagado:** o `logout` da v2.3.7 tira só as credenciais da sessão. Mensagens, chats e webhook da
instância ficam, e o `/connect` regrava o webhook. No Supabase só mudam o status da linha e o histórico.

## Quando falha
| Situação | O que acontece |
| --- | --- |
| Evolution fora | 502, nada alterado, segue conectado |
| Não deu para registrar | 503, **não desconecta** |
| Logout recusado | 502, segue conectado, erro na tela; registro `failed` |
| Logout sem resposta, mas desconectou | segue para o QR |
| Logout sem resposta e estado desconhecido | 502 pedindo para atualizar a tela; clicar no botão de novo também resolve |
| Desconectou e o QR não veio | "Falta conectar o novo" + "Gerar novo QR" |

## Limites
- Recarregar a página no meio da troca: volta para "Nenhum WhatsApp conectado" e "Conectar WhatsApp"
  (funciona igual, só sem o aviso do número novo).
- QR gerado de novo antes de o atual girar pode durar menos que 40 s. Se o celular recusar, gerar outro.
- Conversas são por cliente, não por número: quem falar com o número novo cai na **mesma conversa** de
  antes. É o esperado para a empresa que só trocou de chip.
- A linha sem mensagens logo após a troca pode abrir o `line_silent` (se ligado).
- Tempo máximo teórico da rota: ~30 s (normal: poucos segundos). O limite da função na Vercel segue a
  confirmar; se ela morrer no meio, a tela pede para atualizar.
- A espera entre o logout e o QR novo (1 s + 1,5 s) é estimativa a partir do código da Evolution; só o
  teste com o chip novo confirma. Se vier um QR que o celular recusa, "Gerar novo QR".
- O `/status` não rebaixa sozinho para "desconectado" se o webhook de queda se perder (já era assim).
- Dois admins trocando ao mesmo tempo podem gerar dois registros; nenhuma conversa se perde.

## Mensagens do número antigo na Evolution: recomendação (não feito)
| Opção | A favor | Contra |
| --- | --- | --- |
| **A. Mesma instância, sem apagar** (o que foi feito) | Reversível; a rolagem do histórico continua | As mensagens antigas seguem no volume |
| B. Mesma instância, apagando as antigas | Alivia o banco | **Irreversível.** O Supabase guarda ~7 dias; o resto do histórico só existe na Evolution. Apagar linhas não devolve disco sem `VACUUM FULL` |
| C. Instância nova por número | Separa os números | O nome `flowmate-{empresa}` está em todo o código (webhook, envio, histórico, reconciliação); a tela perderia o histórico antigo e o volume não diminui |

**Recomendação: A agora.** Depois de algumas semanas com o número novo estável, podar por **idade** (90
dias, proposta do `RET-1.md`), com conferência e cópia antes, o que vale para qualquer número. Exceção:
volume acima de 70 %. A opção C faz sentido junto com multi-linha ou troca de motor.

## Testes
- **Servidor: 39/39**, com Evolution e banco falsos (`numlocal.mjs`, fora do repo): sucesso, cada falha
  da tabela, permissão, outra empresa, sem a tabela, webhook do número novo, troca interrompida, QR velho, e `connect` comum
  igual a antes.
- **Tela:** a página real de Configurações num servidor local com API simulada: cancelar, falha no
  logout, resposta que não é JSON, QR que não veio, expiração, novo QR, leitura, sem a tabela e gerente.
- `npm run build` ok.
- **Não testado:** contra a Evolution real. O número de produção não foi desconectado.

## Produção
| Caso | Resultado |
| --- | --- |
| Deploy `7487af1` | confirmado pelo status do GitHub |
| Smoke | **idêntico** |
| `GET` e `POST /api/whatsapp/change-number` sem login | 401 |
| SQL, PARTE 0 (rodado pelo Agadir) | `null` (a tabela não existia) |
| SQL, PARTE 1 | sem erro |
| SQL, PARTE 2 | rls `true`, políticas 0, colunas 11, linhas 0 (como esperado) |
| Botão na tela (conferido pelo Agadir) | aparece |
| Troca real do número | **pendente** (chip novo) |

## Roteiro (Agadir, com o chip novo ativo)
1. ~~Rodar o SQL (PARTES 0, 1 e 2) e recarregar Configurações → WhatsApp.~~ Feito.
2. Clicar no botão, confirmar e ler o QR com o celular do **número novo**.
3. "Já escaneei": aparece conectado, com o número novo e a linha "Última troca".
4. Mandar mensagem de outro celular para o número novo e responder pela tela.
5. No celular antigo, em Aparelhos conectados, conferir que o FlowMate saiu.
