export interface OwnedObject { connId: string; owner: string; name: string; type: string }
const prefix = "owned-object:";
export const ownedObjectPayload = (object: OwnedObject) => prefix + JSON.stringify(object);
export function parseOwnedObject(value: string): OwnedObject | null {
  if (!value.startsWith(prefix)) return null;
  try {
    const object = JSON.parse(value.slice(prefix.length));
    return object && [object.connId, object.owner, object.name, object.type].every(value => typeof value === "string" && value.length > 0) ? object : null;
  } catch { return null; }
}
