import { posthog } from "@/posthog";

export function audit(event: string, props: Record<string, unknown>) {
  console.info(
    JSON.stringify({ audit: `permission_request_${event}`, ...props }),
  );
  posthog.capture({
    distinctId: String(
      props.actor_user_id ?? props.organization_id ?? "unknown",
    ),
    event: `permission_request_${event}`,
    ...(typeof props.organization_id === "string"
      ? { groups: { organization: props.organization_id } }
      : {}),
    properties: props,
  });
}
