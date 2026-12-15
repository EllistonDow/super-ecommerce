# Super Ecommerce `v0.4.2` — Complete English Architecture & README Diagrams Release Notes

## Overview

`v0.4.2` brings the repository's English documentation and architectural diagrams fully up to date with the `v0.4.x` implementation.

## What's Changed

1. **Upgraded English `README.md`**:
   - Added a GitHub-renderable **Mermaid System Architecture** diagram covering Client & Edge Consumers, the Dual-Protocol API & Production Runtime (`apps/api`), TypeScript Domain Packages, the Rust Deterministic Kernel (`N-API` + `WASM`), and the PostgreSQL 16/17 Backbone.
   - Added a **Mermaid Sequence Diagram** detailing the Production Checkout flow (`payments.createIntent` -> Stripe authorization -> `checkout.complete` -> atomic voucher consumption, MSI slot allocation, Stripe capture, and outbox commit).
   - Updated the Monorepo tree to include `apps/admin-spa` (9 operational routes), `apps/storefront` production routes, `docker/manage-containers.sh` (Apple Container), `dev.sh`, and `packages/kernel`.
   - Updated Quickstart, Benchmark Highlights, and Verification & Test Status (`177/177` passing tests across Rust, TypeScript, and Live PostgreSQL).

2. **Complete English `ARCHITECTURE.md`**:
   - Replaced the early Chinese/Bun/Drizzle blueprint with an accurate English engineering reference matching the actual Node.js 22 (`--experimental-strip-types`), npm workspaces, Cargo workspace, self-contained `PgPool` wire protocol, React 19 + TanStack Admin Studio (`apps/admin-spa`), migrations `0001`–`0008`, `SagaRecoveryWorker`, and CI/CD matrix.
   - Added Mermaid topology and checkout/recovery flow diagrams, full workspace table, HTTP/RPC surface, RBAC matrix, and MCP tool catalog.

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17` Rust tests), and `npm run test:ts` (`151/151` tests across 18 suites).
- `npm run test:pg-live`: `9/9` real PostgreSQL integration tests passing against local Apple Container `super-postgres` (`127.0.0.1:5438`).
