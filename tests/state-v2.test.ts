import type * as AcpV2 from "@agentclientprotocol/sdk/experimental/v2";
import { describe, expect, it } from "vitest";
import { projectAcpV2SessionMessages } from "../src/core/projection";
import { createAcpV2SessionState, reduceAcpV2SessionState } from "../src/core/state-v2";

const update = (
  sessionUpdate: AcpV2.SessionUpdate,
  sessionId = "s1",
): AcpV2.UpdateSessionNotification => ({ sessionId, update: sessionUpdate });

describe("ACP v2 session state", () => {
  it("applies message upserts, chunk appends, metadata patches, and retains raw notifications", () => {
    let state = createAcpV2SessionState("s1");
    state = reduceAcpV2SessionState(
      state,
      update({
        sessionUpdate: "agent_message",
        messageId: "m1",
        content: [{ type: "text", text: "hello" }],
        _meta: { trace: "one", retained: true },
      }),
    );
    state = reduceAcpV2SessionState(
      state,
      update({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: " world" },
      }),
    );
    state = reduceAcpV2SessionState(
      state,
      update({ sessionUpdate: "agent_message", messageId: "m1", _meta: { trace: null, next: 2 } }),
    );
    expect(state.messages[0]).toMatchObject({
      messageId: "m1",
      content: [
        { type: "text", text: "hello" },
        { type: "text", text: " world" },
      ],
      metadata: { retained: true, next: 2 },
    });
    expect(state.rawNotifications).toHaveLength(3);
  });

  it("patches tool calls and replaces/removes plans while preserving future variants", () => {
    let state = createAcpV2SessionState("s1");
    state = reduceAcpV2SessionState(
      state,
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "in_progress",
        _meta: { a: 1 },
      }),
    );
    state = reduceAcpV2SessionState(
      state,
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        title: "Read",
        _meta: { a: null },
      }),
    );
    state = reduceAcpV2SessionState(
      state,
      update({
        sessionUpdate: "plan_update",
        plan: { type: "markdown", planId: "p1", content: "Plan" },
      }),
    );
    state = reduceAcpV2SessionState(state, update({ sessionUpdate: "plan_removed", planId: "p1" }));
    const future = update({ sessionUpdate: "_future_v2_update", payload: { value: 1 } });
    state = reduceAcpV2SessionState(state, future);
    expect(state.tools.t1?.value).toMatchObject({
      status: "in_progress",
      title: "Read",
      _meta: {},
    });
    expect(state.plans).toEqual({});
    expect(state.unhandledNotifications).toEqual([future]);
    expect(state.rawNotifications.at(-1)).toEqual(future);
  });

  it("keeps foreground and background state native and projects v2 message IDs", () => {
    let state = createAcpV2SessionState("s1");
    state = reduceAcpV2SessionState(
      state,
      update({
        sessionUpdate: "agent_thought",
        messageId: "thought-1",
        content: [{ type: "text", text: "reason" }],
      }),
    );
    state = reduceAcpV2SessionState(
      state,
      update({
        sessionUpdate: "state_update",
        state: "running",
        background: [{ type: "tool_call", toolCallId: "t1" }],
      }),
    );
    expect(state.foreground.state).toBe("running");
    expect(state.background).toEqual([{ type: "tool_call", toolCallId: "t1" }]);
    expect(projectAcpV2SessionMessages(state)[0]).toMatchObject({
      id: "thought-1",
      role: "assistant",
      content: [{ type: "reasoning", text: "reason" }],
      metadata: { custom: { acp: { protocolVersion: 2, messageId: "thought-1" } } },
    });
  });

  it("upserts inter-session messages and retains native child relationships", () => {
    let state = createAcpV2SessionState("parent");
    state = reduceAcpV2SessionState(
      state,
      update({
        sessionUpdate: "subagent_update",
        sessionId: "child",
        title: "Research",
        capabilities: { cancel: {} },
        state: { state: "running" },
      }),
    );
    state = reduceAcpV2SessionState(
      state,
      update({ sessionUpdate: "subagent_update", sessionId: "child", title: null }),
    );
    state = reduceAcpV2SessionState(
      state,
      update({
        sessionUpdate: "session_message",
        messageId: "inter-session-1",
        senderSessionId: "child",
        recipientSessionId: "parent",
        content: [{ type: "text", text: "result" }],
        _meta: { trace: "first" },
      }),
    );
    state = reduceAcpV2SessionState(
      state,
      update({
        sessionUpdate: "session_message_chunk",
        messageId: "inter-session-1",
        content: { type: "text", text: " continued" },
      }),
    );
    expect(state.subagents.child).toMatchObject({
      sessionId: "child",
      capabilities: { cancel: {} },
      state: { state: "running" },
    });
    expect(state.subagents.child).not.toHaveProperty("title");
    expect(state.sessionMessages["inter-session-1"]?.content).toEqual([
      { type: "text", text: "result" },
      { type: "text", text: " continued" },
    ]);
    expect(projectAcpV2SessionMessages(state).at(-1)?.content).toContainEqual(
      expect.objectContaining({ name: "acp-v2-session-message" }),
    );
  });

  it("does not project cancelled or failed v2 work as a completed assistant turn", () => {
    let state = createAcpV2SessionState("s1");
    state = reduceAcpV2SessionState(
      state,
      update({
        sessionUpdate: "agent_message",
        messageId: "m1",
        content: [{ type: "text", text: "partial" }],
      }),
    );
    state = reduceAcpV2SessionState(
      state,
      update({ sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" }),
    );
    expect(projectAcpV2SessionMessages(state)[0]?.status).toEqual({
      type: "incomplete",
      reason: "cancelled",
    });
  });
});
