---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-22
scope_description: "Backend da Fase 03: fila, storage S3 (MinIO), upload de até 10GB, worker FFmpeg, URL única, streaming, download, ciclo de status e tratamento de falhas."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — entrega a API de vídeos, o worker, a fila e o acesso ao storage.
- `next-frontend/` — sem decisão em aberto: as telas de vídeo ficam fora desta fase. As decisões `Cross-layer` abaixo definem o contrato que o frontend vai consumir depois.

_Restrições já dadas (não são decisões):_ storage compatível com S3, com MinIO em desenvolvimento; o arquivo não passa pela API; storage, fila e worker sobem no Docker Compose e são exercitados pelos testes.

_Divergência a corrigir no fechamento da fase:_ `docs/diagrams/software-arch.mermaid` mostra a API enviando os arquivos ao storage e a fila como "TBD".

---

## TD-01: Tecnologia da fila

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** O plano deixa a fila em aberto ("TBD"). O job é longo (um vídeo pode ter 10GB), então a fila precisa tolerar processamento demorado, repetir em caso de falha e recuperar jobs de um worker que caiu. Hoje o Compose só tem PostgreSQL e Mailpit.

**Options:**

### Option A: BullMQ com Redis
- Fila sobre Redis, com módulo oficial do Nest (`@nestjs/bullmq`). O worker renova a trava do job enquanto trabalha; se cair, o job volta para a fila.
- **Pros:** integração oficial com o Nest. Tentativas, espera crescente, prefixo de fila e deduplicação por `jobId` prontos. `@nestjs/bullmq` 11.0.5 aceita Nest 11 e BullMQ 6.
- **Cons:** acrescenta o Redis à stack. Gravar no banco e publicar na fila são duas operações separadas (ver TD-11).

### Option B: pg-boss (PostgreSQL)
- Fila em tabelas do PostgreSQL que já existe, com tentativas, heartbeat e fila de mortos.
- **Pros:** nenhum serviço novo. O job pode ser criado na mesma transação que atualiza o vídeo, sem risco de um existir sem o outro.
- **Cons:** sem módulo oficial do Nest. A versão 12 é só ESM, e o Jest do projeto roda em CommonJS: exige configuração extra. A fila divide carga com o banco da aplicação.

### Option C: BullMQ com PostgreSQL
- O mesmo BullMQ, trocando o Redis pelo backend PostgreSQL (`createPostgresBackend`), em um schema próprio.
- **Pros:** API do BullMQ sem o Redis; dá para migrar para Redis sem reescrever o código.
- **Cons:** backend recente; o código-fonte ainda marca operações como não implementadas, e há um problema aberto de eventos perdidos sob concorrência. Menos material de referência.

### Option D: RabbitMQ
- Broker de mensagens dedicado, via `@golevelup/nestjs-rabbitmq`.
- **Pros:** padrão de mercado para mensagens entre serviços; painel de administração incluso.
- **Cons:** o prazo de confirmação padrão é de 30 minutos e precisa ser ajustado para jobs longos. Espera crescente entre tentativas exige filas adicionais. O pacote pede Nest 11.1.24 ou superior.

**Recommendation:** **Option A (BullMQ com Redis)** — tem integração oficial com o Nest 11 instalado e já traz a renovação de trava e as tentativas que um job de vídeo exige. O custo é um serviço a mais e a perda da transação única da opção B.

**Decision:** A (BullMQ com Redis)

**Libraries:** @nestjs/bullmq, bullmq, ioredis

---

## TD-02: Distribuição do MinIO no Compose

**Scope:** Repo-wide

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** O repositório comunitário do MinIO foi arquivado em 2026 e as imagens `minio/minio` e `quay.io/minio/minio` não podem mais ser baixadas (verificado em 2026-12-22). O fabricante passou a distribuir a edição comunitária só como código-fonte e indica o MinIO AIStor no lugar. Quem clonar o projeto precisa conseguir subir o storage.

**Options:**

### Option A: Imagem da Chainguard (`cgr.dev/chainguard/minio`)
- O próprio MinIO, recompilado e publicado gratuitamente pela Chainguard.
- **Pros:** é MinIO de verdade, como o desafio pede, e com compilação recente. Testado nesta pesquisa: envio em partes, retomada, `206` e CORS funcionaram.
- **Cons:** depende de um terceiro. Não foi confirmado se versões antigas continuam disponíveis para fixar a versão; `latest` pode mudar.

### Option B: Compilar o MinIO a partir do código-fonte
- Um Dockerfile no repositório compila uma versão fixa do código arquivado.
- **Pros:** versão fixa e sem depender de imagem de terceiro.
- **Cons:** a primeira subida fica lenta e precisa baixar as dependências do Go. O código arquivado não recebe correções.

