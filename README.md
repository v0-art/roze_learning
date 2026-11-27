# Rozephyr Learning

**[Русская документация (README.ru.md)](./README.ru.md)** · **[Plain-Text Reference (README.txt)](./README.txt)**

**Rozephyr Learning** is an interactive educational platform for computer science, telecommunications, and cybersecurity built around deterministic curriculum progression, an interactive multi-level knowledge graph, immutable PostgreSQL storage, and schema-validated ZIP workflows for external AI-assisted study sessions.

---

## Key Capabilities

- **Structured Curriculum & Trajectory Control**
  - Ordered module, topic, lesson, remedial, control work, and exam progression (`M01–M18` architecture).
  - Deterministic access rules, ticket-based assessments, and mentor progression overrides with audit trails.
- **Three-Archive V3 Contract Pipeline (`contracts/rozephyr-v1/`)**
  - **Content ZIP (`1.0` / `1.1`)** — versioned educational packages (course, module, topic, or individual lesson/assessment) validated against JSON Schema (`Ajv 2020-12`) with content-addressed SHA-256 deduplication.
  - **Session ZIP (`1.1`)** — personalized study archive (`START_HERE.md`, `regulation.md`, `activity.md`, `context.json`, `report.schema.json`, lesson blocks, and assigned exam/control ticket) downloaded by the student for an external AI tutor session without embedding an LLM inside the platform.
  - **Result ZIP / JSON (`1.0` / `1.1`)** — schema-verified session outcome imported back by the student, recording scores, homework assignments, student homework submissions, mandatory knowledge-gap rechecks, and mentor notifications.
- **Interactive Mentor V3 Workspace**
  - Full navigable curriculum tree across modules, topics, lessons, control works, and exams.
  - Two-step `Content ZIP` upload (`preview` diff summary → explicit confirmation & atomic publication).
  - Scoped `Content ZIP` export at course, module, topic, or single-item granularity, plus read-only student-equivalent `Session ZIP` generation (including selectable assessment tickets) without polluting student session tables.
  - Safe curriculum plan editing (reordering modules and items, toggling required/optional items, including/excluding lessons, topics, and modules) while preserving 100% of historical student reports.
- **Multi-Level Knowledge Graph**
  - Interactive visual map connecting disciplines, topics, and skills (`prerequisite`, `application`, `complementary`, `capstone-integration`).
- **Hardened PostgreSQL 17 & Zero-Data-Loss CD**
  - Dedicated least-privilege runtime role (`roze_app`) with `DELETE` revoked across all tables and `UPDATE` revoked on immutable tables (`v3_content_revisions`, `v3_sessions`, `v3_reports`, `v3_homework_submissions`, `v3_homework_reviews`, `v3_mentor_decisions`).
  - Automated GitHub Actions deployment (`.github/workflows/deploy.yml`) with Caddy `503` write shield, connection draining, restore-verified pre-migration backups (`pg_restore` + full row-by-row SHA-256 table invariants), automatic pre-write rollback, and post-write data protection.

---

## Tech Stack

- **Frontend:** React 19, TypeScript, Tailwind CSS 4, Vite 8, Motion, Lucide Icons
- **Backend:** Node.js 24, Express 4, PostgreSQL 17 (`pg`), `scrypt` password hashing, `svg-captcha`, CSRF `Origin` enforcement
- **Contracts & Archives:** JSON Schema Draft 2020-12 (`ajv`), `jszip`
- **Testing:** Node.js test runner (`node:test`), isolated PostgreSQL 17 integration suites, Playwright Chromium E2E suites
- **Infrastructure:** Docker Compose, Caddy 2 (automatic TLS), GitHub Actions CD, systemd backup timers

---

## Repository Structure

