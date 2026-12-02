import { config } from "./config.js";

// Bunny Edge Storage, spoken directly. The render server writes finished sheets
// itself rather than sending them back through the app — that upload was the
// slowest leg of the old browser-side flow, and it does not need a middleman.

const encodeKey = (key) => key.split("/").map(encodeURIComponent).join("/");

const objectUrl = (key) =>
  `${config.storage.host}/${config.storage.zone}/${encodeKey(key)}`;

/** Fetch one object's bytes. Used for the shopper's uploaded artwork. */
export async function getObject(key) {
  const res = await fetch(objectUrl(key), {
    headers: { AccessKey: config.storage.accessKey },
  });
  if (!res.ok) {
    throw new Error(`Storage read failed for "${key}" (${res.status})`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Write one object. `body` may be a Buffer or a stream; a rendered sheet is
 * hundreds of megabytes, so the streaming form is what production uses.
 */
export async function putObject(key, body, contentType) {
  const res = await fetch(objectUrl(key), {
    method: "PUT",
    headers: { AccessKey: config.storage.accessKey, "Content-Type": contentType },
    body,
    duplex: "half",
  });
  if (!res.ok) {
    throw new Error(`Storage write failed for "${key}" (${res.status}): ${await res.text()}`);
  }
}

export async function deleteObject(key) {
  const res = await fetch(objectUrl(key), {
    method: "DELETE",
    headers: { AccessKey: config.storage.accessKey },
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`Storage delete failed for "${key}" (${res.status})`);
  }
}

/** Liveness check used by the self-test and at worker startup. */
export async function ping() {
  const res = await fetch(`${config.storage.host}/${config.storage.zone}/`, {
    headers: { AccessKey: config.storage.accessKey },
  });
  if (!res.ok) throw new Error(`Storage unreachable (${res.status})`);
}
