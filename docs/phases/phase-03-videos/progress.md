# phase-03-videos — Progress

**Status:** completed
**SIs:** 16/16 completed

### SI-03.1 — Preparar storage, fila e configuração
- **Status:** completed
- **Tests:** 151/151 passing (unit e integração, 3 rodadas), 52/52 e2e; 7 testes novos em env.validation.integration-spec.ts
- **Observations:**
  - Imagem do MinIO testada: `cgr.dev/chainguard/minio:latest`, versão `RELEASE.2026-12-21T00-09-29Z`.
  - `migrations.integration-spec.ts` (projeto base) podia falhar com `deadlock detected` (visto em uma rodada): apagava as tabelas ao mesmo tempo, e o log do PostgreSQL mostra os `DROP TABLE` do próprio teste travando uns aos outros. Passou a apagar uma por vez.

### SI-03.2 — Criar a entidade Video e a migration
- **Status:** completed
- **Tests:** 163/163 passing (unit e integração), 52/52 e2e; 12 testes novos em video.entity.integration-spec.ts, public-name.util.spec.ts e migrations.integration-spec.ts
- **Observations:**
  - `VideosModule` criado já neste passo, só com o registro de `Video` (o plano o previa no SI-03.5): sem ele a aplicação não inicia, porque `Channel` passou a apontar para uma entidade não registrada.
  - O teste de migrations também compara as migrations com as entidades e falha se uma mudança de entidade ficar sem migration.

### SI-03.3 — Criar o módulo de storage
- **Status:** completed
- **Tests:** 178/178 passing (unit e integração), 52/52 e2e; 15 testes novos em src/storage, com o MinIO real
- **Observations:**
  - A listagem das partes não usa o `paginateListParts` do SDK: ele ignora `IsTruncated`, e o MinIO devolve o marcador `"0"` na última página, o que gera um laço infinito. O laço próprio obedece a `IsTruncated`.
  - `requestChecksumCalculation: 'WHEN_REQUIRED'` nos dois clientes: por padrão o SDK assina um checksum do corpo, que não é conhecido ao gerar a URL de uma parte.
  - `StorageModule` já importado no `VideosModule`; ao iniciar, a aplicação cria o bucket.
  - Revisão após o SI-03.7: toda chamada ao storage tem tempo máximo (5 segundos; 60 para juntar o arquivo) e, sem resposta, falha com `STORAGE_UNAVAILABLE` (503), código acrescentado ao catálogo. Antes, um storage travado prendia as conexões do banco, e até o login parava. Prova com o container pausado e 12 pedidos de envio: o login passou de sem resposta em 12 segundos para 0,1 segundo.
  - Conferido fora do Docker: arquivo baixado por `localhost:9000` com a URL assinada; sem a assinatura, `403`.

### SI-03.4 — Criar o módulo de fila
- **Status:** completed
- **Tests:** 188/188 passing (unit e integração), 52/52 e2e; 10 testes novos em src/queue, com o Redis real
- **Observations:**
  - O limite de 3 segundos sem o Redis fica no `VideoQueueService`, e não na conexão: o `@nestjs/bullmq` reaproveita a conexão da fila no worker, que precisa esperar a volta do Redis.
  - Ao estourar o limite, a operação para antes de gravar, para a tarefa não surgir depois de a API ter respondido com erro. Só uma gravação já enviada no instante da queda ainda pode valer: o SI-03.10 deve conferir o status do vídeo antes de processar.
  - Job com sucesso é removido da fila (o resultado fica no banco); job com falha fica 7 dias para análise.
  - O `QueueModule` ainda não é importado pela aplicação; entra no SI-03.7, seu primeiro uso.

