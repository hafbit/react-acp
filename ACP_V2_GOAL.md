# Goal: Extend react-acp to support ACP v1 and v2

Transform react-acp into a reusable, protocol-version-aware frontend runtime for ACP, integrated with assistant-ui.

Support stable ACP v1 and ACP v2 Preview side by side, using the official TypeScript ACP SDK.

## References

- https://agentclientprotocol.com/protocol/v2/overview
- https://agentclientprotocol.com/protocol/v2/migration
- https://github.com/agentclientprotocol/typescript-sdk
- https://github.com/hafbit/react-acp
- https://github.com/marimo-team/use-acp

Treat the official protocol specification and installed SDK as authoritative.

## Implementation milestones

### M1 — Foundation

- Audit the existing architecture and implementation.
- Upgrade the official ACP SDK to a compatible version.
- Preserve existing v1 functionality and public API compatibility.
- Establish a passing regression baseline.

### M2 — Protocol negotiation

- Introduce opt-in ACP v2 support.
- Support version negotiation and safe fallback.
- Implement version-specific SDK adapters.
- Support initialization, authentication and session lifecycle operations.
- Preserve the custom transport adapter interface.

### M3 — Execution lifecycle

- Separate prompt acceptance from execution completion.
- Implement explicit session state management.
- Support cancellation, background activity and action-required states.
- Handle session resumption and history replay.

### M4 — State management and projection

- Implement v2 message and tool-call update semantics.
- Support message upserts, streaming chunks and native identifiers.
- Support plans, reasoning, usage, configuration and commands.
- Preserve unknown protocol extensions and metadata.
- Reuse assistant-ui primitives and existing projection infrastructure wherever possible.

### M5 — Advanced interactions

- Support permissions and elicitation.
- Support native subagent relationships and session references where specified.
- Support agent-owned terminal output and structured file diffs.
- Gate features according to negotiated capabilities.

### M6 — External execution hosts

Ensure react-acp can consume sessions managed by an external backend.

Support:

- Attaching to existing sessions.
- Observing externally initiated prompts.
- Hydrating state from persistent history.
- Replaying events without duplication.
- Reconnecting to ongoing executions.
- Resolving pending interactions after reconnecting.
- Disconnecting the frontend without implicitly cancelling host-owned execution.

Keep persistence and execution ownership outside the library.

### M7 — Validation and documentation

- Extend the existing test suite with v2 protocol fixtures.
- Preserve all v1 regression tests.
- Test negotiation, lifecycle, projection, permissions, cancellation and reconnection.
- Extend the Vite demo to demonstrate both protocol versions.
- Use official SDK example agents for integration testing where available.
- Update the README, architecture documentation and protocol capability matrix.
- Provide a generic external host adapter example.

## Architectural constraints

- Do not implement a custom ACP SDK or JSON-RPC implementation.
- Do not duplicate assistant-ui functionality.
- Do not introduce a separate execution engine.
- Do not introduce Hiraku-specific dependencies or assumptions.
- Prefer extending the existing controller, reducer and projector over creating parallel implementations.
- Separate version-specific semantics where necessary.
- Keep ACP v2 experimental and v1 backward compatible.
- Avoid unnecessary abstractions and dependencies.
- Preserve MIT licensing and upstream attribution.

## Execution strategy

Work autonomously through the milestones in dependency order.

Maintain a progress checklist and record architectural decisions. Run typecheck, lint, tests and build after each significant milestone.

Investigate failures rather than weakening tests or suppressing type errors.

When a capability is experimental, unavailable or unsupported by the installed SDK, document the limitation instead of inventing protocol behavior.

## Definition of done

The goal is complete when:

- ACP v1 continues to work without regressions.
- ACP v2 is supported through the official SDK.
- Both versions can be demonstrated through the existing React application.
- Generic ACP state management and projection are handled by the library.
- External execution hosts can integrate through a documented adapter interface.
- All automated checks pass.
- Implemented and unsupported capabilities are explicitly documented.

The result should remain a general-purpose open-source ACP frontend library suitable for upstream contribution and subsequent integration into Hiraku Studio.
