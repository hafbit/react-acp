"use client";

import type { ComponentPropsWithoutRef, ReactElement, ReactNode } from "react";
import {
  useAcpAuth,
  useAcpCommands,
  useAcpConfigOptions,
  useAcpModes,
  useAcpPermissions,
  useAcpPlan,
  useAcpRuntimeExtras,
  useAcpUsage,
} from "../hooks";

type DivProps = ComponentPropsWithoutRef<"div">;

const v2PermissionOptions = (request: unknown): { optionId: string; name: string }[] => {
  if (typeof request !== "object" || request === null || !("options" in request)) return [];
  const options: unknown = request.options;
  if (!Array.isArray(options)) return [];
  return options.flatMap((option: unknown) => {
    if (typeof option !== "object" || option === null) return [];
    if (
      !("optionId" in option) ||
      typeof option.optionId !== "string" ||
      !("name" in option) ||
      typeof option.name !== "string"
    )
      return [];
    return [{ optionId: option.optionId, name: option.name }];
  });
};

const v2PermissionTitle = (request: unknown): string => {
  if (typeof request !== "object" || request === null || !("title" in request)) {
    return "Agent permission";
  }
  return typeof request.title === "string" ? request.title : "Agent permission";
};

/**
 * Renders advertised authentication methods as buttons.
 * Returns `null` when authentication is not required.
 */
