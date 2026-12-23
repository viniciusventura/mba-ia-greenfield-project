# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 2/16 completed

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
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.4 — Criar o módulo de fila
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.5 — Iniciar o envio do vídeo
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.6 — Enviar, retomar e cancelar
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.7 — Concluir o envio
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.8 — Consultar o vídeo e recuperar tarefa perdida
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.9 — Extrair metadados e thumbnail com FFmpeg
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.10 — Processar o vídeo
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.11 — Rodar o worker em container próprio
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.12 — Expurgar envios abandonados
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.13 — Tentar de novo sem reenviar
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.14 — Assistir e baixar
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.15 — Provar o fluxo completo
- **Status:** pending
- **Tests:** —
- **Observations:** none

### SI-03.16 — Atualizar a documentação
- **Status:** pending
- **Tests:** —
- **Observations:** none
