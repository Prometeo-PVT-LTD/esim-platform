import type { IncomingMessage } from "node:http";
import type { BlockList } from "node:net";

export function parseTrustedProxies(raw?: string): BlockList;
export function clientAddress(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trusted: BlockList,
): string | undefined;
export function rewriteForwardingHeaders(req: IncomingMessage, trusted: BlockList): void;
export function installClientAddressHook(trusted: BlockList): () => void;
