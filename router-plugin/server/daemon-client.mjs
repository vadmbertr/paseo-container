import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { localTarget, RouteError } from './core.mjs';

export async function connectLocalPaseoClient({
  serverEntryPath,
  reconnect = false,
  timeoutMs = 15_000,
  env = process.env,
} = {}) {
  const resolvedEntryPath = serverEntryPath || env.PASEO_SERVER_ENTRY || '/etc/paseo-server-entry';
  let client;
  try {
    const entry = (await readFile(resolvedEntryPath, 'utf8')).trim();
    const load = createRequire(entry);
    const { resolvePaseoHome, waitForDaemonReady, readLocalCredentialForTarget } =
      await import(pathToFileURL(load.resolve('@getpaseo/server/daemon-control')).href);
    const { createHostClient } = await import(pathToFileURL(load.resolve('@getpaseo/client/node')).href);
    const home = resolvePaseoHome();
    const { listen } = await waitForDaemonReady(home, { timeoutMs });
    const target = localTarget(listen);
    const password = env.PASEO_PASSWORD || undefined;
    const quiet = () => {};
    client = createHostClient(target, {
      clientId: randomUUID(),
      clientType: 'cli',
      appVersion: '0.17.4',
      connectTimeoutMs: timeoutMs,
      reconnect: { enabled: reconnect },
      logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
      ...(password ? { password } : { localCredential: () => readLocalCredentialForTarget(home, target) ?? undefined }),
    });
    await client.connect();
    return { client, home, target };
  } catch (error) {
    await client?.close().catch(() => {});
    throw error instanceof RouteError ? error : new RouteError('Could not connect to the local Paseo daemon.');
  }
}
