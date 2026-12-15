import {
  agent as v1Agent,
  methods as v1Methods,
  ndJsonStream as v1NdJsonStream,
} from "@agentclientprotocol/sdk";
import {
  agent as v2Agent,
  agentProtocolRouter,
  methods as v2Methods,
  ndJsonStream as v2NdJsonStream,
  RequestError as V2RequestError,
} from "@agentclientprotocol/sdk/experimental/v2";
import type * as AcpV2 from "@agentclientprotocol/sdk/experimental/v2";
import type { AcpStreamFactory, AcpV2StreamFactory } from "../src/core/types";
import { describe, expect, it } from "vitest";
import { AcpThreadController } from "../src/core/controller";

const makeV1Pair = () => {
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
  const connectAgent = () =>
    v1Agent({ name: "v1-fixture" })
      .onRequest(v1Methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
      }))
      .onRequest(v1Methods.agent.session.list, () => ({ sessions: [] }))
      .connect(v1NdJsonStream(agentToClient.writable, clientToAgent.readable));
  return {
    stream: () => v1NdJsonStream(clientToAgent.writable, agentToClient.readable),
    connectAgent,
  };
};

const makeV2Pair = (
  initialization: (params: AcpV2.InitializeRequest) => AcpV2.InitializeResponse = () => ({
    protocolVersion: 2,
    info: { name: "v2-fixture", version: "1" },
    capabilities: { session: { delete: {} } },
  }),
) => {
  let authenticated = false;
  let cancelCount = 0;
  let toolCancelCount = 0;
  let terminalCancelCount = 0;
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
  const app = v2Agent({ name: "v2-fixture" })
    .onRequest(v2Methods.agent.initialize, ({ params }) => initialization(params))
    .onRequest(v2Methods.agent.session.new, () => ({ sessionId: "v2-created" }))
    .onRequest(v2Methods.agent.session.list, () => ({
      sessions: [{ sessionId: "v2-listed", cwd: "/workspace", title: "Listed" }],
    }))
    .onRequest(v2Methods.agent.session.resume, async ({ params, client }) => {
      await client.notify(v2Methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "_future_update", payload: { retained: true } },
      });
      await client.notify(v2Methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cancel-tool",
          capabilities: { cancel: {} },
        },
      });
      await client.notify(v2Methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "terminal_update",
          terminalId: "cancel-terminal",
          capabilities: { cancel: {} },
        },
      });
      await client.notify(v2Methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "replay_complete" },
      });
      await client.notify(v2Methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "state_update", state: "idle" },
      });
      return {};
    })
    .onRequest(v2Methods.agent.session.close, () => ({}))
    .onRequest(v2Methods.agent.session.delete, () => ({}))
    .onRequest(v2Methods.agent.auth.status, () => ({
      state: authenticated ? "authenticated" : "unauthenticated",
    }))
    .onRequest(v2Methods.agent.auth.login, () => {
      authenticated = true;
      return {};
    })
    .onRequest(v2Methods.agent.auth.logout, () => {
      authenticated = false;
      return {};
    })
    .onNotification(v2Methods.agent.session.cancel, () => {
      cancelCount += 1;
    })
    .onRequest(v2Methods.agent.toolCall.cancel, () => {
      toolCancelCount += 1;
      return {};
    })
    .onRequest(v2Methods.agent.terminal.cancel, () => {
      terminalCancelCount += 1;
      return {};
    })
    .onRequest(v2Methods.agent.session.prompt, async ({ params, client }) => {
      await client.request(v2Methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        title: "Run tool",
        subject: { type: "tool_call", toolCall: { toolCallId: "tool-1" } },
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
      });
      await client.notify(v2Methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "user_message",
          messageId: "prompt-user",
          content: params.prompt,
        },
      });
      await client.notify(v2Methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message",
          messageId: "prompt-answer",
          content: [{ type: "text", text: "acknowledged" }],
        },
      });
      await client.notify(v2Methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
      });
      return { messageId: "prompt-user" };
    });
  const v1 = v1Agent({ name: "dual-v1-fixture" }).onRequest(v1Methods.agent.initialize, () => ({
    protocolVersion: 1,
    agentCapabilities: {},
    authMethods: [],
  }));
  agentProtocolRouter()
    .withV1(v1)
    .withV2(app)
    .connect(v2NdJsonStream(agentToClient.writable, clientToAgent.readable));
  return {
    stream: () => v2NdJsonStream(clientToAgent.writable, agentToClient.readable),
    get cancelCount() {
      return cancelCount;
    },
    get toolCancelCount() {
      return toolCancelCount;
    },
    get terminalCancelCount() {
      return terminalCancelCount;
    },
  };
};

const streamController = (
  createStream: () => ReturnType<typeof makeV2Pair>["stream"] extends () => infer S ? S : never,
  protocolVersion: 1 | 2 = 1,
  supportsV1Fallback = false,
) => {
  const connection =
    protocolVersion === 1
      ? { type: "stream" as const, createStream: createStream as unknown as AcpStreamFactory }
      : supportsV1Fallback
        ? {
            type: "stream" as const,
            createStream: createStream as unknown as AcpStreamFactory,
            createV2Stream: createStream as unknown as AcpV2StreamFactory,
          }
        : { type: "v2-stream" as const, createV2Stream: createStream as AcpV2StreamFactory };
  return new AcpThreadController({
    connection,
    workspace: { cwd: "/workspace" },
    protocolVersion,
  });
};

