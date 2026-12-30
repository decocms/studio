/** A lane's automation is made and edited in Studio: "New automation" opens
 *  the project's automations there. */
export * from "@/hooks/use-automations";

export const useAutomationActions = () => ({
  create: { mutateAsync: async () => ({ id: "" }) },
  triggerAdd: { mutateAsync: async () => {} },
});
