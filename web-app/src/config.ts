declare global {
  interface Window {
    TRIAGE_TREE_SERVER_URL?: string;
  }
}

export const SERVER_BASE_URL: string = (
  window.TRIAGE_TREE_SERVER_URL ||
  import.meta.env.VITE_SERVER_URL ||
  window.location.origin
).replace(/\/+$/, "");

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

