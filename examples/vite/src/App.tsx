import { AssistantRuntimeProvider, ComposerPrimitive, ThreadPrimitive } from "@assistant-ui/react";
import { useMemo, useState } from "react";
import {
  AcpConfigOptions,
  AcpModeSelect,
  AcpPlan,
  useAcpConnection,
  useAcpRuntime,
  useAcpRuntimeExtras,
} from "@hafbit/react-acp";
import { MockAcpAdapter } from "./mock-adapter";
import { createMockV2Stream } from "./mock-v2-agent";
import "./style.css";

function SessionList() {
  const extras = useAcpRuntimeExtras();
  return (
    <aside>
      <button onClick={() => void extras.createSession()}>New session</button>
      {extras.state.sessionOrder.map((id) => (
        <button
          key={id}
          data-active={id === extras.state.activeSessionId}
          onClick={() => void extras.selectSession(id)}
        >
          {extras.state.sessions[id]?.info?.title ??
            extras.state.v2?.sessionStates[id]?.info?.title ??
            id}
        </button>
      ))}
    </aside>
  );
}

function ConnectionStatus() {
  const connection = useAcpConnection();
  return <output data-testid="connection">{connection.status}</output>;
}

function Workbench({ adapter, version }: { adapter: MockAcpAdapter; version: 1 | 2 }) {
  const extras = useAcpRuntimeExtras();
  return (
    <main>
      <SessionList />
      <section>
        <header>
          <ConnectionStatus />
          {version === 1 ? (
            <button onClick={() => adapter.dropConnection()}>Drop connection</button>
          ) : null}
          <button onClick={() => void extras.reconnect()}>Reconnect</button>
          {version === 1 ? <AcpModeSelect aria-label="Mode" /> : null}
          {version === 1 ? <AcpConfigOptions /> : null}
        </header>
        {version === 1 ? <AcpPlan /> : null}
        <ThreadPrimitive.Root>
          <ThreadPrimitive.Viewport>
            <ThreadPrimitive.Messages>
              {({ message }) => (
                <article data-role={message.role}>
                  {message.content.map((part, index) => (
                    <pre key={index}>{JSON.stringify(part, null, 2)}</pre>
                  ))}
                </article>
              )}
            </ThreadPrimitive.Messages>
            <ComposerPrimitive.Root>
              <ComposerPrimitive.Input aria-label="Message" placeholder="Ask the mock ACP agent" />
              <ComposerPrimitive.Send>Send</ComposerPrimitive.Send>
            </ComposerPrimitive.Root>
          </ThreadPrimitive.Viewport>
        </ThreadPrimitive.Root>
      </section>
    </main>
  );
}

export function App() {
  const [version, setVersion] = useState<1 | 2>(1);
  return (
    <>
      <label className="protocol-picker">
        Protocol
        <select
          value={version}
          onChange={(event) => setVersion(Number(event.currentTarget.value) as 1 | 2)}
        >
          <option value={1}>ACP v1</option>
          <option value={2}>ACP v2 Preview</option>
        </select>
      </label>
      <RuntimeWorkbench key={version} version={version} />
    </>
  );
}

function RuntimeWorkbench({ version }: { version: 1 | 2 }) {
  const adapter = useMemo(() => new MockAcpAdapter(), []);
  const [threadId, setThreadId] = useState<string | undefined>(
    version === 1 ? "demo-1" : undefined,
  );
  const connection = useMemo(
    () =>
      version === 1
        ? ({ type: "adapter" as const, adapter } as const)
        : ({ type: "v2-stream" as const, createV2Stream: () => createMockV2Stream() } as const),
    [adapter, version],
  );
  const runtime = useAcpRuntime({
    connection,
    workspace: { cwd: "/mock" },
    protocolVersion: version,
    threadId,
    onThreadIdChange: setThreadId,
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Workbench adapter={adapter} version={version} />
    </AssistantRuntimeProvider>
  );
}
