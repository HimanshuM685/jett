# Graph Report - jett  (2026-12-20)

## Corpus Check
- Corpus is ~5,010 words - fits in a single context window. You may not need a graph.

## Summary
- 150 nodes · 219 edges · 8 communities
- Extraction: 97% EXTRACTED · 3% INFERRED · 0% AMBIGUOUS · INFERRED: 7 edges (avg confidence: 0.88)
- Token cost: 0 input · 0 output

## Community Hubs (Navigation)
- Coordinator Core
- Node Client
- Hub & Dispatch
- Deploy & Wire Protocol
- Compose Stack
- Service Config
- Request Flow & Credits
- Workspace Crates

## God Nodes (most connected - your core abstractions)
1. `chat()` - 10 edges
2. `Jett (distributed AI inference)` - 9 edges
3. `Docker deployment on Oracle Cloud VPS` - 9 edges
4. `S` - 8 edges
5. `node_ws()` - 8 edges
6. `ToNode` - 8 edges
7. `Hub` - 7 edges
8. `caddy` - 7 edges
9. `node` - 7 edges
10. `Job` - 6 edges

## Surprising Connections (you probably didn't know these)
- `Jett (distributed AI inference)` --references--> `POST /v1/chat/completions`  [EXTRACTED]
  README.md → docs/API.md
- `WS /node node protocol` --references--> `jett-node`  [EXTRACTED]
  docs/API.md → README.md
- `Adding a node (co-located or remote)` --references--> `jett-node`  [EXTRACTED]
  docs/DEPLOY.md → README.md
- `.env secrets configuration` --shares_data_with--> `Configuration environment variables`  [INFERRED]
  docs/DEPLOY.md → README.md
- `Docker deployment on Oracle Cloud VPS` --references--> `Roadmap`  [EXTRACTED]
  docs/DEPLOY.md → README.md

## Import Cycles
- None detected.

## Hyperedges (group relationships)
- **Client to node inference request path** — readme_caddy, readme_jett_coordinator, readme_jett_node, readme_llama_server [EXTRACTED 0.95]
- **Credit metering and receipt pipeline** — docs_architecture_credit_reservation, docs_architecture_routing, docs_architecture_receipts, docs_architecture_drop_guards [INFERRED 0.85]
- **Planned trust and payment features** — docs_architecture_spot_check, docs_architecture_stellar_settlement, docs_architecture_trust_tiers, docs_architecture_sharding [EXTRACTED 0.90]

## Communities (8 total, 0 thin omitted)

### Community 0 - "Coordinator Core"
Cohesion: 0.11
Nodes (17): bearer(), chat(), DEFAULT_MAX_TOKENS, handle_node(), hex(), JOB_TIMEOUT, load_credits(), main() (+9 more)

### Community 1 - "Node Client"
Cohesion: 0.11
Nodes (4): Cfg, forward(), main(), run()

### Community 2 - "Hub & Dispatch"
Cohesion: 0.12
Nodes (10): Dispatch, Hub, Node, Hello, Job, JobResult, roundtrip(), ToNode (+2 more)

### Community 3 - "Deploy & Wire Protocol"
Cohesion: 0.13
Nodes (20): WS /node node protocol, GET /pubkey, Receipt verification, Wire types (Hello, Job, ToNode, JobResult), Adding a node (co-located or remote), docker compose stack (coordinator, caddy, node profile), Open network (VCN security list + iptables), Operations runbook (+12 more)

### Community 4 - "Compose Stack"
Cohesion: 0.11
Nodes (18): depends_on, environment, image, ports, restart, volumes, JETT_DOMAIN, command (+10 more)

### Community 5 - "Service Config"
Cohesion: 0.12
Nodes (18): context, target, build, env_file, environment, expose, restart, JETT_ADDR (+10 more)

### Community 6 - "Request Flow & Credits"
Cohesion: 0.16
Nodes (12): POST /v1/chat/completions, Failure handling (retry, cancel, refund), Known gaps, Signed receipts (ed25519), Request flow (reserve, route, dispatch, settle), Least-loaded round-robin routing, Layer sharding (planned), Spot-check (planned) (+4 more)

### Community 7 - "Workspace Crates"
Cohesion: 0.67
Nodes (3): jett-coordinator, jett-node, jett-proto

## Knowledge Gaps
- **15 isolated node(s):** `jett-coordinator`, `jett-node`, `Cancel`, `llama-server (llama.cpp)`, `Merlin lineage (split-layer edge pipeline)` (+10 more)
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 64 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `services` connect `Compose Stack` to `Service Config`?**
  _High betweenness centrality (0.044) - this node is a cross-community bridge._
- **What connects `jett-coordinator`, `jett-node`, `Cancel` to the rest of the system?**
  _15 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `Coordinator Core` be split into smaller, more focused modules?**
  _Cohesion score 0.10873440285204991 - nodes in this community are weakly interconnected._
- **Why does `ToNode` connect `Hub & Dispatch` to `Coordinator Core`, `Node Client`?**
  _High betweenness centrality (0.033) - this node is a cross-community bridge._
- **Should `Node Client` be split into smaller, more focused modules?**
  _Cohesion score 0.11428571428571428 - nodes in this community are weakly interconnected._
- **Why does `Jett (distributed AI inference)` connect `Deploy & Wire Protocol` to `Request Flow & Credits`?**
  _High betweenness centrality (0.027) - this node is a cross-community bridge._
- **Should `Hub & Dispatch` be split into smaller, more focused modules?**
  _Cohesion score 0.12380952380952381 - nodes in this community are weakly interconnected._