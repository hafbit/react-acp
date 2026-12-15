import {
  client,
  methods,
  type ClientConnection,
  type Stream,
} from "@agentclientprotocol/sdk/experimental/v2";
import type * as AcpV2 from "@agentclientprotocol/sdk/experimental/v2";

/** Minimal ACP v2 transport facade for the lifecycle supported in phase one. */
export interface AcpV2ClientConnection {
  readonly signal: AbortSignal;
  initialize(request: AcpV2.InitializeRequest): Promise<AcpV2.InitializeResponse>;
  newSession(request: AcpV2.NewSessionRequest): Promise<AcpV2.NewSessionResponse>;
  listSessions(request: AcpV2.ListSessionsRequest): Promise<AcpV2.ListSessionsResponse>;
  resumeSession(request: AcpV2.ResumeSessionRequest): Promise<AcpV2.ResumeSessionResponse>;
  closeSession(sessionId: string): Promise<void>;
  close(error?: unknown): void;
}

/** Opens an ACP v2 SDK connection and keeps v2 notifications in their native type. */
export class SdkAcpV2ClientAdapter {
  constructor(
    private readonly createStream: (context: { signal: AbortSignal }) => Stream | Promise<Stream>,
    private readonly name = "react-acp",
  ) {}

  async connect(
    signal: AbortSignal,
    onNotification: (notification: AcpV2.UpdateSessionNotification) => void,
  ): Promise<AcpV2ClientConnection> {
    const app = client({ name: this.name }).onNotification(
      methods.client.session.update,
      ({ params }) => onNotification(params),
    );
    const stream = await this.createStream({ signal });
    const connection = app.connect(stream);
    const close = () => connection.close(signal.reason);
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });
    return createV2ConnectionFacade(connection, () => signal.removeEventListener("abort", close));
  }
}

const createV2ConnectionFacade = (
  connection: ClientConnection,
  cleanup: () => void,
): AcpV2ClientConnection => ({
  signal: connection.signal,
  initialize: (request) => connection.agent.request(methods.agent.initialize, request),
  newSession: (request) => connection.agent.request(methods.agent.session.new, request),
  listSessions: (request) => connection.agent.request(methods.agent.session.list, request),
  resumeSession: (request) => connection.agent.request(methods.agent.session.resume, request),
  closeSession: async (sessionId) => {
    await connection.agent.request(methods.agent.session.close, { sessionId });
  },
  close: (error) => {
    cleanup();
    connection.close(error);
  },
});
