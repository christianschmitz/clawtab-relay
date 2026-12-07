const DATABASE = "tabs-device";
function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("device");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(
        new Error("Allow website storage so this device can stay connected."),
      );
  });
}
export async function readDevice(): Promise<string | undefined> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const request = db
        .transaction("device")
        .objectStore("device")
        .get("credential");
      request.onsuccess = () =>
        resolve(
          typeof request.result === "string" ? request.result : undefined,
        );
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}
export async function saveDevice(
  credential: string | undefined,
): Promise<void> {
  const db = await database();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("device", "readwrite");
      const store = tx.objectStore("device");
      if (credential) store.put(credential, "credential");
      else store.delete("credential");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
