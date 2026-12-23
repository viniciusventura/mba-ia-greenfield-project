---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-23T11:06:27-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-23T11:06:26-03:00"
issues:
  - id: IC-1
    status: resolved
    summary: "Guia de testes aceita storage local; TD-14 exige storage real"
    resolved_by: phase-03-videos/TD-14
  - id: AMB-1
    status: resolved
    summary: "Formatos de vídeo aceitos não estão definidos"
    resolved_by: phase-03-videos/TD-07
  - id: AMB-2
    status: resolved
    summary: "Origem do título no pré-cadastro do rascunho não definida"
    resolved_by: phase-03-videos/TD-10
  - id: AMB-3
    status: resolved
    summary: "O que o dono pode fazer com um vídeo em failed não está definido"
    resolved_by: phase-03-videos/TD-11
  - id: MD-1
    status: resolved
    summary: "Cliente S3 e bibliotecas novas não estão fixados em nenhuma TD"
    resolved_by: phase-03-videos/TD-15
  - id: ICC-1
    status: resolved
    summary: "Consulta periódica (TD-11) estoura o limite de chamadas herdado"
    resolved_by: phase-03-videos/TD-16
advisories: []
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._ Todas as TDs citam capacidades presentes no escopo, e nenhuma tem `Scope: Frontend`.

### Ambiguities

_None._ Formatos aceitos, título do rascunho e destino do vídeo em `failed` estão definidos.

### Missing Decisions

_None._ As 9 capacidades têm ao menos uma TD decidida. O formato de erro HTTP vem de `phase-02-auth/TD-07`.

### Dependency Gaps

_None._ Usuário, canal, autenticação e banco vêm das Fases 01 e 02.

### Inherited Constraint Conflicts

_None._ `phase-03-videos/TD-16` dá limite próprio às rotas de vídeo e preserva o de `phase-02-auth/TD-08` nas de autenticação.

### Unresolved Open Questions

_None._ As 16 TDs estão decididas.

### UI Coverage Gaps

_None._ Fase sem escopo de interface.

## Resolved Issues

- **IC-1** _(resolved_by phase-03-videos/TD-14)_ — Guia de testes aceita storage local; TD-14 exige storage real. Testes de storage usam o MinIO real. Revisão registrada na TD-14; o guia é atualizado no fechamento.
- **AMB-1** _(resolved_by phase-03-videos/TD-07)_ — Formatos de vídeo aceitos não estão definidos. Só MP4 e WebM, conferidos pelo conteúdo. Revisão registrada na TD-07.
- **AMB-2** _(resolved_by phase-03-videos/TD-10)_ — Origem do título no pré-cadastro do rascunho não definida. Nome do arquivo sem a extensão, com opção de informar outro ao iniciar. Revisão registrada na TD-10.
- **AMB-3** _(resolved_by phase-03-videos/TD-11)_ — O que o dono pode fazer com um vídeo em failed não está definido. Pode reprocessar sem novo envio quando a falha foi do sistema. Revisão registrada na TD-11.
- **MD-1** _(resolved_by phase-03-videos/TD-15)_ — Cliente S3 e bibliotecas novas não estão fixados em nenhuma TD. AWS SDK v3, em TD nova. Campo `Libraries` preenchido também nas TD-01 e TD-03.
- **ICC-1** _(resolved_by phase-03-videos/TD-16)_ — Consulta periódica (TD-11) estoura o limite de chamadas herdado. 60 chamadas por minuto nas rotas de vídeo e até 3 envios simultâneos por pessoa, em TD nova. As rotas de autenticação não mudam.