### Option C: Outro storage compatível com S3 (RustFS)
- Substitui o MinIO por um projeto ativo com a mesma API.
- **Pros:** projeto mantido, com imagem oficial.
- **Cons:** foge do MinIO citado no enunciado. No teste com configuração padrão, o envio de parte por URL assinada retornou 400 (causa não investigada). Versão 1.0 lançada há poucos meses.

### Option D: MinIO AIStor Free (`quay.io/minio/aistor/minio`)
- O produto atual do fabricante, com licença gratuita para uso em um único servidor.
- **Pros:** imagem oficial e mantida pela própria MinIO. Com a licença instalada, passou nos mesmos testes da opção A.
- **Cons:** exige que cada pessoa se cadastre e instale um arquivo de licença. No teste sem licença, o servidor subiu, mas avisou que todas as operações S3 são negadas; um clone novo não funcionaria só com `docker compose up`.

**Recommendation:** **Option A (Chainguard)** — mantém o MinIO que o desafio pede e foi a única opção testada que funcionou sem trabalho extra. A opção D é a oficial, mas obrigaria quem avalia a obter uma licença. Como a API é S3, trocar a imagem depois não muda o código.

**Decision:** A (imagem da Chainguard, tag `latest`)

**Note:** Versão testada em 2026-12-22: `RELEASE.2026-12-21T00-09-29Z`, digest `sha256:bfa661bc333439608b9b8c84e97db9c9129345c03f200de971f75ab80f97f01b`. A tag `latest` pode trazer uma versão mais nova; por isso a versão testada fica registrada também no README, e o teste em um clone novo é repetido antes da entrega.

---

## TD-03: Protocolo de upload

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** O arquivo não pode passar pela API. Um envio único ao S3 aceita no máximo 5GB, então 10GB exige envio em partes (de 5 MiB a 5 GiB cada, até 10.000 partes). A escolha define as chamadas entre cliente e API.

**Options:**

### Option A: Multipart do S3 com URLs pré-assinadas
- A API inicia o envio e assina uma URL por parte. O cliente envia as partes direto ao storage e avisa a API para concluir.
- **Backend:** endpoints para iniciar, assinar partes em lote, listar as já enviadas, concluir e cancelar.
- **Frontend:** divide o arquivo, envia as partes e repete só as que falharem.
- **Pros:** nenhum byte do vídeo passa pela API. A retomada usa a lista de partes do próprio storage. Funciona igual no S3 de produção.
- **Cons:** mais lógica no cliente. As URLs precisam ser pedidas em lote, por causa do limite de 10 chamadas por minuto.

### Option B: Protocolo tus em serviço próprio
- Um servidor tus separado recebe o arquivo e repassa ao storage em partes.
- **Backend:** mais um serviço no Compose e a autenticação feita por ganchos.
- **Frontend:** usa um cliente tus pronto, com retomada automática.
- **Pros:** retomada padronizada e cliente simples.
- **Cons:** os 10GB passam por um servidor nosso, que precisa de banda e escala. Mais um componente para operar.

### Option C: Credenciais temporárias do storage (STS)
- A API entrega ao cliente uma credencial de curta duração, restrita à chave do vídeo.
- **Backend:** um único endpoint emite a credencial.
- **Frontend:** usa o SDK do S3 para enviar em partes.
- **Pros:** poucas chamadas à API; o SDK cuida das partes.
- **Cons:** expõe credencial no navegador e exige política de acesso por vídeo. Amarra o cliente ao SDK.

**Recommendation:** **Option A (multipart com URLs pré-assinadas)** — é a única em que nenhum servidor nosso carrega os bytes e que limita cada autorização a uma parte de um vídeo. Com partes de 64 MiB, 10GB dão cerca de 160 partes.

**Decision:** A (multipart do S3 com URLs pré-assinadas)

**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

---

## TD-04: Endereço do storage nas URLs assinadas

**Scope:** Repo-wide

**Capability:** Transversal — covers: Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance; Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** A assinatura inclui o endereço do servidor. Dentro do Docker, o storage é `minio:9000`; para o navegador, é `localhost:9000`. No teste, trocar o endereço depois de assinar resultou em `403`. Depende de TD-03 e TD-09.

**Options:**

### Option A: Dois endereços configuráveis
- Uma variável para o acesso interno (API e worker) e outra só para assinar as URLs entregues ao cliente.
- **Pros:** simples, sem serviço novo, e serve em produção com um domínio próprio. Testado com sucesso.
- **Cons:** duas variáveis para manter. Os testes rodam dentro do container e precisam apontar o endereço público para o nome interno.

### Option B: Proxy reverso na frente do storage
- Um proxy expõe o storage em um endereço único, usado por todos.
- **Pros:** um só endereço, mais próximo de produção.
- **Cons:** mais um serviço, e o proxy precisa aceitar partes grandes e preservar o cabeçalho do endereço, senão a assinatura quebra.

