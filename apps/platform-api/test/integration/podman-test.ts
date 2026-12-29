import { request } from "node:http";
import { loadLocalEnvFile } from "../../src/core/config/local-env.js";
import { PodmanClient } from "../../src/modules/deploy/podman/podman-client.js";

loadLocalEnvFile();

/** Podman's socket, or undefined: tests that need Podman are then skipped. */
export const podmanSocket = process.env.PODMAN_SOCKET?.trim() || undefined;

/** Calls PodmanClient does not have, because only tests need them. A 404 is not an error. */
export function podman(method: string, path: string, json?: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: podmanSocket!,
        method,
        path: `/v4.0.0/libpod${path}`,
        headers: { Host: "podman", "Content-Type": "application/json" },
        agent: false,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
        res.on("end", () => {
          if (res.statusCode! < 400 || res.statusCode === 404) resolve(text);
          else reject(new Error(`${method} ${path}: HTTP ${res.statusCode}`));
        });
      },
    );
    req.on("error", reject);
    req.end(json === undefined ? undefined : JSON.stringify(json));
  });
}

/** Downloads the image if it is missing. Returns a function that removes it again if so. */
export async function needImage(client: PodmanClient, image: string): Promise<() => Promise<void>> {
  if (await client.imageExists(image)) return async () => undefined;
  await client.pullImage(image);
  return async () => {
    await podman("DELETE", `/images/${encodeURIComponent(image)}`);
  };
}