```text
.
├── .github/workflows/deploy.yml   # CI verification, Docker image build, and SSH CD pipeline
├── contracts/rozephyr-v1/         # Normative V3 regulations, specs, JSON Schemas (1.0 & 1.1), examples
├── data/                          # Seed fixtures and baseline module graph JSON
├── db/                            # Ordered SQL migrations (001–028)
├── docs/                          # Architecture, PostgreSQL design, VPS Docker, and release runbooks
├── ops/                           # Production VPS backup, deploy receiver, and maintenance scripts
├── public/                        # Static assets and portraits
├── scripts/                       # Database setup, migration, permission, and server entrypoints
├── src/
│   ├── components/                # Shared visual and graph UI components
│   ├── core/                      # Pure domain logic, sequence rules, graph routing, and unit tests
│   ├── server/                    # Express routers, auth, migrations, runtime role ACLs, V3 repositories
│   └── views/                     # Student, Mentor, Knowledge Map, and Platform Admin views
├── tests/                         # Unit, PostgreSQL 17 integration, ops rehearsal, and Playwright E2E tests
├── Caddyfile                      # Reverse proxy configuration
├── compose.yaml                   # Local PostgreSQL 17 Compose stack
├── compose.vps.yaml               # Production VPS Compose stack (Caddy + App + Migrate + PostgreSQL 17)
└── Dockerfile                     # Multi-stage Node 24 production container build
```

---

## Environment Files & Security

Real `.env` files are **strictly gitignored** (`.gitignore` blocks `.env` and `.env.*`). Only sanitized templates are tracked in Git:

- [`.env.example`](./.env.example) — template for local development variables.
- [`.env.vps.example`](./.env.vps.example) — template for production `/opt/rozephyr/app/.env.vps` (`SITE_ADDRESS`, `POSTGRES_PASSWORD`, `APP_DB_PASSWORD`, `INITIAL_ADMIN_PASSWORD`, `COOKIE_SECURE`).

Never commit real database passwords, session secrets, SSH keys, or student data dumps.

---

## Local Development

### Prerequisites
- **Node.js 24+** and **npm**
- **Docker** (for local PostgreSQL 17)

### Quick Start (PostgreSQL Relational Mode)

1. Install dependencies:
   ```bash
   npm ci
   ```
2. Start local PostgreSQL 17 (`compose.yaml` exposes `127.0.0.1:55432`) and prepare `.env.postgres` / `.env.relational` (see [docs/POSTGRES_RELATIONAL_DESIGN.md](./docs/POSTGRES_RELATIONAL_DESIGN.md)):
   ```bash
   docker compose up -d
   npm run db:migrate
   npm run db:relational:permissions
   ```
3. Build frontend assets and start the server:
   ```bash
   npm run build
   npm run dev
   ```

---

## Verification & Testing

```bash
# TypeScript strict type-checking
npm run lint

# Prepare isolated legacy fixture & run core domain/acceptance tests
npm run data:init
npm test

# V3 contract, curriculum sequence, and PostgreSQL V3 integration suites
npm run test:v3

# Full PostgreSQL relational schema, ACL, auth, and migration suites
npm run test:postgres

# Playwright Chromium end-to-end browser suites (Student & Mentor workflows)
npm run test:v3:e2e
npm run test:e2e:relational

# Production frontend bundle build
npm run build
```

---

## Production Deployment & Operations

Pushes to `main` automatically run `.github/workflows/deploy.yml`:
1. **`verify` job:** runs `npm ci`, `npm run lint`, `npm test`, V3 contract/sequence/backup/deploy-receive tests, and `npm run build`.
2. **`deploy` job:** builds `rozephyr-cd:<SHA>` on GitHub Actions, streams the Docker image over SSH (`load <SHA>`), and triggers `/opt/rozephyr/ops/deploy-receive.sh` (`deploy <SHA>`).

Detailed operational procedures:
- [docs/PRODUCTION_RELEASE_RUNBOOK.md](./docs/PRODUCTION_RELEASE_RUNBOOK.md) — release checklist, write-shielded deployment, backup verification, Case A rollback, and Case B post-write incident freeze.
- [docs/VPS_DOCKER.md](./docs/VPS_DOCKER.md) — initial VPS bootstrap, Caddy TLS, SSH forced-command setup, and systemd backup timers.
- [docs/POSTGRES_RELATIONAL_DESIGN.md](./docs/POSTGRES_RELATIONAL_DESIGN.md) — relational schema and runtime role privilege isolation.
- [docs/LEARNING_WORKFLOW.md](./docs/LEARNING_WORKFLOW.md) — end-to-end educational workflow.