### SI-03.5 — Iniciar o envio do vídeo
- **Status:** completed
- **Tests:** 212/212 passing (unit e integração), 68/68 e2e; 24 testes novos em src/videos e 16 em test/videos-upload.e2e-spec.ts
- **Observations:**
  - A trava na linha do canal foi conferida pelo avesso: sem ela, o teste dos 5 pedidos simultâneos falha.
  - Revisão após o SI-03.7: o caractere nulo, que o PostgreSQL não grava em texto, causava erro `500`. Agora é recusado com `400` no nome do arquivo e no título, e um `publicName` fora do formato responde `404` sem consultar o banco.
  - O envio é aberto no storage antes da transação. Se o pedido for recusado pelo limite, ou a gravação falhar, o envio é cancelado.
  - O limite de 60 chamadas por minuto vale por rota e por endereço IP, como o limite já existente.
  - Conferido na aplicação em execução, do cadastro ao início do envio, com o Swagger ligado.

### SI-03.6 — Enviar, retomar e cancelar
- **Status:** completed
- **Tests:** 227/227 passing (unit e integração), 89/89 e2e; 15 testes novos em videos.service.spec.ts e 21 em test/videos-upload.e2e-spec.ts
- **Observations:**
  - Ao cancelar um envio que o storage já não reconhece, o arquivo final também é removido: uma conclusão interrompida pode ter juntado as partes sem atualizar o banco.
  - Conferido fora do Docker, com um arquivo de 150 MiB: envio da parte 1, consulta, envio só das que faltavam e cancelamento. O MinIO também aceita o envio a partir do navegador (CORS).
  - Revisão após o SI-03.7: se o arquivo já foi juntado e a fila falhou, a consulta das partes informa todas como recebidas. Antes respondia `UPLOAD_EXPIRED`, e a pessoa reenviaria um arquivo que já tinha chegado.
  - Revisão após o SI-03.7: o link de cada parte leva o tamanho exato dela na assinatura, e o MinIO recusa qualquer outro com `403`. Antes, dava para declarar 1.000 bytes e enviar 20 MiB; só a conclusão barrava.

### SI-03.7 — Concluir o envio
- **Status:** completed
- **Tests:** 247/247 passing (unit e integração), 97/97 e2e; 20 testes novos em src/videos e 8 em test/videos-upload.e2e-spec.ts
- **Observations:**
  - A conferência compara o tamanho de cada parte, e não só a soma: partes cortadas no lugar errado podem somar certo, e o storage as recusaria com um erro sem explicação. O código continua sendo `UPLOAD_SIZE_MISMATCH`.
  - Cancelar e concluir ao mesmo tempo: o cancelamento (SI-03.6) só remove o rascunho se ele ainda estiver em `draft`, e só apaga o arquivo final depois disso. O MinIO aceita cancelar enquanto junta as partes e mesmo assim cria o arquivo; a conclusão, ao ver que o vídeo foi cancelado, remove esse arquivo.
  - Se a fila falhar em uma repetição com o vídeo já em `processing`, ele continua assim, e não volta a `draft`: o job pode já estar em execução.
  - Conferido fora do Docker, com um arquivo de 150 MiB e o Redis desligado: `503` e volta a `draft`; com o Redis de volta, `202` sem reenviar e um só job.
  - Após a revisão dos passos 1 a 7 contra os critérios e os contratos: 262/262 (unit e integração) e 105/105 e2e, com o `503` também coberto pela rota.

### SI-03.8 — Consultar o vídeo e recuperar tarefa perdida
- **Status:** completed
- **Tests:** 274/274 passing (unit e integração), 114/114 e2e; 12 testes novos em src/videos e 9 em test/videos.e2e-spec.ts
- **Observations:**
  - O link da thumbnail vale o mesmo que os de assistir e baixar (48 horas, configurável).
  - Recriar uma tarefa deixa um aviso no log, para o caso não passar despercebido. Só a fila fora do ar é tolerada; qualquer outro erro aparece.
  - Os campos inteiros da resposta aparecem como `integer` no OpenAPI; os DTOs anteriores foram corrigidos no SI-03.15.
  - Conferido na aplicação em execução: com a tarefa apagada do Redis, a consulta a recria uma só vez; com o Redis desligado, a consulta responde normalmente.