**Recommendation:** **Option A (dois endereços)** — resolve com configuração, sem serviço extra.

**Decision:** A (dois endereços configuráveis)

**Note:** O endereço público padrão é `http://127.0.0.1:9000`, e não `localhost:9000`: no Docker Desktop para Windows, o lado IPv6 do `localhost` pode travar depois que o MinIO reinicia.

---

## TD-05: Organização de buckets e chaves

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** O enunciado deixa a organização em aberto. Ela aparece no Compose (criação dos buckets), na configuração e no banco (chaves gravadas).

**Options:**

### Option A: Um bucket privado, com uma pasta por vídeo
- Chaves como `videos/{id}/original` e `videos/{id}/thumbnail.jpg`.
- **Pros:** tudo do vídeo fica junto, o que facilita excluir. Uma variável de configuração.
- **Cons:** regras diferentes para vídeo e thumbnail precisam ser feitas por chave.

### Option B: Dois buckets, vídeos e thumbnails
- Cada tipo de arquivo em um bucket.
- **Pros:** regras separadas de acesso, expiração e cache; thumbnails podem ficar públicas no futuro.
- **Cons:** excluir um vídeo envolve dois lugares. Mais configuração.

**Recommendation:** **Option A (um bucket)** — nesta fase os dois arquivos têm a mesma regra de acesso. A diferença entre as opções é pequena. Em ambas, a chave usa o identificador, nunca o nome do arquivo enviado.

**Decision:** A (um bucket privado, uma pasta por vídeo, com subpastas para vídeo e thumbnail)

**Note:** Estrutura escolhida: `{id}/videos/original` e `{id}/thumbnails/default.jpg`. As subpastas mantêm tudo do vídeo junto e deixam espaço para outros arquivos do mesmo tipo, como a thumbnail customizada da Fase 04, sem mudar as chaves existentes.

---

## TD-06: Como o worker roda

**Scope:** Repo-wide

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** O worker roda separado da API e precisa do FFmpeg. Ele também precisa começar a consumir a fila ao subir o Compose; hoje o container da API sobe parado (`tail -f /dev/null`) à espera de comandos.

**Options:**

### Option A: Mesmo código, imagem própria
- Um segundo ponto de entrada no `nestjs-project` (`createApplicationContext`, sem HTTP), com Dockerfile próprio que inclui FFmpeg e as dependências.
- **Pros:** reaproveita entidades, configuração e serviços. Sobe sozinho com o Compose. A imagem da API de produção não carrega o FFmpeg.
- **Cons:** dois Dockerfiles. Os testes que usam FFmpeg rodam no container da API, que também precisará dele em desenvolvimento.

### Option B: Mesmo código e mesma imagem da API
- A imagem atual ganha o FFmpeg, e o worker é outro serviço com comando diferente.
- **Pros:** um só Dockerfile; os testes já encontram o FFmpeg.
- **Cons:** a API carrega o FFmpeg sem usar. A imagem atual depende de instalar os pacotes à mão, então o worker não subiria sozinho em um clone novo.

### Option C: Projeto separado
- Um novo subprojeto só para o worker.
- **Pros:** isolamento total entre API e worker.
- **Cons:** duplica entidades, configuração e testes, ou exige criar pacotes compartilhados no monorepo.

**Recommendation:** **Option A (mesmo código, imagem própria)** — separa os processos sem duplicar código e garante que o worker suba sozinho em um clone novo.

**Decision:** A (mesmo código, imagem própria)

---

## TD-07: Extração de metadados e thumbnail

**Scope:** Backend

**Capability:** Transversal — covers: Processamento automático do vídeo após upload (extração de duração e metadados); Geração automática de thumbnail a partir de um frame do vídeo

**Context:** O worker precisa da duração, dos metadados e de um frame. O ponto crítico é como ele lê um arquivo de até 10GB. A biblioteca `fluent-ffmpeg` foi descontinuada, então as opções chamam `ffprobe` e `ffmpeg` diretamente.

**Options:**

### Option A: Ler do storage por URL
- O `ffprobe` e o `ffmpeg` recebem uma URL assinada interna e buscam só os trechos necessários.
- **Pros:** quase não usa disco. No teste com um vídeo de 120MB, os metadados transferiram cerca de 2MB, e a thumbnail, cerca de 16MB.
- **Cons:** depende da rede durante a leitura. Formatos sem índice podem exigir leitura maior.

### Option B: Baixar o arquivo e processar no disco
- O worker baixa o vídeo inteiro para uma pasta temporária e processa.
- **Pros:** leitura local, sem depender da rede depois do download; melhor se no futuro houver conversão de formato.
- **Cons:** até 10GB de disco por job, limpeza obrigatória em caso de queda e espera pelo download antes de começar.

