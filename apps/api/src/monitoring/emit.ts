/**
 * Emit a monitoring OTel log record.
 *
 * Writes monitoring data to an OTel log record
 * instead of span attributes. This decouples monitoring data from
 * the trace lifecycle, allowing log-based exporters (NDJSONLogExporter)
 * to capture tool calls independently.
 *
 * Responsibilities:
 * - Emit a log record with all MONITORING_LOG_ATTR.* attributes
 * - Apply PII redaction to input, output, AND error_message
 * - Handle missing optional fields
 * - Skip emission when organizationId is empty
 */

import type { Context } from "@opentelemetry/api";
import { SeverityNumber } from "@opentelemetry/api-logs";
import { getMonitoringLogger } from "./logger";
import { base64Replacer, RegexRedactor } from "./redactor";
import { MONITORING_LOG_ATTR, MONITORING_LOG_TYPE_VALUE } from "./schema";
import { truncateString } from "./truncate-string";

const redactor = new RegexRedactor();

/**
 * Arguments that are a credential by themselves, by tool. The patterns in
 * the redactor look for `token=…` in prose and miss a JSON field, so these
 * are blanked by name before the arguments are written anywhere.
 */
const SECRET_ARGUMENTS: Record<string, readonly string[]> = {
  CHANNELS_CONNECTION_ADD: ["key"],
};

/** A gateway may prefix a tool's name; the tool is its last part. */
export function withoutSecretArguments(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const tool = Object.keys(SECRET_ARGUMENTS).find(
    (name) => toolName === name || toolName.endsWith(`_${name}`),
  );
  if (!tool) return args;
  const blanked = { ...args };
  for (const field of SECRET_ARGUMENTS[tool] ?? []) {
    if (field in blanked) blanked[field] = "[REDACTED:api_key]";
  }
  return blanked;
}

export interface EmitMonitoringLogParams {
  organizationId: string;
  connectionId: string;
  toolName: string;
  toolArguments: Record<string, unknown> | undefined;
  result: unknown;
  duration: number;
  isError: boolean;
  errorMessage: string | null;
  userId: string | null;
  requestId: string;
  userAgent: string | null;
  virtualMcpId: string | null;
  properties: Record<string, unknown> | null;
  /** Override the studio.monitoring.type attribute. Defaults to "tool_call". */
  type?: string;
}

/**
 * Emit an OTel log record with monitoring attributes.
 *
 * Fail-safe: errors are silently swallowed so monitoring never
 * breaks tool call handling.
 */
export function emitMonitoringLog(
  params: EmitMonitoringLogParams,
  context?: Context,
): void {
  try {
    if (!params.organizationId) return;

    // Truncate BEFORE redacting so redaction cost is bounded by the storage
    // cap (~64 KB) instead of the full object-graph size. Redacting the
    // serialized + truncated string still covers both keys and values, since
    // they all appear in the JSON text. Redacting the raw object first walked
    // the entire (potentially multi-MB) result through 5 regexes synchronously,
    // stalling the event loop before truncation threw most of it away.
    const redactedInput = redactor.redactString(
      truncateString(
        JSON.stringify(
          withoutSecretArguments(params.toolName, params.toolArguments ?? {}),
          base64Replacer,
        ),
      ),
    );
    const redactedOutput = redactor.redactString(
      truncateString(JSON.stringify(params.result ?? {}, base64Replacer)),
    );
    const redactedErrorMessage = params.errorMessage
      ? redactor.redactString(truncateString(params.errorMessage))
      : "";

    getMonitoringLogger().emit({
      severityNumber: params.isError
        ? SeverityNumber.ERROR
        : SeverityNumber.INFO,
      severityText: params.isError ? "ERROR" : "INFO",
      body: params.toolName,
      attributes: {
        [MONITORING_LOG_ATTR.TYPE]: params.type ?? MONITORING_LOG_TYPE_VALUE,
        [MONITORING_LOG_ATTR.ORGANIZATION_ID]: params.organizationId,
        [MONITORING_LOG_ATTR.CONNECTION_ID]: params.connectionId,
        [MONITORING_LOG_ATTR.CONNECTION_TITLE]: "",
        [MONITORING_LOG_ATTR.TOOL_NAME]: params.toolName,
        [MONITORING_LOG_ATTR.INPUT]: redactedInput,
        [MONITORING_LOG_ATTR.OUTPUT]: redactedOutput,
        [MONITORING_LOG_ATTR.IS_ERROR]: params.isError,
        [MONITORING_LOG_ATTR.ERROR_MESSAGE]: redactedErrorMessage,
        [MONITORING_LOG_ATTR.DURATION_MS]: params.duration,
        [MONITORING_LOG_ATTR.USER_ID]: params.userId || "",
        [MONITORING_LOG_ATTR.REQUEST_ID]: params.requestId,
        [MONITORING_LOG_ATTR.USER_AGENT]: params.userAgent || "",
        [MONITORING_LOG_ATTR.VIRTUAL_MCP_ID]: params.virtualMcpId || "",
        [MONITORING_LOG_ATTR.PROPERTIES]: params.properties
          ? JSON.stringify(params.properties)
          : "",
      },
      context,
    });
  } catch {
    // Monitoring emission must be fail-safe: telemetry errors
    // (e.g. circular references in JSON.stringify) should never
    // propagate and break tool call handling.
  }
}
