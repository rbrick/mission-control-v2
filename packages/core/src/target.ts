import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { findCatalogObject } from "./catalog.ts";

/** J2000 coordinates in degrees, the frame NINA, ASCOM and INDI all accept. */
export const Target = Schema.Struct({
  name: Schema.String,
  raDeg: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 360 })),
  decDeg: Schema.Number.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
});
export type Target = typeof Target.Type;

export class TargetNotFoundError extends Schema.TaggedError<
  TargetNotFoundError,
  { readonly brand: unique symbol }
>()("TargetNotFoundError", { targetName: Schema.String, detail: Schema.String }) {
  override get message(): string {
    return `Could not resolve "${this.targetName}": ${this.detail}`;
  }
}

const SESAME_URL = "https://cds.unistra.fr/cgi-bin/nph-sesame/-oI/SNV";

/** Sesame's `-oI` text output marks J2000 position with a `%J` line: "%J 83.8186 -05.3897 = ...". */
export const parseSesame = (body: string): { raDeg: number; decDeg: number } | undefined => {
  const match = /^%J\s+([\d.+-]+)\s+([\d.+-]+)/m.exec(body);
  if (match === null) return undefined;
  const raDeg = Number(match[1]);
  const decDeg = Number(match[2]);
  return Number.isFinite(raDeg) && Number.isFinite(decDeg) ? { raDeg, decDeg } : undefined;
};

/**
 * Resolves a designation or common name (M42, Sh2-129, "Heart Nebula") from the bundled catalog,
 * or through CDS Sesame for anything it lacks.
 */
export const resolveTarget = Effect.fn("ObservatoryTarget.resolve")(function* (name: string) {
  const query = name.trim();
  const local = findCatalogObject(query);
  if (local !== undefined) {
    return { name: query, raDeg: local.raDeg, decDeg: local.decDeg } satisfies Target;
  }
  // CDS redirects Sesame to a mirror.
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.followRedirects(3));
  const body = yield* client
    .execute(HttpClientRequest.get(`${SESAME_URL}?${encodeURIComponent(query)}`))
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.timeout("10 seconds"),
      Effect.mapError(
        (error) =>
          new TargetNotFoundError({
            targetName: name,
            detail: `lookup failed (${String(error)})`,
          }),
      ),
    );
  const position = parseSesame(body);
  if (position === undefined) {
    return yield* new TargetNotFoundError({ targetName: name, detail: "no catalog match" });
  }
  return { name: query, ...position } satisfies Target;
});