**Recommendation:** **Option A (ler por URL)** — esta fase só precisa de metadados e um frame, e baixar 10GB para isso é desperdício. O frame deve ser escolhido por uma fração da duração (por exemplo, 10%): no teste, pedir o segundo 1 de um vídeo de 0,3 segundo não gerou imagem.

**Decision:** A (ler do storage por URL)

**Note:** Pesou também o custo: baixar o arquivo exigiria até 10GB de disco por vídeo em processamento, e disco é um gasto relevante em nuvem. O frame da thumbnail fica em 10% da duração.

**Revisions:**
- 2026-12-23 — Formatos aceitos: só MP4 e WebM. A API recusa outros tipos ao iniciar o envio, e o worker confere o conteúdo com `ffprobe`; o que não corresponder vai para `failed` com o motivo. MOV e AVI ficam de fora. Rationale: esta fase não converte vídeos, e `ready` deve significar que o navegador consegue tocar.
- 2026-12-23 — O codec do vídeo também é conferido, porque MP4 e WebM são só o contêiner. Aceitos: H.264, H.265, VP8, VP9 e AV1; os demais, e os que o FFmpeg não conhece, vão para `failed` como problema do arquivo, com a sugestão de converter para H.264. Rationale: o H.265 não toca em todos os aparelhos, mas é o que muitos celulares gravam, e a pessoa só seria recusada depois de enviar o arquivo inteiro; o codec aparece nos metadados, para a tela poder avisar.

---

## TD-08: Identificador da URL única

**Scope:** Cross-layer

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Cada vídeo precisa de um endereço próprio, que será compartilhado. O backend o gera e garante a unicidade; o frontend o usa na rota da página.

**Options:**

### Option A: Usar o UUID do vídeo
- O próprio `id` da tabela aparece na URL.
- **Backend:** nada a criar. **Frontend:** rota com 36 caracteres.
- **Pros:** sem coluna nem lógica extra; repetição praticamente impossível.
- **Cons:** URL longa e que expõe a chave interna.

### Option B: Código curto aleatório em coluna própria
- 8 bytes aleatórios do `crypto` do Node viram um código de 11 caracteres, gravado em coluna com restrição de unicidade.
- **Backend:** coluna nova e nova tentativa em caso de repetição, como já é feito com o `nickname`. **Frontend:** rota curta.
- **Pros:** URL curta e difícil de adivinhar; o banco garante que não repete. Sem dependência nova.
- **Cons:** uma coluna e um tratamento de repetição a mais.

### Option C: Número sequencial codificado
- Um contador do banco convertido em texto curto.
- **Backend:** sequência e codificação. **Frontend:** rota curta.
- **Pros:** curto e sem repetição por construção.
- **Cons:** previsível: dá para descobrir outros vídeos e estimar o total, o que é ruim para vídeos não listados.

**Recommendation:** **Option B (código curto aleatório)** — a garantia vem do banco, e a URL não pode ser adivinhada, o que a Fase 04 vai precisar para vídeos "unlisted". O `nanoid` foi descartado: a versão 6 não aceita o Node 25 do projeto.

**Decision:** B (coluna própria, com o UUID do vídeo convertido em código de 22 caracteres)

**Note:** Variação da opção B. A coluna se chama `public_name`, tem restrição de unicidade e guarda o UUID do vídeo escrito em base64url: 22 caracteres em vez de 36. Como vem do UUID, não repete e não depende de nova tentativa. Quem tem o link consegue chegar ao `id`, o que não dá acesso a nada: a autorização é sempre conferida pela API.

---

## TD-09: Entrega do streaming e do download

**Scope:** Cross-layer

**Capability:** Transversal — covers: Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** O player pede trechos do arquivo (`Range`) e espera `206 Partial Content`. É preciso decidir quem entrega esses bytes.

**Options:**

### Option A: A API autoriza e redireciona para o storage
- A API confere o acesso e responde com um redirecionamento para uma URL assinada de curta duração. O storage entrega os trechos com `206`.
- **Backend:** um endpoint para assistir e outro para baixar, sem tráfego de vídeo. **Frontend:** aponta o player para o endpoint.
- **Pros:** a API não carrega bytes. O storage já trata `Range`: o teste retornou `206` com o trecho correto. O download usa a mesma URL com o cabeçalho de anexo.
- **Cons:** quem tiver a URL assinada acessa até ela vencer. Se vencer durante a reprodução, o player precisa pedir outra.

### Option B: A API repassa os bytes
- A API recebe o `Range`, busca o trecho no storage e devolve `206`.
- **Backend:** repasse de dados e tratamento de `Range`. **Frontend:** um endereço fixo.
- **Pros:** controle de acesso em cada pedido; o storage não fica exposto.
- **Cons:** todo o vídeo passa pela API, que vira gargalo com vários espectadores. Contraria o diagrama, em que o frontend lê direto do storage.

