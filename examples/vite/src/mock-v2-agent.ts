import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/experimental/v2";
import type * as AcpV2 from "@agentclientprotocol/sdk/experimental/v2";

const sessions = new Map<string, { info: AcpV2.SessionInfo; updates: AcpV2.SessionUpdate[] }>();

const demoAgent = agent({ name: "react-acp v2 demo" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: 2,
    info: { name: "react-acp v2 demo", version: "0.1.0" },
    capabilities: { session: { delete: {}, title: {} } },
  }))
  .onRequest(methods.agent.session.list, () => ({
    sessions: [...sessions.values()].map(({ info }) => info),
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    const sessionId = crypto.randomUUID();
    const info: AcpV2.SessionInfo = { sessionId, cwd: params.cwd, title: "New v2 session" };
    sessions.set(sessionId, { info, updates: [] });
    return { sessionId, configOptions: [], availableCommands: [] };
  })
  .onRequest(methods.agent.session.resume, async ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown session ${params.sessionId}`);
    if (params.replayFrom?.type === "start") {
      for (const update of session.updates) {
        await client.notify(methods.client.session.update, { sessionId: params.sessionId, update });
      }
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "replay_complete" },
      });
    }
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "state_update", state: "idle" },
    });
    return { configOptions: [], availableCommands: [] };
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown session ${params.sessionId}`);
    const userMessageId = crypto.randomUUID();
    const assistantMessageId = crypto.randomUUID();
    const userUpdate: AcpV2.SessionUpdate = {
      sessionUpdate: "user_message",
      messageId: userMessageId,
      content: params.prompt,
    };
    const assistantUpdate: AcpV2.SessionUpdate = {
      sessionUpdate: "agent_message",
      messageId: assistantMessageId,
      content: [{ type: "text", text: "This reply came from the SDK based ACP v2 demo agent." }],
    };
    session.updates.push(userUpdate, assistantUpdate);
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: userUpdate,
    });
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: assistantUpdate,
    });
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
    });
    session.info = { ...session.info, updatedAt: new Date().toISOString() };
    return { messageId: userMessageId };
  })
  .onRequest(methods.agent.session.close, () => ({}))
  .onRequest(methods.agent.session.delete, ({ params }) => {
    sessions.delete(params.sessionId);
    return {};
  })
  .onRequest(methods.agent.session.setTitle, ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown session ${params.sessionId}`);
    session.info = { ...session.info, title: params.title };
    return { title: params.title };
  })
  .onNotification(methods.agent.session.cancel, () => {});

export function createMockV2Stream() {
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
  void demoAgent.connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
  return ndJsonStream(clientToAgent.writable, agentToClient.readable);
}