### SI-03.9 — Extrair metadados e thumbnail com FFmpeg
- **Status:** completed
- **Tests:** 313/313 passing (unit e integração), 114/114 e2e; 39 testes novos em src/media, com vídeos reais lidos do MinIO
- **Observations:**
  - O formato é conferido nos primeiros bytes do arquivo, antes do FFmpeg: marca `ftyp` diferente de `qt` para MP4, e `webm` para WebM (um MKV é recusado). O FFmpeg só pode abrir esse formato, e só por HTTP: uma playlist disfarçada de vídeo poderia apontar para arquivos do servidor.
  - Um MP4 com o índice no início e cortado ao meio parece perfeito: duração e thumbnail saem normalmente. Por isso o fim do arquivo também é conferido. Um WebM cortado não é detectado: sem índice, seria preciso ler o arquivo inteiro.
  - O WebM gravado por navegador não informa a duração; ela é medida pelo último quadro.
  - Vídeo de celular em pé: largura e altura são informadas como aparecem na tela.
  - Antes de culpar o arquivo, o serviço confirma que o storage ainda responde: uma leitura interrompida parece um arquivo corrompido.
  - Medido com vídeos de 40 MB e de 198 MB: o FFmpeg busca cerca de 40 MB nos dois casos.
  - Revisão dos passos 8 a 11: quando não há imagem em 10% da duração (som bem mais longo que a imagem, ou um só quadro), a thumbnail é o primeiro quadro. Antes, esses vídeos válidos eram recusados como corrompidos.
  - Revisão dos passos 8 a 11: o codec também é conferido (H.264, H.265, VP8, VP9 e AV1). Antes, um codec desconhecido virava falha nossa, com novas tentativas que nunca dariam certo, e um codec antigo chegava a `ready` sem tocar no navegador. O H.265 é aceito, embora não toque em todos os aparelhos (TD-07).
  - `MediaFileError` é problema do arquivo; qualquer outro erro é nosso. A URL assinada nunca aparece nas mensagens de erro.

### SI-03.10 — Processar o vídeo
- **Status:** completed
- **Tests:** 337/337 passing (unit e integração), 114/114 e2e; 24 testes novos em src/videos/processing, com MinIO, Redis, banco e FFmpeg reais
- **Observations:**
  - O `VideoProcessingModule` liga o consumidor da fila ao ser importado; por isso só o `WorkerModule` (SI-03.11) deve importá-lo.
  - Falha do arquivo encerra o job com sucesso: o resultado fica no vídeo, e não há o que repetir.
  - A desistência por falha nossa é gravada no evento `failed` da fila, e não dentro do processamento. Assim cobre também o worker que morre no meio do serviço: na segunda vez a fila encerra o job sem chamar o processamento, mesmo com tentativas sobrando. Conferido matando o worker duas vezes.
  - Se nem a desistência puder ser gravada (banco fora do ar), o vídeo continua em `processing` sem job, e a próxima consulta recria a tarefa (SI-03.8).
  - Revisão dos passos 1 a 11: o worker grava em `mime_type` o tipo real. Um WebM renomeado para `.mp4` ficava `ready` como `video/mp4`. O objeto no storage mantém o tipo declarado; a URL de assistir (SI-03.14) deve informar o do banco.
  - Se o vídeo for removido durante o processamento, a thumbnail recém-gravada também é removida.
  - Acrescentado `video.processor.spec.ts` (unit), que não estava no plano, para as ramificações do evento de falha.

