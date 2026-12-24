---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-23T11:06:27-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-23T11:32:34-03:00"
  docs/project-plan.md: "2026-12-22T11:02:55-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-23T11:06:26-03:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-22T11:05:56-03:00"
  docs/phases/phase-01-configuracao-base/context.md: "2026-12-22T11:05:56-03:00"
  docs/phases/phase-02-auth/context.md: "2026-12-22T11:05:56-03:00"
  docs/phases/phase-02-auth-frontend/context.md: "2026-12-22T11:05:56-03:00"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-12-22T11:02:55-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Entregar no backend o upload de vídeos de até 10GB direto ao storage, com pré-cadastro como rascunho, processamento automático em segundo plano (duração, metadados e thumbnail), URL única, streaming e download, com storage, fila e worker reais no Docker Compose.

---

## Step Implementations

### SI-03.1 — Preparar storage, fila e configuração

**Description:** Sobe o MinIO e o Redis no Compose, instala as bibliotecas da fase e cria a configuração que os demais passos usam.

**Technical actions:**

1. Instalar em `nestjs-project`: `@nestjs/bullmq@^11.0.5`, `bullmq@^6.9.1`, `ioredis@^5.11.1` (per `phase-03-videos/TD-01`), `@aws-sdk/client-s3@^3.1196.0` e `@aws-sdk/s3-request-presigner@^3.1196.0` (per `phase-03-videos/TD-15`)
2. Atualizar `compose.yaml`: serviço `minio` com `cgr.dev/chainguard/minio:latest`, volume nomeado, portas 9000 e 9001, `MINIO_API_STALE_UPLOADS_EXPIRY=720h` e healthcheck com `mc ready local` (per `phase-03-videos/TD-02` e `phase-03-videos/TD-12`); serviço `redis` com `redis:8-alpine`, volume nomeado, gravação em disco ligada, `maxmemory-policy noeviction` e healthcheck, sem porta no host; `nestjs-api` passa a depender dos dois
3. Criar `src/config/storage.config.ts`, `src/config/queue.config.ts` e `src/config/videos.config.ts` com `registerAs`; incluir as variáveis em `src/config/env.validation.ts` e `.env.example`: endereço interno e público do storage (per `phase-03-videos/TD-04`), credenciais, bucket, conexão e prefixo da fila, limites e validades das "Validation Rules — Limites"
4. Instalar `ffmpeg` em `Dockerfile.dev`, para os testes de processamento rodarem no container da API (per `phase-03-videos/TD-06`)
5. Criar `src/test/setup-env.ts`, registrado em `setupFiles` das duas configurações do Jest: define prefixo de fila e bucket só dos testes, e usa o endereço interno como público, já que os testes rodam dentro do container (per `phase-03-videos/TD-14`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| Schema de variáveis | Integration: padrões e obrigatórias | `src/config/env.validation.integration-spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- `docker compose up -d` em um clone novo deixa `minio` e `redis` como `healthy`, sem cadastro nem licença
- Reiniciar os containers preserva os arquivos do storage e os jobs pendentes da fila
- A aplicação não inicia sem as credenciais do storage, e a mensagem aponta a variável que falta
- A suíte existente continua passando com os serviços novos no ar

---

### SI-03.2 — Criar a entidade Video e a migration

**Description:** Cria a tabela `videos` ligada ao canal e o identificador da URL única.

**Technical actions:**

1. Criar `src/videos/entities/video.entity.ts` conforme "Data Model → Video", com os enums de `status` e `failure_type`, os índices e `size_bytes` lido como número
2. Adicionar em `src/channels/entities/channel.entity.ts` o lado `@OneToMany` da relação com `Video`
3. Criar `src/videos/public-name.util.ts`: converte o UUID em base64url de 22 caracteres (per `phase-03-videos/TD-08`)
4. Gerar a migration `CreateVideos` pela CLI do TypeORM
5. Atualizar os apoios de teste: `videos` antes de `channels` em `cleanAllTables`, `Video` nas listas de entidades das suítes, e tabela, enums e migration nova em `src/database/migrations.integration-spec.ts`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `Video` | Integration: padrões, unicidade, FK e campo oculto | `src/videos/entities/video.entity.integration-spec.ts` |
| `public-name.util` | Unit: tamanho, caracteres e unicidade | `src/videos/public-name.util.spec.ts` |
| Migrations | Integration: aplicar e reverter | `src/database/migrations.integration-spec.ts` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Aplicar as migrations em um banco vazio cria a tabela `videos` com os dois enums; reverter remove a tabela e os enums
- Gravar dois vídeos com o mesmo `public_name` viola a restrição de unicidade
- Gravar um vídeo com `channel_id` inexistente viola a chave estrangeira
- Um vídeo gravado sem `status` fica em `draft`
- Uma consulta comum ao vídeo não devolve `upload_id`

---

### SI-03.3 — Criar o módulo de storage

**Description:** Concentra em um serviço tudo o que fala com o MinIO, para os outros módulos não dependerem do SDK.

**Technical actions:**

1. Criar `src/storage/storage.module.ts` com dois clientes S3: um com o endereço interno, para operar, e outro com o público, só para assinar (per `phase-03-videos/TD-04` e `phase-03-videos/TD-15`)
2. Criar `src/storage/storage.service.ts`: garantir o bucket privado ao iniciar, com novas tentativas enquanto o storage sobe (per `phase-03-videos/TD-05`)
3. Implementar o envio em partes: iniciar, assinar URLs das partes, listar as recebidas percorrendo todas as páginas, concluir e cancelar (per `phase-03-videos/TD-03`)
4. Implementar os objetos: consultar tamanho, gravar a thumbnail, remover, e assinar leitura interna (worker) ou pública (cliente), com nome de arquivo no download (per `phase-03-videos/TD-07` e `phase-03-videos/TD-09`)
5. Traduzir o erro de envio inexistente do storage para uma exceção de domínio com o código `UPLOAD_EXPIRED`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `StorageService` | Integration: MinIO real | `src/storage/storage.service.integration-spec.ts` |
| `StorageModule` | Unit: compilação | `src/storage/storage.module.spec.ts` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Um arquivo enviado em duas partes pelas URLs assinadas fica no storage com o tamanho e o conteúdo originais
- Depois de enviar só a parte 1 de 2, a listagem devolve apenas a parte 1
- Uma URL de leitura com `Range: bytes=1000-1999` devolve `206` e exatamente aqueles 1000 bytes
- Acessar o arquivo sem assinatura devolve `403`
- Cancelar um envio faz a operação seguinte sobre ele resultar em `UPLOAD_EXPIRED`
- A URL de download traz o nome original do arquivo, inclusive com acento e espaço

---

### SI-03.4 — Criar o módulo de fila

**Description:** Publica e consulta os jobs de processamento, com isolamento entre a aplicação e os testes.

**Technical actions:**

1. Criar `src/queue/queue.module.ts` com `BullModule.forRootAsync`, usando a conexão e o prefixo da configuração, e registrar as filas `video-processing` e `video-maintenance` (per `phase-03-videos/TD-01` e `phase-03-videos/TD-14`)
2. Criar `src/queue/video-queue.service.ts` com a publicação de `process-video`: `jobId` igual ao `id` do vídeo, 3 tentativas e espera crescente (per `phase-03-videos/TD-11`)
3. Antes de publicar, remover um job já encerrado com o mesmo `jobId`; se houver um pendente ou em execução, não fazer nada (per `phase-03-videos/TD-11`)
4. Implementar a consulta que informa se o vídeo tem job pendente ou em execução
5. Falhar rápido quando o Redis estiver fora, com uma exceção de domínio com o código `PROCESSING_UNAVAILABLE`, em vez de deixar a requisição esperando

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoQueueService` | Integration: Redis real | `src/queue/video-queue.service.integration-spec.ts` |
| `QueueModule` | Unit: compilação | `src/queue/queue.module.spec.ts` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Publicar duas vezes o mesmo vídeo deixa um só job na fila
- Publicar de novo um vídeo cujo job já terminou, com sucesso ou falha, cria um job novo
- Com o Redis fora do ar, a publicação falha com `PROCESSING_UNAVAILABLE` em poucos segundos
- Um job publicado com o prefixo dos testes não aparece na fila da aplicação

---

### SI-03.5 — Iniciar o envio do vídeo

**Description:** Entrega `POST /videos`: cria o rascunho, abre o envio no storage e aplica os limites por pessoa.

**Technical actions:**

1. Acrescentar em `src/common/exceptions/domain.exception.ts` as exceções do "Error Catalog" ainda não criadas, com código, status e mensagem idênticos aos do catálogo
2. Criar `src/videos/dto/start-upload.dto.ts` e os DTOs de resposta conforme "API Contracts → POST /videos"
3. Criar `src/videos/videos.service.ts` com o início do envio: validar formato e tamanho (per `phase-03-videos/TD-07`), definir o título (per `phase-03-videos/TD-10`), calcular as partes, abrir o envio no storage e gravar o rascunho; se a gravação falhar, cancelar o envio no storage
4. Contar os envios abertos na mesma transação que grava o rascunho, com trava na linha do canal, para pedidos simultâneos não passarem de 3 (per `phase-03-videos/TD-16`)
5. Criar `src/videos/videos.controller.ts` e `src/videos/videos.module.ts`, registrar em `AppModule`, com limite próprio de chamadas nas rotas de vídeo (per `phase-03-videos/TD-16`) e documentação OpenAPI

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService` | Unit: formato, tamanho, título e cálculo das partes | `src/videos/videos.service.spec.ts` |
| `VideosService` | Integration: banco e MinIO reais | `src/videos/videos.service.integration-spec.ts` |
| `VideosModule` | Unit: compilação | `src/videos/videos.module.spec.ts` |
| `POST /videos` | E2E | `test/videos-upload.e2e-spec.ts` |

**Dependencies:** SI-03.2, SI-03.3

**Acceptance criteria:**

- `POST /videos` com `viagem praia.mp4`, 640 MiB e `video/mp4` retorna `201` com título `viagem praia`, status `draft`, `part_size` 67108864 e `part_count` 10
- `POST /videos` com `title` informado usa esse título
- `POST /videos` com `video/quicktime` ou `video/x-msvideo` retorna `415` com `UNSUPPORTED_VIDEO_FORMAT`
- `POST /videos` com 10737418240 bytes é aceito; com 1 byte a mais, retorna `413` com `VIDEO_TOO_LARGE`
- Com 3 envios abertos, `POST /videos` retorna `409` com `UPLOAD_LIMIT_REACHED`; cinco pedidos simultâneos de quem não tem nenhum criam só 3
- `POST /videos` sem token retorna `401`
- A 11ª chamada em um minuto a uma rota de vídeo é aceita; a 11ª a `POST /auth/login` continua recebendo `429`

---

### SI-03.6 — Enviar, retomar e cancelar

**Description:** Entrega os links das partes, a consulta do que já chegou e o cancelamento.

**Technical actions:**

1. Implementar em `VideosService` a busca do vídeo pelo `public_name` e pelo dono, com `VIDEO_NOT_FOUND` nos dois casos em que não encontra (per `phase-03-videos/TD-13`), e a recusa com `UPLOAD_NOT_OPEN` quando o vídeo não está em `draft`
2. Implementar a assinatura das partes pedidas, recusando números acima de `part_count` (per `phase-03-videos/TD-03`)
3. Implementar a consulta das partes recebidas, a partir do que o storage informa
4. Implementar o cancelamento: descartar o envio no storage e remover o rascunho; se o storage já o descartou, remover o rascunho mesmo assim
5. Expor as rotas `POST /videos/:publicName/upload/part-urls`, `GET /videos/:publicName/upload` e `DELETE /videos/:publicName/upload`, com DTOs e OpenAPI

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService` | Unit: ramificações | `src/videos/videos.service.spec.ts` |
| Rotas de envio | E2E: MinIO real | `test/videos-upload.e2e-spec.ts` |

**Dependencies:** SI-03.5

**Acceptance criteria:**

- `POST /videos/:publicName/upload/part-urls` com `[1, 2]` retorna `200` com duas URLs que aceitam `PUT` sem token e a data de validade
- `POST /videos/:publicName/upload/part-urls` com um número acima de `part_count` retorna `400` com `INVALID_PART_NUMBER`; com mais de 100 números, retorna `400` com `VALIDATION_ERROR`
- Depois de enviar só a parte 1, `GET /videos/:publicName/upload` retorna `uploaded_parts: [1]`
- `DELETE /videos/:publicName/upload` retorna `204`; em seguida, `GET /videos/:publicName/upload` retorna `404`, e um novo envio volta a ser permitido para quem estava no limite
- As três rotas em um vídeo com envio já concluído retornam `409` com `UPLOAD_NOT_OPEN`
- Qualquer uma das três rotas com o vídeo de outra pessoa retorna `404` com `VIDEO_NOT_FOUND`, igual a um vídeo inexistente

---

### SI-03.7 — Concluir o envio

**Description:** Entrega a conclusão: confere o arquivo, muda o status e publica o processamento sem perder nem duplicar.

**Technical actions:**

1. Implementar em `VideosService` a conferência das partes: faltando alguma, `UPLOAD_INCOMPLETE`; todas presentes, mas alguma com tamanho diferente do esperado, `UPLOAD_SIZE_MISMATCH`
2. Juntar as partes no storage; se o arquivo já foi juntado em uma chamada anterior, reconhecer isso pelo objeto pronto e seguir
3. Mudar de `draft` para `processing` conferindo o estado anterior no próprio `UPDATE` (per `phase-03-videos/TD-10`) e publicar o job (per `phase-03-videos/TD-01`)
4. Se a publicação falhar, voltar a `draft` e responder `PROCESSING_UNAVAILABLE`; repetir a conclusão em `processing` publica de novo, sem duplicar (per `phase-03-videos/TD-11`)
5. Expor `POST /videos/:publicName/upload/complete`, com OpenAPI

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService` | Unit: ramificações e compensação | `src/videos/videos.service.spec.ts` |
| `VideosService` | Integration: MinIO, Redis e banco reais | `src/videos/videos.service.integration-spec.ts` |
| Conclusão | E2E | `test/videos-upload.e2e-spec.ts` |

**Dependencies:** SI-03.4, SI-03.6

**Acceptance criteria:**

- `POST /videos/:publicName/upload/complete` com todas as partes retorna `202` com status `processing`, e a fila passa a ter um job para o vídeo
- Com uma parte faltando, retorna `409` com `UPLOAD_INCOMPLETE`, e o envio continua aberto
- Com partes de um arquivo de outro tamanho, retorna `409` com `UPLOAD_SIZE_MISMATCH`
- Chamar duas vezes seguidas retorna `202` nas duas e deixa um só job; em um vídeo em `ready` ou `failed`, retorna `409` com `UPLOAD_NOT_OPEN`
- Com a fila fora do ar, retorna `503` com `PROCESSING_UNAVAILABLE`, e o vídeo volta a `draft`; com a fila de volta, repetir a chamada conclui sem novo envio
- Um vídeo em `processing` não conta para o limite de 3 envios

---

### SI-03.8 — Consultar o vídeo e recuperar tarefa perdida

**Description:** Entrega `GET /videos/:publicName`, a rota de acompanhamento, que também recria o job quando ele se perdeu.

**Technical actions:**

1. Criar o DTO de resposta conforme "API Contracts → GET /videos/:publicName"
2. Implementar em `VideosService` a consulta: em `ready`, assinar a URL da thumbnail; em `failed`, informar o motivo e se dá para tentar de novo
3. Em `processing` sem job pendente nem em execução, publicar de novo; se a fila estiver fora, responder normalmente e registrar o problema no log (per `phase-03-videos/TD-11`)
4. Expor a rota com OpenAPI

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService` | Unit: ramificações por status | `src/videos/videos.service.spec.ts` |
| Recuperação do job | Integration: Redis real | `src/videos/videos.service.integration-spec.ts` |
| `GET /videos/:publicName` | E2E | `test/videos.e2e-spec.ts` |

**Dependencies:** SI-03.7

**Acceptance criteria:**

- `GET /videos/:publicName` pelo dono retorna `200` com status e dados; os campos do processamento vêm nulos antes de `ready`
- Com o vídeo em `processing` e a fila vazia, a consulta faz o job reaparecer; repetir a consulta não cria outro
- Com o vídeo em `processing` e a fila fora do ar, a consulta ainda retorna `200`
- Em `failed`, a resposta traz `failure` com o motivo e `can_retry` verdadeiro só para falha do sistema
- A resposta não expõe `id`, `upload_id`, `storage_key` nem `thumbnail_key`
- Consulta por outra pessoa retorna `404` com `VIDEO_NOT_FOUND`

---

### SI-03.9 — Extrair metadados e thumbnail com FFmpeg

**Description:** Isola o uso do `ffprobe` e do `ffmpeg` em um serviço que lê o vídeo por URL e separa problema do arquivo de problema nosso.

**Technical actions:**

1. Criar `src/media/media.module.ts` e `src/media/media.service.ts`, chamando os programas como processos filhos, com argumentos em lista, sem passar por shell, e tempo máximo (per `phase-03-videos/TD-07`)
2. Implementar a leitura de duração, dimensões, codecs e formato a partir da saída JSON do `ffprobe`
3. Aceitar só MP4 e WebM pelo conteúdo, conferindo também a marca interna do arquivo, porque o `ffprobe` dá o mesmo nome de formato a MP4 e MOV (per `phase-03-videos/TD-07`)
4. Implementar a captura do frame em 10% da duração, em JPEG de até 1280 pixels de largura (per `phase-03-videos/TD-07`)
5. Classificar as falhas: conteúdo inválido, corrompido ou sem imagem é `file`; rede, tempo esgotado ou programa ausente é `system` (per `phase-03-videos/TD-11`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `MediaService` | Unit: leitura do JSON e classificação | `src/media/media.service.spec.ts` |
| `MediaService` | Integration: vídeos reais gerados no teste e lidos do MinIO | `src/media/media.service.integration-spec.ts` |
| `MediaModule` | Unit: compilação | `src/media/media.module.spec.ts` |

**Dependencies:** SI-03.3

**Acceptance criteria:**

- Um MP4 e um WebM de teste têm duração, largura e altura extraídas corretamente
- Um vídeo de 0,3 segundo gera thumbnail
- Um MOV e um AVI renomeados para `.mp4` são recusados como problema do arquivo
- Um arquivo de texto, um MP4 cortado ao meio e um arquivo só com áudio são recusados como problema do arquivo
- Uma URL que não responde resulta em problema do sistema, e não do arquivo
- Extrair os metadados de um vídeo no storage não grava o vídeo em disco

---

### SI-03.10 — Processar o vídeo

**Description:** Consome a fila: extrai os dados, grava a thumbnail e leva o vídeo a `ready` ou `failed`.

**Technical actions:**

1. Criar `src/videos/processing/video-processing.service.ts`: carregar o vídeo pelo `id`, assinar a leitura interna, extrair metadados e thumbnail, gravar a imagem em `{id}/thumbnails/default.jpg` (per `phase-03-videos/TD-05` e `phase-03-videos/TD-07`)
2. Gravar os dados e mudar de `processing` para `ready` em um só `UPDATE`, conferindo o estado anterior (per `phase-03-videos/TD-10`); vídeo que não está mais em `processing` é ignorado sem erro
3. Criar `src/videos/processing/video.processor.ts` (`WorkerHost` da fila `video-processing`), que só delega ao serviço (per `phase-03-videos/TD-01`)
4. Falha do arquivo: gravar `failed` com `failure_type = 'file'` e encerrar o job sem novas tentativas
5. Falha do sistema: deixar a fila repetir; ao esgotar as 3 tentativas, gravar `failed` com `failure_type = 'system'` (per `phase-03-videos/TD-11`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoProcessingService` | Unit: ramificações | `src/videos/processing/video-processing.service.spec.ts` |
| `VideoProcessor` | Integration: worker do teste, com MinIO, Redis e banco reais | `src/videos/processing/video.processor.integration-spec.ts` |

**Dependencies:** SI-03.7, SI-03.9

**Acceptance criteria:**

- Um vídeo válido vai de `processing` a `ready` com duração, dimensões, metadados e uma imagem JPEG no storage
- Um arquivo que não é vídeo vai a `failed` com `failure_type` `file` na primeira tentativa
- Com o storage falhando sempre, o vídeo só vai a `failed` depois da 3ª tentativa, com `failure_type` `system`
- Uma falha temporária que se resolve antes da 3ª tentativa termina em `ready`
- Processar duas vezes o mesmo vídeo deixa o mesmo resultado e uma só thumbnail
- Um job cujo vídeo foi removido termina sem erro

---

### SI-03.11 — Rodar o worker em container próprio

**Description:** Coloca o processamento em um processo separado da API, que sobe sozinho com o Compose.

**Technical actions:**

1. Criar `src/worker.module.ts` só com banco, storage, fila, mídia e processamento, sem controllers, e `src/worker.ts` com `createApplicationContext` e encerramento ordenado (per `phase-03-videos/TD-06`)
2. Garantir que o processador só seja registrado no `WorkerModule`, para a API publicar sem consumir
3. Criar `Dockerfile.worker` com FFmpeg, dependências instaladas e código compilado na imagem, e um `.dockerignore` (per `phase-03-videos/TD-06`)
4. Adicionar o serviço `worker` ao `compose.yaml`, com reinício automático, dependendo de `db`, `minio` e `redis` saudáveis (per `phase-03-videos/TD-06`)
5. Fazer o worker se recuperar quando subir antes de as migrations serem aplicadas, sem encerrar

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `WorkerModule` | Integração: compilação | `src/worker.module.integration-spec.ts` |

**Dependencies:** SI-03.10

**Acceptance criteria:**

- `docker compose up -d` em um clone novo deixa o serviço `worker` em execução, sem comando adicional
- Um vídeo concluído pela API é processado pelo container `worker` e chega a `ready`
- Com o `worker` parado, a API responde normalmente e o vídeo fica em `processing`; ao religá-lo, o vídeo chega a `ready`
- Reiniciar o `worker` no meio de um processamento não perde o vídeo
- Com só a API em execução, nenhum job é consumido

---

### SI-03.12 — Expurgar envios abandonados

**Description:** Remove de hora em hora os rascunhos parados há mais de 48 horas, no storage e no banco, e o arquivo dos vídeos recusados há mais de 48 horas.

**Technical actions:**

1. Criar `src/videos/maintenance/upload-purge.service.ts`: buscar, em lotes, vídeos em `draft` criados há mais de 48 horas; para cada um que não recebeu nenhuma parte nas últimas 48 horas, cancelar o envio, remover o objeto que exista e apagar a linha, conferindo que ainda está em `draft` (per `phase-03-videos/TD-12`)
2. Buscar também vídeos em `failed` com `failure_type = 'file'` há mais de 48 horas: apagar só o objeto do vídeo e gravar `file_removed_at`, em uma coluna nova criada por migration, para não repetir a remoção a cada hora; a linha e o motivo permanecem (per `phase-03-videos/TD-12`)
3. Tratar cada vídeo isoladamente: a falha em um é registrada no log e não interrompe os demais
4. Criar `src/videos/maintenance/upload-purge.processor.ts` (`WorkerHost` da fila `video-maintenance`)
5. Registrar no início do worker a tarefa agendada `purge-abandoned-uploads`, a cada 1 hora, com identificador fixo para não duplicar em reinícios (per `phase-03-videos/TD-12`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `UploadPurgeService` | Unit: isolamento de falhas | `src/videos/maintenance/upload-purge.service.spec.ts` |
| Expurgo e agendamento | Integration: MinIO, Redis e banco reais | `src/videos/maintenance/upload-purge.integration-spec.ts` |

**Dependencies:** SI-03.11

**Acceptance criteria:**

- Um rascunho com 49 horas é removido do banco, e as partes dele deixam o storage; um com 47 horas permanece
- Vídeos em `processing`, `ready` e `failed` por falha do sistema com mais de 48 horas nunca são tocados
- Um vídeo recusado por problema do arquivo há 49 horas perde só o arquivo no storage, e a consulta ainda mostra o motivo; um recusado há 47 horas permanece inteiro
- Com três rascunhos vencidos e falha no segundo, o primeiro e o terceiro são removidos
- Iniciar o worker duas vezes mantém um só agendamento
- Um rascunho vencido cujo envio o storage já descartou também é removido

---

### SI-03.13 — Tentar de novo sem reenviar

**Description:** Entrega `POST /videos/:publicName/retry` para vídeos que falharam por problema nosso.

**Technical actions:**

1. Implementar em `VideosService` a nova tentativa: aceitar só `failed` com `failure_type = 'system'`; com falha do arquivo, `VIDEO_NOT_RETRYABLE`, e fora de `failed`, `VIDEO_NOT_FAILED` (per `phase-03-videos/TD-11`)
2. Voltar a `processing` limpando o motivo da falha, conferindo o estado anterior no `UPDATE`, e publicar o job; se a publicação falhar, restaurar `failed` com o motivo original
3. Expor a rota com OpenAPI

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService` | Unit: ramificações e compensação | `src/videos/videos.service.spec.ts` |
| `POST /videos/:publicName/retry` | E2E | `test/videos.e2e-spec.ts` |

**Dependencies:** SI-03.8, SI-03.10

**Acceptance criteria:**

- `POST /videos/:publicName/retry` em um vídeo com falha do sistema retorna `202` com status `processing`, e o vídeo chega a `ready` sem novo envio
- Em um vídeo com falha do arquivo, retorna `409` com `VIDEO_NOT_RETRYABLE`
- Em um vídeo em `ready`, `processing` ou `draft`, retorna `409` com `VIDEO_NOT_FAILED`
- Com a fila fora do ar, retorna `503` com `PROCESSING_UNAVAILABLE`, e o vídeo continua em `failed` com o motivo original

---

### SI-03.14 — Assistir e baixar

**Description:** Entrega as URLs assinadas para streaming e download, só para o dono e só com o vídeo pronto.

**Technical actions:**

1. Implementar em `VideosService` a URL de assistir e a de baixar, com validade de 48 horas e `VIDEO_NOT_READY` fora de `ready` (per `phase-03-videos/TD-09` e `phase-03-videos/TD-13`)
2. No download, usar `original_filename` como nome do arquivo
3. Expor `GET /videos/:publicName/stream-url` e `GET /videos/:publicName/download-url`, com DTO de resposta e OpenAPI

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService` | Unit: ramificações | `src/videos/videos.service.spec.ts` |
| Rotas de reprodução | E2E: MinIO real | `test/videos-playback.e2e-spec.ts` |

**Dependencies:** SI-03.8

**Acceptance criteria:**

- `GET /videos/:publicName/stream-url` em um vídeo `ready` retorna `200` com a URL e uma validade de 48 horas; um pedido com `Range` a essa URL devolve `206` com o trecho certo
- `GET /videos/:publicName/download-url` retorna uma URL que baixa o arquivo idêntico ao original, com o nome original
- As duas rotas retornam `409` com `VIDEO_NOT_READY` em `draft`, `processing` e `failed`
- As duas rotas retornam `404` com `VIDEO_NOT_FOUND` para quem não é o dono e `401` sem token
- A URL com qualquer caractere da assinatura alterado devolve `403`

---

### SI-03.15 — Provar o fluxo completo

**Description:** Exercita o caminho inteiro em um só teste e atualiza o contrato público da API.

**Technical actions:**

1. Criar o teste de ponta a ponta: iniciar, enviar as partes, retomar, concluir, processar com o worker do teste, consultar, assistir por trechos e baixar (per `phase-03-videos/TD-14`)
2. Exportar `openapi.json` com os 9 endpoints
3. Acrescentar as chamadas de vídeo em `api.http`
4. Criar `scripts/upload-video.mjs`, que faz o papel do navegador: corta um arquivo local, envia as partes, retoma se for interrompido e acompanha até o fim

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| Fluxo de vídeo | E2E: tudo real | `test/videos-flow.e2e-spec.ts` |

**Dependencies:** SI-03.12, SI-03.13, SI-03.14

**Acceptance criteria:**

- Um vídeo real percorre início, envio com interrupção e retomada, processamento, streaming e download, e o arquivo baixado é idêntico ao enviado
- `openapi.json` traz os 9 endpoints com as respostas de sucesso e de erro
- Com a stack no ar, o script envia um vídeo local e mostra a passagem até `ready`
- Interromper o script e rodá-lo de novo envia só o que faltava

---

### SI-03.16 — Atualizar a documentação

**Description:** Deixa a documentação coerente com o código da fase.

**Technical actions:**

1. Atualizar `CLAUDE.md` da raiz e `nestjs-project/CLAUDE.md`: módulo de vídeos, endpoints, fila, worker, storage, variáveis e comandos; corrigir o trecho que diz que o frontend não foi criado
2. Atualizar `README.md` com os serviços novos, como subir tudo em um clone novo, o fluxo do upload e a versão testada da imagem do MinIO, com o motivo da escolha (per `phase-03-videos/TD-02`)
3. Atualizar `docs/diagrams/software-arch.mermaid`: fila definida e envio do vídeo direto ao storage (per `phase-03-videos/TD-01` e `phase-03-videos/TD-03`)
4. Atualizar o guia de testes do backend: testes de storage e fila usam MinIO e Redis reais (per `phase-03-videos/TD-14`)

**Tests:** _(empty — documentação; conferida pelos critérios de aceite)_

**Dependencies:** SI-03.15

**Acceptance criteria:**

- Seguir só o `README.md` em um clone novo leva a um vídeo em `ready`
- Todo arquivo, comando, porta e variável citado na documentação existe no repositório
- O diagrama mostra a fila definida e o cliente enviando o vídeo direto ao storage

---

## Technical Specifications

### Data Model

#### Video

Tabela `videos`.

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| id | uuid | PK | Gerado pela aplicação ao iniciar o envio, porque `public_name` e `storage_key` dependem dele |
| public_name | varchar(22) | unique, not null | `id` em base64url; identificador da URL única (`phase-03-videos/TD-08`) |
| channel_id | uuid | FK → channels.id, not null | Dono do vídeo |
| title | varchar(255) | not null | Nome do arquivo sem a extensão, ou o título informado ao iniciar (`phase-03-videos/TD-10`) |
| original_filename | varchar(255) | not null | Usado como nome do arquivo no download |
| mime_type | varchar(50) | not null | `video/mp4` ou `video/webm` (`phase-03-videos/TD-07`). Declarado no início do envio; o worker o corrige pelo conteúdo |
| size_bytes | bigint | not null | Tamanho declarado, conferido ao concluir. Máximo de 10737418240 |
| status | enum | not null, default `'draft'`, values: `'draft'`, `'processing'`, `'ready'`, `'failed'` | Tipo enum do PostgreSQL (`phase-03-videos/TD-10`) |
| storage_key | varchar(255) | not null | `{id}/videos/original` (`phase-03-videos/TD-05`) |
| thumbnail_key | varchar(255) | nullable | `{id}/thumbnails/default.jpg`; preenchido pelo worker |
| upload_id | varchar(1024) | nullable, `select: false` | Identificador do envio em partes no storage; nulo após concluir |
| part_size_bytes | integer | not null | Tamanho da parte no início do envio. Fica gravado para a retomada não depender da configuração atual |
| duration_seconds | double precision | nullable | Preenchido pelo worker |
| width | integer | nullable | Preenchido pelo worker |
| height | integer | nullable | Preenchido pelo worker |
| metadata | jsonb | nullable | `{ container, video_codec, audio_codec, frame_rate, bit_rate }` |
| failure_type | enum | nullable, values: `'system'`, `'file'` | Tipo enum do PostgreSQL. Só `'system'` permite nova tentativa (`phase-03-videos/TD-11`) |
| failure_reason | varchar(255) | nullable | Motivo legível da falha |
| file_removed_at | timestamp | nullable | Quando o expurgo apagou o arquivo de um vídeo recusado (`phase-03-videos/TD-12`) |
| created_at | timestamp | not null, auto-generated | `@CreateDateColumn` |
| updated_at | timestamp | not null, auto-generated | `@UpdateDateColumn` |

**Relations:** Video → Channel (many-to-one, via `channel_id`); Channel → Video (one-to-many)
**Indexes:** `(public_name)` — unique, `(channel_id, status)` — contagem de envios abertos, `(status, created_at)` — expurgo de envios abandonados

**Envio aberto:** `status = 'draft'`. É o que conta para o limite de envios simultâneos (`phase-03-videos/TD-16`).

**Passagens de status:** cada uma confere o estado anterior no próprio `UPDATE`.

| De | Para | Quem | Quando |
|----|------|------|--------|
| — | `draft` | API | Início do envio |
| `draft` | `processing` | API | Envio concluído e conferido |
| `processing` | `draft` | API | A publicação do job falhou |
| `processing` | `ready` | Worker | Metadados e thumbnail gravados |
| `processing` | `failed` | Worker | Arquivo inválido, ou tentativas esgotadas |
| `failed` | `processing` | API | Nova tentativa, só com `failure_type = 'system'` |
| `draft` | _(linha removida)_ | API ou worker | Cancelamento, ou expurgo 48 horas após a última parte |

---

### API Contracts

Todos os endpoints exigem login. `:publicName` é o `public_name` do vídeo.

#### POST /videos (SI-03.5)

Inicia o envio: cria o rascunho e abre o envio em partes no storage.

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- file_name: string, required — 1 a 255 caracteres
- file_size: integer, required — em bytes, mínimo 1
- mime_type: string, required
- title: string, optional — 1 a 255 caracteres; sem ele, vale `file_name` sem a extensão

**Response 201:**
- public_name: string
- title: string
- status: `draft`
- part_size: integer — bytes por parte
- part_count: integer

**Error responses:**
- 409 UPLOAD_LIMIT_REACHED: quando a pessoa já tem 3 envios abertos
- 413 VIDEO_TOO_LARGE: quando `file_size` passa de 10737418240
- 415 UNSUPPORTED_VIDEO_FORMAT: quando `mime_type` não é `video/mp4` nem `video/webm`
- 503 STORAGE_UNAVAILABLE: quando o storage não responde a tempo
- 400 validation error: quando o corpo é inválido
- 401: quando o token de acesso falta ou é inválido

---

#### POST /videos/:publicName/upload/part-urls (SI-03.6)

Assina os links das partes pedidas. Também serve para renovar links vencidos. Cada link só aceita o tamanho exato da sua parte; com outro tamanho, o storage responde 403.

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- part_numbers: integer[], required — de 1 a 100 itens, sem repetição, cada um entre 1 e `part_count`

**Response 200:**
- parts: array de `{ part_number: integer, url: string }`
- expires_at: string (ISO 8601)

**Error responses:**
- 409 UPLOAD_NOT_OPEN: quando o vídeo não está em `draft`
- 400 INVALID_PART_NUMBER: quando algum número passa de `part_count`
- 400 validation error: quando o corpo é inválido
- 404 VIDEO_NOT_FOUND: quando o vídeo não existe ou pertence a outra pessoa
- 401: quando o token de acesso falta ou é inválido

---

#### GET /videos/:publicName/upload (SI-03.6)

Informa as partes que já chegaram ao storage, para retomar o envio.

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- part_size: integer
- part_count: integer
- uploaded_parts: integer[] — números das partes recebidas

**Error responses:**
- 409 UPLOAD_NOT_OPEN: quando o vídeo não está em `draft`
- 410 UPLOAD_EXPIRED: quando o storage já descartou o envio
- 503 STORAGE_UNAVAILABLE: quando o storage não responde a tempo
- 404 VIDEO_NOT_FOUND: quando o vídeo não existe ou pertence a outra pessoa
- 401: quando o token de acesso falta ou é inválido

---

#### POST /videos/:publicName/upload/complete (SI-03.7)

Confere as partes no storage, junta o arquivo e publica o processamento. Pode ser repetido: se o arquivo já foi juntado, só publica de novo, sem duplicar o job.

**Request headers:**
- Authorization: Bearer <access_token>

**Response 202:**
- public_name: string
- status: `processing`

**Error responses:**
- 409 UPLOAD_INCOMPLETE: quando faltam partes
- 409 UPLOAD_SIZE_MISMATCH: quando todas chegaram, mas o tamanho de alguma difere do esperado
- 409 UPLOAD_NOT_OPEN: quando o vídeo está em `ready` ou `failed`
- 410 UPLOAD_EXPIRED: quando o storage já descartou o envio
- 503 PROCESSING_UNAVAILABLE: quando a fila não aceita o job; o vídeo volta a `draft` e a chamada pode ser repetida
- 503 STORAGE_UNAVAILABLE: quando o storage não responde a tempo
- 404 VIDEO_NOT_FOUND: quando o vídeo não existe ou pertence a outra pessoa
- 401: quando o token de acesso falta ou é inválido

---

#### DELETE /videos/:publicName/upload (SI-03.6)

Cancela o envio: descarta as partes no storage e remove o rascunho.

**Request headers:**
- Authorization: Bearer <access_token>

**Response 204:** No content.

**Error responses:**
- 409 UPLOAD_NOT_OPEN: quando o vídeo não está em `draft`
- 503 STORAGE_UNAVAILABLE: quando o storage não responde a tempo
- 404 VIDEO_NOT_FOUND: quando o vídeo não existe ou pertence a outra pessoa
- 401: quando o token de acesso falta ou é inválido

---

#### GET /videos/:publicName (SI-03.8)

Devolve os dados e o status. É a rota consultada periodicamente pelo cliente. Se o vídeo está em `processing` e o job não existe na fila, a API o recria.

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- public_name: string
- title: string
- status: `draft` | `processing` | `ready` | `failed`
- mime_type: string
- size_bytes: integer
- duration_seconds: number | null
- width: integer | null
- height: integer | null
- metadata: object | null
- thumbnail_url: string | null — URL assinada, só em `ready`
- failure: `{ reason: string, can_retry: boolean }` | null — só em `failed`
- created_at: string (ISO 8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: quando o vídeo não existe ou pertence a outra pessoa
- 401: quando o token de acesso falta ou é inválido

---

#### POST /videos/:publicName/retry (SI-03.13)

Processa de novo um vídeo em `failed`, sem novo envio.

**Request headers:**
- Authorization: Bearer <access_token>

**Response 202:**
- public_name: string
- status: `processing`

**Error responses:**
- 409 VIDEO_NOT_RETRYABLE: quando a falha foi do arquivo
- 409 VIDEO_NOT_FAILED: quando o vídeo não está em `failed`
- 503 PROCESSING_UNAVAILABLE: quando a fila não aceita o job; o vídeo volta a `failed`
- 404 VIDEO_NOT_FOUND: quando o vídeo não existe ou pertence a outra pessoa
- 401: quando o token de acesso falta ou é inválido

---

#### GET /videos/:publicName/stream-url (SI-03.14)

Entrega a URL assinada para assistir. O storage responde aos pedidos de trecho (`Range`) com `206 Partial Content`, e com o `mime_type` do vídeo como `Content-Type`.

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- url: string
- expires_at: string (ISO 8601)

**Error responses:**
- 409 VIDEO_NOT_READY: quando o vídeo não está em `ready`
- 404 VIDEO_NOT_FOUND: quando o vídeo não existe ou pertence a outra pessoa
- 401: quando o token de acesso falta ou é inválido

---

#### GET /videos/:publicName/download-url (SI-03.14)

Entrega a URL assinada para baixar, com `original_filename` como nome do arquivo.

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- url: string
- expires_at: string (ISO 8601)

**Error responses:**
- 409 VIDEO_NOT_READY: quando o vídeo não está em `ready`
- 404 VIDEO_NOT_FOUND: quando o vídeo não existe ou pertence a outra pessoa
- 401: quando o token de acesso falta ou é inválido

#### Validation Rules — Limites

| Item | Valor | Origem |
|------|-------|--------|
| Tamanho máximo do vídeo | 10737418240 bytes (10 GiB) | Capacidade da fase |
| Tamanho da parte | 67108864 bytes (64 MiB), o que dá até 160 partes | `phase-03-videos/TD-03` |
| Envios abertos por pessoa | 3 (configurável) | `phase-03-videos/TD-16` |
| Chamadas por minuto nas rotas de vídeo | 60 (configurável) | `phase-03-videos/TD-16` |
| Validade das URLs de assistir e baixar | 48 horas (configurável) | `phase-03-videos/TD-09` |
| Validade das URLs de parte | 1 hora (configurável); renovável pela mesma rota | `phase-03-videos/TD-03` |

---

### Authorization Matrix

| Endpoint | Anonymous | Authenticated (não dono) | Owner |
|----------|-----------|--------------------------|-------|
| POST /videos | ✗ | ✓ (vira dono) | ✓ |
| POST /videos/:publicName/upload/part-urls | ✗ | ✗ | ✓ |
| GET /videos/:publicName/upload | ✗ | ✗ | ✓ |
| POST /videos/:publicName/upload/complete | ✗ | ✗ | ✓ |
| DELETE /videos/:publicName/upload | ✗ | ✗ | ✓ |
| GET /videos/:publicName | ✗ | ✗ | ✓ |
| POST /videos/:publicName/retry | ✗ | ✗ | ✓ |
| GET /videos/:publicName/stream-url | ✗ | ✗ | ✓ |
| GET /videos/:publicName/download-url | ✗ | ✗ | ✓ |

Sem login, a resposta é 401. Para quem não é o dono, é 404 `VIDEO_NOT_FOUND`, a mesma de um vídeo inexistente, para não revelar que ele existe (`phase-03-videos/TD-13`).

---

### Error Catalog

Formato herdado de `phase-02-auth/TD-07`: `{ statusCode, error, message }`.

**Critério das mensagens:** dizer o que houve, por quê e o que fazer, sem termos internos como "partes". A API responde em inglês, como nas fases anteriores; a última coluna é o texto que a tela deve mostrar para cada código.

| Code | HTTP | Message | Trigger | Texto para a tela (pt-BR) |
|------|------|---------|---------|---------------------------|
| VIDEO_NOT_FOUND | 404 | Video not found | Vídeo inexistente ou de outra pessoa | Vídeo não encontrado. O link pode estar errado, ou o vídeo foi removido. |
| UNSUPPORTED_VIDEO_FORMAT | 415 | Unsupported format. Please upload an MP4 or WebM video | Início do envio com outro `mime_type` | Formato não aceito. Envie um vídeo em MP4 ou WebM. |
| VIDEO_TOO_LARGE | 413 | Video is too large. The maximum size is 10GB | Início do envio com `file_size` acima do máximo | O vídeo é grande demais. O limite é de 10 GB. |
| UPLOAD_LIMIT_REACHED | 409 | Upload limit reached, please wait | Início do envio com 3 envios já abertos | Limite de quantidade atingido, aguarde. |
| UPLOAD_NOT_OPEN | 409 | This upload has already been completed | Operação de envio em vídeo fora de `draft` | O envio deste vídeo já foi concluído. |
| INVALID_PART_NUMBER | 400 | Part number is out of range | Link pedido para parte acima de `part_count`; indica defeito no cliente | Não foi possível continuar o envio. Atualize a página e tente de novo. |
| UPLOAD_INCOMPLETE | 409 | Upload could not be completed because some of the file did not arrive. Resume the upload to send the rest | Conclusão com partes faltando | Não foi possível finalizar o envio: uma parte do arquivo não chegou, provavelmente por queda de conexão. Continue o envio para mandar o que falta. |
| UPLOAD_SIZE_MISMATCH | 409 | The uploaded file is different from the one selected at the start. Please start again | Conclusão com todas as partes, mas alguma com tamanho diferente do esperado; por exemplo, outro arquivo escolhido ao retomar | O arquivo enviado é diferente do escolhido no início. Comece o envio de novo. |
| UPLOAD_EXPIRED | 410 | Upload has expired because it was inactive for too long. Please start again | O storage já descartou o envio | O envio ficou parado por muito tempo e expirou. Comece de novo. |
| STORAGE_UNAVAILABLE | 503 | Video storage is temporarily unavailable. Please try again in a few minutes | O storage não responde a tempo | Não conseguimos acessar os vídeos agora, por uma instabilidade nossa. Tente de novo em alguns minutos. |
| PROCESSING_UNAVAILABLE | 503 | The file was received, but processing is temporarily unavailable. Please try again in a few minutes | A fila não aceitou o job | Seu vídeo chegou inteiro, mas não conseguimos processá-lo agora. Tente de novo em alguns minutos; não é preciso reenviar. |
| VIDEO_NOT_READY | 409 | This video is not ready yet | Assistir ou baixar antes de `ready` | Este vídeo ainda não está pronto. |
| VIDEO_NOT_READY | 409 | This video could not be processed, so it cannot be watched or downloaded | Assistir ou baixar um vídeo em `failed` | Não foi possível processar este vídeo, por isso ele não pode ser assistido nem baixado. |
| VIDEO_NOT_RETRYABLE | 409 | This video cannot be processed again because the problem is in the file. Please upload another file | Nova tentativa com falha do arquivo | Não adianta tentar de novo, porque o problema está no arquivo. Envie outro. |
| VIDEO_NOT_FAILED | 409 | This video has not failed, so there is nothing to try again | Nova tentativa com o vídeo fora de `failed` | Este vídeo não falhou, então não há o que tentar de novo. |

**Motivos de falha no processamento** (`failure.reason`, com o vídeo em `failed`):

| Situação | `failure_type` | Message | Texto para a tela (pt-BR) |
|----------|----------------|---------|---------------------------|
| O conteúdo não é MP4 nem WebM | `file` | The file is not a valid MP4 or WebM video | O arquivo não é um MP4 ou WebM de verdade, mesmo com esse nome. Envie outro. |
| Arquivo corrompido ou sem imagem | `file` | The file is corrupted or has no video | O arquivo está corrompido ou não tem imagem. Envie outro. |
| Codec que os navegadores não tocam | `file` | The video uses a codec that browsers cannot play. Convert it to H.264 and upload it again | Este vídeo usa uma codificação que os navegadores não tocam. Converta para H.264 e envie de novo. |
| Falha nossa, após as 3 tentativas | `system` | Processing failed due to an internal error | Tivemos um problema ao processar o vídeo. Tente de novo; não é preciso reenviar. |

---

### Events/Messages

#### process-video

Fila `video-processing`.

**Payload:**

```json
{ "videoId": "uuid" }
```

**Producer:** `VideosService` (per `phase-03-videos/TD-01`)
**Consumer:** `VideoProcessor`, no container do worker (per `phase-03-videos/TD-01`)
**Trigger:** envio concluído, nova tentativa, ou consulta de status que encontra o vídeo em `processing` sem job (per `phase-03-videos/TD-11`)
**Delivery semantics:** at-least-once (per `phase-03-videos/TD-11`). O `jobId` é o `id` do vídeo, o que impede dois jobs para o mesmo vídeo. Um job já encerrado com o mesmo `jobId` é removido antes de criar outro. Processar de novo grava os mesmos campos e as mesmas chaves, sem efeito duplicado.
**Retries:** 3 tentativas com espera crescente (per `phase-03-videos/TD-11`). Arquivo inválido não é repetido: vai direto para `failed` com `failure_type = 'file'`. Tentativas esgotadas levam a `failed` com `failure_type = 'system'`.

#### purge-abandoned-uploads

Fila `video-maintenance`.

**Payload:**

```json
{}
```

**Producer:** tarefa agendada registrada pelo worker, a cada 1 hora (per `phase-03-videos/TD-12`)
**Consumer:** `UploadPurgeProcessor`, no container do worker (per `phase-03-videos/TD-12`)
**Trigger:** agendamento
**Delivery semantics:** at-least-once (per `phase-03-videos/TD-12`). Trata só vídeos em `draft` sem nenhuma parte recebida há mais de 48 horas (sem partes, conta do início): cancela o envio no storage e remove a linha. Também apaga o arquivo dos vídeos em `failed` com `failure_type = 'file'` há mais de 48 horas, mantendo a linha. Repetir não causa efeito, e a falha em um vídeo não interrompe os demais.

---

## Dependency Map

```
SI-03.1 (root)
├── SI-03.2 — a tabela usa a configuração e os apoios de teste
├── SI-03.3 — precisa do MinIO e das credenciais
│   └── SI-03.9 — lê o vídeo do storage por URL
└── SI-03.4 — precisa do Redis

SI-03.2 + SI-03.3
└── SI-03.5 — grava o rascunho e abre o envio
    └── SI-03.6 — opera sobre um envio aberto

SI-03.4 + SI-03.6
└── SI-03.7 — conclui o envio e publica o job
    └── SI-03.8 — consulta e recria o job
        └── SI-03.14 — reaproveita a busca do dono e a leitura assinada

SI-03.7 + SI-03.9
└── SI-03.10 — consome o job com o FFmpeg
    └── SI-03.11 — coloca o processamento em container próprio
        └── SI-03.12 — agenda o expurgo no worker

SI-03.8 + SI-03.10
└── SI-03.13 — reprocessa um vídeo em failed

SI-03.12 + SI-03.13 + SI-03.14
└── SI-03.15 — prova o caminho inteiro
    └── SI-03.16 — documenta o que ficou pronto
```

Ordem linear de implementação: SI-03.1 → SI-03.2 → SI-03.3 → SI-03.4 → SI-03.5 → SI-03.6 → SI-03.7 → SI-03.8 → SI-03.9 → SI-03.10 → SI-03.11 → SI-03.12 → SI-03.13 → SI-03.14 → SI-03.15 → SI-03.16

---

## Deliverables

- [x] SI-03.1 — Preparar storage, fila e configuração
- [x] SI-03.2 — Criar a entidade Video e a migration
- [x] SI-03.3 — Criar o módulo de storage
- [x] SI-03.4 — Criar o módulo de fila
- [x] SI-03.5 — Iniciar o envio do vídeo
- [x] SI-03.6 — Enviar, retomar e cancelar
- [x] SI-03.7 — Concluir o envio
- [x] SI-03.8 — Consultar o vídeo e recuperar tarefa perdida
- [x] SI-03.9 — Extrair metadados e thumbnail com FFmpeg
- [x] SI-03.10 — Processar o vídeo
- [x] SI-03.11 — Rodar o worker em container próprio
- [x] SI-03.12 — Expurgar envios abandonados
- [x] SI-03.13 — Tentar de novo sem reenviar
- [x] SI-03.14 — Assistir e baixar
- [x] SI-03.15 — Provar o fluxo completo
- [x] SI-03.16 — Atualizar a documentação

**Full test suites:**

- [x] Backend tests pass (`cd nestjs-project && docker compose exec nestjs-api npm test`)
- [x] E2E tests pass (`cd nestjs-project && docker compose exec nestjs-api npm run test:e2e`)
- [x] Type checks pass (`cd nestjs-project && docker compose exec nestjs-api npx tsc --noEmit`)
- [x] Lint passes (`cd nestjs-project && docker compose exec nestjs-api npm run lint`)
- [x] Project builds successfully (`cd nestjs-project && docker compose exec nestjs-api npm run build`)

**Provas fora da suíte:**

- [x] Um arquivo de cerca de 10GB é enviado com a API respondendo durante todo o envio e sem aumento relevante de memória
- [x] Um clone novo sobe e processa um vídeo seguindo só o `README.md`
