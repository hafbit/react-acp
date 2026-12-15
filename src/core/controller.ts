import {
  PROTOCOL_VERSION,
  RequestError,
  type ContentBlock,
  type PromptResponse,
  type RequestPermissionResponse,
  type SetSessionConfigOptionRequest,
  type SessionInfo,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import type * as AcpV2 from "@agentclientprotocol/sdk/experimental/v2";
import { RequestError as AcpV2RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import type { AppendMessage } from "@assistant-ui/react";
import { REACT_ACP_VERSION } from "../version";
import { AcpCapabilityError, AcpError } from "./errors";
import { toError } from "./internal-errors";
import { SdkAcpClientAdapter } from "./sdk-adapter";
import { SdkAcpV2ClientAdapter, type AcpV2ClientConnection } from "./sdk-v2-adapter";
import {
  createAcpSessionState,
  createAcpThreadState,
  hasAgentCapability,
  reduceAcpThreadState,
} from "./state";
import { createAcpV2SessionState, reduceAcpV2SessionState } from "./state-v2";
import {
  buildClientCapabilities,
  buildSessionRequest,
  hasCompleteTerminalServices,
  serializeAppendMessage,
  validateWorkspace,
} from "./serialize";
import type {
  AcpClientAdapter,
  AcpClientConnection,
  AcpRuntimeOptions,
  AcpStateEvent,
  AcpThreadState,
} from "./types";

type PermissionWaiter = {
  resolve(response: RequestPermissionResponse): void;
  reject(error: unknown): void;
};

type V2InteractionWaiter = {
  kind: "permission" | "elicitation";
  sessionId?: string;
  request: AcpV2.RequestPermissionRequest | AcpV2.CreateElicitationRequest;
  resolve(response: AcpV2.RequestPermissionResponse | AcpV2.CreateElicitationResponse): void;
};

type SelectSessionOptions = {
  notify?: boolean;
  force?: boolean;
  method?: "auto" | "resume";
};

type PendingOutbound = {
  messageId: string;
  prompt: readonly ContentBlock[];
  buffered: SessionNotification[];
  protocolMessageId?: string;
  echoDisabled: boolean;
  confirmed: boolean;
};

const comparableContent = (content: ContentBlock): unknown => {
  const value = { ...content } as Record<string, unknown>;
  Reflect.deleteProperty(value, "_meta");
  return value;
};

const coalesceText = (blocks: readonly ContentBlock[]): ContentBlock[] => {
  const result: ContentBlock[] = [];
  for (const block of blocks) {
    const previous = result.at(-1);
    if (block.type === "text" && previous?.type === "text") {
      result[result.length - 1] = { ...previous, text: previous.text + block.text };
    } else {
      result.push(block);
    }
  }
  return result;
};

const equalNonTextContent = (left: ContentBlock, right: ContentBlock): boolean =>
  JSON.stringify(comparableContent(left)) === JSON.stringify(comparableContent(right));

const echoRelation = (
  prompt: readonly ContentBlock[],
  notifications: readonly SessionNotification[],
): "prefix" | "equal" | "different" => {
  const expected = coalesceText(prompt);
  const actual = coalesceText(
    notifications.map((notification) => {
      const update = notification.update;
      if (update.sessionUpdate !== "user_message_chunk") {
        throw new AcpError("ACP_INTERNAL", "Expected buffered user message chunks.");
      }
      return update.content;
    }),
  );
  if (actual.length > expected.length) return "different";

  for (let index = 0; index < actual.length; index += 1) {
    const incoming = actual[index]!;
    const target = expected[index];
    if (!target || incoming.type !== target.type) return "different";
    if (incoming.type === "text" && target.type === "text") {
      const last = index === actual.length - 1;
      if (last ? !target.text.startsWith(incoming.text) : target.text !== incoming.text) {
        return "different";
      }
    } else if (!equalNonTextContent(incoming, target)) {
      return "different";
    }
  }

  if (actual.length !== expected.length) return "prefix";
  const lastActual = actual.at(-1);
  const lastExpected = expected.at(-1);
  if (lastActual?.type === "text" && lastExpected?.type === "text") {
    return lastActual.text === lastExpected.text ? "equal" : "prefix";
  }
  return "equal";
};

const isV2InitializationShapeMismatch = (error: unknown): boolean =>
  error instanceof Error && error.name === "ZodError";

const v2WorkspaceRequest = (
  workspace: AcpRuntimeOptions["workspace"],
  capabilities: AcpV2.AgentCapabilities | undefined,
): AcpV2.NewSessionRequest => {
  if (workspace.mcpServers?.length) {
    throw new AcpError(
      "ACP_V2_UNSUPPORTED_OPERATION",
      "ACP v2 MCP server configuration is not supported in this phase.",
    );
  }
  if (
    workspace.additionalDirectories?.length &&
    capabilities?.session?.additionalDirectories == null
  ) {
    throw new AcpError(
      "ACP_V2_UNSUPPORTED_OPERATION",
      "The ACP v2 agent does not advertise additional workspace directories.",
    );
  }
  return {
    cwd: workspace.cwd,
    ...(workspace.additionalDirectories?.length
      ? { additionalDirectories: [...workspace.additionalDirectories] }
      : {}),
  };
};

/** Owns one ACP connection and the protocol-authoritative session repository. */
export class AcpThreadController {
  private state = createAcpThreadState();
  private readonly listeners = new Set<() => void>();
  private connection?: AcpClientConnection;
  private v2Connection?: AcpV2ClientConnection;
  private pendingV2Notifications: AcpV2.UpdateSessionNotification[] = [];
  private abortController?: AbortController;
  private connectPromise?: Promise<void>;
  private readonly permissionWaiters = new Map<string, PermissionWaiter>();
  private readonly v2InteractionWaiters = new Map<string, V2InteractionWaiter>();
  private readonly attachedSessions = new Set<string>();
  private readonly attachmentPromises = new Map<string, Promise<void>>();
  private readonly loadingSessions = new Set<string>();
  private readonly pendingOutbound = new Map<string, PendingOutbound>();
  private prepareSessionPromise?: Promise<string>;
  private connectionGeneration = 0;
  private selectionGeneration = 0;
  private settledActiveSessionId?: string;
  private disposed = false;

  /** Creates a controller and validates the configured workspace paths. */
  constructor(private readonly options: AcpRuntimeOptions) {
    validateWorkspace(options.workspace);
    if (options.preparedSessionId) {
      this.state = { ...this.state, preparedSessionId: options.preparedSessionId };
    }
  }

  /** Returns the current immutable thread-state snapshot. */
  getState = (): AcpThreadState => this.state;

  /** Subscribes to state changes and returns an unsubscribe function. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private dispatch(event: AcpStateEvent): void {
    this.state = reduceAcpThreadState(this.state, event, this.options.extensions);
    for (const listener of this.listeners) listener();
  }

  private sessionHasResidentState(sessionId: string): boolean {
    const session = this.state.sessions[sessionId];
    if (!session) return false;
    return (
      session.messages.length > 0 ||
      Object.keys(session.tools).length > 0 ||
      Object.keys(session.permissions).length > 0 ||
      session.plan !== undefined ||
      session.commands.length > 0 ||
      session.usage !== undefined ||
      session.turn > 0 ||
      session.lastChunk !== undefined ||
      session.lastAssistantMessageId !== undefined ||
      Object.keys(session.latestNotifications).length > 0 ||
      session.unhandledNotifications.length > 0 ||
      session.error !== undefined
    );
  }

  private compactInactiveSessions(): void {
    const activeSessionId = this.state.activeSessionId;
    for (const [sessionId, session] of Object.entries(this.state.sessions)) {
      if (
        sessionId === activeSessionId ||
        sessionId === this.state.preparedSessionId ||
        session.runState === "loading" ||
        session.runState === "running" ||
        session.runState === "cancelling" ||
        this.loadingSessions.has(sessionId) ||
        this.attachmentPromises.has(sessionId) ||
        this.pendingOutbound.has(sessionId) ||
        Object.values(session.permissions).some((permission) => permission.status === "pending")
      ) {
        continue;
      }
      if (!this.attachedSessions.has(sessionId) && !this.sessionHasResidentState(sessionId)) {
        continue;
      }
      this.attachedSessions.delete(sessionId);
      this.dispatch({ type: "session.compacted", sessionId });
    }
  }

  private reportError(error: unknown): void {
    this.options.onError?.(error);
  }

  private get adapter(): AcpClientAdapter {
    if (this.options.connection.type === "adapter") return this.options.connection.adapter;
    if (this.options.connection.type === "v2-stream") {
      throw new AcpError("ACP_V1_STREAM_REQUIRED", "An ACP v1 stream is not configured.");
    }
    return new SdkAcpClientAdapter(
      this.options.connection.createStream,
      this.options.clientInfo?.name ?? "react-acp",
    );
  }

  /** Opens and initializes the ACP connection; concurrent calls share one attempt. */
  async connect(): Promise<void> {
    if (this.disposed) throw new AcpError("ACP_DISPOSED", "Controller disposed");
    if (this.connection && !this.connection.signal.aborted) return;
    if (this.connectPromise) {
      const pending = this.connectPromise;
      try {
        await pending;
      } catch {
        // React StrictMode can abort the first setup before the replacement starts.
      }
      if (!this.connection || this.connection.signal.aborted) return this.connect();
      return;
    }

    this.connectPromise = this.doConnect().finally(() => {
      this.connectPromise = undefined;
    });
    return this.connectPromise;
  }

  private async doConnect(): Promise<void> {
    this.abortController?.abort();
    const generation = ++this.connectionGeneration;
    const abortController = new AbortController();
    this.abortController = abortController;
    this.attachedSessions.clear();
    this.attachmentPromises.clear();
    this.loadingSessions.clear();
    this.dispatch({ type: "connection.status", status: "connecting" });

    try {
      if (this.options.protocolVersion === 2) {
        if (this.options.connection.type === "adapter" || !this.options.connection.createV2Stream) {
          throw new AcpError(
            "ACP_V2_STREAM_REQUIRED",
            "ACP v2 requires a version 2 SDK wire stream; existing custom adapters remain available for v1.",
          );
        }
        await this.connectV2OrFallback(generation, abortController);
        return;
      }

      const services = this.options.clientServices;
      const connection = await this.adapter.connect({
        signal: abortController.signal,
        handlers: {
          sessionUpdate: (notification) => this.handleSessionUpdate(generation, notification),
          requestPermission: (request, signal) => {
            if (generation !== this.connectionGeneration) {
              return { outcome: { outcome: "cancelled" } };
            }
            this.flushEchoBoundary(request.sessionId);
            return this.waitForPermission(request, signal);
          },
          ...(services?.fileSystem?.readTextFile
            ? { readTextFile: services.fileSystem.readTextFile }
            : {}),
          ...(services?.fileSystem?.writeTextFile
            ? { writeTextFile: services.fileSystem.writeTextFile }
            : {}),
          ...(hasCompleteTerminalServices(services?.terminal)
            ? { terminal: services.terminal }
            : {}),
        },
      });
      if (generation !== this.connectionGeneration) {
        connection.close();
        throw new AcpError("ACP_DISCONNECTED", "ACP connection was superseded.");
      }
      this.connection = connection;
      connection.signal.addEventListener(
        "abort",
        () => {
          if (!this.disposed && generation === this.connectionGeneration) {
            this.connection = undefined;
            this.attachedSessions.clear();
            this.dispatch({ type: "connection.status", status: "closed" });
          }
        },
        { once: true },
      );

      const response = await connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: buildClientCapabilities(services, this.options.clientCapabilities),
        clientInfo: this.options.clientInfo ?? {
          name: "react-acp",
          version: REACT_ACP_VERSION,
        },
      });
      if (generation !== this.connectionGeneration || abortController.signal.aborted) {
        connection.close(abortController.signal.reason);
        throw new AcpError("ACP_DISCONNECTED", "ACP connection was aborted.");
      }
      if (response.protocolVersion !== PROTOCOL_VERSION) {
        throw new AcpError(
          "ACP_PROTOCOL_VERSION",
          `Unsupported ACP protocol version ${response.protocolVersion}`,
        );
      }
      this.dispatch({ type: "connection.initialized", response });
      const authenticationRequired = await this.isAuthenticationRequired(connection, response);
      if (generation !== this.connectionGeneration || abortController.signal.aborted) {
        connection.close(abortController.signal.reason);
        throw new AcpError("ACP_DISCONNECTED", "ACP connection was aborted.");
      }
      this.dispatch({
        type: "connection.status",
        status: authenticationRequired ? "auth-required" : "ready",
      });
      if (!authenticationRequired) await this.afterAuthentication(generation);
    } catch (error) {
      if (generation !== this.connectionGeneration) throw error;
      if (abortController.signal.aborted) {
        this.dispatch({ type: "connection.status", status: "closed" });
      } else {
        this.dispatch({ type: "connection.status", status: "error", error });
        this.reportError(error);
      }
      throw error;
    }
  }

  private async connectV2OrFallback(
    generation: number,
    abortController: AbortController,
  ): Promise<void> {
    const source = this.options.connection;
    if (source.type === "adapter" || !source.createV2Stream) return;
    const v2Adapter = new SdkAcpV2ClientAdapter(
      source.createV2Stream,
      this.options.clientInfo?.name ?? "react-acp",
    );
    const connection = await v2Adapter.connect(
      abortController.signal,
      (notification) => {
        if (generation !== this.connectionGeneration) return;
        const v2 = this.state.v2;
        if (!v2) {
          this.pendingV2Notifications.push(notification);
          return;
        }
        const sessionStates = {
          ...v2.sessionStates,
          [notification.sessionId]: reduceAcpV2SessionState(
            v2.sessionStates[notification.sessionId],
            notification,
          ),
        };
        this.state = {
          ...this.state,
          v2: { ...v2, sessionStates, rawNotifications: [...v2.rawNotifications, notification] },
        };
        for (const listener of this.listeners) listener();
      },
      {
        permission: this.options.onV2PermissionRequest
          ? async (request, context) => {
              this.recordV2Interaction({
                requestId: context.requestId,
                sessionId: request.sessionId,
                kind: "permission",
                request,
              });
              try {
                return await this.options.onV2PermissionRequest!(request, context);
              } finally {
                this.removeV2Interaction(context.requestId, request.sessionId);
              }
            }
          : (request, context) => this.waitForV2Interaction("permission", request, context),
        elicitation: this.options.onV2ElicitationRequest
          ? async (request, context) => {
              const sessionId =
                "sessionId" in request && typeof request.sessionId === "string"
                  ? request.sessionId
                  : undefined;
              this.recordV2Interaction({
                requestId: context.requestId,
                sessionId,
                kind: "elicitation",
                request,
              });
              try {
                return await this.options.onV2ElicitationRequest!(request, context);
              } finally {
                this.removeV2Interaction(context.requestId, sessionId);
              }
            }
          : (request, context) => this.waitForV2Interaction("elicitation", request, context),
      },
      (status) => {
        if (generation !== this.connectionGeneration) return;
        this.dispatch({
          type: "connection.status",
          status: status.state === "unauthenticated" ? "auth-required" : "ready",
        });
      },
    );
    this.v2Connection = connection;
    connection.signal.addEventListener(
      "abort",
      () => {
        if (!this.disposed && generation === this.connectionGeneration) {
          this.v2Connection = undefined;
          this.dispatch({ type: "connection.status", status: "closed" });
        }
      },
      { once: true },
    );

    let response: AcpV2.InitializeResponse;
    try {
      response = await connection.initialize({
        protocolVersion: 2,
        info: {
          name: this.options.clientInfo?.name ?? "react-acp",
          version: this.options.clientInfo?.version ?? REACT_ACP_VERSION,
        },
        capabilities: this.options.v2ClientCapabilities ?? {},
      });
    } catch (error) {
      connection.close(error);
      this.v2Connection = undefined;
      if (!isV2InitializationShapeMismatch(error)) throw error;
      if (generation !== this.connectionGeneration || abortController.signal.aborted) {
        throw new AcpError("ACP_DISCONNECTED", "ACP v2 negotiation was aborted.", error);
      }
      if (source.type !== "stream") {
        throw new AcpError(
          "ACP_V1_FALLBACK_UNAVAILABLE",
          "The ACP v2 stream source did not provide a fresh ACP v1 stream for fallback.",
          error,
        );
      }
      await this.connectV1OnFreshStream(generation, abortController);
      return;
    }

    if (generation !== this.connectionGeneration || abortController.signal.aborted) {
      connection.close(abortController.signal.reason);
      throw new AcpError("ACP_DISCONNECTED", "ACP v2 connection was aborted.");
    }
    if (response.protocolVersion === 1) {
      connection.close();
      this.v2Connection = undefined;
      if (source.type !== "stream") {
        throw new AcpError(
          "ACP_V1_FALLBACK_UNAVAILABLE",
          "The ACP v2 stream source did not provide a fresh ACP v1 stream for fallback.",
        );
      }
      await this.connectV1OnFreshStream(generation, abortController);
      return;
    }
    if (response.protocolVersion !== 2) {
      connection.close();
      this.v2Connection = undefined;
      throw new AcpError(
        "ACP_PROTOCOL_VERSION",
        `Unsupported ACP protocol version ${response.protocolVersion}`,
      );
    }
    const sessionStates: Record<string, import("./types").AcpV2SessionState> = {};
    for (const notification of this.pendingV2Notifications) {
      sessionStates[notification.sessionId] = reduceAcpV2SessionState(
        sessionStates[notification.sessionId],
        notification,
      );
    }
    this.state = {
      ...this.state,
      protocolVersion: 2,
      v2: {
        initializeResponse: response,
        sessions: [],
        sessionStates,
        rawNotifications: this.pendingV2Notifications,
        pendingInteractions: [],
      },
      connectionStatus: "connecting",
      connectionError: undefined,
    };
    this.pendingV2Notifications = [];
    for (const listener of this.listeners) listener();
    const authenticationRequired = await this.isV2AuthenticationRequired(response);
    if (generation !== this.connectionGeneration || abortController.signal.aborted) return;
    this.dispatch({
      type: "connection.status",
      status: authenticationRequired ? "auth-required" : "ready",
    });
    if (!authenticationRequired && response.capabilities?.session != null) {
      await this.refreshSessions();
      const activeSessionId = this.state.activeSessionId;
      if (activeSessionId) {
        try {
          await this.attachSession(activeSessionId, { force: true });
          this.settledActiveSessionId = activeSessionId;
        } catch (error) {
          this.reportError(error);
        }
      }
    }
  }

  private async isV2AuthenticationRequired(response: AcpV2.InitializeResponse): Promise<boolean> {
    if (!response.authMethods?.length) return false;
    if (!response.capabilities?.auth?.status) return false;
    const status = await this.requireV2Connection().authStatus();
    return status.state === "unauthenticated";
  }

  private recordV2Interaction(interaction: import("./types").AcpV2PendingInteraction): void {
    if (!this.state.v2) return;
    const session = interaction.sessionId
      ? (this.state.v2.sessionStates[interaction.sessionId] ??
        createAcpV2SessionState(interaction.sessionId))
      : undefined;
    this.state = {
      ...this.state,
      v2: {
        ...this.state.v2,
        pendingInteractions: [...this.state.v2.pendingInteractions, interaction],
        ...(session && interaction.sessionId
          ? {
              sessionStates: {
                ...this.state.v2.sessionStates,
                [interaction.sessionId]: {
                  ...session,
                  pendingInteractions: [...session.pendingInteractions, interaction],
                },
              },
            }
          : {}),
      },
    };
    for (const listener of this.listeners) listener();
  }

  private removeV2Interaction(requestId: string | number | null, sessionId?: string): void {
    if (!this.state.v2) return;
    const session = sessionId ? this.state.v2.sessionStates[sessionId] : undefined;
    this.state = {
      ...this.state,
      v2: {
        ...this.state.v2,
        pendingInteractions: this.state.v2.pendingInteractions.filter(
          (interaction) => interaction.requestId !== requestId,
        ),
        ...(session && sessionId
          ? {
              sessionStates: {
                ...this.state.v2.sessionStates,
                [sessionId]: {
                  ...session,
                  pendingInteractions: session.pendingInteractions.filter(
                    (interaction) => interaction.requestId !== requestId,
                  ),
                },
              },
            }
          : {}),
      },
    };
    for (const listener of this.listeners) listener();
  }

  private waitForV2Interaction<
    K extends "permission" | "elicitation",
    T extends (K extends "permission"
      ? AcpV2.RequestPermissionRequest
      : AcpV2.CreateElicitationRequest),
  >(
    kind: K,
    request: T,
    context: { requestId: string | number | null; signal: AbortSignal },
  ): Promise<
    K extends "permission" ? AcpV2.RequestPermissionResponse : AcpV2.CreateElicitationResponse
  > {
    const sessionId =
      "sessionId" in request && typeof request.sessionId === "string"
        ? request.sessionId
        : undefined;
    const key = `${typeof context.requestId}:${context.requestId}`;
    return new Promise((resolve) => {
      const settle = (
        response: AcpV2.RequestPermissionResponse | AcpV2.CreateElicitationResponse,
      ) => {
        context.signal.removeEventListener("abort", onAbort);
        this.v2InteractionWaiters.delete(key);
        this.removeV2Interaction(context.requestId, sessionId);
        resolve(response as never);
      };
      const onAbort = () =>
        settle(
          kind === "permission" ? { outcome: { outcome: "cancelled" } } : { action: "cancel" },
        );
      this.v2InteractionWaiters.set(key, {
        kind,
        sessionId,
        request,
        resolve: settle,
      });
      this.recordV2Interaction({
        requestId: context.requestId,
        ...(sessionId ? { sessionId } : {}),
        kind,
        request,
      });
      if (context.signal.aborted) onAbort();
      else context.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  replyToV2Permission(requestId: string | number, optionId?: string): void {
    const key = `${typeof requestId}:${requestId}`;
    const waiter = this.v2InteractionWaiters.get(key);
    if (!waiter || waiter.kind !== "permission") {
      throw new AcpError("ACP_V2_INTERACTION_NOT_PENDING", "No matching v2 permission is pending.");
    }
    if (optionId !== undefined) {
      const request = waiter.request as AcpV2.RequestPermissionRequest;
      if (!request.options.some((option) => option.optionId === optionId)) {
        throw new AcpError(
          "ACP_INVALID_PERMISSION_OPTION",
          "The option was not offered by the Agent.",
        );
      }
    }
    waiter.resolve(
      optionId
        ? { outcome: { outcome: "selected", optionId } }
        : { outcome: { outcome: "cancelled" } },
    );
  }

  replyToV2Elicitation(
    requestId: string | number,
    response: AcpV2.CreateElicitationResponse,
  ): void {
    const key = `${typeof requestId}:${requestId}`;
    const waiter = this.v2InteractionWaiters.get(key);
    if (!waiter || waiter.kind !== "elicitation") {
      throw new AcpError(
        "ACP_V2_INTERACTION_NOT_PENDING",
        "No matching v2 elicitation is pending.",
      );
    }
    waiter.resolve(response);
  }

  private async connectV1OnFreshStream(
    generation: number,
    abortController: AbortController,
  ): Promise<void> {
    const services = this.options.clientServices;
    const connection = await new SdkAcpClientAdapter(
      this.options.connection.type === "stream"
        ? this.options.connection.createStream
        : () => {
            throw new AcpError("ACP_DISCONNECTED", "A stream connection is required for fallback.");
          },
      this.options.clientInfo?.name ?? "react-acp",
    ).connect({
      signal: abortController.signal,
      handlers: {
        sessionUpdate: (notification) => this.handleSessionUpdate(generation, notification),
        requestPermission: (request, signal) => this.waitForPermission(request, signal),
        ...(services?.fileSystem?.readTextFile
          ? { readTextFile: services.fileSystem.readTextFile }
          : {}),
        ...(services?.fileSystem?.writeTextFile
          ? { writeTextFile: services.fileSystem.writeTextFile }
          : {}),
        ...(hasCompleteTerminalServices(services?.terminal) ? { terminal: services.terminal } : {}),
      },
    });
    if (generation !== this.connectionGeneration) {
      connection.close();
      throw new AcpError("ACP_DISCONNECTED", "ACP fallback connection was superseded.");
    }
    this.connection = connection;
    connection.signal.addEventListener(
      "abort",
      () => {
        if (!this.disposed && generation === this.connectionGeneration) {
          this.connection = undefined;
          this.attachedSessions.clear();
          this.dispatch({ type: "connection.status", status: "closed" });
        }
      },
      { once: true },
    );
    const response = await connection.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: buildClientCapabilities(services, this.options.clientCapabilities),
      clientInfo: this.options.clientInfo ?? {
        name: "react-acp",
        version: REACT_ACP_VERSION,
      },
    });
    if (response.protocolVersion !== PROTOCOL_VERSION) {
      connection.close();
      this.connection = undefined;
      throw new AcpError(
        "ACP_PROTOCOL_VERSION",
        `Unsupported ACP protocol version ${response.protocolVersion}`,
      );
    }
    this.state = { ...this.state, protocolVersion: 1, v2: undefined };
    this.dispatch({ type: "connection.initialized", response });
    const authenticationRequired = await this.isAuthenticationRequired(connection, response);
    this.dispatch({
      type: "connection.status",
      status: authenticationRequired ? "auth-required" : "ready",
    });
    if (!authenticationRequired) await this.afterAuthentication(generation);
  }

  /** Closes the current connection and starts a fresh initialization. */
  async reconnect(): Promise<void> {
    this.disconnectTransport();
    await this.connect();
  }

  /** Authenticates with an advertised method and completes session setup. */
  async authenticate(methodId: string): Promise<void> {
    if (this.v2Connection) {
      const generation = this.connectionGeneration;
      await this.requireV2Connection(true).login({ methodId });
      if (generation !== this.connectionGeneration) return;
      this.dispatch({ type: "connection.status", status: "ready" });
      if (this.state.v2?.initializeResponse.capabilities?.session != null) {
        await this.refreshSessions();
      }
      const activeSessionId = this.state.activeSessionId;
      if (activeSessionId) await this.selectSession(activeSessionId, { force: true });
      return;
    }
    this.assertV1Protocol("authentication");
    const generation = this.connectionGeneration;
    const connection = this.requireConnection();
    await connection.authenticate(methodId);
    if (generation !== this.connectionGeneration) return;
    this.dispatch({ type: "connection.status", status: "ready" });
    await this.afterAuthentication(generation);
  }

  /** Logs out when the agent advertises the ACP logout capability. */
  async logout(): Promise<void> {
    if (this.v2Connection) {
      if (!this.state.v2?.initializeResponse.authMethods?.length) {
        throw new AcpCapabilityError("auth/logout");
      }
      await this.requireV2Connection().logout();
      const authenticationRequired = await this.isV2AuthenticationRequired(
        this.state.v2.initializeResponse,
      );
      this.dispatch({
        type: "connection.status",
        status: authenticationRequired ? "auth-required" : "ready",
      });
      return;
    }
    this.assertV1Protocol("logout");
    if (!hasAgentCapability(this.state.capabilities, "logout")) {
      throw new AcpCapabilityError("logout");
    }
    await this.requireConnection().logout();
    this.dispatch({
      type: "connection.status",
      status: this.state.authMethods.length ? "auth-required" : "ready",
    });
  }

  private async isAuthenticationRequired(
    connection: AcpClientConnection,
    response: { authMethods?: readonly unknown[] | null },
  ): Promise<boolean> {
    if (!(response.authMethods?.length ?? 0)) return false;
    const authenticationStatus = await connection.authenticationStatus?.();
    if (!authenticationStatus) return false;
    return authenticationStatus.type === "unauthenticated";
  }

  private async runAgentRequest<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (
        (error instanceof RequestError || error instanceof AcpV2RequestError) &&
        error.code === -32000
      ) {
        this.dispatch({ type: "connection.status", status: "auth-required" });
      }
      throw error;
    }
  }

  private async afterAuthentication(generation: number): Promise<void> {
    if (hasAgentCapability(this.state.capabilities, "list")) await this.refreshSessions();
    if (generation !== this.connectionGeneration) return;
    const activeSessionId = this.state.activeSessionId;
    if (!activeSessionId) return;
    try {
      await this.attachSession(activeSessionId, { force: true });
      this.settledActiveSessionId = activeSessionId;
      this.compactInactiveSessions();
    } catch (error) {
      if (this.state.preparedSessionId === activeSessionId) {
        this.discardPreparedSession(activeSessionId);
      }
      this.reportError(error);
    }
  }

  /** Loads every page of the agent's session list into local state. */
  async refreshSessions(): Promise<void> {
    if (this.v2Connection) {
      this.assertV2SessionsSupported();
      const generation = this.connectionGeneration;
      const sessions: AcpV2.SessionInfo[] = [];
      let cursor: string | undefined;
      do {
        const response = await this.runAgentRequest(() =>
          this.requireV2Connection().listSessions(cursor !== undefined ? { cursor } : {}),
        );
        if (generation !== this.connectionGeneration) return;
        sessions.push(...response.sessions);
        cursor = response.nextCursor ?? undefined;
      } while (cursor !== undefined);
      const activeSessionId = this.state.activeSessionId;
      const nextSessions: Record<string, (typeof this.state.sessions)[string]> = {};
      for (const session of sessions) {
        nextSessions[session.sessionId] =
          this.state.sessions[session.sessionId] ?? createAcpSessionState(session.sessionId);
      }
      if (activeSessionId && this.state.sessions[activeSessionId]) {
        nextSessions[activeSessionId] = this.state.sessions[activeSessionId];
      }
      this.state = {
        ...this.state,
        sessions: nextSessions,
        sessionOrder: sessions
          .map(({ sessionId }) => sessionId)
          .filter((sessionId) => sessionId !== this.state.preparedSessionId),
        v2: { ...this.state.v2!, sessions },
      };
      const v2SessionStates = { ...this.state.v2!.sessionStates };
      for (const session of sessions) {
        const current =
          v2SessionStates[session.sessionId] ?? createAcpV2SessionState(session.sessionId);
        v2SessionStates[session.sessionId] = { ...current, info: session };
      }
      this.state = { ...this.state, v2: { ...this.state.v2!, sessionStates: v2SessionStates } };
      for (const listener of this.listeners) listener();
      return;
    }
    const generation = this.connectionGeneration;
    const connection = this.requireConnection();
    const sessions: SessionInfo[] = [];
    let cursor: string | undefined;
    do {
      const response = await this.runAgentRequest(() =>
        connection.listSessions(cursor ? { cursor } : {}),
      );
      if (generation !== this.connectionGeneration) return;
      sessions.push(...response.sessions);
      cursor = response.nextCursor ?? undefined;
    } while (cursor);
    this.dispatch({ type: "sessions.listed", sessions });
    this.compactInactiveSessions();
  }

  /** Creates, attaches, and selects a new ACP session. */
  async createSession(): Promise<string> {
    if (this.v2Connection) {
      this.assertV2SessionsSupported();
      const token = ++this.selectionGeneration;
      const generation = this.connectionGeneration;
      const request = v2WorkspaceRequest(
        this.options.workspace,
        this.state.v2?.initializeResponse.capabilities,
      );
      const response = await this.runAgentRequest(() =>
        this.requireV2Connection().newSession(request),
      );
      if (generation !== this.connectionGeneration) {
        throw new AcpError("ACP_DISCONNECTED", "ACP connection changed while creating a session.");
      }
      this.attachedSessions.add(response.sessionId);
      this.state = {
        ...this.state,
        v2: {
          ...this.state.v2!,
          sessions: [
            { sessionId: response.sessionId, cwd: this.options.workspace.cwd },
            ...this.state.v2!.sessions.filter(({ sessionId }) => sessionId !== response.sessionId),
          ],
          sessionStates: {
            ...this.state.v2!.sessionStates,
            [response.sessionId]: {
              ...createAcpV2SessionState(response.sessionId),
              info: {
                sessionId: response.sessionId,
                cwd: this.options.workspace.cwd,
              },
              configOptions: response.configOptions ?? [],
              availableCommands: response.availableCommands ?? [],
            },
          },
        },
      };
      this.dispatch({ type: "session.attached", sessionId: response.sessionId });
      if (token === this.selectionGeneration) {
        this.dispatch({ type: "session.selected", sessionId: response.sessionId });
        this.settledActiveSessionId = response.sessionId;
        this.options.onThreadIdChange?.(response.sessionId);
      }
      return response.sessionId;
    }
    const token = ++this.selectionGeneration;
    const generation = this.connectionGeneration;
    const response = await this.runAgentRequest(() =>
      this.requireConnection().newSession(
        buildSessionRequest(this.options.workspace, this.state.capabilities),
      ),
    );
    if (generation !== this.connectionGeneration) {
      throw new AcpError("ACP_DISCONNECTED", "ACP connection changed while creating a session.");
    }
    this.attachedSessions.add(response.sessionId);
    this.dispatch({
      type: "session.attached",
      sessionId: response.sessionId,
      modes: response.modes,
      configOptions: response.configOptions,
      access: { mode: "read-write" },
    });
    if (token === this.selectionGeneration) {
      this.dispatch({ type: "session.selected", sessionId: response.sessionId });
      this.settledActiveSessionId = response.sessionId;
      this.options.onThreadIdChange?.(response.sessionId);
    }
    this.compactInactiveSessions();
    return response.sessionId;
  }

  /** Creates or restores a session without exposing it in visible thread lists. */
  async prepareSession(): Promise<string> {
    if (this.prepareSessionPromise) return this.prepareSessionPromise;
    const pending = this.performPrepareSession().finally(() => {
      if (this.prepareSessionPromise === pending) this.prepareSessionPromise = undefined;
    });
    this.prepareSessionPromise = pending;
    return pending;
  }

  private async performPrepareSession(): Promise<string> {
    const preparedSessionId = this.state.preparedSessionId;
    if (preparedSessionId) {
      if (
        this.state.activeSessionId === preparedSessionId &&
        this.attachedSessions.has(preparedSessionId)
      ) {
        return preparedSessionId;
      }
      try {
        await this.selectSession(preparedSessionId, { notify: false });
        return preparedSessionId;
      } catch {
        this.discardPreparedSession(preparedSessionId);
      }
    } else if (this.state.activeSessionId) {
      return this.state.activeSessionId;
    }

    const token = ++this.selectionGeneration;
    const generation = this.connectionGeneration;
    if (this.v2Connection) {
      this.assertV2SessionsSupported();
      const request = v2WorkspaceRequest(
        this.options.workspace,
        this.state.v2?.initializeResponse.capabilities,
      );
      const response = await this.runAgentRequest(() =>
        this.requireV2Connection().newSession(request),
      );
      if (generation !== this.connectionGeneration) {
        throw new AcpError("ACP_DISCONNECTED", "ACP connection changed while preparing a session.");
      }
      this.dispatch({ type: "session.preparing", sessionId: response.sessionId });
      this.attachedSessions.add(response.sessionId);
      this.dispatch({ type: "session.attached", sessionId: response.sessionId });
      if (token === this.selectionGeneration) {
        this.dispatch({ type: "session.selected", sessionId: response.sessionId });
        this.settledActiveSessionId = response.sessionId;
      }
      this.state = {
        ...this.state,
        v2: {
          ...this.state.v2!,
          sessions: [
            { sessionId: response.sessionId, cwd: this.options.workspace.cwd },
            ...this.state.v2!.sessions.filter(({ sessionId }) => sessionId !== response.sessionId),
          ],
          sessionStates: {
            ...this.state.v2!.sessionStates,
            [response.sessionId]: {
              ...createAcpV2SessionState(response.sessionId),
              info: { sessionId: response.sessionId, cwd: this.options.workspace.cwd },
              configOptions: response.configOptions ?? [],
              availableCommands: response.availableCommands ?? [],
            },
          },
        },
      };
      this.options.onPreparedSessionIdChange?.(response.sessionId);
      return response.sessionId;
    }
    const response = await this.runAgentRequest(() =>
      this.requireConnection().newSession(
        buildSessionRequest(this.options.workspace, this.state.capabilities),
      ),
    );
    if (generation !== this.connectionGeneration) {
      throw new AcpError("ACP_DISCONNECTED", "ACP connection changed while preparing a session.");
    }
    this.dispatch({ type: "session.preparing", sessionId: response.sessionId });
    this.attachedSessions.add(response.sessionId);
    this.dispatch({
      type: "session.attached",
      sessionId: response.sessionId,
      modes: response.modes,
      configOptions: response.configOptions,
      access: { mode: "read-write" },
    });
    if (token === this.selectionGeneration) {
      this.dispatch({ type: "session.selected", sessionId: response.sessionId });
      this.settledActiveSessionId = response.sessionId;
    }
    this.options.onPreparedSessionIdChange?.(response.sessionId);
    return response.sessionId;
  }

  private commitPreparedSession(sessionId: string): void {
    if (this.state.preparedSessionId !== sessionId) return;
    this.dispatch({ type: "session.committed", sessionId });
    this.settledActiveSessionId = sessionId;
    this.options.onPreparedSessionIdChange?.(undefined);
    this.options.onThreadIdChange?.(sessionId);
  }

  private discardPreparedSession(sessionId: string): void {
    this.attachedSessions.delete(sessionId);
    this.dispatch({ type: "session.prepared_cleared", sessionId });
    this.options.onPreparedSessionIdChange?.(undefined);
  }

  /** Selects a session; only the latest in-flight selection may become active. */
  async selectSession(sessionId: string, options: SelectSessionOptions = {}): Promise<void> {
    const notify = options.notify ?? true;
    if (
      !options.force &&
      this.state.activeSessionId === sessionId &&
      this.attachedSessions.has(sessionId)
    ) {
      return;
    }

    const token = ++this.selectionGeneration;
    const fallbackSessionId = this.settledActiveSessionId;
    try {
      await this.attachSession(sessionId, options);
    } catch (error) {
      if (token === this.selectionGeneration) {
        this.dispatch({ type: "session.selected", sessionId: fallbackSessionId });
      }
      this.compactInactiveSessions();
      throw error;
    }
    if (token !== this.selectionGeneration) {
      this.compactInactiveSessions();
      return;
    }
    this.dispatch({ type: "session.selected", sessionId });
    this.settledActiveSessionId = sessionId;
    this.compactInactiveSessions();
    if (notify) this.options.onThreadIdChange?.(sessionId);
  }

  private async attachSession(
    sessionId: string,
    options: Pick<SelectSessionOptions, "force" | "method"> = {},
  ): Promise<void> {
    if (!options.force && this.attachedSessions.has(sessionId)) return;
    const pending = this.attachmentPromises.get(sessionId);
    if (pending) return pending;

    const promise = this.performAttach(sessionId, options);
    this.attachmentPromises.set(sessionId, promise);
    try {
      await promise;
    } finally {
      if (this.attachmentPromises.get(sessionId) === promise) {
        this.attachmentPromises.delete(sessionId);
      }
    }
  }

  private async performAttach(
    sessionId: string,
    options: Pick<SelectSessionOptions, "method">,
  ): Promise<void> {
    const generation = this.connectionGeneration;
    if (this.v2Connection) {
      this.assertNotV2Child(sessionId, "session/resume");
      this.assertV2SessionsSupported();
      const existing = this.state.v2?.sessions.find((session) => session.sessionId === sessionId);
      const base = v2WorkspaceRequest(
        {
          cwd: existing?.cwd ?? this.options.workspace.cwd,
          additionalDirectories: this.options.workspace.additionalDirectories,
        },
        this.state.v2?.initializeResponse.capabilities,
      );
      const current = this.state.v2?.sessionStates[sessionId];
      const sessionStates = { ...this.state.v2!.sessionStates };
      sessionStates[sessionId] = createAcpV2SessionState(sessionId);
      for (const childSessionId of Object.keys(current?.subagents ?? {})) {
        delete sessionStates[childSessionId];
      }
      this.state = {
        ...this.state,
        v2: {
          ...this.state.v2!,
          sessionStates,
        },
      };
      for (const listener of this.listeners) listener();
      this.loadingSessions.add(sessionId);
      try {
        const response = await this.runAgentRequest(() =>
          this.requireV2Connection().resumeSession({
            ...base,
            sessionId,
            replayFrom: { type: "start" },
          }),
        );
        if (generation !== this.connectionGeneration) {
          throw new AcpError(
            "ACP_DISCONNECTED",
            "ACP connection changed while resuming a session.",
          );
        }
        const replayed =
          this.state.v2?.sessionStates[sessionId] ?? createAcpV2SessionState(sessionId);
        if (!replayed.replayComplete) {
          throw new AcpError(
            "ACP_V2_REPLAY_INCOMPLETE",
            `ACP v2 session '${sessionId}' completed replay without replay_complete.`,
          );
        }
        this.state = {
          ...this.state,
          v2: {
            ...this.state.v2!,
            sessionStates: {
              ...this.state.v2!.sessionStates,
              [sessionId]: {
                ...replayed,
                info: current?.info,
                configOptions: response.configOptions ?? [],
                availableCommands: response.availableCommands ?? [],
              },
            },
          },
        };
        this.attachedSessions.add(sessionId);
        this.dispatch({ type: "session.attached", sessionId });
      } catch (error) {
        if (generation === this.connectionGeneration) {
          this.dispatch({ type: "session.attach_failed", sessionId, error });
        }
        throw error;
      } finally {
        this.loadingSessions.delete(sessionId);
      }
      return;
    }
    const connection = this.requireConnection();
    const snapshot = this.state.sessions[sessionId] ?? createAcpSessionState(sessionId);
    const base = buildSessionRequest(this.options.workspace, this.state.capabilities);
    const useResume =
      options.method === "resume" ||
      (!hasAgentCapability(this.state.capabilities, "load") &&
        hasAgentCapability(this.state.capabilities, "resume"));

    if (options.method === "resume" && !hasAgentCapability(this.state.capabilities, "resume")) {
      throw new AcpCapabilityError("session/resume");
    }
    if (!useResume && !hasAgentCapability(this.state.capabilities, "load")) {
      const error = new AcpCapabilityError(
        "session/load or session/resume",
        "This agent cannot reopen an existing ACP session.",
      );
      this.dispatch({ type: "session.attach_failed", sessionId, error });
      throw error;
    }

    this.dispatch({ type: "session.loading", sessionId, clearHistory: !useResume });
    this.loadingSessions.add(sessionId);
    try {
      const response = await this.runAgentRequest(() =>
        useResume
          ? connection.resumeSession({ sessionId, ...base })
          : connection.loadSession({ sessionId, ...base }),
      );
      if (generation !== this.connectionGeneration) {
        throw new AcpError("ACP_DISCONNECTED", "ACP connection changed while attaching a session.");
      }
      this.attachedSessions.add(sessionId);
      this.dispatch({
        type: "session.attached",
        sessionId,
        info: snapshot.info,
        modes: response.modes,
        configOptions: response.configOptions,
        access: this.options.extensions?.sessionAccess?.(
          useResume ? { method: "resume", response } : { method: "load", response },
        ) ?? { mode: "read-write" },
      });
    } catch (error) {
      if (generation === this.connectionGeneration) {
        this.dispatch({ type: "session.restored", session: snapshot, error });
      }
      throw error;
    } finally {
      this.loadingSessions.delete(sessionId);
    }
  }

  /** Permanently deletes a session when the agent advertises support. */
  async deleteSession(sessionId: string): Promise<void> {
    if (this.v2Connection) {
      this.assertNotV2Child(sessionId, "session/delete");
      if (!this.state.v2?.initializeResponse.capabilities?.session?.delete) {
        throw new AcpCapabilityError("session/delete");
      }
      await this.runAgentRequest(() => this.requireV2Connection().deleteSession(sessionId));
      this.attachedSessions.delete(sessionId);
      this.state = {
        ...this.state,
        v2: {
          ...this.state.v2,
          sessions: this.state.v2.sessions.filter((session) => session.sessionId !== sessionId),
          sessionStates: Object.fromEntries(
            Object.entries(this.state.v2.sessionStates).filter(([id]) => id !== sessionId),
          ),
        },
      };
      if (this.state.activeSessionId === sessionId) {
        ++this.selectionGeneration;
        this.dispatch({ type: "session.selected", sessionId: undefined });
        this.settledActiveSessionId = undefined;
        this.options.onThreadIdChange?.(undefined);
      }
      this.dispatch({ type: "session.deleted", sessionId });
      return;
    }
    this.assertV1Protocol("session deletion");
    this.assertSessionWritable(sessionId);
    if (!hasAgentCapability(this.state.capabilities, "delete")) {
      throw new AcpCapabilityError("session/delete");
    }
    await this.runAgentRequest(() => this.requireConnection().deleteSession(sessionId));
    this.attachedSessions.delete(sessionId);
    this.dispatch({ type: "session.deleted", sessionId });
    if (this.settledActiveSessionId === sessionId) {
      ++this.selectionGeneration;
      this.settledActiveSessionId = undefined;
      this.options.onThreadIdChange?.(undefined);
    }
  }

  /** Explicitly resumes and selects a session. */
  async resumeSession(sessionId: string): Promise<void> {
    await this.selectSession(sessionId, { force: true, method: "resume" });
  }

  /** Forces session/load again so a read-only snapshot can reacquire write access. */
  async reloadSession(sessionId: string): Promise<void> {
    await this.selectSession(sessionId, { force: true, method: "auto" });
  }

  /** Closes a session without deleting its cached history. */
  async closeSession(sessionId: string): Promise<void> {
    if (this.v2Connection) {
      this.assertNotV2Child(sessionId, "session/close");
      this.assertV2SessionsSupported();
      await this.runAgentRequest(() => this.requireV2Connection().closeSession(sessionId));
      this.attachedSessions.delete(sessionId);
      this.dispatch({ type: "session.closed", sessionId });
      if (this.state.activeSessionId === sessionId) {
        ++this.selectionGeneration;
        this.dispatch({ type: "session.selected", sessionId: undefined });
        this.settledActiveSessionId = undefined;
        this.options.onThreadIdChange?.(undefined);
      }
      return;
    }
    if (!hasAgentCapability(this.state.capabilities, "close")) {
      throw new AcpCapabilityError("session/close");
    }
    await this.cancelPendingPermissions(sessionId);
    await this.runAgentRequest(() => this.requireConnection().closeSession(sessionId));
    this.attachedSessions.delete(sessionId);
    this.dispatch({ type: "session.closed", sessionId });
    if (this.state.activeSessionId === sessionId) {
      ++this.selectionGeneration;
      this.dispatch({ type: "session.selected", sessionId: undefined });
      this.settledActiveSessionId = undefined;
      this.options.onThreadIdChange?.(undefined);
    }
  }

  /** Sends one serialized ACP prompt turn and records its lifecycle. */
  async prompt(sessionId: string, prompt: ContentBlock[]): Promise<PromptResponse> {
    this.assertV1Protocol("prompt lifecycle");
    this.assertSessionWritable(sessionId);
    if (!this.attachedSessions.has(sessionId)) {
      throw new AcpError(
        "ACP_SESSION_NOT_ATTACHED",
        `ACP session '${sessionId}' is not attached to the current connection.`,
      );
    }
    const session = this.state.sessions[sessionId];
    if (session?.runState === "running" || session?.runState === "cancelling") {
      throw new AcpError("ACP_TURN_RUNNING", "An ACP prompt turn is already running.");
    }
    this.dispatch({ type: "session.prompt_started", sessionId });
    try {
      const response = await this.runAgentRequest(() =>
        this.requireConnection().prompt({ sessionId, prompt }),
      );
      this.dispatch({ type: "session.prompt_stopped", sessionId, response });
      this.compactInactiveSessions();
      return response;
    } catch (error) {
      this.dispatch({ type: "session.turn_failed", sessionId, error });
      this.compactInactiveSessions();
      this.reportError(error);
      throw error;
    }
  }

  /** Sends an ACP v2 prompt and resolves when the Agent acknowledges insertion. */
  async promptV2(
    sessionId: string,
    prompt: readonly AcpV2.ContentBlock[],
  ): Promise<AcpV2.PromptResponse> {
    if (!this.v2Connection) {
      throw new AcpError("ACP_WRONG_PROTOCOL", "promptV2 requires an ACP v2 connection.");
    }
    this.assertNotV2Child(sessionId, "session/prompt");
    this.assertV2SessionsSupported();
    if (prompt.length === 0)
      throw new AcpError("ACP_EMPTY_PROMPT", "ACP v2 prompts must not be empty.");
    const response = await this.runAgentRequest(() =>
      this.requireV2Connection().prompt({
        sessionId,
        prompt: [...prompt],
        idempotencyKey: crypto.randomUUID(),
      }),
    );
    return response;
  }

  /** Serializes and sends an assistant-ui user message with optimistic projection. */
  async sendMessage(message: AppendMessage): Promise<void> {
    if (this.v2Connection) {
      if (message.role !== "user") {
        throw new AcpError(
          "ACP_UNSUPPORTED_CONTENT",
          "ACP session/prompt only accepts user messages.",
        );
      }
      if (message.attachments?.length) {
        throw new AcpError(
          "ACP_V2_UNSUPPORTED_OPERATION",
          "ACP v2 composer attachments are not supported by the runtime yet.",
        );
      }
      const sessionId = this.state.activeSessionId ?? (await this.prepareSession());
      const blocks: AcpV2.ContentBlock[] = message.content.map((part) => {
        if (part.type !== "text") {
          throw new AcpError(
            "ACP_V2_UNSUPPORTED_OPERATION",
            `ACP v2 composer content '${part.type}' is not supported by the runtime yet.`,
          );
        }
        return { type: "text", text: part.text };
      });
      if (!blocks.length)
        throw new AcpError("ACP_EMPTY_PROMPT", "ACP v2 prompts must not be empty.");
      await this.promptV2(sessionId, blocks);
      return;
    }
    this.assertV1Protocol("prompt lifecycle");
    const sessionId = this.state.activeSessionId ?? (await this.prepareSession());
    this.assertSessionWritable(sessionId);
    const prompt = serializeAppendMessage(message, this.state.capabilities);
    this.commitPreparedSession(sessionId);
    const sentAt = Date.now();
    const messageId = `local:${sessionId}:${sentAt}:${Math.random().toString(36).slice(2)}`;
    this.dispatch({
      type: "message.optimistic",
      sessionId,
      message: {
        id: messageId,
        role: "user",
        createdAt: sentAt,
        sentAt,
        optimistic: true,
        pieces: prompt.map((content) => ({ type: "content" as const, content })),
        rawNotifications: [],
      },
    });
    this.pendingOutbound.set(sessionId, {
      messageId,
      prompt,
      buffered: [],
      echoDisabled: false,
      confirmed: false,
    });
    try {
      await this.prompt(sessionId, prompt);
      this.finishPendingOutbound(sessionId, true);
    } catch (error) {
      this.finishPendingOutbound(sessionId, false);
      this.dispatch({ type: "message.optimistic_failed", sessionId, messageId, error });
      throw error;
    }
  }

  private handleSessionUpdate(generation: number, notification: SessionNotification): void {
    if (generation !== this.connectionGeneration) return;
    const sessionId = notification.sessionId;
    if (
      !this.attachedSessions.has(sessionId) &&
      !this.loadingSessions.has(sessionId) &&
      !this.attachmentPromises.has(sessionId) &&
      !this.pendingOutbound.has(sessionId)
    ) {
      return;
    }
    const update = notification.update;
    const pending = this.pendingOutbound.get(sessionId);

    if (
      pending &&
      !this.loadingSessions.has(sessionId) &&
      update.sessionUpdate === "user_message_chunk" &&
      !pending.echoDisabled
    ) {
      const incomingId = update.messageId ?? undefined;
      if (pending.protocolMessageId && incomingId && pending.protocolMessageId !== incomingId) {
        this.flushBufferedOutbound(sessionId);
        pending.echoDisabled = true;
        this.dispatch({ type: "session.update", notification });
        return;
      }
      pending.protocolMessageId ??= incomingId;
      pending.buffered.push(notification);
      const relation = echoRelation(pending.prompt, pending.buffered);
      if (relation === "equal") {
        this.dispatch({
          type: "message.optimistic_confirmed",
          sessionId,
          messageId: pending.messageId,
          protocolMessageId: pending.protocolMessageId,
          notifications: pending.buffered,
        });
        pending.buffered = [];
        pending.confirmed = true;
        pending.echoDisabled = true;
      } else if (relation === "different") {
        this.flushBufferedOutbound(sessionId);
        pending.echoDisabled = true;
      }
      return;
    }

    if (pending && update.sessionUpdate !== "user_message_chunk") {
      this.flushEchoBoundary(sessionId);
    }
    this.dispatch({ type: "session.update", notification });
  }

  private flushEchoBoundary(sessionId: string): void {
    const pending = this.pendingOutbound.get(sessionId);
    if (!pending?.buffered.length) return;
    this.flushBufferedOutbound(sessionId);
    pending.echoDisabled = true;
  }

  private flushBufferedOutbound(sessionId: string): void {
    const pending = this.pendingOutbound.get(sessionId);
    if (!pending) return;
    for (const notification of pending.buffered) {
      this.dispatch({ type: "session.update", notification });
    }
    pending.buffered = [];
  }

  private finishPendingOutbound(sessionId: string, succeeded: boolean): void {
    const pending = this.pendingOutbound.get(sessionId);
    if (!pending) return;
    this.flushBufferedOutbound(sessionId);
    if (succeeded && !pending.confirmed) {
      this.dispatch({
        type: "message.optimistic_confirmed",
        sessionId,
        messageId: pending.messageId,
      });
    }
    this.pendingOutbound.delete(sessionId);
    this.compactInactiveSessions();
  }

  /** Cancels pending permissions and the active prompt turn for a session. */
  async cancel(sessionId: string): Promise<void> {
    if (this.v2Connection) {
      this.assertV2SessionsSupported();
      const parent = this.findV2Parent(sessionId);
      if (parent && parent.capabilities?.cancel == null) {
        throw new AcpCapabilityError("subagent session/cancel");
      }
      await this.requireV2Connection().cancel(sessionId);
      return;
    }
    this.assertV1Protocol("prompt cancellation");
    this.dispatch({ type: "session.cancel_started", sessionId });
    await this.cancelPendingPermissions(sessionId);
    await this.requireConnection().cancel(sessionId);
  }

  async cancelV2ToolCall(sessionId: string, toolCallId: string): Promise<void> {
    if (!this.v2Connection) {
      throw new AcpError(
        "ACP_WRONG_PROTOCOL",
        "ACP v2 tool cancellation requires a v2 connection.",
      );
    }
    const tool = this.state.v2?.sessionStates[sessionId]?.tools[toolCallId];
    if (tool?.value.capabilities?.cancel == null) {
      throw new AcpCapabilityError("tool_call/cancel");
    }
    await this.runAgentRequest(() =>
      this.requireV2Connection().cancelToolCall(sessionId, toolCallId),
    );
  }

  async cancelV2Terminal(sessionId: string, terminalId: string): Promise<void> {
    if (!this.v2Connection) {
      throw new AcpError(
        "ACP_WRONG_PROTOCOL",
        "ACP v2 terminal cancellation requires a v2 connection.",
      );
    }
    const terminal = this.state.v2?.sessionStates[sessionId]?.terminals[terminalId];
    if (terminal?.capabilities?.cancel == null) {
      throw new AcpCapabilityError("terminal/cancel");
    }
    await this.runAgentRequest(() =>
      this.requireV2Connection().cancelTerminal(sessionId, terminalId),
    );
  }

  private async cancelPendingPermissions(sessionId: string): Promise<void> {
    for (const [toolCallId, permission] of Object.entries(
      this.state.sessions[sessionId]?.permissions ?? {},
    )) {
      if (permission.status === "pending") await this.replyToPermission(sessionId, toolCallId);
    }
  }

  /** Changes a session mode when modes were advertised by the agent. */
  async setMode(sessionId: string, modeId: string): Promise<void> {
    this.assertV1Protocol("session modes");
    this.assertSessionWritable(sessionId);
    if (!this.state.sessions[sessionId]?.modes) {
      throw new AcpCapabilityError("session/set_mode");
    }
    await this.runAgentRequest(() =>
      this.requireConnection().setSessionMode({ sessionId, modeId }),
    );
  }

  /** Changes an advertised session configuration option. */
  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<void> {
    if (this.v2Connection) {
      this.assertNotV2Child(sessionId, "session/set_config_option");
      const session = this.state.v2?.sessionStates[sessionId];
      const option = session?.configOptions.find((candidate) => candidate.configId === configId);
      if (!option) throw new AcpCapabilityError("session/set_config_option");
      if (option.type !== "boolean" && option.type !== "select") {
        throw new AcpError(
          "ACP_V2_UNSUPPORTED_OPERATION",
          `ACP v2 configuration type '${option.type}' is not supported by the runtime yet.`,
        );
      }
      if (option.type === "boolean" && typeof value !== "boolean") {
        throw new AcpError(
          "ACP_INVALID_CONFIG_OPTION",
          "This ACP v2 option requires a boolean value.",
        );
      }
      if (option.type === "select" && typeof value !== "string") {
        throw new AcpError(
          "ACP_INVALID_CONFIG_OPTION",
          "This ACP v2 option requires a string value.",
        );
      }
      const response = await this.requireV2Connection().setConfigOption(
        option.type === "boolean"
          ? { sessionId, configId, type: "boolean", value: value as boolean }
          : { sessionId, configId, type: "id", value: value as string },
      );
      const state = session ?? createAcpV2SessionState(sessionId);
      this.state = {
        ...this.state,
        v2: {
          ...this.state.v2!,
          sessionStates: {
            ...this.state.v2!.sessionStates,
            [sessionId]: { ...state, configOptions: response.configOptions },
          },
        },
      };
      for (const listener of this.listeners) listener();
      return;
    }
    this.assertV1Protocol("session configuration options");
    this.assertSessionWritable(sessionId);
    if (!this.state.sessions[sessionId]?.configOptions.some((option) => option.id === configId)) {
      throw new AcpCapabilityError("session/set_config_option");
    }
    const response = await this.runAgentRequest(() =>
      this.requireConnection().setSessionConfigOption({
        sessionId,
        configId,
        value,
      } as SetSessionConfigOptionRequest),
    );
    this.dispatch({
      type: "session.config_options",
      sessionId,
      configOptions: response.configOptions,
    });
  }

  private assertSessionWritable(sessionId: string): void {
    const access = this.state.sessions[sessionId]?.access;
    if (access?.mode !== "read-only") return;
    throw new AcpError(
      "ACP_SESSION_READ_ONLY",
      access.reason
        ? `ACP session '${sessionId}' is read-only: ${access.reason}.`
        : `ACP session '${sessionId}' is read-only.`,
    );
  }

  private assertV1Protocol(operation: string): void {
    if (this.state.protocolVersion === 2) {
      throw new AcpError(
        "ACP_V2_UNSUPPORTED_OPERATION",
        `ACP v2 ${operation} is not implemented in this phase.`,
      );
    }
  }

  private assertV2SessionsSupported(): void {
    if (
      this.state.protocolVersion === 2 &&
      this.state.v2?.initializeResponse.capabilities?.session == null
    ) {
      throw new AcpCapabilityError("ACP v2 sessions");
    }
  }

  private findV2Parent(childSessionId: string): AcpV2.SubagentUpdate | undefined {
    return Object.values(this.state.v2?.sessionStates ?? {})
      .map((session) => session.subagents[childSessionId])
      .find((association) => association !== undefined);
  }

  private assertNotV2Child(sessionId: string, operation: string): void {
    if (this.findV2Parent(sessionId)) {
      throw new AcpError(
        "ACP_V2_CHILD_SESSION_RESTRICTED",
        `ACP v2 does not allow '${operation}' on a child session.`,
      );
    }
  }

  private requireV2Connection(allowAuthenticationRequest = false): AcpV2ClientConnection {
    if (!this.v2Connection || this.v2Connection.signal.aborted) {
      throw new AcpError("ACP_DISCONNECTED", "ACP v2 connection is not ready.");
    }
    if (this.state.connectionStatus === "auth-required" && !allowAuthenticationRequest) {
      throw new AcpError(
        "ACP_V2_UNSUPPORTED_OPERATION",
        "ACP v2 authentication is not implemented in this phase.",
      );
    }
    return this.v2Connection;
  }

  private waitForPermission(
    request: Parameters<
      NonNullable<Parameters<AcpClientAdapter["connect"]>[0]["handlers"]["requestPermission"]>
    >[0],
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    this.dispatch({ type: "permission.requested", request });
    return new Promise((resolve, reject) => {
      const key = `${request.sessionId}:${request.toolCall.toolCallId}`;
      const abort = () => {
        const response: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
        this.permissionWaiters.delete(key);
        this.dispatch({
          type: "permission.resolved",
          sessionId: request.sessionId,
          toolCallId: request.toolCall.toolCallId,
          response,
        });
        this.compactInactiveSessions();
        signal.removeEventListener("abort", abort);
        resolve(response);
      };
      this.permissionWaiters.set(key, {
        resolve: (response) => {
          signal.removeEventListener("abort", abort);
          resolve(response);
        },
        reject: (error) => {
          signal.removeEventListener("abort", abort);
          reject(toError(error));
        },
      });
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  }

  /** Resolves a pending permission, or cancels it when optionId is omitted. */
  async replyToPermission(sessionId: string, toolCallId: string, optionId?: string): Promise<void> {
    this.assertV1Protocol("permission requests");
    const key = `${sessionId}:${toolCallId}`;
    const waiter = this.permissionWaiters.get(key);
    if (!waiter) return;
    const response: RequestPermissionResponse = optionId
      ? { outcome: { outcome: "selected", optionId } }
      : { outcome: { outcome: "cancelled" } };
    this.permissionWaiters.delete(key);
    this.dispatch({ type: "permission.resolved", sessionId, toolCallId, response });
    waiter.resolve(response);
    this.compactInactiveSessions();
  }

  /** Permanently disposes the controller and rejects pending permission requests. */
  dispose(): void {
    this.disposed = true;
    this.disconnectTransport(new AcpError("ACP_DISPOSED", "Controller disposed"));
    this.listeners.clear();
  }

  /** Disconnects the current transport while allowing a later reconnect. */
  disconnect(): void {
    this.disconnectTransport(new AcpError("ACP_DISCONNECTED", "ACP disconnected"));
  }

  private disconnectTransport(reason?: unknown): void {
    ++this.connectionGeneration;
    this.abortController?.abort(reason);
    this.connection?.close(reason);
    this.v2Connection?.close(reason);
    this.connection = undefined;
    this.v2Connection = undefined;
    this.attachedSessions.clear();
    this.attachmentPromises.clear();
    this.loadingSessions.clear();
    for (const waiter of this.permissionWaiters.values()) waiter.reject(reason);
    this.permissionWaiters.clear();
    for (const waiter of this.v2InteractionWaiters.values()) {
      waiter.resolve(
        waiter.kind === "permission" ? { outcome: { outcome: "cancelled" } } : { action: "cancel" },
      );
    }
    this.v2InteractionWaiters.clear();
  }

  private requireConnection(): AcpClientConnection {
    if (!this.connection || this.connection.signal.aborted) {
      throw new AcpError("ACP_NOT_CONNECTED", "ACP is not connected.");
    }
    return this.connection;
  }
}