describe("ACP v2 protocol phase one", () => {
  it("initializes v1 by default", async () => {
    const pair = makeV1Pair();
    const agent = pair.connectAgent();
    const controller = streamController(pair.stream);
    await controller.connect();
    expect(controller.getState().protocolVersion).toBe(1);
    expect(controller.getState().initializeResponse?.protocolVersion).toBe(1);
    controller.dispose();
    agent.close();
  });

  it("negotiates v2 with a dual-version agent and preserves unknown notifications", async () => {
    const pair = makeV2Pair();
    const controller = streamController(pair.stream, 2);
    await controller.connect();
    expect(controller.getState().protocolVersion).toBe(2);
    expect(controller.getState().v2?.initializeResponse.protocolVersion).toBe(2);
    expect(controller.getState().v2?.sessions[0]?.sessionId).toBe("v2-listed");
    await controller.resumeSession("v2-listed");
    expect(controller.getState().v2?.rawNotifications).toContainEqual({
      sessionId: "v2-listed",
      update: { sessionUpdate: "_future_update", payload: { retained: true } },
    });
    expect(controller.getState().v2?.sessionStates["v2-listed"]?.replayComplete).toBe(true);
    await controller.cancelV2ToolCall("v2-listed", "cancel-tool");
    await controller.cancelV2Terminal("v2-listed", "cancel-terminal");
    expect(pair.toolCancelCount).toBe(1);
    expect(pair.terminalCancelCount).toBe(1);
    expect(await controller.createSession()).toBe("v2-created");
    await controller.closeSession("v2-created");
    const promptPending = controller.promptV2("v2-created", [{ type: "text", text: "hello" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const permission = controller.getState().v2?.pendingInteractions[0];
    expect(permission?.kind).toBe("permission");
    expect(controller.getState().v2?.sessionStates["v2-created"]?.pendingInteractions).toHaveLength(
      1,
    );
    if (!permission) throw new Error("Expected a pending v2 permission.");
    controller.replyToV2Permission(permission.requestId as string | number, "allow-once");
    const prompt = await promptPending;
    expect(prompt.messageId).toBe("prompt-user");
    expect(controller.getState().v2?.sessionStates["v2-created"]?.messages).toHaveLength(2);
    await controller.cancel("v2-created");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pair.cancelCount).toBe(1);
    await controller.deleteSession("v2-created");
    expect(
      controller.getState().v2?.sessions.some(({ sessionId }) => sessionId === "v2-created"),
    ).toBe(false);
    await expect(controller.prompt("v2-created", [])).rejects.toMatchObject({
      code: "ACP_V2_UNSUPPORTED_OPERATION",
    });
    controller.dispose();
  });

  it("uses v2 auth/status and auth/login when authentication is required", async () => {
    const pair = makeV2Pair(() => ({
      protocolVersion: 2,
      info: { name: "v2-auth-fixture", version: "1" },
      capabilities: { session: {}, auth: { status: {} } },
      authMethods: [{ type: "agent", methodId: "account", name: "Sign in" }],
    }));
    const controller = streamController(pair.stream, 2);
    await controller.connect();
    expect(controller.getState().connectionStatus).toBe("auth-required");
    await controller.authenticate("account");
    expect(controller.getState().connectionStatus).toBe("ready");
    await controller.logout();
    expect(controller.getState().connectionStatus).toBe("auth-required");
    controller.dispose();
  });

  it("replays the selected v2 session after reconnect without cancelling host work", async () => {
    const pairs: ReturnType<typeof makeV2Pair>[] = [];
    const controller = streamController(() => {
      const pair = makeV2Pair();
      pairs.push(pair);
      return pair.stream();
    }, 2);
    await controller.connect();
    await controller.selectSession("v2-listed");
    expect(controller.getState().v2?.sessionStates["v2-listed"]?.rawNotifications).toHaveLength(5);
    await controller.reconnect();
    expect(pairs).toHaveLength(2);
    expect(controller.getState().activeSessionId).toBe("v2-listed");
    expect(controller.getState().v2?.sessionStates["v2-listed"]?.rawNotifications).toHaveLength(5);
    expect(pairs.every((pair) => pair.cancelCount === 0)).toBe(true);
    controller.dispose();
  });

  it("reconnects with a fresh v1 stream when a v1-only agent rejects the v2 response shape", async () => {
    const connections: Array<ReturnType<ReturnType<typeof makeV1Pair>["connectAgent"]>> = [];
    let connects = 0;
    const controller = streamController(
      () => {
        connects += 1;
        const pair = makeV1Pair();
        const connection = pair.connectAgent();
        connections.push(connection);
        return pair.stream();
      },
      2,
      true,
    );
    await controller.connect();
    expect(connects).toBe(2);
    expect(controller.getState().protocolVersion).toBe(1);
    controller.dispose();
    for (const connection of connections) connection.close();
  });

  it("does not fall back when the v2 agent reports no compatible version", async () => {
    const pair = makeV2Pair(() => {
      throw V2RequestError.unsupportedProtocolVersion(2, [1]);
    });
    let connects = 0;
    const controller = streamController(() => {
      connects += 1;
      return pair.stream();
    }, 2);
    await expect(controller.connect()).rejects.toBeDefined();
    expect(connects).toBe(1);
    expect(controller.getState().protocolVersion).toBeUndefined();
    controller.dispose();
  });
});
