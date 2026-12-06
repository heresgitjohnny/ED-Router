import type { RegistryEd, WaitTimeRecord } from "../../../lib/schemas";

export type ParseContext = {
  sourceId: string;
  /** EDs of the Service_Area, used to map the source's hospital names to edId. */
  eds: readonly RegistryEd[];
  /** Called for rows the registry does not know, so they can be logged without failing the parse. */
  onUnknownRow?: (sourceKey: string) => void;
};

export type ParseResult =
  | { ok: true; records: WaitTimeRecord[] }
  | { ok: false; error: { sourceId: string; message: string } };

export interface WaitTimeParser {
  sourceId: string;
  parse(body: string, ctx: ParseContext): ParseResult;
}
