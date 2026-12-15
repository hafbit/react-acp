# External ACP execution hosts

react-acp is a frontend runtime. The ACP agent or an application backend owns session persistence and prompt execution. The browser can attach to a host-managed session through the normal SDK stream connection and `threadId` option.

```tsx
import { useAcpRuntime } from "@hafbit/react-acp";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import type { ReactNode } from "react";
import type { Stream } from "@agentclientprotocol/sdk";
import type { Stream as AcpV2Stream } from "@agentclientprotocol/sdk/experimental/v2";

type HostTransport = {
  /** Return the v1 SDK stream for a v1 agent connection. */
  connectV1(signal: AbortSignal): Stream | Promise<Stream>;
  /** Return the v2 SDK wire stream for a v2 agent connection. */
  connectV2(signal: AbortSignal): AcpV2Stream | Promise<AcpV2Stream>;
};

export function HostedThread({
  host,
  sessionId,
  children,
}: {
  host: HostTransport;
  sessionId: string;
  children: ReactNode;
}) {
  const runtime = useAcpRuntime({
    protocolVersion: 2,
    connection: {
      type: "stream",
      createStream: ({ signal }) => host.connectV1(signal),
      createV2Stream: ({ signal }) => host.connectV2(signal),
    },
    workspace: { cwd: "/workspace" },
    threadId: sessionId,
  });
  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}
```

The host must return official SDK stream values from `@agentclientprotocol/sdk` and `@agentclientprotocol/sdk/experimental/v2`. The source has separate v1 and v2 factories because those SDK entrypoints expose different wire-stream types. Supplying both factories allows a v2 initialization attempt to retry on a fresh v1 connection when an older agent rejects the v2 initialization schema. A `v2-stream` source is useful for v2-only deployments; it cannot fall back to v1.

On reconnect, react-acp resumes the selected session with `replayFrom: { type: "start" }`, rebuilds native v2 state from replayed updates, waits for `replay_complete`, and then consumes the current state snapshot. It does not issue `session/cancel` when the React runtime disconnects or unmounts. Avoid automatically retrying an unanswered prompt: after a lost response, an agent may already have inserted it.

The controller retains a local in-memory projection, not durable history. The host remains responsible for persistence, authentication secrets, execution ownership, and reconnect policy. Existing v1 applications can continue to supply `AcpClientAdapter`; that interface still maps v1 requests and notifications. V2 stream integration uses the version-specific official SDK wire stream.

When no `onV2PermissionRequest` or `onV2ElicitationRequest` handler is configured, pending requests are exposed through `extras.state.v2.pendingInteractions` and resolved with `replyToV2Permission` or `replyToV2Elicitation`. The built-in permission primitive handles permission choices. Elicitation UI is application-owned; disconnecting aborts its request and returns the protocol cancellation response.