### Option C: Bucket com leitura pública
- O frontend acessa o arquivo por um endereço fixo do storage.
- **Backend:** só devolve o endereço. **Frontend:** usa direto.
- **Pros:** o mais simples, e permite cache.
- **Cons:** sem controle de acesso: rascunhos e vídeos com erro também ficariam públicos.

**Recommendation:** **Option A (redirecionar para URL assinada)** — segue o diagrama do projeto e mantém a API fora do tráfego, com controle de acesso. A validade precisa ser maior que a duração típica de uma sessão de vídeo.

**Decision:** A (a API autoriza e entrega uma URL assinada do storage)

**Note:** São dois links. O da página usa o `public_name` (TD-08) e não expira: é o que se compartilha. O do arquivo é a URL assinada, vale 48 horas (configurável) e a API informa a data de validade, para a tela poder avisar quem o copiar. Consequência aceita: uma URL assinada já entregue não pode ser cancelada antes de vencer. A API responde com a URL e a validade em vez de redirecionar: como o acesso exige login (TD-13) e a tag de vídeo do navegador não envia o token, a página pede a URL autenticada e a entrega ao player. O link da página só abrirá para outras pessoas a partir da Fase 04.

---

## TD-10: Ciclo de status do vídeo

**Scope:** Backend

**Capability:** Transversal — covers: Pré-cadastro automático do vídeo como rascunho ao iniciar o upload; Processamento automático do vídeo após upload (extração de duração e metadados)

**Context:** O status aparece no banco, na API e no worker. Na Fase 04, "rascunho" também será o vídeo pronto e ainda não publicado, então o modelo não pode atrapalhar essa evolução.

**Options:**

### Option A: Quatro estados em uma coluna
- `draft` → `processing` → `ready` ou `failed`. O vídeo fica em `draft` do início até a conclusão do envio.
- **Pros:** igual ao ciclo descrito no enunciado; poucas passagens para validar e testar.
- **Cons:** `draft` não diz se o envio está em andamento ou abandonado. A publicação da Fase 04 vai precisar de outra coluna.

### Option B: Estados detalhados em uma coluna
- Acrescenta `uploading` e `queued` aos quatro.
- **Pros:** mostra exatamente em que ponto o vídeo está.
- **Cons:** mais passagens para manter. `queued` repete uma informação que já está na fila e pode divergir dela.

### Option C: Duas colunas, processamento e publicação
- Uma coluna para o processamento e outra para rascunho/publicado.
- **Pros:** prepara a Fase 04.
- **Cons:** antecipa uma decisão de outra fase, sem uso agora.

**Recommendation:** **Option A (quatro estados)** — atende ao enunciado, e a Fase 04 pode acrescentar a publicação sem mudar esta coluna. Cada passagem deve conferir o estado anterior no próprio `UPDATE`, para dois processos não avançarem o mesmo vídeo.

**Decision:** A (quatro estados em uma coluna)

**Note:** Critério: o status existe para quem usa. Estar na fila não interessa ao usuário; `processing` com um indicador de andamento na tela já basta.

**Revisions:**
- 2026-12-23 — Título do rascunho: nome do arquivo sem a extensão, usado como padrão; o cliente pode mandar outro ao iniciar o envio. Rationale: o pré-cadastro continua automático, e a edição posterior é da Fase 04.

---

## TD-11: Falhas entre o banco, a fila e o worker

**Scope:** Backend

**Capability:** Transversal — covers: Serviço de processamento em segundo plano (filas); Processamento automático do vídeo após upload (extração de duração e metadados)

**Context:** Se a API gravar `processing` e cair antes de publicar o job, o vídeo fica preso. O mesmo job também pode ser entregue duas vezes. Depende de TD-01: com pg-boss (opção B), gravação e publicação cabem em uma transação, e esta decisão se reduz às tentativas.

**Options:**

### Option A: Conclusão repetível e job identificado pelo vídeo
- A API grava `processing` e publica o job com o identificador do vídeo. Se a publicação falhar, desfaz e devolve erro. Repetir a conclusão republica o job sem duplicar.
- **Pros:** sem tabela nem processo novo; o cliente se recupera repetindo a chamada.
- **Cons:** se a API cair no meio e o cliente não repetir, o vídeo fica em `processing`.

### Option B: Tabela de saída (outbox)
- O job é gravado em uma tabela na mesma transação do vídeo, e um processo separado o publica na fila.
- **Pros:** nenhum job se perde, sem depender do cliente.
- **Cons:** tabela, processo de publicação e testes a mais.

### Option C: Opção A com verificação periódica
- Além da opção A, uma tarefa agendada procura vídeos parados em `processing` e republica.
- **Pros:** recupera sozinho os casos raros.
- **Cons:** exige definir quanto tempo é "parado" e mais uma rotina para testar.