export function AcpAuthMethods({ children, ...props }: DivProps): ReactElement | null {
  const auth = useAcpAuth();
  if (!auth.required) return null;
  return (
    <div {...props}>
      {children}
      {auth.methods.map((method) => {
        const methodId = "methodId" in method ? method.methodId : method.id;
        return (
          <button type="button" key={methodId} onClick={() => void auth.authenticate(methodId)}>
            {method.name}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Renders pending ACP tool-permission options for the active session.
 * Returns `null` when no permission is pending.
 */
export function AcpPermissionList({ children, ...props }: DivProps): ReactElement | null {
  const { pending, reply } = useAcpPermissions();
  const extras = useAcpRuntimeExtras();
  const v2Pending =
    extras.state.v2?.pendingInteractions.filter(
      (interaction) => interaction.kind === "permission",
    ) ?? [];
  if (!pending.length && !v2Pending.length) return null;
  return (
    <div {...props}>
      {children}
      {pending.map(({ request }) => (
        <fieldset key={request.toolCall.toolCallId}>
          <legend>{request.toolCall.title ?? request.toolCall.toolCallId}</legend>
          {request.options.map((option) => (
            <button
              type="button"
              key={option.optionId}
              onClick={() => void reply(request.toolCall.toolCallId, option.optionId)}
            >
              {option.name}
            </button>
          ))}
          <button type="button" onClick={() => void reply(request.toolCall.toolCallId)}>
            Cancel
          </button>
        </fieldset>
      ))}
      {v2Pending.map((interaction) => {
        const requestId = interaction.requestId;
        const options = v2PermissionOptions(interaction.request);
        if (requestId === null || options.length === 0) return null;
        return (
          <fieldset key={`v2-${requestId}`}>
            <legend>{v2PermissionTitle(interaction.request)}</legend>
            {options.map((option) => (
              <button
                type="button"
                key={option.optionId}
                onClick={() => extras.replyToV2Permission(requestId, option.optionId)}
              >
                {option.name}
              </button>
            ))}
            <button type="button" onClick={() => extras.replyToV2Permission(requestId)}>
              Cancel
            </button>
          </fieldset>
        );
      })}
    </div>
  );
}

/** Renders the latest ACP plan as an ordered list, or `null` when absent. */
export function AcpPlan({ children, ...props }: DivProps): ReactElement | null {
  const plan = useAcpPlan();
  if (!plan) return null;
  return (
    <div {...props}>
      {children}
      <ol>
        {plan.entries.map((entry, index) => (
          <li
            key={`${index}:${entry.content}`}
            data-status={entry.status}
            data-priority={entry.priority}
          >
            {entry.content}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Renders the active session's advertised modes as an unstyled select. */
export function AcpModeSelect(
  props: Omit<ComponentPropsWithoutRef<"select">, "value" | "onChange">,
): ReactElement | null {
  const modes = useAcpModes();
  const extras = useAcpRuntimeExtras();
  const readOnly = extras.session?.access.mode === "read-only";
  if (!modes) return null;
  return (
    <select
      {...props}
      disabled={props.disabled || readOnly}
      value={modes.currentModeId}
      onChange={(event) => void extras.setMode(event.currentTarget.value)}
    >
      {modes.availableModes.map((mode) => (
        <option key={mode.id} value={mode.id} title={mode.description ?? undefined}>
          {mode.name}
        </option>
      ))}
    </select>
  );
}

/** Renders advertised boolean and select configuration options for the session. */
export function AcpConfigOptions({ children, ...props }: DivProps): ReactElement | null {
  const options = useAcpConfigOptions();
  const extras = useAcpRuntimeExtras();
  const readOnly = extras.session?.access.mode === "read-only";
  if (!options.length) return null;
  return (
    <div {...props}>
      {children}
      {options.map((option) => (
        <label key={option.id} title={option.description ?? undefined}>
          <span>{option.name}</span>
          {option.type === "boolean" ? (
            <input
              type="checkbox"
              disabled={readOnly}
              checked={option.currentValue}
              onChange={(event) =>
                void extras.setConfigOption(option.id, event.currentTarget.checked)
              }
            />
          ) : (
            <select
              disabled={readOnly}
              value={option.currentValue}
              onChange={(event) =>
                void extras.setConfigOption(option.id, event.currentTarget.value)
              }
            >
              {option.options.flatMap((item) =>
                "group" in item ? (
                  <optgroup key={item.group} label={item.name}>
                    {item.options.map((nested) => (
                      <option key={nested.value} value={nested.value}>
                        {nested.name}
                      </option>
                    ))}
                  </optgroup>
                ) : (
                  <option key={item.value} value={item.value}>
                    {item.name}
                  </option>
                ),
              )}
            </select>
          )}
        </label>
      ))}
    </div>
  );
}

/** Renders advertised slash commands and reports the selected prompt text. */
export function AcpCommandMenu({
  onSelect,
  children,
  ...props
}: DivProps & { onSelect?: (prompt: string) => void }): ReactElement | null {
  const commands = useAcpCommands();
  if (!commands.length) return null;
  return (
    <div {...props}>
      {children}
      {commands.map((command) => (
        <button
          type="button"
          key={command.name}
          title={command.description}
          onClick={() => onSelect?.(`/${command.name}`)}
        >
          /{command.name}
        </button>
      ))}
    </div>
  );
}

/** Renders the latest ACP usage update with an optional custom render function. */
export function AcpUsage({
  render,
  ...props
}: DivProps & {
  render?: (usage: NonNullable<ReturnType<typeof useAcpUsage>>) => ReactNode;
}): ReactElement | null {
  const usage = useAcpUsage();
  if (!usage) return null;
  return (
    <div {...props}>
      {render?.(usage) ?? (
        <span>
          {usage.used}/{usage.size}
          {usage.cost ? ` · ${usage.cost.amount} ${usage.cost.currency}` : ""}
        </span>
      )}
    </div>
  );
}

type AcpArtifact = {
  acp?: {
    title?: string;
    kind?: string;
    status?: string;
    content?: readonly unknown[];
    locations?: readonly unknown[];
    rawInput?: unknown;
    rawOutput?: unknown;
  };
};

/** Renders the ACP metadata retained on an assistant-ui tool-call artifact. */
export function AcpToolArtifact({
  artifact,
  ...props
}: DivProps & { artifact: unknown }): ReactElement | null {
  const acp = (artifact as AcpArtifact | null)?.acp;
  if (!acp) return null;
  return (
    <div {...props} data-kind={acp.kind} data-status={acp.status}>
      {acp.title ? <strong>{acp.title}</strong> : null}
      {acp.content?.map((part, index) => (
        <pre key={index}>{JSON.stringify(part, null, 2)}</pre>
      ))}
    </div>
  );
}

/** Renders an ACP data part as readable JSON with a stable data attribute. */
export function AcpDataPart({
  name,
  data,
  ...props
}: DivProps & { name: string; data: unknown }): ReactElement {
  return (
    <div {...props} data-acp-part={name}>
      <pre>{JSON.stringify(data, null, 2)}</pre>
    </div>
  );
}

/** Renders a protocol or tool diff value without applying visual styling. */
export function AcpDiff({ diff, ...props }: DivProps & { diff: unknown }): ReactElement {
  return (
    <div {...props} data-acp-part="diff">
      <pre>{typeof diff === "string" ? diff : JSON.stringify(diff, null, 2)}</pre>
    </div>
  );
}

/** Renders retained ACP terminal data as readable JSON. */
export function AcpTerminal({
  terminal,
  ...props
}: DivProps & { terminal: unknown }): ReactElement {
  return (
    <div {...props} data-acp-part="terminal">
      <pre>{JSON.stringify(terminal, null, 2)}</pre>
    </div>
  );
}

type ResourceLike = {
  type?: string;
  uri?: string;
  name?: string;
  title?: string | null;
};

/** Renders an ACP resource link or retained resource value. */
export function AcpResource({
  resource,
  ...props
}: DivProps & { resource: unknown }): ReactElement {
  const value = resource as ResourceLike | null;
  if (value?.type === "resource_link" && value.uri) {
    return (
      <div {...props} data-acp-part="resource">
        <a href={value.uri}>{value.title ?? value.name ?? value.uri}</a>
      </div>
    );
  }
  return (
    <div {...props} data-acp-part="resource">
      <pre>{JSON.stringify(resource, null, 2)}</pre>
    </div>
  );
}

/** Renders a forward-compatible ACP value not interpreted by this package. */
export function AcpUnsupported({ value, ...props }: DivProps & { value: unknown }): ReactElement {
  return (
    <div {...props} data-acp-part="unsupported">
      <pre>{JSON.stringify(value, null, 2)}</pre>
    </div>
  );
}