### SI-03.11 — Rodar o worker em container próprio
- **Status:** completed
- **Tests:** 339/339 passing (unit e integração), 114/114 e2e; 2 testes novos em `src/worker.module.integration-spec.ts`
- **Observations:**
  - O teste do `WorkerModule` é de integração, e não unit como no plano: o risco está nas ligações reais (as entidades do vídeo levam ao canal e ao usuário, que a API registra em outros módulos).
  - A conexão do banco saiu do `AppModule` para o `DatabaseModule`, usado pela API e pelo worker.
  - O `worker` lê o `.env.example` e depois o `.env`, se existir; assim sobe em um clone novo sem preparo.
  - O código fica dentro da imagem: depois de alterá-lo, `docker compose up -d --build worker` (README, SI-03.16).
  - O encerramento padrão do Nest com o BullMQ já espera o vídeo atual e só depois fecha o banco; não foi preciso código para isso, e um teste garante. O Compose dá até 1 minuto.
  - Conferido com os containers: envio de 93 MB até `ready`; worker parado (a API responde, e o vídeo fica pronto ao religar); reinício normal sem tarefa interrompida; worker morto com `kill` no meio, com o vídeo em `ready` cerca de 1 minuto depois, quando a trava da tarefa vence.
  - Sem as tabelas, a tarefa falha e o worker continua de pé; depois das migrations, processa sem reiniciar.
  - Os testes que geram vídeo passaram a ter 30 s de limite: um deles estourou os 5 s padrão com a máquina sobrecarregada.

### SI-03.12 — Expurgar envios abandonados
- **Status:** completed
- **Tests:** 369/369 passing (unit e integração), 114/114 e2e; 15 testes novos (unit e integração)
- **Observations:**
  - Achado do teste com o MinIO real: cancelar um envio cujas partes já foram juntadas responde sucesso e deixa o arquivo. Isso também afetava o cancelamento (SI-03.6), que confiava na resposta. Agora o arquivo é sempre removido junto com o rascunho.
  - O cancelamento e o expurgo usam o mesmo `DraftRemovalService`, com a conferência de `draft` ao apagar.
  - O prazo é comparado no banco, com o relógio que também gravou as datas.
  - O agendamento usa a hora cheia (`0 * * * *`) e um identificador fixo: reiniciar o worker não duplica nem adia o expurgo, e ele não roda logo ao subir, quando as tabelas podem ainda não existir.
  - O que falha em uma hora é tentado de novo na seguinte; os lotes avançam pelo `id`, então itens com falha não prendem os demais.
  - A coluna `file_removed_at` entrou em uma migration nova (`AddFileRemovedAtToVideos`), porque a primeira já foi aplicada.
  - Conferido no container: com 3 envios abertos, o 4º é recusado; após o expurgo de 2 vencidos, é aceito.

### SI-03.13 — Tentar de novo sem reenviar
- **Status:** completed
- **Tests:** 376/376 passing (unit e integração), 123/123 e2e; 7 testes novos em `src/videos` e 9 em `test/videos.e2e-spec.ts`
- **Observations:**
  - Código novo `VIDEO_NOT_FAILED`, incluído no plano com o ok do responsável: a mensagem de `VIDEO_NOT_RETRYABLE` culpa o arquivo, o que seria falso para um vídeo pronto ou em processamento.
  - Duas chamadas ao mesmo tempo: só uma é aceita, e há um só job.
  - A volta ao estado anterior quando a fila não aceita o job é a mesma da conclusão do envio (`publishOrRestore`).
  - Conferido no container: com o MinIO parado durante o processamento, o vídeo falhou após 3 tentativas (cerca de 1 minuto); com ele de volta, a nova tentativa chegou a `ready` sem novo envio.

### SI-03.14 — Assistir e baixar
- **Status:** completed
- **Tests:** 385/385 passing (unit e integração), 139/139 e2e; 9 testes novos em `src` e 16 em `test/videos-playback.e2e-spec.ts`, com o MinIO real
- **Observations:**
  - A URL informa o tipo encontrado no conteúdo (`mime_type`), e não o declarado no envio: um WebM renomeado para `.mp4` é entregue como `video/webm`.
  - Conferido no Chrome com um MP4 de 10 minutos (224 MB): ao pular para os 8 minutos, tocou em menos de 0,5 s, com só dois trechos carregados (0 a 16 s e 467 a 500 s). O WebM renomeado também tocou.
  - O arquivo baixado é idêntico ao enviado, com o nome original, acentos incluídos.

