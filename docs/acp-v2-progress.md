# ACP v2 implementation progress

| Milestone                            | Status      | Evidence / remaining work                                                                                                                                                                                               |
| ------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1 — Foundation                      | Complete    | SDK pinned to 2.15.0; v1 controller, reducer, adapter and projection regressions remain green.                                                                                                                          |
| M2 — Protocol negotiation            | Complete    | Opt-in, SDK v2 adapter/stream type, initialization and auth negotiation, fresh v1 fallback, v2 session lifecycle. Existing v1 custom adapter integration remains available.                                             |
| M3 — Execution lifecycle             | Complete    | Prompt ACK separated from state updates; cancellation, background state, replay completion, selected-session reconnect and non-cancelling disconnect implemented.                                                       |
| M4 — State management and projection | Complete    | Native message/tool upserts, chunks, metadata patches, plans, thoughts, usage, config, commands, terminals, session messages, subagents, unknown notifications and assistant-ui projection.                             |
| M5 — Advanced interactions           | Partial     | Permission/elicitation handling, child restrictions, child/tool/terminal cancellation, and native diff/session-reference retention. Dedicated structured diff and session-reference UI remains.                         |
| M6 — External execution hosts        | Partial     | Host-owned persistence/execution, attachment, replay hydration, reconnect and detach without cancel implemented. Pending JSON-RPC interactions cancel on disconnect because SDK request contexts are connection scoped. |
| M7 — Validation and documentation    | In progress | SDK-backed v1/v2 demo and host stream example added; deterministic v2 fixtures and v1 regressions added. Final format/lint/build/CI checks remain.                                                                      |

## Decisions and constraints

- Keep v1 SDK schemas, reducer, and projection intact; v2 notifications and records use SDK v2 types.
- Keep session ownership and persistence in the host/agent. Disconnecting a runtime must not imply `session/cancel`.
- Use only official SDK v2 APIs and schema types. The installed `2.15.0` SDK exposes `@agentclientprotocol/sdk/experimental/v2`; v2 remains Preview/experimental.
- ACP v2 remains Preview and opt-in. The official SDK v2 client enforces protocol version 2 and cannot return a lower-version initialization response; fallback works for v1-only peers that reject v2 schema when both stream factories are supplied.
- The default composer currently supports text content only for v2. V2 MCP setup, modes and filesystem services are not implemented. Elicitation rendering is application-owned; unsupported operations use explicit errors or callbacks rather than simulated v1 behavior.
