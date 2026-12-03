import React from "react";
import ReactDOM from "react-dom/client";
import "./App.css";
import { AppViewState } from "./AppViewState";
import { noteActions } from "./actions/notes";
import { triage } from "./facade";
import { App } from "./App";
import {
  ChatWindowApp,
  parseChatThreadIdFromLocation,
} from "./components/ChatWindowApp";

const isChatRoute = /^\/chat(?:\/|$)/.test(window.location.pathname);

const appViewState = new AppViewState();
triage.setAppViewState(appViewState, { persistUi: !isChatRoute });

if (isChatRoute) {
  noteActions.setActiveChatThread(appViewState, parseChatThreadIdFromLocation());
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {isChatRoute ? (
      <ChatWindowApp state={appViewState} />
    ) : (
      <App state={appViewState} />
    )}
  </React.StrictMode>
);

triage.initialize().catch((err) => {
  console.error("Failed to connect to Triage Tree server:", err);
});

