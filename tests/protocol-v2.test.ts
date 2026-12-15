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
    capabilities: { session: {} },
  }),
) => {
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
      return {};
    })
    .onRequest(v2Methods.agent.session.close, () => ({}));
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
  };
};

const streamController = (
  createStream: () => ReturnType<typeof makeV2Pair>["stream"] extends () => infer S ? S : never,
  protocolVersion: 1 | 2 = 1,
) =>
  new AcpThreadController({
    connection: { type: "stream", createStream },
    workspace: { cwd: "/workspace" },
    protocolVersion,
  });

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
    expect(await controller.createSession()).toBe("v2-created");
    await controller.closeSession("v2-created");
    await expect(controller.prompt("v2-created", [])).rejects.toMatchObject({
      code: "ACP_V2_UNSUPPORTED_OPERATION",
    });
    controller.dispose();
  });

  it("reconnects with a fresh v1 stream when a v1-only agent rejects the v2 response shape", async () => {
    const connections: Array<ReturnType<ReturnType<typeof makeV1Pair>["connectAgent"]>> = [];
    let connects = 0;
    const controller = streamController(() => {
      connects += 1;
      const pair = makeV1Pair();
      const connection = pair.connectAgent();
      connections.push(connection);
      return pair.stream();
    }, 2);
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