**Recommendation:** **Option A (conclusão repetível)** — cobre as falhas comuns com pouco código; o caso restante exige duas falhas seguidas. Em todas as opções: falha temporária é repetida até 3 vezes com espera crescente, arquivo inválido vai direto para `failed` com o motivo gravado, e reprocessar o mesmo vídeo não gera efeito duplicado.

**Decision:** A (conclusão repetível e job identificado pelo vídeo), com verificação na consulta de status

**Note:** A consulta de status, feita de tempos em tempos pelo cliente, também confere a fila: se o vídeo está em `processing` e o job não existe, a API o recria. O identificador do vídeo no job impede duplicação. Isso cobre a queda da API entre gravar e publicar sem a tarefa agendada da opção C. Limitação: a recuperação só ocorre quando alguém consulta o vídeo. O limite de chamadas dessa rota precisa comportar a consulta periódica (o padrão é 10 por minuto). A retomada após recarregar a página usa a listagem de partes de TD-03.

**Revisions:**
- 2026-12-23 — Vídeo em `failed` pode voltar a `processing` sem novo envio, só quando a falha foi do sistema. Falha do arquivo é definitiva, e a API recusa a nova tentativa. O tipo da falha é gravado junto do motivo. Um job já encerrado com o mesmo identificador precisa ser removido antes de criar o novo. Rationale: o arquivo está íntegro no storage, e a pessoa não deve reenviar até 10GB por uma falha nossa.

---

## TD-12: Uploads abandonados

**Scope:** Backend

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** Quem desiste no meio deixa partes ocupando espaço no storage e um rascunho no banco. Com arquivos de 10GB, isso cresce rápido.

**Options:**

### Option A: Expiração feita pelo storage
- O MinIO apaga envios incompletos após um prazo (24 horas por padrão, configurável). Em produção, uma regra equivalente do S3. Concluir um envio vencido devolve um erro claro.
- **Pros:** nenhum código de limpeza; o espaço é liberado mesmo com a aplicação parada.
- **Cons:** o rascunho continua no banco. O prazo precisa comportar conexões lentas: a 1 Mbps, 10GB levam quase 24 horas.

### Option B: Limpeza pela aplicação
- Uma tarefa agendada cancela envios antigos e atualiza ou remove o rascunho.
- **Pros:** storage e banco ficam coerentes; a regra fica no nosso código.
- **Cons:** mais uma rotina para construir, testar e monitorar.

**Recommendation:** **Option A (expiração pelo storage), com prazo de 48 horas** — resolve o que custa caro, que é o espaço. O rascunho é uma linha pequena, e a Fase 04 já prevê o gerenciamento de rascunhos.

**Decision:** B (limpeza pela aplicação, com tarefa agendada)

**Note:** Diverge da recomendação: preferiu-se manter storage e banco coerentes, com a regra no nosso código. A tarefa agendada roda no worker, usando o agendador do BullMQ (TD-01). Ela trata só vídeos em `draft` com envio incompleto há mais de 48 horas: cancela o envio no storage, o que apaga as partes, e remove o rascunho. A expiração automática do MinIO (24 horas por padrão) precisa ser configurada acima desse prazo, senão apagaria os envios antes da nossa rotina.

**Revisions:**
- 2026-12-23 — O expurgo também apaga o arquivo dos vídeos em `failed` por problema do arquivo, 48 horas depois da falha. A linha continua, com o motivo. Vídeos com falha do sistema nunca são tocados, porque podem ser processados de novo. Rationale: a falha do arquivo é definitiva, e até 10GB ficariam ocupados para sempre; o prazo permite recuperar o arquivo se o erro de avaliação for nosso.
- 2026-12-24 — As 48 horas contam da última parte recebida, e não do início do envio (sem partes, contam do início). A expiração do MinIO passou de 72 horas para 30 dias. Rationale: um envio lento, ainda ativo, era apagado. O MinIO conta sempre do início (medido), então com 72 horas ele mesmo apagaria esse envio; ele fica só como reserva.

---

## TD-13: Quem pode assistir e baixar nesta fase

**Scope:** Backend

**Capability:** Transversal — covers: URL única por vídeo, sem conflito com outros vídeos; Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** Visibilidade e publicação são da Fase 04, e a página com acesso anônimo é da Fase 05. Ainda assim, os endpoints desta fase precisam de uma regra. Enviar, concluir e cancelar são sempre só do dono. Depende de TD-08.

**Options:**

### Option A: Qualquer pessoa com o link, se o vídeo estiver pronto
- Só vídeos `ready` são entregues, sem login, para quem tem a URL única.
- **Pros:** segue o princípio do projeto de assistir sem cadastro. A URL funciona direto no navegador e no player.
- **Cons:** o dono não consegue manter o vídeo privado até a Fase 04. Exige URL que não possa ser adivinhada (TD-08, opção B).

