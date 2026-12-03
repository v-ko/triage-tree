export const SERVER_BASE_URL: string =
  import.meta.env.VITE_SERVER_URL || window.location.origin;

function wsBase(): string {
  const url = new URL(SERVER_BASE_URL);
  const wsProto = url.protocol === "https:" ? "wss:" : "ws:";
  return `${wsProto}//${url.host}`;
}

export function storeWsUrl(): string {
  return `${wsBase()}/store/ws`;
}

export function configStoreWsUrl(): string {
  return `${wsBase()}/config/store/ws`;
}

export function t3ChatWsUrl(threadId: string): string {
  return `${wsBase()}/ws/t3/chat/${encodeURIComponent(threadId)}`;
}