### SI-03.15 — Provar o fluxo completo
- **Status:** completed
- **Tests:** 387/387 passing (unit e integração), 140/140 e2e; `test/videos-flow.e2e-spec.ts` novo e 2 testes novos do `openapi.json`
- **Observations:**
  - O `openapi.json` era exportado sem os campos de entrada das rotas, inclusive os de login, porque o `ts-node` não aplica o plugin do Swagger. `openapi:export` agora compila antes, e um teste confere o arquivo versionado.
  - O script envia as partes com `node:http`, e não com `fetch`, que ficava parado por minutos quando a conexão morria ou o storage recusava a parte. Ele desiste após 30 s sem avanço e tenta de novo.
  - Conferido no Windows com um vídeo de 2,2 GB (35 partes): script morto após 10 partes, nova execução enviou só as 25 restantes, com o MinIO reiniciado no meio, links de 3 s e login de 8 s; o vídeo chegou a `ready` e o arquivo baixado é idêntico.
  - No Docker Desktop para Windows, reiniciar o MinIO durante um envio pode travar a porta 9000 por `localhost` (IPv6). Por `127.0.0.1` ela continua respondendo, então `STORAGE_PUBLIC_ENDPOINT` passou a usá-lo (decisão do responsável).

### SI-03.16 — Atualizar a documentação
- **Status:** completed
- **Tests:** 420/420 passing (unit e integração), 141/141 e2e
- **Observations:**
  - Um clone novo chegou a `ready` seguindo só o README. No Windows, a primeira subida demora: 5 minutos para as imagens, 6 no `npm install` e 5 até a API responder; o README avisa.
  - O guia de testes do projeto (`.claude/skills/testing-guide-nestjs-project`) tinha textos que não valiam mais (sufixo dos testes, variáveis, bcrypt); corrigidos.

### Revisão final (depois do SI-03.16)
- **Observations:**
  - Uma leitura interrompida pelo storage não condena mais o arquivo: o worker relê o vídeo antes de recusá-lo. Com 122 quedas simuladas, uma em cada leitura, nenhum vídeo bom foi recusado.
  - `scripts/upload-video.mjs` reenviava tudo se fosse interrompido durante o processamento; agora mostra o resultado do vídeo já enviado.
  - Títulos com emojis de vários caracteres davam `500`; agora `400`. Cancelar duas vezes ao mesmo tempo responde `404`, e não que o envio foi concluído.
  - `VIDEO_PART_SIZE_BYTES` aceita até 2 GiB, o limite da coluna, e a combinação com `VIDEO_MAX_SIZE_BYTES` não pode passar de 10.000 partes, o limite do S3.
  - O FFmpeg não recebe mais as credenciais do worker.
  - O expurgo conta as 48 horas da última parte recebida (TD-12, decisão do responsável). O MinIO conta do início, conferido com um prazo de 25 s; por isso o dele passou a 30 dias.
  - Limites conhecidos: em um MP4 fragmentado, um erro `503` do storage no meio da leitura pode gravar uma duração menor; se juntar as partes passar de 60 s e a pessoa cancelar nesse intervalo, o arquivo pode ficar sem dono no storage.

### Prova com 10 GB (depois da revisão final)
- **Observations:**
  - Um MP4 de exatamente 10 GiB (10737418240 bytes, 160 partes, 17 minutos), o maior tamanho aceito, foi enviado com `scripts/upload-video.mjs` em 3 min 22 s, no Windows com tudo na mesma máquina, e chegou a `ready` cerca de 2 s depois.
  - A memória da API foi de 140 MB antes a no máximo 145 MB durante o envio, e pela rede dela passaram menos de 0,4 MB.
  - A API respondeu a todas as 77 consultas feitas durante o envio: metade em até 9 ms, 95% em até 0,5 s e a mais lenta em 2,9 s.
  - Uma parte falhou por tempo esgotado na conexão com o storage e foi reenviada sozinha pelo script. O arquivo baixado é idêntico ao enviado.
  - Um arquivo de 15 GB é recusado com `VIDEO_TOO_LARGE` (413) em menos de 1 s, sem criar rascunho; um byte acima de 10 GiB também.