### Option B: Somente o dono
- Assistir e baixar exigem login do dono do canal.
- **Pros:** nada fica acessível antes de existir publicação; abrir depois é mais seguro do que fechar.
- **Cons:** a URL única não serve para compartilhar nesta fase. A tag de vídeo do navegador não envia o token, o que complica a reprodução.

**Recommendation:** **Option A (quem tem o link)** — equivale ao "unlisted" que a Fase 04 vai formalizar. É a recomendação mais discutível deste documento: se a privacidade antes da publicação for prioridade, a opção B é a correta.

**Decision:** B (somente o dono)

**Note:** Diverge da recomendação: depois do upload, o dono pode notar algo que não deveria ter sido gravado, e um vídeo já acessível poderia ser baixado por terceiros antes disso. Publicar deve ser uma ação consciente, que chega na Fase 04. Até lá, assistir e baixar exigem login do dono e vídeo em `ready`.

---

## TD-14: Isolamento da fila e do storage nos testes

**Scope:** Repo-wide

**Capability:** Transversal — covers: Serviço de processamento em segundo plano (filas); Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Os testes usam fila e storage reais. Com o worker do Compose ligado, ele pode consumir os jobs publicados pelos testes e causar falhas intermitentes. Os testes também não devem apagar arquivos do desenvolvimento.

**Options:**

### Option A: Fila e bucket próprios para os testes
- O prefixo da fila e o nome do bucket vêm de variáveis de ambiente, com valores diferentes nos testes. Os testes iniciam o próprio processador.
- **Pros:** o worker ligado não interfere. O teste controla quando o job é processado.
- **Cons:** duas variáveis a mais. Não exercita o container do worker em si.

### Option B: Usar o worker do Compose nos testes
- O teste publica na fila normal e espera o worker processar.
- **Pros:** valida o caminho real, incluindo o container.
- **Cons:** a suíte falha se o worker estiver parado ou desatualizado em relação ao código. Espera e diagnóstico piores.

**Recommendation:** **Option A (fila e bucket de teste)** — deixa `npm test` previsível para quem avaliar. O container do worker é validado à parte, em um teste manual do fluxo completo.

**Decision:** A (fila e bucket próprios para os testes, com worker iniciado pelo teste)

**Note:** Os testes ligam o próprio worker, que consome só a fila de teste. A suíte continua rodando em sequência (`maxWorkers: 1`).

**Revisions:**
- 2026-12-23 — Reafirmado que os testes de storage usam o MinIO real. O guia de testes do projeto, que aceita um adaptador local, será atualizado no fechamento da fase. Rationale: links assinados e envio em partes só são validados de verdade no storage real.

---

## TD-15: Biblioteca de acesso ao storage

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** A API e o worker precisam assinar URLs, controlar o envio em partes e gravar a thumbnail. A escolha define o módulo de storage e a troca do MinIO pelo S3 em produção. Depende de TD-03 e TD-04.

**Options:**

### Option A: AWS SDK v3
- Cliente oficial do S3 (`@aws-sdk/client-s3`) e o assinador de URLs (`@aws-sdk/s3-request-presigner`). Funciona com qualquer storage compatível, informando o endereço.
- **Pros:** mesmo código no MinIO e no S3; só mudam endereço e credenciais. Mantido ativamente. Foi usado nos testes desta fase, com sucesso, no MinIO e no AIStor.
- **Cons:** API mais verbosa, com um comando por operação.

### Option B: Cliente `minio`
- Biblioteca JavaScript da própria MinIO.
- **Pros:** métodos mais diretos para tarefas comuns.
- **Cons:** última publicação em fevereiro de 2026, de uma empresa que encerrou a edição comunitária do servidor. Menos usada com o S3 em produção.

**Recommendation:** **Option A (AWS SDK v3)** — deixa o código igual em desenvolvimento e produção e não depende de mais um pacote da MinIO.

**Decision:** A (AWS SDK v3)

**Note:** Pesou a facilidade de subir em produção no S3 no futuro.

**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

---

## TD-16: Limites de uso por pessoa

**Scope:** Backend

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** O limite de chamadas atual, de 10 por minuto, foi criado para a autenticação (`phase-02-auth/TD-08`), mas vale para todas as rotas. A consulta periódica de status (TD-11) o ultrapassa: a cada 5 segundos, são 12 por minuto. Além disso, limitar chamadas não impede que uma pessoa abra vários envios de 10GB ao mesmo tempo.

**Options:**

### Option A: Limite próprio nas rotas de vídeo e máximo de envios simultâneos
- As rotas de vídeo passam a 60 chamadas por minuto, e cada pessoa pode ter no máximo 3 envios abertos. As rotas de autenticação continuam com 10.
- **Pros:** a consulta de status funciona com folga. Protege os endpoints e também o espaço do storage.
- **Cons:** a contagem de envios precisa resistir a pedidos feitos ao mesmo tempo. Um envio abandonado ocupa a vaga até ser cancelado ou expurgado.

