# react-acp

`react-acp` 将 [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) 会话投影为 [assistant-ui](https://www.assistant-ui.com/) runtime。ACP session 是线程权威来源；消息、推理、工具调用、权限、计划、模式、配置与用量由协议事件驱动。

> 当前状态：ACP v1 默认启用；ACP v2 Preview 为显式 opt-in，并使用官方 TypeScript SDK `2.15.0` 的 experimental v2 API。v2 API 仍可能随 SDK 版本发生不兼容变化。

## 安装

从 npm 安装：

```bash
bun add @hafbit/react-acp @assistant-ui/react react
```

或从 [JSR](https://jsr.io/@hafbit/react-acp) 安装同一版本的 TypeScript
源码包：

```bash
bun add jsr:@hafbit/react-acp @assistant-ui/react react
```

## 最小用法

```tsx
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { useAcpRuntime } from "@hafbit/react-acp";

export function AcpProvider({ children }: { children: React.ReactNode }) {
  const runtime = useAcpRuntime({
    connection: {
      type: "stream",
      createStream: ({ signal }) => connectYourTransport(signal),
    },
    workspace: { cwd: "/absolute/project/path", mcpServers: [] },
  });

  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}
```

浏览器不能直接启动本地 stdio Agent。浏览器应用应由宿主注入 WebSocket/HTTP Stream，或注入自定义 `AcpClientAdapter`。本包不会替应用获得文件系统或终端权限。

高层 adapter、纯 reducer/projector 和结构化错误从 `@hafbit/react-acp/core` 导出；认证、计划、模式、配置、命令、权限和 ACP artifact 的无样式组件从 `@hafbit/react-acp/primitives` 导出。主入口同时提供对应 hooks。

`connection`、`workspace`、`clientServices`、`clientCapabilities` 和 `clientInfo` 是 Provider 的身份配置。切换 Agent 或 Workspace 时用 React `key` 重建 Provider；`threadId` 是标准受控属性，`onError`、`onThreadIdChange` 等回调可动态更新：

ACP v1 remains the default. To opt into v2, provide both SDK stream types so a v1 agent can be retried on a fresh connection:

```tsx
const runtime = useAcpRuntime({
  protocolVersion: 2,
  connection: {
    type: "stream",
    createStream: ({ signal }) => createV1SdkStream(signal),
    createV2Stream: ({ signal }) => createV2SdkStream(signal),
  },
  workspace: { cwd: "/absolute/project/path" },
});
```

V2 creates, lists, resumes, closes and deletes sessions when the agent advertises deletion. Prompt calls resolve when a user message is inserted; `state_update` tracks ongoing execution independently. Native v2 messages, tool calls, plans, configuration, usage, terminals, subagents and unknown notifications remain in v2-shaped state and project into assistant-ui. The default composer currently serializes text only. Permission requests can use the built-in permission primitive; applications own elicitation UI. ACP v2 modes, v2 MCP server setup, non-text composer input, and v2 host filesystem/terminal services remain unsupported and return explicit errors where applicable. See the [external host example](./docs/external-host-adapter.md) for connection and ownership guidance.

```tsx
function AgentRuntime({ agent, workspace, children }: Props) {
  return (
    <AcpProvider key={`${agent.id}:${workspace.cwd}`} agent={agent} workspace={workspace}>
      {children}
    </AcpProvider>
  );
}
```

`useAcpRuntimeExtras()` 提供 `reconnect`、完整分页的 `refreshSessions` 和 session 生命周期方法。消息 metadata 只保留该消息自己的完整 ACP notifications；session 最新状态、工具通知和未知扩展通过 extras 中的公开 core state 读取。

应用可以通过 `extensions` 注入 `AcpRuntimeExtensionAdapter`，解释自身拥有的私有
`_meta`：`sessionAccess` 决定 load/resume 后的读写能力，`messagePhase` 决定消息分段。
本包默认不识别任何厂商命名空间，未知字段和原始 `_meta` 始终保留。

## 入口与 API

| 入口                           | 适用场景                         | 主要导出                                                                                 |
| ------------------------------ | -------------------------------- | ---------------------------------------------------------------------------------------- |
| `@hafbit/react-acp`            | React 应用的常规集成             | `useAcpRuntime`、ACP hooks、常用无样式组件与公开类型                                     |
| `@hafbit/react-acp/core`       | 自定义宿主、transport 或状态投影 | `AcpThreadController`、`SdkAcpClientAdapter`、reducer、projector、serializer、错误和类型 |
| `@hafbit/react-acp/primitives` | 自定义 ACP 交互界面              | 认证、权限、计划、模式、配置、命令、用量、Diff、Terminal、Resource 和 Unsupported 组件   |

```tsx
import { useAcpRuntime } from "@hafbit/react-acp";
import { AcpThreadController } from "@hafbit/react-acp/core";
import { AcpPermissionList } from "@hafbit/react-acp/primitives";
```

设计与验收资料：

- [需求基线](./docs/requirements.md)
- [架构设计](./docs/architecture.md)
- [ACP v1/v2 能力矩阵](./docs/protocol-capability-matrix.md)
- [外部执行宿主集成](./docs/external-host-adapter.md)
- [Codex/OpenCode 人工 smoke](./docs/manual-smoke.md)
- [版本发布与 npm OIDC](./docs/releasing.md)

完整可控示例位于 `examples/vite`：

```bash
bun install
bun run --cwd examples/vite dev
```

## English

`react-acp` is a version-aware ACP v1 and v2 Preview runtime adapter for assistant-ui. V1 remains the default. V2 uses the official TypeScript SDK's experimental v2 entrypoint, keeps its state and notifications in native v2 types, and projects supported messages, tools, plans, and session data into assistant-ui.

The package does not launch agents, provide a gateway, persist sessions, or grant filesystem/terminal access. Applications inject an ACP v1 stream, a versioned stream pair for fallback, a v2 wire stream, or the existing v1 `AcpClientAdapter`.

The package exposes three entrypoints: the default React runtime and hooks,
`@hafbit/react-acp/core` for headless integration, and
`@hafbit/react-acp/primitives` for unstyled ACP UI components.

Install and use the same minimal provider API:

```bash
bun add @hafbit/react-acp @assistant-ui/react react
```

The same TypeScript source package is also published on
[JSR](https://jsr.io/@hafbit/react-acp):

```bash
bun add jsr:@hafbit/react-acp @assistant-ui/react react
```

```tsx
const runtime = useAcpRuntime({
  connection: { type: "adapter", adapter: yourAcpAdapter },
  workspace: { cwd: "/absolute/project/path" },
});

return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
```
