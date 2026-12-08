import { nanoid } from "nanoid";

type IdPrefixes =
  | "conn"
  | "cwt"
  | "ccg"
  | "audit"
  | "log"
  | "vir"
  | "virc"
  | "agg"
  | "dtok"
  | "thrd"
  | "msg"
  | "tag"
  | "mtag"
  | "exp"
  | "proj"
  | "ppc"
  | "pc"
  | "dash"
  | "aik"
  | "sec"
  | "vpc"
  | "tile"
  | "fcfg"
  | "board"
  | "act"
  | "cmt"
  | "nsub"
  | "notif"
  | "sprint"
  | "goal"
  | "alert"
  | "chc"
  | "cac"
  | "chan"
  | "chlk"
  | "chlv"
  | "prq";

export function generatePrefixedId(prefix: IdPrefixes) {
  return `${prefix}_${nanoid()}`;
}