### Option B: Só o limite de chamadas
- As rotas de vídeo passam a 60 por minuto, sem limitar envios.
- **Pros:** apenas configuração.
- **Cons:** uma pessoa pode ocupar o storage com muitos envios grandes.

### Option C: Manter 10 por minuto em tudo
- O cliente consulta o status no máximo a cada 10 segundos.
- **Pros:** nada a mudar.
- **Cons:** fica no limite; duas abas abertas já causam bloqueio.

**Recommendation:** **Option A (dois limites)** — cada um cobre um risco diferente, chamadas em excesso e espaço ocupado, sem mexer na proteção do login.

**Decision:** A (60 chamadas por minuto nas rotas de vídeo e até 3 envios simultâneos por pessoa)

**Note:** Os 3 envios contam vídeos em `draft` com envio aberto; `processing`, `ready` e `failed` não contam. Cancelar o envio ou o expurgo de TD-12 libera a vaga. Os dois valores são configuráveis.

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Tecnologia da fila | A (BullMQ com Redis) | A (BullMQ com Redis) |
| TD-02 | Repo-wide | Distribuição do MinIO no Compose | A (imagem da Chainguard) | A (imagem da Chainguard, tag `latest`) |
| TD-03 | Cross-layer | Protocolo de upload | A (multipart com URLs pré-assinadas) | A (multipart do S3 com URLs pré-assinadas) |
| TD-04 | Repo-wide | Endereço do storage nas URLs assinadas | A (dois endereços) | A (dois endereços configuráveis) |
| TD-05 | Backend | Organização de buckets e chaves | A (um bucket) | A (um bucket privado, uma pasta por vídeo, com subpastas para vídeo e thumbnail) |
| TD-06 | Repo-wide | Como o worker roda | A (mesmo código, imagem própria) | A (mesmo código, imagem própria) |
| TD-07 | Backend | Extração de metadados e thumbnail | A (ler do storage por URL) | A (ler do storage por URL) |
| TD-08 | Cross-layer | Identificador da URL única | B (código curto aleatório) | B (coluna própria, com o UUID do vídeo convertido em código de 22 caracteres) |
| TD-09 | Cross-layer | Entrega do streaming e do download | A (redirecionar para URL assinada) | A (a API autoriza e entrega uma URL assinada do storage) |
| TD-10 | Backend | Ciclo de status do vídeo | A (quatro estados) | A (quatro estados em uma coluna) |
| TD-11 | Backend | Falhas entre o banco, a fila e o worker | A (conclusão repetível) | A (conclusão repetível e job identificado pelo vídeo), com verificação na consulta de status |
| TD-12 | Backend | Uploads abandonados | A (expiração pelo storage) | B (limpeza pela aplicação, com tarefa agendada) |
| TD-13 | Backend | Quem pode assistir e baixar nesta fase | A (quem tem o link) | B (somente o dono) |
| TD-14 | Repo-wide | Isolamento da fila e do storage nos testes | A (fila e bucket de teste) | A (fila e bucket próprios para os testes, com worker iniciado pelo teste) |
| TD-15 | Backend | Biblioteca de acesso ao storage | A (AWS SDK v3) | A (AWS SDK v3) |
| TD-16 | Backend | Limites de uso por pessoa | A (dois limites) | A (60 chamadas por minuto nas rotas de vídeo e até 3 envios simultâneos por pessoa) |

---

## Fontes consultadas

- context7: `/taskforcesh/bullmq`, `/timgit/pg-boss`, `/nestjs/docs.nestjs.com`, `/websites/aws_amazon_awsjavascriptsdk_v3`, `/minio/minio`, `/tus/tus-node-server`
- [Limites do multipart no S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html) e [limite do envio único](https://docs.aws.amazon.com/AmazonS3/latest/userguide/upload-objects.html)
- [Prazo de confirmação no RabbitMQ](https://www.rabbitmq.com/docs/consumers)
- [Repositório arquivado do MinIO](https://github.com/minio/minio) e [fim do suporte, segundo a Docker](https://www.docker.com/blog/minio-end-of-life-how-to-stay-patched-and-audit-ready-with-docker-els/)
- [Instalação do MinIO AIStor em container](https://docs.min.io/aistor/installation/container/install/)
- [fluent-ffmpeg descontinuado](https://www.npmjs.com/package/fluent-ffmpeg)
- Registro do npm em 2026-12-22: versões, compatibilidade com Nest 11 e Node 25
- Teste prático em 2026-12-22, com containers temporários e um vídeo de 120MB: envio em partes, listagem de partes, `206`, assinatura por endereço, CORS, `ffprobe` e `ffmpeg` por URL
