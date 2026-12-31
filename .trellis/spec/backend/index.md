# Backend Development Guidelines

> Best practices for backend development in this project.

---

## Overview

This directory contains guidelines for backend development. Fill in each file with your project's specific conventions.

---

## Guidelines Index

| Guide | Description | Status |
|-------|-------------|--------|
| [Directory Structure](./directory-structure.md) | Module organization and file layout | To fill |
| [Database Guidelines](./database-guidelines.md) | ORM patterns, queries, migrations | To fill |
| [Schema Introspection](./schema-introspection.md) | Base-table ownership, metadata boundaries, and regression checks | Ready |
| [Management Route Authentication](./management-route-auth.md) | Matched-route guards, explicit proxy trust, administrator credentials/startup, and limits | Ready |
| [Frontend Delivery](./frontend-delivery.md) | Original UI delivery, bookmark/session migration, security-preserving rollback, and image validation | Ready |
| [Upstream Response Safety](./upstream-response-safety.md) | Upstream bodies are data: no script execution, fail-closed linear parsing, separate bounded reads and scans | Ready |
| [Human Verification Solver](./human-verification-solver.md) | Opt-in Yunyan solver: URL-bound tokens/HTTPS, third-party data boundary, ephemeral state isolation, proxy/cache/singleflight/breaker, replay safety, deadlines/budget, and Sub2API Turnstile contract | Ready |
| [Sub2API Check-in](./sub2api-checkin.md) | Native/plugin probing order, same-origin menu discovery, short-circuit rules, replay opt-in, JWT refresh, and shared failure classification | Ready |
| [Error Handling](./error-handling.md) | Error types, handling strategies | To fill |
| [Quality Guidelines](./quality-guidelines.md) | Code standards, forbidden patterns | To fill |
| [Logging Guidelines](./logging-guidelines.md) | Structured logging, log levels | To fill |

---

## How to Fill These Guidelines

For each guideline file:

1. Document your project's **actual conventions** (not ideals)
2. Include **code examples** from your codebase
3. List **forbidden patterns** and why
4. Add **common mistakes** your team has made

The goal is to help AI assistants and new team members understand how YOUR project works.

---

**Language**: All documentation should be written in **English**.
