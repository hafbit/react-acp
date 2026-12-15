import type * as AcpV2 from "@agentclientprotocol/sdk/experimental/v2";
import type { AcpV2MessageRecord, AcpV2SessionState } from "./types";

const mergeMetadata = (
  previous: Readonly<Record<string, unknown>>,
  patch: Record<string, unknown> | null | undefined,
): Readonly<Record<string, unknown>> => {
  if (patch === undefined) return previous;
  if (patch === null) return {};
  const next = { ...previous };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
};

/** Creates an empty protocol-native state snapshot for an ACP v2 session. */
export const createAcpV2SessionState = (sessionId: string): AcpV2SessionState => ({
  sessionId,
  foreground: { state: "unknown" },
  background: null,
  messages: [],
  tools: {},
  plans: {},
  terminals: {},
  terminalOutputChunks: {},
  timeline: [],
  configOptions: [],
  availableCommands: [],
  subagents: {},
  sessionMessages: {},
  rawNotifications: [],
  unhandledNotifications: [],
  replayComplete: false,
  pendingInteractions: [],
});

const upsertMessage = (
  state: AcpV2SessionState,
  messageId: string,
  role: AcpV2MessageRecord["role"],
  notification: AcpV2.UpdateSessionNotification,
  operation: "replace" | "append",
  content?: readonly AcpV2.ContentBlock[] | null,
  metadataPatch?: Record<string, unknown> | null,
): AcpV2SessionState => {
  const existing = state.messages.find((message) => message.messageId === messageId);
  const current: AcpV2MessageRecord = existing ?? {
    messageId,
    role,
    content: [],
    metadata: {},
    rawNotifications: [],
  };
  const nextContent =
    operation === "append"
      ? [...current.content, ...(content ?? [])]
      : content === undefined
        ? current.content
        : content === null
          ? []
          : [...content];
  const nextMessage: AcpV2MessageRecord = {
    ...current,
    role,
    content: nextContent,
    metadata: mergeMetadata(current.metadata, metadataPatch),
    rawNotifications: [...current.rawNotifications, notification],
  };
  const wasPresent = existing !== undefined;
  return {
    ...state,
    messages: wasPresent
      ? state.messages.map((message) => (message.messageId === messageId ? nextMessage : message))
      : [...state.messages, nextMessage],
    timeline: wasPresent ? state.timeline : [...state.timeline, { type: "message", id: messageId }],
  };
};

const patchTool = (
  state: AcpV2SessionState,
  incoming: AcpV2.ToolCallUpdate,
  notification: AcpV2.UpdateSessionNotification,
): AcpV2SessionState => {
  const previous = state.tools[incoming.toolCallId];
  const merged = { ...(previous?.value ?? {}), ...incoming };
  const value = {
    ...merged,
    _meta: mergeMetadata(previous?.value._meta ?? {}, incoming._meta),
  } as AcpV2.ToolCallUpdate;
  const tool = {
    toolCallId: incoming.toolCallId,
    value,
    rawNotifications: [...(previous?.rawNotifications ?? []), notification],
  };
  return {
    ...state,
    tools: { ...state.tools, [incoming.toolCallId]: tool },
    timeline: previous
      ? state.timeline
      : [...state.timeline, { type: "tool", id: incoming.toolCallId }],
  };
};

