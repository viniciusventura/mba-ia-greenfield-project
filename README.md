# StreamTube — Plataforma de Compartilhamento de Vídeos

Projeto da disciplina **Desenvolvimento de Aplicações de IA** do MBA de Engenharia de Software com IA da [Full Cycle](https://fullcycle.com.br).

Este é um projeto greenfield desenvolvido para demonstrar como construir uma aplicação do zero utilizando IA de forma adequada no processo de desenvolvimento.

## Professor

<a href="https://github.com/argentinaluiz">
    <img src="https://avatars.githubusercontent.com/u/4926329?v=4?s=100" width="100px;" alt=""/>
    <br />
    <sub>
        <b>Luiz Carlos</b>
    </sub>
</a>

---

## Quadro Branco

- [Quadro Branco](./whiteboard.svg)

---

## 🎨 Design System (Figma)

- [FC Tube.fig](./FC%20Tube.fig) — arquivo-fonte do **design system** do projeto no Figma.
- [FC Tube sem padrão.fig](./FC%20Tube%20sem%20padr%C3%A3o.fig) — arquivo-fonte puro, sem tokens, cores, tipografia e espaçamento.

Contém os fundamentos visuais do StreamTube — tokens (cores, tipografia, espaçamento, raios), componentes e as telas da plataforma. É a referência de design para a implementação do frontend: os componentes em `next-frontend/components/ui` (shadcn) e os tokens em `next-frontend/app/globals.css` derivam deste arquivo. Abra-o no Figma (`Arquivo → Importar`) para consultar especificações e estados visuais.

---

## 📋 Pré-requisitos

- Docker e Docker Compose 2.24 ou mais novo (`docker compose version`)
- Node.js no host: v20+ para o script de envio de vídeo, v25+ para os testes E2E do Playwright
- npm
- Portas livres: 3000 (API), 3001 (frontend), 5432 (PostgreSQL), 8025 e 1025 (Mailpit), 9000 e 9001 (MinIO)

## 🏗️ Arquitetura

O projeto é um monorepo baseado em containers Docker. Cada subprojeto sobe sua própria stack via `docker compose`.

- **Frontend** (Next.js 16, App Router + React Server Components) — interface da plataforma. Segue o **modelo BFF**: o navegador nunca chama a API NestJS diretamente; todo tráfego passa por Route Handlers same-origin em `app/api/**`, que fazem proxy server-side para a API.
- **API** (NestJS 11) — regras de negócio, autenticação (JWT + refresh token rotation), envio de e-mails e acesso ao banco.
- **Database** (PostgreSQL 17) — usuários, canais, vídeos e tokens de autenticação.
- **Email Service** (Mailpit) — captura os e-mails transacionais (confirmação de conta e recuperação de senha) em uma UI local.
- **Video Worker** (NestJS + FFmpeg) — container próprio que processa os vídeos: lê duração, resolução e codecs, e gera a thumbnail. Também apaga envios abandonados.
- **Object Storage** (S3/MinIO) — guarda os vídeos e as thumbnails. O cliente envia e assiste **direto** daqui, sem passar pela API.
- **Message Queue** (BullMQ + Redis 8) — só a lista de tarefas do worker; o vídeo nunca passa por ela.

O diagrama de arquitetura completo (C4) está em `docs/diagrams/software-arch.mermaid`.

## 🚀 Como rodar

Os dois subprojetos têm stacks Docker **separadas**. Suba primeiro o backend, rode as migrations e depois o frontend.

### 1. Backend (API, worker, PostgreSQL, MinIO, Redis e Mailpit)

```bash
cd nestjs-project

# Configuração local (os valores do exemplo já funcionam, sem cadastro nem licença)
cp .env.example .env

# Sobe todos os serviços. Na primeira vez, monta as imagens da API e do worker
docker compose up -d

# Instala dependências (apenas na primeira vez)
docker compose exec nestjs-api npm install

# Cria o schema do banco (obrigatório — synchronize está desabilitado)
docker compose exec nestjs-api npm run migration:run

# Sobe o servidor de desenvolvimento em watch mode
docker compose exec -d nestjs-api npm run start:dev
```

**A primeira vez demora, principalmente no Windows.** Medido em um clone novo: 5 minutos para montar as imagens, 6 no `npm install` e 5 até a API responder. Ela está pronta quando este comando mostra `Hello World!`:

```bash
curl http://localhost:3000
```

Para reiniciar a API: `docker compose restart nestjs-api` e, de novo, o comando `start:dev`.

Serviços disponíveis:

| Serviço | URL / Porta |
|---------|-------------|
| API NestJS | http://localhost:3000 |
| PostgreSQL | `localhost:5432` (db/user/senha: `streamtube`) |
| MinIO (painel) | http://localhost:9001 (usuário/senha: `streamtube`) |
| MinIO (arquivos) | http://127.0.0.1:9000 |
| Mailpit (UI de e-mails) | http://localhost:8025 |
| Swagger (opcional) | http://localhost:3000/api/docs — habilite com `SWAGGER_ENABLED=true` no `.env` e reinicie a API |

O Redis e o worker não abrem portas no host. Para acompanhar o worker: `docker compose logs -f worker`.

#### Enviar um vídeo

Com a API no ar, crie uma conta. Em Bash:

```bash
curl -X POST http://localhost:3000/auth/register -H "Content-Type: application/json" -d '{"email":"user@example.com","password":"password123"}'
```

Ou no PowerShell:

```powershell
Invoke-RestMethod -Method Post http://localhost:3000/auth/register -ContentType application/json -Body '{"email":"user@example.com","password":"password123"}'
```

Abra o e-mail em http://localhost:8025 e clique no link de confirmação (abre uma página em branco: é o esperado, a conta já está confirmada). Depois, na pasta `nestjs-project` e **no host** (não no container), envie um MP4 ou WebM de até 10 GB:

```bash
node scripts/upload-video.mjs caminho/do/video.mp4
```

O script faz o papel do navegador: envia as partes, acompanha até `ready` e mostra os links para assistir, baixar e ver a thumbnail. Se for interrompido, rode o mesmo comando: ele envia só o que faltava ou, se o arquivo já chegou, mostra o resultado sem reenviar. Para usar outra conta, defina `STREAMTUBE_EMAIL` e `STREAMTUBE_PASSWORD`.

Sem um vídeo à mão? O container da API tem o FFmpeg e gera um de 10 segundos:

```bash
docker compose exec nestjs-api ffmpeg -f lavfi -i testsrc=s=1280x720:d=10 -c:v libx264 -pix_fmt yuv420p exemplo.mp4
```

As chamadas uma a uma estão em `nestjs-project/api.http` (extensão REST Client do VS Code).

#### Bom saber

- **Mudou o código do worker?** Ele roda de dentro da imagem: `docker compose up -d --build worker`.
- **Imagem do MinIO:** a antiga `minio/minio` saiu do ar, e a oficial nova (AIStor) recusa as operações sem uma licença individual. Usamos `cgr.dev/chainguard/minio:latest`, que sobe sem cadastro. Versão testada: `RELEASE.2026-12-21T00-09-29Z` (`sha256:bfa661bc333439608b9b8c84e97db9c9129345c03f200de971f75ab80f97f01b`).
- **Por que `127.0.0.1:9000` e não `localhost:9000`:** no Docker Desktop para Windows, reiniciar o MinIO durante um envio pode travar o `localhost` dessa porta (o lado IPv6). O endereço que vai nos links é o `STORAGE_PUBLIC_ENDPOINT` do `.env`.
- **Os testes limpam o banco de desenvolvimento:** contas e vídeos criados à mão somem depois de `npm test` ou `npm run test:e2e`. Fila e storage dos testes são separados.
- **No Linux:** os containers usam o usuário de ID 1000. Se o seu for outro (`id -u`), o `npm install` pode falhar por falta de permissão na pasta.

### 2. Frontend (Next.js)

```bash
cd next-frontend

# Crie o .env.local com duas variáveis:
# API_URL=http://host.docker.internal:3000 (o backend)
# SESSION_PASSWORD=<pelo menos 32 caracteres> (protege a sessão, iron-session)

docker compose up -d
docker compose exec next-frontend npm install        # apenas na primeira vez
docker compose exec -d next-frontend npm run dev
```

A aplicação ficará disponível em **http://localhost:3001**.

> As stacks são separadas, então o frontend acessa o backend via `host.docker.internal:3000` (configurado em `next-frontend/.env.local` e no `extra_hosts` do compose).

## 🧪 Testes

### Backend (Jest)

```bash
cd nestjs-project
docker compose exec nestjs-api npm test               # unitários + integração
docker compose exec nestjs-api npm run test:e2e       # end-to-end (HTTP via supertest)
docker compose exec nestjs-api npm run test:cov       # cobertura
```

Sufixos: `*.spec.ts` (unitário), `*.integration-spec.ts` (integração com banco, MinIO, Redis e FFmpeg reais), `*.e2e-spec.ts` (end-to-end). Todos rodam em sequência (`maxWorkers: 1`), porque dividem o mesmo banco: não rode as duas suítes ao mesmo tempo. No Windows, em um clone novo, levam cerca de 6 e 3 minutos.

### Frontend (Vitest + Playwright)

```bash
cd next-frontend
docker compose exec next-frontend npm test            # unitários + integração (Vitest + MSW)
npx playwright test                                   # end-to-end (no host, com dev server em MSW_ENABLED=true)
```

Sufixos: `*.test.ts(x)` (unitário), `*.integration.test.ts(x)` (Route Handlers com MSW), `*.e2e-spec.ts` (Playwright). MSW intercepta as chamadas à API NestJS — os testes nunca batem no backend real.

## ✅ Funcionalidades implementadas

**Fase 01 — Configuração base** e **Fase 02 — Autenticação** estão concluídas (backend + frontend). A **Fase 03 — Upload e Processamento de Vídeos** está concluída no backend.

### Autenticação (Fase 02)

Fluxo completo de **cadastro → confirmação por e-mail → login → recuperação de senha**, com canal criado automaticamente para cada usuário (a partir do prefixo do e-mail).

Endpoints da API (`nestjs-project`):

| Método & Rota | Descrição |
|---------------|-----------|
| `POST /auth/register` | Cadastro de usuário (cria usuário + canal) |
| `GET /auth/confirm-email?token=` | Confirmação de conta via link do e-mail |
| `POST /auth/resend-confirmation` | Reenvio do e-mail de confirmação |
| `POST /auth/login` | Login (retorna access + refresh token) |
| `POST /auth/refresh` | Rotação de refresh token (com family + grace period) |
| `POST /auth/logout` | Revoga os refresh tokens da sessão |
| `POST /auth/forgot-password` | Solicita e-mail de recuperação de senha |
| `POST /auth/reset-password` | Redefine a senha via token |
| `GET /auth/me` | Dados do usuário autenticado (protegido por JWT) |

Telas e Route Handlers BFF (`next-frontend`):

- `/(auth)/signup`, `/(auth)/login`, `/(auth)/forgot-password` — formulários com React Hook Form + Zod e validação inline.
- `app/api/auth/{signup,login,logout,forgot-password}` — proxy same-origin para a API.

Segurança: senhas com **Argon2**, **JWT** com `JwtAuthGuard` global (opt-out via `@Public()`), **rotação de refresh token** com detecção de reuso, **rate limiting** (`ThrottlerGuard`) nos endpoints de auth, e sessão no navegador via **iron-session** (cookies HTTP-only).

### Vídeos (Fase 03, backend)

Um arquivo de até 10 GB não passa pela API. Ela calcula as partes e assina um link para cada uma; o cliente envia direto ao storage:

```mermaid
sequenceDiagram
    participant C as Cliente
    participant A as API
    participant S as MinIO
    participant F as Fila (Redis)
    participant W as Worker
    C->>A: POST /videos (nome, tamanho, tipo)
    A-->>C: rascunho, tamanho e quantidade de partes
    C->>A: POST /videos/{publicName}/upload/part-urls
    A-->>C: um link assinado por parte
    C->>S: PUT de cada parte (64 MiB)
    C->>A: POST /videos/{publicName}/upload/complete
    A->>S: confere o tamanho das partes e as junta
    A->>F: cria a tarefa
    A-->>C: processing
    F->>W: entrega a tarefa
    W->>S: lê só os trechos necessários e grava a thumbnail
    W->>W: grava os dados no banco (ready ou failed)
    C->>A: GET /videos/{publicName} (até ready)
    C->>A: GET /videos/{publicName}/stream-url
    C->>S: assiste por trechos (Range)
```

| Método & Rota | Descrição |
|---------------|-----------|
| `POST /videos` | Inicia o envio e cria o vídeo como rascunho |
| `POST /videos/:publicName/upload/part-urls` | Links para enviar as partes (até 100 por chamada) |
| `GET /videos/:publicName/upload` | Partes que já chegaram, para retomar |
| `POST /videos/:publicName/upload/complete` | Confere e junta as partes, e inicia o processamento |
| `DELETE /videos/:publicName/upload` | Cancela o envio |
| `GET /videos/:publicName` | Dados e status do vídeo |
| `POST /videos/:publicName/retry` | Processa de novo após uma falha do sistema, sem reenviar |
| `GET /videos/:publicName/stream-url` | Link para assistir, com avanço e retrocesso |
| `GET /videos/:publicName/download-url` | Link para baixar, com o nome original |

Regras principais:

- **Status:** `draft` → `processing` → `ready` ou `failed`. A falha diz o motivo e se vale tentar de novo.
- **Formatos:** MP4 e WebM, com vídeo em H.264, H.265, VP8, VP9 ou AV1.
- **Limites:** 10 GB por vídeo, 3 envios abertos por usuário e 60 chamadas por minuto em cada rota.
- **Acesso:** só o dono consulta, assiste e baixa. Os links de assistir e baixar valem 48 horas.
- **Limpeza:** de hora em hora, o worker apaga os envios parados há mais de 48 horas, contadas da última parte recebida, e o arquivo dos vídeos recusados há mais de 48 horas.

As 16 decisões, com as opções comparadas, estão em `docs/decisions/technical-decisions-phase-03-videos.md`.

## 🛠️ Estrutura do Projeto

```
green-field-ia-project/
├── docs/
│   ├── project-plan.md                  # Planejamento geral do projeto
│   ├── phases/                          # Planos e implementação por fase
│   │   ├── phase-01-configuracao-base/
│   │   ├── phase-02-auth/               # Auth (backend)
│   │   ├── phase-02-auth-frontend/      # Auth (frontend)
│   │   └── phase-03-videos/             # Vídeos (backend)
│   ├── decisions/                       # Decisões técnicas, com as opções comparadas
│   └── diagrams/
│       └── software-arch.mermaid        # Diagrama de arquitetura (C4)
├── nestjs-project/                      # Backend API (NestJS 11)
│   ├── src/
│   │   ├── auth/                        # Cadastro, login, JWT, refresh, reset de senha
│   │   ├── users/                       # Entidade e serviço de usuários
│   │   ├── channels/                    # Canal 1:1 por usuário (nickname do e-mail)
│   │   ├── videos/                      # Envio, consulta, processamento e limpeza de vídeos
│   │   ├── storage/                     # Acesso ao MinIO/S3 (links assinados)
│   │   ├── queue/                       # Filas do BullMQ
│   │   ├── media/                       # FFmpeg: dados do vídeo e thumbnail
│   │   ├── worker.ts                    # Entrada do container do worker
│   │   ├── mail/                        # Envio de e-mails (templates Handlebars)
│   │   ├── common/                      # Filtros, pipes e exceptions de domínio
│   │   ├── config/                      # Configs namespaced (Joi)
│   │   └── database/                    # data-source, migrations e seeds
│   ├── test/                            # Testes e2e
│   ├── scripts/upload-video.mjs         # Envia um vídeo como o navegador faria
│   ├── api.http                         # Chamadas da API (REST Client)
│   ├── compose.yaml                     # Docker Compose (todos os serviços do backend)
│   ├── Dockerfile.dev                   # Container da API
│   └── Dockerfile.worker                # Imagem do worker
├── next-frontend/                       # Frontend (Next.js 16, App Router)
│   ├── app/                             # Rotas, layouts, páginas e Route Handlers BFF
│   ├── components/                      # Componentes de auth, UI (shadcn) e ícones
│   ├── lib/                             # env, api (openapi-fetch), auth/session
│   ├── mocks/                           # MSW (handlers + server)
│   ├── tests/                           # E2E (Playwright)
│   ├── compose.yaml                     # Docker Compose (dev server)
│   └── Dockerfile.dev
├── CLAUDE.md                            # Instruções para IA
├── FC Tube.fig                          # Design system do projeto (Figma)
├── whiteboard.svg                       # Quadro branco do projeto
└── README.md
```

## 📚 Fases do Projeto

| Fase | Descrição | Status |
|------|-----------|--------|
| **01** | Configuração Base do Projeto | ✅ Concluída |
| **02** | Cadastro, Login e Gerenciamento de Conta | ✅ Concluída |
| **03** | Upload e Processamento de Vídeos | ✅ Concluída (backend) |
| **04** | Gerenciamento de Vídeos e Canal | ⏳ Planejada |
| **05** | Página de Visualização do Vídeo | ⏳ Planejada |
| **06** | Interações Sociais (Likes, Comentários, Inscrições) | ⏳ Planejada |
| **07** | Página Inicial, Busca e Finalização | ⏳ Planejada |

Detalhes completos em `docs/project-plan.md`.

## 📖 Stack Tecnológica

| Camada | Tecnologia |
|--------|------------|
| Frontend | Next.js 16, React 19, TypeScript, Tailwind CSS 4, shadcn/ui, React Hook Form + Zod, iron-session, openapi-fetch |
| Backend | NestJS 11, TypeScript, TypeORM, JWT, Argon2, Mailer (Handlebars), BullMQ, AWS SDK v3 |
| Vídeo | FFmpeg, MinIO (S3), Redis 8 |
| Banco de Dados | PostgreSQL 17 |
| E-mail (dev) | Mailpit |
| Containerização | Docker, Docker Compose |
| Testes | Jest, Supertest (backend); Vitest, MSW, Playwright (frontend) |
| Qualidade | ESLint, Prettier |
