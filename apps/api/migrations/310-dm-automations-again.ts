/**
 * Migration 309 again: a pod of an earlier release that provisioned an
 * account after 309 ran made its automation as before (the account's user,
 * off). Those are made Dex's here, as 309 does; the rest is left as it is
 * (an account with no automation, one a person deleted, stays so).
 * Provisioning does the same on an account's next call
 * (`dropEarlierDmAutomation`); this covers the accounts that make none.
 */

import type { Kysely } from "kysely";
import { makeDmAutomationsDex } from "./309-dm-automations-dex";

export { down } from "./309-dm-automations-dex";

export const up = (db: Kysely<unknown>) => makeDmAutomationsDex(db, false);