/** Applies one native ACP v2 notification with its patch/upsert semantics. */
export const reduceAcpV2SessionState = (
  input: AcpV2SessionState | undefined,
  notification: AcpV2.UpdateSessionNotification,
): AcpV2SessionState => {
  let state = input ?? createAcpV2SessionState(notification.sessionId);
  const update = notification.update;
  switch (update.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk":
      const chunk = update as AcpV2.ContentChunk & {
        sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk";
      };
      state = upsertMessage(
        state,
        chunk.messageId,
        chunk.sessionUpdate === "user_message_chunk"
          ? "user"
          : chunk.sessionUpdate === "agent_thought_chunk"
            ? "thought"
            : "assistant",
        notification,
        "append",
        [chunk.content],
        undefined,
      );
      break;
    case "user_message":
    case "agent_message":
    case "agent_thought":
      const upsert = update as (AcpV2.UserMessage | AcpV2.AgentMessage | AcpV2.AgentThought) & {
        sessionUpdate: "user_message" | "agent_message" | "agent_thought";
      };
      state = upsertMessage(
        state,
        upsert.messageId,
        upsert.sessionUpdate === "user_message"
          ? "user"
          : upsert.sessionUpdate === "agent_thought"
            ? "thought"
            : "assistant",
        notification,
        "replace",
        upsert.content,
        upsert._meta,
      );
      break;
    case "state_update":
      const snapshot = update as AcpV2.StateUpdate & { sessionUpdate: "state_update" };
      const background = snapshot.background;
      state = {
        ...state,
        foreground: snapshot,
        ...(snapshot.state === "running" || snapshot.state === "idle"
          ? { background: Array.isArray(background) ? background : null }
          : {}),
      };
      break;
    case "tool_call_update":
      state = patchTool(state, update as AcpV2.ToolCallUpdate, notification);
      break;
    case "tool_call_content_chunk": {
      const chunk = update as AcpV2.ToolCallContentChunk;
      const previous = state.tools[chunk.toolCallId];
      const toolUpdate = {
        toolCallId: chunk.toolCallId,
        content: [chunk.content],
      } as AcpV2.ToolCallUpdate;
      const merged = previous
        ? {
            ...previous.value,
            content: [...(previous.value.content ?? []), chunk.content],
          }
        : toolUpdate;
      state = {
        ...state,
        tools: {
          ...state.tools,
          [chunk.toolCallId]: {
            toolCallId: chunk.toolCallId,
            value: merged,
            rawNotifications: [...(previous?.rawNotifications ?? []), notification],
          },
        },
        timeline: previous
          ? state.timeline
          : [...state.timeline, { type: "tool", id: chunk.toolCallId }],
      };
      break;
    }
    case "plan_update":
      const plan = update as AcpV2.PlanUpdate & { sessionUpdate: "plan_update" };
      state = { ...state, plans: { ...state.plans, [plan.plan.planId]: plan.plan } };
      break;
    case "plan_removed": {
      const plan = update as AcpV2.PlanRemoved & { sessionUpdate: "plan_removed" };
      const plans = { ...state.plans };
      delete plans[plan.planId];
      state = { ...state, plans };
      break;
    }
    case "terminal_update":
      const terminal = update as AcpV2.TerminalUpdate & { sessionUpdate: "terminal_update" };
      state = { ...state, terminals: { ...state.terminals, [terminal.terminalId]: terminal } };
      break;
    case "terminal_output_chunk":
      const output = update as AcpV2.TerminalOutputChunk;
      state = {
        ...state,
        terminalOutputChunks: {
          ...state.terminalOutputChunks,
          [output.terminalId]: [
            ...(state.terminalOutputChunks[output.terminalId] ?? []),
            output.data,
          ],
        },
      };
      break;
    case "available_commands_update":
      state = {
        ...state,
        availableCommands: (update as AcpV2.AvailableCommandsUpdate).availableCommands,
      };
      break;
    case "config_option_update":
      state = { ...state, configOptions: (update as AcpV2.ConfigOptionUpdate).configOptions };
      break;
    case "session_info_update":
      const infoUpdate = update as AcpV2.SessionInfoUpdate;
      state = {
        ...state,
        info: {
          ...(state.info ?? { sessionId: state.sessionId }),
          ...(infoUpdate.title !== undefined ? { title: infoUpdate.title } : {}),
          ...(infoUpdate.updatedAt !== undefined ? { updatedAt: infoUpdate.updatedAt } : {}),
          ...(infoUpdate._meta !== undefined
            ? { _meta: mergeMetadata(state.info?._meta ?? {}, infoUpdate._meta) }
            : {}),
        },
      };
      break;
    case "usage_update":
      {
        const incoming = update as AcpV2.UsageUpdate;
        const previous = state.usage;
        const usage = { ...(previous ?? {}), ...incoming };
        if (incoming.used === null) delete usage.used;
        if (incoming.size === null) delete usage.size;
        if (incoming.cost === null) delete usage.cost;
        usage._meta = mergeMetadata(previous?._meta ?? {}, incoming._meta);
        state = { ...state, usage };
      }
      break;
    case "subagent_update": {
      const subagent = update as AcpV2.SubagentUpdate;
      const previous = state.subagents[subagent.sessionId];
      const next = { ...(previous ?? { sessionId: subagent.sessionId }), ...subagent };
      for (const key of [
        "title",
        "description",
        "capabilities",
        "state",
        "cwd",
        "additionalDirectories",
      ] as const) {
        if (subagent[key] === null) Reflect.deleteProperty(next, key);
      }
      if (subagent._meta !== undefined) {
        next._meta = mergeMetadata(previous?._meta ?? {}, subagent._meta);
      }
      state = { ...state, subagents: { ...state.subagents, [subagent.sessionId]: next } };
      break;
    }
    case "session_message": {
      const incoming = update as AcpV2.SessionMessage;
      const previous = state.sessionMessages[incoming.messageId];
      const next = { ...(previous ?? { messageId: incoming.messageId }), ...incoming };
      if (incoming.content === null) delete next.content;
      for (const key of [
        "senderSessionId",
        "recipientSessionId",
        "senderMessageId",
        "recipientMessageId",
      ] as const) {
        if (incoming[key] === null) Reflect.deleteProperty(next, key);
      }
      next._meta = mergeMetadata(previous?._meta ?? {}, incoming._meta);
      state = {
        ...state,
        sessionMessages: { ...state.sessionMessages, [incoming.messageId]: next },
      };
      break;
    }
    case "session_message_chunk": {
      const incoming = update as AcpV2.SessionMessageChunk;
      const previous = state.sessionMessages[incoming.messageId];
      const next: AcpV2.SessionMessage = {
        ...(previous ?? { messageId: incoming.messageId }),
        content: [...(previous?.content ?? []), incoming.content],
      };
      state = {
        ...state,
        sessionMessages: { ...state.sessionMessages, [incoming.messageId]: next },
      };
      break;
    }
    case "replay_complete":
      state = { ...state, replayComplete: true };
      break;
    default:
      state = { ...state, unhandledNotifications: [...state.unhandledNotifications, notification] };
  }
  return { ...state, rawNotifications: [...state.rawNotifications, notification] };
};
