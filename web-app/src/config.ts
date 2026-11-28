export const SERVER_BASE_URL: string =
  import.meta.env.VITE_SERVER_URL || window.location.origin;

export function storeWsUrl(): string {
  const url = new URL(SERVER_BASE_URL);
  const wsProto = url.protocol === "https:" ? "wss:" : "ws:";
  return `${wsProto}//${url.host}/store/ws`;
}
