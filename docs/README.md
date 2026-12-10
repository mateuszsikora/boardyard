# Documentation

Everything about boardyard that is not code lives here. Every fact lives in one document; the others link to it. Agents start from `AGENTS.md` at the repository root.

| Path | What it holds |
|---|---|
| [spec.md](spec.md) | The product specification: what boardyard is for and what v1 does. |
| [plan.md](plan.md) | The implementation plan for v1: requirements (R), key technical decisions (KTD), implementation units (U), verification and definition of done. |
| [features/](features/README.md) | Two documents per feature (user and technical), the feature list, and the ownership map the documentation check enforces. |
| [guides/](guides/) | How-tos: [getting started](guides/getting-started.md), [install](guides/install.md), [host setup](guides/host-setup.md), [hardware checklist](guides/hardware-checklist.md), [development](guides/development.md), [testing](guides/testing.md), [documentation](guides/documentation.md), [agent instructions](guides/agent-instructions.md). |
| [invariants.md](invariants.md) | Numbered domain rules, each enforced by a named test. |
| [decisions/](decisions/README.md) | Why things are the way they are: decisions, rejected alternatives, postponed scope. The index is generated. |
| `<format>-v<N>.md` | Specifications of wire or file formats, one per format, versioned: [idle-heartbeat-v1.md](idle-heartbeat-v1.md), the idle firmware's heartbeat and commands; [session-log-v1.md](session-log-v1.md), the segment files of serial session logs and their cursors. |
