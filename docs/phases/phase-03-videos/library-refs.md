---
libs:
  "@nestjs/bullmq":
    version: "^11.0.5"
    context7_id: "/nestjs/docs.nestjs.com"
    fetched_at: "2026-12-23T11:07:10-03:00"
  "bullmq":
    version: "^6.9.1"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-12-23T11:07:10-03:00"
  "ioredis":
    version: "^5.11.1"
    context7_id: "/redis/ioredis"
    fetched_at: "2026-12-23T11:07:10-03:00"
  "@aws-sdk/client-s3":
    version: "^3.1196.0"
    context7_id: "/websites/aws_amazon_awsjavascriptsdk_v3"
    fetched_at: "2026-12-23T11:07:10-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.1196.0"
    context7_id: "/websites/aws_amazon_awsjavascriptsdk_v3"
    fetched_at: "2026-12-23T11:07:10-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-23T11:06:26-03:00"
---

# phase-03-videos — Library References

Resumo da documentação das bibliotecas decididas nesta fase, obtida pelo Context7. As cinco foram resolvidas juntas com o NestJS 11.1.16 do projeto em 2026-12-23, sem conflito de dependências.

### @nestjs/bullmq

**Decided in:** `phase-03-videos/TD-01`. Usar a linha 11, que acompanha o NestJS instalado.

- `BullModule.forRootAsync` recebe `connection`, `prefix` e `defaultJobOptions`. O `prefix` separa todas as chaves da fila: é o ponto de isolamento dos testes (TD-14).
- Cada fila é registrada com `BullModule.registerQueue({ name })` e injetada com `@InjectQueue(name)`.
- O consumidor estende `WorkerHost` e implementa `process(job)`. Eventos usam `@OnWorkerEvent`.

```typescript
import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import { Job } from 'bullmq';

@Processor('audio')
export class AudioConsumer extends WorkerHost {
  async process(job: Job) {}

  @OnWorkerEvent('failed')
  onFailed(job: Job) {}
}
```

- O worker roda em processo próprio com `NestFactory.createApplicationContext(...)`, sem servidor HTTP, e `app.enableShutdownHooks()` para encerrar sem perder o job (TD-06).

### bullmq

**Decided in:** `phase-03-videos/TD-01`.

- **Tentativas:** `attempts` (padrão 1) e `backoff` nas opções do job.
- **Falha definitiva:** lançar `UnrecoverableError` leva o job a `failed` sem novas tentativas. Usar quando o problema é o arquivo (TD-07 e TD-11).
- **Sem duplicar:** adicionar um job com `jobId` já existente não cria outro. Isso vale também para jobs **encerrados**: para reprocessar, é preciso antes `job.remove()` ou usar `job.retry()` (TD-11).
- **`job.remove()`** lança erro se o job estiver em execução.
- **Entrega ao menos uma vez:** se o worker perder a trava, o job pode ser processado de novo. O processamento precisa ser repetível sem efeito duplicado.
- **Trava:** renovada automaticamente enquanto o processo não bloquear o event loop. O FFmpeg roda como processo filho, então não bloqueia.
- **Tarefa agendada (TD-12):** `queue.upsertJobScheduler(id, { every }, { name })`. Chamar de novo com o mesmo `id` atualiza, sem duplicar.

### ioredis

**Decided in:** `phase-03-videos/TD-01`. É o cliente Redis usado pelo BullMQ, declarado por ele como dependência a instalar.

- Para o worker, `maxRetriesPerRequest` deve ser `null`. O BullMQ já define isso quando recebe as opções de conexão; não sobrescrever.
- O Redis deve rodar com `maxmemory-policy noeviction` e com gravação em disco ligada, para não perder jobs em uma reinicialização.

### @aws-sdk/client-s3

**Decided in:** `phase-03-videos/TD-15` e `phase-03-videos/TD-03`.

```typescript
const client = new S3Client({
  endpoint,
  region: 'us-east-1',
  forcePathStyle: true, // o MinIO usa o bucket no caminho, não no domínio
  credentials: { accessKeyId, secretAccessKey },
});
```

| Etapa | Comando |
|---|---|
| Iniciar o envio | `CreateMultipartUploadCommand` (devolve `UploadId`) |
| Assinar uma parte | `UploadPartCommand` com `PartNumber` |
| Saber o que já chegou | `ListPartsCommand` (paginado: conferir `IsTruncated`) |
| Concluir | `CompleteMultipartUploadCommand` com `PartNumber` e `ETag` |
| Cancelar | `AbortMultipartUploadCommand` |
| Conferir o tamanho final | `HeadObjectCommand` |

- Partes de 5 MiB a 5 GiB, exceto a última; no máximo 10.000.
- A API pode obter os `ETag` por `ListPartsCommand` ao concluir, sem depender do cliente. Testado em 2026-12-22.

### @aws-sdk/s3-request-presigner

**Decided in:** `phase-03-videos/TD-15` e `phase-03-videos/TD-03`.

```typescript
const url = await getSignedUrl(publicClient, new UploadPartCommand(input), {
  expiresIn: 3600,
});
```

- São dois clientes: um com o endereço interno, para as operações, e outro com o endereço público, só para assinar (TD-04). Trocar o endereço depois de assinar resulta em `403`.
- Assinar não faz chamada de rede: o cliente público não precisa alcançar o storage.
- Para o download, `ResponseContentDisposition` no `GetObjectCommand` define o nome do arquivo salvo.
- A validade máxima de uma URL assinada no S3 é de 7 dias; as 48 horas de TD-09 cabem.
