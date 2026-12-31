import { keyId, principal, seal, unseal, validId, type Env } from "./common";
import { platformAccess } from "./group";
import type { Storage } from "./storage";

// Non-owner replies use per-message capabilities, never a caller-supplied target.
export const peerId = (env: Env, group: boolean, id: string) =>
  keyId(env, "official", principal(env), group, id);
type Route = { group: boolean; target: string; original: string };
const routeKey = (env: Env, id: string) =>
  "of:route:" + keyId(env, principal(env), id);
export const peerMedia = (env: Env, route: Route, ref: string) =>
  "of:media:" + keyId(env, peerId(env, route.group, route.target), ref);
export function rememberRoute(
  db: Storage,
  id: string,
  route: Route,
  ttl: number,
) {
  const key = routeKey(db.env, id);
  db.put(key, seal(db.env, key, route), ttl);
}
export function lookupRoute(db: Storage, id: string, group: boolean) {
  if (!platformAccess(db.env)) return;
  const key = routeKey(db.env, id),
    value = db.get(key);
  if (!value) return;
  const route = unseal<Route>(db.env, key, value);
  if (route.group !== group || !validId(route.target) || !route.original)
    return;
  if (
    id !==
    "of_" + keyId(db.env, peerId(db.env, group, route.target), route.original)
  )
    return;
  return route;
}
