import { redactSecretConfiguration } from "@decocms/shared/sdk";
import type { ConnectionEntity } from "./schema";
import { connectionSecretFields } from "./secret-fields";

/**
 * A connection as tools return it. The token can outrank the caller (the org's
 * `_self` key is full-access), so responses only say whether one is set.
 */
export type PublicConnectionEntity = Omit<
  ConnectionEntity,
  "connection_token"
> & { has_connection_token: boolean };

/** For entities that already hold the token: write results and synthetic connections. */
export function toPublicConnection(
  connection: ConnectionEntity,
): PublicConnectionEntity {
  const { connection_token: token, ...rest } = connection;
  return {
    ...rest,
    ...publicConfiguration(rest),
    has_connection_token: !!token,
  };
}

/**
 * The configuration as responses show it, its secrets redacted. The secret
 * fields are worked out again here, not only read as saved, so a connection
 * saved before its app's secrets were known is redacted too.
 */
export function publicConfiguration(
  connection: Pick<
    ConnectionEntity,
    | "app_id"
    | "app_name"
    | "configuration_state"
    | "configuration_secret_fields"
  >,
): Pick<
  ConnectionEntity,
  "configuration_state" | "configuration_secret_fields"
> {
  const secretFields = connectionSecretFields(
    connection,
    connection.configuration_secret_fields,
  );
  return {
    configuration_state: redactSecretConfiguration(
      connection.configuration_state,
      secretFields,
    ),
    configuration_secret_fields: secretFields,
  };
}
