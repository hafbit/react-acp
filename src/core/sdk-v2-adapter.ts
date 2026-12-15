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
  deleteSession(sessionId: string): Promise<AcpV2.DeleteSessionResponse>;
  closeSession(sessionId: string): Promise<void>;
  prompt(request: AcpV2.PromptRequest): Promise<AcpV2.PromptResponse>;
  cancel(sessionId: string): Promise<void>;
  login(request: AcpV2.LoginAuthRequest): Promise<AcpV2.LoginAuthResponse>;
  logout(): Promise<AcpV2.LogoutAuthResponse>;
  authStatus(): Promise<AcpV2.AuthStatusResponse>;
  setConfigOption(
    request: AcpV2.SetSessionConfigOptionRequest,
  ): Promise<AcpV2.SetSessionConfigOptionResponse>;
  setTitle(request: AcpV2.SetSessionTitleRequest): Promise<AcpV2.SetSessionTitleResponse>;
  cancelToolCall(sessionId: string, toolCallId: string): Promise<void>;
  cancelTerminal(sessionId: string, terminalId: string): Promise<void>;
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
    handlers: {
      permission?: AcpRuntimeV2Handlers["permission"];
      elicitation?: AcpRuntimeV2Handlers["elicitation"];
    } = {},
    onAuthStatus?: (notification: AcpV2.AuthStatusUpdateNotification) => void,
  ): Promise<AcpV2ClientConnection> {
    const app = client({ name: this.name })
      .onNotification(methods.client.session.update, ({ params }) => onNotification(params))
      .onNotification(methods.client.auth.statusUpdate, ({ params }) => onAuthStatus?.(params))
      .onRequest(
        methods.client.session.requestPermission,
        ({ params, requestId, signal: requestSignal }) =>
          handlers.permission
            ? handlers.permission(params, { requestId, signal: requestSignal })
            : Promise.resolve({ outcome: { outcome: "cancelled" } }),
      )
      .onRequest(
        methods.client.elicitation.create,
        ({ params, requestId, signal: requestSignal }) =>
          handlers.elicitation
            ? handlers.elicitation(params, { requestId, signal: requestSignal })
            : Promise.resolve({ action: "decline" }),
      );
    const stream = await this.createStream({ signal });
    const connection = app.connect(stream);
    const close = () => connection.close(signal.reason);
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });
    return createV2ConnectionFacade(connection, () => signal.removeEventListener("abort", close));
  }
}

type AcpRuntimeV2Handlers = {
  permission: (
    request: AcpV2.RequestPermissionRequest,
    context: { requestId: string | number | null; signal: AbortSignal },
  ) => Promise<AcpV2.RequestPermissionResponse>;
  elicitation: (
    request: AcpV2.CreateElicitationRequest,
    context: { requestId: string | number | null; signal: AbortSignal },
  ) => Promise<AcpV2.CreateElicitationResponse>;
};

const createV2ConnectionFacade = (
  connection: ClientConnection,
  cleanup: () => void,
): AcpV2ClientConnection => ({
  signal: connection.signal,
  initialize: (request) => connection.agent.request(methods.agent.initialize, request),
  newSession: (request) => connection.agent.request(methods.agent.session.new, request),
  listSessions: (request) => connection.agent.request(methods.agent.session.list, request),
  resumeSession: (request) => connection.agent.request(methods.agent.session.resume, request),
  deleteSession: (sessionId) =>
    connection.agent.request(methods.agent.session.delete, { sessionId }),
  closeSession: async (sessionId) => {
    await connection.agent.request(methods.agent.session.close, { sessionId });
  },
  prompt: (request) => connection.agent.request(methods.agent.session.prompt, request),
  cancel: async (sessionId) => {
    await connection.agent.notify(methods.agent.session.cancel, { sessionId });
  },
  login: (request) => connection.agent.request(methods.agent.auth.login, request),
  logout: () => connection.agent.request(methods.agent.auth.logout, {}),
  authStatus: () => connection.agent.request(methods.agent.auth.status, {}),
  setConfigOption: (request) =>
    connection.agent.request(methods.agent.session.setConfigOption, request),
  setTitle: (request) => connection.agent.request(methods.agent.session.setTitle, request),
  cancelToolCall: async (sessionId, toolCallId) => {
    await connection.agent.request(methods.agent.toolCall.cancel, { sessionId, toolCallId });
  },
  cancelTerminal: async (sessionId, terminalId) => {
    await connection.agent.request(methods.agent.terminal.cancel, { sessionId, terminalId });
  },
  close: (error) => {
    cleanup();
    connection.close(error);
  },
});
