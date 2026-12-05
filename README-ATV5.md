# Cinebridge — ATV V

## O que foi adicionado

```
                       ┌──────────────── cinebridge-net ────────────────────────────────────────┐
 cliente ─HTTP─► cinebridge-api ──RabbitMQ──► profissionais / projetos / notificacoes (+ 3 bancos)
                  │ /metrics (prom-client)   logs JSON (pino) → stdout     spans OTLP/HTTP
                  ▼                              ▼                            ▼
             Prometheus ◄── dns_sd ──┐        Alloy ──► Loki             Jaeger (Badger, volume)
                  ▲                  │                    ▲                    ▲
                  │  PromQL          │                    └────── Grafana ─────┘  (3 dashboards)
          cinebridge-governanca ─────┴─► RabbitMQ (exchange cinebridge.governanca) ─► serviços
                  └─► API do Docker (/var/run/docker.sock): inicia/encerra réplicas
```

| Etapa | Onde |
|---|---|
| 1. Instrumentação | `src/observabilidade/` (API) e `services/*/src/observabilidade/` (mesmo núcleo `nucleo.ts` + `tracing.ts`) |
| 2. Stack | `docker-compose.yml` + `observabilidade/` (Prometheus, Grafana, Loki, Alloy, Jaeger) |
| 3. Dashboards | `observabilidade/grafana/dashboards/*.json` (provisionados automaticamente) |
| 4. Governança | `services/governanca/` (`cinebridge-governanca`) |

### Instrumentação
- **Métricas** (`GET /metrics`, formato Prometheus, `prom-client`): `http_requests_total`, `http_request_duration_seconds`,
  `http_request_size_bytes`/`http_response_size_bytes`, métricas padrão do Node (CPU, memória, heap, event loop) e métricas de domínio:
  - API: `cinebridge_recomendacao_duracao_segundos{algoritmo}`, `cinebridge_recomendacoes_total`, `cinebridge_cache_acessos_total{resultado}`, cobertura de papéis e nota média (proxies de qualidade), gauges `cinebridge_config_*`.
  - Profissionais: `cinebridge_profissionais_total`, `cinebridge_profissionais_por_especialidade`.
  - Projetos: `cinebridge_projetos_ativos{genero}`, `cinebridge_receita_potencial_reais`, `cinebridge_convites_total`, `cinebridge_formacao_equipe_segundos`.
  - Notificações: `cinebridge_notificacoes_total{canal,resultado}` (taxa de entrega por canal).
- **Logs** (pino → stdout, JSON): `timestamp`, `level`, `servico`, `correlationId`, `mensagem` (+ `traceId`/`spanId` quando há span).
- **Tracing** (OpenTelemetry): spans SERVER nas rotas HTTP, PRODUCER/CONSUMER nas filas. O `traceparent` e o `x-correlation-id`
  viajam nos cabeçalhos HTTP e nos *headers* das mensagens AMQP, então uma requisição aparece inteira no Jaeger
  (api → profissionais → projetos → notificacoes).

### Governança (`cinebridge-governanca`)
Consulta o Prometheus a cada 15 s e publica o **estado desejado** no exchange `cinebridge.governanca` (chaves `config.cinebridge-api`
e `config.todos`). Cada instância de cada serviço tem uma fila exclusiva ligada a essas chaves; o estado é reenviado a cada 30 s
(com versão estável), então réplicas novas e serviços reiniciados convergem sozinhos. O estado e a auditoria ficam no volume `governanca-data`.

| Ação | Regra (padrão do enunciado) | Efeito |
|---|---|---|
| Estratégia | latência média do recomendador principal > 2 s por > 5 min | API passa a usar `RegrasOrcamento`; volta ao principal após 10 min para "sondar" |
| Cache | acerto < 30 % → TTL e tamanho ×2; acerto > 80 % → TTL ÷2 | só com ≥ 20 consultas na janela de 5 min e 5 min entre ajustes |
| Escalonamento | CPU média > 70 % por 10 min → +1 réplica (máx. 3 instâncias); < 30 % por 10 min → −1 réplica extra | via API do Docker, na rede `cinebridge-net`, com alias = nome do serviço (o Prometheus descobre por DNS) |
| Volume | volumes do Loki+Jaeger > 1 GiB ou crescimento > 200 MB/h | amostragem de traces ÷2 (piso 10 %) e logs em `warn`; restaura abaixo de 50 % do limite |

Toda decisão é gravada na auditoria: log `[AUDITORIA]` no stdout (vai ao Loki, vira anotação nos dashboards), arquivo
`auditoria.jsonl` e `GET http://localhost:3004/auditoria`. Estado atual: `GET :3004/estado`.

A **rotação física** é estática: `json-file` com `max-size: 10m`/`max-file: 3` em todos os containers, retenção de 7 dias no Loki
(compactor) e TTL de 72 h no Jaeger (Badger). A governança cuida da parte dinâmica (item "Volume" acima).

## Como executar

Requisitos: Docker Desktop (Windows 10+) ou Docker Engine + Compose (Ubuntu 24.04+ e derivadas).

```bash
docker compose up -d --build
docker compose ps           
node scripts/carga.mjs 200 5 
```

| Interface | URL |
|---|---|
| Grafana (admin / cinebridge) | http://localhost:3005 → pasta **Cinebridge** |
| Prometheus | http://localhost:9090 (Status → Targets) |
| Jaeger | http://localhost:16686 |
| Governança | http://localhost:3004/estado · `/auditoria` · `/metrics` |
| RabbitMQ | http://localhost:15672 (guest / guest) |

Convite de profissional (alimenta aceitação e tempo de formação):
```bash
curl -X POST http://localhost:3002/projetos/proj-demo/convites/prof-001 -H "Content-Type: application/json" -d '{"aceito": true}'
```
### Testes
```bash
npm install && npm test                   
cd services/governanca && npm install && npm test        