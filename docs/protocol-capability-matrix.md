# ACP v1 稳定能力矩阵

状态含义：`实现`为直接支持；`能力门控`为仅在 initialize 声明后开放；`可选扩展`为支持时使用、缺失时兼容回退；`不适用`为协议没有对应语义且不会伪造。

| ACP v1 能力                                   | 状态           | 实现位置                                    | 测试证据                                           |
| --------------------------------------------- | -------------- | ------------------------------------------- | -------------------------------------------------- |
| initialize / 版本协商                         | 实现           | `SdkAcpClientAdapter`、controller           | `stream-conformance.test.ts`                       |
| authenticate / logout                         | 实现           | controller、认证 hook/primitive             | `controller.test.ts`                               |
| `authentication/status`                       | 可选扩展       | SDK adapter、controller                     | `controller.test.ts`、`stream-conformance.test.ts` |
| session/new                                   | 实现           | controller                                  | `controller.test.ts`                               |
| session/prompt / cancel                       | 实现           | controller                                  | `controller.test.ts`、`workbench.spec.ts`          |
| session/update 内容流                         | 实现           | reducer/projector                           | `state.test.ts`、`projection.test.ts`              |
| session/load / 重连重新挂载                   | 能力门控       | `loadSession` / `resumeSession`             | `controller.test.ts`、`workbench.spec.ts`          |
| session/list + 全分页对账                     | 能力门控       | `sessionCapabilities.list`                  | `controller.test.ts`                               |
| session/delete                                | 能力门控       | `sessionCapabilities.delete`                | `controller.test.ts`                               |
| session/resume                                | 能力门控       | `sessionCapabilities.resume`                | `controller.test.ts`                               |
| session/close                                 | 能力门控       | `sessionCapabilities.close`                 | `controller.test.ts`                               |
| additionalDirectories                         | 能力门控       | `sessionCapabilities.additionalDirectories` | `serialize.test.ts`                                |
| 文本 / resource link prompt                   | 实现           | serializer                                  | `serialize.test.ts`                                |
| 图片 / 音频 / embedded resource prompt        | 能力门控       | `promptCapabilities`                        | `serialize.test.ts`                                |
| tool call / 增量 update                       | 实现           | reducer/projector                           | `state.test.ts`                                    |
| permission request                            | 实现           | controller / tool approval                  | `controller.test.ts`、`projection.test.ts`         |
| plan / commands                               | 实现           | reducer / hooks / primitives                | `state.test.ts`                                    |
| session modes                                 | 实现           | controller / primitives                     | `controller.test.ts`                               |
| session config options                        | 实现           | controller / primitives                     | `controller.test.ts`                               |
| usage update                                  | 实现           | reducer / hook / primitive                  | `state.test.ts`                                    |
| Client fs/read_text_file                      | 按注入声明     | SDK adapter                                 | `stream-conformance.test.ts`、`serialize.test.ts`  |
| Client fs/write_text_file                     | 按注入声明     | SDK adapter                                 | `stream-conformance.test.ts`、`serialize.test.ts`  |
| Client terminal 全组方法                      | 按整组注入声明 | SDK adapter                                 | `stream-conformance.test.ts`、`serialize.test.ts`  |
| `_meta` / 未知扩展                            | 实现           | reducer/projector                           | `state.test.ts`、`projection.test.ts`              |
| 乐观用户消息 / live echo 合并                 | 实现           | controller/projector                        | `controller.test.ts`、`workbench.spec.ts`          |
| session 快速切换 latest-wins                  | 实现           | controller                                  | `controller.test.ts`、`workbench.spec.ts`          |
| rename / archive / edit / regenerate / branch | 不适用         | 对应 runtime 能力关闭                       | `runtime.test.tsx`、构建检查                       |
| v2 Draft / `UNSTABLE`                         | 不承诺         | 作为 raw/unsupported 保留                   | `state.test.ts`                                    |

## ACP v2 Preview capability matrix

The v2 adapter uses `@agentclientprotocol/sdk/experimental/v2` and keeps all v2 updates in `AcpV2SessionState`. The SDK currently rejects lower protocol versions inside its v2 client API; older v1 agents are handled by a fresh v1 connection when their v2 initialize response fails v2 validation. A `stream` source must provide both version-specific factories for that fallback. A `v2-stream` source is v2-only.

| ACP v2 capability                                                                            | Status                                   | Implementation                                                     | Test evidence / limitation                                                    |
| -------------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `initialize` / protocol 2 negotiation                                                        | Implemented                              | `SdkAcpV2ClientAdapter`, controller                                | `protocol-v2.test.ts`                                                         |
| V1 default and fresh connection fallback                                                     | Implemented                              | versioned stream source, controller                                | `protocol-v2.test.ts`; SDK lower-version response limitation documented above |
| `auth/status`, `auth/login`, `auth/logout`                                                   | Implemented                              | v2 SDK facade and auth hook                                        | `protocol-v2.test.ts`                                                         |
| `session/new`, paginated `session/list`, `session/resume`, `session/close`, `session/delete` | Implemented / capability gated           | controller                                                         | `protocol-v2.test.ts`                                                         |
| Prompt insertion acknowledgment, native foreground/background state, cancel                  | Implemented                              | controller and v2 reducer                                          | `protocol-v2.test.ts`, `state-v2.test.ts`                                     |
| Message upserts, chunks, metadata patches, reasoning                                         | Implemented                              | `state-v2.ts`, v2 projector                                        | `state-v2.test.ts`                                                            |
| Tool-call patches and streamed content                                                       | Implemented                              | v2 reducer/projector                                               | `state-v2.test.ts`                                                            |
| Plans, config, commands, usage, terminals, subagents, session messages                       | State retained and projected as ACP data | v2 reducer/projector                                               | unknown and native update tests in `state-v2.test.ts`                         |
| Unknown v2 session updates and raw notification history                                      | Implemented                              | v2 state                                                           | `state-v2.test.ts`, `protocol-v2.test.ts`                                     |
| Permission requests                                                                          | Implemented                              | native pending request state, host reply API, permission primitive | `protocol-v2.test.ts`                                                         |
| Elicitation                                                                                  | Host callback / native pending state     | runtime extras                                                     | Apps must render elicitation form or URL flows                                |
| Child session cancel                                                                         | Capability gated                         | controller                                                         | Only `session/cancel` when child association advertises cancel is allowed     |
| Tool-call and terminal cancel                                                                | Not implemented                          | —                                                                  | Explicit remaining work                                                       |
| Non-text v2 composer input                                                                   | Not implemented                          | —                                                                  | `sendMessage` reports an unsupported operation                                |
| Structured diff and session-reference UI                                                     | Raw content retained in tool state       | v2 projection artifact                                             | A dedicated UI renderer remains future work                                   |
| V2 modes, MCP session setup, host filesystem and terminal services                           | Not implemented                          | —                                                                  | The controller reports unsupported operations for v2 MCP setup                |
| External-host reconnect                                                                      | Implemented for selected sessions        | `threadId`, v2 resume replay                                       | Resume replays from start and does not cancel on disconnect                   |
